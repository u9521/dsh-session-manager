/**
 * Format-upgrade scan and serial upgrade job manager.
 */
import { basename } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionPersistenceSnapshot } from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {
  StartUpgradeRequest,
  UpgradeCandidate,
  UpgradeItemOutcome,
  UpgradeJobSnapshot,
  UpgradeJobSummary,
  UpgradeOutcomeKind,
  UpgradeScanResult,
} from '../../types.ts'
import {
  CURRENT_FORMAT_VERSION,
  classifyUpgradeError,
  inferCompressionFromLogPath,
  parseGenerationFilename,
  sortUpgradeOrder,
  type ClassifiedUpgradeError,
} from '../../shared/format.ts'
import {
  JobAlreadyRunningError,
  TaskNotFoundError,
  UnsupportedBackendError,
  errorMessage,
} from '../errors.ts'
import type { PluginTaskHub, TaskRunContext } from '../core/task-hub.ts'
import {
  detectBackend,
  readArchivedSessionIds,
  readSessionRuntime,
  readSessionTitle,
} from './metadata.ts'

interface UpgradeJobItem {
  id: string
  path: string | null
}

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function idleJobSnapshot(): UpgradeJobSnapshot {
  return {
    status: 'idle',
    total: 0,
    completed: 0,
    succeeded: 0,
    skipped: 0,
    failed: 0,
    currentId: null,
    startedAt: null,
    finishedAt: null,
    requestedIds: null,
    results: [],
    cancelRequested: false,
    error: null,
  }
}

function cloneJob(job: UpgradeJobSnapshot): UpgradeJobSnapshot {
  return {
    ...job,
    requestedIds: job.requestedIds === null ? null : [...job.requestedIds],
    results: job.results.map((result) => ({ ...result })),
  }
}

function normalizeRequestedIds(
  sessionIds: readonly string[] | undefined,
): string[] | null {
  if (sessionIds === undefined || sessionIds.length === 0) return null
  const seen = new Set<string>()
  const result: string[] = []
  for (const id of sessionIds) {
    if (seen.has(id)) continue
    seen.add(id)
    result.push(id)
  }
  return result
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  if (reason instanceof Error) return reason
  const error = new Error('Upgrade cancelled')
  error.name = 'AbortError'
  return error
}

function outcomeKindForClassified(
  classified: ClassifiedUpgradeError,
): UpgradeOutcomeKind {
  switch (classified.kind) {
    case 'skipped_in_use':
      return 'skipped_in_use'
    case 'unsupported':
      return 'unsupported'
    case 'corrupt':
      return 'corrupt'
    case 'not_found':
      return 'not_found'
    case 'aborted':
    case 'error':
    default:
      return 'error'
  }
}

export interface UpgradeServiceOptions {
  /** Optional unified task hub for lock coordination and progress tracking. */
  taskHub?: PluginTaskHub
  /** Optional hook invoked once an upgrade job finishes (used to invalidate caches). */
  onCompleted?: () => void
}

/**
 * Serial, cancellable format-upgrade service for the JSONL backend.
 *
 * Jobs run one at a time in child-before-parent order under the hub's
 * `fs:sessions` write lock. `activeStart` lets cancellation wait for the scan
 * phase, while `activeRun` drains the upgrade loop.
 */
export class UpgradeService {
  private readonly ctx: Context
  private readonly options: UpgradeServiceOptions
  private job: UpgradeJobSnapshot | null = null
  private starting = false
  private disposed = false
  private activeController: AbortController | null = null
  private activeRun: Promise<void> | null = null
  private activeStart: Promise<void> | null = null
  private activeTaskId: string | null = null

  constructor(ctx: Context, options: UpgradeServiceOptions = {}) {
    this.ctx = ctx
    this.options = options
  }

