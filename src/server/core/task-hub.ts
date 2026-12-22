/**
 * Unified background task hub coordinating local plugin tasks and external
 * worker-backed task providers (such as the workspace search index engine).
 *
 * Features:
 * - Shared reader / exclusive writer resource locks (`fs:sessions`,
 *   `fs:attachments`, `db:search`) acquired atomically in sorted order with
 *   FIFO fairness to prevent writer starvation and deadlocks.
 * - Deduplication via `dedupeKey` for idempotent background scans.
 * - Direct cancellation of both queued and running tasks.
 * - Recent finished-task history (capped at 12, newest first).
 */
import type {
  CancelPluginTaskResult,
  PluginTaskAlert,
  PluginTaskDomain,
  PluginTaskKind,
  PluginTaskPhase,
  PluginTaskSnapshot,
  PluginTasksStatusResult,
  SearchDbStats,
} from '../../types.ts'
import { TaskNotFoundError, errorMessage } from '../errors.ts'

export type TaskLockResource = 'fs:sessions' | 'fs:attachments' | 'db:search'
export type TaskLockMode = 'read' | 'write'

export interface TaskLockRequirement {
  resource: TaskLockResource
  mode: TaskLockMode
}

export interface TaskProgressPatch {
  stage?: string | null
  scopeLabel?: string | null
  workspaceId?: string | null
  completed?: number
  total?: number
  indeterminate?: boolean
  failedCount?: number
  summary?: Record<string, number | string | null>
}

export interface TaskRunContext {
  readonly taskId: string
  readonly signal: AbortSignal
  updateProgress(patch: TaskProgressPatch): void
}

export interface SubmitTaskOptions<T = unknown> {
  domain: PluginTaskDomain
  kind: PluginTaskKind
  title: string
  scopeLabel?: string | null
  workspaceId?: string | null
  total?: number
  indeterminate?: boolean
  cancellable?: boolean
  locks?: readonly TaskLockRequirement[]
  dedupeKey?: string
  run: (ctx: TaskRunContext) => Promise<T>
  onSummary?: (result: T) => Record<string, number | string | null> | undefined
  onComplete?: (result: T, ctx: TaskRunContext) => void
  onCancelBeforeStart?: () => void
  onError?: (error: unknown, cancelled: boolean) => void
}

export interface SubmittedTaskHandle<T = unknown> {
  task: PluginTaskSnapshot
  reused: boolean
  promise: Promise<T>
}

export interface ExternalTaskProviderState {
  activeTasks: PluginTaskSnapshot[]
  queuedTasks: PluginTaskSnapshot[]
  recentTasks: PluginTaskSnapshot[]
  alerts: PluginTaskAlert[]
  searchDbStats?: SearchDbStats | null
}

export interface ExternalTaskProvider {
  readonly domain: PluginTaskDomain
  getState(): ExternalTaskProviderState
  ownsTask?(taskId: string): boolean
  cancelTask?(taskId: string): Promise<CancelPluginTaskResult>
  retryWorker?(): Promise<void>
}

export const MAX_RECENT_PLUGIN_TASKS = 12

const DOMAIN_PRIORITY: Record<PluginTaskDomain, number> = {
  archiveDelete: 1,
  rollback: 2,
  upgrade: 3,
  attachments: 4,
  oldGenerations: 5,
  searchIndex: 6,
}

const KIND_PRIORITY: Partial<Record<PluginTaskKind, number>> = {
  attachments_clean: 0,
  attachments_scan: 1,
  oldgen_clean: 0,
  oldgen_scan: 1,
}

interface LockState {
  readers: number
  writers: number
}

interface ManagedTaskEntry {
  snapshot: PluginTaskSnapshot
  locks: TaskLockRequirement[]
  dedupeKey: string | undefined
  controller: AbortController
  run: (ctx: TaskRunContext) => Promise<unknown>
  onSummary:
    | ((result: unknown) => Record<string, number | string | null> | undefined)
    | undefined
  onComplete: ((result: unknown, ctx: TaskRunContext) => void) | undefined
  onCancelBeforeStart: (() => void) | undefined
  onError: ((error: unknown, cancelled: boolean) => void) | undefined
  promise: Promise<unknown>
  resolve: (value: unknown) => void
  reject: (reason?: unknown) => void
  settled: Promise<void>
  resolveSettled: () => void
  started: boolean
  finished: boolean
}

