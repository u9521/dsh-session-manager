/**
 * Main-thread RPC client for the isolated SQLite `worker_threads` worker.
 *
 * Provides request/response correlation, timeouts, event subscriptions, crash
 * recovery with exponential backoff (`1s -> 2s -> 5s -> 15s -> 30s`),
 * `degraded` state after 5 consecutive failures, manual `retryRestart()`, and
 * clean handle-free `close()`.
 */
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import type {
  CandidateSessionHit,
  ClearWorkspaceResult,
  CompactDatabaseResult,
  DeleteSessionsResult,
  FallbackWorkspaceConfigRow,
  IndexedSessionRow,
  JournalMode,
  SearchDbStats,
  WorkspaceSummaryStatRow,
  WriteSessionsBatchResult,
} from './db.ts'
import type { RawSessionExtractInput } from './extractor.ts'
import { TOKENIZER_VERSION, type FtsBucketColumn } from './tokenizer-core.ts'
import type {
  IndexWorkerState,
  WorkerEvent,
  WorkerOutboundMessage,
  WorkerRequest,
} from './worker-protocol.ts'

/** Exponential backoff schedule between consecutive crash restarts. */
export const DEFAULT_RESTART_DELAYS_MS = [
  1000, 2000, 5000, 15_000, 30_000,
] as const
/** Default timeout for one RPC request. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
/** Grace period for graceful shutdown before the worker is terminated. */
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 3_000

/** RPC failure carrying the worker-side error code. */
export class WorkerRpcError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'WorkerRpcError'
    this.code = code
  }
}

/** Parameters required to open the worker database. */
export interface WorkerInitParams {
  dbPath: string
  journalMode?: JournalMode
  tokenizerVersion?: string
}

/** Result of opening/rebuilding the database inside the worker. */
export interface WorkerInitResult {
  schemaVersion: string
  rebuilt: boolean
  reclaimedBytesOnRebuild: number
  dbStats: SearchDbStats
}

export interface QueryWorkerClientOptions {
  /** Override the worker script URL (useful for bundled hosts or tests). */
  workerUrl?: URL | string
  /** Default per-request timeout in ms. */
  requestTimeoutMs?: number
  /** Grace period waiting for graceful shutdown before `terminate()`. */
  shutdownTimeoutMs?: number
  /** Exponential backoff schedule for consecutive crash restarts. */
  restartDelaysMs?: readonly number[]
  /** Called whenever `workerState` transitions. */
  onStateChange?: (state: IndexWorkerState, lastError: string | null) => void
  /** Called after the worker initializes (including automatic restarts). */
  onReady?: (result: WorkerInitResult) => void
}

interface PendingRequest {
  resolve: (data: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout | null
}

export type WorkerEventListener = (event: WorkerEvent) => void

/**
 * Resolve the worker entry script for both bundled `lib/query.js`
 * (`./query-worker.js`) and direct source execution under `node --test`
 * (`./worker.ts`).
 */
export function resolveDefaultWorkerUrl(): URL {
  const candidates = ['./query-worker.js', './worker.js', './worker.ts']
  for (const rel of candidates) {
    const url = new URL(rel, import.meta.url)
    if (existsSync(fileURLToPath(url))) {
      return url
    }
  }
  return new URL('./query-worker.js', import.meta.url)
}

/**
 * Main-thread RPC client for the isolated SQLite worker.
 *
 * Every request is correlated by id and bounded by a timeout. If the worker
 * exits unexpectedly, pending requests reject and the client restarts it with
 * the configured backoff; after the backoff schedule is exhausted it enters
 * `degraded` and rejects further calls until {@link retryRestart} succeeds.
 * {@link close} rejects pending work, asks for a graceful shutdown, and falls
 * back to terminating the thread.
 */
export class QueryWorkerClient {
  private readonly workerUrl: URL | string
  private readonly requestTimeoutMs: number
  private readonly shutdownTimeoutMs: number
  private readonly restartDelaysMs: readonly number[]
  private readonly onStateChange?: (
    state: IndexWorkerState,
    lastError: string | null,
  ) => void
  private readonly onReady?: (result: WorkerInitResult) => void

