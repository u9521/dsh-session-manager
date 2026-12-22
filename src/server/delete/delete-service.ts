/**
 * Archived-session listing, deletion inspection, and physical JSONL deletion.
 *
 * Deletion safety is driven by the reverse parent tree built from each stored
 * header's parentSession field (never by fork-inherited subagent catalogs):
 * subagent and side descendants cascade, rewind (and legacy fork) children
 * require an explicit keep/delete decision, and schedule tasks plus live work
 * are surfaced as blockers before any file is touched.
 */
import { readdir, rm, stat as fsStat } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {
  SessionHandle,
  SessionPersistenceSnapshot,
} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-session-title'
import type {} from '@deepseek-ai/dsh-workspace'
import type { Workspace, WorkspaceRegistry } from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-schedule'
import type { ScheduleCatalogEntry } from '@deepseek-ai/dsh-schedule'
import type {} from '@deepseek-ai/dsh-storage-domain'
import type {
  ArchivedSessionItem,
  ArchivedSessionsListResult,
  DeleteCascadeItem,
  DeleteExecuteRequest,
  DeleteExecuteResult,
  DeleteExecutionError,
  DeleteInspectRequest,
  DeleteInspectResult,
  DeleteInspectSummary,
  DeleteRewindBlocker,
  DeleteScheduleBlocker,
  DeleteScheduleRelation,
  DeleteTargetItem,
  DeletedSessionOutcome,
  RewindDecision,
  SessionOrigin,
  UnarchiveSessionError,
  UnarchiveSessionsRequest,
  UnarchiveSessionsResult,
} from '../../types.ts'
import {
  buildReverseParentTree,
  countDescendantsByOrigin,
  planArchiveDeletion,
  sortLeafToRoot,
  type ArchiveDeletionPlan,
  type TreeSessionNode,
} from '../../shared/tree.ts'
import {
  ConfirmationRequiredError,
  DeleteInProgressError,
  SessionActiveError,
  SessionManagerError,
  SessionNotArchivedError,
  SessionNotFoundError,
  UnsupportedBackendError,
  errorMessage,
} from '../errors.ts'
import { checkStopGate } from '../core/stop-gate.ts'
import type { AgentDisposeTracker } from '../core/agent-tracker.ts'
import type { PluginTaskHub, TaskProgressPatch } from '../core/task-hub.ts'
import {
  detectBackend,
  isSessionLive,
  isSessionRunning,
  readSessionTitle,
} from '../upgrade/metadata.ts'
import { getWorkspaceSearchController } from '../routes.ts'

export interface ArchiveDeleteServiceOptions {
  agentTracker: AgentDisposeTracker
  /** Best-effort hook invoked after at least one session was deleted. */
  onSessionsDeleted?: (sessionIds: readonly string[]) => Promise<void> | void
  /** Optional unified task hub for lock coordination and progress tracking. */
  taskHub?: PluginTaskHub
}

interface DeleteTreeNode extends TreeSessionNode {
  readonly sessionId: string
  readonly parentSessionId: string | null
  readonly origin: SessionOrigin | null
  readonly createdAt: number | null
  sizeBytes: number
}

type ScheduleId = Parameters<Context['schedule']['edit']>[0]['id']

interface WorkspaceRef {
  workspaceId: string | null
  workspaceTitle: string | null
}

interface InspectInternal {
  result: DeleteInspectResult
  plan: ArchiveDeletionPlan
  nodesById: Map<string, DeleteTreeNode>
  snapshotById: Map<string, SessionPersistenceSnapshot>
  sizeById: Map<string, number>
  titleFor: (id: string) => string | null
}

type OptionalServiceName = 'workspaceRegistry' | 'schedule' | 'storageDomain'

function optionalService<K extends OptionalServiceName>(
  ctx: Context,
  name: K,
): Context[K] | undefined {
  const getter = (ctx as { get?: (name: string) => unknown }).get
  if (typeof getter === 'function') {
    try {
      const value = getter.call(ctx, name)
      if (value !== undefined) return value as Context[K]
    } catch {
      // Optional host service lookup; fall through to direct property access.
    }
  }
  try {
    return (ctx as unknown as Record<string, unknown>)[name] as
      Context[K] | undefined
  } catch {
    return undefined
  }
}

function isErrnoCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === code
  )
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  if (reason instanceof Error) return reason
  const error = new Error('Archive deletion cancelled')
  error.name = 'AbortError'
  return error
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw abortError(signal)
}

/**
 * Sum the size of every regular file below dirPath. Missing directories
 * resolve to 0; other filesystem failures propagate to the caller.
 */
export async function measureDirectoryBytes(dirPath: string): Promise<number> {
  let total = 0
  const walk = async (dir: string): Promise<void> => {
    let entries: Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT') || isErrnoCode(error, 'ENOTDIR')) {
        return
      }
      throw error
    }
    for (const entry of entries) {
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(fullPath)
        continue
      }
      if (!entry.isFile()) continue
      try {
        const info = await fsStat(fullPath)
        if (info.isFile()) total += info.size
      } catch (error) {
        if (!isErrnoCode(error, 'ENOENT')) throw error
      }
    }
  }
  try {
    await walk(dirPath)
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return 0
    throw error
  }
  return total
}

