/**
 * Shared wire contract between the Host half and the Client half.
 *
 * This is the single source of truth for:
 * - API paths and HTTP methods (both halves read the same tables);
 * - request / response envelopes;
 * - upgrade job, old-generation cleanup, and status payloads;
 * - API error codes.
 *
 * This module is imported by the browser bundle, so it deliberately has NO
 * imports at all (type-only imports would be erased, but staying dependency-
 * free keeps the shared contract usable from any build or test target).
 */

export const PLUGIN_ID = 'dsh-session-manager'
export const API_BASE = '/api/session-manager'
export const UNGROUPED_WORKSPACE_ID = '__ungrouped__'

/**
 * Every authenticated host route this plugin registers on `connection.fetch`.
 *
 * Paths are absolute pathnames under `/api`; the carrier applies its
 * Host/Origin fence and browser authentication before a handler runs.
 */
export const API_ENDPOINTS = {
  getStatus: `${API_BASE}/status`,
  scanUpgrade: `${API_BASE}/upgrade/scan`,
  startUpgrade: `${API_BASE}/upgrade/run`,
  getUpgradeJob: `${API_BASE}/upgrade/job`,
  cancelUpgrade: `${API_BASE}/upgrade/cancel`,
  scanOldGenerations: `${API_BASE}/old-generations/scan`,
  startOldGenerationsScan: `${API_BASE}/old-generations/scan/start`,
  cleanOldGenerations: `${API_BASE}/old-generations/clean`,
  listArchived: `${API_BASE}/delete/archived`,
  unarchiveArchived: `${API_BASE}/delete/unarchive`,
  inspectDelete: `${API_BASE}/delete/inspect`,
  executeDelete: `${API_BASE}/delete/execute`,
  rollbackInspect: `${API_BASE}/rollback/inspect`,
  rollbackExecute: `${API_BASE}/rollback/execute`,
  scanAttachments: `${API_BASE}/attachments/scan`,
  startAttachmentsScan: `${API_BASE}/attachments/scan/start`,
  cleanAttachments: `${API_BASE}/attachments/clean`,
  previewAttachment: `${API_BASE}/attachments/preview`,
  getTasks: `${API_BASE}/tasks`,
  cancelTask: `${API_BASE}/tasks/cancel`,
  retryTasksWorker: `${API_BASE}/tasks/retry-worker`,
  getSearchIndexStatus: `${API_BASE}/search/index/status`,
  updateWorkspaceIndex: `${API_BASE}/search/index/workspace`,
  rebuildWorkspaceIndex: `${API_BASE}/search/index/rebuild`,
  clearWorkspaceIndex: `${API_BASE}/search/index/clear`,
  cancelWorkspaceIndex: `${API_BASE}/search/index/cancel`,
  compactSearchIndex: `${API_BASE}/search/index/compact`,
  searchSessions: `${API_BASE}/search/sessions`,
  searchEvents: `${API_BASE}/search/events`,
  getSearchToolPolicy: `${API_BASE}/search/tools/policy`,
  updateSearchToolPolicy: `${API_BASE}/search/tools/policy`,
  getSessionToolPolicy: `${API_BASE}/search/tools/session`,
  updateSessionToolPolicy: `${API_BASE}/search/tools/session`,
} as const

export type ApiEndpointKey = keyof typeof API_ENDPOINTS

/**
 * Methods the official carrier admits on a Fetch route.
 *
 * The carrier's route type accepts GET, HEAD and POST. `DELETE` is
 * deliberately absent: destructive operations are expressed as explicit POST
 * bodies with a `sessionIds` selection instead.
 */
export type ApiHttpMethod = 'GET' | 'POST'

/**
 * The HTTP method each endpoint answers to.
 *
 * Typed as `Record<ApiEndpointKey, …>` so the method table cannot drift from the
 * path table: adding an endpoint without a method (or naming one that does not
 * exist) is a compile error. Both halves read this single source — the client to
 * send, the server to declare its route methods.
 */
export const API_METHODS: Record<ApiEndpointKey, ApiHttpMethod> = {
  getStatus: 'GET',
  scanUpgrade: 'GET',
  startUpgrade: 'POST',
  getUpgradeJob: 'GET',
  cancelUpgrade: 'POST',
  scanOldGenerations: 'GET',
  startOldGenerationsScan: 'POST',
  cleanOldGenerations: 'POST',
  listArchived: 'GET',
  unarchiveArchived: 'POST',
  inspectDelete: 'POST',
  executeDelete: 'POST',
  rollbackInspect: 'POST',
  rollbackExecute: 'POST',
  scanAttachments: 'GET',
  startAttachmentsScan: 'POST',
  cleanAttachments: 'POST',
  previewAttachment: 'GET',
  getTasks: 'GET',
  cancelTask: 'POST',
  retryTasksWorker: 'POST',
  getSearchIndexStatus: 'GET',
  updateWorkspaceIndex: 'POST',
  rebuildWorkspaceIndex: 'POST',
  clearWorkspaceIndex: 'POST',
  cancelWorkspaceIndex: 'POST',
  compactSearchIndex: 'POST',
  searchSessions: 'POST',
  searchEvents: 'POST',
  getSearchToolPolicy: 'GET',
  updateSearchToolPolicy: 'POST',
  getSessionToolPolicy: 'GET',
  updateSessionToolPolicy: 'POST',
}

/**
 * One exact route registered on the official authenticated `/api` channel.
 *
 * Mirrors the carrier's `ConnectionFetchRoute` structurally so this shared
 * module stays import-free while the host half can pass it straight to
 * `ctx.connection.fetch.register(route)`.
 */
export interface ConnectionFetchRoute {
  /** Absolute pathname under `/api`. */
  readonly path: string
  /** Methods this route owns; the carrier accepts GET, HEAD and POST. */
  readonly methods: readonly ApiHttpMethod[]
  /** Buffered bodies are read by the carrier, subject to its JSON size cap. */
  readonly requestBody: 'buffered'
  readonly fetch: (request: Request) => Promise<Response>
}

