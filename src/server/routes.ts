/**
 * Authenticated `/api/session-manager/*` routes registered on the shared
 * `connection.fetch` channel (never on the raw web server).
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type { HostConnectionHandle } from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-session-projection'
// Note: map SessionQueryError structurally so the main plugin avoids a runtime dependency on @deepseek-ai/dsh-session-query.
import {
  API_ENDPOINTS,
  API_METHODS,
  MAX_MATCHES_PER_SESSION,
  PLUGIN_ID,
  type AdvancedSearchEventsRequest,
  type AdvancedSearchEventsResponse,
  type AdvancedSearchEventsResult,
  type AdvancedSearchSessionsRequest,
  type AdvancedSearchSessionsResponse,
  type AdvancedSearchSessionsResult,
  type ApiEndpointKey,
  type ApiErr,
  type ApiErrorCode,
  type CachedScanAttachmentsResponse,
  type CachedScanOldGenerationsResponse,
  type CancelPluginTaskResponse,
  type CancelUpgradeResponse,
  type CancelWorkspaceIndexResponse,
  type CleanAttachmentsRequest,
  type CleanAttachmentsResponse,
  type CleanOldGenerationsRequest,
  type CleanOldGenerationsResponse,
  type CompactSearchIndexRequest,
  type CompactSearchIndexResponse,
  type ConnectionFetchRoute,
  type CrossWorkspaceMode,
  type DeleteExecuteRequest,
  type DeleteInspectRequest,
  type ExecuteDeleteResponse,
  type GetPluginTasksResponse,
  type GetSearchIndexStatusResponse,
  type GetSearchToolPolicyResponse,
  type GetSessionToolPolicyResponse,
  type GetStatusResponse,
  type GetUpgradeJobResponse,
  type IndexTaskSnapshot,
  type IndexWorkerStatus,
  type InspectDeleteResponse,
  type ListArchivedResponse,
  type RetryTasksWorkerResponse,
  type RewindDecision,
  type RollbackExecuteRequest,
  type RollbackExecuteResponse,
  type RollbackInspectRequest,
  type RollbackInspectResponse,
  type ScanAttachmentsResponse,
  type ScanOldGenerationsResponse,
  type ScanUpgradeResponse,
  type SearchDbStats,
  type SearchEventSurface,
  type SearchIndexStatusResult,
  type SessionManagerCapabilities,
  type SessionManagerStatus,
  type SessionOrigin,
  type StartAttachmentsScanResponse,
  type StartOldGenerationsScanResponse,
  type StartUpgradeRequest,
  type StartUpgradeResponse,
  type UnarchiveSessionsResponse,
  type UpdateSearchToolPolicyRequest,
  type UpdateSearchToolPolicyResponse,
  type UpdateSessionToolPolicyResponse,
  type UpdateWorkspaceIndexRequest,
  type WorkspaceIndexActionResponse,
  type WorkspaceIndexSummary,
} from '../types.ts'
import {
  SearchEngineUnavailableError,
  SessionManagerError,
  errorMessage,
} from './errors.ts'
import { classifyUpgradeError } from '../shared/format.ts'
import { PLUGIN_VERSION } from './version.ts'
import { detectBackend } from './upgrade/metadata.ts'
import type { UpgradeService } from './upgrade/upgrade-service.ts'
import type { OldGenerationService } from './upgrade/old-generations.ts'
import type { ArchiveDeleteService } from './delete/delete-service.ts'
import type { AttachmentCleanupService } from './attachments/attachment-service.ts'
import type { RollbackService } from './rollback/rollback-service.ts'
import type { SessionSearchToolsManager } from './tools/search-tools.ts'
import { PluginTaskHub } from './core/task-hub.ts'
import { createSearchTaskProvider } from './core/search-task-adapter.ts'

/** Symbol tag used to identify `dsh-session-manager/query` on `ctx.sessionQuery`. */
export const WORKSPACE_SEARCH_ENGINE_TAG = Symbol.for(
  'dsh-session-manager.workspace-search-engine',
)

/** Controller interface exposed by `WorkspaceSessionQueryEngine` over `ctx.sessionQuery`. */
export interface WorkspaceSearchController {
  readonly [WORKSPACE_SEARCH_ENGINE_TAG]: true
  getIndexStatus(signal?: AbortSignal): Promise<SearchIndexStatusResult>
  getWorkerStatus(): IndexWorkerStatus
  updateWorkspaceConfig(
    request: UpdateWorkspaceIndexRequest,
  ): Promise<WorkspaceIndexSummary>
  rebuildWorkspace(workspaceId: string): Promise<WorkspaceIndexSummary>
  clearWorkspace(workspaceId: string): Promise<WorkspaceIndexSummary>
  cancelWorkspace(workspaceId: string): Promise<WorkspaceIndexSummary>
  cancelTask(taskId: string): Promise<IndexTaskSnapshot>
  compactIndex(request?: CompactSearchIndexRequest): Promise<IndexTaskSnapshot>
  retryWorker?(): Promise<IndexWorkerStatus>
  searchSessionsAdvanced(
    request: AdvancedSearchSessionsRequest,
    exec?: { signal?: AbortSignal },
  ): Promise<AdvancedSearchSessionsResult>
  searchSessionEventsAdvanced(
    request: AdvancedSearchEventsRequest,
    exec?: { signal?: AbortSignal },
  ): Promise<AdvancedSearchEventsResult>
  searchSessionEventsForTool?(
    request: AdvancedSearchEventsRequest,
    options?: {
      skipWorkspaceEnabledCheck?: boolean
      maxSeqExclusive?: number
      signal?: AbortSignal
    },
  ): Promise<AdvancedSearchEventsResult>
  getEnabledWorkspaceIds?(): string[]
  onIndexStateChanged?(listener: () => void): () => void
  removeSessions(sessionIds: readonly string[]): Promise<void> | void
  refreshSessions?(sessionIds: readonly string[]): Promise<void> | void
  reindexSession?(
    sessionId: string,
    options?: {
      priority?: 'high' | 'normal'
      reason?: 'rollback' | 'manual' | 'unarchive' | 'title'
    },
  ): Promise<void> | void
  waitForIdle(workspaceId?: string): Promise<void>
}

/** Detect whether `ctx.sessionQuery` is our mounted workspace search engine. */
export function getWorkspaceSearchController(
  ctx: Context,
): WorkspaceSearchController | undefined {
  let candidate: unknown
  const getter = (ctx as { get?: (name: string) => unknown }).get
  if (typeof getter === 'function') {
    try {
      candidate = getter.call(ctx, 'sessionQuery')
    } catch {
      // Optional service lookup may throw on minimal or partially initialized contexts.
    }
  }
  if (candidate === undefined) {
    try {
      candidate = (ctx as unknown as Record<string, unknown>).sessionQuery
    } catch {
      // Property access may throw when a proxy guards missing Cordis services.
    }
  }
  if (
    typeof candidate === 'object' &&
    candidate !== null &&
    (candidate as Record<symbol, unknown>)[WORKSPACE_SEARCH_ENGINE_TAG] === true
  ) {
    return candidate as WorkspaceSearchController
  }
  return undefined
}