function normalizeRequestedIds(ids: readonly string[] | undefined): string[] {
  if (!Array.isArray(ids)) {
    throw new SessionManagerError(
      'invalid_request',
      'sessionIds must be a non-empty array of non-empty strings.',
    )
  }
  const seen = new Set<string>()
  const result: string[] = []
  for (const id of ids) {
    if (typeof id !== 'string' || id.trim().length === 0) {
      throw new SessionManagerError(
        'invalid_request',
        'sessionIds must be a non-empty array of non-empty strings.',
      )
    }
    if (seen.has(id)) continue
    seen.add(id)
    result.push(id)
  }
  if (result.length === 0) {
    throw new SessionManagerError(
      'invalid_request',
      'sessionIds must be a non-empty array of non-empty strings.',
    )
  }
  return result
}

function normalizeOptionalIds(ids: readonly string[] | undefined): string[] {
  if (!Array.isArray(ids)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const id of ids) {
    if (typeof id !== 'string' || id.length === 0) continue
    if (seen.has(id)) continue
    seen.add(id)
    result.push(id)
  }
  return result
}

function classifyDeleteError(error: unknown, fallback: string): string {
  if (typeof error === 'object' && error !== null) {
    const name = (error as { name?: unknown }).name
    if (name === 'SessionAlreadyOwnedError') return 'session_already_owned'
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' && code.length > 0) return code
  }
  return fallback
}

function compareArchivedItems(
  a: ArchivedSessionItem,
  b: ArchivedSessionItem,
): number {
  const aCreated = a.createdAt
  const bCreated = b.createdAt
  if (aCreated === null && bCreated === null) {
    return a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0
  }
  if (aCreated === null) return 1
  if (bCreated === null) return -1
  if (aCreated !== bCreated) return bCreated - aCreated
  return a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0
}

function safeWorkspaceList(
  registry: WorkspaceRegistry | undefined,
): Workspace[] {
  if (registry === undefined || typeof registry.list !== 'function') return []
  try {
    const list = registry.list()
    return Array.isArray(list) ? list : []
  } catch {
    // Registry listing is optional; treat failures as no workspaces.
    return []
  }
}

function buildWorkspaceMap(
  workspaces: readonly Workspace[],
): Map<string, WorkspaceRef> {
  const map = new Map<string, WorkspaceRef>()
  for (const workspace of workspaces) {
    const ref: WorkspaceRef = {
      workspaceId: String(workspace.id),
      workspaceTitle: workspace.title,
    }
    for (const sessionId of workspace.sessionIds ?? []) {
      const id = String(sessionId)
      if (!map.has(id)) map.set(id, ref)
    }
  }
  return map
}

function workspaceFor(
  map: ReadonlyMap<string, WorkspaceRef>,
  workspaces: readonly Workspace[],
  sessionId: string,
  cwd: string | null,
): WorkspaceRef {
  const direct = map.get(sessionId)
  if (direct !== undefined) return direct
  if (cwd !== null) {
    for (const workspace of workspaces) {
      if (workspace.path === cwd) {
        return {
          workspaceId: String(workspace.id),
          workspaceTitle: workspace.title,
        }
      }
    }
  }
  return { workspaceId: null, workspaceTitle: null }
}

async function fetchAllScheduleTasks(
  schedule: Context['schedule'],
  signal: AbortSignal | undefined,
): Promise<ScheduleCatalogEntry[]> {
  if (typeof schedule.catalog === 'function') {
    try {
      return await schedule.catalog()
    } catch {
      if (signal?.aborted === true) throw abortError(signal)
      // Fall through to the paginated list when catalog is unavailable.
    }
  }
  if (typeof schedule.list !== 'function') return []
  const all: ScheduleCatalogEntry[] = []
  let offset = 0
  const limit = 500
  while (true) {
    throwIfAborted(signal)
    const page = await schedule.list({ limit, offset })
    const items = page.items ?? []
    all.push(...items)
    offset += items.length
    if (items.length === 0) break
    if (offset >= page.total) break
    if (page.shown < limit) break
  }
  return all
}

/**
 * Archive listing, inspection, and permanent deletion for the JSONL backend.
 *
 * Physical deletion is serialized by an in-instance guard and the hub's
 * `fs:sessions` write lock, runs leaf-to-root, and removes a session directory
 * only after acquiring its exclusive persistence write lease. Metadata detach,
 * unarchive, and storage-domain cleanup follow the file removal and record
 * per-item errors so one failure cannot discard the rest of the result.
 */
export class ArchiveDeleteService {
  private readonly ctx: Context
  private readonly agentTracker: AgentDisposeTracker
  private readonly onSessionsDeleted:
    ((sessionIds: readonly string[]) => Promise<void> | void) | undefined
  private readonly taskHub: PluginTaskHub | undefined
  private executing = false

