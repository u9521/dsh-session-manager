/**
 * In-place user-message rollback service for the JSONL persistence backend.
 *
 * Coordinates stop-gate verification, live agent disposal, temporary
 * `agent/pre-step` fencing, optional pre-v4 → v4 upgrade under the exclusive
 * session write lease, atomic v4 JSONL/Zstd rewriting, projection-cache
 * invalidation, 0-event blank checkpoint refresh, cascading physical deletion
 * of post-cut subagent/side descendants, and search index reindexing.
 */
import { rm, stat as fsStat } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {
  SessionHandle,
  SessionPersistenceSnapshot,
} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-session-title'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-workspace'
import type { Workspace, WorkspaceRegistry } from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-schedule'
import type { ScheduleCatalogEntry } from '@deepseek-ai/dsh-schedule'
import type {} from '@deepseek-ai/dsh-storage-domain'
import type {
  DeleteScheduleRelation,
  RollbackExecuteRequest,
  RollbackExecuteResult,
  RollbackInspectRequest,
  RollbackInspectResult,
  RollbackScheduleNotice,
  RollbackSubsessionSummary,
  SessionOrigin,
} from '../../types.ts'
import { buildReverseParentTree, sortLeafToRoot } from '../../shared/tree.ts'
import {
  RollbackInProgressError,
  RollbackPlanStaleError,
  RollbackUnsupportedSessionError,
  SessionActiveError,
  SessionManagerError,
  SessionNotFoundError,
  UnsupportedBackendError,
  errorMessage,
} from '../errors.ts'
import type { AgentDisposeTracker } from '../core/agent-tracker.ts'
import { checkStopGate } from '../core/stop-gate.ts'
import type { PluginTaskHub, TaskProgressPatch } from '../core/task-hub.ts'
import { measureDirectoryBytes } from '../delete/delete-service.ts'
import {
  detectBackend,
  isSessionLive,
  readSessionTitle,
} from '../upgrade/metadata.ts'
import { getWorkspaceSearchController } from '../routes.ts'
import {
  classifyRollbackSubsessions,
  computeConfirmationLevel,
  computeRollbackPlanHash,
  resolveRollbackBoundary,
  type RawSessionEvent,
  type RawSessionHeader,
  type RollbackTreeNode,
} from './boundary.ts'
import {
  atomicRewriteV4Jsonl,
  readV4Jsonl,
  rewriteHeaderLineIsSeeded,
} from './v4-jsonl-writer.ts'