/** Machine-readable rejection codes carried by {@link ApiErr}. */
export const API_ERROR_CODES = [
  'unsupported_backend',
  'job_already_running',
  'delete_in_progress',
  'attachment_cleanup_in_progress',
  'rollback_in_progress',
  'rollback_unsupported_session',
  'rollback_invalid_cut',
  'rollback_inherited_prefix',
  'rollback_plan_stale',
  'invalid_request',
  'session_not_found',
  'session_not_archived',
  'session_active',
  'conflict',
  'confirmation_required',
  'unreadable_sessions',
  'attachment_not_found',
  'search_engine_unavailable',
  'workspace_index_disabled',
  'task_not_found',
  'worker_degraded',
  'invalid_query',
  'stale_cursor',
  'workspace_not_found',
  'not_implemented',
  'internal_error',
] as const

export type ApiErrorCode = (typeof API_ERROR_CODES)[number]

export function isApiErrorCode(value: unknown): value is ApiErrorCode {
  return (
    typeof value === 'string' &&
    (API_ERROR_CODES as readonly string[]).includes(value)
  )
}

/** Successful envelope: `data` carries the endpoint payload. */
export interface ApiOk<T> {
  ok: true
  data: T
}

/** Failed envelope: `code` is stable for the client, `error` is human prose. */
export interface ApiErr {
  ok: false
  code: ApiErrorCode
  error: string
  /** Optional structured context (e.g. the offending field or session id). */
  details?: Record<string, unknown>
}

export type ApiResult<T> = ApiOk<T> | ApiErr

export function isApiErr(value: unknown): value is ApiErr {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { ok?: unknown }).ok === false
  )
}

export function isApiOk<T>(value: unknown): value is ApiOk<T> {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { ok?: unknown }).ok === true
  )
}

// --------------------------------------------------------------------------
// Shared domain vocabulary
// --------------------------------------------------------------------------

/** Persistence backend class as seen by the plugin. */
export type BackendKind = 'jsonl' | 'unsupported'

/** Coarse session classification mirrored from the host `SessionHeader`. */
export type SessionOrigin = 'subagent' | 'side' | 'rewind'

export type UpgradeJobStatus =
  'idle' | 'running' | 'completed' | 'cancelled' | 'failed'

/** Per-session result of one upgrade attempt. */
export type UpgradeOutcomeKind =
  | 'upgraded'
  | 'skipped_in_use'
  | 'unsupported'
  | 'corrupt'
  | 'not_found'
  | 'already_current'
  | 'error'

/** Which management capabilities this build exposes on the current backend. */
export interface SessionManagerCapabilities {
  /** Format upgrade scan/run endpoints are available (JSONL backend only). */
  upgrade: boolean
  /** Legacy generation cleanup scan/clean endpoints are available. */
  oldGenerationsCleanup: boolean
  /** Archived-session physical deletion. */
  archiveDelete: boolean
  /** Local unreferenced attachment scan and manual cleanup. */
  attachmentCleanup: boolean
  /** In-place user-message rollback. */
  rollback: boolean
  /** Workspace search index management. */
  workspaceSearch: boolean
}

// --------------------------------------------------------------------------
// GET /status
// --------------------------------------------------------------------------

/** Compact progress view embedded in {@link SessionManagerStatus}. */
export interface UpgradeJobSummary {
  status: UpgradeJobStatus
  /** Total sessions this job intends to process. */
  total: number
  /** Items finished so far (succeeded + skipped + failed). */
  completed: number
  succeeded: number
  skipped: number
  failed: number
  /** Session id currently being upgraded, when running. */
  currentId: string | null
  /** Epoch milliseconds; null before the first job starts. */
  startedAt: number | null
  /** Epoch milliseconds; null while running or before the first job. */
  finishedAt: number | null
}

export interface SessionManagerStatus {
  pluginId: typeof PLUGIN_ID
  /** Plugin package version (`package.json` `version`). */
  version: string
  backend: BackendKind
  /** Why the backend is unsupported; null when `backend === 'jsonl'`. */
  backendDetail: string | null
  capabilities: SessionManagerCapabilities
  /** Current or most recent upgrade job; null before the first run. */
  upgradeJob: UpgradeJobSummary | null
}

export type GetStatusResponse = ApiOk<SessionManagerStatus>

// --------------------------------------------------------------------------
// GET /upgrade/scan, POST /upgrade/run, GET /upgrade/job, POST /upgrade/cancel
// --------------------------------------------------------------------------

/** One stored session whose header-only format status is `migration-required`. */
export interface UpgradeCandidate {
  sessionId: string
  title: string | null
  cwd: string | null
  origin: SessionOrigin | null
  parentSessionId: string | null
  archived: boolean
  /** True when the session is currently live/resident in the host process. */
  inUse: boolean
  /**
   * Format version parsed from the canonical artifact file name: `0` for
   * `session.jsonl[.zstd]`, `N` for `session.vN.jsonl[.zstd]`. Null when the
   * backend could not classify it.
   */
  storedVersion: number | null
  /** Format version the backend migrates to (`SESSION_FORMAT_VERSION`). */
  targetVersion: number
  formatStatus: 'migration-required'
  /** Absolute path of the canonical (highest-generation) artifact. */
  path: string
  /** Physical size of the canonical artifact in bytes. */
  sizeBytes: number
  /** Epoch milliseconds when the session was created, when known. */
  createdAt: number | null
}

export interface UpgradeScanResult {
  backend: BackendKind
  /** Sessions that need migration, ordered by the backend listing. */
  candidates: UpgradeCandidate[]
  /** Total stored sessions reported by the backend. */
  totalSessions: number
  /** Stored sessions already at the current format version. */
  currentSessions: number
  /** Candidates that are currently in use. */
  inUseCount: number
  /** Version every candidate will be migrated to. */
  targetVersion: number
  /** Epoch milliseconds when the scan ran. */
  scannedAt: number
}