/** Services and metadata wired into the route table by the plugin entry. */
export interface RegisterRoutesOptions {
  upgrade: UpgradeService
  oldGenerations: OldGenerationService
  archiveDelete: ArchiveDeleteService
  attachments: AttachmentCleanupService
  rollback?: RollbackService
  searchTools?: SessionSearchToolsManager
  taskHub?: PluginTaskHub
  /** Overrides the package version reported by `GET /status`. */
  version?: string
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

function errorResponse(
  code: ApiErrorCode,
  error: string,
  status: number,
  details?: Record<string, unknown>,
): Response {
  const body: ApiErr =
    details === undefined
      ? { ok: false, code, error }
      : { ok: false, code, error, details }
  return json(body, status)
}

/** Map thrown domain errors onto stable HTTP status codes and API error envelopes. */
function errorResponseFromUnknown(error: unknown): Response {
  if (error instanceof SessionManagerError) {
    switch (error.code) {
      case 'unsupported_backend':
        return errorResponse(error.code, error.message, 400, error.details)
      case 'job_already_running':
        return errorResponse(error.code, error.message, 409, error.details)
      case 'delete_in_progress':
        return errorResponse(error.code, error.message, 409, error.details)
      case 'attachment_cleanup_in_progress':
        return errorResponse(error.code, error.message, 409, error.details)
      case 'rollback_in_progress':
        return errorResponse(error.code, error.message, 409, error.details)
      case 'rollback_unsupported_session':
        return errorResponse(error.code, error.message, 400, error.details)
      case 'rollback_invalid_cut':
        return errorResponse(error.code, error.message, 400, error.details)
      case 'rollback_inherited_prefix':
        return errorResponse(error.code, error.message, 400, error.details)
      case 'rollback_plan_stale':
        return errorResponse(error.code, error.message, 409, error.details)
      case 'conflict':
        return errorResponse(error.code, error.message, 409, error.details)
      case 'invalid_request':
        return errorResponse(error.code, error.message, 400, error.details)
      case 'session_not_found':
        return errorResponse(error.code, error.message, 404, error.details)
      case 'session_not_archived':
        return errorResponse(error.code, error.message, 400, error.details)
      case 'session_active':
        return errorResponse(error.code, error.message, 409, error.details)
      case 'confirmation_required':
        return errorResponse(error.code, error.message, 409, error.details)
      case 'unreadable_sessions':
        return errorResponse(error.code, error.message, 409, error.details)
      case 'attachment_not_found':
        return errorResponse(error.code, error.message, 404, error.details)
      case 'search_engine_unavailable':
        return errorResponse(error.code, error.message, 503, error.details)
      case 'workspace_index_disabled':
        return errorResponse(error.code, error.message, 409, error.details)
      case 'task_not_found':
        return errorResponse(error.code, error.message, 404, error.details)
      case 'worker_degraded':
        return errorResponse(error.code, error.message, 503, error.details)
      case 'invalid_query':
        return errorResponse(error.code, error.message, 400, error.details)
      case 'stale_cursor':
        return errorResponse(error.code, error.message, 409, error.details)
      case 'workspace_not_found':
        return errorResponse(error.code, error.message, 404, error.details)
    }
  }
  const queryCode =
    typeof error === 'object' &&
    error !== null &&
    typeof (error as { code?: unknown }).code === 'string' &&
    (error as { code: string }).code.startsWith('SESSION_QUERY_')
      ? (error as { code: string }).code
      : undefined
  if (queryCode !== undefined) {
    const message = errorMessage(error)
    switch (queryCode) {
      case 'SESSION_QUERY_INVALID_QUERY':
        return errorResponse('invalid_query', message, 400)
      case 'SESSION_QUERY_INVALID_LIMIT':
      case 'SESSION_QUERY_INVALID_FILTER':
      case 'SESSION_QUERY_INVALID_CURSOR':
        return errorResponse('invalid_request', message, 400)
      case 'SESSION_QUERY_STALE_CURSOR':
        return errorResponse('stale_cursor', message, 409)
      case 'SESSION_QUERY_SESSION_NOT_FOUND':
        return errorResponse('session_not_found', message, 404)
      case 'SESSION_QUERY_SEARCH_DISABLED':
        return errorResponse('search_engine_unavailable', message, 503)
    }
  }
  const message = errorMessage(error)
  if (classifyUpgradeError(error).kind === 'not_found') {
    return errorResponse('session_not_found', message, 404)
  }
  return errorResponse('internal_error', message, 500)
}

function route(
  handler: (request: Request) => Promise<Response>,
): (request: Request) => Promise<Response> {
  return async (request) => {
    try {
      return await handler(request)
    } catch (error) {
      return errorResponseFromUnknown(error)
    }
  }
}

function defineRoute(
  endpoint: ApiEndpointKey,
  handler: (request: Request) => Promise<Response>,
): ConnectionFetchRoute {
  return {
    path: API_ENDPOINTS[endpoint],
    methods: [API_METHODS[endpoint]],
    requestBody: 'buffered',
    fetch: route(handler),
  }
}

function defineMethodRoute(
  path: string,
  handlers: Partial<
    Record<'GET' | 'POST', (request: Request) => Promise<Response>>
  >,
): ConnectionFetchRoute {
  const methods = Object.keys(handlers) as Array<'GET' | 'POST'>
  return {
    path,
    methods,
    requestBody: 'buffered',
    fetch: route(async (request) => {
      const handler = handlers[request.method.toUpperCase() as 'GET' | 'POST']
      if (handler === undefined) {
        return errorResponse(
          'invalid_request',
          `Unsupported method: ${request.method}.`,
          405,
        )
      }
      return handler(request)
    }),
  }
}

type BodyResult =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; response: Response }

/** Read and validate a request body as a plain JSON object, defaulting empty bodies to `{}`. */
async function parseJsonObjectBody(request: Request): Promise<BodyResult> {
  let raw: string
  try {
    raw = await request.text()
  } catch (error) {
    return {
      ok: false,
      response: errorResponse(
        'invalid_request',
        `Failed to read request body: ${errorMessage(error)}`,
        400,
      ),
    }
  }
  if (raw.trim() === '') return { ok: true, body: {} }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {
      ok: false,
      response: errorResponse(
        'invalid_request',
        'Request body must be valid JSON.',
        400,
      ),
    }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      response: errorResponse(
        'invalid_request',
        'Request body must be a JSON object.',
        400,
      ),
    }
  }
  return { ok: true, body: parsed as Record<string, unknown> }
}

type SessionIdsResult =
  | { ok: true; sessionIds: string[] | undefined }
  | { ok: false; response: Response }

function parseSessionIdsField(body: Record<string, unknown>): SessionIdsResult {
  if (!('sessionIds' in body) || body.sessionIds === undefined) {
    return { ok: true, sessionIds: undefined }
  }
  const value = body.sessionIds
  if (!Array.isArray(value)) {
    return {
      ok: false,
      response: errorResponse(
        'invalid_request',
        'sessionIds must be an array of non-empty strings.',
        400,
      ),
    }
  }
  const sessionIds: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      return {
        ok: false,
        response: errorResponse(
          'invalid_request',
          'sessionIds must be an array of non-empty strings.',
          400,
        ),
      }
    }
    sessionIds.push(item)
  }
  return { ok: true, sessionIds }
}

type RequiredSessionIdsResult =
  { ok: true; sessionIds: string[] } | { ok: false; response: Response }

function parseRequiredSessionIds(
  body: Record<string, unknown>,
): RequiredSessionIdsResult {
  if (!('sessionIds' in body) || body.sessionIds === undefined) {
    return {
      ok: false,
      response: errorResponse(
        'invalid_request',
        'sessionIds must be a non-empty array of non-empty strings.',
        400,
      ),
    }
  }
  const value = body.sessionIds
  if (!Array.isArray(value) || value.length === 0) {
    return {
      ok: false,
      response: errorResponse(
        'invalid_request',
        'sessionIds must be a non-empty array of non-empty strings.',
        400,
      ),
    }
  }
  const sessionIds: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      return {
        ok: false,
        response: errorResponse(
          'invalid_request',
          'sessionIds must be a non-empty array of non-empty strings.',
          400,
        ),
      }
    }
    sessionIds.push(item)
  }
  return { ok: true, sessionIds }
}

type OptionalStringArrayResult =
  { ok: true; value: string[] | undefined } | { ok: false; response: Response }