  /**
   * Scan every stored session once and return the migration candidates.
   *
   * `storedVersion` is parsed from the canonical artifact basename, never from
   * `header.version` (the backend already translates headers to the current
   * logical version). Archived sessions are included.
   */
  async scanUpgrade(signal?: AbortSignal): Promise<UpgradeScanResult> {
    signal?.throwIfAborted()
    const snapshots = await this.ctx.sessionPersistence.list({ signal })
    const { backend } = detectBackend(snapshots)
    const archivedIds = readArchivedSessionIds(this.ctx)
    const candidates: UpgradeCandidate[] = []
    let currentSessions = 0

    for (const snapshot of snapshots) {
      if (snapshot.formatStatus === 'current') currentSessions += 1
      if (snapshot.formatStatus !== 'migration-required') continue
      const location = snapshot.location
      if (location?.kind !== 'jsonl') continue
      const compression = inferCompressionFromLogPath(location.path)
      const storedVersion =
        compression === undefined
          ? null
          : (parseGenerationFilename(basename(location.path), compression) ??
            null)
      const header = snapshot.header
      const id = String(header.id)
      const runtime = readSessionRuntime(this.ctx, id, archivedIds)
      candidates.push({
        sessionId: id,
        title: readSessionTitle(this.ctx, header),
        cwd: header.cwd ?? null,
        origin: header.origin ?? null,
        parentSessionId: header.parentSession ?? null,
        archived: runtime.archived,
        inUse: runtime.live || runtime.running,
        storedVersion,
        targetVersion: CURRENT_FORMAT_VERSION,
        formatStatus: 'migration-required',
        path: location.path,
        sizeBytes: snapshot.sizeBytes ?? 0,
        createdAt: header.createdAt ?? null,
      })
    }

    const orderedCandidates = sortUpgradeOrder(
      candidates.map((candidate) => ({
        candidate,
        id: candidate.sessionId,
        parentSession: candidate.parentSessionId ?? undefined,
        createdAt: candidate.createdAt ?? undefined,
      })),
    ).map((entry) => entry.candidate)

    return {
      backend,
      candidates: orderedCandidates,
      totalSessions: snapshots.length,
      currentSessions,
      inUseCount: orderedCandidates.filter((candidate) => candidate.inUse)
        .length,
      targetVersion: CURRENT_FORMAT_VERSION,
      scannedAt: Date.now(),
    }
  }

  /** Current or most recent job snapshot; idle before the first run. */
  getJob(): UpgradeJobSnapshot {
    if (this.job === null) return idleJobSnapshot()
    return cloneJob(this.job)
  }

  /** Compact progress summary; `null` before the first run. */
  getJobSummary(): UpgradeJobSummary | null {
    const job = this.job
    if (job === null || job.status === 'idle') return null
    return {
      status: job.status,
      total: job.total,
      completed: job.completed,
      succeeded: job.succeeded,
      skipped: job.skipped,
      failed: job.failed,
      currentId: job.currentId,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
    }
  }