export interface StartUpgradeRequest {
  /**
   * Specific sessions to upgrade. Omit (or pass an empty array) to upgrade
   * every `migration-required` session discovered at job start.
   */
  sessionIds?: string[]
}

/** Outcome of one session inside an upgrade job. */
export interface UpgradeItemOutcome {
  sessionId: string
  outcome: UpgradeOutcomeKind
  /** Human-readable detail (e.g. raw artifact path or failure reason). */
  message: string | null
  /** Absolute path of the raw artifact involved, when known. */
  path: string | null
  /** Epoch milliseconds when this item started. */
  startedAt: number
  /** Epoch milliseconds when this item finished. */
  finishedAt: number
  durationMs: number
}

export interface UpgradeJobSnapshot extends UpgradeJobSummary {
  /** Requested session ids; `null` means every candidate at start time. */
  requestedIds: string[] | null
  /** Per-session outcomes in completion order. */
  results: UpgradeItemOutcome[]
  /** True once cancellation was requested while the job was running. */
  cancelRequested: boolean
  /** Top-level failure message when `status === 'failed'`. */
  error: string | null
}

export type ScanUpgradeResponse = ApiOk<UpgradeScanResult>
export type StartUpgradeResponse = ApiOk<UpgradeJobSnapshot>
export type GetUpgradeJobResponse = ApiOk<UpgradeJobSnapshot>
export type CancelUpgradeResponse = ApiOk<UpgradeJobSnapshot>

// --------------------------------------------------------------------------
// GET /old-generations/scan, POST /old-generations/clean
// --------------------------------------------------------------------------

/** One legacy generation file left beside a session's current artifact. */
export interface OldGenerationFile {
  /** Canonical basename, e.g. `session.v3.jsonl.zstd`. */
  name: string
  /** Absolute path. */
  path: string
  /** Generation version parsed from the canonical filename. */
  version: number
  sizeBytes: number
}

export interface OldGenerationSessionItem {
  sessionId: string
  title: string | null
  cwd: string | null
  archived: boolean
  /** Current (highest) generation kept by the backend. */
  currentVersion: number
  /** Absolute path of the current canonical artifact. */
  currentPath: string
  /** Legacy generation files strictly older than `currentVersion`. */
  files: OldGenerationFile[]
  fileCount: number
  totalBytes: number
}

export interface OldGenerationScanResult {
  backend: BackendKind
  sessions: OldGenerationSessionItem[]
  totalFiles: number
  totalBytes: number
  scannedAt: number
  /** True when returned from the in-memory scan cache rather than a fresh scan. */
  fromCache?: boolean
}

export interface CleanOldGenerationsRequest {
  /**
   * Specific sessions to clean. Omit (or pass an empty array) to clean every
   * session that currently has legacy generation files.
   */
  sessionIds?: string[]
}

export type OldGenerationSkipReason =
  'in_use' | 'not_current' | 'not_found' | 'corrupt' | 'nothing_to_clean'

/** A requested session that was left untouched, with the reason. */
export interface OldGenerationSkip {
  sessionId: string
  path: string | null
  reason: OldGenerationSkipReason
  message: string
}

/** A filesystem failure while removing one legacy file. */
export interface OldGenerationError {
  sessionId: string
  path: string | null
  message: string
}

export interface OldGenerationCleanResult {
  /** Number of legacy files unlinked. */
  deletedFiles: number
  /** Total bytes freed by the unlinked files. */
  freedBytes: number
  /** Sessions skipped before touching any file. */
  skipped: OldGenerationSkip[]
  /** Per-file unlink failures. */
  errors: OldGenerationError[]
  /** Session ids whose legacy files were removed (at least one file). */
  cleanedSessionIds: string[]
}

export type ScanOldGenerationsResponse = ApiOk<OldGenerationScanResult>
export type CleanOldGenerationsResponse = ApiOk<OldGenerationCleanResult>

// --------------------------------------------------------------------------
// GET /delete/archived, POST /delete/inspect, POST /delete/execute
// --------------------------------------------------------------------------

/** Descendant counts grouped by origin for one archived session. */
export interface ArchivedDescendantSummary {
  subagentCount: number
  sideCount: number
  rewindCount: number
}

/** One archived session displayed in the Archive Cleanup list. */
export interface ArchivedSessionItem {
  sessionId: string
  title: string | null
  cwd: string | null
  origin: SessionOrigin | null
  parentSessionId: string | null
  workspaceId: string | null
  workspaceTitle: string | null
  formatStatus: 'current' | 'migration-required' | null
  /** Absolute path of the canonical artifact, or null when missing on disk. */
  path: string | null
  /** Total physical bytes of the session directory (0 when missing on disk). */
  sizeBytes: number
  createdAt: number | null
  live: boolean
  running: boolean
  /** True when the id is in archivedSessionIds but has no stored artifact on disk. */
  missingOnDisk: boolean
  descendants: ArchivedDescendantSummary
}

export interface ArchivedSessionsListResult {
  backend: BackendKind
  sessions: ArchivedSessionItem[]
  totalArchived: number
  totalBytes: number
  totalCascadeDescendants: number
  liveCount: number
  scannedAt: number
}

export type ListArchivedResponse = ApiOk<ArchivedSessionsListResult>

export interface DeleteInspectRequest {
  /** One or more archived session ids to inspect for permanent deletion. */
  sessionIds: string[]
  /**
   * Optional rewind descendant ids currently selected for deletion so the
   * preview includes their cascade descendants, schedules, and stop checks.
   */
  deleteRewindIds?: string[]
}