function parseOptionalStringArrayField(
  body: Record<string, unknown>,
  field: string,
): OptionalStringArrayResult {
  if (!(field in body) || body[field] === undefined) {
    return { ok: true, value: undefined }
  }
  const value = body[field]
  if (!Array.isArray(value)) {
    return {
      ok: false,
      response: errorResponse(
        'invalid_request',
        `${field} must be an array of non-empty strings.`,
        400,
      ),
    }
  }
  const items: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      return {
        ok: false,
        response: errorResponse(
          'invalid_request',
          `${field} must be an array of non-empty strings.`,
          400,
        ),
      }
    }
    items.push(item)
  }
  return { ok: true, value: items }
}

function parseAttachmentIdsField(
  body: Record<string, unknown>,
): { ok: true; value: string[] } | { ok: false; response: Response } {
  const value = body.attachmentIds
  if (!Array.isArray(value) || value.length === 0) {
    return {
      ok: false,
      response: errorResponse(
        'invalid_request',
        'attachmentIds must be a non-empty array of non-empty strings.',
        400,
      ),
    }
  }
  const ids: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      return {
        ok: false,
        response: errorResponse(
          'invalid_request',
          'attachmentIds must be a non-empty array of non-empty strings.',
          400,
        ),
      }
    }
    ids.push(item)
  }
  return { ok: true, value: ids }
}

function parseOptionalGraceMinutesQuery(
  request: Request,
): { ok: true; value: number | undefined } | { ok: false; response: Response } {
  const raw = new URL(request.url).searchParams.get('graceMinutes')
  if (raw === null || raw.trim() === '') return { ok: true, value: undefined }
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) {
    return {
      ok: false,
      response: errorResponse(
        'invalid_request',
        'graceMinutes must be a non-negative finite number.',
        400,
      ),
    }
  }
  return { ok: true, value }
}

function parseOptionalGraceMinutesBody(
  body: Record<string, unknown>,
): { ok: true; value: number | undefined } | { ok: false; response: Response } {
  if (!('graceMinutes' in body) || body.graceMinutes === undefined) {
    return { ok: true, value: undefined }
  }
  const value = body.graceMinutes
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return {
      ok: false,
      response: errorResponse(
        'invalid_request',
        'graceMinutes must be a non-negative finite number.',
        400,
      ),
    }
  }
  return { ok: true, value }
}

function parseOptionalBooleanField(
  body: Record<string, unknown>,
  field: string,
):
  { ok: true; value: boolean | undefined } | { ok: false; response: Response } {
  if (!(field in body) || body[field] === undefined) {
    return { ok: true, value: undefined }
  }
  const value = body[field]
  if (typeof value !== 'boolean') {
    return {
      ok: false,
      response: errorResponse(
        'invalid_request',
        `${field} must be a boolean.`,
        400,
      ),
    }
  }
  return { ok: true, value }
}

type RewindDecisionsResult =
  | { ok: true; value: Record<string, RewindDecision> | undefined }
  | { ok: false; response: Response }

function parseRewindDecisionsField(
  body: Record<string, unknown>,
): RewindDecisionsResult {
  if (!('rewindDecisions' in body) || body.rewindDecisions === undefined) {
    return { ok: true, value: undefined }
  }
  const value = body.rewindDecisions
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {
      ok: false,
      response: errorResponse(
        'invalid_request',
        'rewindDecisions must be an object mapping session ids to "keep" or "delete".',
        400,
      ),
    }
  }
  const decisions: Record<string, RewindDecision> = {}
  for (const [key, decision] of Object.entries(
    value as Record<string, unknown>,
  )) {
    if (
      key.trim().length === 0 ||
      (decision !== 'keep' && decision !== 'delete')
    ) {
      return {
        ok: false,
        response: errorResponse(
          'invalid_request',
          'rewindDecisions must be an object mapping session ids to "keep" or "delete".',
          400,
        ),
      }
    }
    decisions[key] = decision
  }
  return { ok: true, value: decisions }
}

function getConnection(ctx: Context): HostConnectionHandle | undefined {
  const getter = (ctx as { get?: (name: string) => unknown }).get
  if (typeof getter === 'function') {
    try {
      const value = getter.call(ctx, 'connection')
      if (value !== undefined) return value as HostConnectionHandle
    } catch {
      // Fall back to direct property access if ctx.get rejects missing services.
    }
  }
  try {
    return (ctx as unknown as { connection?: HostConnectionHandle }).connection
  } catch {
    return undefined
  }
}

function warn(ctx: Context, message: string): void {
  try {
    const logger = (ctx as { logger?: { warn?: (message: string) => void } })
      .logger
    logger?.warn?.(message)
  } catch {
    // Logging must never interrupt route registration or cleanup.
  }
}

async function buildStatus(
  ctx: Context,
  upgrade: UpgradeService,
  attachments: AttachmentCleanupService,
  hasRollback: boolean,
  version: string,
  signal: AbortSignal | undefined,
): Promise<SessionManagerStatus> {
  const snapshots = await ctx.sessionPersistence.list({ signal })
  const { backend, detail } = detectBackend(snapshots)
  const supported = backend === 'jsonl'
  const capabilities: SessionManagerCapabilities = {
    upgrade: supported,
    oldGenerationsCleanup: supported,
    archiveDelete: supported,
    attachmentCleanup: attachments.isSupported(),
    rollback: hasRollback && supported,
    workspaceSearch: getWorkspaceSearchController(ctx) !== undefined,
  }
  return {
    pluginId: PLUGIN_ID,
    version,
    backend,
    backendDetail: detail,
    capabilities,
    upgradeJob: upgrade.getJobSummary(),
  }
}

/**
 * Register every session-manager endpoint on `connection.fetch`.
 *
 * Returns nothing: the async route disposers are owned by a single
 * `ctx.effect`, so unloading the plugin fiber removes every route.
 */