  constructor(ctx: Context, options: ArchiveDeleteServiceOptions) {
    this.ctx = ctx
    this.agentTracker = options.agentTracker
    this.onSessionsDeleted = options.onSessionsDeleted
    this.taskHub = options.taskHub
  }

  /** List every archived session with descendant counts and directory sizes. */
  async listArchived(
    signal?: AbortSignal,
  ): Promise<ArchivedSessionsListResult> {
    throwIfAborted(signal)
    const snapshots = await this.ctx.sessionPersistence.list({ signal })
    const { backend } = detectBackend(snapshots)
    const scannedAt = Date.now()
    if (backend !== 'jsonl') {
      return {
        backend,
        sessions: [],
        totalArchived: 0,
        totalBytes: 0,
        totalCascadeDescendants: 0,
        liveCount: 0,
        scannedAt,
      }
    }

    const registry = optionalService(this.ctx, 'workspaceRegistry')
    const archivedIds: string[] = []
    const archivedSeen = new Set<string>()
    for (const id of registry?.archivedSessionIds ?? []) {
      const key = String(id)
      if (archivedSeen.has(key)) continue
      archivedSeen.add(key)
      archivedIds.push(key)
    }
    const workspaces = safeWorkspaceList(registry)
    const workspaceMap = buildWorkspaceMap(workspaces)

    const snapshotById = new Map<string, SessionPersistenceSnapshot>()
    for (const snapshot of snapshots) {
      snapshotById.set(String(snapshot.header.id), snapshot)
    }
    const nodes: DeleteTreeNode[] = []
    for (const snapshot of snapshots) {
      nodes.push({
        sessionId: String(snapshot.header.id),
        parentSessionId: snapshot.header.parentSession ?? null,
        origin: snapshot.header.origin ?? null,
        createdAt: snapshot.header.createdAt ?? null,
        sizeBytes: 0,
      })
    }
    for (const id of archivedIds) {
      if (!snapshotById.has(id)) {
        nodes.push({
          sessionId: id,
          parentSessionId: null,
          origin: null,
          createdAt: null,
          sizeBytes: 0,
        })
      }
    }
    const childrenByParent = buildReverseParentTree(nodes)

    const items = await Promise.all(
      archivedIds.map(async (id): Promise<ArchivedSessionItem> => {
        throwIfAborted(signal)
        const snapshot = snapshotById.get(id)
        if (snapshot === undefined) {
          const ref = workspaceFor(workspaceMap, workspaces, id, null)
          return {
            sessionId: id,
            title: null,
            cwd: null,
            origin: null,
            parentSessionId: null,
            workspaceId: ref.workspaceId,
            workspaceTitle: ref.workspaceTitle,
            formatStatus: null,
            path: null,
            sizeBytes: 0,
            createdAt: null,
            live: isSessionLive(this.ctx, id),
            running: isSessionRunning(this.ctx, id),
            missingOnDisk: true,
            descendants: countDescendantsByOrigin(id, childrenByParent),
          }
        }
        const location = snapshot.location
        const path = location?.kind === 'jsonl' ? location.path : null
        let sizeBytes = 0
        if (path !== null) {
          try {
            sizeBytes = await measureDirectoryBytes(dirname(path))
          } catch {
            // Directory size is advisory; keep listing with zero bytes.
            sizeBytes = 0
          }
        }
        const header = snapshot.header
        const ref = workspaceFor(
          workspaceMap,
          workspaces,
          id,
          header.cwd ?? null,
        )
        return {
          sessionId: id,
          title: readSessionTitle(this.ctx, header),
          cwd: header.cwd ?? null,
          origin: header.origin ?? null,
          parentSessionId: header.parentSession ?? null,
          workspaceId: ref.workspaceId,
          workspaceTitle: ref.workspaceTitle,
          formatStatus: snapshot.formatStatus ?? null,
          path,
          sizeBytes,
          createdAt: header.createdAt ?? null,
          live: isSessionLive(this.ctx, id),
          running: isSessionRunning(this.ctx, id),
          missingOnDisk: false,
          descendants: countDescendantsByOrigin(id, childrenByParent),
        }
      }),
    )
    items.sort(compareArchivedItems)

    let totalBytes = 0
    let totalCascadeDescendants = 0
    let liveCount = 0
    for (const item of items) {
      totalBytes += item.sizeBytes
      totalCascadeDescendants +=
        item.descendants.subagentCount + item.descendants.sideCount
      if (item.live) liveCount += 1
    }
    return {
      backend,
      sessions: items,
      totalArchived: items.length,
      totalBytes,
      totalCascadeDescendants,
      liveCount,
      scannedAt,
    }
  }

  /** Preview one archive deletion request without touching any files. */
  async inspectDelete(
    request: DeleteInspectRequest,
    signal?: AbortSignal,
  ): Promise<DeleteInspectResult> {
    const internal = await this.inspectInternal(request, signal)
    return internal.result
  }