/** Target archived session shown in the delete preview. */
export interface DeleteTargetItem {
  sessionId: string
  title: string | null
  cwd: string | null
  origin: SessionOrigin | null
  workspaceId: string | null
  workspaceTitle: string | null
  path: string | null
  sizeBytes: number
  createdAt: number | null
  live: boolean
  missingOnDisk: boolean
}

/** Descendant automatically cascade-deleted with a target or confirmed rewind. */
export interface DeleteCascadeItem {
  sessionId: string
  title: string | null
  origin: 'subagent' | 'side'
  parentSessionId: string
  rootSessionId: string
  depth: number
  path: string | null
  sizeBytes: number
  createdAt: number | null
  live: boolean
}

/** Rewind descendant requiring an explicit keep/delete decision from the user. */
export interface DeleteRewindBlocker {
  sessionId: string
  title: string | null
  cwd: string | null
  parentSessionId: string
  rootSessionId: string
  depth: number
  path: string | null
  sizeBytes: number
  createdAt: number | null
  archived: boolean
  live: boolean
  /** Subagent/side descendants under this rewind that cascade if deleted. */
  cascadeCount: number
  /** Physical bytes of those cascade descendants. */
  cascadeBytes: number
  /** True when the inspect request included this rewind for deletion. */
  selectedForDelete: boolean
}

export type DeleteScheduleStatus = 'active' | 'paused' | 'ended'
export type DeleteScheduleRelation = 'direct' | 'involved'

/** Schedule task referencing one or more sessions in the deletion set. */
export interface DeleteScheduleBlocker {
  id: string
  title: string
  status: DeleteScheduleStatus
  relation: DeleteScheduleRelation
  targetKind: 'session' | 'new_once' | 'new'
  targetSessionId: string | null
  matchedSessionIds: string[]
  /**
   * True for active/paused direct-target tasks (must be checked for deletion
   * before execution proceeds). False for ended or involved-only tasks.
   */
  required: boolean
  scheduledAt: string | null
}

/** Hard blocker preventing execution until the session tree stops or restarts. */
export type StopGateBlockerKind =
  | 'agent_running'
  | 'job_running'
  | 'terminal_running'
  | 'session_activity'
  | 'untracked_live_session'

export interface StopGateBlocker {
  sessionId: string
  sessionTitle: string | null
  kind: StopGateBlockerKind
  /** Underlying `workspace/session-activity` kind when `kind === 'session_activity'`. */
  activityKind?: string
  itemId?: string
  label?: string
  detail: string
}

/** Idle live session whose in-memory handle can be cleanly disposed first. */
export interface DeleteIdleLiveSession {
  sessionId: string
  title: string | null
  origin: SessionOrigin | null
}

export interface DeleteInspectSummary {
  targetCount: number
  cascadeSubagentCount: number
  cascadeSideCount: number
  includedRewindCount: number
  totalDeleteCount: number
  totalBytes: number
  /** True when `activeBlockers.length === 0` (confirmations may still be required). */
  canExecute: boolean
  hasRewindBlockers: boolean
  requiredScheduleCount: number
  optionalScheduleCount: number
}

export interface DeleteInspectResult {
  backend: BackendKind
  targets: DeleteTargetItem[]
  cascade: DeleteCascadeItem[]
  rewindBlockers: DeleteRewindBlocker[]
  scheduleBlockers: DeleteScheduleBlocker[]
  activeBlockers: StopGateBlocker[]
  idleLiveSessions: DeleteIdleLiveSession[]
  summary: DeleteInspectSummary
  inspectedAt: number
}

export type InspectDeleteResponse = ApiOk<DeleteInspectResult>

export type RewindDecision = 'keep' | 'delete'

export interface DeleteExecuteRequest {
  /** One or more archived session ids to permanently delete. */
  sessionIds: string[]
  /** Explicit `keep` or `delete` decision for every rewind blocker in scope. */
  rewindDecisions?: Record<string, RewindDecision>
  /** Schedule task ids confirmed for deletion (must cover every required schedule). */
  deleteScheduleIds?: string[]
}

export interface DeletedSessionOutcome {
  sessionId: string
  title: string | null
  origin: SessionOrigin | null
  role: 'target' | 'cascade' | 'rewind'
  freedBytes: number
  /** True when the session had already vanished from disk and only metadata was cleaned. */
  missingOnDisk: boolean
}

export interface DeleteExecutionError {
  sessionId?: string
  scheduleId?: string
  code: string
  message: string
}

export interface DeleteExecuteResult {
  deletedSessions: DeletedSessionOutcome[]
  keptRewindIds: string[]
  releasedLiveIds: string[]
  deletedScheduleIds: string[]
  /** Number of records deleted per storage domain (e.g. `session_projcache`). */
  cleanedDomains: Record<string, number>
  freedBytes: number
  errors: DeleteExecutionError[]
}

export type ExecuteDeleteResponse = ApiOk<DeleteExecuteResult>

export interface UnarchiveSessionsRequest {
  /** Explicit non-empty list of archived session ids to unarchive. */
  sessionIds: string[]
}

export interface UnarchiveSessionError {
  sessionId: string
  code: string
  message: string
}

export interface UnarchiveSessionsResult {
  unarchivedSessionIds: string[]
  skippedSessionIds: string[]
  archivedSessionIds: string[]
  errors: UnarchiveSessionError[]
}

export type UnarchiveSessionsResponse = ApiOk<UnarchiveSessionsResult>

// --------------------------------------------------------------------------
// In-place user-message rollback
// --------------------------------------------------------------------------

/**
 * Confirmation strength for a rollback preview.
 *
 * `L2` is the lighter path for a single-turn rollback with no cascading
 * subagent/side deletion (no 5-second countdown). `L1` requires the full
 * countdown when multiple turns or cascading deletions are involved.
 */
export type RollbackConfirmationLevel = 'L1' | 'L2'