export function registerRoutes(
  ctx: Context,
  options: RegisterRoutesOptions,
): void {
  const connection = getConnection(ctx)
  if (connection === undefined) {
    warn(
      ctx,
      'session-manager: the connection service is unavailable, so /api/session-manager routes were not registered',
    )
    return
  }
  const disposers: Array<() => Promise<void>> = []
  const register = (fetchRoute: ConnectionFetchRoute): void => {
    disposers.push(connection.fetch.register(fetchRoute))
  }
  const version = options.version ?? PLUGIN_VERSION
  const ownsTaskHub = options.taskHub === undefined
  const taskHub = options.taskHub ?? new PluginTaskHub()
  if (ownsTaskHub) {
    taskHub.registerExternalProvider(createSearchTaskProvider(ctx))
  }
  const parseCachedMode = (request: Request): 'none' | 'prefer' | 'only' => {
    const raw = new URL(request.url).searchParams.get('cached')
    if (raw === 'only') return 'only'
    if (raw === '1' || raw === 'true') return 'prefer'
    return 'none'
  }

  register(
    defineRoute('getStatus', async (request) => {
      const status = await buildStatus(
        ctx,
        options.upgrade,
        options.attachments,
        options.rollback !== undefined,
        version,
        request.signal,
      )
      const response: GetStatusResponse = { ok: true, data: status }
      return json(response)
    }),
  )

  register(
    defineRoute('scanUpgrade', async (request) => {
      const result = await options.upgrade.scanUpgrade(request.signal)
      const response: ScanUpgradeResponse = { ok: true, data: result }
      return json(response)
    }),
  )

  register(
    defineRoute('startUpgrade', async (request) => {
      const parsed = await parseJsonObjectBody(request)
      if (!parsed.ok) return parsed.response
      const ids = parseSessionIdsField(parsed.body)
      if (!ids.ok) return ids.response
      const body: StartUpgradeRequest =
        ids.sessionIds === undefined ? {} : { sessionIds: ids.sessionIds }
      const snapshot = await options.upgrade.startUpgrade(body)
      const response: StartUpgradeResponse = { ok: true, data: snapshot }
      return json(response)
    }),
  )

  register(
    defineRoute('getUpgradeJob', async () => {
      const snapshot = options.upgrade.getJob()
      const response: GetUpgradeJobResponse = { ok: true, data: snapshot }
      return json(response)
    }),
  )

  register(
    defineRoute('cancelUpgrade', async (request) => {
      const parsed = await parseJsonObjectBody(request)
      if (!parsed.ok) return parsed.response
      const snapshot = await options.upgrade.cancelUpgrade()
      const response: CancelUpgradeResponse = { ok: true, data: snapshot }
      return json(response)
    }),
  )

  register(
    defineRoute('scanOldGenerations', async (request) => {
      const cachedMode = parseCachedMode(request)
      if (cachedMode !== 'none') {
        const hit = options.oldGenerations.getCachedScan()
        if (hit !== null) {
          const response: ScanOldGenerationsResponse = { ok: true, data: hit }
          return json(response)
        }
        if (cachedMode === 'only') {
          const response: CachedScanOldGenerationsResponse = {
            ok: true,
            data: null,
          }
          return json(response)
        }
      }
      const result = await options.oldGenerations.scanOldGenerations(
        request.signal,
      )
      const response: ScanOldGenerationsResponse = { ok: true, data: result }
      return json(response)
    }),
  )

  register(
    defineRoute('startOldGenerationsScan', async (request) => {
      const parsed = await parseJsonObjectBody(request)
      if (!parsed.ok) return parsed.response
      const force = parseOptionalBooleanField(parsed.body, 'force')
      if (!force.ok) return force.response
      const result = options.oldGenerations.startBackgroundScan(
        taskHub,
        force.value === undefined ? {} : { force: force.value },
      )
      const response: StartOldGenerationsScanResponse = {
        ok: true,
        data: result,
      }
      return json(response)
    }),
  )

  register(
    defineRoute('cleanOldGenerations', async (request) => {
      const parsed = await parseJsonObjectBody(request)
      if (!parsed.ok) return parsed.response
      const ids = parseSessionIdsField(parsed.body)
      if (!ids.ok) return ids.response
      const body: CleanOldGenerationsRequest =
        ids.sessionIds === undefined ? {} : { sessionIds: ids.sessionIds }
      const result = await options.oldGenerations.cleanOldGenerations(
        body,
        request.signal,
        taskHub,
      )
      const response: CleanOldGenerationsResponse = { ok: true, data: result }
      return json(response)
    }),
  )

  register(
    defineRoute('listArchived', async (request) => {
      const result = await options.archiveDelete.listArchived(request.signal)
      const response: ListArchivedResponse = { ok: true, data: result }
      return json(response)
    }),
  )

  register(
    defineRoute('unarchiveArchived', async (request) => {
      const parsed = await parseJsonObjectBody(request)
      if (!parsed.ok) return parsed.response
      const ids = parseRequiredSessionIds(parsed.body)
      if (!ids.ok) return ids.response
      const result = await options.archiveDelete.unarchiveSessions(
        { sessionIds: ids.sessionIds },
        request.signal,
      )
      const response: UnarchiveSessionsResponse = { ok: true, data: result }
      return json(response)
    }),
  )

  register(
    defineRoute('inspectDelete', async (request) => {
      const parsed = await parseJsonObjectBody(request)
      if (!parsed.ok) return parsed.response
      const ids = parseRequiredSessionIds(parsed.body)
      if (!ids.ok) return ids.response
      const rewind = parseOptionalStringArrayField(
        parsed.body,
        'deleteRewindIds',
      )
      if (!rewind.ok) return rewind.response
      const body: DeleteInspectRequest = {
        sessionIds: ids.sessionIds,
        ...(rewind.value === undefined
          ? {}
          : { deleteRewindIds: rewind.value }),
      }
      const result = await options.archiveDelete.inspectDelete(
        body,
        request.signal,
      )
      const response: InspectDeleteResponse = { ok: true, data: result }
      return json(response)
    }),
  )

  register(
    defineRoute('executeDelete', async (request) => {
      const parsed = await parseJsonObjectBody(request)
      if (!parsed.ok) return parsed.response
      const ids = parseRequiredSessionIds(parsed.body)
      if (!ids.ok) return ids.response
      const rewindDecisions = parseRewindDecisionsField(parsed.body)
      if (!rewindDecisions.ok) return rewindDecisions.response
      const scheduleIds = parseOptionalStringArrayField(
        parsed.body,
        'deleteScheduleIds',
      )
      if (!scheduleIds.ok) return scheduleIds.response
      const body: DeleteExecuteRequest = {
        sessionIds: ids.sessionIds,
        ...(rewindDecisions.value === undefined
          ? {}
          : { rewindDecisions: rewindDecisions.value }),
        ...(scheduleIds.value === undefined
          ? {}
          : { deleteScheduleIds: scheduleIds.value }),
      }
      const result = await options.archiveDelete.executeDelete(
        body,
        request.signal,
        taskHub,
      )
      const response: ExecuteDeleteResponse = { ok: true, data: result }
      return json(response)
    }),
  )

  const parseRollbackBase = (
    body: Record<string, unknown>,
  ):
    | { ok: true; value: RollbackInspectRequest }
    | { ok: false; response: Response } => {
    const sessionId = body.sessionId
    if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
      return {
        ok: false,
        response: errorResponse(
          'invalid_request',
          'sessionId must be a non-empty string.',
          400,
        ),
      }
    }
    const cutSeq = body.cutSeq
    if (
      typeof cutSeq !== 'number' ||
      !Number.isSafeInteger(cutSeq) ||
      cutSeq < 0
    ) {
      return {
        ok: false,
        response: errorResponse(
          'invalid_request',
          'cutSeq must be a non-negative safe integer.',
          400,
        ),
      }
    }
    let messageId: string | undefined
    if ('messageId' in body && body.messageId !== undefined) {
      if (typeof body.messageId !== 'string' || body.messageId.length === 0) {
        return {
          ok: false,
          response: errorResponse(
            'invalid_request',
            'messageId must be a non-empty string when provided.',
            400,
          ),
        }
      }
      messageId = body.messageId
    }
    return {
      ok: true,
      value: {
        sessionId,
        cutSeq,
        ...(messageId === undefined ? {} : { messageId }),
      },
    }
  }

  register(
    defineRoute('rollbackInspect', async (request) => {
      if (options.rollback === undefined) {
        return errorResponse(
          'not_implemented',
          'Rollback service is not mounted on this host.',
          501,
        )
      }
      const parsed = await parseJsonObjectBody(request)
      if (!parsed.ok) return parsed.response
      const base = parseRollbackBase(parsed.body)
      if (!base.ok) return base.response
      const result = await options.rollback.inspect(base.value, request.signal)
      const response: RollbackInspectResponse = { ok: true, data: result }
      return json(response)
    }),
  )

  register(
    defineRoute('rollbackExecute', async (request) => {
      if (options.rollback === undefined) {
        return errorResponse(
          'not_implemented',
          'Rollback service is not mounted on this host.',
          501,
        )
      }
      const parsed = await parseJsonObjectBody(request)
      if (!parsed.ok) return parsed.response
      const base = parseRollbackBase(parsed.body)
      if (!base.ok) return base.response
      let expectedPlanHash: string | undefined
      if (
        'expectedPlanHash' in parsed.body &&
        parsed.body.expectedPlanHash !== undefined
      ) {
        if (
          typeof parsed.body.expectedPlanHash !== 'string' ||
          parsed.body.expectedPlanHash.length === 0
        ) {
          return errorResponse(
            'invalid_request',
            'expectedPlanHash must be a non-empty string when provided.',
            400,
          )
        }
        expectedPlanHash = parsed.body.expectedPlanHash
      }
      let expectedEventCount: number | undefined
      if (
        'expectedEventCount' in parsed.body &&
        parsed.body.expectedEventCount !== undefined
      ) {
        const count = parsed.body.expectedEventCount
        if (
          typeof count !== 'number' ||
          !Number.isSafeInteger(count) ||
          count < 0
        ) {
          return errorResponse(
            'invalid_request',
            'expectedEventCount must be a non-negative safe integer when provided.',
            400,
          )
        }
        expectedEventCount = count
      }
      const body: RollbackExecuteRequest = {
        ...base.value,
        ...(expectedPlanHash === undefined ? {} : { expectedPlanHash }),
        ...(expectedEventCount === undefined ? {} : { expectedEventCount }),
      }
      const result = await options.rollback.execute(
        body,
        request.signal,
        taskHub,
      )
      const response: RollbackExecuteResponse = { ok: true, data: result }
      return json(response)
    }),
  )

  register(
    defineRoute('scanAttachments', async (request) => {
      const grace = parseOptionalGraceMinutesQuery(request)
      if (!grace.ok) return grace.response
      const cachedMode = parseCachedMode(request)
      if (cachedMode !== 'none') {
        const hit = options.attachments.getCachedScan(grace.value)
        if (hit !== null) {
          const response: ScanAttachmentsResponse = { ok: true, data: hit }
          return json(response)
        }
        if (cachedMode === 'only') {
          const response: CachedScanAttachmentsResponse = {
            ok: true,
            data: null,
          }
          return json(response)
        }
      }
      const result = await options.attachments.scanAttachments({
        ...(grace.value === undefined ? {} : { graceMinutes: grace.value }),
        signal: request.signal,
      })
      const response: ScanAttachmentsResponse = { ok: true, data: result }
      return json(response)
    }),
  )

  register(
    defineRoute('startAttachmentsScan', async (request) => {
      const parsed = await parseJsonObjectBody(request)
      if (!parsed.ok) return parsed.response
      const grace = parseOptionalGraceMinutesBody(parsed.body)
      if (!grace.ok) return grace.response
      const force = parseOptionalBooleanField(parsed.body, 'force')
      if (!force.ok) return force.response
      const result = options.attachments.startBackgroundScan(taskHub, {
        ...(grace.value === undefined ? {} : { graceMinutes: grace.value }),
        ...(force.value === undefined ? {} : { force: force.value }),
      })
      const response: StartAttachmentsScanResponse = { ok: true, data: result }
      return json(response)
    }),
  )

  register(
    defineRoute('cleanAttachments', async (request) => {
      const parsed = await parseJsonObjectBody(request)
      if (!parsed.ok) return parsed.response
      const ids = parseAttachmentIdsField(parsed.body)
      if (!ids.ok) return ids.response
      const grace = parseOptionalGraceMinutesBody(parsed.body)
      if (!grace.ok) return grace.response
      const allowUnreadable = parseOptionalBooleanField(
        parsed.body,
        'allowUnreadableSessions',
      )
      if (!allowUnreadable.ok) return allowUnreadable.response
      const body: CleanAttachmentsRequest = {
        attachmentIds: ids.value,
        ...(grace.value === undefined ? {} : { graceMinutes: grace.value }),
        ...(allowUnreadable.value === undefined
          ? {}
          : { allowUnreadableSessions: allowUnreadable.value }),
      }
      const result = await options.attachments.cleanAttachments(
        body,
        request.signal,
        taskHub,
      )
      const response: CleanAttachmentsResponse = { ok: true, data: result }
      return json(response)
    }),
  )

  register(
    defineRoute('previewAttachment', async (request) => {
      const id = new URL(request.url).searchParams.get('id') ?? ''
      const preview = await options.attachments.readPreview(id, request.signal)
      const body = new Uint8Array(preview.bytes.byteLength)
      body.set(preview.bytes)
      return new Response(body, {
        status: 200,
        headers: {
          'content-type': preview.mediaType,
          'x-content-type-options': 'nosniff',
          'cache-control': 'private, max-age=300',
        },
      })
    }),
  )

  register(
    defineRoute('getSearchIndexStatus', async (request) => {
      const controller = getWorkspaceSearchController(ctx)
      if (controller === undefined) {
        const hasOtherProvider = (() => {
          const getter = (ctx as { get?: (name: string) => unknown }).get
          if (typeof getter === 'function') {
            try {
              if (getter.call(ctx, 'sessionQuery') !== undefined) return true
            } catch {
              // Ignore lookup errors while distinguishing unmounted vs foreign providers.
            }
          }
          try {
            return (
              (ctx as unknown as Record<string, unknown>).sessionQuery !==
              undefined
            )
          } catch {
            return false
          }
        })()
        const response: GetSearchIndexStatusResponse = {
          ok: true,
          data: {
            available: false,
            unavailableReason: hasOtherProvider
              ? 'Mounted ctx.sessionQuery is not dsh-session-manager/query; enable the session-manager-query plugin to manage workspace search indexes.'
              : 'Workspace search engine (dsh-session-manager/query) is not mounted on this host.',
            dbPath: null,
            dbSizeBytes: 0,
            dbStats: createUnavailableDbStats(),
            workerStatus: createStoppedWorkerStatus(),
            enabledWorkspaceCount: 0,
            totalIndexedSessions: 0,
            workspaces: [],
          },
        }
        return json(response)
      }
      const data = await controller.getIndexStatus(request.signal)
      const response: GetSearchIndexStatusResponse = { ok: true, data }
      return json(response)
    }),
  )

  register(
    defineRoute('getTasks', async () => {
      const response: GetPluginTasksResponse = {
        ok: true,
        data: taskHub.getStatus(),
      }
      return json(response)
    }),
  )

  register(
    defineRoute('cancelTask', async (request) => {
      const parsed = await parseJsonObjectBody(request)
      if (!parsed.ok) return parsed.response
      const taskId = parseRequiredNonEmptyString(parsed.body, 'taskId')
      if (!taskId.ok) return taskId.response
      const result = await taskHub.cancelTask(taskId.value)
      const response: CancelPluginTaskResponse = { ok: true, data: result }
      return json(response)
    }),
  )

  register(
    defineRoute('retryTasksWorker', async () => {
      const status = await taskHub.retryWorker()
      const response: RetryTasksWorkerResponse = { ok: true, data: status }
      return json(response)
    }),
  )

  register(
    defineRoute('updateWorkspaceIndex', async (request) => {
      const controller = requireSearchController(ctx)
      const parsed = await parseJsonObjectBody(request)
      if (!parsed.ok) return parsed.response
      const workspaceId = parseRequiredNonEmptyString(
        parsed.body,
        'workspaceId',
      )
      if (!workspaceId.ok) return workspaceId.response
      const enabled = parseOptionalBooleanField(parsed.body, 'enabled')
      if (!enabled.ok) return enabled.response
      const includeToolResult = parseOptionalBooleanField(
        parsed.body,
        'includeToolResult',
      )
      if (!includeToolResult.ok) return includeToolResult.response
      const clearIndex = parseOptionalBooleanField(parsed.body, 'clearIndex')
      if (!clearIndex.ok) return clearIndex.response
      const body: UpdateWorkspaceIndexRequest = {
        workspaceId: workspaceId.value,
        ...(enabled.value === undefined ? {} : { enabled: enabled.value }),
        ...(includeToolResult.value === undefined
          ? {}
          : { includeToolResult: includeToolResult.value }),
        ...(clearIndex.value === undefined
          ? {}
          : { clearIndex: clearIndex.value }),
      }
      const data = await controller.updateWorkspaceConfig(body)
      const response: WorkspaceIndexActionResponse = { ok: true, data }
      return json(response)
    }),
  )

  register(
    defineRoute('rebuildWorkspaceIndex', async (request) => {
      const controller = requireSearchController(ctx)
      const parsed = await parseJsonObjectBody(request)
      if (!parsed.ok) return parsed.response
      const workspaceId = parseRequiredNonEmptyString(
        parsed.body,
        'workspaceId',
      )
      if (!workspaceId.ok) return workspaceId.response
      const data = await controller.rebuildWorkspace(workspaceId.value)
      const response: WorkspaceIndexActionResponse = { ok: true, data }
      return json(response)
    }),
  )

  register(
    defineRoute('clearWorkspaceIndex', async (request) => {
      const controller = requireSearchController(ctx)
      const parsed = await parseJsonObjectBody(request)
      if (!parsed.ok) return parsed.response
      const workspaceId = parseRequiredNonEmptyString(
        parsed.body,
        'workspaceId',
      )
      if (!workspaceId.ok) return workspaceId.response
      const data = await controller.clearWorkspace(workspaceId.value)
      const response: WorkspaceIndexActionResponse = { ok: true, data }
      return json(response)
    }),
  )

  register(
    defineRoute('cancelWorkspaceIndex', async (request) => {
      const controller = requireSearchController(ctx)
      const parsed = await parseJsonObjectBody(request)
      if (!parsed.ok) return parsed.response
      const workspaceId = parseOptionalNonEmptyStringField(
        parsed.body,
        'workspaceId',
      )
      if (!workspaceId.ok) return workspaceId.response
      const taskId = parseOptionalNonEmptyStringField(parsed.body, 'taskId')
      if (!taskId.ok) return taskId.response
      if (workspaceId.value === undefined && taskId.value === undefined) {
        return errorResponse(
          'invalid_request',
          'Either workspaceId or taskId must be provided.',
          400,
        )
      }
      if (taskId.value !== undefined) {
        const task = await controller.cancelTask(taskId.value)
        let workspace: WorkspaceIndexSummary | null = null
        if (task.workspaceId !== null) {
          try {
            const status = await controller.getIndexStatus(request.signal)
            workspace =
              status.workspaces.find(
                (w) => w.workspaceId === task.workspaceId,
              ) ?? null
          } catch {
            // Returning the cancelled task snapshot is still valid if status refresh fails.
          }
        }
        const response: CancelWorkspaceIndexResponse = {
          ok: true,
          data: {
            cancelled: task.phase === 'cancelled',
            task,
            workspace,
          },
        }
        return json(response)
      }
      const workspace = await controller.cancelWorkspace(workspaceId.value!)
      const response: CancelWorkspaceIndexResponse = {
        ok: true,
        data: {
          cancelled: true,
          task: workspace.activeTask ?? null,
          workspace,
        },
      }
      return json(response)
    }),
  )

  register(
    defineRoute('compactSearchIndex', async (request) => {
      const controller = requireSearchController(ctx)
      const parsed = await parseJsonObjectBody(request)
      if (!parsed.ok) return parsed.response
      const forceFullVacuum = parseOptionalBooleanField(
        parsed.body,
        'forceFullVacuum',
      )
      if (!forceFullVacuum.ok) return forceFullVacuum.response
      const body: CompactSearchIndexRequest =
        forceFullVacuum.value === undefined
          ? {}
          : { forceFullVacuum: forceFullVacuum.value }
      const data = await controller.compactIndex(body)
      const response: CompactSearchIndexResponse = { ok: true, data }
      return json(response)
    }),
  )

  register(
    defineRoute('searchSessions', async (request) => {
      const controller = requireSearchController(ctx)
      const parsed = await parseJsonObjectBody(request)
      if (!parsed.ok) return parsed.response
      const query = parseRequiredString(parsed.body, 'query')
      if (!query.ok) return query.response
      const workspaceIds = parseOptionalStringArrayField(
        parsed.body,
        'workspaceIds',
      )
      if (!workspaceIds.ok) return workspaceIds.response
      if (workspaceIds.value !== undefined && workspaceIds.value.length > 100) {
        return errorResponse(
          'invalid_request',
          'workspaceIds must contain at most 100 items.',
          400,
        )
      }
      const eventTypes = parseOptionalStringArrayField(
        parsed.body,
        'eventTypes',
      )
      if (!eventTypes.ok) return eventTypes.response
      if (eventTypes.value !== undefined && eventTypes.value.length > 32) {
        return errorResponse(
          'invalid_request',
          'eventTypes must contain at most 32 items.',
          400,
        )
      }
      const surfaces = parseOptionalSurfacesField(parsed.body)
      if (!surfaces.ok) return surfaces.response
      if (surfaces.value !== undefined && surfaces.value.length > 3) {
        return errorResponse(
          'invalid_request',
          'surfaces must contain at most 3 items.',
          400,
        )
      }
      const origins = parseOptionalOriginsField(parsed.body)
      if (!origins.ok) return origins.response
      if (origins.value !== undefined && origins.value.length > 16) {
        return errorResponse(
          'invalid_request',
          'origins must contain at most 16 items.',
          400,
        )
      }
      const limit = parseOptionalNumberField(parsed.body, 'limit')
      if (!limit.ok) return limit.response
      const matchesPerSession = parseOptionalNumberField(
        parsed.body,
        'matchesPerSession',
      )
      if (!matchesPerSession.ok) return matchesPerSession.response
      if (
        matchesPerSession.value !== undefined &&
        (!Number.isInteger(matchesPerSession.value) ||
          matchesPerSession.value < 1 ||
          matchesPerSession.value > MAX_MATCHES_PER_SESSION)
      ) {
        return errorResponse(
          'invalid_request',
          `matchesPerSession must be an integer between 1 and ${MAX_MATCHES_PER_SESSION}.`,
          400,
        )
      }
      const cursor = parseOptionalStringField(parsed.body, 'cursor')
      if (!cursor.ok) return cursor.response

      const body: AdvancedSearchSessionsRequest = {
        query: query.value,
        ...(workspaceIds.value === undefined
          ? {}
          : { workspaceIds: workspaceIds.value }),
        ...(eventTypes.value === undefined
          ? {}
          : { eventTypes: eventTypes.value }),
        ...(surfaces.value === undefined ? {} : { surfaces: surfaces.value }),
        ...(origins.value === undefined ? {} : { origins: origins.value }),
        ...(limit.value === undefined ? {} : { limit: limit.value }),
        ...(matchesPerSession.value === undefined
          ? {}
          : { matchesPerSession: matchesPerSession.value }),
        ...(cursor.value === undefined ? {} : { cursor: cursor.value }),
      }
      const data = await controller.searchSessionsAdvanced(body, {
        signal: request.signal,
      })
      const response: AdvancedSearchSessionsResponse = { ok: true, data }
      return json(response)
    }),
  )

  register(
    defineRoute('searchEvents', async (request) => {
      const controller = requireSearchController(ctx)
      const parsed = await parseJsonObjectBody(request)
      if (!parsed.ok) return parsed.response
      const sessionId = parseRequiredNonEmptyString(parsed.body, 'sessionId')
      if (!sessionId.ok) return sessionId.response
      const query = parseRequiredString(parsed.body, 'query')
      if (!query.ok) return query.response
      const eventTypes = parseOptionalStringArrayField(
        parsed.body,
        'eventTypes',
      )
      if (!eventTypes.ok) return eventTypes.response
      if (eventTypes.value !== undefined && eventTypes.value.length > 32) {
        return errorResponse(
          'invalid_request',
          'eventTypes must contain at most 32 items.',
          400,
        )
      }
      const surfaces = parseOptionalSurfacesField(parsed.body)
      if (!surfaces.ok) return surfaces.response
      if (surfaces.value !== undefined && surfaces.value.length > 3) {
        return errorResponse(
          'invalid_request',
          'surfaces must contain at most 3 items.',
          400,
        )
      }
      const limit = parseOptionalNumberField(parsed.body, 'limit')
      if (!limit.ok) return limit.response
      const seqFrom = parseOptionalNumberField(parsed.body, 'seqFrom')
      if (!seqFrom.ok) return seqFrom.response
      if (
        seqFrom.value !== undefined &&
        (!Number.isSafeInteger(seqFrom.value) || seqFrom.value < 0)
      ) {
        return errorResponse(
          'invalid_request',
          'seqFrom must be a non-negative safe integer.',
          400,
        )
      }
      const seqTo = parseOptionalNumberField(parsed.body, 'seqTo')
      if (!seqTo.ok) return seqTo.response
      if (
        seqTo.value !== undefined &&
        (!Number.isSafeInteger(seqTo.value) || seqTo.value < 0)
      ) {
        return errorResponse(
          'invalid_request',
          'seqTo must be a non-negative safe integer.',
          400,
        )
      }
      const cursor = parseOptionalStringField(parsed.body, 'cursor')
      if (!cursor.ok) return cursor.response

      const body: AdvancedSearchEventsRequest = {
        sessionId: sessionId.value,
        query: query.value,
        ...(eventTypes.value === undefined
          ? {}
          : { eventTypes: eventTypes.value }),
        ...(surfaces.value === undefined ? {} : { surfaces: surfaces.value }),
        ...(seqFrom.value === undefined ? {} : { seqFrom: seqFrom.value }),
        ...(seqTo.value === undefined ? {} : { seqTo: seqTo.value }),
        ...(limit.value === undefined ? {} : { limit: limit.value }),
        ...(cursor.value === undefined ? {} : { cursor: cursor.value }),
      }
      const data = await controller.searchSessionEventsAdvanced(body, {
        signal: request.signal,
      })
      const response: AdvancedSearchEventsResponse = { ok: true, data }
      return json(response)
    }),
  )

  register(
    defineMethodRoute(API_ENDPOINTS.getSearchToolPolicy, {
      GET: async () => {
        const searchTools = requireSearchToolsManager(options.searchTools)
        const response: GetSearchToolPolicyResponse = {
          ok: true,
          data: searchTools.getPolicyStatus(),
        }
        return json(response)
      },
      POST: async (request) => {
        const searchTools = requireSearchToolsManager(options.searchTools)
        const parsed = await parseJsonObjectBody(request)
        if (!parsed.ok) return parsed.response
        const body = parsed.body
        const update: UpdateSearchToolPolicyRequest = {}

        if (body.global !== undefined) {
          if (
            typeof body.global !== 'object' ||
            body.global === null ||
            Array.isArray(body.global)
          ) {
            return errorResponse(
              'invalid_request',
              'global must be an object.',
              400,
            )
          }
          const g = body.global as Record<string, unknown>
          const toolsEnabled = parseOptionalBooleanField(g, 'toolsEnabled')
          if (!toolsEnabled.ok) return toolsEnabled.response
          const onlyIndexedWorkspaces = parseOptionalBooleanField(
            g,
            'onlyIndexedWorkspaces',
          )
          if (!onlyIndexedWorkspaces.ok) return onlyIndexedWorkspaces.response
          const allowCrossWorkspaceByDefault = parseOptionalBooleanField(
            g,
            'allowCrossWorkspaceByDefault',
          )
          if (!allowCrossWorkspaceByDefault.ok) {
            return allowCrossWorkspaceByDefault.response
          }
          const allowCurrentSessionSearch = parseOptionalBooleanField(
            g,
            'allowCurrentSessionSearch',
          )
          if (!allowCurrentSessionSearch.ok) {
            return allowCurrentSessionSearch.response
          }
          update.global = {
            ...(toolsEnabled.value === undefined
              ? {}
              : { toolsEnabled: toolsEnabled.value }),
            ...(onlyIndexedWorkspaces.value === undefined
              ? {}
              : { onlyIndexedWorkspaces: onlyIndexedWorkspaces.value }),
            ...(allowCrossWorkspaceByDefault.value === undefined
              ? {}
              : {
                  allowCrossWorkspaceByDefault:
                    allowCrossWorkspaceByDefault.value,
                }),
            ...(allowCurrentSessionSearch.value === undefined
              ? {}
              : { allowCurrentSessionSearch: allowCurrentSessionSearch.value }),
          }
        }

        if (body.workspace !== undefined) {
          if (
            typeof body.workspace !== 'object' ||
            body.workspace === null ||
            Array.isArray(body.workspace)
          ) {
            return errorResponse(
              'invalid_request',
              'workspace must be an object.',
              400,
            )
          }
          const w = body.workspace as Record<string, unknown>
          const workspaceId = parseRequiredNonEmptyString(w, 'workspaceId')
          if (!workspaceId.ok) return workspaceId.response
          const toolDisabledOverride = parseOptionalBooleanField(
            w,
            'toolDisabledOverride',
          )
          if (!toolDisabledOverride.ok) return toolDisabledOverride.response
          const allowCrossWorkspaceRead = parseOptionalBooleanField(
            w,
            'allowCrossWorkspaceRead',
          )
          if (!allowCrossWorkspaceRead.ok) {
            return allowCrossWorkspaceRead.response
          }
          const crossWorkspaceEnabled = parseOptionalCrossWorkspaceModeField(
            w,
            'crossWorkspaceEnabled',
          )
          if (!crossWorkspaceEnabled.ok) return crossWorkspaceEnabled.response
          const currentSessionSearchEnabled =
            parseOptionalCrossWorkspaceModeField(
              w,
              'currentSessionSearchEnabled',
            )
          if (!currentSessionSearchEnabled.ok) {
            return currentSessionSearchEnabled.response
          }
          update.workspace = {
            workspaceId: workspaceId.value,
            ...(toolDisabledOverride.value === undefined
              ? {}
              : { toolDisabledOverride: toolDisabledOverride.value }),
            ...(allowCrossWorkspaceRead.value === undefined
              ? {}
              : { allowCrossWorkspaceRead: allowCrossWorkspaceRead.value }),
            ...(crossWorkspaceEnabled.value === undefined
              ? {}
              : { crossWorkspaceEnabled: crossWorkspaceEnabled.value }),
            ...(currentSessionSearchEnabled.value === undefined
              ? {}
              : {
                  currentSessionSearchEnabled:
                    currentSessionSearchEnabled.value,
                }),
          }
        }

        if (update.global === undefined && update.workspace === undefined) {
          return errorResponse(
            'invalid_request',
            'Provide at least one of global or workspace to update.',
            400,
          )
        }

        const data = await searchTools.updatePolicy(update)
        const response: UpdateSearchToolPolicyResponse = { ok: true, data }
        return json(response)
      },
    }),
  )

  register(
    defineMethodRoute(API_ENDPOINTS.getSessionToolPolicy, {
      GET: async (request) => {
        const searchTools = requireSearchToolsManager(options.searchTools)
        const sessionId = (
          new URL(request.url).searchParams.get('sessionId') ?? ''
        ).trim()
        if (sessionId.length === 0) {
          return errorResponse(
            'invalid_request',
            'sessionId query parameter is required.',
            400,
          )
        }
        const data = await searchTools.getSessionToolPolicy(sessionId)
        const response: GetSessionToolPolicyResponse = { ok: true, data }
        return json(response)
      },
      POST: async (request) => {
        const searchTools = requireSearchToolsManager(options.searchTools)
        const parsed = await parseJsonObjectBody(request)
        if (!parsed.ok) return parsed.response
        const sessionId = parseRequiredNonEmptyString(parsed.body, 'sessionId')
        if (!sessionId.ok) return sessionId.response
        const mode = parseRequiredCrossWorkspaceModeField(
          parsed.body,
          'crossWorkspaceMode',
        )
        if (!mode.ok) return mode.response
        await searchTools.setSessionPolicy(sessionId.value, {
          crossWorkspaceMode: mode.value,
        })
        const data = await searchTools.getSessionToolPolicy(sessionId.value)
        const response: UpdateSessionToolPolicyResponse = { ok: true, data }
        return json(response)
      },
    }),
  )

  if (ownsTaskHub) {
    disposers.push(() => taskHub.dispose())
  }

  ctx.effect(
    () => async () => {
      const pending = disposers.splice(0)
      await Promise.all(
        pending.map(async (dispose) => {
          try {
            await dispose()
          } catch {
            // Best-effort cleanup so one failing disposer does not block the rest.
          }
        }),
      )
    },
    'session-manager: routes',
  )
}