function cloneTaskSnapshot(snapshot: PluginTaskSnapshot): PluginTaskSnapshot {
  return {
    ...snapshot,
    ...(snapshot.summary === undefined
      ? {}
      : { summary: { ...snapshot.summary } }),
  }
}

function cloneDbStats(stats: SearchDbStats | null): SearchDbStats | null {
  if (stats === null) return null
  return { ...stats }
}

function createAbortError(message = 'Task cancelled'): Error {
  const error = new Error(message)
  error.name = 'AbortError'
  return error
}

function isAbortLikeError(error: unknown): boolean {
  if (error instanceof Error && error.name === 'AbortError') return true
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code
    if (code === 'ABORT_ERR') return true
  }
  return false
}

function normalizeLocks(
  locks: readonly TaskLockRequirement[] | undefined,
): TaskLockRequirement[] {
  if (locks === undefined || locks.length === 0) return []
  // Deduplicate per resource (write wins) and sort by resource name so every
  // task acquires locks in the same global order.
  const merged = new Map<TaskLockResource, TaskLockMode>()
  for (const lock of locks) {
    const existing = merged.get(lock.resource)
    if (existing === 'write' || lock.mode === 'write') {
      merged.set(lock.resource, 'write')
    } else {
      merged.set(lock.resource, 'read')
    }
  }
  return [...merged.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([resource, mode]) => ({ resource, mode }))
}

function compareActiveTasks(
  a: PluginTaskSnapshot,
  b: PluginTaskSnapshot,
): number {
  const domainDiff = DOMAIN_PRIORITY[a.domain] - DOMAIN_PRIORITY[b.domain]
  if (domainDiff !== 0) return domainDiff
  const kindDiff = (KIND_PRIORITY[a.kind] ?? 0) - (KIND_PRIORITY[b.kind] ?? 0)
  if (kindDiff !== 0) return kindDiff
  const aTime = a.startedAt ?? a.createdAt
  const bTime = b.startedAt ?? b.createdAt
  if (aTime !== bTime) return aTime - bTime
  return a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0
}

function compareRecentTasks(
  a: PluginTaskSnapshot,
  b: PluginTaskSnapshot,
): number {
  const aTime = a.finishedAt ?? a.updatedAt
  const bTime = b.finishedAt ?? b.updatedAt
  if (aTime !== bTime) return bTime - aTime
  return a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0
}

/**
 * Unified background task scheduler and status aggregator.
 *
 * Local tasks acquire shared/exclusive resource locks atomically in sorted
 * order, with a FIFO barrier so a queued task cannot be starved by later
 * compatible tasks. External providers are merged read-only into status.
 */