/** One subagent or derived session involved in a rollback plan. */
export interface RollbackSubsessionSummary {
  sessionId: string
  title: string | null
  origin: SessionOrigin
  parentSessionId: string | null
  /** Root session this descendant belongs to. */
  rootSessionId: string
  /** 1 for direct children, 2 for grandchildren, and so on. */
  depth: number
  /** Canonical artifact path when known. */
  path: string | null
  sizeBytes: number
  createdAt: number | null
  /** True when the session currently has a live in-memory handle. */
  live: boolean
}

/** Schedule task still bound to the rolled-back session (informational only). */
export interface RollbackScheduleNotice {
  id: string
  title: string
  status: DeleteScheduleStatus
  relation: DeleteScheduleRelation
  targetKind: 'session' | 'new_once' | 'new'
  targetSessionId: string | null
  scheduledAt: string | null
}

/**
 * Hard blocker preventing rollback execution until the blocking work stops.
 *
 * Reuses the shared stop-gate shape so the rollback preview, archive delete
 * and the server's `SessionActiveError` all speak the same blocker vocabulary.
 */
export type RollbackBlocker = StopGateBlocker

export interface RollbackInspectRequest {
  sessionId: string
  /** `seq` of the target ordinary `user/message` event to roll back. */
  cutSeq: number
  /** Optional durable message id used for secondary verification. */
  messageId?: string
}

/** Preview payload for the rollback confirmation dialog. */
export interface RollbackInspectResult {
  sessionId: string
  sessionTitle: string
  origin: SessionOrigin | null
  /** `seq` of the target `user/message` event. */
  cutSeq: number
  /** Keep events with `seq < truncateBeforeSeq`; `0` means the log becomes empty. */
  truncateBeforeSeq: number
  /** True when rolling back the first user message clears the log to 0 events (and flips `isSeeded` to `false`). */
  isFirstUserMessageReset: boolean
  /** True when `cutSeq` falls inside a seeded session's inherited prefix (`cutSeq < inheritedEventCount`). */
  rewritesInheritedPrefix: boolean
  /**
   * True when `rewritesInheritedPrefix && !isFirstUserMessageReset`, requiring a
   * new `session/end-seed { inherited: true }` marker appended at `truncateBeforeSeq`.
   */
  appendsInheritedMarker: boolean
  /**
   * True when a cross-turn pre-submit queue is truncated before `turn/start`
   * and an `outcome: 'canceled'` `agent/inbox/spliced` event is appended.
   */
  appendsCancelSplice: boolean
  messageId?: string
  /** Truncated preview text shown in the confirmation dialog. */
  messagePreview: string
  /** Full plain text of the recalled user message (text blocks joined with `\n`). */
  recalledText: string
  /** True when the user message carries images/files or other non-text blocks. */
  hasNonTextAttachments: boolean
  /** Number of turns removed by this rollback (>= 1). */
  removedTurns: number
  /** Number of user/assistant messages removed by this rollback. */
  removedMessages: number
  /** Total number of events removed by this rollback. */
  removedEvents: number
  /** True when the session is pre-v4 JSONL and will be upgraded to v4 under lock before truncating. */
  requiresUpgradeToV4: boolean
  /** `L2` for a single-turn rollback with no cascading deletions; otherwise `L1`. */
  confirmationLevel: RollbackConfirmationLevel
  /** Subagents (including recursive grandchildren) created after the cut point; physically deleted. */
  deletedSubagents: RollbackSubsessionSummary[]
  /** Side sessions created after the cut point; physically deleted. */
  deletedSideSessions: RollbackSubsessionSummary[]
  /** Subagents created before the cut point; preserved (their internal logs are not rolled back). */
  preservedSubagents: RollbackSubsessionSummary[]
  /** Historical rewind/fork child sessions; preserved independently. */
  preservedDerivedSessions: RollbackSubsessionSummary[]
  /** Unpaused schedules bound to this session; non-blocking, but still run on schedule. */
  activeSchedules: RollbackScheduleNotice[]
  /** Hard blockers preventing execution; `canExecute` is true only when this is empty. */
  blockers: RollbackBlocker[]
  canExecute: boolean
  /** Stable digest over session revision + cutSeq + deletion set; execute verifies it to prevent drift. */
  planHash: string
}

export interface RollbackExecuteRequest {
  sessionId: string
  cutSeq: number
  /** Optional durable message id used for secondary verification. */
  messageId?: string
  /** Optional plan hash from inspect; rejects execution when the plan drifted. */
  expectedPlanHash?: string
  /** Optional expected removed-event count from inspect; alternative drift guard. */
  expectedEventCount?: number
}

/** Outcome of one executed in-place rollback. */
export interface RollbackExecuteResult {
  sessionId: string
  cutSeq: number
  truncateBeforeSeq: number
  isFirstUserMessageReset: boolean
  upgradedToV4: boolean
  removedEvents: number
  removedTurns: number
  remainingEvents: number
  recalledText: string
  deletedSubagentIds: string[]
  deletedSideSessionIds: string[]
  /** Non-fatal warnings (e.g. search reindex failure or partial subsession cleanup); refresh anyway. */
  warnings: string[]
  taskId?: string
}

export type RollbackInspectResponse = ApiOk<RollbackInspectResult>
export type RollbackExecuteResponse = ApiOk<RollbackExecuteResult>

// --------------------------------------------------------------------------
// GET /attachments/scan, POST /attachments/clean, GET /attachments/preview
// --------------------------------------------------------------------------

export type AttachmentKind = 'image' | 'file'