/** Resolve the mounted workspace search controller or throw {@link SearchEngineUnavailableError}. */
function requireSearchController(ctx: Context): WorkspaceSearchController {
  const controller = getWorkspaceSearchController(ctx)
  if (controller === undefined) {
    throw new SearchEngineUnavailableError()
  }
  return controller
}

/** Resolve the search tools manager or throw a `search_engine_unavailable` error. */
function requireSearchToolsManager(
  searchTools: SessionSearchToolsManager | undefined,
): SessionSearchToolsManager {
  if (searchTools === undefined) {
    throw new SessionManagerError(
      'search_engine_unavailable',
      'Search tools manager is not initialized.',
    )
  }
  return searchTools
}

function isCrossWorkspaceMode(value: unknown): value is CrossWorkspaceMode {
  return value === 'inherit' || value === 'enabled' || value === 'disabled'
}

function parseOptionalCrossWorkspaceModeField(
  body: Record<string, unknown>,
  field: string,
):
  | { ok: true; value: CrossWorkspaceMode | undefined }
  | { ok: false; response: Response } {
  const value = body[field]
  if (value === undefined) return { ok: true, value: undefined }
  if (!isCrossWorkspaceMode(value)) {
    return {
      ok: false,
      response: errorResponse(
        'invalid_request',
        `${field} must be "inherit", "enabled", or "disabled".`,
        400,
      ),
    }
  }
  return { ok: true, value }
}