  private worker: Worker | null = null
  private nextId = 1
  private readonly pending = new Map<number, PendingRequest>()
  private readonly listeners = new Set<WorkerEventListener>()
  private initParams: Required<WorkerInitParams> | null = null
  private state: IndexWorkerState = 'stopped'
  private lastError: string | null = null
  private restartCount = 0
  private consecutiveFailures = 0
  private restartTimer: NodeJS.Timeout | null = null
  private closing = false
  private closePromise: Promise<void> | null = null

  constructor(options: QueryWorkerClientOptions = {}) {
    this.workerUrl = options.workerUrl ?? resolveDefaultWorkerUrl()
    this.requestTimeoutMs =
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.shutdownTimeoutMs =
      options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS
    this.restartDelaysMs = options.restartDelaysMs ?? DEFAULT_RESTART_DELAYS_MS
    this.onStateChange = options.onStateChange
    this.onReady = options.onReady
  }

  get workerState(): IndexWorkerState {
    return this.state
  }

  get totalRestarts(): number {
    return this.restartCount
  }

  get failureCount(): number {
    return this.consecutiveFailures
  }

  get currentError(): string | null {
    return this.lastError
  }

  onEvent(listener: WorkerEventListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private setState(next: IndexWorkerState, error: string | null = null): void {
    this.state = next
    this.lastError = error
    this.onStateChange?.(next, error)
  }

  private clearRestartTimer(): void {
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
  }

  private emitEvent(event: WorkerEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // Listener failures are isolated from other subscribers.
      }
    }
  }

  private rejectAllPending(code: string, message: string): void {
    for (const [id, entry] of this.pending.entries()) {
      if (entry.timer !== null) clearTimeout(entry.timer)
      this.pending.delete(id)
      entry.reject(new WorkerRpcError(code, message))
    }
  }

  private spawnWorker(): Worker {
    const url =
      typeof this.workerUrl === 'string'
        ? new URL(this.workerUrl)
        : this.workerUrl
    const worker = new Worker(url)
    this.worker = worker

    worker.on('message', (raw: WorkerOutboundMessage) => {
      if (this.worker !== worker) return
      if (raw.kind === 'event') {
        this.emitEvent(raw.event)
        return
      }
      const response = raw.response
      const entry = this.pending.get(response.id)
      if (!entry) return
      if (entry.timer !== null) clearTimeout(entry.timer)
      this.pending.delete(response.id)
      if (response.ok) {
        entry.resolve(response.data)
      } else {
        entry.reject(new WorkerRpcError(response.code, response.message))
      }
    })

    worker.on('error', (error: Error) => {
      if (this.worker !== worker) return
      this.lastError = error.message
      this.emitEvent({
        type: 'log',
        level: 'error',
        message: `worker error: ${error.message}`,
      })
    })

    worker.on('exit', (code: number) => {
      if (this.worker !== worker) return
      this.worker = null
      if (this.closing) {
        this.rejectAllPending('WORKER_STOPPED', 'Query worker stopped.')
        this.setState('stopped', null)
        return
      }
      const reason =
        this.lastError ?? `Query worker exited unexpectedly with code ${code}.`
      this.rejectAllPending('WORKER_CRASHED', reason)
      this.scheduleRestart(reason)
    })

    return worker
  }