/** One unreferenced content-addressed attachment stored on disk. */
export interface UnreferencedAttachmentItem {
  /** Content-addressed id, e.g. `sha256:<64-lowercase-hex>`. */
  attachmentId: string
  kind: AttachmentKind
  /** Physical bytes of the canonical object file. */
  sizeBytes: number
  /** Newest modification time across canonical object and aliases (epoch ms). */
  modifiedAt: number
  /** True when modified inside the configured grace window (protected from default selection). */
  inGracePeriod: boolean
  /** Probed image MIME type (`image/png`, `image/jpeg`, `image/webp`, `image/gif`), or null. */
  mediaType: string | null
  /** Probed image width in pixels, when known. */
  width: number | null
  /** Probed image height in pixels, when known. */
  height: number | null
  /** Display filenames linked under `files/<2>/<hash>/<name>` (file attachments). */
  fileNames: string[]
  /** Absolute path of the canonical object file on the host. */
  path: string
  /** True when `GET /attachments/preview?id=...` can render an image preview. */
  previewable: boolean
}

/** A session whose log could not be read while computing attachment references. */
export interface UnreadableSessionWarning {
  sessionId: string
  path: string | null
  message: string
}

export interface AttachmentScanResult {
  /** True when the host runs the local content-addressed attachment store. */
  supported: boolean
  unsupportedReason: string | null
  rootPath: string | null
  gracePeriodMinutes: number
  /** Total distinct attachment objects currently stored on disk. */
  totalObjects: number
  totalBytes: number
  /** Stored objects referenced by at least one live or persisted session. */
  referencedCount: number
  /** Unreferenced objects older than the grace window (eligible for manual cleanup). */
  unreferenced: UnreferencedAttachmentItem[]
  /** Unreferenced objects inside the grace window (protected from accidental draft removal). */
  protectedRecent: UnreferencedAttachmentItem[]
  unreferencedCount: number
  unreferencedBytes: number
  protectedRecentCount: number
  protectedRecentBytes: number
  /** Total sessions inspected (live + persisted + disk fallback). */
  scannedSessions: number
  /** Number of currently running agents observed during the scan. */
  runningSessionCount: number
  /** Sessions that failed to read; deletion requires explicit acknowledgment. */
  unreadableSessions: UnreadableSessionWarning[]
  durationMs: number
  scannedAt: number
  /** True when returned from the in-memory scan cache rather than a fresh scan. */
  fromCache?: boolean
}

export type ScanAttachmentsResponse = ApiOk<AttachmentScanResult>
export type CachedScanAttachmentsResponse = ApiOk<AttachmentScanResult | null>
export type CachedScanOldGenerationsResponse =
  ApiOk<OldGenerationScanResult | null>

export interface CleanAttachmentsRequest {
  /** Explicit non-empty list of unreferenced attachment ids selected for deletion. */
  attachmentIds: string[]
  /** Grace period in minutes (default 60). Newer objects are skipped as protected. */
  graceMinutes?: number
  /** Must be true to proceed when unreadable sessions were encountered during re-verification. */
  allowUnreadableSessions?: boolean
}

export type AttachmentSkipReason =
  'not_found' | 'referenced' | 'in_grace_period' | 'invalid_id'

export interface AttachmentSkip {
  attachmentId: string
  reason: AttachmentSkipReason
  message: string
}

export interface AttachmentCleanError {
  attachmentId: string
  path: string | null
  message: string
}

export interface AttachmentCleanResult {
  deletedIds: string[]
  /** Total filesystem entries unlinked (canonical blobs + hardlink aliases). */
  deletedFiles: number
  /** Physical bytes freed (counted once per canonical object). */
  freedBytes: number
  skipped: AttachmentSkip[]
  errors: AttachmentCleanError[]
}

export type CleanAttachmentsResponse = ApiOk<AttachmentCleanResult>

// --------------------------------------------------------------------------
// Workspace search index management & advanced search
// --------------------------------------------------------------------------

export type IndexTaskKind =
  | 'workspace_incremental'
  | 'workspace_rebuild'
  | 'session_reindex'
  | 'workspace_clear'
  | 'db_compact'

export type IndexTaskPhase =
  | 'queued'
  | 'scanning'
  | 'indexing'
  | 'compacting'
  | 'completed'
  | 'cancelled'
  | 'failed'

export type IndexWorkerState =
  'starting' | 'ready' | 'restarting' | 'degraded' | 'stopped'

export interface IndexTaskSnapshot {
  taskId: string
  kind: IndexTaskKind
  phase: IndexTaskPhase
  workspaceId: string | null
  workspaceTitle: string | null
  /** Only populated for single-session tasks such as `session_reindex`. */
  sessionId: string | null
  progressCompleted: number
  progressTotal: number
  failedCount: number
  cancellable: boolean
  reason: string | null
  error: string | null
  /** Actual bytes reclaimed once a `db_compact` task completes. */
  reclaimedBytes?: number | null
  createdAt: number
  startedAt: number | null
  updatedAt: number
  finishedAt: number | null
}

export interface SearchDbStats {
  dbPath: string | null
  dbSizeBytes: number
  logicalIndexBytes: number
  reclaimableBytes: number
  pageCount: number
  freelistPages: number
  pageSize: number
  schemaVersion: string
  tokenizerVersion: string
  lastOptimizeAt: number | null
  lastVacuumAt: number | null
}

export interface IndexWorkerStatus {
  workerState: IndexWorkerState
  restartCount: number
  activeTask: IndexTaskSnapshot | null
  queuedTasks: IndexTaskSnapshot[]
  /** Most recent finished tasks (capped at 10). */
  recentTasks: IndexTaskSnapshot[]
  dbStats: SearchDbStats
  lastError: string | null
}

export type WorkspaceIndexStatus = 'idle' | 'indexing' | 'error'

export interface WorkspaceIndexConfig {
  enabled: boolean
  includeToolResult: boolean
  updatedAt: number
}