function parseRequiredCrossWorkspaceModeField(
  body: Record<string, unknown>,
  field: string,
): { ok: true; value: CrossWorkspaceMode } | { ok: false; response: Response } {
  const value = body[field]
  if (!isCrossWorkspaceMode(value)) {
    return {
      ok: false,
      response: errorResponse(
        'invalid_request',
        `${field} must be "inherit", "enabled", or "disabled".`,
        400,
      ),
    }
  }
  return { ok: true, value }
}

type StringFieldResult =
  { ok: true; value: string } | { ok: false; response: Response }

function parseRequiredNonEmptyString(
  body: Record<string, unknown>,
  field: string,
): StringFieldResult {
  const value = body[field]
  if (typeof value !== 'string' || value.trim().length === 0) {
    return {
      ok: false,
      response: errorResponse(
        'invalid_request',
        `${field} must be a non-empty string.`,
        400,
      ),
    }
  }
  return { ok: true, value }
}

function parseRequiredString(
  body: Record<string, unknown>,
  field: string,
): StringFieldResult {
  if (!(field in body) || typeof body[field] !== 'string') {
    return {
      ok: false,
      response: errorResponse(
        'invalid_request',
        `${field} must be a string.`,
        400,
      ),
    }
  }
  return { ok: true, value: body[field] }
}