/** Dependencies injected into {@link RollbackService}. */
export interface RollbackServiceOptions {
  agentTracker: AgentDisposeTracker
  /** Optional unified task hub for write-lock coordination. */
  taskHub?: PluginTaskHub
  /** Best-effort hook invoked after one or more post-cut child sessions are deleted. */
  onSessionsDeleted?: (sessionIds: readonly string[]) => Promise<void> | void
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

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  if (reason instanceof Error) return reason
  const error = new Error('Rollback operation cancelled')
  error.name = 'AbortError'
  return error
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw abortError(signal)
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

async function fetchAllScheduleTasks(
  schedule: Context['schedule'],
  signal: AbortSignal | undefined,
): Promise<ScheduleCatalogEntry[]> {
  if (typeof schedule.catalog === 'function') {
    try {
      return await schedule.catalog()
    } catch {
      if (signal?.aborted === true) throw abortError(signal)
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

function normalizeSessionId(sessionId: unknown): string {
  if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
    throw new SessionManagerError(
      'invalid_request',
      'sessionId must be a non-empty string.',
    )
  }
  return sessionId
}

function normalizeCutSeq(cutSeq: unknown): number {
  if (
    typeof cutSeq !== 'number' ||
    !Number.isSafeInteger(cutSeq) ||
    cutSeq < 0
  ) {
    throw new SessionManagerError(
      'invalid_request',
      'cutSeq must be a non-negative safe integer.',
    )
  }
  return cutSeq
}

function normalizeOptionalMessageId(messageId: unknown): string | undefined {
  if (messageId === undefined) return undefined
  if (typeof messageId !== 'string' || messageId.length === 0) {
    throw new SessionManagerError(
      'invalid_request',
      'messageId must be a non-empty string when provided.',
    )
  }
  return messageId
}

function toRawEvents(events: readonly unknown[]): RawSessionEvent[] {
  return events.map((event, index) => {
    const rec =
      typeof event === 'object' && event !== null
        ? (event as Record<string, unknown>)
        : {}
    return {
      ...rec,
      type: typeof rec.type === 'string' ? rec.type : '',
      seq: typeof rec.seq === 'number' ? rec.seq : index,
    } as RawSessionEvent
  })
}

interface RollbackInspectInternal {
  result: RollbackInspectResult
  nodesById: Map<string, RollbackTreeNode>
  snapshotById: Map<string, SessionPersistenceSnapshot>
  deletedSubagentIds: string[]
  deletedSideSessionIds: string[]
  requiresUpgradeToV4: boolean
}

/**
 * Read-only rollback preview and locked in-place rollback executor.
 *
 * Execution is guarded by a per-session `inProgress` set, the hub's
 * `fs:sessions` write lock, a temporary `agent/pre-step` fence, and the
 * persistence write lease. Live handles are released before locking, the log
 * is rewritten atomically under the lease, and post-cut descendants are
 * deleted leaf-to-root afterward.
 */
export class RollbackService {
  private readonly ctx: Context
  private readonly agentTracker: AgentDisposeTracker
  private readonly taskHub: PluginTaskHub | undefined
  private readonly onSessionsDeleted:
    ((sessionIds: readonly string[]) => Promise<void> | void) | undefined
  private readonly inProgress = new Set<string>()

  constructor(ctx: Context, options: RollbackServiceOptions) {
    this.ctx = ctx
    this.agentTracker = options.agentTracker
    this.taskHub = options.taskHub
    this.onSessionsDeleted = options.onSessionsDeleted
  }

  /** Inspect a rollback cut point without mutating disk or live state. */
  async inspect(
    request: RollbackInspectRequest,
    signal?: AbortSignal,
  ): Promise<RollbackInspectResult> {
    const internal = await this.inspectInternal(request, signal)
    return internal.result
  }

  /**
   * Execute an in-place rollback under the task hub write lock, per-session
   * mutex, temporary `agent/pre-step` guard, and exclusive session write lease.
   */
  async execute(
    request: RollbackExecuteRequest,
    signal?: AbortSignal,
    taskHubOverride?: PluginTaskHub,
  ): Promise<RollbackExecuteResult> {
    const sessionId = normalizeSessionId(request.sessionId)
    const cutSeq = normalizeCutSeq(request.cutSeq)
    const messageId = normalizeOptionalMessageId(request.messageId)
    if (
      request.expectedPlanHash !== undefined &&
      (typeof request.expectedPlanHash !== 'string' ||
        request.expectedPlanHash.length === 0)
    ) {
      throw new SessionManagerError(
        'invalid_request',
        'expectedPlanHash must be a non-empty string when provided.',
      )
    }
    if (
      request.expectedEventCount !== undefined &&
      (typeof request.expectedEventCount !== 'number' ||
        !Number.isSafeInteger(request.expectedEventCount) ||
        request.expectedEventCount < 0)
    ) {
      throw new SessionManagerError(
        'invalid_request',
        'expectedEventCount must be a non-negative safe integer when provided.',
      )
    }

    // Per-session mutex: reject concurrent rollbacks of the same session before
    // any inspection or disk mutation begins.
    if (this.inProgress.has(sessionId)) {
      throw new RollbackInProgressError(undefined, { sessionId })
    }
    this.inProgress.add(sessionId)

    try {
      const runBody = async (
        runSignal: AbortSignal | undefined,
        taskId?: string,
        onProgress?: (progress: TaskProgressPatch) => void,
      ): Promise<RollbackExecuteResult> => {
        const guardedIds = new Set<string>([sessionId])
        const disposePreStep = this.installPreStepGuard(guardedIds)
        try {
          onProgress?.({
            stage: 'inspecting',
            scopeLabel: sessionId,
            indeterminate: true,
          })
          const internal = await this.inspectInternal(
            {
              sessionId,
              cutSeq,
              ...(messageId === undefined ? {} : { messageId }),
            },
            runSignal,
          )
          const plan = internal.result

          if (plan.blockers.length > 0) {
            throw new SessionActiveError(plan.blockers)
          }
          if (
            request.expectedPlanHash !== undefined &&
            request.expectedPlanHash !== plan.planHash
          ) {
            throw new RollbackPlanStaleError(
              request.expectedPlanHash,
              plan.planHash,
            )
          }
          if (
            request.expectedEventCount !== undefined &&
            request.expectedEventCount !== plan.removedEvents
          ) {
            throw new RollbackPlanStaleError(
              request.expectedPlanHash ?? '',
              plan.planHash,
              `The rollback plan drifted: expected ${request.expectedEventCount} removed event(s), found ${plan.removedEvents}.`,
            )
          }

          const allDeletedIds = [
            ...internal.deletedSubagentIds,
            ...internal.deletedSideSessionIds,
          ]
          for (const id of allDeletedIds) guardedIds.add(id)
          const orderedDeletedIds = sortLeafToRoot(
            allDeletedIds,
            internal.nodesById,
          )

          // Release live handles before taking the exclusive write lease on disk.
          onProgress?.({
            stage: 'releasing',
            scopeLabel: sessionId,
            indeterminate: true,
          })
          await this.agentTracker.releaseIdleSessions(this.ctx, [
            ...orderedDeletedIds,
            sessionId,
          ])

          throwIfAborted(runSignal)

          // Open for write: acquires session.lock AND upgrades pre-v4 to v4 if needed.
          onProgress?.({
            stage: 'rewriting',
            scopeLabel: sessionId,
            indeterminate: true,
          })
          const upgradedToV4 = internal.requiresUpgradeToV4
          const rootHandle = await this.ctx.sessionPersistence.open(
            SessionId(sessionId),
            'write',
            { signal: runSignal },
          )

          let finalBoundary:
            ReturnType<typeof resolveRollbackBoundary> | undefined
          let rootHeader: RawSessionHeader | undefined
          let remainingEvents = 0
          try {
            const currentSnapshot = await this.ctx.sessionPersistence.stat(
              SessionId(sessionId),
              { signal: runSignal },
            )
            if (currentSnapshot === undefined) {
              throw new SessionNotFoundError(sessionId)
            }
            if (currentSnapshot.location?.kind !== 'jsonl') {
              throw new UnsupportedBackendError(
                `Session "${sessionId}" has no JSONL artifact location.`,
              )
            }
            const currentPath = currentSnapshot.location.path
            const v4Doc = await readV4Jsonl(currentPath)
            rootHeader = v4Doc.header
            const physicalEvents = v4Doc.eventLines.map((line) => line.event)
            finalBoundary = resolveRollbackBoundary(
              v4Doc.header,
              physicalEvents,
              cutSeq,
              messageId,
              { inheritedEventCountHint: rootHandle.inheritedEventCount },
            )
            if (
              request.expectedEventCount !== undefined &&
              finalBoundary.removedEvents !== request.expectedEventCount
            ) {
              throw new RollbackPlanStaleError(
                request.expectedPlanHash ?? '',
                plan.planHash,
                `The physical session log drifted: expected ${request.expectedEventCount} removed event(s), found ${finalBoundary.removedEvents}.`,
              )
            }

            const nextHeaderLine =
              finalBoundary.newIsSeeded !== (v4Doc.header.isSeeded === true)
                ? rewriteHeaderLineIsSeeded(
                    v4Doc.headerLine,
                    finalBoundary.newIsSeeded,
                  )
                : v4Doc.headerLine

            let nextEventLines: string[]
            if (finalBoundary.isFirstUserMessageReset) {
              nextEventLines = []
            } else {
              nextEventLines = v4Doc.eventLines
                .slice(0, finalBoundary.truncateBeforeSeq)
                .map((line) => line.raw)
              if (
                finalBoundary.appendsInheritedMarker &&
                finalBoundary.inheritedMarkerEvent !== null
              ) {
                nextEventLines.push(
                  JSON.stringify(finalBoundary.inheritedMarkerEvent),
                )
              }
              if (
                finalBoundary.appendsCancelSplice &&
                finalBoundary.cancelSpliceEvent !== null
              ) {
                nextEventLines.push(
                  JSON.stringify(finalBoundary.cancelSpliceEvent),
                )
              }
            }
            remainingEvents = nextEventLines.length

            await atomicRewriteV4Jsonl(
              currentPath,
              nextHeaderLine,
              nextEventLines,
              { isZstd: v4Doc.isZstd },
            )
          } finally {
            // Always release the write lease, even when validation or rewrite
            // fails partway through.
            await rootHandle.close()
          }

          const warnings: string[] = []

          // Best-effort readback verification through DSH persistence after releasing the write lock.
          let readbackHandle: SessionHandle | undefined
          try {
            readbackHandle = await this.ctx.sessionPersistence.open(
              SessionId(sessionId),
              'read',
              { signal: runSignal },
            )
            await readbackHandle.read(0, undefined, { signal: runSignal })
            const readbackIsSeeded = readbackHandle.header.isSeeded === true
            if (readbackIsSeeded !== finalBoundary.newIsSeeded) {
              warnings.push(
                `Persistence readback header.isSeeded mismatch for session "${sessionId}": expected ${String(finalBoundary.newIsSeeded)}, got ${String(readbackIsSeeded)}`,
              )
            }
            if (
              finalBoundary.appendsInheritedMarker &&
              Number(readbackHandle.inheritedEventCount) !==
                finalBoundary.truncateBeforeSeq
            ) {
              warnings.push(
                `Persistence readback inheritedEventCount mismatch for session "${sessionId}": expected ${finalBoundary.truncateBeforeSeq}, got ${String(readbackHandle.inheritedEventCount)}`,
              )
            }
          } catch (error) {
            warnings.push(
              `Persistence readback verification failed for session "${sessionId}": ${errorMessage(error)}`,
            )
          } finally {
            // Readback already completed; closing its handle is best-effort.
            await readbackHandle?.close().catch(() => {})
          }

          // Drop stale projcache/auto-resume rows for the root session.
          await this.cleanStorageDomains(
            sessionId,
            [
              ['session_projcache', 'sessions'],
              ['session_auto_resume', 'running'],
            ],
            warnings,
          )

          // Write a 0-event blank: true checkpoint directly without calling agents.resume
          // (resume runs in restore mode and would append a session/end-seed event).
          if (finalBoundary.isFirstUserMessageReset) {
            await this.refreshBlankCheckpoint(
              sessionId,
              rootHeader ?? (rootHandle.header as unknown as RawSessionHeader),
              warnings,
            )
          }

          // Cascade-delete post-cut subagents and side sessions leaf-to-root.
          const deletedSubagentSet = new Set(internal.deletedSubagentIds)
          const deletedSubagentIds: string[] = []
          const deletedSideSessionIds: string[] = []
          const registry = optionalService(this.ctx, 'workspaceRegistry')
          const workspaces = safeWorkspaceList(registry)
          let deletedCount = 0
          for (const childId of orderedDeletedIds) {
            onProgress?.({
              stage: 'cleaning_subsessions',
              scopeLabel: childId,
              completed: deletedCount,
              total: orderedDeletedIds.length,
              indeterminate: false,
            })
            const removed = await this.deleteChildSession(
              childId,
              workspaces,
              warnings,
              runSignal,
            )
            if (removed) {
              if (deletedSubagentSet.has(childId)) {
                deletedSubagentIds.push(childId)
              } else {
                deletedSideSessionIds.push(childId)
              }
            }
            deletedCount += 1
          }

          const actuallyDeletedIds = [
            ...deletedSubagentIds,
            ...deletedSideSessionIds,
          ]

          // Notify workspace search engine and optional invalidation hooks.
          const searchController = getWorkspaceSearchController(this.ctx)
          if (searchController !== undefined) {
            try {
              await searchController.reindexSession?.(sessionId, {
                priority: 'high',
                reason: 'rollback',
              })
            } catch (error) {
              warnings.push(
                `Failed to reindex rolled-back session "${sessionId}": ${errorMessage(error)}`,
              )
            }
            if (actuallyDeletedIds.length > 0) {
              try {
                await searchController.removeSessions?.(actuallyDeletedIds)
              } catch (error) {
                warnings.push(
                  `Failed to remove deleted subsessions from search index: ${errorMessage(error)}`,
                )
              }
            }
          }

          if (
            actuallyDeletedIds.length > 0 &&
            this.onSessionsDeleted !== undefined
          ) {
            try {
              await this.onSessionsDeleted(actuallyDeletedIds)
            } catch (error) {
              warnings.push(
                `Post-rollback cleanup hook failed: ${errorMessage(error)}`,
              )
            }
          }

          return {
            sessionId,
            cutSeq: finalBoundary.cutSeq,
            truncateBeforeSeq: finalBoundary.truncateBeforeSeq,
            isFirstUserMessageReset: finalBoundary.isFirstUserMessageReset,
            upgradedToV4,
            removedEvents: finalBoundary.removedEvents,
            removedTurns: finalBoundary.removedTurns,
            remainingEvents,
            recalledText: finalBoundary.recalledText,
            deletedSubagentIds,
            deletedSideSessionIds,
            warnings,
            ...(taskId === undefined ? {} : { taskId }),
          }
        } finally {
          disposePreStep?.()
        }
      }

      const hub = taskHubOverride ?? this.taskHub
      if (hub === undefined) {
        return await runBody(signal)
      }
      const handle = hub.submit<RollbackExecuteResult>({
        domain: 'rollback',
        kind: 'rollback_execute',
        title: 'Roll back session',
        scopeLabel: sessionId,
        indeterminate: true,
        cancellable: true,
        locks: [{ resource: 'fs:sessions', mode: 'write' }],
        run: (taskCtx) =>
          runBody(taskCtx.signal, taskCtx.taskId, (patch) =>
            taskCtx.updateProgress(patch),
          ),
        onSummary: (result) => ({
          removedEvents: result.removedEvents,
          removedTurns: result.removedTurns,
          deletedSubagents: result.deletedSubagentIds.length,
          deletedSides: result.deletedSideSessionIds.length,
          warningCount: result.warnings.length,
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
      this.inProgress.delete(sessionId)
    }
  }

  private installPreStepGuard(
    guardedIds: ReadonlySet<string>,
  ): (() => void) | undefined {
    const on = (this.ctx as { on?: Context['on'] }).on
    if (typeof on !== 'function') return undefined
    try {
      const dispose = on.call(
        this.ctx,
        'agent/pre-step',
        (payload: { agent: { id: unknown } }, next: () => Promise<unknown>) =>
          guardedIds.has(String(payload.agent.id))
            ? Promise.resolve({ kind: 'reject' as const })
            : next(),
      )
      return typeof dispose === 'function' ? dispose : undefined
    } catch {
      // Host does not expose the pre-step hook; proceed without fencing.
      return undefined
    }
  }

  private async inspectInternal(
    request: RollbackInspectRequest,
    signal?: AbortSignal,
  ): Promise<RollbackInspectInternal> {
    throwIfAborted(signal)
    const sessionId = normalizeSessionId(request.sessionId)
    const cutSeq = normalizeCutSeq(request.cutSeq)
    const messageId = normalizeOptionalMessageId(request.messageId)

    const snapshots = await this.ctx.sessionPersistence.list({ signal })
    const { backend } = detectBackend(snapshots)
    if (backend !== 'jsonl') {
      throw new UnsupportedBackendError(
        'In-place rollback is only supported on the JSONL persistence backend.',
      )
    }

    const snapshotById = new Map<string, SessionPersistenceSnapshot>()
    for (const snapshot of snapshots) {
      snapshotById.set(String(snapshot.header.id), snapshot)
    }
    const targetSnapshot = snapshotById.get(sessionId)
    if (targetSnapshot === undefined) {
      throw new SessionNotFoundError(sessionId)
    }

    const origin = targetSnapshot.header.origin ?? null
    if (origin === 'subagent' || origin === 'side') {
      throw new RollbackUnsupportedSessionError(
        sessionId,
        `sessions with origin "${origin}" cannot be rolled back directly`,
      )
    }

    const registry = optionalService(this.ctx, 'workspaceRegistry')
    const archivedIds = new Set<string>(
      (registry?.archivedSessionIds ?? []).map((id) => String(id)),
    )
    if (archivedIds.has(sessionId)) {
      throw new RollbackUnsupportedSessionError(
        sessionId,
        'archived sessions must be restored before rolling back',
      )
    }

    if (targetSnapshot.location?.kind !== 'jsonl') {
      throw new UnsupportedBackendError(
        `Session "${sessionId}" has no JSONL artifact location.`,
      )
    }

    const { rawHeader, rawEvents, inheritedEventCountHint } =
      await this.readSessionEvents(sessionId, signal)
    const boundary = resolveRollbackBoundary(
      rawHeader,
      rawEvents,
      cutSeq,
      messageId,
      { inheritedEventCountHint },
    )

    const nodesById = new Map<string, RollbackTreeNode>()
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
    const childrenByParent = buildReverseParentTree([...nodesById.values()])

    // Measure directory sizes only for descendants reachable from sessionId.
    const descendantIds = new Set<string>()
    const stack = [sessionId]
    while (stack.length > 0) {
      const current = stack.pop() as string
      for (const child of childrenByParent.get(current) ?? []) {
        if (descendantIds.has(child.sessionId)) continue
        descendantIds.add(child.sessionId)
        stack.push(child.sessionId)
      }
    }
    await Promise.all(
      [...descendantIds].map(async (id) => {
        throwIfAborted(signal)
        const snap = snapshotById.get(id)
        if (snap?.location?.kind !== 'jsonl') return
        const node = nodesById.get(id)
        if (node === undefined) return
        try {
          node.sizeBytes = await measureDirectoryBytes(
            dirname(snap.location.path),
          )
        } catch {
          // Size measurement is advisory; keep the preview with zero bytes.
          node.sizeBytes = 0
        }
      }),
    )

    const titleFor = (id: string): string | null => {
      const snap = snapshotById.get(id)
      if (snap === undefined) return null
      return readSessionTitle(this.ctx, snap.header)
    }
    const originFor = (id: string): SessionOrigin | null =>
      snapshotById.get(id)?.header.origin ?? null

    const toSummary = (
      node: RollbackTreeNode,
      parentId: string,
      rootId: string,
      depth: number,
    ): RollbackSubsessionSummary => {
      const snap = snapshotById.get(node.sessionId)
      const loc = snap?.location
      return {
        sessionId: node.sessionId,
        title: titleFor(node.sessionId),
        origin: node.origin ?? 'rewind',
        parentSessionId: parentId,
        rootSessionId: rootId,
        depth,
        path: loc?.kind === 'jsonl' ? loc.path : null,
        sizeBytes: node.sizeBytes,
        createdAt: node.createdAt,
        live: isSessionLive(this.ctx, node.sessionId),
      }
    }

    const classification = classifyRollbackSubsessions({
      rootId: sessionId,
      rootEvents: rawEvents,
      truncateBeforeSeq: boundary.truncateBeforeSeq,
      inheritedEventCount: boundary.inheritedEventCount,
      cutEventTime: boundary.cutEventTime,
      childrenByParent,
      toSummary,
    })

    const deletedSubagentIds = classification.deletedSubagents.map(
      (s) => s.sessionId,
    )
    const deletedSideSessionIds = classification.deletedSideSessions.map(
      (s) => s.sessionId,
    )
    const preservedSubagentIds = classification.preservedSubagents.map(
      (s) => s.sessionId,
    )

    const activeSchedules = await this.findActiveSchedules(sessionId, signal)

    const gate = await checkStopGate(this.ctx, {
      sessionIds: [
        sessionId,
        ...deletedSubagentIds,
        ...preservedSubagentIds,
        ...deletedSideSessionIds,
      ],
      tracker: this.agentTracker,
      resolveTitle: titleFor,
      resolveOrigin: originFor,
      ignoreScheduleActivity: true,
      includeSubagentCatalogRoots: [sessionId],
      signal,
    })

    const requiresUpgradeToV4 =
      targetSnapshot.formatStatus === 'migration-required'
    const confirmationLevel = computeConfirmationLevel(
      boundary.removedTurns,
      classification.deletedSubagents,
      classification.deletedSideSessions,
    )
    const revision = await this.computeSessionRevision(
      targetSnapshot,
      rawEvents,
    )
    const planHash = computeRollbackPlanHash({
      sessionId,
      revision,
      cutSeq: boundary.cutSeq,
      truncateBeforeSeq: boundary.truncateBeforeSeq,
      rewritesInheritedPrefix: boundary.rewritesInheritedPrefix,
      appendsInheritedMarker: boundary.appendsInheritedMarker,
      newIsSeeded: boundary.newIsSeeded,
      isFirstUserMessageReset: boundary.isFirstUserMessageReset,
      appendsCancelSplice: boundary.appendsCancelSplice,
      deletedSubagentIds,
      deletedSideIds: deletedSideSessionIds,
    })

    const sessionTitle = titleFor(sessionId) ?? sessionId
    const result: RollbackInspectResult = {
      sessionId,
      sessionTitle,
      origin,
      cutSeq: boundary.cutSeq,
      truncateBeforeSeq: boundary.truncateBeforeSeq,
      isFirstUserMessageReset: boundary.isFirstUserMessageReset,
      rewritesInheritedPrefix: boundary.rewritesInheritedPrefix,
      appendsInheritedMarker: boundary.appendsInheritedMarker,
      appendsCancelSplice: boundary.appendsCancelSplice,
      ...(boundary.messageId === undefined
        ? {}
        : { messageId: boundary.messageId }),
      messagePreview: boundary.messagePreview,
      recalledText: boundary.recalledText,
      hasNonTextAttachments: boundary.hasNonTextAttachments,
      removedTurns: boundary.removedTurns,
      removedMessages: boundary.removedMessages,
      removedEvents: boundary.removedEvents,
      requiresUpgradeToV4,
      confirmationLevel,
      deletedSubagents: classification.deletedSubagents,
      deletedSideSessions: classification.deletedSideSessions,
      preservedSubagents: classification.preservedSubagents,
      preservedDerivedSessions: classification.preservedDerivedSessions,
      activeSchedules,
      blockers: gate.blockers,
      canExecute: gate.blockers.length === 0,
      planHash,
    }

    return {
      result,
      nodesById,
      snapshotById,
      deletedSubagentIds,
      deletedSideSessionIds,
      requiresUpgradeToV4,
    }
  }

  private async readSessionEvents(
    sessionId: string,
    signal: AbortSignal | undefined,
  ): Promise<{
    rawHeader: RawSessionHeader
    rawEvents: RawSessionEvent[]
    inheritedEventCountHint: number | undefined
  }> {
    const liveSession = this.ctx.sessions.get(SessionId(sessionId))
    if (
      liveSession !== undefined &&
      typeof (liveSession as { readEvents?: unknown }).readEvents === 'function'
    ) {
      const events = await liveSession.readEvents()
      return {
        rawHeader: liveSession.header as unknown as RawSessionHeader,
        rawEvents: toRawEvents(events),
        inheritedEventCountHint: liveSession.inheritedEventCount,
      }
    }

    const handle = await this.ctx.sessionPersistence.open(
      SessionId(sessionId),
      'read',
      { signal },
    )
    try {
      const slice = await handle.read(0, undefined, { signal })
      return {
        rawHeader: handle.header as unknown as RawSessionHeader,
        rawEvents: toRawEvents(slice.events),
        inheritedEventCountHint: handle.inheritedEventCount,
      }
    } finally {
      await handle.close()
    }
  }

  private async computeSessionRevision(
    snapshot: SessionPersistenceSnapshot,
    events: readonly RawSessionEvent[],
  ): Promise<string> {
    const last = events[events.length - 1]
    const logical = `${snapshot.formatStatus ?? ''}:${events.length}:${last?.seq ?? -1}:${last?.time ?? ''}`
    if (snapshot.location?.kind !== 'jsonl') return logical
    try {
      const info = await fsStat(snapshot.location.path, { bigint: true })
      return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${logical}`
    } catch {
      // File stat unavailable; fall back to logical revision fields.
      return logical
    }
  }

  private async findActiveSchedules(
    sessionId: string,
    signal: AbortSignal | undefined,
  ): Promise<RollbackScheduleNotice[]> {
    const schedule = optionalService(this.ctx, 'schedule')
    if (schedule === undefined) return []
    let tasks: ScheduleCatalogEntry[]
    try {
      tasks = await fetchAllScheduleTasks(schedule, signal)
    } catch {
      if (signal?.aborted === true) throw abortError(signal)
      // Schedule catalog unavailable; treat as no active schedules.
      return []
    }
    const notices: RollbackScheduleNotice[] = []
    for (const task of tasks) {
      if (task.status !== 'active') continue
      const target = task.target
      let direct = false
      let targetSessionId: string | null = null
      if (target.kind === 'session' || target.kind === 'new_once') {
        targetSessionId = String(target.sessionId)
        if (targetSessionId === sessionId) direct = true
      }
      const involved = (task.involvedSessionIds ?? []).some(
        (sid) => String(sid) === sessionId,
      )
      if (!direct && !involved) continue
      const relation: DeleteScheduleRelation = direct ? 'direct' : 'involved'
      notices.push({
        id: String(task.id),
        title: task.title,
        status: task.status,
        relation,
        targetKind: target.kind,
        targetSessionId,
        scheduledAt:
          typeof task.scheduledAt === 'string' ? task.scheduledAt : null,
      })
    }
    return notices
  }

  private async refreshBlankCheckpoint(
    sessionId: string,
    header: RawSessionHeader,
    warnings: string[],
  ): Promise<void> {
    const storageDomain = optionalService(this.ctx, 'storageDomain')
    if (
      storageDomain === undefined ||
      typeof storageDomain.get !== 'function'
    ) {
      return
    }
    try {
      const domain = storageDomain.get('session_projcache')
      const table = domain?.table('sessions') as
        | { put?: (key: string, value: unknown) => Promise<void> | void }
        | undefined
      if (table === undefined || typeof table.put !== 'function') {
        warnings.push(
          `Failed to refresh blank checkpoint for session "${sessionId}": session_projcache.sessions.put is unavailable`,
        )
        return
      }
      const createdAt =
        typeof header.createdAt === 'number' &&
        Number.isFinite(header.createdAt) &&
        header.createdAt >= 0
          ? Math.trunc(header.createdAt)
          : 0
      await table.put(sessionId, {
        identity: {
          formatVersion: 4,
          createdAt,
          ...(typeof header.cwd === 'string' ? { cwd: header.cwd } : {}),
          isSeeded: false,
          inheritedEventCount: 0,
        },
        rows: {
          sessionListMetadata: {
            ver: 1,
            seq: -1,
            val: { blank: true, lastPromptAt: null },
          },
        },
      })
    } catch (error) {
      warnings.push(
        `Failed to refresh blank checkpoint for session "${sessionId}": ${errorMessage(error)}`,
      )
    }
  }

  private async deleteChildSession(
    childId: string,
    workspaces: readonly Workspace[],
    warnings: string[],
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    let current: SessionPersistenceSnapshot | undefined
    try {
      current = await this.ctx.sessionPersistence.stat(SessionId(childId), {
        signal,
      })
    } catch (error) {
      warnings.push(
        `Failed to stat subsession "${childId}": ${errorMessage(error)}`,
      )
      return false
    }

    if (current !== undefined) {
      if (current.location?.kind !== 'jsonl') {
        warnings.push(
          `Skipped subsession "${childId}": non-JSONL location kind.`,
        )
        return false
      }
      const sessionDir = dirname(current.location.path)
      let handle: SessionHandle
      try {
        handle = await this.ctx.sessionPersistence.open(
          SessionId(childId),
          'write',
          { signal },
        )
      } catch (error) {
        warnings.push(
          `Failed to lock subsession "${childId}" for deletion: ${errorMessage(error)}`,
        )
        return false
      }
      let removed = false
      try {
        await rm(sessionDir, { recursive: true, force: true })
        removed = true
      } catch (error) {
        warnings.push(
          `Failed to remove subsession directory "${childId}": ${errorMessage(error)}`,
        )
      } finally {
        try {
          await handle.close()
        } catch (error) {
          warnings.push(
            `Failed to close subsession handle "${childId}": ${errorMessage(error)}`,
          )
        }
      }
      if (!removed) return false
    }

    for (const workspace of workspaces) {
      try {
        if (typeof workspace.detachSession === 'function') {
          await workspace.detachSession(SessionId(childId))
        }
      } catch (error) {
        warnings.push(
          `Failed to detach subsession "${childId}" from workspace: ${errorMessage(error)}`,
        )
      }
    }

    await this.cleanStorageDomains(
      childId,
      [
        ['session_projcache', 'sessions'],
        ['session_auto_resume', 'running'],
      ],
      warnings,
    )
    return true
  }

  private async cleanStorageDomains(
    sessionId: string,
    targets: ReadonlyArray<readonly [string, string]>,
    warnings: string[],
  ): Promise<void> {
    const storageDomain = optionalService(this.ctx, 'storageDomain')
    if (
      storageDomain === undefined ||
      typeof storageDomain.get !== 'function'
    ) {
      return
    }
    for (const [domainName, tableName] of targets) {
      try {
        const domain = storageDomain.get(domainName)
        if (domain === undefined) continue
        const table = domain.table(tableName)
        await table.delete(sessionId)
      } catch (error) {
        warnings.push(
          `Failed to clean storage domain "${domainName}.${tableName}" for "${sessionId}": ${errorMessage(error)}`,
        )
      }
    }
  }
}
