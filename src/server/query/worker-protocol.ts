/**
 * Shared RPC protocol between the host main thread and the isolated SQLite
 * `worker_threads` worker.
 *
 * Zero `@deepseek-ai/*` runtime dependencies.
 */
import type {
  FallbackWorkspaceConfigRow,
  JournalMode,
  SearchDbStats,
} from './db.ts'
import type { RawSessionExtractInput } from './extractor.ts'
import type { FtsBucketColumn } from './tokenizer-core.ts'

/** Kinds of index-maintenance work queued through the engine task queue. */
export type IndexTaskKind =
  | 'workspace_incremental'
  | 'workspace_rebuild'
  | 'session_reindex'
  | 'workspace_clear'
  | 'db_compact'

/** Lifecycle phases reported for one index task. */
export type IndexTaskPhase =
  | 'queued'
  | 'scanning'
  | 'indexing'
  | 'compacting'
  | 'completed'
  | 'cancelled'
  | 'failed'

/**
 * Worker lifecycle: `starting`/`restarting` during spawn and backoff,
 * `ready` while serving, `degraded` after restart attempts are exhausted,
 * and `stopped` after close.
 */
export type IndexWorkerState =
  'starting' | 'ready' | 'restarting' | 'degraded' | 'stopped'

/** Request payloads accepted by the worker; every request carries an id. */
export type WorkerRequest =
  | {
      id: number
      type: 'init'
      dbPath: string
      journalMode: JournalMode
      tokenizerVersion: string
    }
  | {
      id: number
      type: 'queryCandidates'
      ftsMatch: string
      columns: FtsBucketColumn[]
      workspaceIds: string[]
      origins: string[]
      limit: number
    }
  | {
      id: number
      type: 'writeSessionsBatch'
      taskId?: string
      workspaceId: string
      sessions: RawSessionExtractInput[]
      includeToolResult: boolean
    }
  | {
      id: number
      type: 'deleteSessions'
      taskId?: string
      sessionIds: string[]
    }
  | {
      id: number
      type: 'clearWorkspace'
      taskId: string
      workspaceId: string
    }
  | {
      id: number
      type: 'compact'
      taskId: string
      forceFullVacuum: boolean
      incrementalPages?: number
    }
  | { id: number; type: 'getDbStats' }
  | { id: number; type: 'getDataVersion' }
  | { id: number; type: 'getWorkspaceGenerations'; workspaceIds?: string[] }
  | { id: number; type: 'listIndexedSessionsForWorkspace'; workspaceId: string }
  | { id: number; type: 'getIndexedSession'; sessionId: string }
  | { id: number; type: 'getWorkspaceSummaryStats' }
  | { id: number; type: 'getFallbackWorkspaceConfig'; workspaceId: string }
  | { id: number; type: 'listFallbackWorkspaceConfigs' }
  | {
      id: number
      type: 'upsertFallbackWorkspaceConfig'
      config: FallbackWorkspaceConfigRow
    }
  | { id: number; type: 'deleteFallbackWorkspaceConfig'; workspaceId: string }
  | { id: number; type: 'cancelTask'; taskId: string }
  | { id: number; type: 'shutdown' }

/** Correlated success/failure reply to one {@link WorkerRequest}. */
export type WorkerResponse =
  | { id: number; ok: true; data: unknown }
  | { id: number; ok: false; code: string; message: string }

/** Uncorrelated worker notifications (ready, progress, stats, logs). */
export type WorkerEvent =
  | {
      type: 'ready'
      schemaVersion: string
      rebuilt: boolean
      reclaimedBytesOnRebuild: number
    }
  | {
      type: 'progress'
      taskId: string
      phase: IndexTaskPhase
      completed: number
      total: number
      failed: number
    }
  | { type: 'dbStatsChanged'; dbStats: SearchDbStats }
  | { type: 'log'; level: 'info' | 'warn' | 'error'; message: string }

/** Discriminated envelope posted from the worker to the main thread. */
export type WorkerOutboundMessage =
  | { kind: 'response'; response: WorkerResponse }
  | { kind: 'event'; event: WorkerEvent }

/**
 * High-priority requests jump ahead of queued batch work (`writeSessionsBatch`,
 * `clearWorkspace`, `compact`) so search latency stays low during backfills.
 */
export function isHighPriorityRequest(request: WorkerRequest): boolean {
  switch (request.type) {
    case 'init':
    case 'queryCandidates':
    case 'deleteSessions':
    case 'getDbStats':
    case 'getDataVersion':
    case 'getWorkspaceGenerations':
    case 'listIndexedSessionsForWorkspace':
    case 'getIndexedSession':
    case 'getWorkspaceSummaryStats':
    case 'getFallbackWorkspaceConfig':
    case 'listFallbackWorkspaceConfigs':
    case 'upsertFallbackWorkspaceConfig':
    case 'deleteFallbackWorkspaceConfig':
      return true
    case 'writeSessionsBatch':
    case 'clearWorkspace':
    case 'compact':
      return false
    case 'cancelTask':
    case 'shutdown':
      return true
  }
}