type OptionalStringResult =
  { ok: true; value: string | undefined } | { ok: false; response: Response }

function parseOptionalStringField(
  body: Record<string, unknown>,
  field: string,
): OptionalStringResult {
  if (!(field in body) || body[field] === undefined) {
    return { ok: true, value: undefined }
  }
  if (typeof body[field] !== 'string') {
    return {
      ok: false,
      response: errorResponse(
        'invalid_request',
        `${field} must be a string.`,
        400,
      ),
    }
  }
  return { ok: true, value: body[field] }
}

function parseOptionalNonEmptyStringField(
  body: Record<string, unknown>,
  field: string,
): OptionalStringResult {
  if (!(field in body) || body[field] === undefined) {
    return { ok: true, value: undefined }
  }
  if (typeof body[field] !== 'string' || body[field].trim().length === 0) {
    return {
      ok: false,
      response: errorResponse(
        'invalid_request',
        `${field} must be a non-empty string.`,
        400,
      ),
    }
  }
  return { ok: true, value: body[field] }
}

function createUnavailableDbStats(): SearchDbStats {
  return {
    dbPath: null,
    dbSizeBytes: 0,
    logicalIndexBytes: 0,
    reclaimableBytes: 0,
    pageCount: 0,
    freelistPages: 0,
    pageSize: 0,
    schemaVersion: '1',
    tokenizerVersion: '',
    lastOptimizeAt: null,
    lastVacuumAt: null,
  }
}

