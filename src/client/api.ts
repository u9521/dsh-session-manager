import {
  API_ENDPOINTS,
  API_METHODS,
  isApiErr,
  isApiOk,
  type ArchivedSessionsListResult,
  type AdvancedSearchEventsRequest,
  type AdvancedSearchEventsResult,
  type AdvancedSearchSessionsRequest,
  type AdvancedSearchSessionsResult,
  type ApiEndpointKey,
  type ApiErrorCode,
  type ApiResult,
  type AttachmentCleanResult,
  type AttachmentScanResult,
  type CancelPluginTaskResult,
  type CancelWorkspaceIndexRequest,
  type CancelWorkspaceIndexResult,
  type CleanAttachmentsRequest,
  type CleanOldGenerationsRequest,
  type CompactSearchIndexRequest,
  type DeleteExecuteRequest,
  type DeleteExecuteResult,
  type DeleteInspectRequest,
  type DeleteInspectResult,
  type GetSessionToolPolicyResult,
  type OldGenerationCleanResult,
  type OldGenerationScanResult,
  type IndexTaskSnapshot,
  type PluginTasksStatusResult,
  type RollbackExecuteRequest,
  type RollbackExecuteResult,
  type RollbackInspectRequest,
  type RollbackInspectResult,
  type SearchIndexStatusResult,
  type SearchToolPolicyStatusResult,
  type SessionManagerStatus,
  type StartAttachmentsScanRequest,
  type StartBackgroundTaskResult,
  type StartOldGenerationsScanRequest,
  type StartUpgradeRequest,
  type UnarchiveSessionsRequest,
  type UnarchiveSessionsResult,
  type UpdateSearchToolPolicyRequest,
  type UpdateSessionToolPolicyRequest,
  type UpdateWorkspaceIndexRequest,
  type UpgradeJobSnapshot,
  type UpgradeScanResult,
  type WorkspaceIndexSummary,
} from '../types.ts'

/** Rejection codes surfaced by this client, including transport/auth layers. */
export type SessionManagerErrorCode =
  | ApiErrorCode
  | 'unauthorized'
  | 'forbidden'
  | 'http_error'
  | 'network_error'
  | 'invalid_response'

/**
 * Typed rejection thrown by every client call.
 *
 * `code` is stable for the UI's locale lookup; `status` is the HTTP status
 * (0 for a network failure); `details` carries the host's structured context
 * when the response supplied one.
 */
export class SessionManagerApiError extends Error {
  readonly code: SessionManagerErrorCode
  readonly status: number
  readonly details: Record<string, unknown> | undefined

  constructor(
    message: string,
    options: {
      code: SessionManagerErrorCode
      status: number
      details?: Record<string, unknown>
    },
  ) {
    super(message)
    this.name = 'SessionManagerApiError'
    this.code = options.code
    this.status = options.status
    this.details = options.details
  }
}

function asApiResult<T>(value: unknown): ApiResult<T> | null {
  if (isApiOk<T>(value)) return value
  if (isApiErr(value)) return value
  return null
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    // Non-JSON bodies (plain-text carrier errors, empty 204s) are classified
    // by the HTTP status checks in `request` instead of failing here.
    return undefined
  }
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name?: unknown }).name === 'AbortError'
  )
}

interface RequestOptions {
  body?: unknown
  signal?: AbortSignal
  /** Optional query string appended verbatim (including the leading `?`). */
  query?: string
}

/**
 * Issue one same-origin JSON request to an endpoint from the shared contract.
 *
 * The DSH `/api` carrier authenticates with an HttpOnly, SameSite=Strict
 * browser-session cookie, so `credentials: 'same-origin'` is mandatory and
 * `Accept: application/json` lets the host answer with the envelope. POST
 * endpoints carry a JSON body; destructive operations are expressed as
 * explicit POST bodies rather than DELETE.
 */