export interface WorkspaceIndexSummary {
  /** Workspace id, or {@link UNGROUPED_WORKSPACE_ID} for sessions outside any registered workspace. */
  workspaceId: string
  /** Display title of the workspace (empty for ungrouped; UI supplies localized fallback). */
  title: string
  /** Canonical directory path of the workspace, or null for ungrouped. */
  path: string | null
  isUngrouped: boolean
  enabled: boolean
  includeToolResult: boolean
  status: WorkspaceIndexStatus
  /** Total non-archived sessions currently belonging to this workspace. */
  totalSessions: number
  /** Sessions currently indexed in SQLite for this workspace. */
  indexedSessions: number
  /** Estimated logical bytes stored in SQLite for this workspace. */
  indexSizeBytes: number
  /** Completed items in the active or most recent backfill run. */
  progressCompleted: number
  /** Total target items in the active or most recent backfill run. */
  progressTotal: number
  /** Number of sessions that failed to index in the last run. */
  lastFailed: number
  /** Epoch ms when indexing last completed, or null if never indexed. */
  lastIndexedAt: number | null
  lastError: string | null
  updatedAt: number
  /** Active or queued task targeting this workspace, when any. */
  activeTask?: IndexTaskSnapshot | null
  /** True when one or more rows use an older tokenizer version. */
  needsTokenizerRebuild?: boolean
}

export interface SearchIndexStatusResult {
  /** True when `dsh-session-manager/query` is the mounted `ctx.sessionQuery` provider. */
  available: boolean
  unavailableReason: string | null
  dbPath: string | null
  dbSizeBytes: number
  dbStats: SearchDbStats
  workerStatus: IndexWorkerStatus
  enabledWorkspaceCount: number
  totalIndexedSessions: number
  workspaces: WorkspaceIndexSummary[]
}

export type GetSearchIndexStatusResponse = ApiOk<SearchIndexStatusResult>

// --------------------------------------------------------------------------
// Unified background task hub (/tasks)
// --------------------------------------------------------------------------

export type PluginTaskDomain =
  | 'searchIndex'
  | 'upgrade'
  | 'attachments'
  | 'oldGenerations'
  | 'archiveDelete'
  | 'rollback'

export type PluginTaskKind =
  | 'search_incremental'
  | 'search_rebuild'
  | 'search_session_reindex'
  | 'search_clear'
  | 'search_compact'
  | 'upgrade_run'
  | 'attachments_scan'
  | 'attachments_clean'
  | 'oldgen_scan'
  | 'oldgen_clean'
  | 'archive_delete'
  | 'rollback_execute'

export type PluginTaskPhase =
  'queued' | 'running' | 'cancelling' | 'completed' | 'cancelled' | 'failed'

export interface PluginTaskSnapshot {
  taskId: string
  domain: PluginTaskDomain
  kind: PluginTaskKind
  phase: PluginTaskPhase
  title: string
  stage?: string | null
  scopeLabel?: string | null
  workspaceId?: string | null
  completed: number
  total: number
  indeterminate?: boolean
  failedCount: number
  cancellable: boolean
  error?: string | null
  summary?: Record<string, number | string | null>
  createdAt: number
  startedAt: number | null
  updatedAt: number
  finishedAt: number | null
}

export interface PluginTaskAlert {
  id: string
  domain: PluginTaskDomain
  severity: 'warn' | 'error'
  message: string
  retryable?: boolean
  createdAt: number
}

export interface PluginTasksStatusResult {
  activeTasks: PluginTaskSnapshot[]
  queuedTasks: PluginTaskSnapshot[]
  recentTasks: PluginTaskSnapshot[]
  alerts: PluginTaskAlert[]
  searchDbStats: SearchDbStats | null
  updatedAt: number
}

export interface CancelPluginTaskRequest {
  taskId: string
}

export interface CancelPluginTaskResult {
  cancelled: boolean
  task: PluginTaskSnapshot | null
}

export interface StartBackgroundTaskResult {
  task: PluginTaskSnapshot
  reused: boolean
}

export interface StartAttachmentsScanRequest {
  graceMinutes?: number
  force?: boolean
}

export interface StartOldGenerationsScanRequest {
  force?: boolean
}

export type GetPluginTasksResponse = ApiOk<PluginTasksStatusResult>
export type CancelPluginTaskResponse = ApiOk<CancelPluginTaskResult>
export type RetryTasksWorkerResponse = ApiOk<PluginTasksStatusResult>
export type StartAttachmentsScanResponse = ApiOk<StartBackgroundTaskResult>
export type StartOldGenerationsScanResponse = ApiOk<StartBackgroundTaskResult>

export interface UpdateWorkspaceIndexRequest {
  workspaceId: string
  enabled?: boolean
  includeToolResult?: boolean
  /**
   * When disabling indexing (`enabled: false`), defaults to `true` to clear
   * indexed data. Pass `false` to disable while retaining existing rows.
   */
  clearIndex?: boolean
}

export interface WorkspaceIndexActionRequest {
  workspaceId: string
}

export interface CancelWorkspaceIndexRequest {
  workspaceId?: string
  taskId?: string
}

export interface CancelWorkspaceIndexResult {
  cancelled: boolean
  task: IndexTaskSnapshot | null
  workspace: WorkspaceIndexSummary | null
}

export type CancelWorkspaceIndexResponse = ApiOk<CancelWorkspaceIndexResult>

export interface CompactSearchIndexRequest {
  forceFullVacuum?: boolean
}

export type CompactSearchIndexResponse = ApiOk<IndexTaskSnapshot>

export type WorkspaceIndexActionResponse = ApiOk<WorkspaceIndexSummary>

export type SearchEventSurface = 'current' | 'shadowed' | 'log-only'
export type SearchMatchField = 'title' | 'body' | 'both'

/** Hard upper bound for `matchesPerSession` in advanced session search. */
export const MAX_MATCHES_PER_SESSION = 10