  /**
   * Remove the archive flag from one or more sessions (idempotent for ids that
   * are not currently archived) and best-effort refresh the workspace search
   * index for sessions that changed.
   */
  async unarchiveSessions(
    request: UnarchiveSessionsRequest,
    signal?: AbortSignal,
  ): Promise<UnarchiveSessionsResult> {
    throwIfAborted(signal)
    const requestedIds = normalizeRequestedIds(request.sessionIds)
    const registry = optionalService(this.ctx, 'workspaceRegistry')
    if (
      registry === undefined ||
      typeof registry.unarchiveSession !== 'function'
    ) {
      throw new UnsupportedBackendError(
        'Workspace registry is unavailable or does not support unarchiving sessions.',
      )
    }
    const archivedSet = new Set(
      (registry.archivedSessionIds ?? []).map((id) => String(id)),
    )
    const unarchivedSessionIds: string[] = []
    const skippedSessionIds: string[] = []
    const errors: UnarchiveSessionError[] = []
    for (const id of requestedIds) {
      throwIfAborted(signal)
      if (!archivedSet.has(id)) {
        skippedSessionIds.push(id)
        continue
      }
      try {
        await registry.unarchiveSession(SessionId(id))
        unarchivedSessionIds.push(id)
        archivedSet.delete(id)
      } catch (error) {
        errors.push({
          sessionId: id,
          code: classifyDeleteError(error, 'unarchive_failed'),
          message: errorMessage(error),
        })
      }
    }
    const archivedSessionIds = (registry.archivedSessionIds ?? []).map((id) =>
      String(id),
    )
    if (unarchivedSessionIds.length > 0) {
      try {
        await getWorkspaceSearchController(this.ctx)?.refreshSessions?.(
          unarchivedSessionIds,
        )
      } catch {
        // Search index refresh is best-effort after unarchive.
      }
    }
    return {
      unarchivedSessionIds,
      skippedSessionIds,
      archivedSessionIds,
      errors,
    }
  }

