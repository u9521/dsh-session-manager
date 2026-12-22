/**
 * Isolated `worker_threads` single-writer entry point for Schema v1 SQLite
 * + contentless FTS5 indexing and prioritized candidate retrieval.
 *
 * Zero `@deepseek-ai/*` runtime or type imports.
 */
import { parentPort } from 'node:worker_threads'
import {
  DEFAULT_INCREMENTAL_VACUUM_PAGES,
  SEARCH_SCHEMA_VERSION,
  openSearchDatabase,
  type SearchDatabase,
} from './db.ts'
import {
  isHighPriorityRequest,
  type WorkerEvent,
  type WorkerOutboundMessage,
  type WorkerRequest,
  type WorkerResponse,
} from './worker-protocol.ts'

if (parentPort === null) {
  throw new Error('query worker must be spawned via node:worker_threads')
}

const port = parentPort

let searchDb: SearchDatabase | null = null
let draining = false
let shuttingDown = false

const highQueue: WorkerRequest[] = []
const batchQueue: WorkerRequest[] = []
const cancelledTaskIds = new Set<string>()

function sendResponse(response: WorkerResponse): void {
  const msg: WorkerOutboundMessage = { kind: 'response', response }
  port.postMessage(msg)
}

function sendEvent(event: WorkerEvent): void {
  const msg: WorkerOutboundMessage = { kind: 'event', event }
  port.postMessage(msg)
}

function errorCodeOf(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' && code.length > 0) return code
  }
  return 'WORKER_ERROR'
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function requireDb(): SearchDatabase {
  if (searchDb === null) {
    const err = new Error(
      'Search database has not been initialized in worker.',
    ) as Error & { code?: string }
    err.code = 'DB_NOT_INITIALIZED'
    throw err
  }
  return searchDb
}

function failCancelled(id: number, taskId: string): void {
  sendResponse({
    id,
    ok: false,
    code: 'TASK_CANCELLED',
    message: `Task ${taskId} was cancelled.`,
  })
}

function rejectQueue(
  queue: WorkerRequest[],
  code: string,
  message: string,
): void {
  while (queue.length > 0) {
    const req = queue.shift()!
    sendResponse({ id: req.id, ok: false, code, message })
  }
}

function executeRequest(request: WorkerRequest): void {
  try {
    switch (request.type) {
      case 'init': {
        if (searchDb !== null) {
          searchDb.close()
          searchDb = null
        }
        const opened = openSearchDatabase(request.dbPath, {
          journalMode: request.journalMode,
          tokenizerVersion: request.tokenizerVersion,
        })
        searchDb = opened.db
        const dbStats = searchDb.getDbStats()
        sendEvent({
          type: 'ready',
          schemaVersion: SEARCH_SCHEMA_VERSION,
          rebuilt: opened.rebuilt,
          reclaimedBytesOnRebuild: opened.reclaimedBytesOnRebuild,
        })
        sendEvent({ type: 'dbStatsChanged', dbStats })
        sendResponse({
          id: request.id,
          ok: true,
          data: {
            schemaVersion: SEARCH_SCHEMA_VERSION,
            rebuilt: opened.rebuilt,
            reclaimedBytesOnRebuild: opened.reclaimedBytesOnRebuild,
            dbStats,
          },
        })
        return
      }
      case 'queryCandidates': {
        const db = requireDb()
        const hits = db.queryCandidates({
          ftsMatch: request.ftsMatch,
          columns: request.columns,
          workspaceIds: request.workspaceIds,
          origins: request.origins,
          limit: request.limit,
        })
        sendResponse({ id: request.id, ok: true, data: hits })
        return
      }
      case 'writeSessionsBatch': {
        if (request.taskId && cancelledTaskIds.has(request.taskId)) {
          failCancelled(request.id, request.taskId)
          return
        }
        const db = requireDb()
        const result = db.writeSessionsBatch(
          request.workspaceId,
          request.sessions,
          request.includeToolResult,
        )
        if (request.taskId) {
          sendEvent({
            type: 'progress',
            taskId: request.taskId,
            phase: 'indexing',
            completed: result.writtenCount,
            total: request.sessions.length,
            failed: 0,
          })
        }
        sendResponse({ id: request.id, ok: true, data: result })
        return
      }
      case 'deleteSessions': {
        if (request.taskId && cancelledTaskIds.has(request.taskId)) {
          failCancelled(request.id, request.taskId)
          return
        }
        const db = requireDb()
        const result = db.deleteSessions(request.sessionIds)
        sendResponse({ id: request.id, ok: true, data: result })
        return
      }
      case 'clearWorkspace': {
        if (cancelledTaskIds.has(request.taskId)) {
          failCancelled(request.id, request.taskId)
          return
        }
        const db = requireDb()
        sendEvent({
          type: 'progress',
          taskId: request.taskId,
          phase: 'indexing',
          completed: 0,
          total: 1,
          failed: 0,
        })
        const result = db.clearWorkspace(request.workspaceId)
        sendEvent({
          type: 'progress',
          taskId: request.taskId,
          phase: 'completed',
          completed: 1,
          total: 1,
          failed: 0,
        })
        sendEvent({ type: 'dbStatsChanged', dbStats: db.getDbStats() })
        sendResponse({ id: request.id, ok: true, data: result })
        return
      }
      case 'compact': {
        if (cancelledTaskIds.has(request.taskId)) {
          failCancelled(request.id, request.taskId)
          return
        }
        const db = requireDb()
        sendEvent({
          type: 'progress',
          taskId: request.taskId,
          phase: 'compacting',
          completed: 0,
          total: 1,
          failed: 0,
        })
        const result = db.compact({
          forceFullVacuum: request.forceFullVacuum,
          incrementalPages:
            request.incrementalPages ??
            (request.forceFullVacuum ? 0 : DEFAULT_INCREMENTAL_VACUUM_PAGES),
        })
        sendEvent({
          type: 'progress',
          taskId: request.taskId,
          phase: 'completed',
          completed: 1,
          total: 1,
          failed: 0,
        })
        sendEvent({ type: 'dbStatsChanged', dbStats: result.after })
        sendResponse({ id: request.id, ok: true, data: result })
        return
      }
      case 'getDbStats': {
        const db = requireDb()
        sendResponse({ id: request.id, ok: true, data: db.getDbStats() })
        return
      }
      case 'getDataVersion': {
        const db = requireDb()
        sendResponse({ id: request.id, ok: true, data: db.getDataVersion() })
        return
      }
      case 'getWorkspaceGenerations': {
        const db = requireDb()
        sendResponse({
          id: request.id,
          ok: true,
          data: db.getWorkspaceGenerations(request.workspaceIds),
        })
        return
      }
      case 'listIndexedSessionsForWorkspace': {
        const db = requireDb()
        sendResponse({
          id: request.id,
          ok: true,
          data: db.listIndexedSessionsForWorkspace(request.workspaceId),
        })
        return
      }
      case 'getIndexedSession': {
        const db = requireDb()
        sendResponse({
          id: request.id,
          ok: true,
          data: db.getIndexedSession(request.sessionId),
        })
        return
      }
      case 'getWorkspaceSummaryStats': {
        const db = requireDb()
        sendResponse({
          id: request.id,
          ok: true,
          data: db.getWorkspaceSummaryStats(),
        })
        return
      }
      case 'getFallbackWorkspaceConfig': {
        const db = requireDb()
        sendResponse({
          id: request.id,
          ok: true,
          data: db.getFallbackWorkspaceConfig(request.workspaceId),
        })
        return
      }
      case 'listFallbackWorkspaceConfigs': {
        const db = requireDb()
        sendResponse({
          id: request.id,
          ok: true,
          data: db.listFallbackWorkspaceConfigs(),
        })
        return
      }
      case 'upsertFallbackWorkspaceConfig': {
        const db = requireDb()
        db.upsertFallbackWorkspaceConfig(request.config)
        sendResponse({ id: request.id, ok: true, data: { updated: true } })
        return
      }
      case 'deleteFallbackWorkspaceConfig': {
        const db = requireDb()
        const deleted = db.deleteFallbackWorkspaceConfig(request.workspaceId)
        sendResponse({ id: request.id, ok: true, data: { deleted } })
        return
      }
      case 'cancelTask':
      case 'shutdown':
        return
    }
  } catch (error) {
    const code = errorCodeOf(error)
    const message = errorMessageOf(error)
    sendEvent({
      type: 'log',
      level: 'error',
      message: `${request.type}: ${message}`,
    })
    sendResponse({ id: request.id, ok: false, code, message })
  }
}