  /**
   * Start a serial upgrade job and return its initial running snapshot.
   *
   * The job runs asynchronously with concurrency 1 in child-before-parent
   * order. A second concurrent start rejects with `job_already_running`.
   */
  async startUpgrade(
    request: StartUpgradeRequest = {},
  ): Promise<UpgradeJobSnapshot> {
    if (this.disposed) throw new Error('UpgradeService has been disposed')
    if (this.starting || this.job?.status === 'running') {
      throw new JobAlreadyRunningError()
    }
    this.starting = true
    const controller = new AbortController()
    this.activeController = controller
    const startedAt = Date.now()
    const deferred = createDeferred<void>()
    this.activeStart = deferred.promise

    try {
      const scan = await this.scanUpgrade(controller.signal)
      if (scan.backend !== 'jsonl') {
        throw new UnsupportedBackendError(
          'Format upgrade is only supported on the JSONL persistence backend.',
        )
      }
      const requested = normalizeRequestedIds(request.sessionIds)
      if (controller.signal.aborted) {
        const cancelled: UpgradeJobSnapshot = {
          ...idleJobSnapshot(),
          status: 'cancelled',
          startedAt,
          finishedAt: Date.now(),
          requestedIds: requested,
          cancelRequested: true,
        }
        this.job = cancelled
        return cloneJob(cancelled)
      }

      const candidateById = new Map(
        scan.candidates.map((candidate) => [candidate.sessionId, candidate]),
      )
      let items: UpgradeJobItem[]
      if (requested === null) {
        items = scan.candidates.map((candidate) => ({
          id: candidate.sessionId,
          path: candidate.path,
        }))
      } else {
        const sortable = requested.map((id) => {
          const candidate = candidateById.get(id)
          return {
            id,
            parentSession: candidate?.parentSessionId ?? undefined,
            createdAt: candidate?.createdAt ?? undefined,
          }
        })
        items = sortUpgradeOrder(sortable).map((entry) => ({
          id: entry.id,
          path: candidateById.get(entry.id)?.path ?? null,
        }))
      }

      const job: UpgradeJobSnapshot = {
        status: 'running',
        total: items.length,
        completed: 0,
        succeeded: 0,
        skipped: 0,
        failed: 0,
        currentId: null,
        startedAt,
        finishedAt: null,
        requestedIds: requested,
        results: [],
        cancelRequested: false,
        error: null,
      }
      this.job = job
      const hub = this.options.taskHub
      let run: Promise<void>
      if (hub === undefined) {
        run = this.executeJob(job, items, controller.signal)
      } else {
        const handle = hub.submit<void>({
          domain: 'upgrade',
          kind: 'upgrade_run',
          title: 'Upgrade session format',
          total: items.length,
          cancellable: true,
          locks: [{ resource: 'fs:sessions', mode: 'write' }],
          run: async (taskCtx) => {
            const onTaskAbort = (): void => {
              job.cancelRequested = true
              controller.abort()
            }
            if (taskCtx.signal.aborted) {
              onTaskAbort()
            } else {
              taskCtx.signal.addEventListener('abort', onTaskAbort, {
                once: true,
              })
            }
            try {
              await this.executeJob(job, items, controller.signal, taskCtx)
            } finally {
              taskCtx.signal.removeEventListener('abort', onTaskAbort)
            }
          },
          onCancelBeforeStart: () => {
            job.cancelRequested = true
            job.currentId = null
            job.finishedAt = Date.now()
            if (job.status === 'running') job.status = 'cancelled'
            controller.abort()
          },
          onSummary: () => ({
            succeeded: job.succeeded,
            skipped: job.skipped,
            failed: job.failed,
          }),
        })
        this.activeTaskId = handle.task.taskId
        run = handle.promise.catch(() => {})
      }
      this.activeRun = run
      const clear = (): void => {
        if (this.activeRun === run) {
          this.activeRun = null
          this.activeTaskId = null
        }
        if (this.activeController === controller) {
          this.activeController = null
        }
      }
      void run.then(clear, clear)
      return cloneJob(job)
    } catch (error) {
      if (this.activeController === controller) {
        this.activeController = null
      }
      if (controller.signal.aborted) {
        const cancelled: UpgradeJobSnapshot = {
          ...idleJobSnapshot(),
          status: 'cancelled',
          startedAt,
          finishedAt: Date.now(),
          cancelRequested: true,
        }
        this.job = cancelled
        return cloneJob(cancelled)
      }
      throw error
    } finally {
      this.starting = false
      if (this.activeStart === deferred.promise) this.activeStart = null
      deferred.resolve()
    }
  }