export interface AdvancedSearchSessionsRequest {
  query: string
  /** Restrict to specific workspace ids (including UNGROUPED_WORKSPACE_ID). Omit/empty for all enabled workspaces. */
  workspaceIds?: string[]
  /** Restrict matched event types (e.g. `user/message`, `assistant/message`). Omit/empty for all indexed types. */
  eventTypes?: string[]
  /** Restrict matched surfaces (`current`, `shadowed`, `log-only`). Omit/empty for all surfaces. */
  surfaces?: SearchEventSurface[]
  /** Restrict session origins (`root` selects sessions with null/undefined origin). Omit/empty for all origins. */
  origins?: Array<SessionOrigin | 'root'>
  limit?: number
  /** Maximum matched events returned per session (1–10; defaults to 1 when omitted). */
  matchesPerSession?: number
  cursor?: string
}

export interface AdvancedSearchEventHit {
  sessionId: string
  seq: number
  type: string
  time: number
  surface: SearchEventSurface
  snippet: string
  matchField: SearchMatchField
}

export interface AdvancedSearchSessionHit {
  sessionId: string
  title: string | null
  workspaceId: string
  workspaceTitle: string | null
  cwd: string | null
  origin: SessionOrigin | null
  parentSessionId: string | null
  live: boolean
  persisted: boolean
  createdAt: number | null
  /** Total matching events in this session under the active query & event filters. */
  matchCount: number
  /** Highest-ranked matching event; always strictly equals `matches[0]`. */
  bestMatch: AdvancedSearchEventHit
  /** Up to `matchesPerSession` matched events, sorted with compaction summaries down-ranked. */
  matches: AdvancedSearchEventHit[]
  /** True when this hit came from the in-memory live overlay of a dirty session. */
  liveOverlay?: boolean
}

export interface AdvancedSearchSessionsResult {
  query: string
  queryTokens: string[]
  items: AdvancedSearchSessionHit[]
  nextCursor: string | null
  totalMatchedSessions: number
  enabledWorkspaceCount: number
  tookMs: number
}

export type AdvancedSearchSessionsResponse = ApiOk<AdvancedSearchSessionsResult>

export interface AdvancedSearchEventsRequest {
  sessionId: string
  query: string
  eventTypes?: string[]
  surfaces?: SearchEventSurface[]
  /** Optional inclusive lower bound on event sequence number (seq). */
  seqFrom?: number
  /** Optional inclusive upper bound on event sequence number (seq). */
  seqTo?: number
  limit?: number
  cursor?: string
}

export interface AdvancedSearchEventsResult {
  sessionId: string
  title: string | null
  query: string
  queryTokens: string[]
  items: AdvancedSearchEventHit[]
  nextCursor: string | null
  totalMatchedEvents: number
  tookMs: number
}

export type AdvancedSearchEventsResponse = ApiOk<AdvancedSearchEventsResult>

// ---------------------------------------------------------------------------
// Model-side session search tools policy
// ---------------------------------------------------------------------------

export type CrossWorkspaceMode = 'inherit' | 'enabled' | 'disabled'

export interface SearchToolGlobalPolicy {
  toolsEnabled: boolean
  onlyIndexedWorkspaces: boolean
  allowCrossWorkspaceByDefault: boolean
  allowCurrentSessionSearch: boolean
  updatedAt: number
}

export interface SearchToolWorkspacePolicy {
  toolDisabledOverride: boolean
  allowCrossWorkspaceRead: boolean
  crossWorkspaceEnabled: CrossWorkspaceMode
  currentSessionSearchEnabled: CrossWorkspaceMode
  updatedAt: number
}

export interface SearchToolSessionPolicy {
  crossWorkspaceMode: CrossWorkspaceMode
  updatedAt: number
}

export interface EffectiveToolPolicy {
  baseToolsVisible: boolean
  workspaceSearchIndexed: boolean
  crossWorkspaceToolVisible: boolean
  /** True when current-session search is allowed (full workspace mode or current-session-only mode). */
  currentSessionSearchVisible: boolean
  /** True when only the three single-session tools are exposed. */
  currentSessionOnlyMode: boolean
  readableCrossWorkspaceIds: string[]
}

export interface SearchToolExposureSummary {
  activeAgentCount: number
  baseVisibleCount: number
  crossWorkspaceVisibleCount: number
  currentSessionOnlyCount: number
  hiddenCount: number
}

export interface SearchToolWorkspacePolicyEntry {
  workspaceId: string
  workspaceTitle: string | null
  indexEnabled: boolean
  policy: SearchToolWorkspacePolicy
}

export interface SearchToolPolicyStatusResult {
  global: SearchToolGlobalPolicy
  workspaces: SearchToolWorkspacePolicyEntry[]
  /** True when an external plugin has registered as the session panel host. */
  externalHostLinked: boolean
  exposure: SearchToolExposureSummary
}

export type GetSearchToolPolicyResponse = ApiOk<SearchToolPolicyStatusResult>

export interface UpdateSearchToolPolicyRequest {
  global?: Partial<
    Pick<
      SearchToolGlobalPolicy,
      | 'toolsEnabled'
      | 'onlyIndexedWorkspaces'
      | 'allowCrossWorkspaceByDefault'
      | 'allowCurrentSessionSearch'
    >
  >
  workspace?: {
    workspaceId: string
    toolDisabledOverride?: boolean
    allowCrossWorkspaceRead?: boolean
    crossWorkspaceEnabled?: CrossWorkspaceMode
    currentSessionSearchEnabled?: CrossWorkspaceMode
  }
}

export type UpdateSearchToolPolicyResponse = ApiOk<SearchToolPolicyStatusResult>

export interface GetSessionToolPolicyResult {
  sessionId: string
  workspaceId: string
  session: SearchToolSessionPolicy
  effective: EffectiveToolPolicy
  /** True when an external plugin has registered as the session panel host. */
  externalHostLinked: boolean
}

export type GetSessionToolPolicyResponse = ApiOk<GetSessionToolPolicyResult>

export interface UpdateSessionToolPolicyRequest {
  sessionId: string
  crossWorkspaceMode: CrossWorkspaceMode
}

export type UpdateSessionToolPolicyResponse = ApiOk<GetSessionToolPolicyResult>