async function request<T>(
  endpoint: ApiEndpointKey,
  options: RequestOptions = {},
): Promise<T> {
  const method = API_METHODS[endpoint]
  const headers: Record<string, string> = { Accept: 'application/json' }
  const init: RequestInit = {
    method,
    credentials: 'same-origin',
    headers,
  }
  if (options.signal !== undefined) init.signal = options.signal
  if (method === 'POST') {
    headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(options.body ?? {})
  }

  let response: Response
  try {
    const url = `${API_ENDPOINTS[endpoint]}${options.query ?? ''}`
    response = await fetch(url, init)
  } catch (error) {
    if (isAbortError(error)) throw error
    throw new SessionManagerApiError(
      error instanceof Error ? error.message : String(error),
      { code: 'network_error', status: 0 },
    )
  }

  const payload = await readJson(response)

  // The carrier's own fence answers 401/403, often with a plain-text body: map
  // them before inspecting the envelope so auth failures stay distinguishable.
  if (response.status === 401 || response.status === 403) {
    const code = response.status === 401 ? 'unauthorized' : 'forbidden'
    const failure = isApiErr(payload) ? payload : undefined
    throw new SessionManagerApiError(
      failure?.error ??
        (response.status === 401 ? 'Unauthorized' : 'Forbidden'),
      { code, status: response.status, details: failure?.details },
    )
  }

  const result = asApiResult<T>(payload)
  if (result !== null && !result.ok) {
    throw new SessionManagerApiError(result.error || result.code, {
      code: result.code,
      status: response.status,
      details: result.details,
    })
  }
  if (!response.ok) {
    throw new SessionManagerApiError(`HTTP ${response.status}`, {
      code: 'http_error',
      status: response.status,
    })
  }
  if (result !== null && result.ok) return result.data
  throw new SessionManagerApiError('Unexpected response from host', {
    code: 'invalid_response',
    status: response.status,
  })
}

/** Read plugin status, capabilities, and the latest upgrade job summary. */
export function getStatus(signal?: AbortSignal): Promise<SessionManagerStatus> {
  return request<SessionManagerStatus>('getStatus', { signal })
}

/** Scan stored sessions for `migration-required` format versions. */
export function scanUpgrade(signal?: AbortSignal): Promise<UpgradeScanResult> {
  return request<UpgradeScanResult>('scanUpgrade', { signal })
}

/**
 * Start a format-upgrade job.
 * @param sessionIds - sessions to upgrade; omit (or pass an empty array) to
 *   upgrade every candidate discovered at job start.
 */
export function startUpgrade(
  sessionIds?: readonly string[],
  signal?: AbortSignal,
): Promise<UpgradeJobSnapshot> {
  const body: StartUpgradeRequest =
    sessionIds !== undefined && sessionIds.length > 0
      ? { sessionIds: [...sessionIds] }
      : {}
  return request<UpgradeJobSnapshot>('startUpgrade', { body, signal })
}

/** Poll the current or most recent upgrade job, including per-session outcomes. */
export function getUpgradeJob(
  signal?: AbortSignal,
): Promise<UpgradeJobSnapshot> {
  return request<UpgradeJobSnapshot>('getUpgradeJob', { signal })
}

/** Request cancellation of the running upgrade job. */
export function cancelUpgrade(
  signal?: AbortSignal,
): Promise<UpgradeJobSnapshot> {
  return request<UpgradeJobSnapshot>('cancelUpgrade', { body: {}, signal })
}

/** Scan current sessions for leftover legacy generation files. */
export function scanOldGenerations(
  signal?: AbortSignal,
): Promise<OldGenerationScanResult> {
  return request<OldGenerationScanResult>('scanOldGenerations', { signal })
}

/** Read the cached old-generation scan result without scanning again. */
export function getCachedOldGenerationsScan(): Promise<OldGenerationScanResult | null> {
  return request<OldGenerationScanResult | null>('scanOldGenerations', {
    query: '?cached=only',
  })
}

/** Start (or reuse) a background old-generation scan task through the task hub. */
export function startOldGenerationsScan(
  body?: StartOldGenerationsScanRequest,
  signal?: AbortSignal,
): Promise<StartBackgroundTaskResult> {
  return request<StartBackgroundTaskResult>('startOldGenerationsScan', {
    body: body ?? {},
    signal,
  })
}

/**
 * Delete legacy generation files.
 * @param sessionIds - sessions to clean; omit (or pass an empty array) to clean
 *   every session that currently has legacy generation files.
 */
export function cleanOldGenerations(
  sessionIds?: readonly string[],
  signal?: AbortSignal,
): Promise<OldGenerationCleanResult> {
  const body: CleanOldGenerationsRequest =
    sessionIds !== undefined && sessionIds.length > 0
      ? { sessionIds: [...sessionIds] }
      : {}
  return request<OldGenerationCleanResult>('cleanOldGenerations', {
    body,
    signal,
  })
}

/** List archived sessions with cascade sizes and live-handle flags. */
export function listArchived(
  signal?: AbortSignal,
): Promise<ArchivedSessionsListResult> {
  return request<ArchivedSessionsListResult>('listArchived', { signal })
}