  /**
   * Request cancellation of the active job and wait until it has settled.
   * Returns the current snapshot (idle before any run, or the last result).
   */
  async cancelUpgrade(): Promise<UpgradeJobSnapshot> {
    const start = this.activeStart
    if (start !== null) {
      this.activeController?.abort()
      try {
        await start
      } catch {
        // Best-effort wait for the startup scan; cancellation still proceeds.
      }
    }
    const job = this.job
    const controller = this.activeController
    const taskId = this.activeTaskId
    if (job !== null && job.status === 'running' && controller !== null) {
      job.cancelRequested = true
      controller.abort()
      if (taskId !== null && this.options.taskHub !== undefined) {
        try {
          await this.options.taskHub.cancelTask(taskId)
        } catch (error) {
          if (!(error instanceof TaskNotFoundError)) {
            // Fall through to draining activeRun.
          }
        }
      }
      const run = this.activeRun
      if (run !== null) {
        try {
          await run
        } catch {
          // Best-effort wait for the job to drain after aborting.
        }
      }
    }
    return this.getJob()
  }

  /** Abort and drain any active job when the plugin unloads. */
  async dispose(): Promise<void> {
    this.disposed = true
    const start = this.activeStart
    const controller = this.activeController
    const taskId = this.activeTaskId
    const run = this.activeRun
    if (this.job !== null && this.job.status === 'running') {
      this.job.cancelRequested = true
    }
    controller?.abort()
    if (start !== null) {
      try {
        await start
      } catch {
        // Best-effort drain during shutdown.
      }
    }
    if (taskId !== null && this.options.taskHub !== undefined) {
      try {
        await this.options.taskHub.cancelTask(taskId)
      } catch {
        // Task may already be finished; continue draining the active run.
      }
    }
    if (run !== null) {
      try {
        await run
      } catch {
        // Best-effort drain during shutdown.
      }
    }
    this.starting = false
  }

  private async executeJob(
    job: UpgradeJobSnapshot,
    items: readonly UpgradeJobItem[],
    signal: AbortSignal,
    taskCtx?: TaskRunContext,
  ): Promise<void> {
    try {
      taskCtx?.updateProgress({
        stage: 'upgrading',
        completed: 0,
        total: job.total,
        indeterminate: job.total === 0,
      })
      for (const item of items) {
        if (signal.aborted || taskCtx?.signal.aborted === true) break
        job.currentId = item.id
        taskCtx?.updateProgress({
          stage: 'upgrading',
          scopeLabel: item.id,
          completed: job.completed,
          total: job.total,
          indeterminate: false,
          failedCount: job.failed,
        })
        const startedAt = Date.now()
        let outcome: UpgradeItemOutcome
        try {
          outcome = await this.upgradeOne(item, signal, startedAt)
        } catch (error) {
          if (
            signal.aborted ||
            classifyUpgradeError(error).kind === 'aborted'
          ) {
            break
          }
          outcome = this.finishOutcome(
            item.id,
            'error',
            errorMessage(error),
            item.path,
            startedAt,
          )
        }
        job.results.push(outcome)
        job.completed = job.results.length
        switch (outcome.outcome) {
          case 'upgraded':
            job.succeeded += 1
            break
          case 'skipped_in_use':
          case 'already_current':
            job.skipped += 1
            break
          default:
            job.failed += 1
            break
        }
        job.currentId = null
        taskCtx?.updateProgress({
          stage: 'upgrading',
          scopeLabel: null,
          completed: job.completed,
          total: job.total,
          indeterminate: false,
          failedCount: job.failed,
        })
      }
    } catch (error) {
      if (!signal.aborted && taskCtx?.signal.aborted !== true) {
        job.status = 'failed'
        job.error = errorMessage(error)
      }
    } finally {
      job.currentId = null
      job.finishedAt = Date.now()
      const aborted = signal.aborted || taskCtx?.signal.aborted === true
      if (job.status === 'running') {
        job.status =
          aborted && job.completed < job.total ? 'cancelled' : 'completed'
      }
      if (job.succeeded > 0) {
        try {
          this.options.onCompleted?.()
        } catch {
          // Cache invalidation hook is best-effort; job result is already final.
        }
      }
    }
  }