function scheduleDrain(): void {
  if (draining || shuttingDown) return
  if (highQueue.length === 0 && batchQueue.length === 0) return
  draining = true
  setImmediate(() => {
    draining = false
    if (shuttingDown) return
    // High-priority queue ALWAYS drains before queued batch work.
    const next = highQueue.shift() ?? batchQueue.shift()
    if (next !== undefined) {
      executeRequest(next)
    }
    if (highQueue.length > 0 || batchQueue.length > 0) {
      scheduleDrain()
    }
  })
}

function handleShutdown(id: number): void {
  shuttingDown = true
  rejectQueue(highQueue, 'WORKER_SHUTDOWN', 'Worker is shutting down.')
  rejectQueue(batchQueue, 'WORKER_SHUTDOWN', 'Worker is shutting down.')
  try {
    if (searchDb !== null) {
      searchDb.close()
      searchDb = null
    }
  } catch (error) {
    sendEvent({
      type: 'log',
      level: 'warn',
      message: `close failed: ${errorMessageOf(error)}`,
    })
  }
  sendResponse({ id, ok: true, data: { closed: true } })
  port.close()
}

port.on('message', (message: WorkerRequest) => {
  if (shuttingDown) {
    sendResponse({
      id: message.id,
      ok: false,
      code: 'WORKER_SHUTDOWN',
      message: 'Worker is shutting down.',
    })
    return
  }

  if (message.type === 'cancelTask') {
    cancelledTaskIds.add(message.taskId)
    // Keep cancelledTaskIds bounded.
    if (cancelledTaskIds.size > 1024) {
      const first = cancelledTaskIds.values().next().value
      if (first !== undefined) cancelledTaskIds.delete(first)
    }
    // Immediately cancel matching queued batch requests so they do not wait.
    for (let i = batchQueue.length - 1; i >= 0; i -= 1) {
      const queued = batchQueue[i]
      if ('taskId' in queued && queued.taskId === message.taskId) {
        batchQueue.splice(i, 1)
        failCancelled(queued.id, message.taskId)
      }
    }
    sendResponse({ id: message.id, ok: true, data: { cancelled: true } })
    return
  }

  if (message.type === 'shutdown') {
    handleShutdown(message.id)
    return
  }

  if (isHighPriorityRequest(message)) {
    highQueue.push(message)
  } else {
    batchQueue.push(message)
  }
  scheduleDrain()
})
