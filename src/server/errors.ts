/** Stable server-side rejection classes mapped onto API error codes. */
import type { StopGateBlocker, UnreadableSessionWarning } from '../types.ts'

export type SessionManagerErrorCode =
  | 'unsupported_backend'
  | 'job_already_running'
  | 'delete_in_progress'
  | 'attachment_cleanup_in_progress'
  | 'rollback_in_progress'
  | 'rollback_unsupported_session'
  | 'rollback_invalid_cut'
  | 'rollback_inherited_prefix'
  | 'rollback_plan_stale'
  | 'invalid_request'
  | 'session_not_found'
  | 'session_not_archived'
  | 'session_active'
  | 'conflict'
  | 'confirmation_required'
  | 'unreadable_sessions'
  | 'attachment_not_found'
  | 'search_engine_unavailable'
  | 'workspace_index_disabled'
  | 'task_not_found'
  | 'worker_degraded'
  | 'invalid_query'
  | 'stale_cursor'
  | 'workspace_not_found'

/** Base error carrying a stable API error code and optional structured details. */
export class SessionManagerError extends Error {
  readonly code: SessionManagerErrorCode
  readonly details?: Record<string, unknown>

  constructor(
    code: SessionManagerErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'SessionManagerError'
    this.code = code
    if (details !== undefined) this.details = details
  }
}

/** Raised when a write operation is invoked on a non-JSONL persistence backend. */
export class UnsupportedBackendError extends SessionManagerError {
  constructor(
    message = 'This operation is only supported on the JSONL persistence backend.',
  ) {
    super('unsupported_backend', message)
    this.name = 'UnsupportedBackendError'
  }
}

/** Raised when starting an upgrade job while another upgrade job is still active. */
export class JobAlreadyRunningError extends SessionManagerError {
  constructor(
    message = 'An upgrade job is already running. Wait for it to finish or cancel it first.',
  ) {
    super('job_already_running', message)
    this.name = 'JobAlreadyRunningError'
  }
}

/** Raised when a target session ID cannot be located in persistence or memory. */
export class SessionNotFoundError extends SessionManagerError {
  constructor(sessionId: string) {
    super('session_not_found', `session "${sessionId}" not found`)
    this.name = 'SessionNotFoundError'
  }
}

/** Raised when an archive deletion starts while another deletion is in flight. */
export class DeleteInProgressError extends SessionManagerError {
  constructor(
    message = 'Another archive deletion is already in progress. Wait for it to finish before trying again.',
  ) {
    super('delete_in_progress', message)
    this.name = 'DeleteInProgressError'
  }
}

/** Raised when attachment cleanup starts while another cleanup is in flight. */
export class AttachmentCleanupInProgressError extends SessionManagerError {
  constructor(
    message = 'Another attachment cleanup is already in progress. Wait for it to finish before trying again.',
  ) {
    super('attachment_cleanup_in_progress', message)
    this.name = 'AttachmentCleanupInProgressError'
  }
}

/** Raised when a rollback request overlaps with an active rollback on the same session. */
export class RollbackInProgressError extends SessionManagerError {
  constructor(
    message = 'Another rollback is already in progress for this session. Wait for it to finish before trying again.',
    details?: Record<string, unknown>,
  ) {
    super('rollback_in_progress', message, details)
    this.name = 'RollbackInProgressError'
  }
}

/** Raised when a session type or backend does not support in-place rollback. */
export class RollbackUnsupportedSessionError extends SessionManagerError {
  constructor(
    sessionId: string,
    reason = 'only ordinary root sessions on the JSONL backend can be rolled back',
  ) {
    super(
      'rollback_unsupported_session',
      `session "${sessionId}" cannot be rolled back: ${reason}`,
      { sessionId },
    )
    this.name = 'RollbackUnsupportedSessionError'
  }
}

/** Raised when a rollback `cutSeq` does not point to a valid user message boundary. */
export class RollbackInvalidCutError extends SessionManagerError {
  constructor(
    cutSeq: number,
    reason = 'cutSeq must identify an ordinary user/message event',
  ) {
    super(
      'rollback_invalid_cut',
      `cannot roll back at seq ${cutSeq}: ${reason}`,
      {
        cutSeq,
      },
    )
    this.name = 'RollbackInvalidCutError'
  }
}

/** Raised when a rollback `cutSeq` falls inside a fork's inherited event prefix. */
export class RollbackInheritedPrefixError extends SessionManagerError {
  constructor(cutSeq: number, inheritedEventCount: number) {
    super(
      'rollback_inherited_prefix',
      `cannot roll back at seq ${cutSeq}: it lies inside the inherited fork prefix (inheritedEventCount ${inheritedEventCount}).`,
      { cutSeq, inheritedEventCount },
    )
    this.name = 'RollbackInheritedPrefixError'
  }
}

/** Raised when the session changed between rollback inspection and execution. */
export class RollbackPlanStaleError extends SessionManagerError {
  constructor(
    expectedPlanHash: string,
    actualPlanHash: string,
    message = 'The rollback plan is stale because the session changed after inspection; inspect again before executing.',
  ) {
    super('rollback_plan_stale', message, { expectedPlanHash, actualPlanHash })
    this.name = 'RollbackPlanStaleError'
  }
}