  /**
   * Permanently delete archived sessions after validating every confirmation
   * and stop-gate check. Files are removed leaf-to-root under an exclusive
   * write lease; kept rewind subtrees are never modified.
   */
  async executeDelete(
    request: DeleteExecuteRequest,
    signal?: AbortSignal,
    taskHubOverride?: PluginTaskHub,
  ): Promise<DeleteExecuteResult> {
    // Serialize execute calls in this service; the task hub adds the
    // cross-service fs:sessions write lock when configured.
    if (this.executing) throw new DeleteInProgressError()
    this.executing = true
    try {
      const rewindDecisions: Record<string, RewindDecision> = {}
      for (const [id, decision] of Object.entries(
        request.rewindDecisions ?? {},
      )) {
        if (decision !== 'keep' && decision !== 'delete') {
          throw new SessionManagerError(
            'invalid_request',
            'rewindDecisions must map session ids to "keep" or "delete".',
          )
        }
        rewindDecisions[id] = decision
      }
      const deleteRewindIds = Object.entries(rewindDecisions)
        .filter(([, decision]) => decision === 'delete')
        .map(([id]) => id)
      const internal = await this.inspectInternal(
        { sessionIds: request.sessionIds, deleteRewindIds },
        signal,
      )
      const plan = internal.result

      const missingRewindIds: string[] = []
      for (const blocker of plan.rewindBlockers) {
        const decision = rewindDecisions[blocker.sessionId]
        if (decision !== 'keep' && decision !== 'delete') {
          missingRewindIds.push(blocker.sessionId)
        }
      }
      if (missingRewindIds.length > 0) {
        throw new ConfirmationRequiredError(
          'Explicit keep/delete decisions are required for rewind descendants: ' +
            missingRewindIds.join(', '),
          { missingRewindIds },
        )
      }

      const allowedScheduleIds = new Set(
        plan.scheduleBlockers.map((blocker) => blocker.id),
      )
      const confirmedScheduleIds: string[] = []
      const confirmedScheduleSet = new Set<string>()
      for (const id of normalizeOptionalIds(request.deleteScheduleIds)) {
        if (!allowedScheduleIds.has(id) || confirmedScheduleSet.has(id)) {
          continue
        }
        confirmedScheduleSet.add(id)
        confirmedScheduleIds.push(id)
      }
      const missingScheduleIds: string[] = []
      for (const blocker of plan.scheduleBlockers) {
        if (blocker.required && !confirmedScheduleSet.has(blocker.id)) {
          missingScheduleIds.push(blocker.id)
        }
      }
      if (missingScheduleIds.length > 0) {
        throw new ConfirmationRequiredError(
          'Required schedule tasks must be confirmed for deletion: ' +
            missingScheduleIds.join(', '),
          { missingScheduleIds },
        )
      }

      if (plan.activeBlockers.length > 0) {
        throw new SessionActiveError(plan.activeBlockers)
      }

      const { plan: archivePlan, nodesById, snapshotById, titleFor } = internal
      const roleById = new Map<string, 'target' | 'cascade' | 'rewind'>()
      for (const id of archivePlan.targets) roleById.set(id, 'target')
      for (const item of archivePlan.cascade) {
        roleById.set(item.sessionId, 'cascade')
      }
      for (const blocker of archivePlan.rewindBlockers) {
        if (blocker.selectedForDelete) roleById.set(blocker.sessionId, 'rewind')
      }
      const keptRewindIds = archivePlan.rewindBlockers
        .filter((blocker) => !blocker.selectedForDelete)
        .map((blocker) => blocker.sessionId)
      const orderedIds = sortLeafToRoot([...archivePlan.deletionSet], nodesById)

      // Unwind the tree leaf-to-root for both live-handle release and file
      // deletion so child sessions are gone before their parent.
      const runBody = async (
        runSignal: AbortSignal | undefined,
        onProgress?: (progress: TaskProgressPatch) => void,
      ): Promise<DeleteExecuteResult> => {
        const releasedLiveIds = await this.agentTracker.releaseIdleSessions(
          this.ctx,
          orderedIds,
        )

        const registry = optionalService(this.ctx, 'workspaceRegistry')
        const workspaces = safeWorkspaceList(registry)
        const deletedSessions: DeletedSessionOutcome[] = []
        const errors: DeleteExecutionError[] = []
        const cleanedDomains: Record<string, number> = {}
        let freedBytes = 0
        let processedCount = 0
        const reportProgress = (scopeLabel: string | null): void => {
          onProgress?.({
            stage: 'deleting',
            scopeLabel,
            completed: processedCount,
            total: orderedIds.length,
            indeterminate: orderedIds.length === 0,
            failedCount: errors.length,
          })
        }
        const isAborted = (): boolean => runSignal?.aborted === true
        reportProgress(null)

        for (const id of orderedIds) {
          if (isAborted()) break
          reportProgress(id)
          const listedSnapshot = snapshotById.get(id)
          const title = titleFor(id)
          const origin = listedSnapshot?.header.origin ?? null
          const role = roleById.get(id) ?? 'target'

          // 1. Acquire the exclusive write lease and remove the session directory.
          let current: SessionPersistenceSnapshot | undefined
          try {
            current = await this.ctx.sessionPersistence.stat(SessionId(id), {
              signal: runSignal,
            })
          } catch (error) {
            if (isAborted()) break
            errors.push({
              sessionId: id,
              code: classifyDeleteError(error, 'stat_failed'),
              message: errorMessage(error),
            })
            processedCount += 1
            reportProgress(null)
            continue
          }

          let bytes = 0
          let missingOnDisk = false
          if (current === undefined) {
            missingOnDisk = true
          } else {
            const location = current.location
            if (location?.kind !== 'jsonl') {
              errors.push({
                sessionId: id,
                code: 'unsupported_location',
                message:
                  'Session "' +
                  id +
                  '" has no JSONL artifact location (location kind: ' +
                  (location?.kind ?? 'none') +
                  ').',
              })
              processedCount += 1
              reportProgress(null)
              continue
            }
            const sessionDir = dirname(location.path)
            try {
              bytes = await measureDirectoryBytes(sessionDir)
            } catch (error) {
              errors.push({
                sessionId: id,
                code: classifyDeleteError(error, 'measure_failed'),
                message: errorMessage(error),
              })
              processedCount += 1
              reportProgress(null)
              continue
            }
            let handle: SessionHandle
            try {
              handle = await this.ctx.sessionPersistence.open(
                SessionId(id),
                'write',
                { signal: runSignal },
              )
            } catch (error) {
              if (isAborted()) break
              errors.push({
                sessionId: id,
                code: classifyDeleteError(error, 'open_failed'),
                message: errorMessage(error),
              })
              // Never remove files or detach metadata when the write lease could not be acquired.
              processedCount += 1
              reportProgress(null)
              continue
            }
            let removed = false
            try {
              await rm(sessionDir, { recursive: true, force: true })
              removed = true
            } catch (error) {
              errors.push({
                sessionId: id,
                code: classifyDeleteError(error, 'delete_failed'),
                message: errorMessage(error),
              })
            }
            try {
              await handle.close()
            } catch (error) {
              errors.push({
                sessionId: id,
                code: 'handle_close_failed',
                message: errorMessage(error),
              })
            }
            if (!removed) {
              processedCount += 1
              reportProgress(null)
              continue
            }
          }

          // 2. Detach from every workspace (idempotent) now that the directory is gone.
          for (const workspace of workspaces) {
            try {
              if (typeof workspace.detachSession === 'function') {
                await workspace.detachSession(SessionId(id))
              }
            } catch (error) {
              errors.push({
                sessionId: id,
                code: 'workspace_detach_failed',
                message: errorMessage(error),
              })
            }
          }

          // 3. Drop the archive reference (idempotent).
          if (
            registry !== undefined &&
            typeof registry.unarchiveSession === 'function'
          ) {
            try {
              await registry.unarchiveSession(SessionId(id))
            } catch (error) {
              errors.push({
                sessionId: id,
                code: 'unarchive_failed',
                message: errorMessage(error),
              })
            }
          }

          // 4. Clean associated storage-domain records.
          await this.cleanStorageDomains(id, cleanedDomains)

          // 5. Record the successful deletion.
          freedBytes += bytes
          deletedSessions.push({
            sessionId: id,
            title,
            origin,
            role,
            freedBytes: bytes,
            missingOnDisk,
          })
          processedCount += 1
          reportProgress(null)
        }

        // Clean user-confirmed schedule tasks.
        const deletedScheduleIds: string[] = []
        if (confirmedScheduleIds.length > 0) {
          const schedule = optionalService(this.ctx, 'schedule')
          if (schedule === undefined || typeof schedule.edit !== 'function') {
            for (const scheduleId of confirmedScheduleIds) {
              errors.push({
                scheduleId,
                code: 'schedule_unavailable',
                message:
                  'Schedule service is unavailable; schedule task "' +
                  scheduleId +
                  '" was not deleted.',
              })
            }
          } else {
            for (const scheduleId of confirmedScheduleIds) {
              try {
                const outcome: unknown = await schedule.edit({
                  id: scheduleId as ScheduleId,
                  action: 'delete',
                })
                if (
                  typeof outcome === 'object' &&
                  outcome !== null &&
                  (outcome as { deleted?: unknown }).deleted === true
                ) {
                  deletedScheduleIds.push(scheduleId)
                } else {
                  const code =
                    typeof outcome === 'object' &&
                    outcome !== null &&
                    typeof (outcome as { code?: unknown }).code === 'string'
                      ? (outcome as { code: string }).code
                      : 'schedule_delete_failed'
                  errors.push({
                    scheduleId,
                    code,
                    message:
                      'Schedule task "' +
                      scheduleId +
                      '" could not be deleted (' +
                      code +
                      ').',
                  })
                }
              } catch (error) {
                errors.push({
                  scheduleId,
                  code: classifyDeleteError(error, 'schedule_delete_failed'),
                  message: errorMessage(error),
                })
              }
            }
          }
        }

        if (deletedSessions.length > 0) {
          const deletedIds = deletedSessions.map((session) => session.sessionId)
          try {
            await getWorkspaceSearchController(this.ctx)?.removeSessions(
              deletedIds,
            )
          } catch {
            // Search index cleanup is best-effort after files are deleted.
          }
          if (this.onSessionsDeleted !== undefined) {
            try {
              await this.onSessionsDeleted(deletedIds)
            } catch {
              // Cleanup hook must not mask a completed deletion.
            }
          }
        }

        if (
          isAborted() &&
          processedCount < orderedIds.length &&
          runSignal !== undefined
        ) {
          throw abortError(runSignal)
        }

        return {
          deletedSessions,
          keptRewindIds,
          releasedLiveIds,
          deletedScheduleIds,
          cleanedDomains,
          freedBytes,
          errors,
        }
      }

      const hub = taskHubOverride ?? this.taskHub
      if (hub === undefined) {
        return await runBody(signal)
      }
      const handle = hub.submit<DeleteExecuteResult>({
        domain: 'archiveDelete',
        kind: 'archive_delete',
        title: 'Delete archived sessions',
        total: orderedIds.length,
        cancellable: true,
        locks: [
          { resource: 'fs:sessions', mode: 'write' },
          { resource: 'fs:attachments', mode: 'read' },
        ],
        run: (taskCtx) =>
          runBody(taskCtx.signal, (patch) => taskCtx.updateProgress(patch)),
        onSummary: (result) => ({
          deletedCount: result.deletedSessions.length,
          freedBytes: result.freedBytes,
          errorCount: result.errors.length,
        }),
      })
      const onAbort = (): void => {
        // Cancellation is best-effort; the task hub may already have finished.
        void hub.cancelTask(handle.task.taskId).catch(() => {})
      }
      if (signal?.aborted === true) {
        onAbort()
      } else {
        signal?.addEventListener('abort', onAbort, { once: true })
      }
      try {
        return await handle.promise
      } finally {
        signal?.removeEventListener('abort', onAbort)
      }
    } finally {
      this.executing = false
    }
  }

