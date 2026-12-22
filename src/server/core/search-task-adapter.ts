/**
 * Adapter bridging `WorkspaceSearchController` (worker-backed search index)
 * into `PluginTaskHub` as an `ExternalTaskProvider`.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {
  CancelPluginTaskResult,
  IndexTaskKind,
  IndexTaskPhase,
  IndexTaskSnapshot,
  IndexWorkerStatus,
  PluginTaskAlert,
  PluginTaskKind,
  PluginTaskPhase,
  PluginTaskSnapshot,
} from '../../types.ts'
import { SearchEngineUnavailableError } from '../errors.ts'
import {
  getWorkspaceSearchController,
  type WorkspaceSearchController,
} from '../routes.ts'
import type {
  ExternalTaskProvider,
  ExternalTaskProviderState,
} from './task-hub.ts'

function mapIndexKind(kind: IndexTaskKind): PluginTaskKind {
  switch (kind) {
    case 'workspace_incremental':
      return 'search_incremental'
    case 'workspace_rebuild':
      return 'search_rebuild'
    case 'session_reindex':
      return 'search_session_reindex'
    case 'workspace_clear':
      return 'search_clear'
    case 'db_compact':
      return 'search_compact'
  }
}

function titleForKind(kind: PluginTaskKind): string {
  switch (kind) {
    case 'search_incremental':
      return 'Index workspace'
    case 'search_rebuild':
      return 'Rebuild workspace index'
    case 'search_session_reindex':
      return 'Reindex session'
    case 'search_clear':
      return 'Clear workspace index'
    case 'search_compact':
      return 'Compact search index'
    default:
      return 'Search index task'
  }
}

function mapIndexPhase(phase: IndexTaskPhase): PluginTaskPhase {
  switch (phase) {
    case 'queued':
      return 'queued'
    case 'scanning':
    case 'indexing':
    case 'compacting':
      return 'running'
    case 'completed':
      return 'completed'
    case 'cancelled':
      return 'cancelled'
    case 'failed':
      return 'failed'
  }
}

/**
 * Convert one `IndexTaskSnapshot` into a unified `PluginTaskSnapshot`.
 * `cancelling` promotes a still-running task to the cancelling phase while
 * cancellation is in flight; progress totals stay as reported by the worker.
 */
export function mapIndexTaskSnapshot(
  task: IndexTaskSnapshot,
  options: { cancelling?: boolean } = {},
): PluginTaskSnapshot {
  const kind = mapIndexKind(task.kind)
  const basePhase = mapIndexPhase(task.phase)
  const phase: PluginTaskPhase =
    options.cancelling === true && basePhase === 'running'
      ? 'cancelling'
      : basePhase
  const summary: Record<string, number | string | null> | undefined =
    task.reclaimedBytes !== undefined && task.reclaimedBytes !== null
      ? { reclaimedBytes: task.reclaimedBytes }
      : undefined
  const isPending =
    phase === 'queued' || phase === 'running' || phase === 'cancelling'
  return {
    taskId: task.taskId,
    domain: 'searchIndex',
    kind,
    phase,
    title: titleForKind(kind),
    stage: task.phase,
    scopeLabel:
      task.workspaceTitle ?? task.sessionId ?? task.workspaceId ?? null,
    workspaceId: task.workspaceId,
    completed: task.progressCompleted,
    total: task.progressTotal,
    indeterminate: task.progressTotal <= 0 && isPending,
    failedCount: task.failedCount,
    cancellable: task.cancellable,
    error: task.error,
    ...(summary === undefined ? {} : { summary }),
    createdAt: task.createdAt,
    startedAt: task.startedAt,
    updatedAt: task.updatedAt,
    finishedAt: task.finishedAt,
  }
}

function buildAlerts(
  status: IndexWorkerStatus,
  now: number,
): PluginTaskAlert[] {
  const alerts: PluginTaskAlert[] = []
  if (status.workerState === 'degraded') {
    alerts.push({
      id: 'search-worker-degraded',
      domain: 'searchIndex',
      severity: 'error',
      message:
        status.lastError ??
        'Search index worker is degraded after repeated failures.',
      retryable: true,
      createdAt: now,
    })
  } else if (status.workerState === 'restarting') {
    alerts.push({
      id: 'search-worker-restarting',
      domain: 'searchIndex',
      severity: 'warn',
      message: status.lastError ?? 'Search index worker is restarting.',
      retryable: false,
      createdAt: now,
    })
  }
  return alerts
}

function emptyState(): ExternalTaskProviderState {
  return {
    activeTasks: [],
    queuedTasks: [],
    recentTasks: [],
    alerts: [],
    searchDbStats: null,
  }
}

/** Overrides used by tests or custom hosts when resolving the search controller. */
export interface SearchTaskAdapterOptions {
  /** Override resolver for tests; defaults to `getWorkspaceSearchController(ctx)`. */
  resolveController?: () => WorkspaceSearchController | undefined
  now?: () => number
}

/**
 * Build an `ExternalTaskProvider` backed by the host's mounted search engine.
 * Status queries return an empty state when no controller is mounted; actions
 * that need the controller throw `SearchEngineUnavailableError`.
 */
export function createSearchTaskProvider(
  ctx: Context,
  options: SearchTaskAdapterOptions = {},
): ExternalTaskProvider {
  const resolve =
    options.resolveController ?? (() => getWorkspaceSearchController(ctx))
  const now = options.now ?? (() => Date.now())

  return {
    domain: 'searchIndex',
    getState(): ExternalTaskProviderState {
      const controller = resolve()
      if (controller === undefined) return emptyState()
      const status = controller.getWorkerStatus()
      return {
        activeTasks:
          status.activeTask !== null
            ? [mapIndexTaskSnapshot(status.activeTask)]
            : [],
        queuedTasks: status.queuedTasks.map((task) =>
          mapIndexTaskSnapshot(task),
        ),
        recentTasks: status.recentTasks.map((task) =>
          mapIndexTaskSnapshot(task),
        ),
        alerts: buildAlerts(status, now()),
        searchDbStats: status.dbStats,
      }
    },
    ownsTask(taskId: string): boolean {
      const controller = resolve()
      if (controller === undefined) return false
      const status = controller.getWorkerStatus()
      if (status.activeTask?.taskId === taskId) return true
      if (status.queuedTasks.some((t) => t.taskId === taskId)) return true
      if (status.recentTasks.some((t) => t.taskId === taskId)) return true
      return false
    },
    async cancelTask(taskId: string): Promise<CancelPluginTaskResult> {
      const controller = resolve()
      if (controller === undefined) {
        throw new SearchEngineUnavailableError()
      }
      const before = controller.getWorkerStatus()
      const wasActive = before.activeTask?.taskId === taskId
      const wasQueued = before.queuedTasks.some((t) => t.taskId === taskId)
      const raw = await controller.cancelTask(taskId)
      const mapped = mapIndexTaskSnapshot(raw, { cancelling: wasActive })
      return {
        cancelled: wasActive || wasQueued || mapped.phase === 'cancelled',
        task: mapped,
      }
    },
    async retryWorker(): Promise<void> {
      const controller = resolve()
      if (controller === undefined || controller.retryWorker === undefined) {
        throw new SearchEngineUnavailableError()
      }
      await controller.retryWorker()
    },
  }
}