/** Raised when an operation conflicts with the session's current state. */
export class ConflictError extends SessionManagerError {
  constructor(
    message = 'The operation conflicts with the current state of the session.',
    details?: Record<string, unknown>,
  ) {
    super('conflict', message, details)
    this.name = 'ConflictError'
  }
}

/** Raised when attachment cleanup detects unreadable session logs without explicit override. */
export class UnreadableSessionsError extends SessionManagerError {
  constructor(unreadableSessions: readonly UnreadableSessionWarning[]) {
    super(
      'unreadable_sessions',
      `Cannot clean attachments while ${unreadableSessions.length} session log${unreadableSessions.length === 1 ? '' : 's'} could not be read; pass allowUnreadableSessions to proceed.`,
      { unreadableSessions },
    )
    this.name = 'UnreadableSessionsError'
  }
}

/** Raised when a requested image attachment does not exist or cannot be previewed. */
export class AttachmentNotFoundError extends SessionManagerError {
  constructor(
    attachmentId: string,
    message = `attachment "${attachmentId}" was not found or is not a previewable image`,
  ) {
    super('attachment_not_found', message, { attachmentId })
    this.name = 'AttachmentNotFoundError'
  }
}

/** Raised when permanent archive deletion targets a session that is not archived. */
export class SessionNotArchivedError extends SessionManagerError {
  constructor(sessionId: string) {
    super('session_not_archived', `session "${sessionId}" is not archived`, {
      sessionId,
    })
    this.name = 'SessionNotArchivedError'
  }
}

/** Raised when deletion is blocked by active runs or background work in the session tree. */
export class SessionActiveError extends SessionManagerError {
  constructor(blockers: readonly StopGateBlocker[]) {
    super(
      'session_active',
      `Cannot delete sessions while active work is still running (${blockers.length} blocker${blockers.length === 1 ? '' : 's'}).`,
      { blockers },
    )
    this.name = 'SessionActiveError'
  }
}

/** Raised when a destructive operation is called without explicit user confirmation. */
export class ConfirmationRequiredError extends SessionManagerError {
  constructor(
    message = 'Explicit confirmation is required before deleting.',
    details?: Record<string, unknown>,
  ) {
    super('confirmation_required', message, details)
    this.name = 'ConfirmationRequiredError'
  }
}

/** Raised when the workspace search engine provider is not mounted on the host. */
export class SearchEngineUnavailableError extends SessionManagerError {
  constructor(
    message = 'Workspace search engine (dsh-session-manager/query) is not active on this host.',
  ) {
    super('search_engine_unavailable', message)
    this.name = 'SearchEngineUnavailableError'
  }
}

/** Raised when a search query string fails syntax or validation checks. */
export class InvalidQueryError extends SessionManagerError {
  constructor(message = 'Search query is invalid.') {
    super('invalid_query', message)
    this.name = 'InvalidQueryError'
  }
}

/** Raised when a pagination cursor is invalidated by subsequent index mutations. */
export class StaleCursorError extends SessionManagerError {
  constructor(
    message = 'Search cursor is stale because the index changed; rerun the search from the first page.',
  ) {
    super('stale_cursor', message)
    this.name = 'StaleCursorError'
  }
}

/** Raised when a target workspace ID is not registered or known to the search engine. */
export class WorkspaceNotFoundError extends SessionManagerError {
  constructor(workspaceId: string) {
    super('workspace_not_found', `workspace "${workspaceId}" not found`, {
      workspaceId,
    })
    this.name = 'WorkspaceNotFoundError'
  }
}

/** Raised when an indexed search operation targets a workspace with indexing disabled. */
export class WorkspaceIndexDisabledError extends SessionManagerError {
  constructor(workspaceId: string, sessionId?: string) {
    super(
      'workspace_index_disabled',
      sessionId === undefined
        ? `Search index is disabled for workspace "${workspaceId}".`
        : `Search index is disabled for workspace "${workspaceId}" containing session "${sessionId}".`,
      sessionId === undefined ? { workspaceId } : { workspaceId, sessionId },
    )
    this.name = 'WorkspaceIndexDisabledError'
  }
}

/** Raised when a background task ID cannot be found in the active task registry. */
export class TaskNotFoundError extends SessionManagerError {
  constructor(taskId: string) {
    super('task_not_found', `Task "${taskId}" not found.`, { taskId })
    this.name = 'TaskNotFoundError'
  }
}

/** Raised when the search index worker has entered a degraded state after repeated crashes. */
export class WorkerDegradedError extends SessionManagerError {
  constructor(
    message = 'Search index worker is degraded after repeated failures.',
  ) {
    super('worker_degraded', message)
    this.name = 'WorkerDegradedError'
  }
}

/** Best-effort human message for an arbitrary thrown value. */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const message = (error as { message?: unknown }).message
    if (typeof message === 'string') return message
  }
  return String(error)
}