/** Remove the archive flag from one or more archived sessions. */
export function unarchiveArchived(
  body: UnarchiveSessionsRequest,
  signal?: AbortSignal,
): Promise<UnarchiveSessionsResult> {
  return request<UnarchiveSessionsResult>('unarchiveArchived', {
    body,
    signal,
  })
}

/**
 * Inspect archived sessions for cascade, rewind, schedule, and stop-gate
 * blockers before deletion.
 * @param body - target archived sessions plus any rewind ids selected for
 *   deletion in the current preview.
 */
export function inspectDelete(
  body: DeleteInspectRequest,
  signal?: AbortSignal,
): Promise<DeleteInspectResult> {
  return request<DeleteInspectResult>('inspectDelete', { body, signal })
}

/**
 * Permanently delete archived sessions with explicit rewind and schedule
 * decisions.
 * @param body - target sessions, per-rewind keep/delete decisions, and the
 *   schedule task ids confirmed for deletion.
 */
export function executeDelete(
  body: DeleteExecuteRequest,
  signal?: AbortSignal,
): Promise<DeleteExecuteResult> {
  return request<DeleteExecuteResult>('executeDelete', { body, signal })
}

/** Inspect the exact scope and blockers of an in-place user-message rollback. */
export function inspectRollback(
  body: RollbackInspectRequest,
  signal?: AbortSignal,
): Promise<RollbackInspectResult> {
  return request<RollbackInspectResult>('rollbackInspect', { body, signal })
}

/** Execute an inspected in-place user-message rollback. */
export function executeRollback(
  body: RollbackExecuteRequest,
  signal?: AbortSignal,
): Promise<RollbackExecuteResult> {
  return request<RollbackExecuteResult>('rollbackExecute', { body, signal })
}

/** Scan the local attachment store for objects unreferenced by any session. */
export function scanAttachments(
  graceMinutes?: number,
  signal?: AbortSignal,
): Promise<AttachmentScanResult> {
  const query =
    graceMinutes !== undefined
      ? `?graceMinutes=${encodeURIComponent(String(graceMinutes))}`
      : ''
  return request<AttachmentScanResult>('scanAttachments', { signal, query })
}

/**
 * Read the cached attachment scan result without starting a fresh scan.
 * Resolves to `null` when the host has no cached result for this grace period.
 */
export function getCachedAttachmentsScan(
  graceMinutes?: number,
): Promise<AttachmentScanResult | null> {
  const params = new URLSearchParams()
  params.set('cached', 'only')
  if (graceMinutes !== undefined) {
    params.set('graceMinutes', String(graceMinutes))
  }
  return request<AttachmentScanResult | null>('scanAttachments', {
    query: `?${params.toString()}`,
  })
}

/** Start (or reuse) a background attachment scan task through the task hub. */
export function startAttachmentsScan(
  body?: StartAttachmentsScanRequest,
  signal?: AbortSignal,
): Promise<StartBackgroundTaskResult> {
  return request<StartBackgroundTaskResult>('startAttachmentsScan', {
    body: body ?? {},
    signal,
  })
}

/** Permanently delete explicitly selected unreferenced attachments. */
export function cleanAttachments(
  body: CleanAttachmentsRequest,
  signal?: AbortSignal,
): Promise<AttachmentCleanResult> {
  return request<AttachmentCleanResult>('cleanAttachments', { body, signal })
}

/** Build the same-origin preview URL for one attachment id. */
export function attachmentPreviewUrl(attachmentId: string): string {
  return `${API_ENDPOINTS.previewAttachment}?id=${encodeURIComponent(attachmentId)}`
}

// --------------------------------------------------------------------------
// Workspace search index management and advanced search
// --------------------------------------------------------------------------

/** Read the search index backend status, aggregate metrics, and workspace list. */
export function getSearchIndexStatus(
  signal?: AbortSignal,
): Promise<SearchIndexStatusResult> {
  return request<SearchIndexStatusResult>('getSearchIndexStatus', { signal })
}

/** Toggle or tune one workspace's search index configuration. */
export function updateWorkspaceIndex(
  body: UpdateWorkspaceIndexRequest,
  signal?: AbortSignal,
): Promise<WorkspaceIndexSummary> {
  return request<WorkspaceIndexSummary>('updateWorkspaceIndex', {
    body,
    signal,
  })
}