  private async inspectInternal(
    request: DeleteInspectRequest,
    signal?: AbortSignal,
  ): Promise<InspectInternal> {
    throwIfAborted(signal)
    const snapshots = await this.ctx.sessionPersistence.list({ signal })
    const { backend } = detectBackend(snapshots)
    if (backend !== 'jsonl') {
      throw new UnsupportedBackendError(
        'Archive deletion is only supported on the JSONL persistence backend.',
      )
    }
    const requestedIds = normalizeRequestedIds(request.sessionIds)
    const registry = optionalService(this.ctx, 'workspaceRegistry')
    const archivedIds = new Set<string>()
    for (const id of registry?.archivedSessionIds ?? []) {
      archivedIds.add(String(id))
    }
    const snapshotById = new Map<string, SessionPersistenceSnapshot>()
    for (const snapshot of snapshots) {
      snapshotById.set(String(snapshot.header.id), snapshot)
    }
    for (const id of requestedIds) {
      if (!archivedIds.has(id)) {
        if (snapshotById.has(id)) throw new SessionNotArchivedError(id)
        throw new SessionNotFoundError(id)
      }
    }

    const workspaces = safeWorkspaceList(registry)
    const workspaceMap = buildWorkspaceMap(workspaces)

    const nodesById = new Map<string, DeleteTreeNode>()
    for (const snapshot of snapshots) {
      const id = String(snapshot.header.id)
      nodesById.set(id, {
        sessionId: id,
        parentSessionId: snapshot.header.parentSession ?? null,
        origin: snapshot.header.origin ?? null,
        createdAt: snapshot.header.createdAt ?? null,
        sizeBytes: 0,
      })
    }
    for (const id of archivedIds) {
      if (!nodesById.has(id)) {
        nodesById.set(id, {
          sessionId: id,
          parentSessionId: null,
          origin: null,
          createdAt: null,
          sizeBytes: 0,
        })
      }
    }
    const childrenByParent = buildReverseParentTree([...nodesById.values()])

    // Measure only sessions reachable from the requested targets.
    const relevant = new Set<string>(requestedIds)
    const stack = [...requestedIds]
    while (stack.length > 0) {
      const id = stack.pop() as string
      for (const child of childrenByParent.get(id) ?? []) {
        if (relevant.has(child.sessionId)) continue
        relevant.add(child.sessionId)
        stack.push(child.sessionId)
      }
    }
    const sizeById = new Map<string, number>()
    await Promise.all(
      [...relevant].map(async (id) => {
        throwIfAborted(signal)
        const snapshot = snapshotById.get(id)
        const location = snapshot?.location
        if (location?.kind !== 'jsonl') return
        try {
          sizeById.set(id, await measureDirectoryBytes(dirname(location.path)))
        } catch {
          // Size measurement is advisory; inspection continues with zero bytes.
          sizeById.set(id, 0)
        }
      }),
    )
    for (const [id, node] of nodesById) {
      node.sizeBytes = sizeById.get(id) ?? 0
    }

    const deleteRewindIds = new Set<string>()
    for (const id of request.deleteRewindIds ?? []) {
      if (typeof id === 'string' && id.length > 0) deleteRewindIds.add(id)
    }
    const plan = planArchiveDeletion(
      requestedIds,
      nodesById,
      childrenByParent,
      deleteRewindIds,
    )

    const titleCache = new Map<string, string | null>()
    const titleFor = (id: string): string | null => {
      if (titleCache.has(id)) return titleCache.get(id) ?? null
      const snapshot = snapshotById.get(id)
      const title =
        snapshot === undefined
          ? null
          : readSessionTitle(this.ctx, snapshot.header)
      titleCache.set(id, title)
      return title
    }
    const originFor = (id: string): SessionOrigin | null =>
      snapshotById.get(id)?.header.origin ?? null

    const targets: DeleteTargetItem[] = plan.targets.map((id) => {
      const snapshot = snapshotById.get(id)
      const node = nodesById.get(id)
      const ref = workspaceFor(
        workspaceMap,
        workspaces,
        id,
        snapshot?.header.cwd ?? null,
      )
      const location = snapshot?.location
      return {
        sessionId: id,
        title: titleFor(id),
        cwd: snapshot?.header.cwd ?? null,
        origin: snapshot?.header.origin ?? null,
        workspaceId: ref.workspaceId,
        workspaceTitle: ref.workspaceTitle,
        path: location?.kind === 'jsonl' ? location.path : null,
        sizeBytes: sizeById.get(id) ?? 0,
        createdAt: snapshot?.header.createdAt ?? node?.createdAt ?? null,
        live: isSessionLive(this.ctx, id),
        missingOnDisk: snapshot === undefined,
      }
    })

    const cascade: DeleteCascadeItem[] = plan.cascade.map((item) => {
      const snapshot = snapshotById.get(item.sessionId)
      const node = nodesById.get(item.sessionId)
      const location = snapshot?.location
      const origin: 'subagent' | 'side' =
        node?.origin === 'side' ? 'side' : 'subagent'
      return {
        sessionId: item.sessionId,
        title: titleFor(item.sessionId),
        origin,
        parentSessionId: item.parentSessionId,
        rootSessionId: item.rootSessionId,
        depth: item.depth,
        path: location?.kind === 'jsonl' ? location.path : null,
        sizeBytes: sizeById.get(item.sessionId) ?? 0,
        createdAt: snapshot?.header.createdAt ?? node?.createdAt ?? null,
        live: isSessionLive(this.ctx, item.sessionId),
      }
    })

    const rewindBlockers: DeleteRewindBlocker[] = plan.rewindBlockers.map(
      (item) => {
        const snapshot = snapshotById.get(item.sessionId)
        const node = nodesById.get(item.sessionId)
        const location = snapshot?.location
        return {
          sessionId: item.sessionId,
          title: titleFor(item.sessionId),
          cwd: snapshot?.header.cwd ?? null,
          parentSessionId: item.parentSessionId,
          rootSessionId: item.rootSessionId,
          depth: item.depth,
          path: location?.kind === 'jsonl' ? location.path : null,
          sizeBytes: sizeById.get(item.sessionId) ?? 0,
          createdAt: snapshot?.header.createdAt ?? node?.createdAt ?? null,
          archived: archivedIds.has(item.sessionId),
          live: isSessionLive(this.ctx, item.sessionId),
          cascadeCount: item.cascadeCount,
          cascadeBytes: item.cascadeBytes,
          selectedForDelete: item.selectedForDelete,
        }
      },
    )

    const scheduleBlockers = await this.findScheduleBlockers(
      plan.deletionSet,
      signal,
    )

    const gate = await checkStopGate(this.ctx, {
      sessionIds: [...plan.deletionSet],
      tracker: this.agentTracker,
      resolveTitle: titleFor,
      resolveOrigin: originFor,
      ignoreScheduleActivity: true,
      includeSubagentCatalogRoots: plan.targets,
      signal,
    })

    const cascadeSubagentCount = cascade.filter(
      (item) => item.origin === 'subagent',
    ).length
    const cascadeSideCount = cascade.filter(
      (item) => item.origin === 'side',
    ).length
    const includedRewindCount = rewindBlockers.filter(
      (blocker) => blocker.selectedForDelete,
    ).length
    let totalBytes = 0
    for (const id of plan.deletionSet) {
      totalBytes += sizeById.get(id) ?? 0
    }
    const summary: DeleteInspectSummary = {
      targetCount: targets.length,
      cascadeSubagentCount,
      cascadeSideCount,
      includedRewindCount,
      totalDeleteCount: plan.deletionSet.size,
      totalBytes,
      canExecute: gate.blockers.length === 0,
      hasRewindBlockers: rewindBlockers.length > 0,
      requiredScheduleCount: scheduleBlockers.filter(
        (blocker) => blocker.required,
      ).length,
      optionalScheduleCount: scheduleBlockers.filter(
        (blocker) => !blocker.required,
      ).length,
    }
    const result: DeleteInspectResult = {
      backend: 'jsonl',
      targets,
      cascade,
      rewindBlockers,
      scheduleBlockers,
      activeBlockers: gate.blockers,
      idleLiveSessions: gate.idleLiveSessions,
      summary,
      inspectedAt: Date.now(),
    }
    return {
      result,
      plan,
      nodesById,
      snapshotById,
      sizeById,
      titleFor,
    }
  }