function createStoppedWorkerStatus(): IndexWorkerStatus {
  return {
    workerState: 'stopped',
    restartCount: 0,
    activeTask: null,
    queuedTasks: [],
    recentTasks: [],
    dbStats: createUnavailableDbStats(),
    lastError: null,
  }
}

type OptionalNumberResult =
  { ok: true; value: number | undefined } | { ok: false; response: Response }

function parseOptionalNumberField(
  body: Record<string, unknown>,
  field: string,
): OptionalNumberResult {
  if (!(field in body) || body[field] === undefined) {
    return { ok: true, value: undefined }
  }
  if (typeof body[field] !== 'number') {
    return {
      ok: false,
      response: errorResponse(
        'invalid_request',
        `${field} must be a number.`,
        400,
      ),
    }
  }
  return { ok: true, value: body[field] }
}

const VALID_SURFACES = new Set<SearchEventSurface>([
  'current',
  'shadowed',
  'log-only',
])

type OptionalSurfacesResult =
  | { ok: true; value: SearchEventSurface[] | undefined }
  | { ok: false; response: Response }

function parseOptionalSurfacesField(
  body: Record<string, unknown>,
): OptionalSurfacesResult {
  if (!('surfaces' in body) || body.surfaces === undefined) {
    return { ok: true, value: undefined }
  }
  if (!Array.isArray(body.surfaces)) {
    return {
      ok: false,
      response: errorResponse(
        'invalid_request',
        'surfaces must be an array of valid event surfaces.',
        400,
      ),
    }
  }
  const result: SearchEventSurface[] = []
  for (const item of body.surfaces) {
    if (
      typeof item !== 'string' ||
      !VALID_SURFACES.has(item as SearchEventSurface)
    ) {
      return {
        ok: false,
        response: errorResponse(
          'invalid_request',
          'surfaces must only contain "current", "shadowed", or "log-only".',
          400,
        ),
      }
    }
    result.push(item as SearchEventSurface)
  }
  return { ok: true, value: result }
}

const VALID_ORIGINS = new Set<SessionOrigin | 'root'>([
  'subagent',
  'side',
  'rewind',
  'root',
])

type OptionalOriginsResult =
  | { ok: true; value: Array<SessionOrigin | 'root'> | undefined }
  | { ok: false; response: Response }

function parseOptionalOriginsField(
  body: Record<string, unknown>,
): OptionalOriginsResult {
  if (!('origins' in body) || body.origins === undefined) {
    return { ok: true, value: undefined }
  }
  if (!Array.isArray(body.origins)) {
    return {
      ok: false,
      response: errorResponse(
        'invalid_request',
        'origins must be an array of valid session origins.',
        400,
      ),
    }
  }
  const result: Array<SessionOrigin | 'root'> = []
  for (const item of body.origins) {
    if (
      typeof item !== 'string' ||
      !VALID_ORIGINS.has(item as SessionOrigin | 'root')
    ) {
      return {
        ok: false,
        response: errorResponse(
          'invalid_request',
          'origins must only contain "subagent", "side", "rewind", or "root".',
          400,
        ),
      }
    }
    result.push(item as SessionOrigin | 'root')
  }
  return { ok: true, value: result }
}

export { errorResponse }