export class PluginTaskHub {
  private readonly now: () => number
  private readonly activeTasks = new Map<string, ManagedTaskEntry>()
  private readonly queuedTasks: ManagedTaskEntry[] = []
  private readonly dedupeIndex = new Map<string, ManagedTaskEntry>()
  private readonly recentTasks: PluginTaskSnapshot[] = []
  private readonly heldLocks = new Map<TaskLockResource, LockState>()
  private readonly externalProviders = new Set<ExternalTaskProvider>()
  private seq = 0
  private disposed = false

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? (() => Date.now())
  }

  /** Register an external task provider (e.g., workspace search worker). */
  registerExternalProvider(provider: ExternalTaskProvider): () => void {
    this.externalProviders.add(provider)
    return () => {
      this.externalProviders.delete(provider)
    }
  }

  /** Submit a local async task governed by resource locks and optional deduplication. */
  submit<T>(options: SubmitTaskOptions<T>): SubmittedTaskHandle<T> {
    if (this.disposed) {
      throw new Error('PluginTaskHub has been disposed')
    }
    if (options.dedupeKey !== undefined) {
      const existing = this.dedupeIndex.get(options.dedupeKey)
      if (existing !== undefined && !existing.finished) {
        return {
          task: cloneTaskSnapshot(existing.snapshot),
          reused: true,
          promise: existing.promise as Promise<T>,
        }
      }
    }
    const now = this.now()
    this.seq += 1
    const taskId = `${options.domain}:${options.kind}:${now.toString(36)}-${this.seq}`
    const snapshot: PluginTaskSnapshot = {
      taskId,
      domain: options.domain,
      kind: options.kind,
      phase: 'queued',
      title: options.title,
      stage: 'queued',
      scopeLabel: options.scopeLabel ?? null,
      workspaceId: options.workspaceId ?? null,
      completed: 0,
      total: Math.max(0, options.total ?? 0),
      ...(options.indeterminate === undefined
        ? {}
        : { indeterminate: options.indeterminate }),
      failedCount: 0,
      cancellable: options.cancellable ?? true,
      error: null,
      createdAt: now,
      startedAt: null,
      updatedAt: now,
      finishedAt: null,
    }
    let resolve!: (value: unknown) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<unknown>((res, rej) => {
      resolve = res
      reject = rej
    })
    let resolveSettled!: () => void
    const settled = new Promise<void>((res) => {
      resolveSettled = res
    })
    const entry: ManagedTaskEntry = {
      snapshot,
      locks: normalizeLocks(options.locks),
      dedupeKey: options.dedupeKey,
      controller: new AbortController(),
      run: options.run as (ctx: TaskRunContext) => Promise<unknown>,
      onSummary: options.onSummary as
        | ((
            result: unknown,
          ) => Record<string, number | string | null> | undefined)
        | undefined,
      onComplete: options.onComplete as
        ((result: unknown, ctx: TaskRunContext) => void) | undefined,
      onCancelBeforeStart: options.onCancelBeforeStart,
      onError: options.onError,
      promise,
      resolve,
      reject,
      settled,
      resolveSettled,
      started: false,
      finished: false,
    }
    if (entry.dedupeKey !== undefined) {
      this.dedupeIndex.set(entry.dedupeKey, entry)
    }
    this.queuedTasks.push(entry)
    this.drainQueue()
    return {
      task: cloneTaskSnapshot(entry.snapshot),
      reused: false,
      promise: entry.promise as Promise<T>,
    }
  }

  /** Return a single task snapshot by id if known locally or externally. */
  getTask(taskId: string): PluginTaskSnapshot | null {
    const active = this.activeTasks.get(taskId)
    if (active !== undefined) return cloneTaskSnapshot(active.snapshot)
    const queued = this.queuedTasks.find((t) => t.snapshot.taskId === taskId)
    if (queued !== undefined) return cloneTaskSnapshot(queued.snapshot)
    const recent = this.recentTasks.find((t) => t.taskId === taskId)
    if (recent !== undefined) return cloneTaskSnapshot(recent)
    const status = this.getStatus()
    for (const list of [
      status.activeTasks,
      status.queuedTasks,
      status.recentTasks,
    ]) {
      const found = list.find((t) => t.taskId === taskId)
      if (found !== undefined) return found
    }
    return null
  }

  /** Aggregated status across local managed tasks and external providers. */
  getStatus(): PluginTasksStatusResult {
    const active: PluginTaskSnapshot[] = []
    const queued: PluginTaskSnapshot[] = []
    const recent: PluginTaskSnapshot[] = []
    const alerts: PluginTaskAlert[] = []
    let searchDbStats: SearchDbStats | null = null

    for (const entry of this.activeTasks.values()) {
      active.push(cloneTaskSnapshot(entry.snapshot))
    }
    for (const entry of this.queuedTasks) {
      queued.push(cloneTaskSnapshot(entry.snapshot))
    }
    for (const task of this.recentTasks) {
      recent.push(cloneTaskSnapshot(task))
    }

    for (const provider of this.externalProviders) {
      let state: ExternalTaskProviderState
      try {
        state = provider.getState()
      } catch {
        // A failing external provider must not hide local task status.
        continue
      }
      for (const task of state.activeTasks) active.push(cloneTaskSnapshot(task))
      for (const task of state.queuedTasks) queued.push(cloneTaskSnapshot(task))
      for (const task of state.recentTasks) recent.push(cloneTaskSnapshot(task))
      for (const alert of state.alerts) alerts.push({ ...alert })
      if (
        searchDbStats === null &&
        state.searchDbStats !== undefined &&
        state.searchDbStats !== null
      ) {
        searchDbStats = cloneDbStats(state.searchDbStats)
      }
    }

    active.sort(compareActiveTasks)
    recent.sort(compareRecentTasks)

    return {
      activeTasks: active,
      queuedTasks: queued,
      recentTasks: recent.slice(0, MAX_RECENT_PLUGIN_TASKS),
      alerts,
      searchDbStats,
      updatedAt: this.now(),
    }
  }

  /** Cancel a queued or running task by id (local or external). */
  async cancelTask(taskId: string): Promise<CancelPluginTaskResult> {
    const active = this.activeTasks.get(taskId)
    if (active !== undefined) {
      if (!active.finished && active.snapshot.phase === 'running') {
        active.snapshot.phase = 'cancelling'
        active.snapshot.updatedAt = this.now()
      }
      active.controller.abort(createAbortError())
      await active.settled
      return {
        cancelled: active.snapshot.phase === 'cancelled',
        task: cloneTaskSnapshot(active.snapshot),
      }
    }

    const queueIdx = this.queuedTasks.findIndex(
      (t) => t.snapshot.taskId === taskId,
    )
    if (queueIdx !== -1) {
      const [entry] = this.queuedTasks.splice(queueIdx, 1)
      if (entry !== undefined) {
        this.cancelQueuedEntry(entry)
        this.drainQueue()
        return {
          cancelled: true,
          task: cloneTaskSnapshot(entry.snapshot),
        }
      }
    }

    const recent = this.recentTasks.find((t) => t.taskId === taskId)
    if (recent !== undefined) {
      return {
        cancelled: recent.phase === 'cancelled',
        task: cloneTaskSnapshot(recent),
      }
    }

    // Route to external provider that owns the taskId.
    for (const provider of this.externalProviders) {
      if (provider.cancelTask === undefined) continue
      if (provider.ownsTask !== undefined) {
        if (!provider.ownsTask(taskId)) continue
        return await provider.cancelTask(taskId)
      }
    }
    for (const provider of this.externalProviders) {
      if (
        provider.cancelTask === undefined ||
        provider.ownsTask !== undefined
      ) {
        continue
      }
      try {
        return await provider.cancelTask(taskId)
      } catch (error) {
        if (error instanceof TaskNotFoundError) continue
        throw error
      }
    }

    throw new TaskNotFoundError(taskId)
  }

  /** Retry any degraded external workers and return the latest hub status. */
  async retryWorker(): Promise<PluginTasksStatusResult> {
    let retried = false
    let firstError: unknown = undefined
    for (const provider of this.externalProviders) {
      if (provider.retryWorker === undefined) continue
      try {
        await provider.retryWorker()
        retried = true
      } catch (error) {
        if (firstError === undefined) firstError = error
      }
    }
    if (!retried && firstError !== undefined) {
      throw firstError
    }
    return this.getStatus()
  }

  /** Cancel all queued and active local tasks and release references. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    const queued = this.queuedTasks.splice(0, this.queuedTasks.length)
    for (const entry of queued) {
      this.cancelQueuedEntry(entry)
    }
    const active = [...this.activeTasks.values()]
    for (const entry of active) {
      if (!entry.finished && entry.snapshot.phase === 'running') {
        entry.snapshot.phase = 'cancelling'
        entry.snapshot.updatedAt = this.now()
      }
      entry.controller.abort(createAbortError('PluginTaskHub disposed'))
    }
    await Promise.allSettled(active.map((entry) => entry.settled))
    this.externalProviders.clear()
    this.dedupeIndex.clear()
    this.heldLocks.clear()
  }

  private lockState(resource: TaskLockResource): LockState {
    let state = this.heldLocks.get(resource)
    if (state === undefined) {
      state = { readers: 0, writers: 0 }
      this.heldLocks.set(resource, state)
    }
    return state
  }

  private canAcquireLocks(
    locks: readonly TaskLockRequirement[],
    blockedReadResources: ReadonlySet<TaskLockResource>,
    blockedWriteResources: ReadonlySet<TaskLockResource>,
  ): boolean {
    for (const lock of locks) {
      const state = this.heldLocks.get(lock.resource)
      if (lock.mode === 'read') {
        if (blockedReadResources.has(lock.resource)) return false
        if (state !== undefined && state.writers > 0) return false
      } else {
        if (blockedWriteResources.has(lock.resource)) return false
        if (state !== undefined && (state.writers > 0 || state.readers > 0)) {
          return false
        }
      }
    }
    return true
  }

  private acquireLocks(locks: readonly TaskLockRequirement[]): void {
    for (const lock of locks) {
      const state = this.lockState(lock.resource)
      if (lock.mode === 'read') state.readers += 1
      else state.writers += 1
    }
  }

  private releaseLocks(locks: readonly TaskLockRequirement[]): void {
    for (const lock of locks) {
      const state = this.heldLocks.get(lock.resource)
      if (state === undefined) continue
      if (lock.mode === 'read') state.readers = Math.max(0, state.readers - 1)
      else state.writers = Math.max(0, state.writers - 1)
      if (state.readers === 0 && state.writers === 0) {
        this.heldLocks.delete(lock.resource)
      }
    }
  }

  private drainQueue(): void {
    if (this.disposed) return
    const blockedRead = new Set<TaskLockResource>()
    const blockedWrite = new Set<TaskLockResource>()
    let index = 0
    while (index < this.queuedTasks.length) {
      const entry = this.queuedTasks[index]!
      if (this.canAcquireLocks(entry.locks, blockedRead, blockedWrite)) {
        this.queuedTasks.splice(index, 1)
        this.startEntry(entry)
        continue
      }
      // FIFO barrier: prevent later tasks from starving this waiting task.
      for (const lock of entry.locks) {
        if (lock.mode === 'write') {
          blockedRead.add(lock.resource)
          blockedWrite.add(lock.resource)
        } else {
          blockedWrite.add(lock.resource)
        }
      }
      index += 1
    }
  }

  private startEntry(entry: ManagedTaskEntry): void {
    const now = this.now()
    entry.started = true
    entry.snapshot.phase = 'running'
    entry.snapshot.stage =
      entry.snapshot.stage === 'queued' ? 'running' : entry.snapshot.stage
    entry.snapshot.startedAt = now
    entry.snapshot.updatedAt = now
    this.acquireLocks(entry.locks)
    this.activeTasks.set(entry.snapshot.taskId, entry)

    const ctx: TaskRunContext = {
      taskId: entry.snapshot.taskId,
      signal: entry.controller.signal,
      updateProgress: (patch) => {
        if (entry.finished) return
        if (patch.stage !== undefined) entry.snapshot.stage = patch.stage
        if (patch.scopeLabel !== undefined)
          entry.snapshot.scopeLabel = patch.scopeLabel
        if (patch.workspaceId !== undefined)
          entry.snapshot.workspaceId = patch.workspaceId
        if (patch.completed !== undefined)
          entry.snapshot.completed = Math.max(0, patch.completed)
        if (patch.total !== undefined)
          entry.snapshot.total = Math.max(0, patch.total)
        if (patch.indeterminate !== undefined)
          entry.snapshot.indeterminate = patch.indeterminate
        if (patch.failedCount !== undefined)
          entry.snapshot.failedCount = Math.max(0, patch.failedCount)
        if (patch.summary !== undefined) {
          entry.snapshot.summary = {
            ...(entry.snapshot.summary ?? {}),
            ...patch.summary,
          }
        }
        entry.snapshot.updatedAt = this.now()
      },
    }

    void (async () => {
      let result: unknown
      let succeeded = false
      let thrown: unknown = undefined
      try {
        if (entry.controller.signal.aborted) {
          throw createAbortError()
        }
        result = await entry.run(ctx)
        succeeded = true
      } catch (error) {
        thrown = error
      }
      const finishedAt = this.now()
      entry.finished = true
      entry.snapshot.finishedAt = finishedAt
      entry.snapshot.updatedAt = finishedAt
      this.activeTasks.delete(entry.snapshot.taskId)
      this.releaseLocks(entry.locks)
      if (
        entry.dedupeKey !== undefined &&
        this.dedupeIndex.get(entry.dedupeKey) === entry
      ) {
        this.dedupeIndex.delete(entry.dedupeKey)
      }

      if (succeeded && !entry.controller.signal.aborted) {
        entry.snapshot.phase = 'completed'
        entry.snapshot.error = null
        if (entry.onSummary !== undefined) {
          try {
            const extra = entry.onSummary(result)
            if (extra !== undefined) {
              entry.snapshot.summary = {
                ...(entry.snapshot.summary ?? {}),
                ...extra,
              }
            }
          } catch {
            // Summary hook failure must not change task completion.
          }
        }
        if (entry.onComplete !== undefined) {
          try {
            entry.onComplete(result, ctx)
          } catch {
            // Completion hook failure must not change task completion.
          }
        }
        this.recordRecent(entry.snapshot)
        entry.resolve(result)
      } else if (entry.controller.signal.aborted || isAbortLikeError(thrown)) {
        entry.snapshot.phase = 'cancelled'
        entry.snapshot.error = null
        if (entry.onError !== undefined) {
          try {
            entry.onError(thrown ?? createAbortError(), true)
          } catch {
            // Error hook failure must not mask cancellation.
          }
        }
        this.recordRecent(entry.snapshot)
        entry.reject(thrown ?? createAbortError())
      } else {
        entry.snapshot.phase = 'failed'
        entry.snapshot.error = errorMessage(thrown)
        if (entry.onError !== undefined) {
          try {
            entry.onError(thrown, false)
          } catch {
            // Error hook failure must not mask the original task error.
          }
        }
        this.recordRecent(entry.snapshot)
        entry.reject(thrown)
      }

      entry.resolveSettled()
      this.drainQueue()
    })()
  }

  private cancelQueuedEntry(entry: ManagedTaskEntry): void {
    const now = this.now()
    entry.finished = true
    entry.controller.abort(createAbortError())
    entry.snapshot.phase = 'cancelled'
    entry.snapshot.stage = 'cancelled'
    entry.snapshot.error = null
    entry.snapshot.updatedAt = now
    entry.snapshot.finishedAt = now
    if (
      entry.dedupeKey !== undefined &&
      this.dedupeIndex.get(entry.dedupeKey) === entry
    ) {
      this.dedupeIndex.delete(entry.dedupeKey)
    }
    if (entry.onCancelBeforeStart !== undefined) {
      try {
        entry.onCancelBeforeStart()
      } catch {
        // Best-effort hook; cancellation state is already final.
      }
    }
    this.recordRecent(entry.snapshot)
    // Mark promise rejection handled by callers; avoid crashing on unawaited background tasks
    // by having startBackgroundScan attach a catch handler.
    entry.reject(createAbortError())
    entry.resolveSettled()
  }

  private recordRecent(snapshot: PluginTaskSnapshot): void {
    this.recentTasks.unshift(cloneTaskSnapshot(snapshot))
    if (this.recentTasks.length > MAX_RECENT_PLUGIN_TASKS) {
      this.recentTasks.length = MAX_RECENT_PLUGIN_TASKS
    }
  }
}

export function isAbortError(error: unknown): boolean {
  return isAbortLikeError(error)
}

export type { PluginTaskPhase }