  private async findScheduleBlockers(
    deletionSet: ReadonlySet<string>,
    signal?: AbortSignal,
  ): Promise<DeleteScheduleBlocker[]> {
    const schedule = optionalService(this.ctx, 'schedule')
    if (schedule === undefined) return []
    const tasks = await fetchAllScheduleTasks(schedule, signal)
    const blockers: DeleteScheduleBlocker[] = []
    for (const task of tasks) {
      const target = task.target
      let direct = false
      let targetSessionId: string | null = null
      const matched = new Set<string>()
      if (target.kind === 'session' || target.kind === 'new_once') {
        targetSessionId = String(target.sessionId)
        if (deletionSet.has(targetSessionId)) {
          direct = true
          matched.add(targetSessionId)
        }
      }
      for (const sid of task.involvedSessionIds ?? []) {
        const id = String(sid)
        if (deletionSet.has(id)) matched.add(id)
      }
      if (matched.size === 0) continue
      const relation: DeleteScheduleRelation = direct ? 'direct' : 'involved'
      const status = task.status
      blockers.push({
        id: String(task.id),
        title: task.title,
        status,
        relation,
        targetKind: target.kind,
        targetSessionId,
        matchedSessionIds: [...matched],
        required:
          relation === 'direct' && (status === 'active' || status === 'paused'),
        scheduledAt:
          typeof task.scheduledAt === 'string' ? task.scheduledAt : null,
      })
    }
    return blockers
  }

  private async cleanStorageDomains(
    sessionId: string,
    cleanedDomains: Record<string, number>,
  ): Promise<void> {
    const storageDomain = optionalService(this.ctx, 'storageDomain')
    if (
      storageDomain === undefined ||
      typeof storageDomain.get !== 'function'
    ) {
      return
    }
    const targets: ReadonlyArray<readonly [string, string]> = [
      ['session_projcache', 'sessions'],
      ['session_auto_resume', 'running'],
    ]
    for (const [domainName, tableName] of targets) {
      try {
        const domain = storageDomain.get(domainName)
        if (domain === undefined) continue
        const table = domain.table(tableName)
        const deleted = await table.delete(sessionId)
        if (deleted === true) {
          cleanedDomains[domainName] = (cleanedDomains[domainName] ?? 0) + 1
        }
      } catch {
        // Cache cleanup is best-effort and must never undo a completed delete.
      }
    }
  }
}