  private scheduleRestart(reason: string): void {
    if (this.closing) return
    // Exhausted the backoff schedule: stop auto-restarting and surface a
    // degraded state that requires an explicit retryRestart().
    if (this.consecutiveFailures >= this.restartDelaysMs.length) {
      this.setState('degraded', reason)
      this.emitEvent({
        type: 'log',
        level: 'error',
        message: `worker entered degraded state after ${this.consecutiveFailures} failures: ${reason}`,
      })
      return
    }

    const delayMs = this.restartDelaysMs[this.consecutiveFailures] ?? 30_000
    this.consecutiveFailures += 1
    this.restartCount += 1
    this.setState('restarting', reason)
    this.clearRestartTimer()
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (this.closing) return
      void this.startAndInit().catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err)
        this.lastError = msg
        // If spawn failed synchronously before exit fired, drive backoff directly.
        if (this.worker === null && !this.closing) {
          this.scheduleRestart(msg)
        }
      })
    }, delayMs)
    this.restartTimer.unref?.()
  }

  private async startAndInit(): Promise<WorkerInitResult> {
    if (this.initParams === null) {
      throw new WorkerRpcError(
        'DB_NOT_INITIALIZED',
        'Worker init params missing.',
      )
    }
    if (this.worker === null) {
      this.setState(
        this.restartCount > 0 ? 'restarting' : 'starting',
        this.lastError,
      )
      this.spawnWorker()
    }
    const result = await this.send<WorkerInitResult>({
      type: 'init',
      dbPath: this.initParams.dbPath,
      journalMode: this.initParams.journalMode,
      tokenizerVersion: this.initParams.tokenizerVersion,
    })
    this.consecutiveFailures = 0
    this.setState('ready', null)
    this.onReady?.(result)
    return result
  }

  /**
   * Open the worker database and start the worker. Resets backoff state so a
   * reused client starts fresh; init params are retained for crash restarts.
   */
  async init(params: WorkerInitParams): Promise<WorkerInitResult> {
    this.closing = false
    this.closePromise = null
    this.clearRestartTimer()
    this.initParams = {
      dbPath: params.dbPath,
      journalMode: params.journalMode ?? 'wal',
      tokenizerVersion: params.tokenizerVersion ?? TOKENIZER_VERSION,
    }
    this.consecutiveFailures = 0
    return this.startAndInit()
  }

  /**
   * Manually recover from a `degraded` or stopped state by resetting the
   * consecutive failure counter and restarting the worker.
   */
  async retryRestart(): Promise<WorkerInitResult> {
    if (this.initParams === null) {
      throw new WorkerRpcError(
        'DB_NOT_INITIALIZED',
        'Cannot restart worker before init() has been called.',
      )
    }
    this.clearRestartTimer()
    this.closing = false
    this.closePromise = null
    this.consecutiveFailures = 0
    if (this.worker !== null) {
      const stale = this.worker
      this.worker = null
      try {
        await stale.terminate()
      } catch {
        // The stale worker may already have exited; proceed with a fresh spawn.
      }
    }
    return this.startAndInit()
  }

  private send<T>(
    payload: WorkerRequest extends infer R
      ? R extends { id: number }
        ? Omit<R, 'id'>
        : never
      : never,
    timeoutMs = this.requestTimeoutMs,
  ): Promise<T> {
    if (this.closing && payload.type !== 'shutdown') {
      return Promise.reject(
        new WorkerRpcError('WORKER_STOPPED', 'Query worker is closing.'),
      )
    }
    if (this.worker === null) {
      const code =
        this.state === 'degraded' ? 'WORKER_DEGRADED' : 'WORKER_UNAVAILABLE'
      return Promise.reject(
        new WorkerRpcError(
          code,
          this.lastError ?? `Query worker is ${this.state}.`,
        ),
      )
    }
    const id = this.nextId++
    const request = { ...payload, id } as WorkerRequest
    return new Promise<T>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              const entry = this.pending.get(id)
              if (!entry) return
              this.pending.delete(id)
              entry.reject(
                new WorkerRpcError(
                  'WORKER_TIMEOUT',
                  `Worker request ${request.type} timed out after ${timeoutMs}ms.`,
                ),
              )
            }, timeoutMs)
          : null
      timer?.unref?.()
      this.pending.set(id, {
        resolve: resolve as (data: unknown) => void,
        reject,
        timer,
      })
      try {
        this.worker!.postMessage(request)
      } catch (error) {
        if (timer !== null) clearTimeout(timer)
        this.pending.delete(id)
        reject(
          new WorkerRpcError(
            'WORKER_POST_FAILED',
            error instanceof Error ? error.message : String(error),
          ),
        )
      }
    })
  }

  queryCandidates(input: {
    ftsMatch: string
    columns: FtsBucketColumn[]
    workspaceIds: string[]
    origins: string[]
    limit: number
  }): Promise<CandidateSessionHit[]> {
    return this.send<CandidateSessionHit[]>({
      type: 'queryCandidates',
      ...input,
    })
  }

  writeSessionsBatch(input: {
    taskId?: string
    workspaceId: string
    sessions: RawSessionExtractInput[]
    includeToolResult: boolean
  }): Promise<WriteSessionsBatchResult> {
    return this.send<WriteSessionsBatchResult>({
      type: 'writeSessionsBatch',
      ...input,
    })
  }

  deleteSessions(input: {
    taskId?: string
    sessionIds: string[]
  }): Promise<DeleteSessionsResult> {
    return this.send<DeleteSessionsResult>({ type: 'deleteSessions', ...input })
  }

  clearWorkspace(input: {
    taskId: string
    workspaceId: string
  }): Promise<ClearWorkspaceResult> {
    return this.send<ClearWorkspaceResult>({ type: 'clearWorkspace', ...input })
  }

  compact(input: {
    taskId: string
    forceFullVacuum: boolean
    incrementalPages?: number
  }): Promise<CompactDatabaseResult> {
    return this.send<CompactDatabaseResult>({ type: 'compact', ...input })
  }

  getDbStats(): Promise<SearchDbStats> {
    return this.send<SearchDbStats>({ type: 'getDbStats' })
  }

  getDataVersion(): Promise<number> {
    return this.send<number>({ type: 'getDataVersion' })
  }

  getWorkspaceGenerations(
    workspaceIds?: string[],
  ): Promise<Record<string, number>> {
    return this.send<Record<string, number>>({
      type: 'getWorkspaceGenerations',
      workspaceIds,
    })
  }

  listIndexedSessionsForWorkspace(
    workspaceId: string,
  ): Promise<IndexedSessionRow[]> {
    return this.send<IndexedSessionRow[]>({
      type: 'listIndexedSessionsForWorkspace',
      workspaceId,
    })
  }

  getIndexedSession(sessionId: string): Promise<IndexedSessionRow | null> {
    return this.send<IndexedSessionRow | null>({
      type: 'getIndexedSession',
      sessionId,
    })
  }

  getWorkspaceSummaryStats(): Promise<WorkspaceSummaryStatRow[]> {
    return this.send<WorkspaceSummaryStatRow[]>({
      type: 'getWorkspaceSummaryStats',
    })
  }

  getFallbackWorkspaceConfig(
    workspaceId: string,
  ): Promise<FallbackWorkspaceConfigRow | null> {
    return this.send<FallbackWorkspaceConfigRow | null>({
      type: 'getFallbackWorkspaceConfig',
      workspaceId,
    })
  }

  listFallbackWorkspaceConfigs(): Promise<FallbackWorkspaceConfigRow[]> {
    return this.send<FallbackWorkspaceConfigRow[]>({
      type: 'listFallbackWorkspaceConfigs',
    })
  }

  upsertFallbackWorkspaceConfig(
    config: FallbackWorkspaceConfigRow,
  ): Promise<{ updated: boolean }> {
    return this.send<{ updated: boolean }>({
      type: 'upsertFallbackWorkspaceConfig',
      config,
    })
  }

  deleteFallbackWorkspaceConfig(
    workspaceId: string,
  ): Promise<{ deleted: boolean }> {
    return this.send<{ deleted: boolean }>({
      type: 'deleteFallbackWorkspaceConfig',
      workspaceId,
    })
  }

  cancelTask(taskId: string): Promise<{ cancelled: boolean }> {
    return this.send<{ cancelled: boolean }>({ type: 'cancelTask', taskId })
  }

  /**
   * Stop the worker: reject pending requests, send `shutdown`, and terminate
   * the thread if it does not exit within `shutdownTimeoutMs`.
   */
  close(): Promise<void> {
    if (this.closePromise !== null) return this.closePromise
    this.closing = true
    this.clearRestartTimer()
    const worker = this.worker
    if (worker === null) {
      this.rejectAllPending('WORKER_STOPPED', 'Query worker stopped.')
      this.setState('stopped', null)
      this.closePromise = Promise.resolve()
      return this.closePromise
    }

    this.closePromise = new Promise<void>((resolve) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(killTimer)
        if (this.worker === worker) this.worker = null
        this.rejectAllPending('WORKER_STOPPED', 'Query worker stopped.')
        this.setState('stopped', null)
        resolve()
      }

      worker.once('exit', finish)
      const killTimer = setTimeout(() => {
        void worker.terminate().finally(finish)
      }, this.shutdownTimeoutMs)
      killTimer.unref?.()

      void this.send({ type: 'shutdown' }, this.shutdownTimeoutMs).catch(() => {
        void worker.terminate().finally(finish)
      })
    })
    return this.closePromise
  }
}