/** Rebuild the search index for one workspace from scratch. */
export function rebuildWorkspaceIndex(
  workspaceId: string,
  signal?: AbortSignal,
): Promise<WorkspaceIndexSummary> {
  return request<WorkspaceIndexSummary>('rebuildWorkspaceIndex', {
    body: { workspaceId },
    signal,
  })
}

/** Drop all indexed documents stored for one workspace. */
export function clearWorkspaceIndex(
  workspaceId: string,
  signal?: AbortSignal,
): Promise<WorkspaceIndexSummary> {
  return request<WorkspaceIndexSummary>('clearWorkspaceIndex', {
    body: { workspaceId },
    signal,
  })
}

/**
 * Cancel an in-flight workspace backfill job or one specific task.
 * @param target - either a request object with `workspaceId` / `taskId`, or a
 *   bare workspace id for convenience.
 */
export function cancelWorkspaceIndex(
  target: CancelWorkspaceIndexRequest | string,
  signal?: AbortSignal,
): Promise<CancelWorkspaceIndexResult> {
  const body: CancelWorkspaceIndexRequest =
    typeof target === 'string' ? { workspaceId: target } : target
  return request<CancelWorkspaceIndexResult>('cancelWorkspaceIndex', {
    body,
    signal,
  })
}

/** Trigger an index database compaction (optimize + incremental vacuum). */
export function compactSearchIndex(
  body?: CompactSearchIndexRequest,
  signal?: AbortSignal,
): Promise<IndexTaskSnapshot> {
  return request<IndexTaskSnapshot>('compactSearchIndex', {
    body: body ?? {},
    signal,
  })
}

/** Search indexed sessions with the advanced filter set. */
export function searchSessions(
  body: AdvancedSearchSessionsRequest,
  signal?: AbortSignal,
): Promise<AdvancedSearchSessionsResult> {
  return request<AdvancedSearchSessionsResult>('searchSessions', {
    body,
    signal,
  })
}

/** Expand one session hit into its individual matching event hits. */
export function searchEvents(
  body: AdvancedSearchEventsRequest,
  signal?: AbortSignal,
): Promise<AdvancedSearchEventsResult> {
  return request<AdvancedSearchEventsResult>('searchEvents', { body, signal })
}

// --------------------------------------------------------------------------
// Unified background task hub (/tasks)
// --------------------------------------------------------------------------

/** Read the unified background task hub status (active, queued, recent, alerts). */
export function getTasks(
  signal?: AbortSignal,
): Promise<PluginTasksStatusResult> {
  return request<PluginTasksStatusResult>('getTasks', { signal })
}

/** Request cancellation of one active or queued background task. */
export function cancelTask(
  taskId: string,
  signal?: AbortSignal,
): Promise<CancelPluginTaskResult> {
  return request<CancelPluginTaskResult>('cancelTask', {
    body: { taskId },
    signal,
  })
}

/** Retry degraded background workers and return the refreshed hub status. */
export function retryTasksWorker(
  signal?: AbortSignal,
): Promise<PluginTasksStatusResult> {
  return request<PluginTasksStatusResult>('retryTasksWorker', {
    body: {},
    signal,
  })
}

// --------------------------------------------------------------------------
// Model-side session search tool exposure policy
// --------------------------------------------------------------------------

/** Read the global, per-workspace, and active-agent exposure policy status. */
export function getSearchToolPolicy(
  signal?: AbortSignal,
): Promise<SearchToolPolicyStatusResult> {
  return request<SearchToolPolicyStatusResult>('getSearchToolPolicy', {
    signal,
  })
}

/** Update the global search tool policy or one workspace's tool policy. */
export function updateSearchToolPolicy(
  body: UpdateSearchToolPolicyRequest,
  signal?: AbortSignal,
): Promise<SearchToolPolicyStatusResult> {
  return request<SearchToolPolicyStatusResult>('updateSearchToolPolicy', {
    body,
    signal,
  })
}

/** Read the effective tool policy for one session (standalone panel slot). */
export function getSessionToolPolicy(
  sessionId: string,
  signal?: AbortSignal,
): Promise<GetSessionToolPolicyResult> {
  return request<GetSessionToolPolicyResult>('getSessionToolPolicy', {
    signal,
    query: `?sessionId=${encodeURIComponent(sessionId)}`,
  })
}

/** Update the per-session cross-workspace search override. */
export function updateSessionToolPolicy(
  body: UpdateSessionToolPolicyRequest,
  signal?: AbortSignal,
): Promise<GetSessionToolPolicyResult> {
  return request<GetSessionToolPolicyResult>('updateSessionToolPolicy', {
    body,
    signal,
  })
}