  private async upgradeOne(
    item: UpgradeJobItem,
    signal: AbortSignal,
    startedAt: number,
  ): Promise<UpgradeItemOutcome> {
    const id = item.id
    const sessionId = SessionId(id)
    if (signal.aborted) throw abortError(signal)

    let before: SessionPersistenceSnapshot | undefined
    try {
      before = await this.ctx.sessionPersistence.stat(sessionId, { signal })
    } catch (error) {
      if (signal.aborted || classifyUpgradeError(error).kind === 'aborted') {
        throw abortError(signal)
      }
      const classified = classifyUpgradeError(error)
      return this.finishOutcome(
        id,
        outcomeKindForClassified(classified),
        classified.message,
        classified.path ?? item.path,
        startedAt,
      )
    }
    if (signal.aborted) throw abortError(signal)
    if (before === undefined) {
      return this.finishOutcome(
        id,
        'not_found',
        `session "${id}" not found`,
        item.path,
        startedAt,
      )
    }
    if (before.formatStatus === 'current') {
      return this.finishOutcome(
        id,
        'already_current',
        'Session is already at the current format version.',
        before.location?.path ?? item.path,
        startedAt,
      )
    }
    if (before.formatStatus !== 'migration-required') {
      return this.finishOutcome(
        id,
        'already_current',
        'Session does not require migration.',
        before.location?.path ?? item.path,
        startedAt,
      )
    }
    if (before.location?.kind !== 'jsonl') {
      return this.finishOutcome(
        id,
        'unsupported',
        `Persistence location kind "${before.location?.kind ?? 'unknown'}" is not supported.`,
        before.location?.path ?? item.path,
        startedAt,
      )
    }

    let retried = false
    while (true) {
      try {
        const handle = await this.ctx.sessionPersistence.open(
          sessionId,
          'write',
          { signal },
        )
        try {
          // Opening for write publishes the current generation; closing drains it.
        } finally {
          await handle.close()
        }
        break
      } catch (error) {
        if (signal.aborted || classifyUpgradeError(error).kind === 'aborted') {
          throw abortError(signal)
        }
        const classified = classifyUpgradeError(error)
        if (classified.retryable && !retried) {
          retried = true
          continue
        }
        return this.finishOutcome(
          id,
          outcomeKindForClassified(classified),
          classified.message,
          classified.path ?? before.location?.path ?? item.path,
          startedAt,
        )
      }
    }
    if (signal.aborted) throw abortError(signal)

    let after: SessionPersistenceSnapshot | undefined
    try {
      after = await this.ctx.sessionPersistence.stat(sessionId, { signal })
    } catch (error) {
      if (signal.aborted || classifyUpgradeError(error).kind === 'aborted') {
        throw abortError(signal)
      }
      const classified = classifyUpgradeError(error)
      return this.finishOutcome(
        id,
        outcomeKindForClassified(classified),
        classified.message,
        classified.path ?? before.location?.path ?? item.path,
        startedAt,
      )
    }
    if (after === undefined) {
      return this.finishOutcome(
        id,
        'not_found',
        `session "${id}" disappeared after upgrade`,
        before.location?.path ?? item.path,
        startedAt,
      )
    }
    if (after.formatStatus === 'current') {
      return this.finishOutcome(
        id,
        'upgraded',
        null,
        after.location?.path ?? before.location?.path ?? item.path,
        startedAt,
      )
    }
    return this.finishOutcome(
      id,
      'error',
      `Upgrade did not produce a current-format artifact (formatStatus=${after.formatStatus ?? 'unknown'}).`,
      after.location?.path ?? before.location?.path ?? item.path,
      startedAt,
    )
  }

  private finishOutcome(
    sessionId: string,
    outcome: UpgradeOutcomeKind,
    message: string | null,
    path: string | null,
    startedAt: number,
  ): UpgradeItemOutcome {
    const finishedAt = Date.now()
    return {
      sessionId,
      outcome,
      message,
      path,
      startedAt,
      finishedAt,
      durationMs: Math.max(0, finishedAt - startedAt),
    }
  }
}
