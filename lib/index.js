import { symbols } from "@deepseek-ai/cordis";
import { SessionId } from "@deepseek-ai/dsh-session";
import { SessionAlreadyOwnedError, SessionFormatUnsupportedError, SessionPersistenceCorruptionError, SessionPersistenceNotFoundError } from "@deepseek-ai/dsh-session-persistence";
import { readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chmod, lstat, open, readFile, readdir, rename, rm, rmdir, stat, unlink } from "node:fs/promises";
import { promisify } from "node:util";
import { constants, zstdCompress, zstdDecompress } from "node:zlib";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { defineDomain, domainTable } from "@deepseek-ai/dsh-storage-domain";
// lib/types/server/core/agent-tracker.js
const WRAPPED_METHODS = [
	"create",
	"resume",
	"createFromData"
];
function optionalService$7(ctx, name) {
	const getter = ctx.get;
	if (typeof getter === "function") try {
		const value = getter.call(ctx, name);
		if (value !== void 0) return value;
	} catch {}
	try {
		return ctx[name];
	} catch {
		return;
	}
}
function isUnauthorizedError(error) {
	if (typeof error === "object" && error !== null) {
		const code = error.code;
		if (code === "UNAUTHORIZED" || code === "subagent/unauthorized") return true;
	}
	return (error instanceof Error ? error.message : String(error)).includes("UNAUTHORIZED");
}
function agentOrigin$1(agent) {
	const origin = agent?.session?.header?.origin;
	return origin === "subagent" || origin === "side" || origin === "rewind" ? origin : null;
}
function dedupeIds(ids) {
	const seen = /* @__PURE__ */ new Set();
	const result = [];
	for (const id of ids) {
		if (seen.has(id)) continue;
		seen.add(id);
		result.push(id);
	}
	return result;
}
function trackHandle(disposers, handle) {
	if (typeof handle !== "object" || handle === null) return;
	const candidate = handle;
	if (candidate.agent === void 0 || typeof candidate.dispose !== "function") return;
	const id = candidate.agent.id;
	if (id === void 0 || id === null) return;
	const dispose = candidate.dispose;
	const key = String(id);
	disposers.set(key, async () => {
		await dispose.call(candidate);
	});
}
/**
* Tracks the `dispose()` capability of live agent handles observed through
* `ctx.agents`, letting archive deletion and rollback release idle live
* sessions without restarting the host. Only handles created while installed
* are tracked; uninstall restores the original methods without disposing.
*/
var AgentDisposeTracker = class {
	disposers = /* @__PURE__ */ new Map();
	restore = null;
	installed = false;
	/** Number of tracked live handles. */
	get size() {
		return this.disposers.size;
	}
	/** Whether a dispose capability is tracked for `id`. */
	has(id) {
		return this.disposers.has(id);
	}
	/** The tracked dispose capability for `id`, if any. */
	get(id) {
		return this.disposers.get(id);
	}
	/**
	* Dispose one tracked handle by id and drop it from the map.
	* @returns `true` when a tracked handle was disposed, `false` when absent.
	*/
	async disposeTracked(id) {
		const dispose = this.disposers.get(id);
		if (dispose === void 0) return false;
		await dispose();
		this.disposers.delete(id);
		return true;
	}
	/**
	* Wrap the agent registry's factory methods for this plugin's lifetime.
	*
	* The wrapper preserves the call receiver (`this`) so Cordis shadow
	* contexts and the caller fiber's ownership remain exactly as the host
	* expects. The uninstall effect restores the original descriptors and
	* clears tracked handles without disposing anything.
	*/
	install(ctx) {
		if (this.installed) return;
		const agents = optionalService$7(ctx, "agents");
		if (agents === void 0) {
			const ctxInject = ctx.inject;
			if (typeof ctxInject === "function") try {
				ctxInject.call(ctx, ["agents"], (agentCtx) => {
					this.install(agentCtx);
				});
			} catch {}
			return;
		}
		const raw = agents[symbols.original] ?? agents;
		const saved = [];
		const disposers = this.disposers;
		for (const name of WRAPPED_METHODS) {
			const original = raw[name];
			if (typeof original !== "function") continue;
			const descriptor = Object.getOwnPropertyDescriptor(raw, name);
			const wrapped = async function(...args) {
				const handle = await original.apply(this, args);
				trackHandle(disposers, handle);
				return handle;
			};
			try {
				Object.defineProperty(raw, name, {
					value: wrapped,
					writable: true,
					configurable: true,
					enumerable: descriptor?.enumerable ?? false
				});
			} catch {
				continue;
			}
			saved.push({
				name,
				descriptor
			});
		}
		if (saved.length === 0) return;
		this.installed = true;
		let restored = false;
		const cleanup = () => {
			if (restored) return;
			restored = true;
			for (const entry of saved) try {
				if (entry.descriptor === void 0) delete raw[entry.name];
				else Object.defineProperty(raw, entry.name, entry.descriptor);
			} catch {}
			this.disposers.clear();
			this.restore = null;
			this.installed = false;
		};
		this.restore = cleanup;
		let off;
		const on = ctx.on;
		if (typeof on === "function") try {
			off = on.call(ctx, "agent/disposed", (event) => {
				const agent = event?.agent;
				if (agent?.id !== void 0 && agent?.id !== null) this.disposers.delete(String(agent.id));
			});
		} catch {
			off = void 0;
		}
		const effect = ctx.effect;
		if (typeof effect === "function") effect.call(ctx, () => () => {
			try {
				if (typeof off === "function") off();
			} catch {}
			cleanup();
		}, "session-manager: agent dispose tracker");
	}
	/** Restore the wrapped methods immediately (used by tests and manual cleanup). */
	uninstall() {
		this.restore?.();
	}
	/**
	* Release idle live sessions in leaf-to-root order before physical deletion.
	*
	* Before disposing anything, each live non-subagent root that is about to be
	* disposed gets one `drainDescendants` call so a live subagent tree closes
	* through the host's normal path. `UNAUTHORIZED` from a root without an
	* activation owner is ignored; other failures propagate. Untracked live
	* sessions (resident before this plugin loaded) produce an explicit error
	* asking the operator to restart `dsh web`.
	*
	* @returns the session ids whose tracked handle was disposed.
	*/
	async releaseIdleSessions(ctx, orderedLeafToRootIds) {
		const ids = dedupeIds(orderedLeafToRootIds);
		const agents = optionalService$7(ctx, "agents");
		const sessions = optionalService$7(ctx, "sessions");
		const subagents = optionalService$7(ctx, "subagents");
		const getAgent = (id) => {
			if (agents === void 0 || typeof agents.get !== "function") return;
			try {
				return agents.get(SessionId(id));
			} catch {
				return;
			}
		};
		const hasSession = (id) => {
			if (sessions === void 0 || typeof sessions.get !== "function") return false;
			try {
				return sessions.get(SessionId(id)) !== void 0;
			} catch {
				return false;
			}
		};
		const drain = subagents !== void 0 && typeof subagents.drainDescendants === "function" ? subagents.drainDescendants.bind(subagents) : void 0;
		if (drain !== void 0) for (const id of ids) {
			const agent = getAgent(id);
			if (agent === void 0) continue;
			if (!this.disposers.has(id)) continue;
			if (agentOrigin$1(agent) === "subagent") continue;
			try {
				await drain([agent]);
			} catch (error) {
				if (!isUnauthorizedError(error)) throw error;
			}
		}
		const releasedIds = [];
		for (const id of ids) {
			const agent = getAgent(id);
			const sessionLive = hasSession(id);
			if (agent === void 0 && !sessionLive) continue;
			const dispose = this.disposers.get(id);
			if (dispose === void 0) throw new Error(`Session "${id}" is live in memory but was not created through this plugin's agent tracker. Restart \`dsh web\` once to release its resident handle before deleting it.`);
			await dispose();
			this.disposers.delete(id);
			releasedIds.push(id);
		}
		return releasedIds;
	}
};
// lib/types/server/errors.js
/** Base error carrying a stable API error code and optional structured details. */
var SessionManagerError = class extends Error {
	code;
	details;
	constructor(code, message, details) {
		super(message);
		this.name = "SessionManagerError";
		this.code = code;
		if (details !== void 0) this.details = details;
	}
};
/** Raised when a write operation is invoked on a non-JSONL persistence backend. */
var UnsupportedBackendError = class extends SessionManagerError {
	constructor(message = "This operation is only supported on the JSONL persistence backend.") {
		super("unsupported_backend", message);
		this.name = "UnsupportedBackendError";
	}
};
/** Raised when starting an upgrade job while another upgrade job is still active. */
var JobAlreadyRunningError = class extends SessionManagerError {
	constructor(message = "An upgrade job is already running. Wait for it to finish or cancel it first.") {
		super("job_already_running", message);
		this.name = "JobAlreadyRunningError";
	}
};
/** Raised when a target session ID cannot be located in persistence or memory. */
var SessionNotFoundError = class extends SessionManagerError {
	constructor(sessionId) {
		super("session_not_found", `session "${sessionId}" not found`);
		this.name = "SessionNotFoundError";
	}
};
/** Raised when an archive deletion starts while another deletion is in flight. */
var DeleteInProgressError = class extends SessionManagerError {
	constructor(message = "Another archive deletion is already in progress. Wait for it to finish before trying again.") {
		super("delete_in_progress", message);
		this.name = "DeleteInProgressError";
	}
};
/** Raised when attachment cleanup starts while another cleanup is in flight. */
var AttachmentCleanupInProgressError = class extends SessionManagerError {
	constructor(message = "Another attachment cleanup is already in progress. Wait for it to finish before trying again.") {
		super("attachment_cleanup_in_progress", message);
		this.name = "AttachmentCleanupInProgressError";
	}
};
/** Raised when a rollback request overlaps with an active rollback on the same session. */
var RollbackInProgressError = class extends SessionManagerError {
	constructor(message = "Another rollback is already in progress for this session. Wait for it to finish before trying again.", details) {
		super("rollback_in_progress", message, details);
		this.name = "RollbackInProgressError";
	}
};
/** Raised when a session type or backend does not support in-place rollback. */
var RollbackUnsupportedSessionError = class extends SessionManagerError {
	constructor(sessionId, reason = "only ordinary root sessions on the JSONL backend can be rolled back") {
		super("rollback_unsupported_session", `session "${sessionId}" cannot be rolled back: ${reason}`, { sessionId });
		this.name = "RollbackUnsupportedSessionError";
	}
};
/** Raised when a rollback `cutSeq` does not point to a valid user message boundary. */
var RollbackInvalidCutError = class extends SessionManagerError {
	constructor(cutSeq, reason = "cutSeq must identify an ordinary user/message event") {
		super("rollback_invalid_cut", `cannot roll back at seq ${cutSeq}: ${reason}`, { cutSeq });
		this.name = "RollbackInvalidCutError";
	}
};
/** Raised when a rollback `cutSeq` falls inside a fork's inherited event prefix. */
var RollbackInheritedPrefixError = class extends SessionManagerError {
	constructor(cutSeq, inheritedEventCount) {
		super("rollback_inherited_prefix", `cannot roll back at seq ${cutSeq}: it lies inside the inherited fork prefix (inheritedEventCount ${inheritedEventCount}).`, {
			cutSeq,
			inheritedEventCount
		});
		this.name = "RollbackInheritedPrefixError";
	}
};
/** Raised when the session changed between rollback inspection and execution. */
var RollbackPlanStaleError = class extends SessionManagerError {
	constructor(expectedPlanHash, actualPlanHash, message = "The rollback plan is stale because the session changed after inspection; inspect again before executing.") {
		super("rollback_plan_stale", message, {
			expectedPlanHash,
			actualPlanHash
		});
		this.name = "RollbackPlanStaleError";
	}
};
/** Raised when an operation conflicts with the session's current state. */
var ConflictError = class extends SessionManagerError {
	constructor(message = "The operation conflicts with the current state of the session.", details) {
		super("conflict", message, details);
		this.name = "ConflictError";
	}
};
/** Raised when attachment cleanup detects unreadable session logs without explicit override. */
var UnreadableSessionsError = class extends SessionManagerError {
	constructor(unreadableSessions) {
		super("unreadable_sessions", `Cannot clean attachments while ${unreadableSessions.length} session log${unreadableSessions.length === 1 ? "" : "s"} could not be read; pass allowUnreadableSessions to proceed.`, { unreadableSessions });
		this.name = "UnreadableSessionsError";
	}
};
/** Raised when a requested image attachment does not exist or cannot be previewed. */
var AttachmentNotFoundError = class extends SessionManagerError {
	constructor(attachmentId, message = `attachment "${attachmentId}" was not found or is not a previewable image`) {
		super("attachment_not_found", message, { attachmentId });
		this.name = "AttachmentNotFoundError";
	}
};
/** Raised when permanent archive deletion targets a session that is not archived. */
var SessionNotArchivedError = class extends SessionManagerError {
	constructor(sessionId) {
		super("session_not_archived", `session "${sessionId}" is not archived`, { sessionId });
		this.name = "SessionNotArchivedError";
	}
};
/** Raised when deletion is blocked by active runs or background work in the session tree. */
var SessionActiveError = class extends SessionManagerError {
	constructor(blockers) {
		super("session_active", `Cannot delete sessions while active work is still running (${blockers.length} blocker${blockers.length === 1 ? "" : "s"}).`, { blockers });
		this.name = "SessionActiveError";
	}
};
/** Raised when a destructive operation is called without explicit user confirmation. */
var ConfirmationRequiredError = class extends SessionManagerError {
	constructor(message = "Explicit confirmation is required before deleting.", details) {
		super("confirmation_required", message, details);
		this.name = "ConfirmationRequiredError";
	}
};
/** Raised when the workspace search engine provider is not mounted on the host. */
var SearchEngineUnavailableError = class extends SessionManagerError {
	constructor(message = "Workspace search engine (dsh-session-manager/query) is not active on this host.") {
		super("search_engine_unavailable", message);
		this.name = "SearchEngineUnavailableError";
	}
};
/** Raised when a search query string fails syntax or validation checks. */
var InvalidQueryError = class extends SessionManagerError {
	constructor(message = "Search query is invalid.") {
		super("invalid_query", message);
		this.name = "InvalidQueryError";
	}
};
/** Raised when a pagination cursor is invalidated by subsequent index mutations. */
var StaleCursorError = class extends SessionManagerError {
	constructor(message = "Search cursor is stale because the index changed; rerun the search from the first page.") {
		super("stale_cursor", message);
		this.name = "StaleCursorError";
	}
};
/** Raised when a target workspace ID is not registered or known to the search engine. */
var WorkspaceNotFoundError = class extends SessionManagerError {
	constructor(workspaceId) {
		super("workspace_not_found", `workspace "${workspaceId}" not found`, { workspaceId });
		this.name = "WorkspaceNotFoundError";
	}
};
/** Raised when an indexed search operation targets a workspace with indexing disabled. */
var WorkspaceIndexDisabledError = class extends SessionManagerError {
	constructor(workspaceId, sessionId) {
		super("workspace_index_disabled", sessionId === void 0 ? `Search index is disabled for workspace "${workspaceId}".` : `Search index is disabled for workspace "${workspaceId}" containing session "${sessionId}".`, sessionId === void 0 ? { workspaceId } : {
			workspaceId,
			sessionId
		});
		this.name = "WorkspaceIndexDisabledError";
	}
};
/** Raised when a background task ID cannot be found in the active task registry. */
var TaskNotFoundError = class extends SessionManagerError {
	constructor(taskId) {
		super("task_not_found", `Task "${taskId}" not found.`, { taskId });
		this.name = "TaskNotFoundError";
	}
};
/** Raised when the search index worker has entered a degraded state after repeated crashes. */
var WorkerDegradedError = class extends SessionManagerError {
	constructor(message = "Search index worker is degraded after repeated failures.") {
		super("worker_degraded", message);
		this.name = "WorkerDegradedError";
	}
};
/** Best-effort human message for an arbitrary thrown value. */
function errorMessage(error) {
	if (error instanceof Error) return error.message;
	if (typeof error === "object" && error !== null && "message" in error) {
		const message = error.message;
		if (typeof message === "string") return message;
	}
	return String(error);
}
// lib/types/types.js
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
const PLUGIN_ID = "dsh-session-manager";
const API_BASE = "/api/session-manager";
const UNGROUPED_WORKSPACE_ID = "__ungrouped__";
/**
* Every authenticated host route this plugin registers on `connection.fetch`.
*
* Paths are absolute pathnames under `/api`; the carrier applies its
* Host/Origin fence and browser authentication before a handler runs.
*/
const API_ENDPOINTS = {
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
	updateSessionToolPolicy: `${API_BASE}/search/tools/session`
};
/**
* The HTTP method each endpoint answers to.
*
* Typed as `Record<ApiEndpointKey, …>` so the method table cannot drift from the
* path table: adding an endpoint without a method (or naming one that does not
* exist) is a compile error. Both halves read this single source — the client to
* send, the server to declare its route methods.
*/
const API_METHODS = {
	getStatus: "GET",
	scanUpgrade: "GET",
	startUpgrade: "POST",
	getUpgradeJob: "GET",
	cancelUpgrade: "POST",
	scanOldGenerations: "GET",
	startOldGenerationsScan: "POST",
	cleanOldGenerations: "POST",
	listArchived: "GET",
	unarchiveArchived: "POST",
	inspectDelete: "POST",
	executeDelete: "POST",
	rollbackInspect: "POST",
	rollbackExecute: "POST",
	scanAttachments: "GET",
	startAttachmentsScan: "POST",
	cleanAttachments: "POST",
	previewAttachment: "GET",
	getTasks: "GET",
	cancelTask: "POST",
	retryTasksWorker: "POST",
	getSearchIndexStatus: "GET",
	updateWorkspaceIndex: "POST",
	rebuildWorkspaceIndex: "POST",
	clearWorkspaceIndex: "POST",
	cancelWorkspaceIndex: "POST",
	compactSearchIndex: "POST",
	searchSessions: "POST",
	searchEvents: "POST",
	getSearchToolPolicy: "GET",
	updateSearchToolPolicy: "POST",
	getSessionToolPolicy: "GET",
	updateSessionToolPolicy: "POST"
};
/** Machine-readable rejection codes carried by {@link ApiErr}. */
const API_ERROR_CODES = [
	"unsupported_backend",
	"job_already_running",
	"delete_in_progress",
	"attachment_cleanup_in_progress",
	"rollback_in_progress",
	"rollback_unsupported_session",
	"rollback_invalid_cut",
	"rollback_inherited_prefix",
	"rollback_plan_stale",
	"invalid_request",
	"session_not_found",
	"session_not_archived",
	"session_active",
	"conflict",
	"confirmation_required",
	"unreadable_sessions",
	"attachment_not_found",
	"search_engine_unavailable",
	"workspace_index_disabled",
	"task_not_found",
	"worker_degraded",
	"invalid_query",
	"stale_cursor",
	"workspace_not_found",
	"not_implemented",
	"internal_error"
];
function isApiErrorCode(value) {
	return typeof value === "string" && API_ERROR_CODES.includes(value);
}
function isApiErr(value) {
	return typeof value === "object" && value !== null && value.ok === false;
}
function isApiOk(value) {
	return typeof value === "object" && value !== null && value.ok === true;
}
/** Hard upper bound for `matchesPerSession` in advanced session search. */
const MAX_MATCHES_PER_SESSION = 10;
// lib/types/shared/format.js
/**
* Pure formatting, generation-filename, upgrade-ordering, and error-
* classification helpers shared by the host upgrade/cleanup services and
* their tests.
*/
/**
* Current logical Session format version. Must equal `SESSION_FORMAT_VERSION`
* from `@deepseek-ai/dsh-session` (asserted by `test/format.test.ts`).
*/
const CURRENT_FORMAT_VERSION = 4;
const CANONICAL_GENERATION_FILENAME = /^session(?:\.v([1-9][0-9]*))?\.jsonl$/u;
/**
* Infer the physical JSONL encoding from an artifact path.
*
* @param path - canonical artifact path or basename.
* @returns `'zstd'` for `.jsonl.zstd`, `'none'` for `.jsonl`, otherwise `undefined`.
*/
function inferCompressionFromLogPath(path) {
	if (path.endsWith(".jsonl.zstd")) return "zstd";
	if (path.endsWith(".jsonl")) return "none";
}
/**
* Parse one canonical generation filename for the selected encoding.
*
* Version zero keeps the original `session.jsonl` name; later generations use
* `session.vN.jsonl` with a lowercase, non-zero-padded decimal `N`. Temporary
* files, `session.lock`, leading-zero versions, `session.v0.jsonl`, and files
* of the opposite compression are rejected.
*
* @param filename - basename inside one session directory.
* @param compression - configured physical encoding.
* @returns the generation version, or `undefined` when the name is not canonical.
*/
function parseGenerationFilename(filename, compression) {
	let base = filename;
	if (compression === "zstd") {
		if (!base.endsWith(".zstd")) return void 0;
		base = base.slice(0, -5);
	}
	const match = CANONICAL_GENERATION_FILENAME.exec(base);
	if (match === null) return void 0;
	if (match[1] === void 0) return 0;
	const version = Number(match[1]);
	return Number.isSafeInteger(version) ? version : void 0;
}
function compareUpgradeOrderItems(a, b) {
	const aCreated = a.createdAt ?? 0;
	const bCreated = b.createdAt ?? 0;
	if (aCreated !== bCreated) return aCreated - bCreated;
	return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
/**
* Sort upgrade candidates so children are upgraded before their parents.
*
* A child must be upgraded before its `parentSession` because migrating a
* parent may read its children. Cycles are broken safely (each item appears
* exactly once), and ties are resolved deterministically by `createdAt`
* ascending and then `id` ascending.
*
* @param items - candidates to order.
* @returns a new array in child-before-parent order.
*/
function sortUpgradeOrder(items) {
	const byId = /* @__PURE__ */ new Map();
	for (const item of items) if (!byId.has(item.id)) byId.set(item.id, item);
	const ordered = [...byId.values()].sort(compareUpgradeOrderItems);
	const childrenByParent = /* @__PURE__ */ new Map();
	for (const item of ordered) {
		const parent = item.parentSession;
		if (parent === void 0 || parent === item.id || !byId.has(parent)) continue;
		const children = childrenByParent.get(parent);
		if (children === void 0) childrenByParent.set(parent, [item]);
		else children.push(item);
	}
	const result = [];
	const visited = /* @__PURE__ */ new Set();
	const visiting = /* @__PURE__ */ new Set();
	const visit = (item) => {
		if (visited.has(item.id) || visiting.has(item.id)) return;
		visiting.add(item.id);
		for (const child of childrenByParent.get(item.id) ?? []) visit(child);
		visiting.delete(item.id);
		visited.add(item.id);
		result.push(item);
	};
	for (const item of ordered) visit(item);
	return result;
}
function errorNameOf(error) {
	if (typeof error === "object" && error !== null && "name" in error) {
		const name = error.name;
		return typeof name === "string" ? name : void 0;
	}
}
function errorMessageOf(error) {
	if (error instanceof Error) return error.message;
	if (typeof error === "object" && error !== null && "message" in error) {
		const message = error.message;
		if (typeof message === "string") return message;
	}
	return String(error);
}
function errorLocationPathOf(error) {
	if (typeof error === "object" && error !== null) {
		const location = error.location;
		if (typeof location === "object" && location !== null) {
			const path = location.path;
			if (typeof path === "string") return path;
		}
	}
	return null;
}
function errorOwnPathOf(error) {
	if (typeof error === "object" && error !== null) {
		const path = error.path;
		if (typeof path === "string") return path;
	}
	return null;
}
/**
* Classify one persistence failure into the upgrade vocabulary.
*
* Both `instanceof` against the host-provided error classes and the stable
* `.name` fallback are checked: the plugin may load a second copy of
* `@deepseek-ai/dsh-session-persistence`, in which case `instanceof` alone
* would silently miss.
*
* @param error - rejection raised by `open`, `stat`, or `list`.
* @returns the classification, retry flag, message, and raw artifact path.
*/
function classifyUpgradeError(error) {
	const name = errorNameOf(error);
	const message = errorMessageOf(error);
	if (error instanceof SessionAlreadyOwnedError || name === "SessionAlreadyOwnedError") return {
		kind: "skipped_in_use",
		retryable: false,
		message,
		path: null
	};
	if (error instanceof SessionFormatUnsupportedError || name === "SessionFormatUnsupportedError") return {
		kind: "unsupported",
		retryable: false,
		message,
		path: errorLocationPathOf(error)
	};
	if (error instanceof SessionPersistenceCorruptionError || name === "SessionPersistenceCorruptionError") return {
		kind: "corrupt",
		retryable: false,
		message,
		path: errorLocationPathOf(error)
	};
	if (error instanceof SessionPersistenceNotFoundError || name === "SessionPersistenceNotFoundError") return {
		kind: "not_found",
		retryable: false,
		message,
		path: null
	};
	if (name === "JsonlGenerationSourceChangedError") return {
		kind: "error",
		retryable: true,
		message,
		path: errorOwnPathOf(error)
	};
	if (name === "AbortError") return {
		kind: "aborted",
		retryable: false,
		message,
		path: null
	};
	return {
		kind: "error",
		retryable: false,
		message,
		path: errorLocationPathOf(error) ?? errorOwnPathOf(error)
	};
}
// lib/types/server/version.js
const PACKAGE_NAME = "dsh-session-manager";
function readOwnVersion() {
	let directory = dirname(fileURLToPath(import.meta.url));
	for (let depth = 0; depth < 6; depth += 1) {
		try {
			const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
			if (manifest.name === PACKAGE_NAME && typeof manifest.version === "string") return manifest.version;
		} catch {}
		const parent = dirname(directory);
		if (parent === directory) break;
		directory = parent;
	}
	return "0.0.0";
}
/** Plugin package version, resolved from the nearest matching `package.json`. */
const PLUGIN_VERSION = readOwnVersion();
// lib/types/server/upgrade/metadata.js
/**
* Inspect snapshots from `sessionPersistence.list()` to classify the backend.
*
* The JSONL backend attaches a `{ kind: "jsonl", path }` location to every
* materialized session (pending, unmaterialized sessions have neither a
* location nor an event count). SQLite attaches `eventCount` and no location,
* and any non-`jsonl` location kind is unsupported. An empty store is treated
* as JSONL so a fresh installation is usable.
*
* @param snapshots - one listing from `sessionPersistence.list()`.
* @returns the backend kind and an unsupported detail, when applicable.
*/
function detectBackend(snapshots) {
	for (const snapshot of snapshots) {
		const location = snapshot.location;
		if (location !== void 0) {
			if (location.kind !== "jsonl") return {
				backend: "unsupported",
				detail: `Persistence backend location kind "${location.kind}" is not supported; session management requires the JSONL backend.`
			};
			continue;
		}
		if (snapshot.eventCount !== void 0) return {
			backend: "unsupported",
			detail: "The SQLite persistence backend does not keep per-session JSONL artifacts; format upgrade and old-generation cleanup require the JSONL backend."
		};
	}
	return {
		backend: "jsonl",
		detail: null
	};
}
/** Backend kind only; see {@link detectBackend}. */
function detectBackendKind(snapshots) {
	return detectBackend(snapshots).backend;
}
function optionalService$6(ctx, name) {
	const getter = ctx.get;
	if (typeof getter === "function") try {
		const value = getter.call(ctx, name);
		if (value !== void 0) return value;
	} catch {}
	try {
		return ctx[name];
	} catch {
		return;
	}
}
/** The registry-global archived session ids, as a fresh set. */
function readArchivedSessionIds(ctx) {
	const registry = optionalService$6(ctx, "workspaceRegistry");
	return new Set(registry?.archivedSessionIds ?? []);
}
/** Whether the session is live/resident in the host process. */
function isSessionLive(ctx, id) {
	return ctx.sessions.get(SessionId(id)) !== void 0;
}
/** Whether a live agent for the session is currently running. */
function isSessionRunning(ctx, id) {
	return optionalService$6(ctx, "agents")?.get(SessionId(id))?.status === "running";
}
/** Gather archived/live/running flags for one session. */
function readSessionRuntime(ctx, id, archivedIds) {
	return {
		archived: (archivedIds ?? readArchivedSessionIds(ctx)).has(id),
		live: isSessionLive(ctx, id),
		running: isSessionRunning(ctx, id)
	};
}
const TITLE_KEYS = ["title"];
/**
* Read a session title without any file I/O.
*
* Live sessions read the title service first and fall back to the in-memory
* `title` projection; cold sessions read only the persisted projection cache,
* accepting records written under a lower format version.
*
* @param ctx - host context.
* @param header - the session header (identity witness for the cold cache).
* @returns the title text, or `null` when unknown.
*/
function readSessionTitle(ctx, header) {
	const liveSession = ctx.sessions.get(header.id);
	if (liveSession !== void 0) {
		const titleService = optionalService$6(ctx, "sessionTitle");
		if (titleService !== void 0) try {
			const title = titleService.get(liveSession)?.title;
			if (typeof title === "string" && title.length > 0) return title;
		} catch {}
		try {
			const title = ctx.sessionProjections.getProjections(liveSession, TITLE_KEYS).values.title;
			if (typeof title === "string" && title.length > 0) return title;
		} catch {}
		return null;
	}
	try {
		const title = ctx.sessionProjections.getProjectionsFromCache(header, TITLE_KEYS, { acceptLowerFormatVersion: true })?.values.title;
		return typeof title === "string" && title.length > 0 ? title : null;
	} catch {
		return null;
	}
}
// lib/types/server/core/task-hub.js
const MAX_RECENT_PLUGIN_TASKS = 12;
const DOMAIN_PRIORITY = {
	archiveDelete: 1,
	rollback: 2,
	upgrade: 3,
	attachments: 4,
	oldGenerations: 5,
	searchIndex: 6
};
const KIND_PRIORITY = {
	attachments_clean: 0,
	attachments_scan: 1,
	oldgen_clean: 0,
	oldgen_scan: 1
};
function cloneTaskSnapshot(snapshot) {
	return {
		...snapshot,
		...snapshot.summary === void 0 ? {} : { summary: { ...snapshot.summary } }
	};
}
function cloneDbStats(stats) {
	if (stats === null) return null;
	return { ...stats };
}
function createAbortError(message = "Task cancelled") {
	const error = new Error(message);
	error.name = "AbortError";
	return error;
}
function isAbortLikeError(error) {
	if (error instanceof Error && error.name === "AbortError") return true;
	if (typeof error === "object" && error !== null) {
		if (error.code === "ABORT_ERR") return true;
	}
	return false;
}
function normalizeLocks(locks) {
	if (locks === void 0 || locks.length === 0) return [];
	const merged = /* @__PURE__ */ new Map();
	for (const lock of locks) if (merged.get(lock.resource) === "write" || lock.mode === "write") merged.set(lock.resource, "write");
	else merged.set(lock.resource, "read");
	return [...merged.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([resource, mode]) => ({
		resource,
		mode
	}));
}
function compareActiveTasks(a, b) {
	const domainDiff = DOMAIN_PRIORITY[a.domain] - DOMAIN_PRIORITY[b.domain];
	if (domainDiff !== 0) return domainDiff;
	const kindDiff = (KIND_PRIORITY[a.kind] ?? 0) - (KIND_PRIORITY[b.kind] ?? 0);
	if (kindDiff !== 0) return kindDiff;
	const aTime = a.startedAt ?? a.createdAt;
	const bTime = b.startedAt ?? b.createdAt;
	if (aTime !== bTime) return aTime - bTime;
	return a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0;
}
function compareRecentTasks(a, b) {
	const aTime = a.finishedAt ?? a.updatedAt;
	const bTime = b.finishedAt ?? b.updatedAt;
	if (aTime !== bTime) return bTime - aTime;
	return a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0;
}
/**
* Unified background task scheduler and status aggregator.
*
* Local tasks acquire shared/exclusive resource locks atomically in sorted
* order, with a FIFO barrier so a queued task cannot be starved by later
* compatible tasks. External providers are merged read-only into status.
*/
var PluginTaskHub = class {
	now;
	activeTasks = /* @__PURE__ */ new Map();
	queuedTasks = [];
	dedupeIndex = /* @__PURE__ */ new Map();
	recentTasks = [];
	heldLocks = /* @__PURE__ */ new Map();
	externalProviders = /* @__PURE__ */ new Set();
	seq = 0;
	disposed = false;
	constructor(options = {}) {
		this.now = options.now ?? (() => Date.now());
	}
	/** Register an external task provider (e.g., workspace search worker). */
	registerExternalProvider(provider) {
		this.externalProviders.add(provider);
		return () => {
			this.externalProviders.delete(provider);
		};
	}
	/** Submit a local async task governed by resource locks and optional deduplication. */
	submit(options) {
		if (this.disposed) throw new Error("PluginTaskHub has been disposed");
		if (options.dedupeKey !== void 0) {
			const existing = this.dedupeIndex.get(options.dedupeKey);
			if (existing !== void 0 && !existing.finished) return {
				task: cloneTaskSnapshot(existing.snapshot),
				reused: true,
				promise: existing.promise
			};
		}
		const now = this.now();
		this.seq += 1;
		const snapshot = {
			taskId: `${options.domain}:${options.kind}:${now.toString(36)}-${this.seq}`,
			domain: options.domain,
			kind: options.kind,
			phase: "queued",
			title: options.title,
			stage: "queued",
			scopeLabel: options.scopeLabel ?? null,
			workspaceId: options.workspaceId ?? null,
			completed: 0,
			total: Math.max(0, options.total ?? 0),
			...options.indeterminate === void 0 ? {} : { indeterminate: options.indeterminate },
			failedCount: 0,
			cancellable: options.cancellable ?? true,
			error: null,
			createdAt: now,
			startedAt: null,
			updatedAt: now,
			finishedAt: null
		};
		let resolve;
		let reject;
		const promise = new Promise((res, rej) => {
			resolve = res;
			reject = rej;
		});
		let resolveSettled;
		const settled = new Promise((res) => {
			resolveSettled = res;
		});
		const entry = {
			snapshot,
			locks: normalizeLocks(options.locks),
			dedupeKey: options.dedupeKey,
			controller: new AbortController(),
			run: options.run,
			onSummary: options.onSummary,
			onComplete: options.onComplete,
			onCancelBeforeStart: options.onCancelBeforeStart,
			onError: options.onError,
			promise,
			resolve,
			reject,
			settled,
			resolveSettled,
			started: false,
			finished: false
		};
		if (entry.dedupeKey !== void 0) this.dedupeIndex.set(entry.dedupeKey, entry);
		this.queuedTasks.push(entry);
		this.drainQueue();
		return {
			task: cloneTaskSnapshot(entry.snapshot),
			reused: false,
			promise: entry.promise
		};
	}
	/** Return a single task snapshot by id if known locally or externally. */
	getTask(taskId) {
		const active = this.activeTasks.get(taskId);
		if (active !== void 0) return cloneTaskSnapshot(active.snapshot);
		const queued = this.queuedTasks.find((t) => t.snapshot.taskId === taskId);
		if (queued !== void 0) return cloneTaskSnapshot(queued.snapshot);
		const recent = this.recentTasks.find((t) => t.taskId === taskId);
		if (recent !== void 0) return cloneTaskSnapshot(recent);
		const status = this.getStatus();
		for (const list of [
			status.activeTasks,
			status.queuedTasks,
			status.recentTasks
		]) {
			const found = list.find((t) => t.taskId === taskId);
			if (found !== void 0) return found;
		}
		return null;
	}
	/** Aggregated status across local managed tasks and external providers. */
	getStatus() {
		const active = [];
		const queued = [];
		const recent = [];
		const alerts = [];
		let searchDbStats = null;
		for (const entry of this.activeTasks.values()) active.push(cloneTaskSnapshot(entry.snapshot));
		for (const entry of this.queuedTasks) queued.push(cloneTaskSnapshot(entry.snapshot));
		for (const task of this.recentTasks) recent.push(cloneTaskSnapshot(task));
		for (const provider of this.externalProviders) {
			let state;
			try {
				state = provider.getState();
			} catch {
				continue;
			}
			for (const task of state.activeTasks) active.push(cloneTaskSnapshot(task));
			for (const task of state.queuedTasks) queued.push(cloneTaskSnapshot(task));
			for (const task of state.recentTasks) recent.push(cloneTaskSnapshot(task));
			for (const alert of state.alerts) alerts.push({ ...alert });
			if (searchDbStats === null && state.searchDbStats !== void 0 && state.searchDbStats !== null) searchDbStats = cloneDbStats(state.searchDbStats);
		}
		active.sort(compareActiveTasks);
		recent.sort(compareRecentTasks);
		return {
			activeTasks: active,
			queuedTasks: queued,
			recentTasks: recent.slice(0, 12),
			alerts,
			searchDbStats,
			updatedAt: this.now()
		};
	}
	/** Cancel a queued or running task by id (local or external). */
	async cancelTask(taskId) {
		const active = this.activeTasks.get(taskId);
		if (active !== void 0) {
			if (!active.finished && active.snapshot.phase === "running") {
				active.snapshot.phase = "cancelling";
				active.snapshot.updatedAt = this.now();
			}
			active.controller.abort(createAbortError());
			await active.settled;
			return {
				cancelled: active.snapshot.phase === "cancelled",
				task: cloneTaskSnapshot(active.snapshot)
			};
		}
		const queueIdx = this.queuedTasks.findIndex((t) => t.snapshot.taskId === taskId);
		if (queueIdx !== -1) {
			const [entry] = this.queuedTasks.splice(queueIdx, 1);
			if (entry !== void 0) {
				this.cancelQueuedEntry(entry);
				this.drainQueue();
				return {
					cancelled: true,
					task: cloneTaskSnapshot(entry.snapshot)
				};
			}
		}
		const recent = this.recentTasks.find((t) => t.taskId === taskId);
		if (recent !== void 0) return {
			cancelled: recent.phase === "cancelled",
			task: cloneTaskSnapshot(recent)
		};
		for (const provider of this.externalProviders) {
			if (provider.cancelTask === void 0) continue;
			if (provider.ownsTask !== void 0) {
				if (!provider.ownsTask(taskId)) continue;
				return await provider.cancelTask(taskId);
			}
		}
		for (const provider of this.externalProviders) {
			if (provider.cancelTask === void 0 || provider.ownsTask !== void 0) continue;
			try {
				return await provider.cancelTask(taskId);
			} catch (error) {
				if (error instanceof TaskNotFoundError) continue;
				throw error;
			}
		}
		throw new TaskNotFoundError(taskId);
	}
	/** Retry any degraded external workers and return the latest hub status. */
	async retryWorker() {
		let retried = false;
		let firstError = void 0;
		for (const provider of this.externalProviders) {
			if (provider.retryWorker === void 0) continue;
			try {
				await provider.retryWorker();
				retried = true;
			} catch (error) {
				if (firstError === void 0) firstError = error;
			}
		}
		if (!retried && firstError !== void 0) throw firstError;
		return this.getStatus();
	}
	/** Cancel all queued and active local tasks and release references. */
	async dispose() {
		if (this.disposed) return;
		this.disposed = true;
		const queued = this.queuedTasks.splice(0, this.queuedTasks.length);
		for (const entry of queued) this.cancelQueuedEntry(entry);
		const active = [...this.activeTasks.values()];
		for (const entry of active) {
			if (!entry.finished && entry.snapshot.phase === "running") {
				entry.snapshot.phase = "cancelling";
				entry.snapshot.updatedAt = this.now();
			}
			entry.controller.abort(createAbortError("PluginTaskHub disposed"));
		}
		await Promise.allSettled(active.map((entry) => entry.settled));
		this.externalProviders.clear();
		this.dedupeIndex.clear();
		this.heldLocks.clear();
	}
	lockState(resource) {
		let state = this.heldLocks.get(resource);
		if (state === void 0) {
			state = {
				readers: 0,
				writers: 0
			};
			this.heldLocks.set(resource, state);
		}
		return state;
	}
	canAcquireLocks(locks, blockedReadResources, blockedWriteResources) {
		for (const lock of locks) {
			const state = this.heldLocks.get(lock.resource);
			if (lock.mode === "read") {
				if (blockedReadResources.has(lock.resource)) return false;
				if (state !== void 0 && state.writers > 0) return false;
			} else {
				if (blockedWriteResources.has(lock.resource)) return false;
				if (state !== void 0 && (state.writers > 0 || state.readers > 0)) return false;
			}
		}
		return true;
	}
	acquireLocks(locks) {
		for (const lock of locks) {
			const state = this.lockState(lock.resource);
			if (lock.mode === "read") state.readers += 1;
			else state.writers += 1;
		}
	}
	releaseLocks(locks) {
		for (const lock of locks) {
			const state = this.heldLocks.get(lock.resource);
			if (state === void 0) continue;
			if (lock.mode === "read") state.readers = Math.max(0, state.readers - 1);
			else state.writers = Math.max(0, state.writers - 1);
			if (state.readers === 0 && state.writers === 0) this.heldLocks.delete(lock.resource);
		}
	}
	drainQueue() {
		if (this.disposed) return;
		const blockedRead = /* @__PURE__ */ new Set();
		const blockedWrite = /* @__PURE__ */ new Set();
		let index = 0;
		while (index < this.queuedTasks.length) {
			const entry = this.queuedTasks[index];
			if (this.canAcquireLocks(entry.locks, blockedRead, blockedWrite)) {
				this.queuedTasks.splice(index, 1);
				this.startEntry(entry);
				continue;
			}
			for (const lock of entry.locks) if (lock.mode === "write") {
				blockedRead.add(lock.resource);
				blockedWrite.add(lock.resource);
			} else blockedWrite.add(lock.resource);
			index += 1;
		}
	}
	startEntry(entry) {
		const now = this.now();
		entry.started = true;
		entry.snapshot.phase = "running";
		entry.snapshot.stage = entry.snapshot.stage === "queued" ? "running" : entry.snapshot.stage;
		entry.snapshot.startedAt = now;
		entry.snapshot.updatedAt = now;
		this.acquireLocks(entry.locks);
		this.activeTasks.set(entry.snapshot.taskId, entry);
		const ctx = {
			taskId: entry.snapshot.taskId,
			signal: entry.controller.signal,
			updateProgress: (patch) => {
				if (entry.finished) return;
				if (patch.stage !== void 0) entry.snapshot.stage = patch.stage;
				if (patch.scopeLabel !== void 0) entry.snapshot.scopeLabel = patch.scopeLabel;
				if (patch.workspaceId !== void 0) entry.snapshot.workspaceId = patch.workspaceId;
				if (patch.completed !== void 0) entry.snapshot.completed = Math.max(0, patch.completed);
				if (patch.total !== void 0) entry.snapshot.total = Math.max(0, patch.total);
				if (patch.indeterminate !== void 0) entry.snapshot.indeterminate = patch.indeterminate;
				if (patch.failedCount !== void 0) entry.snapshot.failedCount = Math.max(0, patch.failedCount);
				if (patch.summary !== void 0) entry.snapshot.summary = {
					...entry.snapshot.summary ?? {},
					...patch.summary
				};
				entry.snapshot.updatedAt = this.now();
			}
		};
		(async () => {
			let result;
			let succeeded = false;
			let thrown = void 0;
			try {
				if (entry.controller.signal.aborted) throw createAbortError();
				result = await entry.run(ctx);
				succeeded = true;
			} catch (error) {
				thrown = error;
			}
			const finishedAt = this.now();
			entry.finished = true;
			entry.snapshot.finishedAt = finishedAt;
			entry.snapshot.updatedAt = finishedAt;
			this.activeTasks.delete(entry.snapshot.taskId);
			this.releaseLocks(entry.locks);
			if (entry.dedupeKey !== void 0 && this.dedupeIndex.get(entry.dedupeKey) === entry) this.dedupeIndex.delete(entry.dedupeKey);
			if (succeeded && !entry.controller.signal.aborted) {
				entry.snapshot.phase = "completed";
				entry.snapshot.error = null;
				if (entry.onSummary !== void 0) try {
					const extra = entry.onSummary(result);
					if (extra !== void 0) entry.snapshot.summary = {
						...entry.snapshot.summary ?? {},
						...extra
					};
				} catch {}
				if (entry.onComplete !== void 0) try {
					entry.onComplete(result, ctx);
				} catch {}
				this.recordRecent(entry.snapshot);
				entry.resolve(result);
			} else if (entry.controller.signal.aborted || isAbortLikeError(thrown)) {
				entry.snapshot.phase = "cancelled";
				entry.snapshot.error = null;
				if (entry.onError !== void 0) try {
					entry.onError(thrown ?? createAbortError(), true);
				} catch {}
				this.recordRecent(entry.snapshot);
				entry.reject(thrown ?? createAbortError());
			} else {
				entry.snapshot.phase = "failed";
				entry.snapshot.error = errorMessage(thrown);
				if (entry.onError !== void 0) try {
					entry.onError(thrown, false);
				} catch {}
				this.recordRecent(entry.snapshot);
				entry.reject(thrown);
			}
			entry.resolveSettled();
			this.drainQueue();
		})();
	}
	cancelQueuedEntry(entry) {
		const now = this.now();
		entry.finished = true;
		entry.controller.abort(createAbortError());
		entry.snapshot.phase = "cancelled";
		entry.snapshot.stage = "cancelled";
		entry.snapshot.error = null;
		entry.snapshot.updatedAt = now;
		entry.snapshot.finishedAt = now;
		if (entry.dedupeKey !== void 0 && this.dedupeIndex.get(entry.dedupeKey) === entry) this.dedupeIndex.delete(entry.dedupeKey);
		if (entry.onCancelBeforeStart !== void 0) try {
			entry.onCancelBeforeStart();
		} catch {}
		this.recordRecent(entry.snapshot);
		entry.reject(createAbortError());
		entry.resolveSettled();
	}
	recordRecent(snapshot) {
		this.recentTasks.unshift(cloneTaskSnapshot(snapshot));
		if (this.recentTasks.length > 12) this.recentTasks.length = 12;
	}
};
function isAbortError(error) {
	return isAbortLikeError(error);
}
// lib/types/server/routes.js
/** Symbol tag used to identify `dsh-session-manager/query` on `ctx.sessionQuery`. */
const WORKSPACE_SEARCH_ENGINE_TAG = Symbol.for("dsh-session-manager.workspace-search-engine");
/** Detect whether `ctx.sessionQuery` is our mounted workspace search engine. */
function getWorkspaceSearchController(ctx) {
	let candidate;
	const getter = ctx.get;
	if (typeof getter === "function") try {
		candidate = getter.call(ctx, "sessionQuery");
	} catch {}
	if (candidate === void 0) try {
		candidate = ctx.sessionQuery;
	} catch {}
	if (typeof candidate === "object" && candidate !== null && candidate[WORKSPACE_SEARCH_ENGINE_TAG] === true) return candidate;
}
function json(data, status = 200) {
	return new Response(JSON.stringify(data), {
		status,
		headers: {
			"content-type": "application/json; charset=utf-8",
			"cache-control": "no-store"
		}
	});
}
function errorResponse(code, error, status, details) {
	return json(details === void 0 ? {
		ok: false,
		code,
		error
	} : {
		ok: false,
		code,
		error,
		details
	}, status);
}
/** Map thrown domain errors onto stable HTTP status codes and API error envelopes. */
function errorResponseFromUnknown(error) {
	if (error instanceof SessionManagerError) switch (error.code) {
		case "unsupported_backend": return errorResponse(error.code, error.message, 400, error.details);
		case "job_already_running": return errorResponse(error.code, error.message, 409, error.details);
		case "delete_in_progress": return errorResponse(error.code, error.message, 409, error.details);
		case "attachment_cleanup_in_progress": return errorResponse(error.code, error.message, 409, error.details);
		case "rollback_in_progress": return errorResponse(error.code, error.message, 409, error.details);
		case "rollback_unsupported_session": return errorResponse(error.code, error.message, 400, error.details);
		case "rollback_invalid_cut": return errorResponse(error.code, error.message, 400, error.details);
		case "rollback_inherited_prefix": return errorResponse(error.code, error.message, 400, error.details);
		case "rollback_plan_stale": return errorResponse(error.code, error.message, 409, error.details);
		case "conflict": return errorResponse(error.code, error.message, 409, error.details);
		case "invalid_request": return errorResponse(error.code, error.message, 400, error.details);
		case "session_not_found": return errorResponse(error.code, error.message, 404, error.details);
		case "session_not_archived": return errorResponse(error.code, error.message, 400, error.details);
		case "session_active": return errorResponse(error.code, error.message, 409, error.details);
		case "confirmation_required": return errorResponse(error.code, error.message, 409, error.details);
		case "unreadable_sessions": return errorResponse(error.code, error.message, 409, error.details);
		case "attachment_not_found": return errorResponse(error.code, error.message, 404, error.details);
		case "search_engine_unavailable": return errorResponse(error.code, error.message, 503, error.details);
		case "workspace_index_disabled": return errorResponse(error.code, error.message, 409, error.details);
		case "task_not_found": return errorResponse(error.code, error.message, 404, error.details);
		case "worker_degraded": return errorResponse(error.code, error.message, 503, error.details);
		case "invalid_query": return errorResponse(error.code, error.message, 400, error.details);
		case "stale_cursor": return errorResponse(error.code, error.message, 409, error.details);
		case "workspace_not_found": return errorResponse(error.code, error.message, 404, error.details);
	}
	const queryCode = typeof error === "object" && error !== null && typeof error.code === "string" && error.code.startsWith("SESSION_QUERY_") ? error.code : void 0;
	if (queryCode !== void 0) {
		const message = errorMessage(error);
		switch (queryCode) {
			case "SESSION_QUERY_INVALID_QUERY": return errorResponse("invalid_query", message, 400);
			case "SESSION_QUERY_INVALID_LIMIT":
			case "SESSION_QUERY_INVALID_FILTER":
			case "SESSION_QUERY_INVALID_CURSOR": return errorResponse("invalid_request", message, 400);
			case "SESSION_QUERY_STALE_CURSOR": return errorResponse("stale_cursor", message, 409);
			case "SESSION_QUERY_SESSION_NOT_FOUND": return errorResponse("session_not_found", message, 404);
			case "SESSION_QUERY_SEARCH_DISABLED": return errorResponse("search_engine_unavailable", message, 503);
		}
	}
	const message = errorMessage(error);
	if (classifyUpgradeError(error).kind === "not_found") return errorResponse("session_not_found", message, 404);
	return errorResponse("internal_error", message, 500);
}
function route(handler) {
	return async (request) => {
		try {
			return await handler(request);
		} catch (error) {
			return errorResponseFromUnknown(error);
		}
	};
}
function defineRoute(endpoint, handler) {
	return {
		path: API_ENDPOINTS[endpoint],
		methods: [API_METHODS[endpoint]],
		requestBody: "buffered",
		fetch: route(handler)
	};
}
function defineMethodRoute(path, handlers) {
	return {
		path,
		methods: Object.keys(handlers),
		requestBody: "buffered",
		fetch: route(async (request) => {
			const handler = handlers[request.method.toUpperCase()];
			if (handler === void 0) return errorResponse("invalid_request", `Unsupported method: ${request.method}.`, 405);
			return handler(request);
		})
	};
}
/** Read and validate a request body as a plain JSON object, defaulting empty bodies to `{}`. */
async function parseJsonObjectBody(request) {
	let raw;
	try {
		raw = await request.text();
	} catch (error) {
		return {
			ok: false,
			response: errorResponse("invalid_request", `Failed to read request body: ${errorMessage(error)}`, 400)
		};
	}
	if (raw.trim() === "") return {
		ok: true,
		body: {}
	};
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return {
			ok: false,
			response: errorResponse("invalid_request", "Request body must be valid JSON.", 400)
		};
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {
		ok: false,
		response: errorResponse("invalid_request", "Request body must be a JSON object.", 400)
	};
	return {
		ok: true,
		body: parsed
	};
}
function parseSessionIdsField(body) {
	if (!("sessionIds" in body) || body.sessionIds === void 0) return {
		ok: true,
		sessionIds: void 0
	};
	const value = body.sessionIds;
	if (!Array.isArray(value)) return {
		ok: false,
		response: errorResponse("invalid_request", "sessionIds must be an array of non-empty strings.", 400)
	};
	const sessionIds = [];
	for (const item of value) {
		if (typeof item !== "string" || item.trim().length === 0) return {
			ok: false,
			response: errorResponse("invalid_request", "sessionIds must be an array of non-empty strings.", 400)
		};
		sessionIds.push(item);
	}
	return {
		ok: true,
		sessionIds
	};
}
function parseRequiredSessionIds(body) {
	if (!("sessionIds" in body) || body.sessionIds === void 0) return {
		ok: false,
		response: errorResponse("invalid_request", "sessionIds must be a non-empty array of non-empty strings.", 400)
	};
	const value = body.sessionIds;
	if (!Array.isArray(value) || value.length === 0) return {
		ok: false,
		response: errorResponse("invalid_request", "sessionIds must be a non-empty array of non-empty strings.", 400)
	};
	const sessionIds = [];
	for (const item of value) {
		if (typeof item !== "string" || item.trim().length === 0) return {
			ok: false,
			response: errorResponse("invalid_request", "sessionIds must be a non-empty array of non-empty strings.", 400)
		};
		sessionIds.push(item);
	}
	return {
		ok: true,
		sessionIds
	};
}
function parseOptionalStringArrayField(body, field) {
	if (!(field in body) || body[field] === void 0) return {
		ok: true,
		value: void 0
	};
	const value = body[field];
	if (!Array.isArray(value)) return {
		ok: false,
		response: errorResponse("invalid_request", `${field} must be an array of non-empty strings.`, 400)
	};
	const items = [];
	for (const item of value) {
		if (typeof item !== "string" || item.trim().length === 0) return {
			ok: false,
			response: errorResponse("invalid_request", `${field} must be an array of non-empty strings.`, 400)
		};
		items.push(item);
	}
	return {
		ok: true,
		value: items
	};
}
function parseAttachmentIdsField(body) {
	const value = body.attachmentIds;
	if (!Array.isArray(value) || value.length === 0) return {
		ok: false,
		response: errorResponse("invalid_request", "attachmentIds must be a non-empty array of non-empty strings.", 400)
	};
	const ids = [];
	for (const item of value) {
		if (typeof item !== "string" || item.trim().length === 0) return {
			ok: false,
			response: errorResponse("invalid_request", "attachmentIds must be a non-empty array of non-empty strings.", 400)
		};
		ids.push(item);
	}
	return {
		ok: true,
		value: ids
	};
}
function parseOptionalGraceMinutesQuery(request) {
	const raw = new URL(request.url).searchParams.get("graceMinutes");
	if (raw === null || raw.trim() === "") return {
		ok: true,
		value: void 0
	};
	const value = Number(raw);
	if (!Number.isFinite(value) || value < 0) return {
		ok: false,
		response: errorResponse("invalid_request", "graceMinutes must be a non-negative finite number.", 400)
	};
	return {
		ok: true,
		value
	};
}
function parseOptionalGraceMinutesBody(body) {
	if (!("graceMinutes" in body) || body.graceMinutes === void 0) return {
		ok: true,
		value: void 0
	};
	const value = body.graceMinutes;
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return {
		ok: false,
		response: errorResponse("invalid_request", "graceMinutes must be a non-negative finite number.", 400)
	};
	return {
		ok: true,
		value
	};
}
function parseOptionalBooleanField(body, field) {
	if (!(field in body) || body[field] === void 0) return {
		ok: true,
		value: void 0
	};
	const value = body[field];
	if (typeof value !== "boolean") return {
		ok: false,
		response: errorResponse("invalid_request", `${field} must be a boolean.`, 400)
	};
	return {
		ok: true,
		value
	};
}
function parseRewindDecisionsField(body) {
	if (!("rewindDecisions" in body) || body.rewindDecisions === void 0) return {
		ok: true,
		value: void 0
	};
	const value = body.rewindDecisions;
	if (typeof value !== "object" || value === null || Array.isArray(value)) return {
		ok: false,
		response: errorResponse("invalid_request", "rewindDecisions must be an object mapping session ids to \"keep\" or \"delete\".", 400)
	};
	const decisions = {};
	for (const [key, decision] of Object.entries(value)) {
		if (key.trim().length === 0 || decision !== "keep" && decision !== "delete") return {
			ok: false,
			response: errorResponse("invalid_request", "rewindDecisions must be an object mapping session ids to \"keep\" or \"delete\".", 400)
		};
		decisions[key] = decision;
	}
	return {
		ok: true,
		value: decisions
	};
}
function getConnection(ctx) {
	const getter = ctx.get;
	if (typeof getter === "function") try {
		const value = getter.call(ctx, "connection");
		if (value !== void 0) return value;
	} catch {}
	try {
		return ctx.connection;
	} catch {
		return;
	}
}
function warn(ctx, message) {
	try {
		ctx.logger?.warn?.(message);
	} catch {}
}
async function buildStatus(ctx, upgrade, attachments, hasRollback, version, signal) {
	const { backend, detail } = detectBackend(await ctx.sessionPersistence.list({ signal }));
	const supported = backend === "jsonl";
	const capabilities = {
		upgrade: supported,
		oldGenerationsCleanup: supported,
		archiveDelete: supported,
		attachmentCleanup: attachments.isSupported(),
		rollback: hasRollback && supported,
		workspaceSearch: getWorkspaceSearchController(ctx) !== void 0
	};
	return {
		pluginId: PLUGIN_ID,
		version,
		backend,
		backendDetail: detail,
		capabilities,
		upgradeJob: upgrade.getJobSummary()
	};
}
/**
* Register every session-manager endpoint on `connection.fetch`.
*
* Returns nothing: the async route disposers are owned by a single
* `ctx.effect`, so unloading the plugin fiber removes every route.
*/
function registerRoutes(ctx, options) {
	const connection = getConnection(ctx);
	if (connection === void 0) {
		warn(ctx, "session-manager: the connection service is unavailable, so /api/session-manager routes were not registered");
		return;
	}
	const disposers = [];
	const register = (fetchRoute) => {
		disposers.push(connection.fetch.register(fetchRoute));
	};
	const version = options.version ?? PLUGIN_VERSION;
	const ownsTaskHub = options.taskHub === void 0;
	const taskHub = options.taskHub ?? new PluginTaskHub();
	if (ownsTaskHub) taskHub.registerExternalProvider(createSearchTaskProvider(ctx));
	const parseCachedMode = (request) => {
		const raw = new URL(request.url).searchParams.get("cached");
		if (raw === "only") return "only";
		if (raw === "1" || raw === "true") return "prefer";
		return "none";
	};
	register(defineRoute("getStatus", async (request) => {
		return json({
			ok: true,
			data: await buildStatus(ctx, options.upgrade, options.attachments, options.rollback !== void 0, version, request.signal)
		});
	}));
	register(defineRoute("scanUpgrade", async (request) => {
		return json({
			ok: true,
			data: await options.upgrade.scanUpgrade(request.signal)
		});
	}));
	register(defineRoute("startUpgrade", async (request) => {
		const parsed = await parseJsonObjectBody(request);
		if (!parsed.ok) return parsed.response;
		const ids = parseSessionIdsField(parsed.body);
		if (!ids.ok) return ids.response;
		const body = ids.sessionIds === void 0 ? {} : { sessionIds: ids.sessionIds };
		return json({
			ok: true,
			data: await options.upgrade.startUpgrade(body)
		});
	}));
	register(defineRoute("getUpgradeJob", async () => {
		return json({
			ok: true,
			data: options.upgrade.getJob()
		});
	}));
	register(defineRoute("cancelUpgrade", async (request) => {
		const parsed = await parseJsonObjectBody(request);
		if (!parsed.ok) return parsed.response;
		return json({
			ok: true,
			data: await options.upgrade.cancelUpgrade()
		});
	}));
	register(defineRoute("scanOldGenerations", async (request) => {
		const cachedMode = parseCachedMode(request);
		if (cachedMode !== "none") {
			const hit = options.oldGenerations.getCachedScan();
			if (hit !== null) return json({
				ok: true,
				data: hit
			});
			if (cachedMode === "only") return json({
				ok: true,
				data: null
			});
		}
		return json({
			ok: true,
			data: await options.oldGenerations.scanOldGenerations(request.signal)
		});
	}));
	register(defineRoute("startOldGenerationsScan", async (request) => {
		const parsed = await parseJsonObjectBody(request);
		if (!parsed.ok) return parsed.response;
		const force = parseOptionalBooleanField(parsed.body, "force");
		if (!force.ok) return force.response;
		return json({
			ok: true,
			data: options.oldGenerations.startBackgroundScan(taskHub, force.value === void 0 ? {} : { force: force.value })
		});
	}));
	register(defineRoute("cleanOldGenerations", async (request) => {
		const parsed = await parseJsonObjectBody(request);
		if (!parsed.ok) return parsed.response;
		const ids = parseSessionIdsField(parsed.body);
		if (!ids.ok) return ids.response;
		const body = ids.sessionIds === void 0 ? {} : { sessionIds: ids.sessionIds };
		return json({
			ok: true,
			data: await options.oldGenerations.cleanOldGenerations(body, request.signal, taskHub)
		});
	}));
	register(defineRoute("listArchived", async (request) => {
		return json({
			ok: true,
			data: await options.archiveDelete.listArchived(request.signal)
		});
	}));
	register(defineRoute("unarchiveArchived", async (request) => {
		const parsed = await parseJsonObjectBody(request);
		if (!parsed.ok) return parsed.response;
		const ids = parseRequiredSessionIds(parsed.body);
		if (!ids.ok) return ids.response;
		return json({
			ok: true,
			data: await options.archiveDelete.unarchiveSessions({ sessionIds: ids.sessionIds }, request.signal)
		});
	}));
	register(defineRoute("inspectDelete", async (request) => {
		const parsed = await parseJsonObjectBody(request);
		if (!parsed.ok) return parsed.response;
		const ids = parseRequiredSessionIds(parsed.body);
		if (!ids.ok) return ids.response;
		const rewind = parseOptionalStringArrayField(parsed.body, "deleteRewindIds");
		if (!rewind.ok) return rewind.response;
		const body = {
			sessionIds: ids.sessionIds,
			...rewind.value === void 0 ? {} : { deleteRewindIds: rewind.value }
		};
		return json({
			ok: true,
			data: await options.archiveDelete.inspectDelete(body, request.signal)
		});
	}));
	register(defineRoute("executeDelete", async (request) => {
		const parsed = await parseJsonObjectBody(request);
		if (!parsed.ok) return parsed.response;
		const ids = parseRequiredSessionIds(parsed.body);
		if (!ids.ok) return ids.response;
		const rewindDecisions = parseRewindDecisionsField(parsed.body);
		if (!rewindDecisions.ok) return rewindDecisions.response;
		const scheduleIds = parseOptionalStringArrayField(parsed.body, "deleteScheduleIds");
		if (!scheduleIds.ok) return scheduleIds.response;
		const body = {
			sessionIds: ids.sessionIds,
			...rewindDecisions.value === void 0 ? {} : { rewindDecisions: rewindDecisions.value },
			...scheduleIds.value === void 0 ? {} : { deleteScheduleIds: scheduleIds.value }
		};
		return json({
			ok: true,
			data: await options.archiveDelete.executeDelete(body, request.signal, taskHub)
		});
	}));
	const parseRollbackBase = (body) => {
		const sessionId = body.sessionId;
		if (typeof sessionId !== "string" || sessionId.trim().length === 0) return {
			ok: false,
			response: errorResponse("invalid_request", "sessionId must be a non-empty string.", 400)
		};
		const cutSeq = body.cutSeq;
		if (typeof cutSeq !== "number" || !Number.isSafeInteger(cutSeq) || cutSeq < 0) return {
			ok: false,
			response: errorResponse("invalid_request", "cutSeq must be a non-negative safe integer.", 400)
		};
		let messageId;
		if ("messageId" in body && body.messageId !== void 0) {
			if (typeof body.messageId !== "string" || body.messageId.length === 0) return {
				ok: false,
				response: errorResponse("invalid_request", "messageId must be a non-empty string when provided.", 400)
			};
			messageId = body.messageId;
		}
		return {
			ok: true,
			value: {
				sessionId,
				cutSeq,
				...messageId === void 0 ? {} : { messageId }
			}
		};
	};
	register(defineRoute("rollbackInspect", async (request) => {
		if (options.rollback === void 0) return errorResponse("not_implemented", "Rollback service is not mounted on this host.", 501);
		const parsed = await parseJsonObjectBody(request);
		if (!parsed.ok) return parsed.response;
		const base = parseRollbackBase(parsed.body);
		if (!base.ok) return base.response;
		return json({
			ok: true,
			data: await options.rollback.inspect(base.value, request.signal)
		});
	}));
	register(defineRoute("rollbackExecute", async (request) => {
		if (options.rollback === void 0) return errorResponse("not_implemented", "Rollback service is not mounted on this host.", 501);
		const parsed = await parseJsonObjectBody(request);
		if (!parsed.ok) return parsed.response;
		const base = parseRollbackBase(parsed.body);
		if (!base.ok) return base.response;
		let expectedPlanHash;
		if ("expectedPlanHash" in parsed.body && parsed.body.expectedPlanHash !== void 0) {
			if (typeof parsed.body.expectedPlanHash !== "string" || parsed.body.expectedPlanHash.length === 0) return errorResponse("invalid_request", "expectedPlanHash must be a non-empty string when provided.", 400);
			expectedPlanHash = parsed.body.expectedPlanHash;
		}
		let expectedEventCount;
		if ("expectedEventCount" in parsed.body && parsed.body.expectedEventCount !== void 0) {
			const count = parsed.body.expectedEventCount;
			if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) return errorResponse("invalid_request", "expectedEventCount must be a non-negative safe integer when provided.", 400);
			expectedEventCount = count;
		}
		const body = {
			...base.value,
			...expectedPlanHash === void 0 ? {} : { expectedPlanHash },
			...expectedEventCount === void 0 ? {} : { expectedEventCount }
		};
		return json({
			ok: true,
			data: await options.rollback.execute(body, request.signal, taskHub)
		});
	}));
	register(defineRoute("scanAttachments", async (request) => {
		const grace = parseOptionalGraceMinutesQuery(request);
		if (!grace.ok) return grace.response;
		const cachedMode = parseCachedMode(request);
		if (cachedMode !== "none") {
			const hit = options.attachments.getCachedScan(grace.value);
			if (hit !== null) return json({
				ok: true,
				data: hit
			});
			if (cachedMode === "only") return json({
				ok: true,
				data: null
			});
		}
		return json({
			ok: true,
			data: await options.attachments.scanAttachments({
				...grace.value === void 0 ? {} : { graceMinutes: grace.value },
				signal: request.signal
			})
		});
	}));
	register(defineRoute("startAttachmentsScan", async (request) => {
		const parsed = await parseJsonObjectBody(request);
		if (!parsed.ok) return parsed.response;
		const grace = parseOptionalGraceMinutesBody(parsed.body);
		if (!grace.ok) return grace.response;
		const force = parseOptionalBooleanField(parsed.body, "force");
		if (!force.ok) return force.response;
		return json({
			ok: true,
			data: options.attachments.startBackgroundScan(taskHub, {
				...grace.value === void 0 ? {} : { graceMinutes: grace.value },
				...force.value === void 0 ? {} : { force: force.value }
			})
		});
	}));
	register(defineRoute("cleanAttachments", async (request) => {
		const parsed = await parseJsonObjectBody(request);
		if (!parsed.ok) return parsed.response;
		const ids = parseAttachmentIdsField(parsed.body);
		if (!ids.ok) return ids.response;
		const grace = parseOptionalGraceMinutesBody(parsed.body);
		if (!grace.ok) return grace.response;
		const allowUnreadable = parseOptionalBooleanField(parsed.body, "allowUnreadableSessions");
		if (!allowUnreadable.ok) return allowUnreadable.response;
		const body = {
			attachmentIds: ids.value,
			...grace.value === void 0 ? {} : { graceMinutes: grace.value },
			...allowUnreadable.value === void 0 ? {} : { allowUnreadableSessions: allowUnreadable.value }
		};
		return json({
			ok: true,
			data: await options.attachments.cleanAttachments(body, request.signal, taskHub)
		});
	}));
	register(defineRoute("previewAttachment", async (request) => {
		const id = new URL(request.url).searchParams.get("id") ?? "";
		const preview = await options.attachments.readPreview(id, request.signal);
		const body = new Uint8Array(preview.bytes.byteLength);
		body.set(preview.bytes);
		return new Response(body, {
			status: 200,
			headers: {
				"content-type": preview.mediaType,
				"x-content-type-options": "nosniff",
				"cache-control": "private, max-age=300"
			}
		});
	}));
	register(defineRoute("getSearchIndexStatus", async (request) => {
		const controller = getWorkspaceSearchController(ctx);
		if (controller === void 0) return json({
			ok: true,
			data: {
				available: false,
				unavailableReason: (() => {
					const getter = ctx.get;
					if (typeof getter === "function") try {
						if (getter.call(ctx, "sessionQuery") !== void 0) return true;
					} catch {}
					try {
						return ctx.sessionQuery !== void 0;
					} catch {
						return false;
					}
				})() ? "Mounted ctx.sessionQuery is not dsh-session-manager/query; enable the session-manager-query plugin to manage workspace search indexes." : "Workspace search engine (dsh-session-manager/query) is not mounted on this host.",
				dbPath: null,
				dbSizeBytes: 0,
				dbStats: createUnavailableDbStats(),
				workerStatus: createStoppedWorkerStatus(),
				enabledWorkspaceCount: 0,
				totalIndexedSessions: 0,
				workspaces: []
			}
		});
		return json({
			ok: true,
			data: await controller.getIndexStatus(request.signal)
		});
	}));
	register(defineRoute("getTasks", async () => {
		return json({
			ok: true,
			data: taskHub.getStatus()
		});
	}));
	register(defineRoute("cancelTask", async (request) => {
		const parsed = await parseJsonObjectBody(request);
		if (!parsed.ok) return parsed.response;
		const taskId = parseRequiredNonEmptyString(parsed.body, "taskId");
		if (!taskId.ok) return taskId.response;
		return json({
			ok: true,
			data: await taskHub.cancelTask(taskId.value)
		});
	}));
	register(defineRoute("retryTasksWorker", async () => {
		return json({
			ok: true,
			data: await taskHub.retryWorker()
		});
	}));
	register(defineRoute("updateWorkspaceIndex", async (request) => {
		const controller = requireSearchController(ctx);
		const parsed = await parseJsonObjectBody(request);
		if (!parsed.ok) return parsed.response;
		const workspaceId = parseRequiredNonEmptyString(parsed.body, "workspaceId");
		if (!workspaceId.ok) return workspaceId.response;
		const enabled = parseOptionalBooleanField(parsed.body, "enabled");
		if (!enabled.ok) return enabled.response;
		const includeToolResult = parseOptionalBooleanField(parsed.body, "includeToolResult");
		if (!includeToolResult.ok) return includeToolResult.response;
		const clearIndex = parseOptionalBooleanField(parsed.body, "clearIndex");
		if (!clearIndex.ok) return clearIndex.response;
		const body = {
			workspaceId: workspaceId.value,
			...enabled.value === void 0 ? {} : { enabled: enabled.value },
			...includeToolResult.value === void 0 ? {} : { includeToolResult: includeToolResult.value },
			...clearIndex.value === void 0 ? {} : { clearIndex: clearIndex.value }
		};
		return json({
			ok: true,
			data: await controller.updateWorkspaceConfig(body)
		});
	}));
	register(defineRoute("rebuildWorkspaceIndex", async (request) => {
		const controller = requireSearchController(ctx);
		const parsed = await parseJsonObjectBody(request);
		if (!parsed.ok) return parsed.response;
		const workspaceId = parseRequiredNonEmptyString(parsed.body, "workspaceId");
		if (!workspaceId.ok) return workspaceId.response;
		return json({
			ok: true,
			data: await controller.rebuildWorkspace(workspaceId.value)
		});
	}));
	register(defineRoute("clearWorkspaceIndex", async (request) => {
		const controller = requireSearchController(ctx);
		const parsed = await parseJsonObjectBody(request);
		if (!parsed.ok) return parsed.response;
		const workspaceId = parseRequiredNonEmptyString(parsed.body, "workspaceId");
		if (!workspaceId.ok) return workspaceId.response;
		return json({
			ok: true,
			data: await controller.clearWorkspace(workspaceId.value)
		});
	}));
	register(defineRoute("cancelWorkspaceIndex", async (request) => {
		const controller = requireSearchController(ctx);
		const parsed = await parseJsonObjectBody(request);
		if (!parsed.ok) return parsed.response;
		const workspaceId = parseOptionalNonEmptyStringField(parsed.body, "workspaceId");
		if (!workspaceId.ok) return workspaceId.response;
		const taskId = parseOptionalNonEmptyStringField(parsed.body, "taskId");
		if (!taskId.ok) return taskId.response;
		if (workspaceId.value === void 0 && taskId.value === void 0) return errorResponse("invalid_request", "Either workspaceId or taskId must be provided.", 400);
		if (taskId.value !== void 0) {
			const task = await controller.cancelTask(taskId.value);
			let workspace = null;
			if (task.workspaceId !== null) try {
				workspace = (await controller.getIndexStatus(request.signal)).workspaces.find((w) => w.workspaceId === task.workspaceId) ?? null;
			} catch {}
			return json({
				ok: true,
				data: {
					cancelled: task.phase === "cancelled",
					task,
					workspace
				}
			});
		}
		const workspace = await controller.cancelWorkspace(workspaceId.value);
		return json({
			ok: true,
			data: {
				cancelled: true,
				task: workspace.activeTask ?? null,
				workspace
			}
		});
	}));
	register(defineRoute("compactSearchIndex", async (request) => {
		const controller = requireSearchController(ctx);
		const parsed = await parseJsonObjectBody(request);
		if (!parsed.ok) return parsed.response;
		const forceFullVacuum = parseOptionalBooleanField(parsed.body, "forceFullVacuum");
		if (!forceFullVacuum.ok) return forceFullVacuum.response;
		const body = forceFullVacuum.value === void 0 ? {} : { forceFullVacuum: forceFullVacuum.value };
		return json({
			ok: true,
			data: await controller.compactIndex(body)
		});
	}));
	register(defineRoute("searchSessions", async (request) => {
		const controller = requireSearchController(ctx);
		const parsed = await parseJsonObjectBody(request);
		if (!parsed.ok) return parsed.response;
		const query = parseRequiredString(parsed.body, "query");
		if (!query.ok) return query.response;
		const workspaceIds = parseOptionalStringArrayField(parsed.body, "workspaceIds");
		if (!workspaceIds.ok) return workspaceIds.response;
		if (workspaceIds.value !== void 0 && workspaceIds.value.length > 100) return errorResponse("invalid_request", "workspaceIds must contain at most 100 items.", 400);
		const eventTypes = parseOptionalStringArrayField(parsed.body, "eventTypes");
		if (!eventTypes.ok) return eventTypes.response;
		if (eventTypes.value !== void 0 && eventTypes.value.length > 32) return errorResponse("invalid_request", "eventTypes must contain at most 32 items.", 400);
		const surfaces = parseOptionalSurfacesField(parsed.body);
		if (!surfaces.ok) return surfaces.response;
		if (surfaces.value !== void 0 && surfaces.value.length > 3) return errorResponse("invalid_request", "surfaces must contain at most 3 items.", 400);
		const origins = parseOptionalOriginsField(parsed.body);
		if (!origins.ok) return origins.response;
		if (origins.value !== void 0 && origins.value.length > 16) return errorResponse("invalid_request", "origins must contain at most 16 items.", 400);
		const limit = parseOptionalNumberField(parsed.body, "limit");
		if (!limit.ok) return limit.response;
		const matchesPerSession = parseOptionalNumberField(parsed.body, "matchesPerSession");
		if (!matchesPerSession.ok) return matchesPerSession.response;
		if (matchesPerSession.value !== void 0 && (!Number.isInteger(matchesPerSession.value) || matchesPerSession.value < 1 || matchesPerSession.value > 10)) return errorResponse("invalid_request", `matchesPerSession must be an integer between 1 and 10.`, 400);
		const cursor = parseOptionalStringField(parsed.body, "cursor");
		if (!cursor.ok) return cursor.response;
		const body = {
			query: query.value,
			...workspaceIds.value === void 0 ? {} : { workspaceIds: workspaceIds.value },
			...eventTypes.value === void 0 ? {} : { eventTypes: eventTypes.value },
			...surfaces.value === void 0 ? {} : { surfaces: surfaces.value },
			...origins.value === void 0 ? {} : { origins: origins.value },
			...limit.value === void 0 ? {} : { limit: limit.value },
			...matchesPerSession.value === void 0 ? {} : { matchesPerSession: matchesPerSession.value },
			...cursor.value === void 0 ? {} : { cursor: cursor.value }
		};
		return json({
			ok: true,
			data: await controller.searchSessionsAdvanced(body, { signal: request.signal })
		});
	}));
	register(defineRoute("searchEvents", async (request) => {
		const controller = requireSearchController(ctx);
		const parsed = await parseJsonObjectBody(request);
		if (!parsed.ok) return parsed.response;
		const sessionId = parseRequiredNonEmptyString(parsed.body, "sessionId");
		if (!sessionId.ok) return sessionId.response;
		const query = parseRequiredString(parsed.body, "query");
		if (!query.ok) return query.response;
		const eventTypes = parseOptionalStringArrayField(parsed.body, "eventTypes");
		if (!eventTypes.ok) return eventTypes.response;
		if (eventTypes.value !== void 0 && eventTypes.value.length > 32) return errorResponse("invalid_request", "eventTypes must contain at most 32 items.", 400);
		const surfaces = parseOptionalSurfacesField(parsed.body);
		if (!surfaces.ok) return surfaces.response;
		if (surfaces.value !== void 0 && surfaces.value.length > 3) return errorResponse("invalid_request", "surfaces must contain at most 3 items.", 400);
		const limit = parseOptionalNumberField(parsed.body, "limit");
		if (!limit.ok) return limit.response;
		const seqFrom = parseOptionalNumberField(parsed.body, "seqFrom");
		if (!seqFrom.ok) return seqFrom.response;
		if (seqFrom.value !== void 0 && (!Number.isSafeInteger(seqFrom.value) || seqFrom.value < 0)) return errorResponse("invalid_request", "seqFrom must be a non-negative safe integer.", 400);
		const seqTo = parseOptionalNumberField(parsed.body, "seqTo");
		if (!seqTo.ok) return seqTo.response;
		if (seqTo.value !== void 0 && (!Number.isSafeInteger(seqTo.value) || seqTo.value < 0)) return errorResponse("invalid_request", "seqTo must be a non-negative safe integer.", 400);
		const cursor = parseOptionalStringField(parsed.body, "cursor");
		if (!cursor.ok) return cursor.response;
		const body = {
			sessionId: sessionId.value,
			query: query.value,
			...eventTypes.value === void 0 ? {} : { eventTypes: eventTypes.value },
			...surfaces.value === void 0 ? {} : { surfaces: surfaces.value },
			...seqFrom.value === void 0 ? {} : { seqFrom: seqFrom.value },
			...seqTo.value === void 0 ? {} : { seqTo: seqTo.value },
			...limit.value === void 0 ? {} : { limit: limit.value },
			...cursor.value === void 0 ? {} : { cursor: cursor.value }
		};
		return json({
			ok: true,
			data: await controller.searchSessionEventsAdvanced(body, { signal: request.signal })
		});
	}));
	register(defineMethodRoute(API_ENDPOINTS.getSearchToolPolicy, {
		GET: async () => {
			return json({
				ok: true,
				data: requireSearchToolsManager(options.searchTools).getPolicyStatus()
			});
		},
		POST: async (request) => {
			const searchTools = requireSearchToolsManager(options.searchTools);
			const parsed = await parseJsonObjectBody(request);
			if (!parsed.ok) return parsed.response;
			const body = parsed.body;
			const update = {};
			if (body.global !== void 0) {
				if (typeof body.global !== "object" || body.global === null || Array.isArray(body.global)) return errorResponse("invalid_request", "global must be an object.", 400);
				const g = body.global;
				const toolsEnabled = parseOptionalBooleanField(g, "toolsEnabled");
				if (!toolsEnabled.ok) return toolsEnabled.response;
				const onlyIndexedWorkspaces = parseOptionalBooleanField(g, "onlyIndexedWorkspaces");
				if (!onlyIndexedWorkspaces.ok) return onlyIndexedWorkspaces.response;
				const allowCrossWorkspaceByDefault = parseOptionalBooleanField(g, "allowCrossWorkspaceByDefault");
				if (!allowCrossWorkspaceByDefault.ok) return allowCrossWorkspaceByDefault.response;
				const allowCurrentSessionSearch = parseOptionalBooleanField(g, "allowCurrentSessionSearch");
				if (!allowCurrentSessionSearch.ok) return allowCurrentSessionSearch.response;
				update.global = {
					...toolsEnabled.value === void 0 ? {} : { toolsEnabled: toolsEnabled.value },
					...onlyIndexedWorkspaces.value === void 0 ? {} : { onlyIndexedWorkspaces: onlyIndexedWorkspaces.value },
					...allowCrossWorkspaceByDefault.value === void 0 ? {} : { allowCrossWorkspaceByDefault: allowCrossWorkspaceByDefault.value },
					...allowCurrentSessionSearch.value === void 0 ? {} : { allowCurrentSessionSearch: allowCurrentSessionSearch.value }
				};
			}
			if (body.workspace !== void 0) {
				if (typeof body.workspace !== "object" || body.workspace === null || Array.isArray(body.workspace)) return errorResponse("invalid_request", "workspace must be an object.", 400);
				const w = body.workspace;
				const workspaceId = parseRequiredNonEmptyString(w, "workspaceId");
				if (!workspaceId.ok) return workspaceId.response;
				const toolDisabledOverride = parseOptionalBooleanField(w, "toolDisabledOverride");
				if (!toolDisabledOverride.ok) return toolDisabledOverride.response;
				const allowCrossWorkspaceRead = parseOptionalBooleanField(w, "allowCrossWorkspaceRead");
				if (!allowCrossWorkspaceRead.ok) return allowCrossWorkspaceRead.response;
				const crossWorkspaceEnabled = parseOptionalCrossWorkspaceModeField(w, "crossWorkspaceEnabled");
				if (!crossWorkspaceEnabled.ok) return crossWorkspaceEnabled.response;
				const currentSessionSearchEnabled = parseOptionalCrossWorkspaceModeField(w, "currentSessionSearchEnabled");
				if (!currentSessionSearchEnabled.ok) return currentSessionSearchEnabled.response;
				update.workspace = {
					workspaceId: workspaceId.value,
					...toolDisabledOverride.value === void 0 ? {} : { toolDisabledOverride: toolDisabledOverride.value },
					...allowCrossWorkspaceRead.value === void 0 ? {} : { allowCrossWorkspaceRead: allowCrossWorkspaceRead.value },
					...crossWorkspaceEnabled.value === void 0 ? {} : { crossWorkspaceEnabled: crossWorkspaceEnabled.value },
					...currentSessionSearchEnabled.value === void 0 ? {} : { currentSessionSearchEnabled: currentSessionSearchEnabled.value }
				};
			}
			if (update.global === void 0 && update.workspace === void 0) return errorResponse("invalid_request", "Provide at least one of global or workspace to update.", 400);
			return json({
				ok: true,
				data: await searchTools.updatePolicy(update)
			});
		}
	}));
	register(defineMethodRoute(API_ENDPOINTS.getSessionToolPolicy, {
		GET: async (request) => {
			const searchTools = requireSearchToolsManager(options.searchTools);
			const sessionId = (new URL(request.url).searchParams.get("sessionId") ?? "").trim();
			if (sessionId.length === 0) return errorResponse("invalid_request", "sessionId query parameter is required.", 400);
			return json({
				ok: true,
				data: await searchTools.getSessionToolPolicy(sessionId)
			});
		},
		POST: async (request) => {
			const searchTools = requireSearchToolsManager(options.searchTools);
			const parsed = await parseJsonObjectBody(request);
			if (!parsed.ok) return parsed.response;
			const sessionId = parseRequiredNonEmptyString(parsed.body, "sessionId");
			if (!sessionId.ok) return sessionId.response;
			const mode = parseRequiredCrossWorkspaceModeField(parsed.body, "crossWorkspaceMode");
			if (!mode.ok) return mode.response;
			await searchTools.setSessionPolicy(sessionId.value, { crossWorkspaceMode: mode.value });
			return json({
				ok: true,
				data: await searchTools.getSessionToolPolicy(sessionId.value)
			});
		}
	}));
	if (ownsTaskHub) disposers.push(() => taskHub.dispose());
	ctx.effect(() => async () => {
		const pending = disposers.splice(0);
		await Promise.all(pending.map(async (dispose) => {
			try {
				await dispose();
			} catch {}
		}));
	}, "session-manager: routes");
}
/** Resolve the mounted workspace search controller or throw {@link SearchEngineUnavailableError}. */
function requireSearchController(ctx) {
	const controller = getWorkspaceSearchController(ctx);
	if (controller === void 0) throw new SearchEngineUnavailableError();
	return controller;
}
/** Resolve the search tools manager or throw a `search_engine_unavailable` error. */
function requireSearchToolsManager(searchTools) {
	if (searchTools === void 0) throw new SessionManagerError("search_engine_unavailable", "Search tools manager is not initialized.");
	return searchTools;
}
function isCrossWorkspaceMode(value) {
	return value === "inherit" || value === "enabled" || value === "disabled";
}
function parseOptionalCrossWorkspaceModeField(body, field) {
	const value = body[field];
	if (value === void 0) return {
		ok: true,
		value: void 0
	};
	if (!isCrossWorkspaceMode(value)) return {
		ok: false,
		response: errorResponse("invalid_request", `${field} must be "inherit", "enabled", or "disabled".`, 400)
	};
	return {
		ok: true,
		value
	};
}
function parseRequiredCrossWorkspaceModeField(body, field) {
	const value = body[field];
	if (!isCrossWorkspaceMode(value)) return {
		ok: false,
		response: errorResponse("invalid_request", `${field} must be "inherit", "enabled", or "disabled".`, 400)
	};
	return {
		ok: true,
		value
	};
}
function parseRequiredNonEmptyString(body, field) {
	const value = body[field];
	if (typeof value !== "string" || value.trim().length === 0) return {
		ok: false,
		response: errorResponse("invalid_request", `${field} must be a non-empty string.`, 400)
	};
	return {
		ok: true,
		value
	};
}
function parseRequiredString(body, field) {
	if (!(field in body) || typeof body[field] !== "string") return {
		ok: false,
		response: errorResponse("invalid_request", `${field} must be a string.`, 400)
	};
	return {
		ok: true,
		value: body[field]
	};
}
function parseOptionalStringField(body, field) {
	if (!(field in body) || body[field] === void 0) return {
		ok: true,
		value: void 0
	};
	if (typeof body[field] !== "string") return {
		ok: false,
		response: errorResponse("invalid_request", `${field} must be a string.`, 400)
	};
	return {
		ok: true,
		value: body[field]
	};
}
function parseOptionalNonEmptyStringField(body, field) {
	if (!(field in body) || body[field] === void 0) return {
		ok: true,
		value: void 0
	};
	if (typeof body[field] !== "string" || body[field].trim().length === 0) return {
		ok: false,
		response: errorResponse("invalid_request", `${field} must be a non-empty string.`, 400)
	};
	return {
		ok: true,
		value: body[field]
	};
}
function createUnavailableDbStats() {
	return {
		dbPath: null,
		dbSizeBytes: 0,
		logicalIndexBytes: 0,
		reclaimableBytes: 0,
		pageCount: 0,
		freelistPages: 0,
		pageSize: 0,
		schemaVersion: "1",
		tokenizerVersion: "",
		lastOptimizeAt: null,
		lastVacuumAt: null
	};
}
function createStoppedWorkerStatus() {
	return {
		workerState: "stopped",
		restartCount: 0,
		activeTask: null,
		queuedTasks: [],
		recentTasks: [],
		dbStats: createUnavailableDbStats(),
		lastError: null
	};
}
function parseOptionalNumberField(body, field) {
	if (!(field in body) || body[field] === void 0) return {
		ok: true,
		value: void 0
	};
	if (typeof body[field] !== "number") return {
		ok: false,
		response: errorResponse("invalid_request", `${field} must be a number.`, 400)
	};
	return {
		ok: true,
		value: body[field]
	};
}
const VALID_SURFACES = /* @__PURE__ */ new Set([
	"current",
	"shadowed",
	"log-only"
]);
function parseOptionalSurfacesField(body) {
	if (!("surfaces" in body) || body.surfaces === void 0) return {
		ok: true,
		value: void 0
	};
	if (!Array.isArray(body.surfaces)) return {
		ok: false,
		response: errorResponse("invalid_request", "surfaces must be an array of valid event surfaces.", 400)
	};
	const result = [];
	for (const item of body.surfaces) {
		if (typeof item !== "string" || !VALID_SURFACES.has(item)) return {
			ok: false,
			response: errorResponse("invalid_request", "surfaces must only contain \"current\", \"shadowed\", or \"log-only\".", 400)
		};
		result.push(item);
	}
	return {
		ok: true,
		value: result
	};
}
const VALID_ORIGINS = /* @__PURE__ */ new Set([
	"subagent",
	"side",
	"rewind",
	"root"
]);
function parseOptionalOriginsField(body) {
	if (!("origins" in body) || body.origins === void 0) return {
		ok: true,
		value: void 0
	};
	if (!Array.isArray(body.origins)) return {
		ok: false,
		response: errorResponse("invalid_request", "origins must be an array of valid session origins.", 400)
	};
	const result = [];
	for (const item of body.origins) {
		if (typeof item !== "string" || !VALID_ORIGINS.has(item)) return {
			ok: false,
			response: errorResponse("invalid_request", "origins must only contain \"subagent\", \"side\", \"rewind\", or \"root\".", 400)
		};
		result.push(item);
	}
	return {
		ok: true,
		value: result
	};
}
// lib/types/server/core/search-task-adapter.js
function mapIndexKind(kind) {
	switch (kind) {
		case "workspace_incremental": return "search_incremental";
		case "workspace_rebuild": return "search_rebuild";
		case "session_reindex": return "search_session_reindex";
		case "workspace_clear": return "search_clear";
		case "db_compact": return "search_compact";
	}
}
function titleForKind(kind) {
	switch (kind) {
		case "search_incremental": return "Index workspace";
		case "search_rebuild": return "Rebuild workspace index";
		case "search_session_reindex": return "Reindex session";
		case "search_clear": return "Clear workspace index";
		case "search_compact": return "Compact search index";
		default: return "Search index task";
	}
}
function mapIndexPhase(phase) {
	switch (phase) {
		case "queued": return "queued";
		case "scanning":
		case "indexing":
		case "compacting": return "running";
		case "completed": return "completed";
		case "cancelled": return "cancelled";
		case "failed": return "failed";
	}
}
/**
* Convert one `IndexTaskSnapshot` into a unified `PluginTaskSnapshot`.
* `cancelling` promotes a still-running task to the cancelling phase while
* cancellation is in flight; progress totals stay as reported by the worker.
*/
function mapIndexTaskSnapshot(task, options = {}) {
	const kind = mapIndexKind(task.kind);
	const basePhase = mapIndexPhase(task.phase);
	const phase = options.cancelling === true && basePhase === "running" ? "cancelling" : basePhase;
	const summary = task.reclaimedBytes !== void 0 && task.reclaimedBytes !== null ? { reclaimedBytes: task.reclaimedBytes } : void 0;
	const isPending = phase === "queued" || phase === "running" || phase === "cancelling";
	return {
		taskId: task.taskId,
		domain: "searchIndex",
		kind,
		phase,
		title: titleForKind(kind),
		stage: task.phase,
		scopeLabel: task.workspaceTitle ?? task.sessionId ?? task.workspaceId ?? null,
		workspaceId: task.workspaceId,
		completed: task.progressCompleted,
		total: task.progressTotal,
		indeterminate: task.progressTotal <= 0 && isPending,
		failedCount: task.failedCount,
		cancellable: task.cancellable,
		error: task.error,
		...summary === void 0 ? {} : { summary },
		createdAt: task.createdAt,
		startedAt: task.startedAt,
		updatedAt: task.updatedAt,
		finishedAt: task.finishedAt
	};
}
function buildAlerts(status, now) {
	const alerts = [];
	if (status.workerState === "degraded") alerts.push({
		id: "search-worker-degraded",
		domain: "searchIndex",
		severity: "error",
		message: status.lastError ?? "Search index worker is degraded after repeated failures.",
		retryable: true,
		createdAt: now
	});
	else if (status.workerState === "restarting") alerts.push({
		id: "search-worker-restarting",
		domain: "searchIndex",
		severity: "warn",
		message: status.lastError ?? "Search index worker is restarting.",
		retryable: false,
		createdAt: now
	});
	return alerts;
}
function emptyState() {
	return {
		activeTasks: [],
		queuedTasks: [],
		recentTasks: [],
		alerts: [],
		searchDbStats: null
	};
}
/**
* Build an `ExternalTaskProvider` backed by the host's mounted search engine.
* Status queries return an empty state when no controller is mounted; actions
* that need the controller throw `SearchEngineUnavailableError`.
*/
function createSearchTaskProvider(ctx, options = {}) {
	const resolve = options.resolveController ?? (() => getWorkspaceSearchController(ctx));
	const now = options.now ?? (() => Date.now());
	return {
		domain: "searchIndex",
		getState() {
			const controller = resolve();
			if (controller === void 0) return emptyState();
			const status = controller.getWorkerStatus();
			return {
				activeTasks: status.activeTask !== null ? [mapIndexTaskSnapshot(status.activeTask)] : [],
				queuedTasks: status.queuedTasks.map((task) => mapIndexTaskSnapshot(task)),
				recentTasks: status.recentTasks.map((task) => mapIndexTaskSnapshot(task)),
				alerts: buildAlerts(status, now()),
				searchDbStats: status.dbStats
			};
		},
		ownsTask(taskId) {
			const controller = resolve();
			if (controller === void 0) return false;
			const status = controller.getWorkerStatus();
			if (status.activeTask?.taskId === taskId) return true;
			if (status.queuedTasks.some((t) => t.taskId === taskId)) return true;
			if (status.recentTasks.some((t) => t.taskId === taskId)) return true;
			return false;
		},
		async cancelTask(taskId) {
			const controller = resolve();
			if (controller === void 0) throw new SearchEngineUnavailableError();
			const before = controller.getWorkerStatus();
			const wasActive = before.activeTask?.taskId === taskId;
			const wasQueued = before.queuedTasks.some((t) => t.taskId === taskId);
			const mapped = mapIndexTaskSnapshot(await controller.cancelTask(taskId), { cancelling: wasActive });
			return {
				cancelled: wasActive || wasQueued || mapped.phase === "cancelled",
				task: mapped
			};
		},
		async retryWorker() {
			const controller = resolve();
			if (controller === void 0 || controller.retryWorker === void 0) throw new SearchEngineUnavailableError();
			await controller.retryWorker();
		}
	};
}
// lib/types/shared/tree.js
function isMapLike(value) {
	return typeof value === "object" && value !== null && typeof value.get === "function";
}
function lookupNode(nodesById, id) {
	if (isMapLike(nodesById)) return nodesById.get(id);
	return nodesById[id];
}
function childrenOf(childrenByParent, parentId) {
	if (isMapLike(childrenByParent)) return childrenByParent.get(parentId) ?? [];
	return childrenByParent[parentId] ?? [];
}
function parentOf(node) {
	return node.parentSessionId ?? null;
}
function compareTreeNodes(a, b) {
	const aCreated = a.createdAt ?? null;
	const bCreated = b.createdAt ?? null;
	if (aCreated !== null && bCreated !== null && aCreated !== bCreated) return aCreated - bCreated;
	if (aCreated === null && bCreated !== null) return 1;
	if (aCreated !== null && bCreated === null) return -1;
	return a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0;
}
/**
* Build the reverse parent → children tree from a flat node list.
*
* Duplicate ids keep their first occurrence, self-parents and missing parents
* are ignored, and an edge that would close a cycle is skipped. Children are
* sorted deterministically by `createdAt` ascending (missing last), then id.
*/
function buildReverseParentTree(nodes) {
	const byId = /* @__PURE__ */ new Map();
	for (const node of nodes) if (!byId.has(node.sessionId)) byId.set(node.sessionId, node);
	const createsCycle = (childId, parentId) => {
		let current = parentId;
		const seen = /* @__PURE__ */ new Set();
		while (current !== null) {
			if (current === childId) return true;
			if (seen.has(current)) return false;
			seen.add(current);
			const currentParent = byId.get(current);
			if (currentParent === void 0) return false;
			const next = parentOf(currentParent);
			current = next === current ? null : next;
		}
		return false;
	};
	const childrenByParent = /* @__PURE__ */ new Map();
	for (const node of byId.values()) {
		const parentId = parentOf(node);
		if (parentId === null || parentId.length === 0 || parentId === node.sessionId || !byId.has(parentId)) continue;
		if (createsCycle(node.sessionId, parentId)) continue;
		const children = childrenByParent.get(parentId);
		if (children === void 0) childrenByParent.set(parentId, [node]);
		else children.push(node);
	}
	for (const children of childrenByParent.values()) children.sort(compareTreeNodes);
	return childrenByParent;
}
/**
* Summarize the descendants relevant to archive cleanup for one session.
*
* Only `subagent` and `side` children are part of the cascading subtree and
* traversal continues through them. A `rewind` child encountered anywhere in
* that traversal is counted but not entered: a kept rewind's own descendants
* stay untouched. Ordinary forks (`origin` absent) are blockers during
* deletion but are not counted in this summary.
*/
function countDescendantsByOrigin(rootId, childrenByParent) {
	const summary = {
		subagentCount: 0,
		sideCount: 0,
		rewindCount: 0
	};
	const visited = /* @__PURE__ */ new Set([rootId]);
	const stack = [rootId];
	while (stack.length > 0) {
		const current = stack.pop();
		for (const child of childrenOf(childrenByParent, current)) {
			if (visited.has(child.sessionId)) continue;
			visited.add(child.sessionId);
			const origin = child.origin ?? null;
			if (origin === "subagent") {
				summary.subagentCount += 1;
				stack.push(child.sessionId);
			} else if (origin === "side") {
				summary.sideCount += 1;
				stack.push(child.sessionId);
			} else if (origin === "rewind") summary.rewindCount += 1;
		}
	}
	return summary;
}
function collectCascadeStats(nodeId, nodesById, childrenByParent) {
	const stats = {
		count: 0,
		bytes: 0
	};
	const visited = /* @__PURE__ */ new Set([nodeId]);
	const stack = [nodeId];
	while (stack.length > 0) {
		const current = stack.pop();
		for (const rawChild of childrenOf(childrenByParent, current)) {
			if (visited.has(rawChild.sessionId)) continue;
			visited.add(rawChild.sessionId);
			const child = lookupNode(nodesById, rawChild.sessionId) ?? rawChild;
			const origin = child.origin ?? null;
			if (origin === "subagent" || origin === "side") {
				stats.count += 1;
				stats.bytes += child.sizeBytes ?? 0;
				stack.push(child.sessionId);
			}
		}
	}
	return stats;
}
/**
* Plan the complete deletion set for one archive-deletion request.
*
* For every deduplicated target:
* - `subagent` and `side` children cascade recursively and are added to
*   `deletionSet`;
* - `rewind` children and ordinary forks (any other child with a
*   `parentSession`) become `rewindBlockers`. When selected through
*   `deleteRewindIds` they are added to `deletionSet` and their own children
*   are walked recursively (so nested rewind blockers are surfaced too);
*   otherwise their subtree is left completely untouched.
*
* Any node that is itself a selected target is skipped during another
* target's traversal, so selecting a parent and child together never counts
* the child twice or misclassifies it as a rewind blocker.
*/
function planArchiveDeletion(targetIds, nodesById, childrenByParent, deleteRewindIds = /* @__PURE__ */ new Set()) {
	const targets = [];
	const targetSet = /* @__PURE__ */ new Set();
	for (const id of targetIds) {
		if (targetSet.has(id)) continue;
		targetSet.add(id);
		targets.push(id);
	}
	const cascade = [];
	const rewindBlockers = [];
	const deletionSet = new Set(targets);
	const visited = /* @__PURE__ */ new Set();
	const walk = (parentId, rootId, depth) => {
		for (const rawChild of childrenOf(childrenByParent, parentId)) {
			const childId = rawChild.sessionId;
			if (targetSet.has(childId) || visited.has(childId)) continue;
			const origin = (lookupNode(nodesById, childId) ?? rawChild).origin ?? null;
			const childDepth = depth + 1;
			if (origin === "subagent" || origin === "side") {
				visited.add(childId);
				cascade.push({
					sessionId: childId,
					parentSessionId: parentId,
					rootSessionId: rootId,
					depth: childDepth
				});
				deletionSet.add(childId);
				walk(childId, rootId, childDepth);
			} else {
				visited.add(childId);
				const stats = collectCascadeStats(childId, nodesById, childrenByParent);
				const selectedForDelete = deleteRewindIds.has(childId);
				rewindBlockers.push({
					sessionId: childId,
					parentSessionId: parentId,
					rootSessionId: rootId,
					depth: childDepth,
					cascadeCount: stats.count,
					cascadeBytes: stats.bytes,
					selectedForDelete
				});
				if (selectedForDelete) {
					deletionSet.add(childId);
					walk(childId, rootId, childDepth);
				}
			}
		}
	};
	for (const rootId of targets) walk(rootId, rootId, 0);
	return {
		targets,
		cascade,
		rewindBlockers,
		deletionSet
	};
}
/**
* Deterministically order sessions from leaves to roots (children before
* parents). The result contains every distinct input id exactly once, even
* when the lineage contains a cycle.
*/
function sortLeafToRoot(sessionIds, nodesById) {
	const unique = [];
	const idSet = /* @__PURE__ */ new Set();
	for (const id of sessionIds) {
		if (idSet.has(id)) continue;
		idSet.add(id);
		unique.push(id);
	}
	const createdAtOf = (id) => {
		return lookupNode(nodesById, id)?.createdAt ?? null;
	};
	const ordered = [...unique].sort((a, b) => {
		const aCreated = createdAtOf(a);
		const bCreated = createdAtOf(b);
		if (aCreated !== null && bCreated !== null && aCreated !== bCreated) return aCreated - bCreated;
		if (aCreated === null && bCreated !== null) return 1;
		if (aCreated !== null && bCreated === null) return -1;
		return a < b ? -1 : a > b ? 1 : 0;
	});
	const childrenByParent = /* @__PURE__ */ new Map();
	for (const id of ordered) {
		const parentId = parentOf(lookupNode(nodesById, id) ?? { sessionId: id });
		if (parentId === null || parentId === id || !idSet.has(parentId)) continue;
		const children = childrenByParent.get(parentId);
		if (children === void 0) childrenByParent.set(parentId, [id]);
		else children.push(id);
	}
	const result = [];
	const visited = /* @__PURE__ */ new Set();
	const visiting = /* @__PURE__ */ new Set();
	const visit = (id) => {
		if (visited.has(id) || visiting.has(id)) return;
		visiting.add(id);
		for (const child of childrenByParent.get(id) ?? []) visit(child);
		visiting.delete(id);
		visited.add(id);
		result.push(id);
	};
	for (const id of ordered) visit(id);
	return result;
}
// lib/types/server/core/stop-gate.js
function optionalService$5(ctx, name) {
	const getter = ctx.get;
	if (typeof getter === "function") try {
		const value = getter.call(ctx, name);
		if (value !== void 0) return value;
	} catch {}
	try {
		return ctx[name];
	} catch {
		return;
	}
}
function abortError$6(signal) {
	const reason = signal.reason;
	if (reason instanceof Error) return reason;
	const error = /* @__PURE__ */ new Error("Stop-gate check cancelled");
	error.name = "AbortError";
	return error;
}
function throwIfAborted$4(signal) {
	if (signal?.aborted === true) throw abortError$6(signal);
}
function agentOrigin(agent) {
	const origin = agent?.session?.header?.origin;
	return origin === "subagent" || origin === "side" || origin === "rewind" ? origin : null;
}
function makeBlockerKey(blocker) {
	return [
		blocker.sessionId,
		blocker.kind,
		blocker.activityKind ?? "",
		blocker.itemId ?? ""
	].join("\0");
}
/**
* Inspect every session in the tree and return hard blockers plus idle live
* sessions that may be disposed before deletion or rollback.
*/
async function checkStopGate(ctx, options) {
	throwIfAborted$4(options.signal);
	const checkIds = [];
	const seenIds = /* @__PURE__ */ new Set();
	const addId = (id) => {
		if (seenIds.has(id)) return;
		seenIds.add(id);
		checkIds.push(id);
	};
	for (const id of options.sessionIds) addId(String(id));
	if (options.includeSubagentCatalogRoots !== void 0 && options.includeSubagentCatalogRoots.length > 0) {
		const subagents = optionalService$5(ctx, "subagents");
		if (subagents !== void 0 && typeof subagents.listDescendants === "function") for (const root of options.includeSubagentCatalogRoots) {
			throwIfAborted$4(options.signal);
			try {
				const entries = await subagents.listDescendants(SessionId(root), options.signal);
				for (const entry of entries) if (entry.kind === "child") addId(String(entry.id));
			} catch {
				if (options.signal?.aborted === true) throw abortError$6(options.signal);
			}
		}
	}
	const blockers = [];
	const blockerKeys = /* @__PURE__ */ new Set();
	const pushBlocker = (blocker) => {
		const key = makeBlockerKey(blocker);
		if (blockerKeys.has(key)) return;
		blockerKeys.add(key);
		blockers.push(blocker);
	};
	const idleLiveSessions = [];
	const idleSeen = /* @__PURE__ */ new Set();
	const agents = optionalService$5(ctx, "agents");
	const jobs = optionalService$5(ctx, "jobs");
	const terminalController = optionalService$5(ctx, "terminalController");
	const sessions = optionalService$5(ctx, "sessions");
	const hasWaterfall = typeof ctx.waterfall === "function";
	for (const id of checkIds) {
		throwIfAborted$4(options.signal);
		const title = options.resolveTitle?.(id) ?? null;
		const agent = agents !== void 0 && typeof agents.get === "function" ? agents.get(SessionId(id)) : void 0;
		const agentRunning = agent?.status === "running";
		if (agentRunning) pushBlocker({
			sessionId: id,
			sessionTitle: title,
			kind: "agent_running",
			detail: `Session "${id}" has an agent that is currently running.`
		});
		const hitJobIds = /* @__PURE__ */ new Set();
		if (jobs !== void 0 && typeof jobs.list === "function") {
			let jobList = [];
			try {
				jobList = jobs.list(SessionId(id)) ?? [];
			} catch {}
			for (const job of jobList) {
				if (String(job.owner ?? "") !== id) continue;
				if (job.status !== "running" && job.status !== "stopping") continue;
				const jobId = String(job.id);
				hitJobIds.add(jobId);
				pushBlocker({
					sessionId: id,
					sessionTitle: title,
					kind: "job_running",
					itemId: jobId,
					label: job.label,
					detail: `Background job "${job.label}" (${jobId}) is ${job.status}.`
				});
			}
		}
		if (terminalController !== void 0 && typeof terminalController.list === "function") {
			let terminals = [];
			try {
				terminals = terminalController.list(SessionId(id)) ?? [];
			} catch {}
			for (const terminal of terminals) {
				if (terminal.state !== "running") continue;
				const terminalId = String(terminal.id);
				pushBlocker({
					sessionId: id,
					sessionTitle: title,
					kind: "terminal_running",
					itemId: terminalId,
					label: terminal.title,
					detail: `Terminal "${terminal.title}" (${terminalId}) is still running.`
				});
			}
		}
		if (hasWaterfall) {
			let activities = [];
			try {
				activities = await ctx.waterfall("workspace/session-activity", { sessionId: SessionId(id) }, async () => []);
			} catch {
				if (options.signal?.aborted === true) throw abortError$6(options.signal);
				activities = [];
			}
			for (const activity of activities ?? []) {
				const kind = String(activity.kind);
				if (kind === "schedule" && options.ignoreScheduleActivity === true) continue;
				if (kind === "turn" && agentRunning) continue;
				const items = activity.items ?? [];
				if (kind === "job") {
					if (items.length === 0) {
						if (hitJobIds.size > 0) continue;
						pushBlocker({
							sessionId: id,
							sessionTitle: title,
							kind: "session_activity",
							activityKind: kind,
							detail: `Session has active ${kind} activity.`
						});
						continue;
					}
					for (const item of items) {
						const itemId = item.id === void 0 ? void 0 : String(item.id);
						if (itemId !== void 0 && hitJobIds.has(itemId)) continue;
						const label = item.label;
						const labelText = label ?? itemId;
						pushBlocker({
							sessionId: id,
							sessionTitle: title,
							kind: "session_activity",
							activityKind: kind,
							...itemId === void 0 ? {} : { itemId },
							...label === void 0 ? {} : { label },
							detail: labelText === void 0 ? `Session has active ${kind} activity.` : `Session has active ${kind} activity: ${labelText}.`
						});
					}
					continue;
				}
				if (items.length === 0) {
					pushBlocker({
						sessionId: id,
						sessionTitle: title,
						kind: "session_activity",
						activityKind: kind,
						detail: `Session has active ${kind} activity.`
					});
					continue;
				}
				for (const item of items) {
					const itemId = item.id === void 0 ? void 0 : String(item.id);
					const label = item.label;
					const labelText = label ?? itemId;
					pushBlocker({
						sessionId: id,
						sessionTitle: title,
						kind: "session_activity",
						activityKind: kind,
						...itemId === void 0 ? {} : { itemId },
						...label === void 0 ? {} : { label },
						detail: labelText === void 0 ? `Session has active ${kind} activity.` : `Session has active ${kind} activity: ${labelText}.`
					});
				}
			}
		}
		if (((sessions !== void 0 && typeof sessions.get === "function" ? sessions.get(SessionId(id)) !== void 0 : false) || agent !== void 0) && !agentRunning) {
			if (options.tracker?.has(id) === true) {
				if (!idleSeen.has(id)) {
					idleSeen.add(id);
					idleLiveSessions.push({
						sessionId: id,
						title,
						origin: options.resolveOrigin?.(id) ?? agentOrigin(agent) ?? null
					});
				}
			} else pushBlocker({
				sessionId: id,
				sessionTitle: title,
				kind: "untracked_live_session",
				detail: `Session "${id}" is live in memory but was not created through this plugin's agent tracker (it was resident before the plugin loaded). Restart \`dsh web\` once to release its resident handle.`
			});
		}
	}
	return {
		blockers,
		idleLiveSessions
	};
}
// lib/types/server/delete/delete-service.js
/**
* Archived-session listing, deletion inspection, and physical JSONL deletion.
*
* Deletion safety is driven by the reverse parent tree built from each stored
* header's parentSession field (never by fork-inherited subagent catalogs):
* subagent and side descendants cascade, rewind (and legacy fork) children
* require an explicit keep/delete decision, and schedule tasks plus live work
* are surfaced as blockers before any file is touched.
*/
function optionalService$4(ctx, name) {
	const getter = ctx.get;
	if (typeof getter === "function") try {
		const value = getter.call(ctx, name);
		if (value !== void 0) return value;
	} catch {}
	try {
		return ctx[name];
	} catch {
		return;
	}
}
function isErrnoCode$2(error, code) {
	return typeof error === "object" && error !== null && error.code === code;
}
function abortError$5(signal) {
	const reason = signal.reason;
	if (reason instanceof Error) return reason;
	const error = /* @__PURE__ */ new Error("Archive deletion cancelled");
	error.name = "AbortError";
	return error;
}
function throwIfAborted$3(signal) {
	if (signal?.aborted === true) throw abortError$5(signal);
}
/**
* Sum the size of every regular file below dirPath. Missing directories
* resolve to 0; other filesystem failures propagate to the caller.
*/
async function measureDirectoryBytes(dirPath) {
	let total = 0;
	const walk = async (dir) => {
		let entries;
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch (error) {
			if (isErrnoCode$2(error, "ENOENT") || isErrnoCode$2(error, "ENOTDIR")) return;
			throw error;
		}
		for (const entry of entries) {
			const fullPath = join(dir, entry.name);
			if (entry.isDirectory()) {
				await walk(fullPath);
				continue;
			}
			if (!entry.isFile()) continue;
			try {
				const info = await stat(fullPath);
				if (info.isFile()) total += info.size;
			} catch (error) {
				if (!isErrnoCode$2(error, "ENOENT")) throw error;
			}
		}
	};
	try {
		await walk(dirPath);
	} catch (error) {
		if (isErrnoCode$2(error, "ENOENT")) return 0;
		throw error;
	}
	return total;
}
function normalizeRequestedIds$2(ids) {
	if (!Array.isArray(ids)) throw new SessionManagerError("invalid_request", "sessionIds must be a non-empty array of non-empty strings.");
	const seen = /* @__PURE__ */ new Set();
	const result = [];
	for (const id of ids) {
		if (typeof id !== "string" || id.trim().length === 0) throw new SessionManagerError("invalid_request", "sessionIds must be a non-empty array of non-empty strings.");
		if (seen.has(id)) continue;
		seen.add(id);
		result.push(id);
	}
	if (result.length === 0) throw new SessionManagerError("invalid_request", "sessionIds must be a non-empty array of non-empty strings.");
	return result;
}
function normalizeOptionalIds(ids) {
	if (!Array.isArray(ids)) return [];
	const seen = /* @__PURE__ */ new Set();
	const result = [];
	for (const id of ids) {
		if (typeof id !== "string" || id.length === 0) continue;
		if (seen.has(id)) continue;
		seen.add(id);
		result.push(id);
	}
	return result;
}
function classifyDeleteError(error, fallback) {
	if (typeof error === "object" && error !== null) {
		if (error.name === "SessionAlreadyOwnedError") return "session_already_owned";
		const code = error.code;
		if (typeof code === "string" && code.length > 0) return code;
	}
	return fallback;
}
function compareArchivedItems(a, b) {
	const aCreated = a.createdAt;
	const bCreated = b.createdAt;
	if (aCreated === null && bCreated === null) return a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0;
	if (aCreated === null) return 1;
	if (bCreated === null) return -1;
	if (aCreated !== bCreated) return bCreated - aCreated;
	return a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0;
}
function safeWorkspaceList$1(registry) {
	if (registry === void 0 || typeof registry.list !== "function") return [];
	try {
		const list = registry.list();
		return Array.isArray(list) ? list : [];
	} catch {
		return [];
	}
}
function buildWorkspaceMap(workspaces) {
	const map = /* @__PURE__ */ new Map();
	for (const workspace of workspaces) {
		const ref = {
			workspaceId: String(workspace.id),
			workspaceTitle: workspace.title
		};
		for (const sessionId of workspace.sessionIds ?? []) {
			const id = String(sessionId);
			if (!map.has(id)) map.set(id, ref);
		}
	}
	return map;
}
function workspaceFor(map, workspaces, sessionId, cwd) {
	const direct = map.get(sessionId);
	if (direct !== void 0) return direct;
	if (cwd !== null) {
		for (const workspace of workspaces) if (workspace.path === cwd) return {
			workspaceId: String(workspace.id),
			workspaceTitle: workspace.title
		};
	}
	return {
		workspaceId: null,
		workspaceTitle: null
	};
}
async function fetchAllScheduleTasks$1(schedule, signal) {
	if (typeof schedule.catalog === "function") try {
		return await schedule.catalog();
	} catch {
		if (signal?.aborted === true) throw abortError$5(signal);
	}
	if (typeof schedule.list !== "function") return [];
	const all = [];
	let offset = 0;
	const limit = 500;
	while (true) {
		throwIfAborted$3(signal);
		const page = await schedule.list({
			limit,
			offset
		});
		const items = page.items ?? [];
		all.push(...items);
		offset += items.length;
		if (items.length === 0) break;
		if (offset >= page.total) break;
		if (page.shown < limit) break;
	}
	return all;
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
var ArchiveDeleteService = class {
	ctx;
	agentTracker;
	onSessionsDeleted;
	taskHub;
	executing = false;
	constructor(ctx, options) {
		this.ctx = ctx;
		this.agentTracker = options.agentTracker;
		this.onSessionsDeleted = options.onSessionsDeleted;
		this.taskHub = options.taskHub;
	}
	/** List every archived session with descendant counts and directory sizes. */
	async listArchived(signal) {
		throwIfAborted$3(signal);
		const snapshots = await this.ctx.sessionPersistence.list({ signal });
		const { backend } = detectBackend(snapshots);
		const scannedAt = Date.now();
		if (backend !== "jsonl") return {
			backend,
			sessions: [],
			totalArchived: 0,
			totalBytes: 0,
			totalCascadeDescendants: 0,
			liveCount: 0,
			scannedAt
		};
		const registry = optionalService$4(this.ctx, "workspaceRegistry");
		const archivedIds = [];
		const archivedSeen = /* @__PURE__ */ new Set();
		for (const id of registry?.archivedSessionIds ?? []) {
			const key = String(id);
			if (archivedSeen.has(key)) continue;
			archivedSeen.add(key);
			archivedIds.push(key);
		}
		const workspaces = safeWorkspaceList$1(registry);
		const workspaceMap = buildWorkspaceMap(workspaces);
		const snapshotById = /* @__PURE__ */ new Map();
		for (const snapshot of snapshots) snapshotById.set(String(snapshot.header.id), snapshot);
		const nodes = [];
		for (const snapshot of snapshots) nodes.push({
			sessionId: String(snapshot.header.id),
			parentSessionId: snapshot.header.parentSession ?? null,
			origin: snapshot.header.origin ?? null,
			createdAt: snapshot.header.createdAt ?? null,
			sizeBytes: 0
		});
		for (const id of archivedIds) if (!snapshotById.has(id)) nodes.push({
			sessionId: id,
			parentSessionId: null,
			origin: null,
			createdAt: null,
			sizeBytes: 0
		});
		const childrenByParent = buildReverseParentTree(nodes);
		const items = await Promise.all(archivedIds.map(async (id) => {
			throwIfAborted$3(signal);
			const snapshot = snapshotById.get(id);
			if (snapshot === void 0) {
				const ref = workspaceFor(workspaceMap, workspaces, id, null);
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
					descendants: countDescendantsByOrigin(id, childrenByParent)
				};
			}
			const location = snapshot.location;
			const path = location?.kind === "jsonl" ? location.path : null;
			let sizeBytes = 0;
			if (path !== null) try {
				sizeBytes = await measureDirectoryBytes(dirname(path));
			} catch {
				sizeBytes = 0;
			}
			const header = snapshot.header;
			const ref = workspaceFor(workspaceMap, workspaces, id, header.cwd ?? null);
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
				descendants: countDescendantsByOrigin(id, childrenByParent)
			};
		}));
		items.sort(compareArchivedItems);
		let totalBytes = 0;
		let totalCascadeDescendants = 0;
		let liveCount = 0;
		for (const item of items) {
			totalBytes += item.sizeBytes;
			totalCascadeDescendants += item.descendants.subagentCount + item.descendants.sideCount;
			if (item.live) liveCount += 1;
		}
		return {
			backend,
			sessions: items,
			totalArchived: items.length,
			totalBytes,
			totalCascadeDescendants,
			liveCount,
			scannedAt
		};
	}
	/** Preview one archive deletion request without touching any files. */
	async inspectDelete(request, signal) {
		return (await this.inspectInternal(request, signal)).result;
	}
	/**
	* Remove the archive flag from one or more sessions (idempotent for ids that
	* are not currently archived) and best-effort refresh the workspace search
	* index for sessions that changed.
	*/
	async unarchiveSessions(request, signal) {
		throwIfAborted$3(signal);
		const requestedIds = normalizeRequestedIds$2(request.sessionIds);
		const registry = optionalService$4(this.ctx, "workspaceRegistry");
		if (registry === void 0 || typeof registry.unarchiveSession !== "function") throw new UnsupportedBackendError("Workspace registry is unavailable or does not support unarchiving sessions.");
		const archivedSet = new Set((registry.archivedSessionIds ?? []).map((id) => String(id)));
		const unarchivedSessionIds = [];
		const skippedSessionIds = [];
		const errors = [];
		for (const id of requestedIds) {
			throwIfAborted$3(signal);
			if (!archivedSet.has(id)) {
				skippedSessionIds.push(id);
				continue;
			}
			try {
				await registry.unarchiveSession(SessionId(id));
				unarchivedSessionIds.push(id);
				archivedSet.delete(id);
			} catch (error) {
				errors.push({
					sessionId: id,
					code: classifyDeleteError(error, "unarchive_failed"),
					message: errorMessage(error)
				});
			}
		}
		const archivedSessionIds = (registry.archivedSessionIds ?? []).map((id) => String(id));
		if (unarchivedSessionIds.length > 0) try {
			await getWorkspaceSearchController(this.ctx)?.refreshSessions?.(unarchivedSessionIds);
		} catch {}
		return {
			unarchivedSessionIds,
			skippedSessionIds,
			archivedSessionIds,
			errors
		};
	}
	/**
	* Permanently delete archived sessions after validating every confirmation
	* and stop-gate check. Files are removed leaf-to-root under an exclusive
	* write lease; kept rewind subtrees are never modified.
	*/
	async executeDelete(request, signal, taskHubOverride) {
		if (this.executing) throw new DeleteInProgressError();
		this.executing = true;
		try {
			const rewindDecisions = {};
			for (const [id, decision] of Object.entries(request.rewindDecisions ?? {})) {
				if (decision !== "keep" && decision !== "delete") throw new SessionManagerError("invalid_request", "rewindDecisions must map session ids to \"keep\" or \"delete\".");
				rewindDecisions[id] = decision;
			}
			const deleteRewindIds = Object.entries(rewindDecisions).filter(([, decision]) => decision === "delete").map(([id]) => id);
			const internal = await this.inspectInternal({
				sessionIds: request.sessionIds,
				deleteRewindIds
			}, signal);
			const plan = internal.result;
			const missingRewindIds = [];
			for (const blocker of plan.rewindBlockers) {
				const decision = rewindDecisions[blocker.sessionId];
				if (decision !== "keep" && decision !== "delete") missingRewindIds.push(blocker.sessionId);
			}
			if (missingRewindIds.length > 0) throw new ConfirmationRequiredError("Explicit keep/delete decisions are required for rewind descendants: " + missingRewindIds.join(", "), { missingRewindIds });
			const allowedScheduleIds = new Set(plan.scheduleBlockers.map((blocker) => blocker.id));
			const confirmedScheduleIds = [];
			const confirmedScheduleSet = /* @__PURE__ */ new Set();
			for (const id of normalizeOptionalIds(request.deleteScheduleIds)) {
				if (!allowedScheduleIds.has(id) || confirmedScheduleSet.has(id)) continue;
				confirmedScheduleSet.add(id);
				confirmedScheduleIds.push(id);
			}
			const missingScheduleIds = [];
			for (const blocker of plan.scheduleBlockers) if (blocker.required && !confirmedScheduleSet.has(blocker.id)) missingScheduleIds.push(blocker.id);
			if (missingScheduleIds.length > 0) throw new ConfirmationRequiredError("Required schedule tasks must be confirmed for deletion: " + missingScheduleIds.join(", "), { missingScheduleIds });
			if (plan.activeBlockers.length > 0) throw new SessionActiveError(plan.activeBlockers);
			const { plan: archivePlan, nodesById, snapshotById, titleFor } = internal;
			const roleById = /* @__PURE__ */ new Map();
			for (const id of archivePlan.targets) roleById.set(id, "target");
			for (const item of archivePlan.cascade) roleById.set(item.sessionId, "cascade");
			for (const blocker of archivePlan.rewindBlockers) if (blocker.selectedForDelete) roleById.set(blocker.sessionId, "rewind");
			const keptRewindIds = archivePlan.rewindBlockers.filter((blocker) => !blocker.selectedForDelete).map((blocker) => blocker.sessionId);
			const orderedIds = sortLeafToRoot([...archivePlan.deletionSet], nodesById);
			const runBody = async (runSignal, onProgress) => {
				const releasedLiveIds = await this.agentTracker.releaseIdleSessions(this.ctx, orderedIds);
				const registry = optionalService$4(this.ctx, "workspaceRegistry");
				const workspaces = safeWorkspaceList$1(registry);
				const deletedSessions = [];
				const errors = [];
				const cleanedDomains = {};
				let freedBytes = 0;
				let processedCount = 0;
				const reportProgress = (scopeLabel) => {
					onProgress?.({
						stage: "deleting",
						scopeLabel,
						completed: processedCount,
						total: orderedIds.length,
						indeterminate: orderedIds.length === 0,
						failedCount: errors.length
					});
				};
				const isAborted = () => runSignal?.aborted === true;
				reportProgress(null);
				for (const id of orderedIds) {
					if (isAborted()) break;
					reportProgress(id);
					const listedSnapshot = snapshotById.get(id);
					const title = titleFor(id);
					const origin = listedSnapshot?.header.origin ?? null;
					const role = roleById.get(id) ?? "target";
					let current;
					try {
						current = await this.ctx.sessionPersistence.stat(SessionId(id), { signal: runSignal });
					} catch (error) {
						if (isAborted()) break;
						errors.push({
							sessionId: id,
							code: classifyDeleteError(error, "stat_failed"),
							message: errorMessage(error)
						});
						processedCount += 1;
						reportProgress(null);
						continue;
					}
					let bytes = 0;
					let missingOnDisk = false;
					if (current === void 0) missingOnDisk = true;
					else {
						const location = current.location;
						if (location?.kind !== "jsonl") {
							errors.push({
								sessionId: id,
								code: "unsupported_location",
								message: "Session \"" + id + "\" has no JSONL artifact location (location kind: " + (location?.kind ?? "none") + ")."
							});
							processedCount += 1;
							reportProgress(null);
							continue;
						}
						const sessionDir = dirname(location.path);
						try {
							bytes = await measureDirectoryBytes(sessionDir);
						} catch (error) {
							errors.push({
								sessionId: id,
								code: classifyDeleteError(error, "measure_failed"),
								message: errorMessage(error)
							});
							processedCount += 1;
							reportProgress(null);
							continue;
						}
						let handle;
						try {
							handle = await this.ctx.sessionPersistence.open(SessionId(id), "write", { signal: runSignal });
						} catch (error) {
							if (isAborted()) break;
							errors.push({
								sessionId: id,
								code: classifyDeleteError(error, "open_failed"),
								message: errorMessage(error)
							});
							processedCount += 1;
							reportProgress(null);
							continue;
						}
						let removed = false;
						try {
							await rm(sessionDir, {
								recursive: true,
								force: true
							});
							removed = true;
						} catch (error) {
							errors.push({
								sessionId: id,
								code: classifyDeleteError(error, "delete_failed"),
								message: errorMessage(error)
							});
						}
						try {
							await handle.close();
						} catch (error) {
							errors.push({
								sessionId: id,
								code: "handle_close_failed",
								message: errorMessage(error)
							});
						}
						if (!removed) {
							processedCount += 1;
							reportProgress(null);
							continue;
						}
					}
					for (const workspace of workspaces) try {
						if (typeof workspace.detachSession === "function") await workspace.detachSession(SessionId(id));
					} catch (error) {
						errors.push({
							sessionId: id,
							code: "workspace_detach_failed",
							message: errorMessage(error)
						});
					}
					if (registry !== void 0 && typeof registry.unarchiveSession === "function") try {
						await registry.unarchiveSession(SessionId(id));
					} catch (error) {
						errors.push({
							sessionId: id,
							code: "unarchive_failed",
							message: errorMessage(error)
						});
					}
					await this.cleanStorageDomains(id, cleanedDomains);
					freedBytes += bytes;
					deletedSessions.push({
						sessionId: id,
						title,
						origin,
						role,
						freedBytes: bytes,
						missingOnDisk
					});
					processedCount += 1;
					reportProgress(null);
				}
				const deletedScheduleIds = [];
				if (confirmedScheduleIds.length > 0) {
					const schedule = optionalService$4(this.ctx, "schedule");
					if (schedule === void 0 || typeof schedule.edit !== "function") for (const scheduleId of confirmedScheduleIds) errors.push({
						scheduleId,
						code: "schedule_unavailable",
						message: "Schedule service is unavailable; schedule task \"" + scheduleId + "\" was not deleted."
					});
					else for (const scheduleId of confirmedScheduleIds) try {
						const outcome = await schedule.edit({
							id: scheduleId,
							action: "delete"
						});
						if (typeof outcome === "object" && outcome !== null && outcome.deleted === true) deletedScheduleIds.push(scheduleId);
						else {
							const code = typeof outcome === "object" && outcome !== null && typeof outcome.code === "string" ? outcome.code : "schedule_delete_failed";
							errors.push({
								scheduleId,
								code,
								message: "Schedule task \"" + scheduleId + "\" could not be deleted (" + code + ")."
							});
						}
					} catch (error) {
						errors.push({
							scheduleId,
							code: classifyDeleteError(error, "schedule_delete_failed"),
							message: errorMessage(error)
						});
					}
				}
				if (deletedSessions.length > 0) {
					const deletedIds = deletedSessions.map((session) => session.sessionId);
					try {
						await getWorkspaceSearchController(this.ctx)?.removeSessions(deletedIds);
					} catch {}
					if (this.onSessionsDeleted !== void 0) try {
						await this.onSessionsDeleted(deletedIds);
					} catch {}
				}
				if (isAborted() && processedCount < orderedIds.length && runSignal !== void 0) throw abortError$5(runSignal);
				return {
					deletedSessions,
					keptRewindIds,
					releasedLiveIds,
					deletedScheduleIds,
					cleanedDomains,
					freedBytes,
					errors
				};
			};
			const hub = taskHubOverride ?? this.taskHub;
			if (hub === void 0) return await runBody(signal);
			const handle = hub.submit({
				domain: "archiveDelete",
				kind: "archive_delete",
				title: "Delete archived sessions",
				total: orderedIds.length,
				cancellable: true,
				locks: [{
					resource: "fs:sessions",
					mode: "write"
				}, {
					resource: "fs:attachments",
					mode: "read"
				}],
				run: (taskCtx) => runBody(taskCtx.signal, (patch) => taskCtx.updateProgress(patch)),
				onSummary: (result) => ({
					deletedCount: result.deletedSessions.length,
					freedBytes: result.freedBytes,
					errorCount: result.errors.length
				})
			});
			const onAbort = () => {
				hub.cancelTask(handle.task.taskId).catch(() => {});
			};
			if (signal?.aborted === true) onAbort();
			else signal?.addEventListener("abort", onAbort, { once: true });
			try {
				return await handle.promise;
			} finally {
				signal?.removeEventListener("abort", onAbort);
			}
		} finally {
			this.executing = false;
		}
	}
	async inspectInternal(request, signal) {
		throwIfAborted$3(signal);
		const snapshots = await this.ctx.sessionPersistence.list({ signal });
		const { backend } = detectBackend(snapshots);
		if (backend !== "jsonl") throw new UnsupportedBackendError("Archive deletion is only supported on the JSONL persistence backend.");
		const requestedIds = normalizeRequestedIds$2(request.sessionIds);
		const registry = optionalService$4(this.ctx, "workspaceRegistry");
		const archivedIds = /* @__PURE__ */ new Set();
		for (const id of registry?.archivedSessionIds ?? []) archivedIds.add(String(id));
		const snapshotById = /* @__PURE__ */ new Map();
		for (const snapshot of snapshots) snapshotById.set(String(snapshot.header.id), snapshot);
		for (const id of requestedIds) if (!archivedIds.has(id)) {
			if (snapshotById.has(id)) throw new SessionNotArchivedError(id);
			throw new SessionNotFoundError(id);
		}
		const workspaces = safeWorkspaceList$1(registry);
		const workspaceMap = buildWorkspaceMap(workspaces);
		const nodesById = /* @__PURE__ */ new Map();
		for (const snapshot of snapshots) {
			const id = String(snapshot.header.id);
			nodesById.set(id, {
				sessionId: id,
				parentSessionId: snapshot.header.parentSession ?? null,
				origin: snapshot.header.origin ?? null,
				createdAt: snapshot.header.createdAt ?? null,
				sizeBytes: 0
			});
		}
		for (const id of archivedIds) if (!nodesById.has(id)) nodesById.set(id, {
			sessionId: id,
			parentSessionId: null,
			origin: null,
			createdAt: null,
			sizeBytes: 0
		});
		const childrenByParent = buildReverseParentTree([...nodesById.values()]);
		const relevant = new Set(requestedIds);
		const stack = [...requestedIds];
		while (stack.length > 0) {
			const id = stack.pop();
			for (const child of childrenByParent.get(id) ?? []) {
				if (relevant.has(child.sessionId)) continue;
				relevant.add(child.sessionId);
				stack.push(child.sessionId);
			}
		}
		const sizeById = /* @__PURE__ */ new Map();
		await Promise.all([...relevant].map(async (id) => {
			throwIfAborted$3(signal);
			const location = snapshotById.get(id)?.location;
			if (location?.kind !== "jsonl") return;
			try {
				sizeById.set(id, await measureDirectoryBytes(dirname(location.path)));
			} catch {
				sizeById.set(id, 0);
			}
		}));
		for (const [id, node] of nodesById) node.sizeBytes = sizeById.get(id) ?? 0;
		const deleteRewindIds = /* @__PURE__ */ new Set();
		for (const id of request.deleteRewindIds ?? []) if (typeof id === "string" && id.length > 0) deleteRewindIds.add(id);
		const plan = planArchiveDeletion(requestedIds, nodesById, childrenByParent, deleteRewindIds);
		const titleCache = /* @__PURE__ */ new Map();
		const titleFor = (id) => {
			if (titleCache.has(id)) return titleCache.get(id) ?? null;
			const snapshot = snapshotById.get(id);
			const title = snapshot === void 0 ? null : readSessionTitle(this.ctx, snapshot.header);
			titleCache.set(id, title);
			return title;
		};
		const originFor = (id) => snapshotById.get(id)?.header.origin ?? null;
		const targets = plan.targets.map((id) => {
			const snapshot = snapshotById.get(id);
			const node = nodesById.get(id);
			const ref = workspaceFor(workspaceMap, workspaces, id, snapshot?.header.cwd ?? null);
			const location = snapshot?.location;
			return {
				sessionId: id,
				title: titleFor(id),
				cwd: snapshot?.header.cwd ?? null,
				origin: snapshot?.header.origin ?? null,
				workspaceId: ref.workspaceId,
				workspaceTitle: ref.workspaceTitle,
				path: location?.kind === "jsonl" ? location.path : null,
				sizeBytes: sizeById.get(id) ?? 0,
				createdAt: snapshot?.header.createdAt ?? node?.createdAt ?? null,
				live: isSessionLive(this.ctx, id),
				missingOnDisk: snapshot === void 0
			};
		});
		const cascade = plan.cascade.map((item) => {
			const snapshot = snapshotById.get(item.sessionId);
			const node = nodesById.get(item.sessionId);
			const location = snapshot?.location;
			const origin = node?.origin === "side" ? "side" : "subagent";
			return {
				sessionId: item.sessionId,
				title: titleFor(item.sessionId),
				origin,
				parentSessionId: item.parentSessionId,
				rootSessionId: item.rootSessionId,
				depth: item.depth,
				path: location?.kind === "jsonl" ? location.path : null,
				sizeBytes: sizeById.get(item.sessionId) ?? 0,
				createdAt: snapshot?.header.createdAt ?? node?.createdAt ?? null,
				live: isSessionLive(this.ctx, item.sessionId)
			};
		});
		const rewindBlockers = plan.rewindBlockers.map((item) => {
			const snapshot = snapshotById.get(item.sessionId);
			const node = nodesById.get(item.sessionId);
			const location = snapshot?.location;
			return {
				sessionId: item.sessionId,
				title: titleFor(item.sessionId),
				cwd: snapshot?.header.cwd ?? null,
				parentSessionId: item.parentSessionId,
				rootSessionId: item.rootSessionId,
				depth: item.depth,
				path: location?.kind === "jsonl" ? location.path : null,
				sizeBytes: sizeById.get(item.sessionId) ?? 0,
				createdAt: snapshot?.header.createdAt ?? node?.createdAt ?? null,
				archived: archivedIds.has(item.sessionId),
				live: isSessionLive(this.ctx, item.sessionId),
				cascadeCount: item.cascadeCount,
				cascadeBytes: item.cascadeBytes,
				selectedForDelete: item.selectedForDelete
			};
		});
		const scheduleBlockers = await this.findScheduleBlockers(plan.deletionSet, signal);
		const gate = await checkStopGate(this.ctx, {
			sessionIds: [...plan.deletionSet],
			tracker: this.agentTracker,
			resolveTitle: titleFor,
			resolveOrigin: originFor,
			ignoreScheduleActivity: true,
			includeSubagentCatalogRoots: plan.targets,
			signal
		});
		const cascadeSubagentCount = cascade.filter((item) => item.origin === "subagent").length;
		const cascadeSideCount = cascade.filter((item) => item.origin === "side").length;
		const includedRewindCount = rewindBlockers.filter((blocker) => blocker.selectedForDelete).length;
		let totalBytes = 0;
		for (const id of plan.deletionSet) totalBytes += sizeById.get(id) ?? 0;
		const summary = {
			targetCount: targets.length,
			cascadeSubagentCount,
			cascadeSideCount,
			includedRewindCount,
			totalDeleteCount: plan.deletionSet.size,
			totalBytes,
			canExecute: gate.blockers.length === 0,
			hasRewindBlockers: rewindBlockers.length > 0,
			requiredScheduleCount: scheduleBlockers.filter((blocker) => blocker.required).length,
			optionalScheduleCount: scheduleBlockers.filter((blocker) => !blocker.required).length
		};
		return {
			result: {
				backend: "jsonl",
				targets,
				cascade,
				rewindBlockers,
				scheduleBlockers,
				activeBlockers: gate.blockers,
				idleLiveSessions: gate.idleLiveSessions,
				summary,
				inspectedAt: Date.now()
			},
			plan,
			nodesById,
			snapshotById,
			sizeById,
			titleFor
		};
	}
	async findScheduleBlockers(deletionSet, signal) {
		const schedule = optionalService$4(this.ctx, "schedule");
		if (schedule === void 0) return [];
		const tasks = await fetchAllScheduleTasks$1(schedule, signal);
		const blockers = [];
		for (const task of tasks) {
			const target = task.target;
			let direct = false;
			let targetSessionId = null;
			const matched = /* @__PURE__ */ new Set();
			if (target.kind === "session" || target.kind === "new_once") {
				targetSessionId = String(target.sessionId);
				if (deletionSet.has(targetSessionId)) {
					direct = true;
					matched.add(targetSessionId);
				}
			}
			for (const sid of task.involvedSessionIds ?? []) {
				const id = String(sid);
				if (deletionSet.has(id)) matched.add(id);
			}
			if (matched.size === 0) continue;
			const relation = direct ? "direct" : "involved";
			const status = task.status;
			blockers.push({
				id: String(task.id),
				title: task.title,
				status,
				relation,
				targetKind: target.kind,
				targetSessionId,
				matchedSessionIds: [...matched],
				required: relation === "direct" && (status === "active" || status === "paused"),
				scheduledAt: typeof task.scheduledAt === "string" ? task.scheduledAt : null
			});
		}
		return blockers;
	}
	async cleanStorageDomains(sessionId, cleanedDomains) {
		const storageDomain = optionalService$4(this.ctx, "storageDomain");
		if (storageDomain === void 0 || typeof storageDomain.get !== "function") return;
		for (const [domainName, tableName] of [["session_projcache", "sessions"], ["session_auto_resume", "running"]]) try {
			const domain = storageDomain.get(domainName);
			if (domain === void 0) continue;
			if (await domain.table(tableName).delete(sessionId) === true) cleanedDomains[domainName] = (cleanedDomains[domainName] ?? 0) + 1;
		} catch {}
	}
};
// lib/types/server/attachments/image-probe.js
/**
* Zero-dependency image header probing for the four normalized DSH image
* formats (PNG, GIF, WebP, JPEG). Only the first 64 KiB of a file is read.
*/
const UNKNOWN = {
	mediaType: null,
	width: null,
	height: null
};
const PROBE_BYTES = 65536;
const PNG_SIGNATURE = [
	137,
	80,
	78,
	71,
	13,
	10,
	26,
	10
];
function matchesBytes(buf, offset, expected) {
	if (offset < 0 || buf.length < offset + expected.length) return false;
	for (let index = 0; index < expected.length; index += 1) if (buf[offset + index] !== expected[index]) return false;
	return true;
}
function matchesAscii(buf, offset, expected) {
	if (buf.length < offset + expected.length) return false;
	for (let index = 0; index < expected.length; index += 1) if (buf[offset + index] !== expected.charCodeAt(index)) return false;
	return true;
}
function readU16BE(buf, offset) {
	return buf[offset] << 8 | buf[offset + 1];
}
function readU16LE(buf, offset) {
	return buf[offset] | buf[offset + 1] << 8;
}
function readU24LE(buf, offset) {
	return buf[offset] | buf[offset + 1] << 8 | buf[offset + 2] << 16;
}
function readU32BE(buf, offset) {
	return (buf[offset] << 24 | buf[offset + 1] << 16 | buf[offset + 2] << 8 | buf[offset + 3]) >>> 0;
}
function readU32LE(buf, offset) {
	return (buf[offset] | buf[offset + 1] << 8 | buf[offset + 2] << 16 | buf[offset + 3] << 24) >>> 0;
}
function probePng(buf) {
	if (buf.length < 24) return {
		mediaType: "image/png",
		width: null,
		height: null
	};
	return {
		mediaType: "image/png",
		width: readU32BE(buf, 16),
		height: readU32BE(buf, 20)
	};
}
function probeGif(buf) {
	if (buf.length < 10) return {
		mediaType: "image/gif",
		width: null,
		height: null
	};
	return {
		mediaType: "image/gif",
		width: readU16LE(buf, 6),
		height: readU16LE(buf, 8)
	};
}
function probeWebp(buf) {
	if (buf.length < 16) return {
		mediaType: "image/webp",
		width: null,
		height: null
	};
	if (matchesAscii(buf, 12, "VP8 ")) {
		let start = -1;
		if (buf.length >= 30 && buf[23] === 157 && buf[24] === 1 && buf[25] === 42) start = 23;
		else {
			const limit = Math.min(buf.length - 7, 36);
			for (let index = 20; index <= limit; index += 1) if (buf[index] === 157 && buf[index + 1] === 1 && buf[index + 2] === 42) {
				start = index;
				break;
			}
		}
		if (start >= 0) return {
			mediaType: "image/webp",
			width: readU16LE(buf, start + 3) & 16383,
			height: readU16LE(buf, start + 5) & 16383
		};
		return {
			mediaType: "image/webp",
			width: null,
			height: null
		};
	}
	if (matchesAscii(buf, 12, "VP8L")) {
		if (buf.length >= 25 && buf[20] === 47) {
			const bits = readU32LE(buf, 21);
			return {
				mediaType: "image/webp",
				width: (bits & 16383) + 1,
				height: (bits >>> 14 & 16383) + 1
			};
		}
		return {
			mediaType: "image/webp",
			width: null,
			height: null
		};
	}
	if (matchesAscii(buf, 12, "VP8X")) {
		if (buf.length >= 30) return {
			mediaType: "image/webp",
			width: readU24LE(buf, 24) + 1,
			height: readU24LE(buf, 27) + 1
		};
		return {
			mediaType: "image/webp",
			width: null,
			height: null
		};
	}
	return {
		mediaType: "image/webp",
		width: null,
		height: null
	};
}
function isJpegStandaloneMarker(marker) {
	return marker === 1 || marker >= 208 && marker <= 217;
}
function isJpegSofMarker(marker) {
	return marker >= 192 && marker <= 207 && marker !== 196 && marker !== 200 && marker !== 204;
}
function probeJpeg(buf) {
	const length = buf.length;
	let position = 2;
	while (position + 1 < length) {
		if (buf[position] !== 255) {
			position += 1;
			continue;
		}
		let markerPosition = position + 1;
		while (markerPosition < length && buf[markerPosition] === 255) markerPosition += 1;
		if (markerPosition >= length) break;
		const marker = buf[markerPosition];
		if (marker === 0) {
			position = markerPosition + 1;
			continue;
		}
		if (marker === 217 || marker === 218) break;
		if (isJpegStandaloneMarker(marker)) {
			position = markerPosition + 1;
			continue;
		}
		if (markerPosition + 2 >= length) break;
		const segmentLength = readU16BE(buf, markerPosition + 1);
		if (segmentLength < 2) break;
		if (isJpegSofMarker(marker)) {
			if (segmentLength < 7 || markerPosition + 7 >= length) return {
				mediaType: "image/jpeg",
				width: null,
				height: null
			};
			return {
				mediaType: "image/jpeg",
				height: readU16BE(buf, markerPosition + 4),
				width: readU16BE(buf, markerPosition + 6)
			};
		}
		position = markerPosition + 1 + segmentLength;
	}
	return {
		mediaType: "image/jpeg",
		width: null,
		height: null
	};
}
/**
* Probe one encoded image buffer without decoding pixels.
* @param buf - complete encoded bytes, or at least the leading header bytes.
* @returns the detected media type and intrinsic dimensions when readable.
*/
function probeImageBuffer(buf) {
	if (buf.length === 0) return UNKNOWN;
	if (matchesBytes(buf, 0, PNG_SIGNATURE)) return probePng(buf);
	if (matchesAscii(buf, 0, "GIF87a") || matchesAscii(buf, 0, "GIF89a")) return probeGif(buf);
	if (matchesAscii(buf, 0, "RIFF") && matchesAscii(buf, 8, "WEBP")) return probeWebp(buf);
	if (buf.length >= 2 && buf[0] === 255 && buf[1] === 216) return probeJpeg(buf);
	return UNKNOWN;
}
/**
* Probe one image file by reading at most its first 64 KiB.
* @param filePath - absolute host path of the object file.
* @returns probed metadata; unreadable files yield all-null metadata.
*/
async function probeImageFile(filePath) {
	let handle;
	try {
		handle = await open(filePath, "r");
		const buffer = Buffer.allocUnsafe(PROBE_BYTES);
		let total = 0;
		while (total < buffer.length) {
			const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
			if (bytesRead <= 0) break;
			total += bytesRead;
		}
		return probeImageBuffer(buffer.subarray(0, total));
	} catch {
		return UNKNOWN;
	} finally {
		if (handle !== void 0) try {
			await handle.close();
		} catch {}
	}
}
// lib/types/server/attachments/reference-scanner.js
/**
* Conservative superset reference scanner for unreferenced attachment
* cleanup. References are only collected from structured `attachmentId`
* properties and from the inbox projection row; never from arbitrary text.
*/
/** Exact content-addressed attachment id pattern. */
const ATTACHMENT_ID_PATTERN = /^sha256:([0-9a-f]{64})$/;
/** Conservative line-level fallback for damaged JSONL rows. */
const FALLBACK_LINE_REGEX = /"attachmentId"\s*:\s*"(sha256:[0-9a-f]{64})"/g;
const MAX_SCAN_DEPTH = 64;
const SCAN_CONCURRENCY = 4;
const zstdDecompressAsync$1 = promisify(zstdDecompress);
const SESSION_LOG_FILENAME = /^session.*\.jsonl(?:\.zstd)?$/;
function abortError$4(signal) {
	const reason = signal?.reason;
	if (reason instanceof Error) return reason;
	const error = /* @__PURE__ */ new Error("Attachment reference scan cancelled");
	error.name = "AbortError";
	return error;
}
function throwIfAborted$2(signal) {
	if (signal?.aborted === true) throw abortError$4(signal);
}
function isSessionLogFilename(name) {
	return SESSION_LOG_FILENAME.test(name);
}
function optionalService$3(ctx, name) {
	const getter = ctx.get;
	if (typeof getter === "function") try {
		const value = getter.call(ctx, name);
		if (value !== void 0) return value;
	} catch {}
	try {
		return ctx[name];
	} catch {
		return;
	}
}
function collectValue(value, out, depth, state) {
	if (depth > MAX_SCAN_DEPTH) return;
	if (typeof value !== "object" || value === null) return;
	if (state.seen.has(value)) return;
	state.seen.add(value);
	if (Array.isArray(value)) {
		for (const item of value) collectValue(item, out, depth + 1, state);
		return;
	}
	for (const key of Object.keys(value)) {
		const child = value[key];
		if (key === "attachmentId" && typeof child === "string" && ATTACHMENT_ID_PATTERN.test(child)) out.add(child);
		collectValue(child, out, depth + 1, state);
	}
}
/**
* Recursively collect structured `attachmentId` values from any JSON value.
* Only a property literally named `attachmentId` whose value matches
* {@link ATTACHMENT_ID_PATTERN} is accepted; free-form text is ignored.
* @param value - parsed JSON value, session event list, or projection state.
* @param out - set receiving every referenced attachment id.
*/
function collectAttachmentIdsFromValue(value, out) {
	collectValue(value, out, 0, { seen: /* @__PURE__ */ new WeakSet() });
}
/**
* Scan JSONL text line by line. Lines without the literal `attachmentId`
* token are skipped; damaged lines fall back to the conservative regex.
* @param text - plaintext JSONL content.
* @param out - set receiving every referenced attachment id.
*/
function collectAttachmentIdsFromJsonl(text, out) {
	for (const line of text.split("\n")) {
		if (!line.includes("attachmentId")) continue;
		let parsed;
		let validJson = true;
		try {
			parsed = JSON.parse(line);
		} catch {
			validJson = false;
		}
		if (validJson) {
			collectAttachmentIdsFromValue(parsed, out);
			continue;
		}
		FALLBACK_LINE_REGEX.lastIndex = 0;
		for (;;) {
			const match = FALLBACK_LINE_REGEX.exec(line);
			if (match === null) break;
			if (match[1] !== void 0) out.add(match[1]);
		}
		FALLBACK_LINE_REGEX.lastIndex = 0;
	}
}
/**
* Cached attachment reference scanner for live and persisted sessions.
*/
var AttachmentReferenceScanner = class {
	cache = /* @__PURE__ */ new Map();
	/**
	* Scan every live session, persisted session artifact, disk-fallback
	* session directory, and the projection cache inbox rows.
	* @param ctx - host context providing sessions and persistence services.
	* @param options - cancellation and additional session root directories.
	* @returns referenced ids, inspected session count, and unreadable logs.
	*/
	async scanReferences(ctx, options = {}) {
		const signal = options.signal;
		throwIfAborted$2(signal);
		const referencedIds = /* @__PURE__ */ new Set();
		const unreadableSessions = [];
		const scannedSessionKeys = /* @__PURE__ */ new Set();
		await this.scanLiveSessions(ctx, referencedIds, unreadableSessions, scannedSessionKeys, signal);
		const snapshots = await ctx.sessionPersistence.list({ signal });
		throwIfAborted$2(signal);
		const files = /* @__PURE__ */ new Map();
		const knownDirs = /* @__PURE__ */ new Map();
		const roots = /* @__PURE__ */ new Set();
		const addFile = (path, sessionId) => {
			const key = resolve(path);
			if (!files.has(key)) files.set(key, {
				path,
				sessionId
			});
		};
		for (const snapshot of snapshots) {
			throwIfAborted$2(signal);
			const id = String(snapshot.header.id);
			scannedSessionKeys.add(id);
			const location = snapshot.location;
			if (location?.kind === "jsonl") {
				const dir = dirname(location.path);
				knownDirs.set(resolve(dir), id);
				addFile(location.path, id);
				roots.add(resolve(dirname(dirname(dirname(location.path)))));
				await this.enumerateSessionDirectory(dir, id, addFile);
			} else await this.scanNonJsonlSnapshot(ctx, snapshot.header.id, location?.path ?? null, referencedIds, unreadableSessions, signal);
		}
		for (const root of options.extraSessionRoots ?? []) if (typeof root === "string" && root.length > 0) roots.add(resolve(root));
		for (const root of roots) {
			throwIfAborted$2(signal);
			await this.discoverSessionRoot(root, knownDirs, addFile, scannedSessionKeys);
		}
		const entries = [...files.values()];
		let completedEntries = 0;
		options.onProgress?.({
			completed: 0,
			total: entries.length
		});
		let nextIndex = 0;
		const worker = async () => {
			for (;;) {
				throwIfAborted$2(signal);
				const index = nextIndex;
				nextIndex += 1;
				if (index >= entries.length) return;
				const entry = entries[index];
				if (entry !== void 0) {
					await this.scanJsonlFile(entry, referencedIds, unreadableSessions, signal);
					completedEntries += 1;
					options.onProgress?.({
						completed: completedEntries,
						total: entries.length
					});
				}
			}
		};
		const workerCount = Math.min(SCAN_CONCURRENCY, entries.length);
		const rejected = (await Promise.allSettled(Array.from({ length: workerCount }, () => worker()))).find((result) => result.status === "rejected");
		if (rejected !== void 0) throw rejected.reason;
		const scannedPaths = /* @__PURE__ */ new Set();
		for (const entry of entries) scannedPaths.add(entry.path);
		for (const cachedPath of [...this.cache.keys()]) if (!scannedPaths.has(cachedPath)) this.cache.delete(cachedPath);
		this.scanProjectionCache(ctx, referencedIds, signal);
		throwIfAborted$2(signal);
		unreadableSessions.sort((a, b) => {
			if (a.sessionId !== b.sessionId) return a.sessionId < b.sessionId ? -1 : 1;
			const aPath = a.path ?? "";
			const bPath = b.path ?? "";
			if (aPath !== bPath) return aPath < bPath ? -1 : 1;
			return a.message < b.message ? -1 : a.message > b.message ? 1 : 0;
		});
		return {
			referencedIds,
			scannedSessions: scannedSessionKeys.size,
			unreadableSessions
		};
	}
	async scanLiveSessions(ctx, referencedIds, unreadableSessions, scannedSessionKeys, signal) {
		const sessions = optionalService$3(ctx, "sessions");
		const listFn = sessions?.list;
		let liveSessions = [];
		if (typeof listFn === "function") try {
			const listed = listFn.call(sessions);
			if (Array.isArray(listed)) liveSessions = listed;
		} catch (error) {
			if (signal?.aborted === true) throw abortError$4(signal);
			unreadableSessions.push({
				sessionId: "sessions",
				path: null,
				message: errorMessage(error)
			});
			return;
		}
		for (const session of liveSessions) {
			throwIfAborted$2(signal);
			const id = String(session.id ?? "");
			scannedSessionKeys.add(id);
			const readEvents = session.readEvents;
			if (typeof readEvents !== "function") continue;
			try {
				collectAttachmentIdsFromValue(await readEvents.call(session), referencedIds);
			} catch (error) {
				if (signal?.aborted === true) throw abortError$4(signal);
				unreadableSessions.push({
					sessionId: id,
					path: null,
					message: errorMessage(error)
				});
			}
		}
	}
	async scanNonJsonlSnapshot(ctx, id, path, referencedIds, unreadableSessions, signal) {
		let handle;
		try {
			handle = await ctx.sessionPersistence.open(SessionId(id), "read", { signal });
			collectAttachmentIdsFromValue((await handle.read(0)).events, referencedIds);
		} catch (error) {
			if (signal?.aborted === true) throw abortError$4(signal);
			unreadableSessions.push({
				sessionId: id,
				path,
				message: errorMessage(error)
			});
		} finally {
			if (handle !== void 0) try {
				await handle.close();
			} catch {}
		}
	}
	async enumerateSessionDirectory(dir, sessionId, addFile) {
		let entries;
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (!entry.isFile()) continue;
			if (!isSessionLogFilename(entry.name)) continue;
			addFile(join(dir, entry.name), sessionId);
		}
	}
	async discoverSessionRoot(root, knownDirs, addFile, scannedSessionKeys) {
		let projects;
		try {
			projects = await readdir(root, { withFileTypes: true });
		} catch {
			return;
		}
		for (const project of projects) {
			if (!project.isDirectory()) continue;
			const projectPath = join(root, project.name);
			let sessionDirs;
			try {
				sessionDirs = await readdir(projectPath, { withFileTypes: true });
			} catch {
				continue;
			}
			for (const sessionEntry of sessionDirs) {
				if (!sessionEntry.isDirectory()) continue;
				const dirPath = join(projectPath, sessionEntry.name);
				let entries;
				try {
					entries = await readdir(dirPath, { withFileTypes: true });
				} catch {
					continue;
				}
				const logPaths = [];
				for (const entry of entries) {
					if (!entry.isFile()) continue;
					if (!isSessionLogFilename(entry.name)) continue;
					logPaths.push(join(dirPath, entry.name));
				}
				if (logPaths.length === 0) continue;
				const dirKey = resolve(dirPath);
				const knownId = knownDirs.get(dirKey);
				const fallbackId = basename(dirPath);
				if (knownId === void 0) scannedSessionKeys.add(fallbackId);
				for (const logPath of logPaths) addFile(logPath, knownId ?? fallbackId);
			}
		}
	}
	async scanJsonlFile(entry, referencedIds, unreadableSessions, signal) {
		const path = entry.path;
		try {
			const info = await stat(path);
			const cached = this.cache.get(path);
			let ids;
			if (cached !== void 0 && cached.mtimeMs === info.mtimeMs && cached.size === info.size) ids = cached.ids;
			else {
				const fresh = /* @__PURE__ */ new Set();
				if (path.endsWith(".zstd")) {
					const compressed = signal === void 0 ? await readFile(path) : await readFile(path, { signal });
					collectAttachmentIdsFromJsonl((await zstdDecompressAsync$1(compressed)).toString("utf8"), fresh);
				} else collectAttachmentIdsFromJsonl(signal === void 0 ? await readFile(path, "utf8") : await readFile(path, {
					encoding: "utf8",
					signal
				}), fresh);
				ids = fresh;
				this.cache.set(path, {
					mtimeMs: info.mtimeMs,
					size: info.size,
					ids: fresh
				});
			}
			for (const id of ids) referencedIds.add(id);
		} catch (error) {
			if (signal?.aborted === true) throw abortError$4(signal);
			this.cache.delete(path);
			unreadableSessions.push({
				sessionId: entry.sessionId,
				path,
				message: errorMessage(error)
			});
		}
	}
	scanProjectionCache(ctx, referencedIds, signal) {
		const storageDomain = optionalService$3(ctx, "storageDomain");
		if (storageDomain === void 0) return;
		try {
			const getDomain = storageDomain.get;
			if (typeof getDomain !== "function") return;
			const domain = getDomain.call(storageDomain, "session_projcache");
			if (typeof domain !== "object" || domain === null) return;
			const tableFn = domain.table;
			if (typeof tableFn !== "function") return;
			const table = tableFn.call(domain, "sessions");
			if (typeof table !== "object" || table === null) return;
			const entriesFn = table.entries;
			if (typeof entriesFn !== "function") return;
			const iterator = entriesFn.call(table);
			if (typeof iterator !== "object" || iterator === null || typeof iterator[Symbol.iterator] !== "function") return;
			for (const pair of iterator) {
				throwIfAborted$2(signal);
				if (!Array.isArray(pair)) continue;
				const value = pair[1];
				if (typeof value !== "object" || value === null) continue;
				const rows = value.rows;
				if (typeof rows !== "object" || rows === null) continue;
				const inbox = rows.inbox;
				if (typeof inbox !== "object" || inbox === null) continue;
				const val = inbox.val;
				if (val === void 0) continue;
				collectAttachmentIdsFromValue(val, referencedIds);
			}
		} catch {
			if (signal?.aborted === true) throw abortError$4(signal);
		}
	}
};
// lib/types/server/attachments/attachment-service.js
/**
* Local content-addressed attachment scanning, image preview, and manual
* safe cleanup. Cleanup is deliberately conservative: references are
* re-scanned right before deletion, running agents block the operation,
* unreadable session logs require explicit acknowledgment, and recent
* objects stay protected by a grace period.
*/
/** Default protection window for freshly written unreferenced objects. */
const DEFAULT_GRACE_MINUTES = 60;
/** Maximum configurable grace period (30 days). */
const MAX_GRACE_MINUTES = 43200;
const HEX2 = /^[0-9a-f]{2}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const UNSUPPORTED_REASON = "The local content-addressed attachment store is not available in this host.";
function abortError$3(signal) {
	const reason = signal?.reason;
	if (reason instanceof Error) return reason;
	const error = /* @__PURE__ */ new Error("Attachment operation cancelled");
	error.name = "AbortError";
	return error;
}
function throwIfAborted$1(signal) {
	if (signal?.aborted === true) throw abortError$3(signal);
}
function isErrnoCode$1(error, code) {
	return typeof error === "object" && error !== null && error.code === code;
}
function optionalService$2(ctx, name) {
	const getter = ctx.get;
	if (typeof getter === "function") try {
		const value = getter.call(ctx, name);
		if (value !== void 0) return value;
	} catch {}
	try {
		return ctx[name];
	} catch {
		return;
	}
}
function isSafeLeafName(name) {
	return name.length > 0 && name !== "." && name !== ".." && !name.includes("/") && !name.includes("\0");
}
async function lstatOrNull(path) {
	try {
		return await lstat(path);
	} catch (error) {
		if (isErrnoCode$1(error, "ENOENT") || isErrnoCode$1(error, "ENOTDIR")) return null;
		throw error;
	}
}
async function readRealDirectoryEntries(dirPath) {
	const info = await lstatOrNull(dirPath);
	if (info === null || !info.isDirectory() || info.isSymbolicLink()) return null;
	try {
		return await readdir(dirPath, { withFileTypes: true });
	} catch (error) {
		if (isErrnoCode$1(error, "ENOENT") || isErrnoCode$1(error, "ENOTDIR")) return null;
		throw error;
	}
}
function inodeKey(info, fallbackPath) {
	return info.ino !== 0 ? `${info.dev}:${info.ino}` : fallbackPath;
}
/**
* Normalize an optional grace-period value in minutes.
* @param value - caller-supplied value; undefined selects the 60 minute default.
* @returns a finite non-negative number clamped to the 30 day maximum.
*/
function normalizeGraceMinutes(value) {
	if (value === void 0) return 60;
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new SessionManagerError("invalid_request", "graceMinutes must be a non-negative finite number.");
	return Math.min(Math.max(0, value), MAX_GRACE_MINUTES);
}
function normalizeAttachmentIds(value) {
	if (!Array.isArray(value) || value.length === 0) throw new SessionManagerError("invalid_request", "attachmentIds must be a non-empty array of non-empty strings.");
	const seen = /* @__PURE__ */ new Set();
	const ids = [];
	for (const item of value) {
		if (typeof item !== "string" || item.trim().length === 0) throw new SessionManagerError("invalid_request", "attachmentIds must be a non-empty array of non-empty strings.");
		if (seen.has(item)) continue;
		seen.add(item);
		ids.push(item);
	}
	return ids;
}
function compareAttachmentItems(a, b) {
	if (a.sizeBytes !== b.sizeBytes) return b.sizeBytes - a.sizeBytes;
	if (a.modifiedAt !== b.modifiedAt) return b.modifiedAt - a.modifiedAt;
	return a.attachmentId < b.attachmentId ? -1 : a.attachmentId > b.attachmentId ? 1 : 0;
}
function sumBytes(items) {
	let total = 0;
	for (const item of items) total += item.sizeBytes;
	return total;
}
async function removeEmptyDirectories(root, hash) {
	const sub = hash.slice(0, 2);
	const dirs = [
		join(root, "files", sub, hash),
		join(root, "files", sub),
		join(root, "file-objects", sub),
		join(root, "objects", sub)
	];
	for (const dir of dirs) try {
		await rmdir(dir);
	} catch {}
}
/**
* Scan, preview, and safely clean unreferenced local attachments.
*
* Cleanup is intentionally conservative: running agents block the operation,
* references are re-scanned immediately before deletion, unreadable session
* logs require explicit opt-in, and objects modified within the grace period
* are skipped. A per-instance `cleaning` flag and the hub's
* `fs:attachments` write lock serialize destructive runs.
*/
var AttachmentCleanupService = class {
	ctx;
	options;
	scanner = new AttachmentReferenceScanner();
	cleaning = false;
	lastScan = null;
	constructor(ctx, options = {}) {
		this.ctx = ctx;
		this.options = options;
	}
	/** Return the cached scan result if available and matching `graceMinutes`. */
	getCachedScan(graceMinutes) {
		if (this.lastScan === null) return null;
		if (graceMinutes !== void 0) {
			if (normalizeGraceMinutes(graceMinutes) !== this.lastScan.graceMinutes) return null;
		}
		return {
			...this.lastScan.result,
			fromCache: true
		};
	}
	/** Clear the cached attachment scan result. */
	invalidateScanCache() {
		this.lastScan = null;
	}
	/** Schedule a deduplicated background attachment scan through `PluginTaskHub`. */
	startBackgroundScan(taskHub, options = {}) {
		const graceMinutes = normalizeGraceMinutes(options.graceMinutes);
		if (options.force === true) this.invalidateScanCache();
		const handle = taskHub.submit({
			domain: "attachments",
			kind: "attachments_scan",
			title: "Scan unreferenced attachments",
			cancellable: true,
			indeterminate: true,
			locks: [{
				resource: "fs:attachments",
				mode: "read"
			}, {
				resource: "fs:sessions",
				mode: "read"
			}],
			dedupeKey: "attachments:scan",
			run: (taskCtx) => this.scanAttachments({
				graceMinutes,
				signal: taskCtx.signal,
				onProgress: (patch) => taskCtx.updateProgress(patch)
			}),
			onSummary: (result) => ({
				unreferencedCount: result.unreferencedCount,
				reclaimableBytes: result.unreferencedBytes,
				protectedRecentCount: result.protectedRecentCount,
				totalObjects: result.totalObjects
			})
		});
		handle.promise.catch(() => {});
		return {
			task: handle.task,
			reused: handle.reused
		};
	}
	now() {
		return this.options.now?.() ?? Date.now();
	}
	/** Resolve the local content-addressed attachment root, when available. */
	resolveAttachmentRoot() {
		const override = this.options.rootOverride;
		if (typeof override === "string" && override.trim().length > 0) return override;
		const attachments = optionalService$2(this.ctx, "attachments");
		if (typeof attachments !== "object" || attachments === null) return null;
		const root = attachments.root;
		if (typeof root === "string" && root.trim().length > 0) return root;
		return null;
	}
	/** Whether this host exposes a local attachment store this service can manage. */
	isSupported() {
		return this.resolveAttachmentRoot() !== null;
	}
	listRunningAgents() {
		const agents = optionalService$2(this.ctx, "agents");
		if (typeof agents !== "object" || agents === null) return [];
		const listFn = agents.list;
		if (typeof listFn !== "function") return [];
		let listed;
		try {
			listed = listFn.call(agents);
		} catch {
			return [];
		}
		if (!Array.isArray(listed)) return [];
		const running = [];
		for (const agent of listed) {
			if (typeof agent !== "object" || agent === null) continue;
			if (agent.status !== "running") continue;
			running.push(agent);
		}
		return running;
	}
	assertNoRunningAgents() {
		const running = this.listRunningAgents();
		if (running.length === 0) return;
		throw new SessionActiveError(running.map((agent) => {
			const id = String(agent.id ?? agent.session?.id ?? "");
			return {
				sessionId: id,
				sessionTitle: null,
				kind: "agent_running",
				detail: `Session "${id}" has an agent that is currently running; wait for it to stop before cleaning attachments.`
			};
		}));
	}
	/**
	* Scan local attachment objects and classify them by reference and age.
	* @param options - grace period and cancellation signal.
	* @returns the scan result, or an unsupported result when no local store exists.
	*/
	async scanAttachments(options = {}) {
		const gracePeriodMinutes = normalizeGraceMinutes(options.graceMinutes);
		const startedAt = this.now();
		throwIfAborted$1(options.signal);
		const root = this.resolveAttachmentRoot();
		const runningSessionCount = this.listRunningAgents().length;
		if (root === null) {
			const finishedAt = this.now();
			const unsupported = {
				supported: false,
				unsupportedReason: UNSUPPORTED_REASON,
				rootPath: null,
				gracePeriodMinutes,
				totalObjects: 0,
				totalBytes: 0,
				referencedCount: 0,
				unreferenced: [],
				protectedRecent: [],
				unreferencedCount: 0,
				unreferencedBytes: 0,
				protectedRecentCount: 0,
				protectedRecentBytes: 0,
				scannedSessions: 0,
				runningSessionCount,
				unreadableSessions: [],
				durationMs: Math.max(0, finishedAt - startedAt),
				scannedAt: finishedAt
			};
			this.lastScan = {
				result: unsupported,
				graceMinutes: gracePeriodMinutes,
				scannedAt: finishedAt
			};
			return unsupported;
		}
		let items;
		let refs;
		if (options.onProgress !== void 0) {
			options.onProgress({
				stage: "enumerating",
				completed: 0,
				total: 0,
				indeterminate: true
			});
			items = await this.enumerateAttachments(root, options.signal);
			throwIfAborted$1(options.signal);
			options.onProgress({
				stage: "scanning_refs",
				completed: 0,
				total: 0,
				indeterminate: true
			});
			refs = await this.scanner.scanReferences(this.ctx, {
				...options.signal === void 0 ? {} : { signal: options.signal },
				...this.options.extraSessionRoots === void 0 ? {} : { extraSessionRoots: this.options.extraSessionRoots },
				onProgress: ({ completed, total }) => {
					options.onProgress?.({
						stage: "scanning_refs",
						completed,
						total,
						indeterminate: total <= 0
					});
				}
			});
		} else [items, refs] = await Promise.all([this.enumerateAttachments(root, options.signal), this.scanner.scanReferences(this.ctx, {
			...options.signal === void 0 ? {} : { signal: options.signal },
			...this.options.extraSessionRoots === void 0 ? {} : { extraSessionRoots: this.options.extraSessionRoots }
		})]);
		throwIfAborted$1(options.signal);
		const cutoff = startedAt - gracePeriodMinutes * 6e4;
		const unreferenced = [];
		const protectedRecent = [];
		let referencedCount = 0;
		let totalBytes = 0;
		for (const item of items) totalBytes += item.sizeBytes;
		options.onProgress?.({
			stage: "classifying",
			completed: 0,
			total: items.length,
			indeterminate: items.length === 0
		});
		let processedCount = 0;
		for (const item of items) {
			throwIfAborted$1(options.signal);
			if (refs.referencedIds.has(item.attachmentId)) {
				referencedCount += 1;
				processedCount += 1;
				options.onProgress?.({
					stage: "classifying",
					completed: processedCount,
					total: items.length,
					indeterminate: false
				});
				continue;
			}
			const inGracePeriod = item.modifiedAt > cutoff;
			const entry = {
				attachmentId: item.attachmentId,
				kind: item.kind,
				sizeBytes: item.sizeBytes,
				modifiedAt: item.modifiedAt,
				inGracePeriod,
				mediaType: null,
				width: null,
				height: null,
				fileNames: item.fileNames,
				path: item.path,
				previewable: false
			};
			if (item.kind === "image") {
				const probe = await probeImageFile(item.path);
				entry.mediaType = probe.mediaType;
				entry.width = probe.width;
				entry.height = probe.height;
				entry.previewable = probe.mediaType !== null;
			}
			if (inGracePeriod) protectedRecent.push(entry);
			else unreferenced.push(entry);
			processedCount += 1;
			options.onProgress?.({
				stage: "classifying",
				completed: processedCount,
				total: items.length,
				indeterminate: false
			});
		}
		unreferenced.sort(compareAttachmentItems);
		protectedRecent.sort(compareAttachmentItems);
		const finishedAt = this.now();
		const result = {
			supported: true,
			unsupportedReason: null,
			rootPath: root,
			gracePeriodMinutes,
			totalObjects: items.length,
			totalBytes,
			referencedCount,
			unreferenced,
			protectedRecent,
			unreferencedCount: unreferenced.length,
			unreferencedBytes: sumBytes(unreferenced),
			protectedRecentCount: protectedRecent.length,
			protectedRecentBytes: sumBytes(protectedRecent),
			scannedSessions: refs.scannedSessions,
			runningSessionCount,
			unreadableSessions: refs.unreadableSessions,
			durationMs: Math.max(0, finishedAt - startedAt),
			scannedAt: finishedAt
		};
		this.lastScan = {
			result,
			graceMinutes: gracePeriodMinutes,
			scannedAt: finishedAt
		};
		return result;
	}
	/**
	* Read one previewable image object's bytes and verified media type.
	* @param attachmentId - content-addressed image id.
	* @param signal - optional cancellation signal.
	* @returns the exact stored bytes and their probed media type.
	*/
	async readPreview(attachmentId, signal) {
		const root = this.resolveAttachmentRoot();
		if (root === null) throw new UnsupportedBackendError("Image preview is only supported for the local content-addressed attachment store.");
		const hash = (typeof attachmentId === "string" ? ATTACHMENT_ID_PATTERN.exec(attachmentId) : null)?.[1];
		if (hash === void 0) throw new SessionManagerError("invalid_request", "attachment id must match \"sha256:<64 lowercase hex characters>\".", { attachmentId });
		throwIfAborted$1(signal);
		const path = join(root, "objects", hash.slice(0, 2), hash);
		let info;
		try {
			info = await lstat(path);
		} catch {
			if (signal?.aborted === true) throw abortError$3(signal);
			throw new AttachmentNotFoundError(attachmentId);
		}
		if (!info.isFile() || info.isSymbolicLink()) throw new AttachmentNotFoundError(attachmentId);
		let bytes;
		try {
			const buffer = signal === void 0 ? await readFile(path) : await readFile(path, { signal });
			bytes = new Uint8Array(buffer);
		} catch (error) {
			if (signal?.aborted === true) throw abortError$3(signal);
			if (isErrnoCode$1(error, "ENOENT") || isErrnoCode$1(error, "ENOTDIR") || isErrnoCode$1(error, "EISDIR")) throw new AttachmentNotFoundError(attachmentId);
			throw error;
		}
		const probe = probeImageBuffer(bytes);
		if (probe.mediaType === null) throw new AttachmentNotFoundError(attachmentId, `Attachment "${attachmentId}" is not a previewable image.`);
		return {
			bytes,
			mediaType: probe.mediaType
		};
	}
	/**
	* Delete explicitly selected unreferenced attachment objects after a fresh
	* reference check.
	* @param request - selected attachment ids, grace period, and unreadable-log opt-in.
	* @param signal - optional cancellation signal.
	* @returns deletion, skip, and error details.
	*/
	async cleanAttachments(request, signal, taskHubOverride) {
		if (this.cleaning) throw new AttachmentCleanupInProgressError();
		this.cleaning = true;
		const hub = taskHubOverride ?? this.options.taskHub;
		try {
			if (hub === void 0) {
				const result = await this.runClean(request, signal);
				this.invalidateScanCache();
				return result;
			}
			const total = typeof request === "object" && request !== null && Array.isArray(request.attachmentIds) ? request.attachmentIds.length : 0;
			const handle = hub.submit({
				domain: "attachments",
				kind: "attachments_clean",
				title: "Clean unreferenced attachments",
				total,
				cancellable: true,
				locks: [{
					resource: "fs:attachments",
					mode: "write"
				}, {
					resource: "fs:sessions",
					mode: "read"
				}],
				run: (taskCtx) => this.runClean(request, taskCtx.signal, (patch) => taskCtx.updateProgress(patch)),
				onSummary: (result) => ({
					deletedCount: result.deletedIds.length,
					freedBytes: result.freedBytes,
					skippedCount: result.skipped.length,
					errorCount: result.errors.length
				})
			});
			const onAbort = () => {
				hub.cancelTask(handle.task.taskId).catch(() => {});
			};
			if (signal?.aborted === true) onAbort();
			else signal?.addEventListener("abort", onAbort, { once: true });
			try {
				const result = await handle.promise;
				this.invalidateScanCache();
				return result;
			} finally {
				signal?.removeEventListener("abort", onAbort);
			}
		} finally {
			this.cleaning = false;
		}
	}
	async runClean(request, signal, onProgress) {
		const root = this.resolveAttachmentRoot();
		if (root === null) throw new UnsupportedBackendError("Attachment cleanup is only supported for the local content-addressed attachment store.");
		if (typeof request !== "object" || request === null) throw new SessionManagerError("invalid_request", "A cleanup request body is required.");
		const attachmentIds = normalizeAttachmentIds(request.attachmentIds);
		const graceMinutes = normalizeGraceMinutes(request.graceMinutes);
		const graceMs = graceMinutes * 6e4;
		throwIfAborted$1(signal);
		this.assertNoRunningAgents();
		onProgress?.({
			stage: "verifying_refs",
			completed: 0,
			total: attachmentIds.length,
			indeterminate: true
		});
		const refs = await this.scanner.scanReferences(this.ctx, {
			...signal === void 0 ? {} : { signal },
			...this.options.extraSessionRoots === void 0 ? {} : { extraSessionRoots: this.options.extraSessionRoots }
		});
		throwIfAborted$1(signal);
		if (refs.unreadableSessions.length > 0 && request.allowUnreadableSessions !== true) throw new UnreadableSessionsError(refs.unreadableSessions);
		const result = {
			deletedIds: [],
			deletedFiles: 0,
			freedBytes: 0,
			skipped: [],
			errors: []
		};
		let processedCount = 0;
		const reportProgress = () => {
			processedCount += 1;
			onProgress?.({
				stage: "deleting",
				completed: processedCount,
				total: attachmentIds.length,
				indeterminate: false,
				failedCount: result.errors.length
			});
		};
		onProgress?.({
			stage: "deleting",
			completed: 0,
			total: attachmentIds.length,
			indeterminate: attachmentIds.length === 0
		});
		for (const attachmentId of attachmentIds) {
			throwIfAborted$1(signal);
			const hash = ATTACHMENT_ID_PATTERN.exec(attachmentId)?.[1];
			if (hash === void 0) {
				result.skipped.push({
					attachmentId,
					reason: "invalid_id",
					message: "Attachment id must match \"sha256:<64 lowercase hex characters>\"."
				});
				reportProgress();
				continue;
			}
			if (refs.referencedIds.has(attachmentId)) {
				result.skipped.push({
					attachmentId,
					reason: "referenced",
					message: "Attachment is still referenced by a session."
				});
				reportProgress();
				continue;
			}
			const existing = await this.collectExistingFiles(root, hash);
			if (existing.errors.length > 0) {
				for (const error of existing.errors) {
					const entry = {
						attachmentId,
						path: error.path,
						message: error.message
					};
					result.errors.push(entry);
				}
				reportProgress();
				continue;
			}
			if (existing.files.length === 0) {
				result.skipped.push({
					attachmentId,
					reason: "not_found",
					message: "Attachment object was not found on disk."
				});
				reportProgress();
				continue;
			}
			let newestMtimeMs = 0;
			const seenInodes = /* @__PURE__ */ new Set();
			let canonicalBytes = 0;
			for (const file of existing.files) {
				if (file.mtimeMs > newestMtimeMs) newestMtimeMs = file.mtimeMs;
				if (!seenInodes.has(file.inoKey)) {
					seenInodes.add(file.inoKey);
					canonicalBytes += file.sizeBytes;
				}
			}
			if (graceMs > 0 && newestMtimeMs > this.now() - graceMs) {
				const skip = {
					attachmentId,
					reason: "in_grace_period",
					message: `Attachment was modified within the last ${graceMinutes} minute(s) and is protected.`
				};
				result.skipped.push(skip);
				reportProgress();
				continue;
			}
			let removed = 0;
			let failed = false;
			for (const file of existing.files) {
				throwIfAborted$1(signal);
				try {
					await chmod(file.path, 384).catch(() => {});
					await unlink(file.path);
					removed += 1;
					result.deletedFiles += 1;
				} catch (error) {
					if (isErrnoCode$1(error, "ENOENT")) continue;
					failed = true;
					result.errors.push({
						attachmentId,
						path: file.path,
						message: errorMessage(error)
					});
				}
			}
			await removeEmptyDirectories(root, hash);
			if (!failed && removed > 0) {
				result.deletedIds.push(attachmentId);
				result.freedBytes += canonicalBytes;
			}
			reportProgress();
		}
		return result;
	}
	async enumerateAttachments(root, signal) {
		const images = await this.enumerateCanonicalObjects(root, "objects", "image", signal);
		const files = await this.enumerateCanonicalObjects(root, "file-objects", "file", signal);
		const aliases = await this.enumerateFileAliases(root, signal);
		const fileByHash = /* @__PURE__ */ new Map();
		for (const item of files) fileByHash.set(item.attachmentId.slice(7), item);
		for (const [hash, group] of aliases) {
			if (group.names.length === 0) continue;
			const order = group.names.map((_name, index) => index).sort((a, b) => {
				const aName = group.names[a];
				const bName = group.names[b];
				if (aName === void 0 || bName === void 0) return 0;
				return aName < bName ? -1 : aName > bName ? 1 : 0;
			});
			const names = [];
			const paths = [];
			let maxMtime = 0;
			for (const index of order) {
				const name = group.names[index];
				const path = group.paths[index];
				const mtime = group.mtimes[index];
				if (name === void 0 || path === void 0 || mtime === void 0) continue;
				names.push(name);
				paths.push(path);
				if (mtime > maxMtime) maxMtime = mtime;
			}
			if (paths.length === 0) continue;
			let item = fileByHash.get(hash);
			if (item === void 0) {
				const firstIndex = order[0];
				const firstPath = firstIndex === void 0 ? void 0 : group.paths[firstIndex];
				const firstSize = firstIndex === void 0 ? void 0 : group.sizes[firstIndex];
				if (firstPath === void 0 || firstSize === void 0) continue;
				item = {
					attachmentId: `sha256:${hash}`,
					kind: "file",
					sizeBytes: firstSize,
					modifiedAt: Math.trunc(maxMtime),
					path: firstPath,
					fileNames: [],
					aliasPaths: []
				};
				fileByHash.set(hash, item);
			} else item.modifiedAt = Math.max(item.modifiedAt, Math.trunc(maxMtime));
			item.fileNames = names;
			item.aliasPaths = paths;
		}
		return [...images, ...fileByHash.values()];
	}
	async enumerateCanonicalObjects(root, topName, kind, signal) {
		const topPath = join(root, topName);
		const subdirs = await readRealDirectoryEntries(topPath);
		if (subdirs === null) return [];
		const items = [];
		for (const sub of subdirs) {
			throwIfAborted$1(signal);
			if (!sub.isDirectory() || !HEX2.test(sub.name)) continue;
			const subPath = join(topPath, sub.name);
			const entries = await readRealDirectoryEntries(subPath);
			if (entries === null) continue;
			for (const entry of entries) {
				throwIfAborted$1(signal);
				const name = entry.name;
				if (!HEX64.test(name) || !name.startsWith(sub.name)) continue;
				const path = join(subPath, name);
				const info = await lstatOrNull(path);
				if (info === null || !info.isFile() || info.isSymbolicLink()) continue;
				items.push({
					attachmentId: `sha256:${name}`,
					kind,
					sizeBytes: info.size,
					modifiedAt: Math.trunc(info.mtimeMs),
					path,
					fileNames: [],
					aliasPaths: []
				});
			}
		}
		return items;
	}
	async enumerateFileAliases(root, signal) {
		const groups = /* @__PURE__ */ new Map();
		const topPath = join(root, "files");
		const subdirs = await readRealDirectoryEntries(topPath);
		if (subdirs === null) return groups;
		for (const sub of subdirs) {
			throwIfAborted$1(signal);
			if (!sub.isDirectory() || !HEX2.test(sub.name)) continue;
			const subPath = join(topPath, sub.name);
			const hashDirs = await readRealDirectoryEntries(subPath);
			if (hashDirs === null) continue;
			for (const hashEntry of hashDirs) {
				throwIfAborted$1(signal);
				const hash = hashEntry.name;
				if (!hashEntry.isDirectory() || !HEX64.test(hash) || !hash.startsWith(sub.name)) continue;
				const hashDir = join(subPath, hash);
				const entries = await readRealDirectoryEntries(hashDir);
				if (entries === null) continue;
				let group = groups.get(hash);
				if (group === void 0) {
					group = {
						names: [],
						paths: [],
						mtimes: [],
						sizes: []
					};
					groups.set(hash, group);
				}
				for (const entry of entries) {
					if (!isSafeLeafName(entry.name)) continue;
					const aliasPath = join(hashDir, entry.name);
					if (resolve(dirname(aliasPath)) !== resolve(hashDir)) continue;
					const info = await lstatOrNull(aliasPath);
					if (info === null || !info.isFile() || info.isSymbolicLink()) continue;
					group.names.push(entry.name);
					group.paths.push(aliasPath);
					group.mtimes.push(info.mtimeMs);
					group.sizes.push(info.size);
				}
			}
		}
		return groups;
	}
	async collectExistingFiles(root, hash) {
		const sub = hash.slice(0, 2);
		const files = [];
		const errors = [];
		const candidates = [join(root, "objects", sub, hash), join(root, "file-objects", sub, hash)];
		for (const candidate of candidates) try {
			const info = await lstat(candidate);
			if (!info.isFile() || info.isSymbolicLink()) continue;
			files.push({
				path: candidate,
				sizeBytes: info.size,
				mtimeMs: info.mtimeMs,
				inoKey: inodeKey(info, candidate)
			});
		} catch (error) {
			if (isErrnoCode$1(error, "ENOENT") || isErrnoCode$1(error, "ENOTDIR")) continue;
			errors.push({
				path: candidate,
				message: errorMessage(error)
			});
		}
		const aliasHashDir = join(root, "files", sub, hash);
		try {
			const subInfo = await lstatOrNull(join(root, "files", sub));
			if (subInfo !== null && subInfo.isDirectory() && !subInfo.isSymbolicLink()) {
				const hashInfo = await lstatOrNull(aliasHashDir);
				if (hashInfo !== null && hashInfo.isDirectory() && !hashInfo.isSymbolicLink()) {
					const entries = await readdir(aliasHashDir, { withFileTypes: true });
					for (const entry of entries) {
						if (!isSafeLeafName(entry.name)) continue;
						const aliasPath = join(aliasHashDir, entry.name);
						if (resolve(dirname(aliasPath)) !== resolve(aliasHashDir)) continue;
						try {
							const info = await lstat(aliasPath);
							if (!info.isFile() || info.isSymbolicLink()) continue;
							files.push({
								path: aliasPath,
								sizeBytes: info.size,
								mtimeMs: info.mtimeMs,
								inoKey: inodeKey(info, aliasPath)
							});
						} catch (error) {
							if (isErrnoCode$1(error, "ENOENT") || isErrnoCode$1(error, "ENOTDIR")) continue;
							errors.push({
								path: aliasPath,
								message: errorMessage(error)
							});
						}
					}
				}
			}
		} catch (error) {
			if (!isErrnoCode$1(error, "ENOENT") && !isErrnoCode$1(error, "ENOTDIR")) errors.push({
				path: aliasHashDir,
				message: errorMessage(error)
			});
		}
		return {
			files,
			errors
		};
	}
};
// lib/types/server/rollback/boundary.js
/**
* Pure rollback boundary resolution, subsession classification, and plan
* hashing.
*
* Keeps all truncation rules deterministic and free of filesystem or Cordis
* side effects so both inspection and post-lock physical verification share
* the exact same logic.
*/
const MESSAGE_PREVIEW_MAX_CHARS = 160;
function asRecord(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return;
	return value;
}
function isOrdinaryUserMessage(event) {
	if (event.type !== "user/message") return false;
	return asRecord(asRecord(event.data)?.source)?.kind === "user";
}
function extractMessageContent(data) {
	const textParts = [];
	let hasNonTextAttachments = false;
	const rawContent = data?.content;
	if (typeof rawContent === "string") textParts.push(rawContent);
	else if (Array.isArray(rawContent)) for (const block of rawContent) {
		const rec = asRecord(block);
		if (rec === void 0) continue;
		if (rec.type === "text" && typeof rec.text === "string") textParts.push(rec.text);
		else if (typeof rec.type === "string" && rec.type !== "text") hasNonTextAttachments = true;
	}
	const recalledText = textParts.join("\n");
	const collapsed = recalledText.replace(/\s+/g, " ").trim();
	return {
		recalledText,
		messagePreview: collapsed.length > MESSAGE_PREVIEW_MAX_CHARS ? `${collapsed.slice(0, 159)}…` : collapsed,
		hasNonTextAttachments
	};
}
function findInheritedEventCount(header, events, hint) {
	if (header.isSeeded !== true) return {
		inheritedEventCount: 0,
		hasMarker: false
	};
	let found = -1;
	for (const event of events) if (event.type === "session/end-seed" && asRecord(event.data)?.inherited === true) found = event.seq;
	if (found >= 0) return {
		inheritedEventCount: found,
		hasMarker: true
	};
	if (typeof hint === "number" && Number.isSafeInteger(hint) && hint >= 0) return {
		inheritedEventCount: hint,
		hasMarker: true
	};
	return {
		inheritedEventCount: 0,
		hasMarker: false
	};
}
function insertedContainsMessageId(inserted, messageId) {
	if (!Array.isArray(inserted)) return {
		matched: false,
		length: 0
	};
	let matched = false;
	for (const item of inserted) if (asRecord(item)?.id === messageId) matched = true;
	return {
		matched,
		length: inserted.length
	};
}
function findQueueIndexBefore(events, exclusiveEndSeq, messageId) {
	const queues = {
		"next-turn": [],
		"next-step": []
	};
	const upper = Math.min(exclusiveEndSeq, events.length);
	for (let i = 0; i < upper; i += 1) {
		const event = events[i];
		if (event === void 0 || event.type !== "agent/inbox/spliced") continue;
		const data = asRecord(event.data);
		if (data === void 0) continue;
		const target = data.target === "next-turn" ? "next-turn" : data.target === "next-step" ? "next-step" : null;
		if (target === null) continue;
		const start = data.start;
		const removedCount = data.removedCount === void 0 ? 0 : data.removedCount;
		const inserted = Array.isArray(data.inserted) ? data.inserted : [];
		const queue = queues[target];
		if (typeof start !== "number" || !Number.isSafeInteger(start) || start < 0 || start > queue.length || typeof removedCount !== "number" || !Number.isSafeInteger(removedCount) || removedCount < 0 || start + removedCount > queue.length) continue;
		const normalized = inserted.map((item) => asRecord(item) ?? {});
		queue.splice(start, removedCount, ...normalized);
	}
	return queues["next-turn"].findIndex((item) => item.id === messageId);
}
/**
* Resolve the exact truncation boundary and metadata for rolling back to an
* ordinary `user/message` event at `cutSeq`.
*/
function resolveRollbackBoundary(header, events, cutSeq, messageId, options) {
	if (!Number.isSafeInteger(cutSeq) || cutSeq < 0 || cutSeq >= events.length) throw new RollbackInvalidCutError(cutSeq, `cutSeq must be a non-negative integer less than event count (${events.length})`);
	const target = events[cutSeq];
	if (target === void 0 || target.type !== "user/message") throw new RollbackInvalidCutError(cutSeq, "cutSeq must identify an ordinary user/message event");
	const targetData = asRecord(target.data);
	const actualMessageId = typeof targetData?.id === "string" && targetData.id.length > 0 ? targetData.id : void 0;
	if (messageId !== void 0 && actualMessageId !== messageId) throw new RollbackInvalidCutError(cutSeq, `messageId "${messageId}" does not match event message id "${actualMessageId ?? ""}"`);
	if (asRecord(targetData?.source)?.kind !== "user") throw new RollbackInvalidCutError(cutSeq, "only user-authored messages (source.kind === \"user\") can be rolled back");
	const { inheritedEventCount, hasMarker } = findInheritedEventCount(header, events, options?.inheritedEventCountHint);
	if (header.isSeeded === true && !hasMarker) throw new RollbackInheritedPrefixError(cutSeq, 0);
	const rewritesInheritedPrefix = hasMarker && cutSeq < inheritedEventCount;
	let turnStartSeq = -1;
	let sawStepStart = false;
	for (let i = cutSeq - 1; i >= 0; i -= 1) {
		const ev = events[i];
		if (ev === void 0) continue;
		if (ev.type === "turn/end") break;
		if (!sawStepStart && ev.type === "step/start") {
			sawStepStart = true;
			const step = asRecord(ev.data)?.step;
			if (typeof step === "number" && step > 1) throw new RollbackInvalidCutError(cutSeq, "mid-turn steering messages (step > 1) cannot be rolled back");
			continue;
		}
		if (ev.type === "turn/start") {
			turnStartSeq = ev.seq;
			break;
		}
	}
	if (actualMessageId !== void 0) for (let i = cutSeq - 1; i >= 0; i -= 1) {
		const ev = events[i];
		if (ev === void 0 || ev.type !== "agent/inbox/spliced") continue;
		const data = asRecord(ev.data);
		if (data?.target !== "next-step") continue;
		if (insertedContainsMessageId(data.inserted, actualMessageId).matched) throw new RollbackInvalidCutError(cutSeq, "steering messages queued for next-step cannot be rolled back");
	}
	const turnAnchor = turnStartSeq >= 0 ? turnStartSeq : cutSeq;
	let hasPriorUserMessage = false;
	for (let i = 0; i < cutSeq; i += 1) {
		const ev = events[i];
		if (ev !== void 0 && isOrdinaryUserMessage(ev)) {
			hasPriorUserMessage = true;
			break;
		}
	}
	let hasPriorTurnStart = false;
	for (let i = 0; i < turnAnchor; i += 1) {
		const ev = events[i];
		if (ev !== void 0 && ev.type === "turn/start") {
			hasPriorTurnStart = true;
			break;
		}
	}
	let isFirstUserMessageReset = false;
	let truncateBeforeSeq = turnAnchor;
	let appendsCancelSplice = false;
	let cancelSpliceEvent = null;
	const now = options?.now ?? Date.now();
	if (!hasPriorUserMessage && !hasPriorTurnStart) {
		isFirstUserMessageReset = true;
		truncateBeforeSeq = 0;
	} else {
		let prevTurnEndSeq = -1;
		for (let i = turnAnchor - 1; i >= 0; i -= 1) {
			const ev = events[i];
			if (ev !== void 0 && ev.type === "turn/end") {
				prevTurnEndSeq = ev.seq;
				break;
			}
		}
		let insertSpliceSeq = -1;
		let insertSpliceCount = 0;
		if (actualMessageId !== void 0) for (let i = turnAnchor - 1; i >= 0; i -= 1) {
			const ev = events[i];
			if (ev === void 0 || ev.type !== "agent/inbox/spliced") continue;
			const data = asRecord(ev.data);
			if (data?.target !== "next-turn") continue;
			const match = insertedContainsMessageId(data.inserted, actualMessageId);
			if (match.matched) {
				insertSpliceSeq = ev.seq;
				insertSpliceCount = match.length;
				break;
			}
		}
		if (insertSpliceSeq !== -1 && insertSpliceSeq > prevTurnEndSeq && insertSpliceCount === 1 && !(!rewritesInheritedPrefix && hasMarker && insertSpliceSeq <= inheritedEventCount)) truncateBeforeSeq = insertSpliceSeq;
		else if (insertSpliceSeq !== -1 && actualMessageId !== void 0) {
			truncateBeforeSeq = turnAnchor;
			const queueIndex = findQueueIndexBefore(events, truncateBeforeSeq, actualMessageId);
			if (queueIndex >= 0) {
				appendsCancelSplice = true;
				cancelSpliceEvent = {
					type: "agent/inbox/spliced",
					seq: truncateBeforeSeq,
					time: now,
					data: {
						target: "next-turn",
						start: queueIndex,
						removedCount: 1,
						inserted: [],
						outcome: "canceled"
					}
				};
			}
		} else truncateBeforeSeq = turnAnchor;
	}
	const newIsSeeded = isFirstUserMessageReset ? false : header.isSeeded === true;
	const appendsInheritedMarker = rewritesInheritedPrefix && !isFirstUserMessageReset;
	const inheritedMarkerEvent = appendsInheritedMarker ? {
		type: "session/end-seed",
		seq: truncateBeforeSeq,
		time: now,
		data: { inherited: true }
	} : null;
	if (appendsInheritedMarker && appendsCancelSplice && cancelSpliceEvent !== null) cancelSpliceEvent.seq = truncateBeforeSeq + 1;
	const { recalledText, messagePreview, hasNonTextAttachments } = extractMessageContent(targetData);
	let removedTurnStarts = 0;
	let removedMessages = 0;
	for (let i = truncateBeforeSeq; i < events.length; i += 1) {
		const ev = events[i];
		if (ev === void 0) continue;
		if (ev.type === "turn/start") removedTurnStarts += 1;
		if (isOrdinaryUserMessage(ev) || ev.type === "assistant/message") removedMessages += 1;
	}
	const removedTurns = Math.max(1, removedTurnStarts);
	const removedEvents = events.length - truncateBeforeSeq;
	return {
		cutSeq,
		cutEventTime: typeof target.time === "number" && Number.isFinite(target.time) ? target.time : null,
		truncateBeforeSeq,
		inheritedEventCount,
		rewritesInheritedPrefix,
		appendsInheritedMarker,
		newIsSeeded,
		inheritedMarkerEvent,
		isFirstUserMessageReset,
		appendsCancelSplice,
		cancelSpliceEvent,
		...actualMessageId === void 0 ? {} : { messageId: actualMessageId },
		recalledText,
		messagePreview,
		hasNonTextAttachments,
		removedTurns,
		removedMessages,
		removedEvents
	};
}
/**
* Partition descendants of `rootId` into deleted vs preserved groups for a
* rollback cutting at `truncateBeforeSeq`.
*/
function classifyRollbackSubsessions(input) {
	const catalogBeforeCut = /* @__PURE__ */ new Set();
	const catalogAfterCut = /* @__PURE__ */ new Set();
	const forkedBeforeCut = /* @__PURE__ */ new Set();
	const forkedAfterCut = /* @__PURE__ */ new Set();
	for (const event of input.rootEvents) {
		const data = asRecord(event.data);
		if (data === void 0) continue;
		if (event.type === "subagent/catalog") {
			if (event.seq < input.inheritedEventCount) continue;
			if (typeof data.childId !== "string" || data.childId.length === 0) continue;
			if (event.seq >= input.truncateBeforeSeq) catalogAfterCut.add(data.childId);
			else catalogBeforeCut.add(data.childId);
		} else if (event.type === "plugin:client-ui-sidechat/forked") {
			if (event.seq < input.inheritedEventCount) continue;
			if (data.sourceId !== input.rootId) continue;
			if (typeof data.childId !== "string" || data.childId.length === 0) continue;
			if (event.seq >= input.truncateBeforeSeq) forkedAfterCut.add(data.childId);
			else forkedBeforeCut.add(data.childId);
		}
	}
	const deletedSubagents = [];
	const deletedSideSessions = [];
	const preservedSubagents = [];
	const preservedDerivedSessions = [];
	const visited = /* @__PURE__ */ new Set([input.rootId]);
	const collectSubtree = (node, parentId, depth, target) => {
		if (visited.has(node.sessionId)) return;
		visited.add(node.sessionId);
		target.push(input.toSummary(node, parentId, input.rootId, depth));
		const children = input.childrenByParent.get(node.sessionId) ?? [];
		for (const child of children) collectSubtree(child, node.sessionId, depth + 1, target);
	};
	const directChildren = input.childrenByParent.get(input.rootId) ?? [];
	for (const child of directChildren) {
		if (visited.has(child.sessionId)) continue;
		const createdAfterCut = input.cutEventTime !== null && child.createdAt !== null && child.createdAt >= input.cutEventTime;
		if (child.origin === "subagent") {
			const deleteSubagent = catalogAfterCut.has(child.sessionId) || !catalogBeforeCut.has(child.sessionId) && createdAfterCut;
			collectSubtree(child, input.rootId, 1, deleteSubagent ? deletedSubagents : preservedSubagents);
		} else if (child.origin === "side") {
			const deleteSide = forkedAfterCut.has(child.sessionId) || !forkedBeforeCut.has(child.sessionId) && createdAfterCut;
			collectSubtree(child, input.rootId, 1, deleteSide ? deletedSideSessions : preservedDerivedSessions);
		} else {
			visited.add(child.sessionId);
			preservedDerivedSessions.push(input.toSummary(child, input.rootId, input.rootId, 1));
		}
	}
	return {
		deletedSubagents,
		deletedSideSessions,
		preservedSubagents,
		preservedDerivedSessions
	};
}
/** Compute confirmation strength (`L2` for simple single-turn, else `L1`). */
function computeConfirmationLevel(removedTurns, deletedSubagents, deletedSideSessions) {
	return removedTurns === 1 && deletedSubagents.length === 0 && deletedSideSessions.length === 0 ? "L2" : "L1";
}
/** Compute a stable SHA-256 hex digest guarding execute against drift. */
function computeRollbackPlanHash(input) {
	const payload = JSON.stringify({
		sessionId: input.sessionId,
		revision: input.revision,
		cutSeq: input.cutSeq,
		truncateBeforeSeq: input.truncateBeforeSeq,
		rewritesInheritedPrefix: input.rewritesInheritedPrefix,
		appendsInheritedMarker: input.appendsInheritedMarker,
		newIsSeeded: input.newIsSeeded,
		isFirstUserMessageReset: input.isFirstUserMessageReset,
		appendsCancelSplice: input.appendsCancelSplice,
		deletedSubagentIds: [...input.deletedSubagentIds].sort(),
		deletedSideIds: [...input.deletedSideIds].sort()
	});
	return createHash("sha256").update(payload).digest("hex");
}
// lib/types/server/rollback/v4-jsonl-writer.js
/**
* Low-level v4 JSONL / multi-frame Zstandard reader and atomic rewriter.
*
* Matches `@deepseek-ai/dsh-session-persistence-jsonl` framing exactly:
* - Zstd mode writes Frame 1 = checksummed header line (`headerLine + "\n"`),
*   and Frame 2 = checksummed events body (`eventLines.join("\n") + "\n"`)
*   only when `eventLines.length > 0` (0-event logs keep strictly 1 frame).
* - Uncompressed `.jsonl` mode writes plain UTF-8 lines.
* - Rewrites go through a hidden sibling temp file, read back and validate
*   from disk, fsync temp file, atomically rename (rotating inode so the
*   backend `coldLogMemo` invalidates automatically), and best-effort fsync
*   the parent directory.
*/
const ZSTD_MAGIC = 0xfd2fb528;
const zstdCompressAsync = promisify(zstdCompress);
const zstdDecompressAsync = promisify(zstdDecompress);
const ZSTD_CHECKSUM_OPTIONS = { params: { [constants.ZSTD_c_checksumFlag]: 1 } };
const IGNORABLE_DIR_SYNC_CODES = /* @__PURE__ */ new Set([
	"EINVAL",
	"EPERM",
	"EBADF",
	"ENOTSUP",
	"EISDIR",
	"EACCES",
	"EROFS"
]);
function isRecord$1(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
/** True when the buffer starts with the 4-byte Zstandard frame magic. */
function isZstdBuffer(buffer) {
	return buffer.length >= 4 && buffer.readUInt32LE(0) === ZSTD_MAGIC;
}
/** True when the target path or existing bytes use Zstandard framing. */
function isZstdTarget(filePath, rawBytes) {
	return filePath.endsWith(".zstd") || rawBytes !== void 0 && isZstdBuffer(rawBytes);
}
/**
* Locate complete concatenated Zstandard frames without decompressing blocks.
* Throws on corrupt frame headers or reserved block types; reports EOF inside
* the trailing frame via `tornStart`.
*/
function scanZstdFrames(buffer) {
	const frames = [];
	let offset = 0;
	while (offset < buffer.length) {
		const start = offset;
		if (buffer.length - offset < 4) return {
			frames,
			tornStart: start
		};
		if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) throw new Error(`corrupt Zstandard session log: invalid frame magic at byte ${offset}`);
		offset += 4;
		if (offset === buffer.length) return {
			frames,
			tornStart: start
		};
		const descriptor = buffer.readUInt8(offset);
		offset += 1;
		if ((descriptor & 24) !== 0) throw new Error(`corrupt Zstandard session log: reserved frame-header bit at byte ${offset - 1}`);
		const contentSizeFlag = descriptor >>> 6;
		const singleSegment = (descriptor & 32) !== 0;
		const checksum = (descriptor & 4) !== 0;
		const dictionaryFlag = descriptor & 3;
		const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
		const contentSizeBytes = contentSizeFlag === 0 ? singleSegment ? 1 : 0 : 1 << contentSizeFlag;
		const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
		if (buffer.length - offset < remainingHeaderBytes) return {
			frames,
			tornStart: start
		};
		offset += remainingHeaderBytes;
		for (;;) {
			if (buffer.length - offset < 3) return {
				frames,
				tornStart: start
			};
			const blockHeader = buffer.readUIntLE(offset, 3);
			offset += 3;
			const lastBlock = (blockHeader & 1) !== 0;
			const blockType = blockHeader >>> 1 & 3;
			const blockSize = blockHeader >>> 3;
			if (blockType === 3) throw new Error(`corrupt Zstandard session log: reserved block type at byte ${offset - 3}`);
			const payloadBytes = blockType === 1 ? 1 : blockSize;
			if (buffer.length - offset < payloadBytes) return {
				frames,
				tornStart: start
			};
			offset += payloadBytes;
			if (lastBlock) break;
		}
		if (checksum) {
			if (buffer.length - offset < 4) return {
				frames,
				tornStart: start
			};
			offset += 4;
		}
		frames.push({
			start,
			end: offset
		});
	}
	return { frames };
}
/** Compress one independently decodable, checksummed Zstandard frame. */
async function compressZstdFrame(input) {
	return zstdCompressAsync(input, ZSTD_CHECKSUM_OPTIONS);
}
/** Decompress every complete frame of a concatenated Zstandard buffer. */
async function decompressZstdFrames(buffer) {
	const scan = scanZstdFrames(buffer);
	const frames = [];
	for (const range of scan.frames) frames.push(await zstdDecompressAsync(buffer.subarray(range.start, range.end)));
	return scan.tornStart === void 0 ? { frames } : {
		frames,
		tornStart: scan.tornStart
	};
}
function splitJsonlLines(text) {
	if (text.length === 0) return [];
	const normalized = text.endsWith("\n") ? text.slice(0, -1) : text;
	if (normalized.length === 0) return [];
	return normalized.split("\n");
}
function parseHeaderLine(raw, filePath) {
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		throw new Error(`invalid session header JSON in "${filePath}": ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!isRecord$1(parsed) || parsed.type !== "session") throw new Error(`invalid session header record in "${filePath}"`);
	return parsed;
}
/**
* Return a serialized v4 session header line with `isSeeded` updated while
* preserving every other field (`version`, `id`, `createdAt`, `cwd`,
* `parentSession`, `origin`, `delegationDepth`, `agentPreset`, etc.).
*/
function rewriteHeaderLineIsSeeded(headerLine, isSeeded) {
	const parsed = parseHeaderLine(headerLine, "<header>");
	return JSON.stringify({
		...parsed,
		isSeeded
	});
}
function parseEventLine(raw, expectedSeq, filePath) {
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		throw new Error(`invalid event JSON at seq ${expectedSeq} in "${filePath}": ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!isRecord$1(parsed)) throw new Error(`invalid event record at seq ${expectedSeq} in "${filePath}": expected JSON object`);
	if (typeof parsed.type !== "string" || parsed.type.length === 0) throw new Error(`invalid event record at seq ${expectedSeq} in "${filePath}": missing type`);
	if (typeof parsed.seq !== "number" || !Number.isSafeInteger(parsed.seq)) throw new Error(`invalid event record at seq ${expectedSeq} in "${filePath}": missing integer seq`);
	if (parsed.seq !== expectedSeq) throw new Error(`non-contiguous event seq in "${filePath}": expected ${expectedSeq}, got ${parsed.seq}`);
	return parsed;
}
/**
* Read and parse a v4 `.jsonl.zstd` (multi-frame) or uncompressed `.jsonl` file,
* preserving exact raw JSON line strings for lossless rewriting.
*/
async function readV4Jsonl(filePath) {
	const rawBytes = await readFile(filePath);
	const isZstd = isZstdTarget(filePath, rawBytes);
	let text;
	if (isZstd) {
		const { frames, tornStart } = await decompressZstdFrames(rawBytes);
		if (tornStart !== void 0) throw new Error(`cannot read session log "${filePath}": incomplete trailing Zstandard frame at byte ${tornStart}`);
		if (frames.length === 0) throw new Error(`cannot read session log "${filePath}": empty Zstandard stream`);
		text = Buffer.concat(frames).toString("utf8");
	} else text = rawBytes.toString("utf8");
	const lines = splitJsonlLines(text);
	if (lines.length === 0) throw new Error(`empty or header-less session log "${filePath}"`);
	const headerLine = lines[0];
	const header = parseHeaderLine(headerLine, filePath);
	const eventLines = [];
	for (let i = 1; i < lines.length; i += 1) {
		const raw = lines[i];
		const event = parseEventLine(raw, i - 1, filePath);
		eventLines.push({
			raw,
			event
		});
	}
	return {
		filePath,
		isZstd,
		headerLine,
		header,
		eventLines
	};
}
async function detectExistingZstd(filePath) {
	if (filePath.endsWith(".zstd")) return true;
	let handle;
	try {
		handle = await open(filePath, "r");
		const magic = Buffer.allocUnsafe(4);
		const { bytesRead } = await handle.read(magic, 0, 4, 0);
		return bytesRead === 4 && isZstdBuffer(magic);
	} catch {
		return false;
	} finally {
		await handle?.close().catch(() => {});
	}
}
function verifySeededInvariant(header, events, tmpPath) {
	const hasInheritedMarker = events.some((event) => event.type === "session/end-seed" && isRecord$1(event.data) && event.data.inherited === true);
	if (header.isSeeded === true && !hasInheritedMarker) throw new Error(`verification failed: seeded session "${tmpPath}" must contain at least one session/end-seed { inherited: true } event`);
	if (header.isSeeded !== true && hasInheritedMarker) throw new Error(`verification failed: non-seeded session "${tmpPath}" must not contain session/end-seed { inherited: true } events`);
}
async function verifyRewrittenFile(tmpPath, isZstd, expectedHeaderLine, expectedEventCount) {
	const rawBytes = await readFile(tmpPath);
	if (isZstd) {
		const { frames, tornStart } = await decompressZstdFrames(rawBytes);
		if (tornStart !== void 0) throw new Error(`verification failed: incomplete trailing Zstandard frame at byte ${tornStart}`);
		const expectedFrameCount = expectedEventCount === 0 ? 1 : 2;
		if (frames.length !== expectedFrameCount) throw new Error(`verification failed: expected ${expectedFrameCount} Zstandard frame(s), got ${frames.length}`);
		const headerLines = splitJsonlLines(frames[0].toString("utf8"));
		if (headerLines.length !== 1) throw new Error(`verification failed: header frame must contain exactly 1 line, got ${headerLines.length}`);
		const verifiedHeaderLine = headerLines[0];
		if (verifiedHeaderLine !== expectedHeaderLine) throw new Error(`verification failed: header frame mismatch`);
		const parsedHeader = parseHeaderLine(verifiedHeaderLine, tmpPath);
		const parsedEvents = [];
		if (expectedEventCount > 0) {
			const eventRows = splitJsonlLines(frames[1].toString("utf8"));
			if (eventRows.length !== expectedEventCount) throw new Error(`verification failed: expected ${expectedEventCount} event line(s), got ${eventRows.length}`);
			for (let i = 0; i < eventRows.length; i += 1) parsedEvents.push(parseEventLine(eventRows[i], i, tmpPath));
		}
		verifySeededInvariant(parsedHeader, parsedEvents, tmpPath);
		return;
	}
	const lines = splitJsonlLines(rawBytes.toString("utf8"));
	if (lines.length !== 1 + expectedEventCount) throw new Error(`verification failed: expected ${1 + expectedEventCount} JSONL line(s), got ${lines.length}`);
	const verifiedHeaderLine = lines[0];
	if (verifiedHeaderLine !== expectedHeaderLine) throw new Error(`verification failed: header line mismatch`);
	const parsedHeader = parseHeaderLine(verifiedHeaderLine, tmpPath);
	const parsedEvents = [];
	for (let i = 0; i < expectedEventCount; i += 1) parsedEvents.push(parseEventLine(lines[i + 1], i, tmpPath));
	verifySeededInvariant(parsedHeader, parsedEvents, tmpPath);
}
async function syncDirBestEffort(dir) {
	let handle;
	try {
		handle = await open(dir, "r");
		await handle.sync();
	} catch (error) {
		const code = error?.code;
		if (code === void 0 || !IGNORABLE_DIR_SYNC_CODES.has(code)) throw error;
	} finally {
		await handle?.close().catch(() => {});
	}
}
/**
* Atomically rewrite a v4 JSONL or multi-frame `.jsonl.zstd` file.
*
* On any validation, write, sync, or rename error the temporary file is
* removed and the original file remains completely untouched.
*/
async function atomicRewriteV4Jsonl(filePath, headerLine, eventLines, options = {}) {
	if (headerLine.includes("\n") || headerLine.includes("\r")) throw new Error("headerLine must be a single line without CR/LF");
	parseHeaderLine(headerLine, filePath);
	for (let i = 0; i < eventLines.length; i += 1) {
		const line = eventLines[i];
		if (line.includes("\n") || line.includes("\r")) throw new Error(`eventLine at seq ${i} must not contain CR/LF`);
		parseEventLine(line, i, filePath);
	}
	const isZstd = options.isZstd !== void 0 ? options.isZstd : await detectExistingZstd(filePath);
	let payload;
	if (isZstd) {
		const headerFrame = await compressZstdFrame(headerLine + "\n");
		if (eventLines.length > 0) {
			const eventsFrame = await compressZstdFrame(eventLines.join("\n") + "\n");
			payload = Buffer.concat([headerFrame, eventsFrame]);
		} else payload = headerFrame;
	} else {
		const body = headerLine + "\n" + (eventLines.length > 0 ? eventLines.join("\n") + "\n" : "");
		payload = Buffer.from(body, "utf8");
	}
	const dir = dirname(filePath);
	const tmpPath = join(dir, `.rollback-${randomUUID()}.tmp`);
	let tmpHandle;
	try {
		tmpHandle = await open(tmpPath, "wx", 384);
		await tmpHandle.writeFile(payload);
		await tmpHandle.sync();
		await tmpHandle.close();
		tmpHandle = void 0;
		await verifyRewrittenFile(tmpPath, isZstd, headerLine, eventLines.length);
		await rename(tmpPath, filePath);
		await syncDirBestEffort(dir);
	} catch (error) {
		if (tmpHandle !== void 0) await tmpHandle.close().catch(() => {});
		await rm(tmpPath, { force: true }).catch(() => {});
		throw error;
	}
}
// lib/types/server/rollback/rollback-service.js
/**
* In-place user-message rollback service for the JSONL persistence backend.
*
* Coordinates stop-gate verification, live agent disposal, temporary
* `agent/pre-step` fencing, optional pre-v4 → v4 upgrade under the exclusive
* session write lease, atomic v4 JSONL/Zstd rewriting, projection-cache
* invalidation, 0-event blank checkpoint refresh, cascading physical deletion
* of post-cut subagent/side descendants, and search index reindexing.
*/
function optionalService$1(ctx, name) {
	const getter = ctx.get;
	if (typeof getter === "function") try {
		const value = getter.call(ctx, name);
		if (value !== void 0) return value;
	} catch {}
	try {
		return ctx[name];
	} catch {
		return;
	}
}
function abortError$2(signal) {
	const reason = signal.reason;
	if (reason instanceof Error) return reason;
	const error = /* @__PURE__ */ new Error("Rollback operation cancelled");
	error.name = "AbortError";
	return error;
}
function throwIfAborted(signal) {
	if (signal?.aborted === true) throw abortError$2(signal);
}
function safeWorkspaceList(registry) {
	if (registry === void 0 || typeof registry.list !== "function") return [];
	try {
		const list = registry.list();
		return Array.isArray(list) ? list : [];
	} catch {
		return [];
	}
}
async function fetchAllScheduleTasks(schedule, signal) {
	if (typeof schedule.catalog === "function") try {
		return await schedule.catalog();
	} catch {
		if (signal?.aborted === true) throw abortError$2(signal);
	}
	if (typeof schedule.list !== "function") return [];
	const all = [];
	let offset = 0;
	const limit = 500;
	while (true) {
		throwIfAborted(signal);
		const page = await schedule.list({
			limit,
			offset
		});
		const items = page.items ?? [];
		all.push(...items);
		offset += items.length;
		if (items.length === 0) break;
		if (offset >= page.total) break;
		if (page.shown < limit) break;
	}
	return all;
}
function normalizeSessionId(sessionId) {
	if (typeof sessionId !== "string" || sessionId.trim().length === 0) throw new SessionManagerError("invalid_request", "sessionId must be a non-empty string.");
	return sessionId;
}
function normalizeCutSeq(cutSeq) {
	if (typeof cutSeq !== "number" || !Number.isSafeInteger(cutSeq) || cutSeq < 0) throw new SessionManagerError("invalid_request", "cutSeq must be a non-negative safe integer.");
	return cutSeq;
}
function normalizeOptionalMessageId(messageId) {
	if (messageId === void 0) return void 0;
	if (typeof messageId !== "string" || messageId.length === 0) throw new SessionManagerError("invalid_request", "messageId must be a non-empty string when provided.");
	return messageId;
}
function toRawEvents(events) {
	return events.map((event, index) => {
		const rec = typeof event === "object" && event !== null ? event : {};
		return {
			...rec,
			type: typeof rec.type === "string" ? rec.type : "",
			seq: typeof rec.seq === "number" ? rec.seq : index
		};
	});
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
var RollbackService = class {
	ctx;
	agentTracker;
	taskHub;
	onSessionsDeleted;
	inProgress = /* @__PURE__ */ new Set();
	constructor(ctx, options) {
		this.ctx = ctx;
		this.agentTracker = options.agentTracker;
		this.taskHub = options.taskHub;
		this.onSessionsDeleted = options.onSessionsDeleted;
	}
	/** Inspect a rollback cut point without mutating disk or live state. */
	async inspect(request, signal) {
		return (await this.inspectInternal(request, signal)).result;
	}
	/**
	* Execute an in-place rollback under the task hub write lock, per-session
	* mutex, temporary `agent/pre-step` guard, and exclusive session write lease.
	*/
	async execute(request, signal, taskHubOverride) {
		const sessionId = normalizeSessionId(request.sessionId);
		const cutSeq = normalizeCutSeq(request.cutSeq);
		const messageId = normalizeOptionalMessageId(request.messageId);
		if (request.expectedPlanHash !== void 0 && (typeof request.expectedPlanHash !== "string" || request.expectedPlanHash.length === 0)) throw new SessionManagerError("invalid_request", "expectedPlanHash must be a non-empty string when provided.");
		if (request.expectedEventCount !== void 0 && (typeof request.expectedEventCount !== "number" || !Number.isSafeInteger(request.expectedEventCount) || request.expectedEventCount < 0)) throw new SessionManagerError("invalid_request", "expectedEventCount must be a non-negative safe integer when provided.");
		if (this.inProgress.has(sessionId)) throw new RollbackInProgressError(void 0, { sessionId });
		this.inProgress.add(sessionId);
		try {
			const runBody = async (runSignal, taskId, onProgress) => {
				const guardedIds = /* @__PURE__ */ new Set([sessionId]);
				const disposePreStep = this.installPreStepGuard(guardedIds);
				try {
					onProgress?.({
						stage: "inspecting",
						scopeLabel: sessionId,
						indeterminate: true
					});
					const internal = await this.inspectInternal({
						sessionId,
						cutSeq,
						...messageId === void 0 ? {} : { messageId }
					}, runSignal);
					const plan = internal.result;
					if (plan.blockers.length > 0) throw new SessionActiveError(plan.blockers);
					if (request.expectedPlanHash !== void 0 && request.expectedPlanHash !== plan.planHash) throw new RollbackPlanStaleError(request.expectedPlanHash, plan.planHash);
					if (request.expectedEventCount !== void 0 && request.expectedEventCount !== plan.removedEvents) throw new RollbackPlanStaleError(request.expectedPlanHash ?? "", plan.planHash, `The rollback plan drifted: expected ${request.expectedEventCount} removed event(s), found ${plan.removedEvents}.`);
					const allDeletedIds = [...internal.deletedSubagentIds, ...internal.deletedSideSessionIds];
					for (const id of allDeletedIds) guardedIds.add(id);
					const orderedDeletedIds = sortLeafToRoot(allDeletedIds, internal.nodesById);
					onProgress?.({
						stage: "releasing",
						scopeLabel: sessionId,
						indeterminate: true
					});
					await this.agentTracker.releaseIdleSessions(this.ctx, [...orderedDeletedIds, sessionId]);
					throwIfAborted(runSignal);
					onProgress?.({
						stage: "rewriting",
						scopeLabel: sessionId,
						indeterminate: true
					});
					const upgradedToV4 = internal.requiresUpgradeToV4;
					const rootHandle = await this.ctx.sessionPersistence.open(SessionId(sessionId), "write", { signal: runSignal });
					let finalBoundary;
					let rootHeader;
					let remainingEvents = 0;
					try {
						const currentSnapshot = await this.ctx.sessionPersistence.stat(SessionId(sessionId), { signal: runSignal });
						if (currentSnapshot === void 0) throw new SessionNotFoundError(sessionId);
						if (currentSnapshot.location?.kind !== "jsonl") throw new UnsupportedBackendError(`Session "${sessionId}" has no JSONL artifact location.`);
						const currentPath = currentSnapshot.location.path;
						const v4Doc = await readV4Jsonl(currentPath);
						rootHeader = v4Doc.header;
						const physicalEvents = v4Doc.eventLines.map((line) => line.event);
						finalBoundary = resolveRollbackBoundary(v4Doc.header, physicalEvents, cutSeq, messageId, { inheritedEventCountHint: rootHandle.inheritedEventCount });
						if (request.expectedEventCount !== void 0 && finalBoundary.removedEvents !== request.expectedEventCount) throw new RollbackPlanStaleError(request.expectedPlanHash ?? "", plan.planHash, `The physical session log drifted: expected ${request.expectedEventCount} removed event(s), found ${finalBoundary.removedEvents}.`);
						const nextHeaderLine = finalBoundary.newIsSeeded !== (v4Doc.header.isSeeded === true) ? rewriteHeaderLineIsSeeded(v4Doc.headerLine, finalBoundary.newIsSeeded) : v4Doc.headerLine;
						let nextEventLines;
						if (finalBoundary.isFirstUserMessageReset) nextEventLines = [];
						else {
							nextEventLines = v4Doc.eventLines.slice(0, finalBoundary.truncateBeforeSeq).map((line) => line.raw);
							if (finalBoundary.appendsInheritedMarker && finalBoundary.inheritedMarkerEvent !== null) nextEventLines.push(JSON.stringify(finalBoundary.inheritedMarkerEvent));
							if (finalBoundary.appendsCancelSplice && finalBoundary.cancelSpliceEvent !== null) nextEventLines.push(JSON.stringify(finalBoundary.cancelSpliceEvent));
						}
						remainingEvents = nextEventLines.length;
						await atomicRewriteV4Jsonl(currentPath, nextHeaderLine, nextEventLines, { isZstd: v4Doc.isZstd });
					} finally {
						await rootHandle.close();
					}
					const warnings = [];
					let readbackHandle;
					try {
						readbackHandle = await this.ctx.sessionPersistence.open(SessionId(sessionId), "read", { signal: runSignal });
						await readbackHandle.read(0, void 0, { signal: runSignal });
						const readbackIsSeeded = readbackHandle.header.isSeeded === true;
						if (readbackIsSeeded !== finalBoundary.newIsSeeded) warnings.push(`Persistence readback header.isSeeded mismatch for session "${sessionId}": expected ${String(finalBoundary.newIsSeeded)}, got ${String(readbackIsSeeded)}`);
						if (finalBoundary.appendsInheritedMarker && Number(readbackHandle.inheritedEventCount) !== finalBoundary.truncateBeforeSeq) warnings.push(`Persistence readback inheritedEventCount mismatch for session "${sessionId}": expected ${finalBoundary.truncateBeforeSeq}, got ${String(readbackHandle.inheritedEventCount)}`);
					} catch (error) {
						warnings.push(`Persistence readback verification failed for session "${sessionId}": ${errorMessage(error)}`);
					} finally {
						await readbackHandle?.close().catch(() => {});
					}
					await this.cleanStorageDomains(sessionId, [["session_projcache", "sessions"], ["session_auto_resume", "running"]], warnings);
					if (finalBoundary.isFirstUserMessageReset) await this.refreshBlankCheckpoint(sessionId, rootHeader ?? rootHandle.header, warnings);
					const deletedSubagentSet = new Set(internal.deletedSubagentIds);
					const deletedSubagentIds = [];
					const deletedSideSessionIds = [];
					const workspaces = safeWorkspaceList(optionalService$1(this.ctx, "workspaceRegistry"));
					let deletedCount = 0;
					for (const childId of orderedDeletedIds) {
						onProgress?.({
							stage: "cleaning_subsessions",
							scopeLabel: childId,
							completed: deletedCount,
							total: orderedDeletedIds.length,
							indeterminate: false
						});
						if (await this.deleteChildSession(childId, workspaces, warnings, runSignal)) {
							if (deletedSubagentSet.has(childId)) deletedSubagentIds.push(childId);
							else deletedSideSessionIds.push(childId);
						}
						deletedCount += 1;
					}
					const actuallyDeletedIds = [...deletedSubagentIds, ...deletedSideSessionIds];
					const searchController = getWorkspaceSearchController(this.ctx);
					if (searchController !== void 0) {
						try {
							await searchController.reindexSession?.(sessionId, {
								priority: "high",
								reason: "rollback"
							});
						} catch (error) {
							warnings.push(`Failed to reindex rolled-back session "${sessionId}": ${errorMessage(error)}`);
						}
						if (actuallyDeletedIds.length > 0) try {
							await searchController.removeSessions?.(actuallyDeletedIds);
						} catch (error) {
							warnings.push(`Failed to remove deleted subsessions from search index: ${errorMessage(error)}`);
						}
					}
					if (actuallyDeletedIds.length > 0 && this.onSessionsDeleted !== void 0) try {
						await this.onSessionsDeleted(actuallyDeletedIds);
					} catch (error) {
						warnings.push(`Post-rollback cleanup hook failed: ${errorMessage(error)}`);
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
						...taskId === void 0 ? {} : { taskId }
					};
				} finally {
					disposePreStep?.();
				}
			};
			const hub = taskHubOverride ?? this.taskHub;
			if (hub === void 0) return await runBody(signal);
			const handle = hub.submit({
				domain: "rollback",
				kind: "rollback_execute",
				title: "Roll back session",
				scopeLabel: sessionId,
				indeterminate: true,
				cancellable: true,
				locks: [{
					resource: "fs:sessions",
					mode: "write"
				}],
				run: (taskCtx) => runBody(taskCtx.signal, taskCtx.taskId, (patch) => taskCtx.updateProgress(patch)),
				onSummary: (result) => ({
					removedEvents: result.removedEvents,
					removedTurns: result.removedTurns,
					deletedSubagents: result.deletedSubagentIds.length,
					deletedSides: result.deletedSideSessionIds.length,
					warningCount: result.warnings.length
				})
			});
			const onAbort = () => {
				hub.cancelTask(handle.task.taskId).catch(() => {});
			};
			if (signal?.aborted === true) onAbort();
			else signal?.addEventListener("abort", onAbort, { once: true });
			try {
				return await handle.promise;
			} finally {
				signal?.removeEventListener("abort", onAbort);
			}
		} finally {
			this.inProgress.delete(sessionId);
		}
	}
	installPreStepGuard(guardedIds) {
		const on = this.ctx.on;
		if (typeof on !== "function") return void 0;
		try {
			const dispose = on.call(this.ctx, "agent/pre-step", (payload, next) => guardedIds.has(String(payload.agent.id)) ? Promise.resolve({ kind: "reject" }) : next());
			return typeof dispose === "function" ? dispose : void 0;
		} catch {
			return;
		}
	}
	async inspectInternal(request, signal) {
		throwIfAborted(signal);
		const sessionId = normalizeSessionId(request.sessionId);
		const cutSeq = normalizeCutSeq(request.cutSeq);
		const messageId = normalizeOptionalMessageId(request.messageId);
		const snapshots = await this.ctx.sessionPersistence.list({ signal });
		const { backend } = detectBackend(snapshots);
		if (backend !== "jsonl") throw new UnsupportedBackendError("In-place rollback is only supported on the JSONL persistence backend.");
		const snapshotById = /* @__PURE__ */ new Map();
		for (const snapshot of snapshots) snapshotById.set(String(snapshot.header.id), snapshot);
		const targetSnapshot = snapshotById.get(sessionId);
		if (targetSnapshot === void 0) throw new SessionNotFoundError(sessionId);
		const origin = targetSnapshot.header.origin ?? null;
		if (origin === "subagent" || origin === "side") throw new RollbackUnsupportedSessionError(sessionId, `sessions with origin "${origin}" cannot be rolled back directly`);
		const registry = optionalService$1(this.ctx, "workspaceRegistry");
		if (new Set((registry?.archivedSessionIds ?? []).map((id) => String(id))).has(sessionId)) throw new RollbackUnsupportedSessionError(sessionId, "archived sessions must be restored before rolling back");
		if (targetSnapshot.location?.kind !== "jsonl") throw new UnsupportedBackendError(`Session "${sessionId}" has no JSONL artifact location.`);
		const { rawHeader, rawEvents, inheritedEventCountHint } = await this.readSessionEvents(sessionId, signal);
		const boundary = resolveRollbackBoundary(rawHeader, rawEvents, cutSeq, messageId, { inheritedEventCountHint });
		const nodesById = /* @__PURE__ */ new Map();
		for (const snapshot of snapshots) {
			const id = String(snapshot.header.id);
			nodesById.set(id, {
				sessionId: id,
				parentSessionId: snapshot.header.parentSession ?? null,
				origin: snapshot.header.origin ?? null,
				createdAt: snapshot.header.createdAt ?? null,
				sizeBytes: 0
			});
		}
		const childrenByParent = buildReverseParentTree([...nodesById.values()]);
		const descendantIds = /* @__PURE__ */ new Set();
		const stack = [sessionId];
		while (stack.length > 0) {
			const current = stack.pop();
			for (const child of childrenByParent.get(current) ?? []) {
				if (descendantIds.has(child.sessionId)) continue;
				descendantIds.add(child.sessionId);
				stack.push(child.sessionId);
			}
		}
		await Promise.all([...descendantIds].map(async (id) => {
			throwIfAborted(signal);
			const snap = snapshotById.get(id);
			if (snap?.location?.kind !== "jsonl") return;
			const node = nodesById.get(id);
			if (node === void 0) return;
			try {
				node.sizeBytes = await measureDirectoryBytes(dirname(snap.location.path));
			} catch {
				node.sizeBytes = 0;
			}
		}));
		const titleFor = (id) => {
			const snap = snapshotById.get(id);
			if (snap === void 0) return null;
			return readSessionTitle(this.ctx, snap.header);
		};
		const originFor = (id) => snapshotById.get(id)?.header.origin ?? null;
		const toSummary = (node, parentId, rootId, depth) => {
			const loc = snapshotById.get(node.sessionId)?.location;
			return {
				sessionId: node.sessionId,
				title: titleFor(node.sessionId),
				origin: node.origin ?? "rewind",
				parentSessionId: parentId,
				rootSessionId: rootId,
				depth,
				path: loc?.kind === "jsonl" ? loc.path : null,
				sizeBytes: node.sizeBytes,
				createdAt: node.createdAt,
				live: isSessionLive(this.ctx, node.sessionId)
			};
		};
		const classification = classifyRollbackSubsessions({
			rootId: sessionId,
			rootEvents: rawEvents,
			truncateBeforeSeq: boundary.truncateBeforeSeq,
			inheritedEventCount: boundary.inheritedEventCount,
			cutEventTime: boundary.cutEventTime,
			childrenByParent,
			toSummary
		});
		const deletedSubagentIds = classification.deletedSubagents.map((s) => s.sessionId);
		const deletedSideSessionIds = classification.deletedSideSessions.map((s) => s.sessionId);
		const preservedSubagentIds = classification.preservedSubagents.map((s) => s.sessionId);
		const activeSchedules = await this.findActiveSchedules(sessionId, signal);
		const gate = await checkStopGate(this.ctx, {
			sessionIds: [
				sessionId,
				...deletedSubagentIds,
				...preservedSubagentIds,
				...deletedSideSessionIds
			],
			tracker: this.agentTracker,
			resolveTitle: titleFor,
			resolveOrigin: originFor,
			ignoreScheduleActivity: true,
			includeSubagentCatalogRoots: [sessionId],
			signal
		});
		const requiresUpgradeToV4 = targetSnapshot.formatStatus === "migration-required";
		const confirmationLevel = computeConfirmationLevel(boundary.removedTurns, classification.deletedSubagents, classification.deletedSideSessions);
		const planHash = computeRollbackPlanHash({
			sessionId,
			revision: await this.computeSessionRevision(targetSnapshot, rawEvents),
			cutSeq: boundary.cutSeq,
			truncateBeforeSeq: boundary.truncateBeforeSeq,
			rewritesInheritedPrefix: boundary.rewritesInheritedPrefix,
			appendsInheritedMarker: boundary.appendsInheritedMarker,
			newIsSeeded: boundary.newIsSeeded,
			isFirstUserMessageReset: boundary.isFirstUserMessageReset,
			appendsCancelSplice: boundary.appendsCancelSplice,
			deletedSubagentIds,
			deletedSideIds: deletedSideSessionIds
		});
		return {
			result: {
				sessionId,
				sessionTitle: titleFor(sessionId) ?? sessionId,
				origin,
				cutSeq: boundary.cutSeq,
				truncateBeforeSeq: boundary.truncateBeforeSeq,
				isFirstUserMessageReset: boundary.isFirstUserMessageReset,
				rewritesInheritedPrefix: boundary.rewritesInheritedPrefix,
				appendsInheritedMarker: boundary.appendsInheritedMarker,
				appendsCancelSplice: boundary.appendsCancelSplice,
				...boundary.messageId === void 0 ? {} : { messageId: boundary.messageId },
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
				planHash
			},
			nodesById,
			snapshotById,
			deletedSubagentIds,
			deletedSideSessionIds,
			requiresUpgradeToV4
		};
	}
	async readSessionEvents(sessionId, signal) {
		const liveSession = this.ctx.sessions.get(SessionId(sessionId));
		if (liveSession !== void 0 && typeof liveSession.readEvents === "function") {
			const events = await liveSession.readEvents();
			return {
				rawHeader: liveSession.header,
				rawEvents: toRawEvents(events),
				inheritedEventCountHint: liveSession.inheritedEventCount
			};
		}
		const handle = await this.ctx.sessionPersistence.open(SessionId(sessionId), "read", { signal });
		try {
			const slice = await handle.read(0, void 0, { signal });
			return {
				rawHeader: handle.header,
				rawEvents: toRawEvents(slice.events),
				inheritedEventCountHint: handle.inheritedEventCount
			};
		} finally {
			await handle.close();
		}
	}
	async computeSessionRevision(snapshot, events) {
		const last = events[events.length - 1];
		const logical = `${snapshot.formatStatus ?? ""}:${events.length}:${last?.seq ?? -1}:${last?.time ?? ""}`;
		if (snapshot.location?.kind !== "jsonl") return logical;
		try {
			const info = await stat(snapshot.location.path, { bigint: true });
			return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${logical}`;
		} catch {
			return logical;
		}
	}
	async findActiveSchedules(sessionId, signal) {
		const schedule = optionalService$1(this.ctx, "schedule");
		if (schedule === void 0) return [];
		let tasks;
		try {
			tasks = await fetchAllScheduleTasks(schedule, signal);
		} catch {
			if (signal?.aborted === true) throw abortError$2(signal);
			return [];
		}
		const notices = [];
		for (const task of tasks) {
			if (task.status !== "active") continue;
			const target = task.target;
			let direct = false;
			let targetSessionId = null;
			if (target.kind === "session" || target.kind === "new_once") {
				targetSessionId = String(target.sessionId);
				if (targetSessionId === sessionId) direct = true;
			}
			const involved = (task.involvedSessionIds ?? []).some((sid) => String(sid) === sessionId);
			if (!direct && !involved) continue;
			const relation = direct ? "direct" : "involved";
			notices.push({
				id: String(task.id),
				title: task.title,
				status: task.status,
				relation,
				targetKind: target.kind,
				targetSessionId,
				scheduledAt: typeof task.scheduledAt === "string" ? task.scheduledAt : null
			});
		}
		return notices;
	}
	async refreshBlankCheckpoint(sessionId, header, warnings) {
		const storageDomain = optionalService$1(this.ctx, "storageDomain");
		if (storageDomain === void 0 || typeof storageDomain.get !== "function") return;
		try {
			const table = storageDomain.get("session_projcache")?.table("sessions");
			if (table === void 0 || typeof table.put !== "function") {
				warnings.push(`Failed to refresh blank checkpoint for session "${sessionId}": session_projcache.sessions.put is unavailable`);
				return;
			}
			const createdAt = typeof header.createdAt === "number" && Number.isFinite(header.createdAt) && header.createdAt >= 0 ? Math.trunc(header.createdAt) : 0;
			await table.put(sessionId, {
				identity: {
					formatVersion: 4,
					createdAt,
					...typeof header.cwd === "string" ? { cwd: header.cwd } : {},
					isSeeded: false,
					inheritedEventCount: 0
				},
				rows: { sessionListMetadata: {
					ver: 1,
					seq: -1,
					val: {
						blank: true,
						lastPromptAt: null
					}
				} }
			});
		} catch (error) {
			warnings.push(`Failed to refresh blank checkpoint for session "${sessionId}": ${errorMessage(error)}`);
		}
	}
	async deleteChildSession(childId, workspaces, warnings, signal) {
		let current;
		try {
			current = await this.ctx.sessionPersistence.stat(SessionId(childId), { signal });
		} catch (error) {
			warnings.push(`Failed to stat subsession "${childId}": ${errorMessage(error)}`);
			return false;
		}
		if (current !== void 0) {
			if (current.location?.kind !== "jsonl") {
				warnings.push(`Skipped subsession "${childId}": non-JSONL location kind.`);
				return false;
			}
			const sessionDir = dirname(current.location.path);
			let handle;
			try {
				handle = await this.ctx.sessionPersistence.open(SessionId(childId), "write", { signal });
			} catch (error) {
				warnings.push(`Failed to lock subsession "${childId}" for deletion: ${errorMessage(error)}`);
				return false;
			}
			let removed = false;
			try {
				await rm(sessionDir, {
					recursive: true,
					force: true
				});
				removed = true;
			} catch (error) {
				warnings.push(`Failed to remove subsession directory "${childId}": ${errorMessage(error)}`);
			} finally {
				try {
					await handle.close();
				} catch (error) {
					warnings.push(`Failed to close subsession handle "${childId}": ${errorMessage(error)}`);
				}
			}
			if (!removed) return false;
		}
		for (const workspace of workspaces) try {
			if (typeof workspace.detachSession === "function") await workspace.detachSession(SessionId(childId));
		} catch (error) {
			warnings.push(`Failed to detach subsession "${childId}" from workspace: ${errorMessage(error)}`);
		}
		await this.cleanStorageDomains(childId, [["session_projcache", "sessions"], ["session_auto_resume", "running"]], warnings);
		return true;
	}
	async cleanStorageDomains(sessionId, targets, warnings) {
		const storageDomain = optionalService$1(this.ctx, "storageDomain");
		if (storageDomain === void 0 || typeof storageDomain.get !== "function") return;
		for (const [domainName, tableName] of targets) try {
			const domain = storageDomain.get(domainName);
			if (domain === void 0) continue;
			await domain.table(tableName).delete(sessionId);
		} catch (error) {
			warnings.push(`Failed to clean storage domain "${domainName}.${tableName}" for "${sessionId}": ${errorMessage(error)}`);
		}
	}
};
// lib/types/server/query/tokenizer-core.js
const MAX_SEARCH_QUERY_LENGTH = 1e3;
var InvalidSearchQueryError = class extends Error {
	code = "SESSION_QUERY_INVALID_QUERY";
	constructor(message) {
		super(message);
		this.name = "InvalidSearchQueryError";
	}
};
const WORD_SEGMENTER = new Intl.Segmenter("zh", { granularity: "word" });
const HAN_ONLY_RE = /^\p{Script=Han}+$/u;
const HAN_RUN_RE = /\p{Script=Han}{3,}/gu;
const ASCII_IDENT_RE = /^[a-z0-9_.-]+$/i;
function isControlCodeUnit(code) {
	return code >= 0 && code <= 8 || code === 11 || code === 12 || code >= 14 && code <= 31 || code === 127 || code === 65534 || code === 65535;
}
function replaceControlChars(text, replacement) {
	let out = "";
	let last = 0;
	for (let i = 0; i < text.length; i += 1) if (isControlCodeUnit(text.charCodeAt(i))) {
		if (i > last) out += text.slice(last, i);
		out += replacement;
		last = i + 1;
	}
	return last === 0 ? text : out + text.slice(last);
}
function sanitizeInput(text) {
	return replaceControlChars(text, " ");
}
function cleanToken(text) {
	return replaceControlChars(text, "").trim();
}
function escapeFtsPhrase(value) {
	return `"${value.replaceAll("\"", "\"\"")}"`;
}
function pushUnique(target, seen, value) {
	if (value.length === 0) return;
	const key = value.toLowerCase();
	if (seen.has(key)) return;
	seen.add(key);
	target.push(value);
}
function segmentForIndex(text) {
	if (typeof text !== "string" || text.length === 0) return {
		primary: [],
		expansions: []
	};
	const cleaned = sanitizeInput(text);
	const primary = [];
	const expansions = [];
	const expansionSeen = /* @__PURE__ */ new Set();
	for (const part of WORD_SEGMENTER.segment(cleaned)) {
		if (!part.isWordLike) continue;
		const token = cleanToken(part.segment).toLowerCase();
		if (token.length === 0) continue;
		primary.push(token);
		if (HAN_ONLY_RE.test(token)) {
			const chars = Array.from(token);
			if (chars.length >= 3) for (let i = 0; i <= chars.length - 2; i += 1) {
				const bigram = `${chars[i]}${chars[i + 1]}`;
				if (!expansionSeen.has(bigram)) {
					expansionSeen.add(bigram);
					expansions.push(bigram);
				}
			}
		} else if (ASCII_IDENT_RE.test(token) && (token.includes("_") || token.includes("-"))) {
			for (const sub of token.split(/[_-]+/u)) if (sub.length > 0 && sub !== token && !expansionSeen.has(sub)) {
				expansionSeen.add(sub);
				expansions.push(sub);
			}
		}
	}
	const primarySet = new Set(primary);
	for (const match of cleaned.matchAll(HAN_RUN_RE)) {
		const chars = Array.from(match[0]);
		for (let i = 0; i <= chars.length - 2; i += 1) {
			const bigram = `${chars[i]}${chars[i + 1]}`;
			if (!primarySet.has(bigram) && !expansionSeen.has(bigram)) {
				expansionSeen.add(bigram);
				expansions.push(bigram);
			}
		}
	}
	return {
		primary,
		expansions
	};
}
function isWhitespaceChar(ch) {
	return /\s/u.test(ch);
}
function segmentWordTokens(text) {
	const out = [];
	for (const part of WORD_SEGMENTER.segment(text)) {
		if (!part.isWordLike) continue;
		const raw = cleanToken(part.segment);
		const token = raw.toLowerCase();
		if (token.length === 0) continue;
		out.push({
			raw,
			token
		});
	}
	return out;
}
function makeSingleTokenClause(raw, token) {
	if (HAN_ONLY_RE.test(token) && Array.from(token).length === 1) return {
		kind: "prefix",
		raw,
		tokens: [token],
		ftsExpr: `${escapeFtsPhrase(token)}*`
	};
	return {
		kind: "term",
		raw,
		tokens: [token],
		ftsExpr: escapeFtsPhrase(token)
	};
}
function makePhraseClause(text) {
	const phraseDisplay = text.trim().replace(/\s+/gu, " ");
	const wordTokens = segmentWordTokens(text);
	if (wordTokens.length === 0) return null;
	const tokens = wordTokens.map((entry) => entry.token);
	return {
		kind: "phrase",
		raw: phraseDisplay,
		tokens,
		ftsExpr: escapeFtsPhrase(tokens.join(" "))
	};
}
function formatFtsExpression(orBranches, excludeClauses, transformExpr, includeExcludes) {
	const activeExcludes = includeExcludes ? excludeClauses : [];
	const branchExprs = orBranches.map((branch) => {
		const parts = branch.map((clause) => transformExpr(clause.ftsExpr));
		if (parts.length === 1) return parts[0];
		if (orBranches.length > 1 || activeExcludes.length > 0) return `(${parts.join(" AND ")})`;
		return parts.join(" AND ");
	});
	let positiveExpr = branchExprs.length === 1 ? branchExprs[0] : branchExprs.join(" OR ");
	if (branchExprs.length > 1 && activeExcludes.length > 0) positiveExpr = `(${positiveExpr})`;
	if (activeExcludes.length === 0) return positiveExpr;
	return `${positiveExpr} ${activeExcludes.map((clause) => `NOT ${transformExpr(clause.ftsExpr)}`).join(" ")}`;
}
/**
* Validate and compile a user search query into a safe FTS5 MATCH expression.
* Throws `InvalidSearchQueryError` when the input is invalid or empty.
*/
function parseSearchQueryCore(rawQuery) {
	if (typeof rawQuery !== "string") throw new InvalidSearchQueryError("Search query must be text.");
	if (rawQuery.includes("\0")) throw new InvalidSearchQueryError("Search query must not contain NUL bytes.");
	const normalizedQuery = rawQuery.trim().replace(/\s+/gu, " ");
	if (normalizedQuery.length === 0) throw new InvalidSearchQueryError("Search query must contain non-whitespace text.");
	if (normalizedQuery.length > 1e3) throw new InvalidSearchQueryError(`Search query exceeds maximum length of ${MAX_SEARCH_QUERY_LENGTH} characters.`);
	const orBranches = [];
	let currentBranch = [];
	const excludeClauses = [];
	const displayTerms = [];
	const seenDisplay = /* @__PURE__ */ new Set();
	const input = sanitizeInput(normalizedQuery);
	let sawBareOr = false;
	let index = 0;
	const flushBranch = () => {
		if (currentBranch.length > 0) {
			orBranches.push(currentBranch);
			currentBranch = [];
		}
	};
	while (index < input.length) {
		const ch = input[index];
		if (isWhitespaceChar(ch)) {
			index += 1;
			continue;
		}
		const atWordStart = index === 0 || isWhitespaceChar(input[index - 1]);
		if (ch === "\"") {
			const closeIndex = input.indexOf("\"", index + 1);
			if (closeIndex >= 0) {
				const phrase = makePhraseClause(input.slice(index + 1, closeIndex));
				if (phrase !== null) {
					currentBranch.push(phrase);
					pushUnique(displayTerms, seenDisplay, phrase.raw);
				}
				index = closeIndex + 1;
				continue;
			}
			index += 1;
			continue;
		}
		if (ch === "-" && atWordStart) {
			const next = input[index + 1];
			if (next === "\"") {
				const closeIndex = input.indexOf("\"", index + 2);
				if (closeIndex >= 0) {
					const phrase = makePhraseClause(input.slice(index + 2, closeIndex));
					if (phrase !== null) excludeClauses.push(phrase);
					index = closeIndex + 1;
					continue;
				}
				index += 2;
				continue;
			}
			if (next !== void 0 && !isWhitespaceChar(next)) {
				let end = index + 1;
				while (end < input.length && !isWhitespaceChar(input[end]) && input[end] !== "\"") end += 1;
				const rawExclude = input.slice(index + 1, end);
				const wordTokens = segmentWordTokens(rawExclude);
				if (wordTokens.length === 1) excludeClauses.push(makeSingleTokenClause(wordTokens[0].raw, wordTokens[0].token));
				else if (wordTokens.length >= 2) {
					const tokens = wordTokens.map((entry) => entry.token);
					excludeClauses.push({
						kind: "phrase",
						raw: rawExclude.trim(),
						tokens,
						ftsExpr: escapeFtsPhrase(tokens.join(" "))
					});
				}
				index = end;
				continue;
			}
			index += 1;
			continue;
		}
		let end = index;
		while (end < input.length && !isWhitespaceChar(input[end]) && input[end] !== "\"") end += 1;
		const chunk = input.slice(index, end);
		const atWordEnd = end === input.length || isWhitespaceChar(input[end]);
		if (chunk === "OR" && atWordStart && atWordEnd) {
			sawBareOr = true;
			flushBranch();
			index = end;
			continue;
		}
		for (const entry of segmentWordTokens(chunk)) {
			pushUnique(displayTerms, seenDisplay, entry.raw);
			currentBranch.push(makeSingleTokenClause(entry.raw, entry.token));
		}
		index = end;
	}
	flushBranch();
	if (orBranches.length === 0 && sawBareOr) {
		orBranches.push([makeSingleTokenClause("OR", "or")]);
		pushUnique(displayTerms, seenDisplay, "OR");
	}
	if (orBranches.length === 0) {
		if (excludeClauses.length > 0) throw new InvalidSearchQueryError("Search query must contain at least one positive searchable term.");
		throw new InvalidSearchQueryError("Search query must contain at least one searchable term.");
	}
	const clauses = orBranches.flat();
	const identity = (expr) => expr;
	const candidateFtsMatch = formatFtsExpression(orBranches, excludeClauses, identity, false);
	return {
		normalizedQuery,
		ftsMatch: formatFtsExpression(orBranches, excludeClauses, identity, true),
		candidateFtsMatch,
		displayTerms,
		clauses,
		orBranches,
		excludeClauses
	};
}
function containsTokenSequence(haystack, needle) {
	if (needle.length === 0) return true;
	if (needle.length > haystack.length) return false;
	for (let i = 0; i <= haystack.length - needle.length; i += 1) {
		let matched = true;
		for (let j = 0; j < needle.length; j += 1) if (haystack[i + j] !== needle[j]) {
			matched = false;
			break;
		}
		if (matched) return true;
	}
	return false;
}
function matchClause(clause, primary, allTokens, lowerText) {
	if (clause.kind === "phrase") {
		const rawLower = clause.raw.trim().toLowerCase();
		return containsTokenSequence(primary, clause.tokens) || rawLower.length > 0 && lowerText.includes(rawLower);
	}
	if (clause.kind === "prefix") {
		const target = clause.tokens[0] ?? clause.raw.toLowerCase();
		if (target.length === 0) return true;
		for (const tok of allTokens) if (tok.startsWith(target)) return true;
		return lowerText.includes(target);
	}
	const target = clause.tokens[0] ?? clause.raw.toLowerCase();
	if (target.length === 0) return true;
	return allTokens.has(target);
}
/**
* In-memory matching predicate consistent with `tokenizeForIndex` and FTS5
* `parseSearchQuery` semantics, used by the Live Overlay and stage-2 filtering.
*/
function matchTextWithParsedQuery(text, parsedQuery) {
	if (typeof text !== "string" || text.length === 0) return false;
	const { primary, expansions } = segmentForIndex(text);
	if (primary.length === 0 && expansions.length === 0) return false;
	const allTokens = new Set(primary);
	for (const exp of expansions) allTokens.add(exp);
	const lowerText = sanitizeInput(text).toLowerCase();
	const excludes = parsedQuery.excludeClauses;
	if (excludes && excludes.length > 0 && excludes.some((clause) => matchClause(clause, primary, allTokens, lowerText))) return false;
	const orBranches = parsedQuery.orBranches;
	if (orBranches && orBranches.length > 0) return orBranches.some((branch) => branch.every((clause) => matchClause(clause, primary, allTokens, lowerText)));
	const clauses = parsedQuery.clauses;
	if (clauses && clauses.length > 0) return clauses.every((clause) => matchClause(clause, primary, allTokens, lowerText));
	if (parsedQuery.displayTerms.length === 0) return false;
	for (const term of parsedQuery.displayTerms) {
		const lower = term.trim().toLowerCase();
		if (lower.length === 0) continue;
		if (!allTokens.has(lower) && !lowerText.includes(lower)) return false;
	}
	return true;
}
function normalizeSnippetSource(text) {
	return sanitizeInput(text).replace(/\s+/gu, " ").trim();
}
function findFirstMatchCodePointIndex(cleanText, lowerTerms) {
	if (cleanText.length === 0 || lowerTerms.length === 0) return null;
	const lowerText = cleanText.toLowerCase();
	let bestUtf16Index = null;
	for (const term of lowerTerms) {
		if (term.length === 0) continue;
		const idx = lowerText.indexOf(term);
		if (idx >= 0 && (bestUtf16Index === null || idx < bestUtf16Index)) bestUtf16Index = idx;
	}
	if (bestUtf16Index === null) return null;
	return Array.from(cleanText.slice(0, bestUtf16Index)).length;
}
function windowTextAroundCodePoint(cleanText, matchCpIndex, maxChars) {
	const chars = Array.from(cleanText);
	if (chars.length <= maxChars) return cleanText;
	if (maxChars <= 0) return "";
	if (maxChars === 1) return "…";
	const safeMatch = Math.min(Math.max(0, matchCpIndex), chars.length - 1);
	let start = Math.max(0, safeMatch - Math.floor(maxChars / 3));
	const prefix = start > 0 ? "…" : "";
	let suffix = "…";
	let contentLen = maxChars - prefix.length - suffix.length;
	if (contentLen < 1) {
		start = safeMatch;
		suffix = "";
		contentLen = maxChars - prefix.length;
	} else if (safeMatch >= start + contentLen) start = safeMatch - contentLen + 1;
	let end = Math.min(chars.length, start + contentLen);
	if (end === chars.length) {
		suffix = "";
		contentLen = maxChars - prefix.length;
		start = Math.max(0, end - contentLen);
	}
	end = Math.min(chars.length, start + contentLen);
	return `${prefix}${chars.slice(start, end).join("")}${suffix}`;
}
function truncateTail(cleanText, maxChars) {
	if (maxChars <= 0) return "";
	const chars = Array.from(cleanText);
	if (chars.length <= maxChars) return cleanText;
	if (maxChars === 1) return "…";
	return `${chars.slice(0, maxChars - 1).join("")}…`;
}
/**
* Build a bounded plain-text excerpt from raw document text and session title,
* preserving original wording (never returning tokenized text).
*/
function buildSnippet(rawText, title, terms, maxChars = 240) {
	const cleanBody = normalizeSnippetSource(rawText);
	const cleanTitle = normalizeSnippetSource(title);
	const lowerTerms = terms.map((term) => term.trim().toLowerCase()).filter((term) => term.length > 0);
	const titleMatchCp = findFirstMatchCodePointIndex(cleanTitle, lowerTerms);
	const bodyMatchCp = findFirstMatchCodePointIndex(cleanBody, lowerTerms);
	const titleMatched = titleMatchCp !== null;
	const bodyMatched = bodyMatchCp !== null;
	let matchField;
	if (titleMatched && bodyMatched) matchField = "both";
	else if (titleMatched) matchField = "title";
	else if (bodyMatched) matchField = "body";
	else matchField = cleanBody.length > 0 ? "body" : "title";
	if (matchField === "title") {
		if (cleanBody.length === 0) return {
			snippet: windowTextAroundCodePoint(cleanTitle, titleMatchCp ?? 0, maxChars),
			matchField
		};
		const titleHeader = `[${cleanTitle}] — `;
		const headerChars = Array.from(titleHeader);
		if (headerChars.length + 12 <= maxChars) return {
			snippet: `${titleHeader}${truncateTail(cleanBody, maxChars - headerChars.length)}`,
			matchField
		};
		return {
			snippet: windowTextAroundCodePoint(cleanTitle, titleMatchCp ?? 0, maxChars),
			matchField
		};
	}
	return {
		snippet: windowTextAroundCodePoint(cleanBody, bodyMatchCp ?? 0, maxChars),
		matchField
	};
}
// lib/types/server/tools/agent-registry.js
/**
* Structural equivalent of `@deepseek-ai/dsh-tools` `AgentToolRegistry`.
*
* Kept dependency-free so this plugin does not require `@deepseek-ai/dsh-tools`
* in `node_modules`: `ctx.tools.include(registry)` only consumes
* `Pick<ToolRegistry, "get" | "getAll">`.
*/
/** Registry holding all plugin tools while exposing a per-Agent visibility subset. */
var ScopedAgentToolRegistry = class {
	tools = /* @__PURE__ */ new Map();
	added = /* @__PURE__ */ new WeakMap();
	resolving = /* @__PURE__ */ new WeakSet();
	onMissingScope;
	constructor(options = {}) {
		this.onMissingScope = options.onMissingScope;
	}
	/** Register a tool definition globally and return its unregister callback. */
	register(tool) {
		if (this.tools.has(tool.name)) throw new Error(`tool "${tool.name}" is already registered`);
		this.tools.set(tool.name, tool);
		return () => {
			if (this.tools.get(tool.name) === tool) this.tools.delete(tool.name);
		};
	}
	/**
	* Replace the registered tools one Agent sees.
	* An empty list hides every tool from that Agent.
	* @throws Error when any name is not registered here.
	*/
	set(agent, names) {
		const unknown = names.filter((name) => !this.tools.has(name));
		if (unknown.length > 0) throw new Error(`cannot add unregistered tool${unknown.length > 1 ? "s" : ""} ${unknown.map((name) => `"${name}"`).join(", ")} to an Agent`);
		this.added.set(agent, new Set(names));
	}
	/** Drop an Agent visibility binding (e.g. on `agent/disposed`). */
	delete(agent) {
		this.added.delete(agent);
	}
	/** Check whether a specific tool is currently visible to an Agent. */
	has(agent, name) {
		return this.added.get(agent)?.has(name) === true && this.tools.has(name);
	}
	/** Return the visible tool names currently assigned to an Agent. */
	getVisibleNames(agent) {
		const names = this.added.get(agent);
		if (names === void 0) return [];
		return [...names].filter((name) => this.tools.has(name));
	}
	/** Look up a tool by name, enforcing per-Agent visibility when `scope` is provided. */
	get(name, scope) {
		if (scope !== void 0) {
			if (this.ensureScope(scope)?.has(name) !== true) return void 0;
		}
		return this.tools.get(name);
	}
	/** List all registered tools, or only those visible to `scope` when provided. */
	getAll(scope) {
		const all = [...this.tools.values()];
		if (scope === void 0) return all;
		const names = this.ensureScope(scope);
		return names === void 0 ? [] : all.filter((tool) => names.has(tool.name));
	}
	/**
	* Read a scope's visibility set, self-healing a missing binding once through
	* `onMissingScope` (e.g. HMR reload, startup race, or an unlisted subagent).
	*/
	ensureScope(scope) {
		const existing = this.added.get(scope);
		if (existing !== void 0) return existing;
		const onMissingScope = this.onMissingScope;
		if (onMissingScope === void 0 || this.resolving.has(scope)) return;
		this.resolving.add(scope);
		try {
			onMissingScope(scope);
		} finally {
			this.resolving.delete(scope);
		}
		return this.added.get(scope);
	}
};
// lib/types/server/tools/policy-store.js
/**
* Three-layer model search tool policy store (`session_manager_search_tools`, v1).
*
* Completely decoupled from the SQLite search index database so clearing or
* rebuilding search indexes never erases tool exposure policies.
*/
/** Zod schema for per-workspace or per-session override modes. */
const crossWorkspaceModeSchema = z.enum([
	"inherit",
	"enabled",
	"disabled"
]);
/** Zod schema for global model search tool policy settings. */
const searchToolGlobalPolicySchema = z.object({
	toolsEnabled: z.boolean(),
	onlyIndexedWorkspaces: z.boolean(),
	allowCrossWorkspaceByDefault: z.boolean(),
	allowCurrentSessionSearch: z.boolean().default(true),
	updatedAt: z.number()
});
/** Zod schema for per-workspace model search tool policy settings. */
const searchToolWorkspacePolicySchema = z.object({
	toolDisabledOverride: z.boolean(),
	allowCrossWorkspaceRead: z.boolean(),
	crossWorkspaceEnabled: crossWorkspaceModeSchema,
	currentSessionSearchEnabled: crossWorkspaceModeSchema.default("inherit"),
	updatedAt: z.number()
});
/** Zod schema for per-session cross-workspace search overrides. */
const searchToolSessionPolicySchema = z.object({
	crossWorkspaceMode: crossWorkspaceModeSchema,
	updatedAt: z.number()
});
/** Return the safe default global policy (search tools disabled until opted in). */
function defaultSearchToolGlobalPolicy() {
	return {
		toolsEnabled: false,
		onlyIndexedWorkspaces: true,
		allowCrossWorkspaceByDefault: false,
		allowCurrentSessionSearch: true,
		updatedAt: 0
	};
}
/** Return the default per-workspace policy inheriting global settings. */
function defaultSearchToolWorkspacePolicy() {
	return {
		toolDisabledOverride: false,
		allowCrossWorkspaceRead: true,
		crossWorkspaceEnabled: "inherit",
		currentSessionSearchEnabled: "inherit",
		updatedAt: 0
	};
}
/** Return the default per-session policy inheriting workspace/global settings. */
function defaultSearchToolSessionPolicy() {
	return {
		crossWorkspaceMode: "inherit",
		updatedAt: 0
	};
}
/** Storage domain specification for persisting search tool policies independently of the index DB. */
const SEARCH_TOOLS_POLICY_DOMAIN_SPEC = defineDomain({
	name: "session_manager_search_tools",
	version: 1,
	invalidRecords: "backup-and-skip",
	global: {
		schema: searchToolGlobalPolicySchema,
		initial: defaultSearchToolGlobalPolicy()
	},
	tables: {
		workspaces: domainTable(searchToolWorkspacePolicySchema),
		sessions: domainTable(searchToolSessionPolicySchema)
	}
});
/**
* Resolve effective tool visibility and readable cross-workspace IDs
* from the three-layer global/workspace/session policy model.
*/
function resolveEffectiveToolPolicy(input) {
	const wsIndexed = input.workspaceIndexEnabled;
	const baseEligible = input.global.toolsEnabled && !input.workspace.toolDisabledOverride && (!input.global.onlyIndexedWorkspaces || wsIndexed);
	let currentSessionSearchVisible = false;
	let currentSessionOnlyMode = false;
	if (baseEligible) {
		currentSessionSearchVisible = true;
		currentSessionOnlyMode = false;
	} else if (input.global.toolsEnabled && !input.workspace.toolDisabledOverride) {
		const wsSelfAllowed = input.workspace.currentSessionSearchEnabled === "inherit" ? input.global.allowCurrentSessionSearch : input.workspace.currentSessionSearchEnabled === "enabled";
		currentSessionSearchVisible = wsSelfAllowed;
		currentSessionOnlyMode = wsSelfAllowed;
	}
	const wsCrossDefault = input.workspace.crossWorkspaceEnabled === "inherit" ? input.global.allowCrossWorkspaceByDefault : input.workspace.crossWorkspaceEnabled === "enabled";
	const crossWorkspaceEnabled = baseEligible && (input.session.crossWorkspaceMode === "inherit" ? wsCrossDefault : input.session.crossWorkspaceMode === "enabled");
	return {
		baseToolsVisible: baseEligible,
		currentSessionSearchVisible,
		currentSessionOnlyMode,
		workspaceSearchIndexed: wsIndexed,
		crossWorkspaceToolVisible: crossWorkspaceEnabled,
		readableCrossWorkspaceIds: input.allWorkspaces.filter((w) => w.id !== input.workspaceId && w.indexEnabled && w.allowCrossWorkspaceRead).map((w) => w.id)
	};
}
function normalizeGlobal(value, fallback = defaultSearchToolGlobalPolicy()) {
	return {
		toolsEnabled: Boolean(value?.toolsEnabled ?? fallback.toolsEnabled),
		onlyIndexedWorkspaces: Boolean(value?.onlyIndexedWorkspaces ?? fallback.onlyIndexedWorkspaces),
		allowCrossWorkspaceByDefault: Boolean(value?.allowCrossWorkspaceByDefault ?? fallback.allowCrossWorkspaceByDefault),
		allowCurrentSessionSearch: Boolean(value?.allowCurrentSessionSearch ?? fallback.allowCurrentSessionSearch),
		updatedAt: typeof value?.updatedAt === "number" && Number.isFinite(value.updatedAt) ? value.updatedAt : fallback.updatedAt
	};
}
function normalizeWorkspace(value, fallback = defaultSearchToolWorkspacePolicy()) {
	return {
		toolDisabledOverride: Boolean(value?.toolDisabledOverride ?? fallback.toolDisabledOverride),
		allowCrossWorkspaceRead: Boolean(value?.allowCrossWorkspaceRead ?? fallback.allowCrossWorkspaceRead),
		crossWorkspaceEnabled: normalizeMode(value?.crossWorkspaceEnabled, fallback.crossWorkspaceEnabled),
		currentSessionSearchEnabled: normalizeMode(value?.currentSessionSearchEnabled, fallback.currentSessionSearchEnabled),
		updatedAt: typeof value?.updatedAt === "number" && Number.isFinite(value.updatedAt) ? value.updatedAt : fallback.updatedAt
	};
}
function normalizeSession(value, fallback = defaultSearchToolSessionPolicy()) {
	return {
		crossWorkspaceMode: normalizeMode(value?.crossWorkspaceMode, fallback.crossWorkspaceMode),
		updatedAt: typeof value?.updatedAt === "number" && Number.isFinite(value.updatedAt) ? value.updatedAt : fallback.updatedAt
	};
}
function normalizeMode(value, fallback) {
	return value === "inherit" || value === "enabled" || value === "disabled" ? value : fallback;
}
/**
* Persistent store for global, workspace, and session tool policies.
* Operates cleanly in-memory when `storageDomain` is unavailable and
* hydrates/persists automatically once `storageDomain` attaches.
*/
var SearchToolPolicyStore = class {
	domain;
	facility;
	globalPolicy = defaultSearchToolGlobalPolicy();
	workspacePolicies = /* @__PURE__ */ new Map();
	sessionPolicies = /* @__PURE__ */ new Map();
	listeners = /* @__PURE__ */ new Set();
	closed = false;
	async attachStorageDomain(storageDomain) {
		if (this.closed) return;
		this.facility = storageDomain;
		if (this.domain !== void 0) {
			try {
				await this.domain.close();
			} catch {}
			this.domain = void 0;
		}
		if (storageDomain === void 0 || typeof storageDomain.open !== "function") return;
		try {
			const opened = await storageDomain.open(SEARCH_TOOLS_POLICY_DOMAIN_SPEC);
			if (this.closed) {
				try {
					await opened.close();
				} catch {}
				return;
			}
			this.domain = opened;
			await this.hydrateAndMerge(opened);
		} catch {}
	}
	async hydrateAndMerge(domain) {
		const storedGlobal = normalizeGlobal(domain.global.get());
		if (storedGlobal.updatedAt >= this.globalPolicy.updatedAt) this.globalPolicy = storedGlobal;
		else await domain.global.set(this.globalPolicy);
		const wsTable = domain.table("workspaces");
		for (const [id, value] of wsTable.entries()) {
			const stored = normalizeWorkspace(value);
			const mem = this.workspacePolicies.get(id);
			if (mem === void 0 || stored.updatedAt >= mem.updatedAt) this.workspacePolicies.set(id, stored);
			else await wsTable.put(id, mem);
		}
		for (const [id, mem] of this.workspacePolicies) if (wsTable.get(id) === void 0) await wsTable.put(id, mem);
		const sessionTable = domain.table("sessions");
		for (const [id, value] of sessionTable.entries()) {
			const stored = normalizeSession(value);
			const mem = this.sessionPolicies.get(id);
			if (mem === void 0 || stored.updatedAt >= mem.updatedAt) this.sessionPolicies.set(id, stored);
			else await sessionTable.put(id, mem);
		}
		for (const [id, mem] of this.sessionPolicies) if (sessionTable.get(id) === void 0) await sessionTable.put(id, mem);
		this.emit({ scope: "global" });
	}
	detachStorageDomain(storageDomain) {
		if (storageDomain !== void 0 && this.facility !== storageDomain) return;
		const old = this.domain;
		this.domain = void 0;
		this.facility = void 0;
		if (old !== void 0) old.close().catch(() => {});
	}
	/** Return a shallow copy of the current global search tool policy. */
	getGlobalPolicy() {
		return { ...this.globalPolicy };
	}
	/** Merge and persist a partial update to the global search tool policy. */
	async setGlobalPolicy(patch) {
		const next = normalizeGlobal({
			...patch,
			updatedAt: Date.now()
		}, this.globalPolicy);
		this.globalPolicy = next;
		if (this.domain !== void 0) await this.domain.global.set(next);
		this.emit({ scope: "global" });
		return { ...next };
	}
	/** Return the policy for a workspace, or defaults when none is stored. */
	getWorkspacePolicy(workspaceId) {
		const stored = this.workspacePolicies.get(workspaceId);
		return stored === void 0 ? defaultSearchToolWorkspacePolicy() : { ...stored };
	}
	/** Return a snapshot map of all stored per-workspace policies. */
	listWorkspacePolicies() {
		const out = /* @__PURE__ */ new Map();
		for (const [id, policy] of this.workspacePolicies) out.set(id, { ...policy });
		return out;
	}
	/** Merge and persist a partial update to a workspace's search tool policy. */
	async setWorkspacePolicy(workspaceId, patch) {
		const prev = this.getWorkspacePolicy(workspaceId);
		const next = normalizeWorkspace({
			...patch,
			updatedAt: Date.now()
		}, prev);
		this.workspacePolicies.set(workspaceId, next);
		if (this.domain !== void 0) await this.domain.table("workspaces").put(workspaceId, next);
		this.emit({
			scope: "workspace",
			workspaceId
		});
		return { ...next };
	}
	/** Return the policy for a session, or defaults when none is stored. */
	getSessionPolicy(sessionId) {
		const stored = this.sessionPolicies.get(sessionId);
		return stored === void 0 ? defaultSearchToolSessionPolicy() : { ...stored };
	}
	/** Merge and persist a partial update to a session's cross-workspace override. */
	async setSessionPolicy(sessionId, patch) {
		const prev = this.getSessionPolicy(sessionId);
		const next = normalizeSession({
			...patch,
			updatedAt: Date.now()
		}, prev);
		this.sessionPolicies.set(sessionId, next);
		if (this.domain !== void 0) await this.domain.table("sessions").put(sessionId, next);
		this.emit({
			scope: "session",
			sessionId
		});
		return { ...next };
	}
	/** Delete stored session policies for permanently removed sessions. */
	async deleteSessionPolicies(sessionIds) {
		const deleted = [];
		const table = this.domain !== void 0 ? this.domain.table("sessions") : void 0;
		for (const rawId of sessionIds) {
			const id = String(rawId);
			const hadMemory = this.sessionPolicies.delete(id);
			const hadDomain = table !== void 0 && table.get(id) !== void 0;
			if (hadDomain) await table.delete(id);
			if (hadMemory || hadDomain) deleted.push(id);
		}
		if (deleted.length > 0) this.emit({
			scope: "delete",
			sessionIds: deleted
		});
	}
	/** Subscribe to policy changes and return an unsubscribe callback. */
	onPolicyChanged(listener) {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}
	emit(event) {
		for (const listener of [...this.listeners]) try {
			listener(event);
		} catch {}
	}
	async close() {
		if (this.closed) return;
		this.closed = true;
		const old = this.domain;
		this.domain = void 0;
		this.facility = void 0;
		this.listeners.clear();
		if (old !== void 0) try {
			await old.close();
		} catch {}
	}
};
// lib/types/server/tools/search-tools.js
const BASE_TOOL_NAMES = [
	"session_search",
	"session_event_search",
	"session_trace",
	"session_event_trace",
	"session_event_read"
];
const CURRENT_SESSION_TOOL_NAMES = [
	"session_event_search",
	"session_event_trace",
	"session_event_read"
];
const CROSS_WORKSPACE_TOOL_NAME = "cross_workspace_session_search";
const ALL_SEARCH_TOOL_NAMES = [...BASE_TOOL_NAMES, CROSS_WORKSPACE_TOOL_NAME];
const SEARCH_TOOL_PROMPT_SECTION = "session-manager:search-tools";
const SEARCH_TOOL_PROMPT_ORDER = 2310;
const MAX_TOOL_LIMIT = 20;
const DEFAULT_TOOL_MATCHES_PER_SESSION = 3;
const MAX_TOOL_SEARCH_OUTPUT_BYTES = 24576;
const MAX_TRACE_DEPTH = 5;
const MAX_TRACE_NODES = 50;
const MAX_EVENT_READ_WINDOW = 20;
const MAX_EVENT_READ_BYTES = 16384;
const WORKSPACE_NOT_INDEXED_HINT = "Session search indexing is not enabled for the current workspace. You can still use session_event_search to search the current session history. To search past sessions in this workspace, ask the user to enable indexing in Session Manager.";
const CURRENT_SESSION_ONLY_HINT = "Indexing is not enabled for the current workspace, so only the current session history can be searched. Omit session_id to search the current session, or enable indexing for this workspace in Session Manager.";
const TEXT_OUTPUT = {
	schema: { type: "string" },
	render: (_args, value) => [{
		type: "text",
		text: String(value)
	}]
};
/** Constant parameter schema for `session_search` (never changes with policy — protects KV cache). */
const SESSION_SEARCH_PARAMETERS = Object.freeze({
	type: "object",
	additionalProperties: false,
	required: ["query"],
	properties: {
		query: {
			type: "string",
			description: "Literal full-text query over other prior sessions in the current workspace (always excludes the current session). Supports space-separated AND terms, \"exact phrase\", -exclude, OR, case-insensitive matching, CJK text, and code identifiers."
		},
		limit: {
			type: "integer",
			description: `Maximum matching sessions to return (1-20; defaults to 10).`
		},
		matches_per_session: {
			type: "integer",
			description: `Top N most relevant event snippets to return per matched session (1-10; defaults to 3). Original events are prioritized and compaction summaries are automatically down-ranked. Increase to inspect multiple relevant positions within the same session.`
		},
		cursor: {
			type: "string",
			description: "Opaque pagination cursor returned by a previous session_search call to fetch the next page of sessions."
		},
		event_types: {
			type: "array",
			items: { type: "string" },
			description: "Optional event type filter. Common indexed types: user/message (user input/messages), assistant/message (model replies), tool/call (tool invocations and arguments), tool/result (tool outputs; searchable only when tool result indexing is enabled for the workspace), todo/write (task checklist updates), turn/end (turn end summaries). Omit to search all indexed event types."
		},
		surfaces: {
			type: "array",
			items: {
				type: "string",
				enum: [
					"current",
					"shadowed",
					"log-only"
				]
			},
			description: "Optional event surface filter: current (events visible in the active context window), shadowed (earlier original events replaced by context compaction), log-only (metadata events kept only in the event log). Omit to search all surfaces."
		}
	}
});
const SESSION_EVENT_SEARCH_PARAMETERS = Object.freeze({
	type: "object",
	additionalProperties: false,
	required: ["query"],
	properties: {
		session_id: {
			type: "string",
			description: "Target session id. Omit to scan the current session full memory log directly (strictly before the current turn, including original pre-compaction shadowed messages). Passing another session id requires workspace index access."
		},
		query: {
			type: "string",
			description: "Literal full-text query over events in the target session. Supports space-separated AND terms, \"exact phrase\", -exclude, OR, case-insensitive matching, CJK text, and code identifiers."
		},
		event_types: {
			type: "array",
			items: { type: "string" },
			description: "Optional event type filter. Common types: user/message (user input/messages), assistant/message (model replies), tool/call (tool invocations and arguments), tool/result (tool outputs), todo/write (task checklist updates), turn/end (turn end summaries), system/message (system prompts/notices), developer/message (developer instructions), compaction/summary (compaction summaries). Omit to search all event types."
		},
		surfaces: {
			type: "array",
			items: {
				type: "string",
				enum: [
					"current",
					"shadowed",
					"log-only"
				]
			},
			description: "Optional event surface filter: current (events visible in the active context window), shadowed (earlier original events replaced by context compaction), log-only (metadata events kept only in the event log). Omit to search all surfaces; do not restrict surfaces when retrieving pre-compaction details."
		},
		seq_from: {
			type: "integer",
			description: "Optional inclusive lower bound on event sequence number (seq). Omit for no lower bound."
		},
		seq_to: {
			type: "integer",
			description: "Optional inclusive upper bound on event sequence number (seq). When targeting the current session, results are still strictly restricted to seq before the current turn."
		},
		limit: {
			type: "integer",
			description: `Maximum matching events to return (1-20; defaults to 10).`
		},
		cursor: {
			type: "string",
			description: "Opaque pagination cursor returned by a previous session_event_search call to fetch the next page of events."
		}
	}
});
const SESSION_TRACE_PARAMETERS = Object.freeze({
	type: "object",
	additionalProperties: false,
	properties: {
		session_id: {
			type: "string",
			description: "Target session id within authorized workspace boundaries. Omit to trace the current session."
		},
		direction: {
			type: "string",
			enum: [
				"ancestors",
				"descendants",
				"both"
			],
			description: "Lineage direction to traverse: ancestors (parent chain), descendants (child/subagent tree), or both. Defaults to both."
		},
		max_depth: {
			type: "integer",
			description: `Maximum lineage traversal depth (1-5; defaults to 5). Output is also capped at 50 nodes.`
		}
	}
});
const SESSION_EVENT_TRACE_PARAMETERS = Object.freeze({
	type: "object",
	additionalProperties: false,
	required: ["seq"],
	properties: {
		session_id: {
			type: "string",
			description: "Target session id. Omit to inspect an event in the current session (strictly before the current turn). Passing another session id requires workspace index access."
		},
		seq: {
			type: "integer",
			description: "Non-negative target event sequence number whose replacement and derivation lineage should be traced."
		}
	}
});
const SESSION_EVENT_READ_PARAMETERS = Object.freeze({
	type: "object",
	additionalProperties: false,
	required: ["seq"],
	properties: {
		session_id: {
			type: "string",
			description: "Target session id. Omit to read an event from the current session (strictly before the current turn). Passing another session id requires workspace index access."
		},
		seq: {
			type: "integer",
			description: "Non-negative target event sequence number to read in full (total output is capped at 16 KiB)."
		},
		before: {
			type: "integer",
			description: `Number of immediately preceding raw events to include as short summaries (0-20; defaults to 0).`
		},
		after: {
			type: "integer",
			description: `Number of immediately following raw events to include as short summaries (0-20; defaults to 0; strictly before the current turn for the current session).`
		}
	}
});
const CROSS_WORKSPACE_SEARCH_PARAMETERS = Object.freeze({
	type: "object",
	additionalProperties: false,
	required: ["query"],
	properties: {
		query: {
			type: "string",
			description: "Literal full-text query across readable indexed workspaces outside the current workspace. Supports space-separated AND terms, \"exact phrase\", -exclude, OR, case-insensitive matching, CJK text, and code identifiers."
		},
		workspace_ids: {
			type: "array",
			items: { type: "string" },
			description: "Optional subset of authorized cross-workspace ids to search. Omit or pass empty to search all readable indexed workspaces outside the current workspace."
		},
		limit: {
			type: "integer",
			description: `Maximum matching sessions to return (1-20; defaults to 10).`
		},
		matches_per_session: {
			type: "integer",
			description: `Top N most relevant event snippets to return per matched session (1-10; defaults to 3). Original events are prioritized and compaction summaries are automatically down-ranked. Increase to inspect multiple relevant positions within the same session.`
		},
		cursor: {
			type: "string",
			description: "Opaque pagination cursor returned by a previous cross_workspace_session_search call to fetch the next page of sessions."
		},
		event_types: {
			type: "array",
			items: { type: "string" },
			description: "Optional event type filter. Common indexed types: user/message (user input/messages), assistant/message (model replies), tool/call (tool invocations and arguments), tool/result (tool outputs; searchable only when tool result indexing is enabled for the workspace), todo/write (task checklist updates), turn/end (turn end summaries). Omit to search all indexed event types."
		},
		surfaces: {
			type: "array",
			items: {
				type: "string",
				enum: [
					"current",
					"shadowed",
					"log-only"
				]
			},
			description: "Optional event surface filter: current (events visible in the active context window), shadowed (earlier original events replaced by context compaction), log-only (metadata events kept only in the event log). Omit to search all surfaces."
		}
	}
});
function optionalService(ctx, name) {
	const getter = ctx.get;
	if (typeof getter === "function") try {
		const val = getter.call(ctx, name);
		if (val !== void 0) return val;
	} catch {}
	try {
		return ctx[name];
	} catch {
		return;
	}
}
function sessionIdOf(session) {
	return String(session.header?.id ?? session.id ?? "");
}
function readSessionEvents(session) {
	if (Array.isArray(session.events)) return session.events;
	if (typeof session.readEvents === "function") try {
		const events = session.readEvents();
		if (Array.isArray(events)) return events;
	} catch {}
	const log = session.log;
	if (Array.isArray(log)) return log;
	if (log !== void 0 && typeof log === "object" && "events" in log && Array.isArray(log.events)) return log.events;
	return [];
}
function parseOptionalIntInRange(value, field, fallback, min, max) {
	if (value === void 0) return fallback;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${field} must be an integer between ${min} and ${max}`);
	return value;
}
function parseOptionalNonNegativeInt(value, field) {
	if (value === void 0) return void 0;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error(`${field} must be a non-negative integer`);
	return value;
}
function assertObjectArgs(args) {
	if (typeof args !== "object" || args === null || Array.isArray(args)) throw new Error("tool arguments must be an object");
	return args;
}
function parseOptionalStringArray(value, field, maxLen = 32) {
	if (value === void 0) return void 0;
	if (!Array.isArray(value)) throw new Error(`${field} must be an array of strings`);
	if (value.length > maxLen) throw new Error(`${field} must contain at most ${maxLen} items`);
	const out = [];
	for (const item of value) {
		if (typeof item !== "string") throw new Error(`${field} items must be strings`);
		out.push(item);
	}
	return out;
}
function parseOptionalSurfaces(value) {
	const arr = parseOptionalStringArray(value, "surfaces", 3);
	if (arr === void 0) return void 0;
	const out = [];
	for (const item of arr) {
		if (item !== "current" && item !== "shadowed" && item !== "log-only") throw new Error("surfaces must only contain \"current\", \"shadowed\", or \"log-only\"");
		out.push(item);
	}
	return out;
}
function truncateUtf8(text, maxBytes, suffix = "\n... [truncated at 16 KiB limit]") {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf8"));
	let low = 0;
	let high = text.length;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		if (Buffer.byteLength(text.slice(0, mid), "utf8") <= budget) low = mid;
		else high = mid - 1;
	}
	return text.slice(0, low) + suffix;
}
function extractEventText(event) {
	const data = event.data;
	if (typeof data === "string") return data;
	if (typeof data !== "object" || data === null) return "";
	const rec = data;
	const parts = [];
	if (typeof rec.text === "string") parts.push(rec.text);
	if (Array.isArray(rec.content)) {
		for (const block of rec.content) if (typeof block === "string") parts.push(block);
		else if (typeof block === "object" && block !== null) {
			const b = block;
			if (typeof b.text === "string") parts.push(b.text);
			else if (typeof b.name === "string") parts.push(b.name);
			if (b.input !== void 0) parts.push(safeStringify(b.input));
		}
	} else if (typeof rec.content === "string") parts.push(rec.content);
	if (typeof rec.name === "string") parts.push(rec.name);
	if (typeof rec.summary === "string") parts.push(rec.summary);
	if (rec.input !== void 0 && typeof rec.input === "object") parts.push(safeStringify(rec.input));
	if (rec.result !== void 0) parts.push(typeof rec.result === "string" ? rec.result : safeStringify(rec.result));
	if (parts.length === 0 && typeof rec.output === "string") parts.push(rec.output);
	if (parts.length === 0) return safeStringify(data);
	return parts.join("\n");
}
function safeStringify(value) {
	try {
		return JSON.stringify(value);
	} catch {
		return String(value);
	}
}
function buildSnippetSimple(text, query, maxChars = 240) {
	const normalized = text.replace(/\s+/g, " ").trim();
	if (normalized.length === 0) return "";
	const lower = normalized.toLowerCase();
	const q = query.trim().toLowerCase();
	const idx = q.length > 0 ? lower.indexOf(q) : -1;
	if (idx < 0 || normalized.length <= maxChars) return normalized.length <= maxChars ? normalized : normalized.slice(0, maxChars) + "...";
	const start = Math.max(0, idx - Math.floor(maxChars / 3));
	const end = Math.min(normalized.length, start + maxChars);
	return (start > 0 ? "..." : "") + normalized.slice(start, end) + (end < normalized.length ? "..." : "");
}
const SURFACE_EVENT_TYPES = /* @__PURE__ */ new Set([
	"user/message",
	"assistant/message",
	"system/message",
	"developer/message",
	"tool/result"
]);
function surfaceOpOfEvent(event) {
	if (typeof event.surfaceOp === "object" && event.surfaceOp !== null) return event.surfaceOp;
	const data = event.data;
	if (typeof data === "object" && data !== null) {
		const nested = data.surfaceOp;
		if (typeof nested === "object" && nested !== null) return nested;
	}
}
function computeEventSurfaces(events) {
	const explicitShadowed = /* @__PURE__ */ new Set();
	const replaceIntervals = [];
	for (const event of events) {
		const surfaceOp = surfaceOpOfEvent(event);
		if (surfaceOp?.op !== "replace") continue;
		const replaceSeq = Number(event.seq);
		if (typeof surfaceOp.startSeq === "number" && Number.isFinite(surfaceOp.startSeq) && typeof surfaceOp.endSeq === "number" && Number.isFinite(surfaceOp.endSeq) && surfaceOp.startSeq <= surfaceOp.endSeq) replaceIntervals.push({
			startSeq: surfaceOp.startSeq,
			endSeq: surfaceOp.endSeq,
			replaceSeq
		});
		const target = surfaceOp.target;
		if (Array.isArray(target)) {
			for (const t of target) if (typeof t === "number" && Number.isFinite(t)) explicitShadowed.add(t);
		} else if (typeof target === "number" && Number.isFinite(target)) explicitShadowed.add(target);
		const data = event.data;
		if (typeof data === "object" && data !== null) {
			const rec = data;
			if (Array.isArray(rec.replacedEventSeqs)) {
				for (const t of rec.replacedEventSeqs) if (typeof t === "number" && Number.isFinite(t)) explicitShadowed.add(t);
			}
		}
	}
	const map = /* @__PURE__ */ new Map();
	for (const event of events) {
		const seq = Number(event.seq);
		const isSurfaceEvent = SURFACE_EVENT_TYPES.has(event.type);
		const inReplaceInterval = isSurfaceEvent && replaceIntervals.some((range) => seq >= range.startSeq && seq <= range.endSeq && seq < range.replaceSeq);
		if (explicitShadowed.has(seq) || inReplaceInterval) map.set(seq, "shadowed");
		else if (isSurfaceEvent) map.set(seq, "current");
		else map.set(seq, "log-only");
	}
	return map;
}
function eventHasCompactionMarker(event) {
	if (event.type === "compaction/end" || event.type === "compaction/checkpoint") return true;
	if (event.type === "user/message") {
		if ((event.surfaceOp?.op ?? (typeof event.data === "object" && event.data !== null ? event.data.surfaceOp?.op : void 0)) === "replace") return true;
	}
	return false;
}
function isCompactionSummaryEvent(event, text) {
	if (event.type === "compaction/summary") return true;
	if (text.includes("<compacted-summary>")) return true;
	const data = typeof event.data === "object" && event.data !== null ? event.data : void 0;
	if (event.type === "user/message") {
		if ((event.surfaceOp?.op ?? data?.surfaceOp?.op) === "replace") return true;
	}
	if (data !== void 0) {
		if (data.isCompactionCheckpoint === true) return true;
		if (data.source === "compaction") return true;
		if (typeof data.source === "object" && data.source !== null && data.source.kind === "compaction") return true;
	}
	return false;
}
function formatTime(value) {
	if (typeof value !== "number" || !Number.isFinite(value)) return "unknown";
	try {
		return new Date(value).toISOString();
	} catch {
		return "unknown";
	}
}
function seqList(values) {
	return values === void 0 || values.length === 0 ? "none" : values.join(", ");
}
function encodeOffsetCursor(offset) {
	return Buffer.from(JSON.stringify({
		v: 1,
		o: offset
	}), "utf8").toString("base64url");
}
function decodeOffsetCursor(cursor) {
	try {
		const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
		if (parsed.v === 1 && typeof parsed.o === "number" && Number.isInteger(parsed.o) && parsed.o >= 0) return parsed.o;
	} catch {}
	throw new Error("invalid cursor");
}
/**
* Manages model-side search tool definitions, per-Agent exposure, dynamic
* `systemPrompt.section`, lifecycle-driven refreshes, and external panel host registration.
*/
var SessionSearchToolsManager = class {
	ctx;
	policyStore;
	registry;
	activeAgents = /* @__PURE__ */ new Set();
	compactedSessions = /* @__PURE__ */ new Set();
	externalPanelHosts = /* @__PURE__ */ new Set();
	hostListeners = /* @__PURE__ */ new Set();
	disposers = [];
	indexStateUnsub;
	promptUnsub;
	toolsUnsub;
	toolsIncludeAttempted = false;
	toolsIncluded = false;
	disposed = false;
	constructor(ctx, policyStore = new SearchToolPolicyStore()) {
		this.ctx = ctx;
		this.policyStore = policyStore;
		this.registry = new ScopedAgentToolRegistry({ onMissingScope: (scope) => {
			if (!this.disposed && isAgentLike(scope)) {
				this.activeAgents.add(scope);
				this.refreshAgent(scope);
			}
		} });
		this.registerAllTools();
	}
	/** Attach listeners, mount tools/prompt when available, and hydrate policy storage. */
	start() {
		if (this.disposed) return;
		this.disposers.push(this.policyStore.onPolicyChanged(() => {
			this.refreshAllAgents();
		}));
		const initialStorage = optionalService(this.ctx, "storageDomain");
		if (initialStorage !== void 0) this.policyStore.attachStorageDomain(initialStorage).then(() => this.refreshAllAgents()).catch(() => {});
		this.injectOptional(["storageDomain"], (childCtx) => {
			const service = optionalService(childCtx, "storageDomain");
			if (service !== void 0) this.policyStore.attachStorageDomain(service).then(() => this.refreshAllAgents()).catch(() => {});
			childCtx.effect?.(() => () => {
				this.policyStore.detachStorageDomain(service);
			}, "session-manager: search-tools storageDomain");
		});
		this.attachToolsService(optionalService(this.ctx, "tools"));
		this.injectOptional(["tools"], (childCtx) => {
			const service = optionalService(childCtx, "tools");
			this.attachToolsService(service);
			childCtx.effect?.(() => () => {
				this.detachToolsService();
			}, "session-manager: search-tools registry");
		});
		this.attachSystemPrompt(optionalService(this.ctx, "systemPrompt"));
		this.injectOptional(["systemPrompt"], (childCtx) => {
			const service = optionalService(childCtx, "systemPrompt");
			this.attachSystemPrompt(service);
			childCtx.effect?.(() => () => {
				this.detachSystemPrompt();
			}, "session-manager: search-tools systemPrompt");
		});
		this.attachIndexStateListener();
		this.injectOptional(["sessionQuery"], (childCtx) => {
			this.attachIndexStateListener();
			this.refreshAllAgents();
			childCtx.effect?.(() => () => {
				this.detachIndexStateListener();
				this.refreshAllAgents();
			}, "session-manager: search-tools index listener");
		});
		this.injectOptional(["agents"], () => {
			this.refreshAllAgents();
		});
		const on = this.ctx.on;
		if (typeof on === "function") {
			const unsubCreated = on.call(this.ctx, "agent/created", (payload) => {
				const agent = extractAgentFromEventPayload(payload);
				if (agent !== void 0) {
					this.activeAgents.add(agent);
					this.refreshAgent(agent);
				}
			});
			if (typeof unsubCreated === "function") this.disposers.push(unsubCreated);
			const unsubDisposed = on.call(this.ctx, "agent/disposed", (payload) => {
				const agent = extractAgentFromEventPayload(payload);
				if (agent !== void 0) {
					this.activeAgents.delete(agent);
					this.registry.delete(agent);
				}
			});
			if (typeof unsubDisposed === "function") this.disposers.push(unsubDisposed);
			const unsubSessionEvent = on.call(this.ctx, "session/event", (session, event) => {
				this.handleSessionEvent(session, event);
			});
			if (typeof unsubSessionEvent === "function") this.disposers.push(unsubSessionEvent);
		}
		this.refreshAllAgents();
	}
	injectOptional(deps, callback) {
		const injectFn = this.ctx.inject;
		if (typeof injectFn !== "function") return;
		try {
			const fiber = injectFn.call(this.ctx, deps, callback);
			if (typeof fiber === "function") this.disposers.push(fiber);
			else if (fiber && typeof fiber.dispose === "function") this.disposers.push(() => fiber.dispose?.());
		} catch {}
	}
	attachToolsService(service) {
		if (service === void 0 || typeof service.include !== "function") return;
		if (this.toolsIncluded || this.toolsUnsub !== void 0) return;
		this.toolsIncludeAttempted = true;
		try {
			const unsub = service.include(this.registry);
			this.toolsUnsub = typeof unsub === "function" ? unsub : void 0;
			this.toolsIncluded = true;
			this.refreshAllAgents();
		} catch (error) {
			this.toolsIncluded = false;
			const message = error instanceof Error ? error.message : String(error);
			try {
				this.ctx.logger?.warn?.(`session-manager: failed to include session search tools; prompt section disabled to avoid advertising unavailable tools (${message})`);
			} catch {}
		}
	}
	detachToolsService() {
		const unsub = this.toolsUnsub;
		this.toolsUnsub = void 0;
		this.toolsIncluded = false;
		this.toolsIncludeAttempted = false;
		if (unsub !== void 0) try {
			unsub();
		} catch {}
	}
	attachSystemPrompt(service) {
		if (service === void 0 || typeof service.section !== "function") return;
		if (this.promptUnsub !== void 0) return;
		try {
			const unsub = service.section({
				name: SEARCH_TOOL_PROMPT_SECTION,
				order: SEARCH_TOOL_PROMPT_ORDER,
				interpolate: false,
				text: (assembleCtx) => this.buildPromptText(assembleCtx)
			});
			this.promptUnsub = typeof unsub === "function" ? unsub : void 0;
		} catch {}
	}
	detachSystemPrompt() {
		const unsub = this.promptUnsub;
		this.promptUnsub = void 0;
		if (unsub !== void 0) try {
			unsub();
		} catch {}
	}
	attachIndexStateListener() {
		this.detachIndexStateListener();
		const controller = getWorkspaceSearchController(this.ctx);
		if (typeof controller?.onIndexStateChanged === "function") this.indexStateUnsub = controller.onIndexStateChanged(() => {
			this.refreshAllAgents();
		});
	}
	detachIndexStateListener() {
		const unsub = this.indexStateUnsub;
		this.indexStateUnsub = void 0;
		if (unsub !== void 0) try {
			unsub();
		} catch {}
	}
	handleSessionEvent(session, event) {
		if (typeof event !== "object" || event === null || !("type" in event)) return;
		const eventType = String(event.type ?? "");
		if (eventType !== "agent-preset/selected" && eventType !== "compaction/end") return;
		const targetId = isSessionLike(session) ? sessionIdOf(session) : void 0;
		if (eventType === "compaction/end" && targetId !== void 0 && targetId.length > 0) this.compactedSessions.add(targetId);
		if (targetId !== void 0) {
			for (const agent of this.collectAgents()) if (sessionIdOf(agent.session) === targetId) this.refreshAgent(agent);
		} else this.refreshAllAgents();
	}
	getGlobalPolicy() {
		return this.policyStore.getGlobalPolicy();
	}
	getWorkspacePolicy(workspaceId) {
		return this.policyStore.getWorkspacePolicy(workspaceId);
	}
	getSessionPolicy(sessionId) {
		return this.policyStore.getSessionPolicy(sessionId);
	}
	async setSessionPolicy(sessionId, patch) {
		return await this.policyStore.setSessionPolicy(sessionId, patch);
	}
	resolveEffective(sessionId, workspaceId) {
		const enabledIds = this.getEnabledWorkspaceIdSet();
		const allWorkspaces = this.collectAllWorkspaceStates(enabledIds);
		if (!allWorkspaces.some((w) => w.id === workspaceId)) allWorkspaces.push({
			id: workspaceId,
			indexEnabled: enabledIds.has(workspaceId),
			allowCrossWorkspaceRead: this.policyStore.getWorkspacePolicy(workspaceId).allowCrossWorkspaceRead
		});
		return resolveEffectiveToolPolicy({
			workspaceId,
			workspaceIndexEnabled: enabledIds.has(workspaceId),
			global: this.policyStore.getGlobalPolicy(),
			workspace: this.policyStore.getWorkspacePolicy(workspaceId),
			session: this.policyStore.getSessionPolicy(sessionId),
			allWorkspaces
		});
	}
	async deleteSessionPolicies(sessionIds) {
		await this.policyStore.deleteSessionPolicies(sessionIds);
		for (const id of sessionIds) this.compactedSessions.delete(String(id));
	}
	/** Register an external plugin ID that owns the per-session search panel; returns an idempotent unregister callback. */
	registerExternalPanelHost(id) {
		const hostId = typeof id === "string" ? id.trim() : "";
		if (hostId.length === 0) throw new Error("external panel host id must be a non-empty string");
		if (this.disposed) return () => {};
		const wasLinked = this.externalPanelHosts.size > 0;
		this.externalPanelHosts.add(hostId);
		if (!wasLinked && this.externalPanelHosts.size > 0) this.emitHostStateChanged();
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const hadLinked = this.externalPanelHosts.size > 0;
			this.externalPanelHosts.delete(hostId);
			if (hadLinked && this.externalPanelHosts.size === 0) this.emitHostStateChanged();
		};
	}
	/** Return true while at least one external plugin has registered as the session panel host. */
	hasExternalPanelHost() {
		return this.externalPanelHosts.size > 0;
	}
	emitHostStateChanged() {
		const event = { scope: "host" };
		for (const listener of [...this.hostListeners]) try {
			listener(event);
		} catch {}
	}
	onPolicyChanged(listener) {
		const unsubStore = this.policyStore.onPolicyChanged(listener);
		this.hostListeners.add(listener);
		return () => {
			unsubStore();
			this.hostListeners.delete(listener);
		};
	}
	getPolicyStatus() {
		const enabledIds = this.getEnabledWorkspaceIdSet();
		const registry = optionalService(this.ctx, "workspaceRegistry");
		const seen = /* @__PURE__ */ new Set();
		const workspaces = [];
		for (const ws of safeListWorkspaces(registry)) {
			const id = String(ws.id);
			if (seen.has(id)) continue;
			seen.add(id);
			workspaces.push({
				workspaceId: id,
				workspaceTitle: ws.title ?? null,
				indexEnabled: enabledIds.has(id),
				policy: this.policyStore.getWorkspacePolicy(id)
			});
		}
		for (const id of enabledIds) {
			if (seen.has(id)) continue;
			seen.add(id);
			workspaces.push({
				workspaceId: id,
				workspaceTitle: id === "__ungrouped__" ? null : null,
				indexEnabled: true,
				policy: this.policyStore.getWorkspacePolicy(id)
			});
		}
		for (const [id, policy] of this.policyStore.listWorkspacePolicies()) {
			if (seen.has(id)) continue;
			seen.add(id);
			workspaces.push({
				workspaceId: id,
				workspaceTitle: null,
				indexEnabled: enabledIds.has(id),
				policy
			});
		}
		return {
			global: this.policyStore.getGlobalPolicy(),
			workspaces,
			externalHostLinked: this.hasExternalPanelHost(),
			exposure: this.getExposureSnapshot()
		};
	}
	async updatePolicy(request) {
		if (request.global !== void 0) await this.policyStore.setGlobalPolicy(request.global);
		if (request.workspace !== void 0) {
			const { workspaceId, ...patch } = request.workspace;
			await this.policyStore.setWorkspacePolicy(workspaceId, patch);
		}
		this.refreshAllAgents();
		return this.getPolicyStatus();
	}
	async getSessionToolPolicy(sessionId) {
		const workspaceId = await this.resolveWorkspaceIdForSessionId(sessionId);
		return {
			sessionId,
			workspaceId,
			session: this.policyStore.getSessionPolicy(sessionId),
			effective: this.resolveEffective(sessionId, workspaceId),
			externalHostLinked: this.hasExternalPanelHost()
		};
	}
	refreshAllAgents() {
		if (this.disposed) return;
		for (const agent of this.collectAgents()) this.refreshAgent(agent);
	}
	refreshAgent(agent) {
		if (this.disposed) return;
		const sessionId = sessionIdOf(agent.session);
		const workspaceId = this.resolveWorkspaceIdForSessionSync(agent.session);
		const effective = this.resolveEffective(sessionId, workspaceId);
		if (effective.baseToolsVisible) {
			const names = [...BASE_TOOL_NAMES];
			if (effective.crossWorkspaceToolVisible) names.push(CROSS_WORKSPACE_TOOL_NAME);
			this.registry.set(agent, names);
			return;
		}
		if (effective.currentSessionOnlyMode) {
			this.registry.set(agent, [...CURRENT_SESSION_TOOL_NAMES]);
			return;
		}
		this.registry.set(agent, []);
	}
	getExposureSnapshot() {
		const agents = this.collectAgents();
		let baseVisibleCount = 0;
		let currentSessionOnlyCount = 0;
		let crossWorkspaceVisibleCount = 0;
		let hiddenCount = 0;
		for (const agent of agents) {
			const sessionId = sessionIdOf(agent.session);
			const workspaceId = this.resolveWorkspaceIdForSessionSync(agent.session);
			const effective = this.resolveEffective(sessionId, workspaceId);
			if (effective.baseToolsVisible) {
				baseVisibleCount += 1;
				if (effective.crossWorkspaceToolVisible) crossWorkspaceVisibleCount += 1;
			} else if (effective.currentSessionOnlyMode) currentSessionOnlyCount += 1;
			else hiddenCount += 1;
		}
		return {
			activeAgentCount: agents.length,
			baseVisibleCount,
			currentSessionOnlyCount,
			crossWorkspaceVisibleCount,
			hiddenCount
		};
	}
	buildPromptText(assembleCtx) {
		if (this.toolsIncludeAttempted && !this.toolsIncluded) return "";
		const session = this.resolveSessionFromAssembleContext(assembleCtx);
		if (session === void 0) return "";
		const sessionId = sessionIdOf(session);
		const workspaceId = this.resolveWorkspaceIdForSessionSync(session);
		const effective = this.resolveEffective(sessionId, workspaceId);
		if (!effective.baseToolsVisible && !effective.currentSessionOnlyMode) return "";
		if (effective.currentSessionOnlyMode) {
			const parts = ["Current-session history search tools are enabled for this session (restricted to the current session only, strictly before the current turn). Use `session_event_search` to search earlier events in this session (including pre-compaction shadowed details), `session_event_trace` to inspect event replacement/derivation lineage, and `session_event_read` to read a specific event and its neighbors."];
			if (this.hasCompaction(session)) parts.push("This session has undergone context compaction. When you need exact details from earlier turns that may have been compacted, prefer calling `session_event_search` on the current session (without restricting `surfaces`).");
			return parts.join("\n\n");
		}
		const parts = ["Session search tools are enabled for this session. Use `session_search` to search other prior sessions in the current workspace (it always excludes the current session). To search the current session own history, call `session_event_search` with `session_id` omitted (it covers current, shadowed, and log-only events strictly before the current turn). Use `session_trace` to inspect session lineage, `session_event_trace` to inspect event replacement/derivation lineage, and `session_event_read` to read a specific event and its neighbors."];
		if (this.hasCompaction(session)) parts.push("This session has undergone context compaction. When you need exact details from earlier turns that may have been compacted, prefer calling `session_event_search` on the current session (without restricting `surfaces`).");
		if (effective.crossWorkspaceToolVisible) parts.push("Cross-workspace search is enabled for this session. You may call `cross_workspace_session_search` to search other indexed workspaces that allow cross-workspace reading, and pass authorized cross-workspace session IDs to `session_event_search`, `session_trace`, `session_event_trace`, or `session_event_read`.");
		return parts.join("\n\n");
	}
	resolveSessionFromAssembleContext(assembleCtx) {
		if (assembleCtx === void 0) return void 0;
		if (isSessionLike(assembleCtx.session)) return assembleCtx.session;
		if (isAgentLike(assembleCtx.scope)) return assembleCtx.scope.session;
	}
	hasCompaction(session) {
		const id = sessionIdOf(session);
		if (this.compactedSessions.has(id)) return true;
		for (const event of readSessionEvents(session)) if (eventHasCompactionMarker(event)) {
			this.compactedSessions.add(id);
			return true;
		}
		return false;
	}
	computeCurrentTurnStartSeq(session) {
		const agents = optionalService(this.ctx, "agents");
		if (typeof agents?.turnBoundaryOf === "function") try {
			const boundary = agents.turnBoundaryOf(session);
			if (typeof boundary?.openTurnStartSeq === "number" && Number.isFinite(boundary.openTurnStartSeq)) return boundary.openTurnStartSeq;
			if (typeof boundary?.lastStepStartSeq === "number" && Number.isFinite(boundary.lastStepStartSeq)) return boundary.lastStepStartSeq;
		} catch {}
		const events = readSessionEvents(session);
		let sawTurnEnd = false;
		let sawStepEnd = false;
		let openStepStart;
		for (let i = events.length - 1; i >= 0; i -= 1) {
			const event = events[i];
			if (event.type === "turn/end") sawTurnEnd = true;
			else if (event.type === "turn/start" && !sawTurnEnd) return Number(event.seq);
			if (openStepStart === void 0 && !sawTurnEnd) {
				if (event.type === "step/end") sawStepEnd = true;
				else if (event.type === "step/start" && !sawStepEnd) openStepStart = Number(event.seq);
			}
		}
		return openStepStart;
	}
	collectAgents() {
		const seen = /* @__PURE__ */ new Set();
		const agents = optionalService(this.ctx, "agents");
		if (typeof agents?.list === "function") try {
			for (const agent of agents.list()) if (isAgentLike(agent)) seen.add(agent);
		} catch {}
		for (const agent of this.activeAgents) seen.add(agent);
		return [...seen];
	}
	getEnabledWorkspaceIdSet() {
		const controller = getWorkspaceSearchController(this.ctx);
		if (typeof controller?.getEnabledWorkspaceIds === "function") try {
			return new Set(controller.getEnabledWorkspaceIds());
		} catch {}
		return /* @__PURE__ */ new Set();
	}
	collectAllWorkspaceStates(enabledIds) {
		const ids = new Set(enabledIds);
		const registry = optionalService(this.ctx, "workspaceRegistry");
		for (const ws of safeListWorkspaces(registry)) ids.add(String(ws.id));
		for (const id of this.policyStore.listWorkspacePolicies().keys()) ids.add(id);
		return [...ids].map((id) => ({
			id,
			indexEnabled: enabledIds.has(id),
			allowCrossWorkspaceRead: this.policyStore.getWorkspacePolicy(id).allowCrossWorkspaceRead
		}));
	}
	workspaceTitleMap() {
		const map = /* @__PURE__ */ new Map();
		const registry = optionalService(this.ctx, "workspaceRegistry");
		for (const ws of safeListWorkspaces(registry)) map.set(String(ws.id), ws.title ?? null);
		return map;
	}
	archivedIdSet() {
		const registry = optionalService(this.ctx, "workspaceRegistry");
		const set = /* @__PURE__ */ new Set();
		for (const id of registry?.archivedSessionIds ?? []) set.add(String(id));
		return set;
	}
	resolveWorkspaceIdForSessionSync(session) {
		return this.resolveWorkspaceIdFromHeader(sessionIdOf(session), session.header?.cwd);
	}
	resolveWorkspaceIdFromHeader(sessionId, cwd) {
		const workspaces = safeListWorkspaces(optionalService(this.ctx, "workspaceRegistry"));
		for (const ws of workspaces) if (ws.sessionIds?.some((id) => String(id) === sessionId)) return String(ws.id);
		if (cwd !== void 0 && cwd.length > 0) {
			for (const ws of workspaces) if (ws.path === cwd) return String(ws.id);
		}
		return UNGROUPED_WORKSPACE_ID;
	}
	async resolveWorkspaceIdForSessionId(sessionId) {
		const live = optionalService(this.ctx, "sessions")?.get?.(sessionId);
		if (live !== void 0) return this.resolveWorkspaceIdForSessionSync(live);
		const byRegistry = this.resolveWorkspaceIdFromHeader(sessionId, void 0);
		if (byRegistry !== "__ungrouped__") return byRegistry;
		const persistence = optionalService(this.ctx, "sessionPersistence");
		if (typeof persistence?.stat === "function") try {
			const stat = await persistence.stat(sessionId);
			if (stat !== void 0) return this.resolveWorkspaceIdFromHeader(sessionId, stat.header.cwd);
		} catch {}
		return UNGROUPED_WORKSPACE_ID;
	}
	callerSessionOf(exec) {
		const agent = exec.agent;
		if (isAgentLike(agent)) return agent.session;
		throw new Error("search tools require an active Agent caller");
	}
	isAuthorizedWorkspace(targetWorkspaceId, callerWorkspaceId, effective) {
		if (targetWorkspaceId === callerWorkspaceId) return true;
		return effective.crossWorkspaceToolVisible && effective.readableCrossWorkspaceIds.includes(targetWorkspaceId);
	}
	titleForLiveSession(sessionId) {
		const live = optionalService(this.ctx, "sessions")?.get?.(sessionId);
		if (live === void 0) return null;
		const titles = optionalService(this.ctx, "sessionTitle");
		try {
			return titles?.get?.(live)?.title ?? null;
		} catch {
			return null;
		}
	}
	registerAllTools() {
		const tools = [
			{
				name: "session_search",
				host: "independent",
				description: "Search other prior sessions in the current indexed workspace (always excludes the current session). To search the current session own history, use session_event_search with session_id omitted. Schema is stable regardless of cross-workspace settings.",
				parameters: SESSION_SEARCH_PARAMETERS,
				output: TEXT_OUTPUT,
				isConcurrencySafe: () => true,
				execute: (args, exec) => this.executeSessionSearch(args, exec),
				presentCall: (args) => ({
					card: "generic",
					kind: "search",
					title: "Search workspace sessions",
					rawInput: args
				})
			},
			{
				name: "session_event_search",
				host: "independent",
				description: "Search events in a single session. Omit session_id to scan the current session full memory log (current, shadowed, and log-only surfaces by default) strictly before the current turn, ideal for recovering pre-compaction details. Compaction summaries are automatically down-ranked behind original events.",
				parameters: SESSION_EVENT_SEARCH_PARAMETERS,
				output: TEXT_OUTPUT,
				isConcurrencySafe: () => true,
				execute: (args, exec) => this.executeSessionEventSearch(args, exec),
				presentCall: (args) => ({
					card: "generic",
					kind: "search",
					title: "Search session events",
					rawInput: args
				})
			},
			{
				name: "session_trace",
				host: "independent",
				description: "Trace ancestor and descendant session lineage around a session (omit session_id for the current session) within authorized workspace boundaries. Depth 1-5 and capped at 50 nodes.",
				parameters: SESSION_TRACE_PARAMETERS,
				output: TEXT_OUTPUT,
				isConcurrencySafe: () => true,
				execute: (args, exec) => this.executeSessionTrace(args, exec),
				presentCall: (args) => ({
					card: "generic",
					kind: "read",
					title: "Trace session lineage",
					rawInput: args
				})
			},
			{
				name: "session_event_trace",
				host: "independent",
				description: "Trace replacement and derivation lineage for one event sequence number. Omit session_id for the current session (strictly before the current turn).",
				parameters: SESSION_EVENT_TRACE_PARAMETERS,
				output: TEXT_OUTPUT,
				isConcurrencySafe: () => true,
				execute: (args, exec) => this.executeSessionEventTrace(args, exec),
				presentCall: (args) => ({
					card: "generic",
					kind: "read",
					title: "Trace event lineage",
					rawInput: args
				})
			},
			{
				name: "session_event_read",
				host: "independent",
				description: "Read one unabridged event and optional neighboring event summaries (0-20 before/after; output capped at 16 KiB). Omit session_id for the current session (strictly before the current turn).",
				parameters: SESSION_EVENT_READ_PARAMETERS,
				output: TEXT_OUTPUT,
				isConcurrencySafe: () => true,
				execute: (args, exec) => this.executeSessionEventRead(args, exec),
				presentCall: (args) => ({
					card: "generic",
					kind: "read",
					title: "Read session event",
					rawInput: args
				})
			},
			{
				name: CROSS_WORKSPACE_TOOL_NAME,
				host: "independent",
				description: "Search other prior sessions across authorized indexed workspaces outside the current workspace. Returns top N matched event snippets per session (compaction summaries down-ranked).",
				parameters: CROSS_WORKSPACE_SEARCH_PARAMETERS,
				output: TEXT_OUTPUT,
				isConcurrencySafe: () => true,
				execute: (args, exec) => this.executeCrossWorkspaceSearch(args, exec),
				presentCall: (args) => ({
					card: "generic",
					kind: "search",
					title: "Search cross-workspace sessions",
					rawInput: args
				})
			}
		];
		for (const tool of tools) this.registry.register(tool);
	}
	async executeSessionSearch(rawArgs, exec) {
		const args = assertObjectArgs(rawArgs);
		const caller = this.callerSessionOf(exec);
		const callerId = sessionIdOf(caller);
		const callerWorkspaceId = this.resolveWorkspaceIdForSessionSync(caller);
		const effective = this.resolveEffective(callerId, callerWorkspaceId);
		if (!effective.baseToolsVisible) return JSON.stringify({
			ok: false,
			reason: "tools_disabled",
			hint: "Model session search tools are disabled for the current session."
		});
		if (!effective.workspaceSearchIndexed) return JSON.stringify({
			ok: false,
			reason: "workspace_not_indexed",
			workspaceId: callerWorkspaceId,
			hint: WORKSPACE_NOT_INDEXED_HINT
		});
		if (typeof args.query !== "string" || args.query.trim().length === 0) throw new Error("query must be a non-empty string");
		const limit = parseOptionalIntInRange(args.limit, "limit", 10, 1, 20);
		const matchesPerSession = parseOptionalIntInRange(args.matches_per_session, "matches_per_session", 3, 1, 10);
		const eventTypes = parseOptionalStringArray(args.event_types, "event_types", 32);
		const surfaces = parseOptionalSurfaces(args.surfaces);
		const cursor = typeof args.cursor === "string" && args.cursor.length > 0 ? args.cursor : void 0;
		const controller = getWorkspaceSearchController(this.ctx);
		if (controller === void 0) return JSON.stringify({
			ok: false,
			reason: "search_engine_unavailable",
			hint: "The session search index engine is currently unavailable."
		});
		const res = await controller.searchSessionsAdvanced({
			query: args.query,
			workspaceIds: [callerWorkspaceId],
			limit: Math.min(20, limit + 1),
			matchesPerSession,
			...cursor === void 0 ? {} : { cursor },
			...eventTypes === void 0 ? {} : { eventTypes },
			...surfaces === void 0 ? {} : { surfaces }
		}, { signal: exec.signal });
		const items = [];
		for (const hit of res.items) {
			if (hit.sessionId === callerId) continue;
			items.push(hit);
			if (items.length >= limit) break;
		}
		return formatSessionSearchOutput(items, res.nextCursor, false);
	}
	async executeSessionEventSearch(rawArgs, exec) {
		const args = assertObjectArgs(rawArgs);
		const caller = this.callerSessionOf(exec);
		const callerId = sessionIdOf(caller);
		const callerWorkspaceId = this.resolveWorkspaceIdForSessionSync(caller);
		const effective = this.resolveEffective(callerId, callerWorkspaceId);
		if (!effective.baseToolsVisible && !effective.currentSessionOnlyMode) return JSON.stringify({
			ok: false,
			reason: "tools_disabled",
			hint: "Model session search tools are disabled for the current session."
		});
		if (typeof args.query !== "string" || args.query.trim().length === 0) throw new Error("query must be a non-empty string");
		const targetId = typeof args.session_id === "string" && args.session_id.trim().length > 0 ? args.session_id.trim() : callerId;
		const isSelf = targetId === callerId;
		const limit = parseOptionalIntInRange(args.limit, "limit", 10, 1, 20);
		const eventTypes = parseOptionalStringArray(args.event_types, "event_types", 32);
		const surfaces = parseOptionalSurfaces(args.surfaces);
		const seqFrom = parseOptionalNonNegativeInt(args.seq_from, "seq_from");
		const seqTo = parseOptionalNonNegativeInt(args.seq_to, "seq_to");
		const cursor = typeof args.cursor === "string" && args.cursor.length > 0 ? args.cursor : void 0;
		const controller = getWorkspaceSearchController(this.ctx);
		if (isSelf) {
			const currentTurnStartSeq = this.computeCurrentTurnStartSeq(caller);
			const maxSeqExclusive = seqTo !== void 0 ? currentTurnStartSeq !== void 0 ? Math.min(currentTurnStartSeq, seqTo + 1) : seqTo + 1 : currentTurnStartSeq;
			if (typeof controller?.searchSessionEventsForTool === "function") {
				const res = await controller.searchSessionEventsForTool({
					sessionId: targetId,
					query: args.query,
					limit,
					...cursor === void 0 ? {} : { cursor },
					...eventTypes === void 0 ? {} : { eventTypes },
					...surfaces === void 0 ? {} : { surfaces },
					...seqFrom === void 0 ? {} : { seqFrom },
					...seqTo === void 0 ? {} : { seqTo }
				}, {
					skipWorkspaceEnabledCheck: true,
					maxSeqExclusive: currentTurnStartSeq,
					signal: exec.signal
				});
				return formatEventSearchOutput(targetId, res.title, res.items, res.nextCursor, res.totalMatchedEvents);
			}
			if (seqFrom !== void 0 && maxSeqExclusive !== void 0 && seqFrom >= maxSeqExclusive) return formatEventSearchOutput(targetId, this.titleForLiveSession(targetId), [], null, 0);
			const offset = cursor === void 0 ? 0 : decodeOffsetCursor(cursor);
			const res = this.searchInMemoryEvents(caller, {
				query: args.query,
				eventTypes,
				surfaces,
				seqFrom,
				maxSeqExclusive,
				limit,
				offset
			});
			return formatEventSearchOutput(targetId, this.titleForLiveSession(targetId), res.items, res.nextCursor, res.totalMatched);
		}
		if (effective.currentSessionOnlyMode) return JSON.stringify({
			ok: false,
			reason: "current_session_only",
			sessionId: targetId,
			hint: CURRENT_SESSION_ONLY_HINT
		});
		if (this.archivedIdSet().has(targetId)) return JSON.stringify({
			ok: false,
			reason: "session_archived",
			sessionId: targetId,
			hint: "The target session is archived and cannot be read through search tools."
		});
		const targetWorkspaceId = await this.resolveWorkspaceIdForSessionId(targetId);
		if (!this.isAuthorizedWorkspace(targetWorkspaceId, callerWorkspaceId, effective)) return JSON.stringify({
			ok: false,
			reason: "workspace_access_denied",
			sessionId: targetId,
			hint: "The target session is outside the workspaces authorized for this session."
		});
		if (!this.getEnabledWorkspaceIdSet().has(targetWorkspaceId)) return JSON.stringify({
			ok: false,
			reason: "workspace_not_indexed",
			workspaceId: targetWorkspaceId,
			hint: WORKSPACE_NOT_INDEXED_HINT
		});
		if (controller === void 0) return JSON.stringify({
			ok: false,
			reason: "search_engine_unavailable",
			hint: "The session search index engine is currently unavailable."
		});
		const res = await controller.searchSessionEventsAdvanced({
			sessionId: targetId,
			query: args.query,
			limit,
			...cursor === void 0 ? {} : { cursor },
			...eventTypes === void 0 ? {} : { eventTypes },
			...surfaces === void 0 ? {} : { surfaces },
			...seqFrom === void 0 ? {} : { seqFrom },
			...seqTo === void 0 ? {} : { seqTo }
		}, { signal: exec.signal });
		return formatEventSearchOutput(targetId, res.title, res.items, res.nextCursor, res.totalMatchedEvents);
	}
	searchInMemoryEvents(session, options) {
		const sessionId = sessionIdOf(session);
		const events = readSessionEvents(session);
		const surfaceMap = computeEventSurfaces(events);
		const parsed = parseSearchQueryCore(options.query);
		const typeSet = options.eventTypes && options.eventTypes.length > 0 ? new Set(options.eventTypes) : void 0;
		const surfaceSet = options.surfaces && options.surfaces.length > 0 ? new Set(options.surfaces) : void 0;
		const matched = [];
		for (const event of events) {
			const seq = Number(event.seq);
			if (options.maxSeqExclusive !== void 0 && seq >= options.maxSeqExclusive) continue;
			if (options.seqFrom !== void 0 && seq < options.seqFrom) continue;
			if (typeSet !== void 0 && !typeSet.has(event.type)) continue;
			const surface = surfaceMap.get(seq) ?? "log-only";
			if (surfaceSet !== void 0 && !surfaceSet.has(surface)) continue;
			const text = extractEventText(event);
			if (!matchTextWithParsedQuery(text, parsed)) continue;
			matched.push({
				hit: {
					sessionId,
					seq,
					type: event.type,
					time: Number(event.time ?? 0),
					surface,
					snippet: buildSnippet(text, "", parsed.displayTerms, 240).snippet,
					matchField: "body"
				},
				isCompactionSummary: isCompactionSummaryEvent(event, text)
			});
		}
		matched.sort((a, b) => {
			if (a.isCompactionSummary !== b.isCompactionSummary) return a.isCompactionSummary ? 1 : -1;
			return b.hit.seq - a.hit.seq;
		});
		return {
			items: matched.slice(options.offset, options.offset + options.limit).map((entry) => entry.hit),
			nextCursor: matched.length > options.offset + options.limit ? encodeOffsetCursor(options.offset + options.limit) : null,
			totalMatched: matched.length
		};
	}
	async executeSessionTrace(rawArgs, exec) {
		const args = assertObjectArgs(rawArgs);
		const caller = this.callerSessionOf(exec);
		const callerId = sessionIdOf(caller);
		const callerWorkspaceId = this.resolveWorkspaceIdForSessionSync(caller);
		const effective = this.resolveEffective(callerId, callerWorkspaceId);
		if (!effective.baseToolsVisible) return JSON.stringify({
			ok: false,
			reason: "tools_disabled"
		});
		const targetId = typeof args.session_id === "string" && args.session_id.trim().length > 0 ? args.session_id.trim() : callerId;
		const direction = args.direction === "ancestors" || args.direction === "descendants" || args.direction === "both" ? args.direction : "both";
		const maxDepth = parseOptionalIntInRange(args.max_depth, "max_depth", 5, 1, 5);
		if (targetId !== callerId) {
			if (this.archivedIdSet().has(targetId)) return JSON.stringify({
				ok: false,
				reason: "session_archived",
				sessionId: targetId
			});
			const targetWs = await this.resolveWorkspaceIdForSessionId(targetId);
			if (!this.isAuthorizedWorkspace(targetWs, callerWorkspaceId, effective)) return JSON.stringify({
				ok: false,
				reason: "workspace_access_denied",
				sessionId: targetId
			});
		}
		const sessionQuery = optionalService(this.ctx, "sessionQuery");
		if (typeof sessionQuery?.traceSession !== "function") return JSON.stringify({
			ok: false,
			reason: "session_query_unavailable"
		});
		const trace = await sessionQuery.traceSession(targetId, exec.signal);
		let nodeCount = 1;
		const lines = [
			`Session ${trace.target.header.id}`,
			`Created: ${formatTime(trace.target.header.createdAt)}`,
			`Origin: ${trace.target.header.origin ?? "root"}`
		];
		if (direction === "ancestors" || direction === "both") {
			lines.push("", "Ancestors (nearest first):");
			const ancestors = trace.ancestors ?? [];
			let hitBoundary = false;
			let shown = 0;
			for (let i = 0; i < ancestors.length && i < maxDepth; i += 1) {
				if (nodeCount >= 50) {
					hitBoundary = true;
					break;
				}
				const record = ancestors[i];
				const recWs = this.resolveWorkspaceIdFromHeader(String(record.header.id), record.header.cwd);
				if (!this.isAuthorizedWorkspace(recWs, callerWorkspaceId, effective)) {
					hitBoundary = true;
					break;
				}
				lines.push(`- ${record.header.id} | ${formatTime(record.header.createdAt)} | ws:${recWs}`);
				shown += 1;
				nodeCount += 1;
			}
			if (trace.complete === false && !hitBoundary && ancestors.length < maxDepth) hitBoundary = true;
			if (shown === 0 && !hitBoundary) lines.push("- none (target is a root session)");
			if (hitBoundary) lines.push("- [outside workspace boundary]");
		}
		if (direction === "descendants" || direction === "both") {
			lines.push("", "Descendants:");
			const descendants = trace.descendants ?? [];
			if (descendants.length === 0) lines.push("- none");
			else {
				const visit = (nodes, depth) => {
					if (depth > maxDepth) return;
					for (const node of nodes) {
						const indent = "  ".repeat(depth);
						if (nodeCount >= 50) {
							lines.push(`${indent}- [node cap reached]`);
							return;
						}
						const rec = node.record;
						const recWs = this.resolveWorkspaceIdFromHeader(String(rec.header.id), rec.header.cwd);
						if (!this.isAuthorizedWorkspace(recWs, callerWorkspaceId, effective)) {
							lines.push(`${indent}- [outside workspace subtree]`);
							continue;
						}
						lines.push(`${indent}- ${rec.header.id} | ${formatTime(rec.header.createdAt)} | ws:${recWs}`);
						nodeCount += 1;
						if (node.children && node.children.length > 0) visit(node.children, depth + 1);
					}
				};
				visit(descendants, 1);
			}
		}
		return lines.join("\n");
	}
	async executeSessionEventTrace(rawArgs, exec) {
		const args = assertObjectArgs(rawArgs);
		const caller = this.callerSessionOf(exec);
		const callerId = sessionIdOf(caller);
		const callerWorkspaceId = this.resolveWorkspaceIdForSessionSync(caller);
		const effective = this.resolveEffective(callerId, callerWorkspaceId);
		if (!effective.baseToolsVisible && !effective.currentSessionOnlyMode) return JSON.stringify({
			ok: false,
			reason: "tools_disabled"
		});
		if (typeof args.seq !== "number" || !Number.isSafeInteger(args.seq) || args.seq < 0) throw new Error("seq must be a non-negative integer");
		const seq = args.seq;
		const targetId = typeof args.session_id === "string" && args.session_id.trim().length > 0 ? args.session_id.trim() : callerId;
		if (targetId === callerId) {
			const currentTurnStartSeq = this.computeCurrentTurnStartSeq(caller);
			if (currentTurnStartSeq !== void 0 && seq >= currentTurnStartSeq) return JSON.stringify({
				ok: false,
				reason: "current_turn_restricted",
				seq,
				currentTurnStartSeq,
				hint: "Cannot trace events from the currently active turn to prevent self-reference."
			});
		} else {
			if (effective.currentSessionOnlyMode) return JSON.stringify({
				ok: false,
				reason: "current_session_only",
				sessionId: targetId,
				hint: CURRENT_SESSION_ONLY_HINT
			});
			if (this.archivedIdSet().has(targetId)) return JSON.stringify({
				ok: false,
				reason: "session_archived",
				sessionId: targetId
			});
			const targetWs = await this.resolveWorkspaceIdForSessionId(targetId);
			if (!this.isAuthorizedWorkspace(targetWs, callerWorkspaceId, effective)) return JSON.stringify({
				ok: false,
				reason: "workspace_access_denied",
				sessionId: targetId
			});
			if (!this.getEnabledWorkspaceIdSet().has(targetWs)) return JSON.stringify({
				ok: false,
				reason: "workspace_not_indexed",
				workspaceId: targetWs,
				hint: WORKSPACE_NOT_INDEXED_HINT
			});
		}
		const sessionQuery = optionalService(this.ctx, "sessionQuery");
		if (typeof sessionQuery?.traceEvent !== "function") return JSON.stringify({
			ok: false,
			reason: "session_query_unavailable"
		});
		const trace = await sessionQuery.traceEvent({
			sessionId: targetId,
			seq
		}, exec.signal);
		return [
			`Session ${targetId}`,
			`Target: seq ${trace.target.seq} | ${trace.target.type} | ${trace.target.surface ?? "unknown"} | ${formatTime(trace.target.time)}`,
			`Replaced by: ${trace.replacedBy ?? "none"}`,
			`Replacement chain: ${seqList(trace.replacementChain)}`,
			`Events replaced by target: ${seqList(trace.replacedEventSeqs)}`,
			`Events cited directly as sources: ${seqList(trace.sourceEventSeqs)}`,
			`Direct derived events: ${seqList(trace.derivedEventSeqs)}`
		].join("\n");
	}
	async executeSessionEventRead(rawArgs, exec) {
		const args = assertObjectArgs(rawArgs);
		const caller = this.callerSessionOf(exec);
		const callerId = sessionIdOf(caller);
		const callerWorkspaceId = this.resolveWorkspaceIdForSessionSync(caller);
		const effective = this.resolveEffective(callerId, callerWorkspaceId);
		if (!effective.baseToolsVisible && !effective.currentSessionOnlyMode) return JSON.stringify({
			ok: false,
			reason: "tools_disabled"
		});
		if (typeof args.seq !== "number" || !Number.isSafeInteger(args.seq) || args.seq < 0) throw new Error("seq must be a non-negative integer");
		const seq = args.seq;
		const before = parseOptionalIntInRange(args.before, "before", 0, 0, 20);
		const after = parseOptionalIntInRange(args.after, "after", 0, 0, 20);
		const targetId = typeof args.session_id === "string" && args.session_id.trim().length > 0 ? args.session_id.trim() : callerId;
		const isSelf = targetId === callerId;
		let currentTurnStartSeq;
		if (isSelf) {
			currentTurnStartSeq = this.computeCurrentTurnStartSeq(caller);
			if (currentTurnStartSeq !== void 0 && seq >= currentTurnStartSeq) return JSON.stringify({
				ok: false,
				reason: "current_turn_restricted",
				seq,
				currentTurnStartSeq,
				hint: "Cannot read events from the currently active turn to prevent self-reference."
			});
		} else {
			if (effective.currentSessionOnlyMode) return JSON.stringify({
				ok: false,
				reason: "current_session_only",
				sessionId: targetId,
				hint: CURRENT_SESSION_ONLY_HINT
			});
			if (this.archivedIdSet().has(targetId)) return JSON.stringify({
				ok: false,
				reason: "session_archived",
				sessionId: targetId
			});
			const targetWs = await this.resolveWorkspaceIdForSessionId(targetId);
			if (!this.isAuthorizedWorkspace(targetWs, callerWorkspaceId, effective)) return JSON.stringify({
				ok: false,
				reason: "workspace_access_denied",
				sessionId: targetId
			});
			if (!this.getEnabledWorkspaceIdSet().has(targetWs)) return JSON.stringify({
				ok: false,
				reason: "workspace_not_indexed",
				workspaceId: targetWs,
				hint: WORKSPACE_NOT_INDEXED_HINT
			});
		}
		const sessionQuery = optionalService(this.ctx, "sessionQuery");
		if (typeof sessionQuery?.readEvent !== "function") return JSON.stringify({
			ok: false,
			reason: "session_query_unavailable"
		});
		const window = await sessionQuery.readEvent({
			sessionId: targetId,
			seq,
			before,
			after
		}, exec.signal);
		const filteredEvents = isSelf && currentTurnStartSeq !== void 0 ? window.events.filter((e) => Number(e.seq) < currentTurnStartSeq) : window.events;
		const beforeEvents = filteredEvents.filter((e) => Number(e.seq) < Number(window.target.seq));
		const afterEvents = filteredEvents.filter((e) => Number(e.seq) > Number(window.target.seq));
		const lines = [
			`Session ${targetId}`,
			`Target event seq ${window.target.seq}:`,
			"```json",
			JSON.stringify(window.target, null, 2),
			"```"
		];
		if (beforeEvents.length > 0) {
			lines.push("", "Before:");
			for (const ev of beforeEvents) {
				const text = extractEventText(ev);
				lines.push(`- seq ${ev.seq} | ${ev.type} | ${formatTime(ev.time)}${text.length > 0 ? `\n  ${buildSnippetSimple(text, "", 200)}` : ""}`);
			}
		}
		if (afterEvents.length > 0) {
			lines.push("", "After:");
			for (const ev of afterEvents) {
				const text = extractEventText(ev);
				lines.push(`- seq ${ev.seq} | ${ev.type} | ${formatTime(ev.time)}${text.length > 0 ? `\n  ${buildSnippetSimple(text, "", 200)}` : ""}`);
			}
		}
		return truncateUtf8(lines.join("\n"), MAX_EVENT_READ_BYTES);
	}
	async executeCrossWorkspaceSearch(rawArgs, exec) {
		const args = assertObjectArgs(rawArgs);
		const caller = this.callerSessionOf(exec);
		const callerId = sessionIdOf(caller);
		const callerWorkspaceId = this.resolveWorkspaceIdForSessionSync(caller);
		const effective = this.resolveEffective(callerId, callerWorkspaceId);
		if (!effective.crossWorkspaceToolVisible) return JSON.stringify({
			ok: false,
			reason: "cross_workspace_disabled",
			hint: "Cross-workspace search is not enabled for the current session."
		});
		if (typeof args.query !== "string" || args.query.trim().length === 0) throw new Error("query must be a non-empty string");
		const limit = parseOptionalIntInRange(args.limit, "limit", 10, 1, 20);
		const matchesPerSession = parseOptionalIntInRange(args.matches_per_session, "matches_per_session", 3, 1, 10);
		const eventTypes = parseOptionalStringArray(args.event_types, "event_types", 32);
		const surfaces = parseOptionalSurfaces(args.surfaces);
		const cursor = typeof args.cursor === "string" && args.cursor.length > 0 ? args.cursor : void 0;
		const readableSet = new Set(effective.readableCrossWorkspaceIds);
		const requestedIds = parseOptionalStringArray(args.workspace_ids, "workspace_ids", 32);
		const hasRequestedIds = requestedIds !== void 0 && requestedIds.length > 0;
		const targetWorkspaceIds = [];
		const skipped = [];
		if (hasRequestedIds) {
			const enabledIds = this.getEnabledWorkspaceIdSet();
			const knownIds = new Set(enabledIds);
			const registry = optionalService(this.ctx, "workspaceRegistry");
			for (const ws of safeListWorkspaces(registry)) knownIds.add(String(ws.id));
			for (const id of this.policyStore.listWorkspacePolicies().keys()) knownIds.add(id);
			const seenTarget = /* @__PURE__ */ new Set();
			const seenSkipped = /* @__PURE__ */ new Set();
			for (const id of requestedIds) {
				if (readableSet.has(id)) {
					if (!seenTarget.has(id)) {
						seenTarget.add(id);
						targetWorkspaceIds.push(id);
					}
					continue;
				}
				if (seenSkipped.has(id)) continue;
				seenSkipped.add(id);
				if (id === callerWorkspaceId) skipped.push({
					id,
					reason: "current workspace; use session_search instead"
				});
				else if (!knownIds.has(id)) skipped.push({
					id,
					reason: "workspace not found"
				});
				else if (!enabledIds.has(id)) skipped.push({
					id,
					reason: "workspace not indexed"
				});
				else skipped.push({
					id,
					reason: "cross-workspace reading disabled"
				});
			}
		} else targetWorkspaceIds.push(...readableSet);
		if (targetWorkspaceIds.length === 0) {
			if (!hasRequestedIds) return "No matching sessions found.\nNote: no other indexed workspaces are currently available for cross-workspace reading.";
			const lines = ["No matching sessions found.", `Skipped workspace_ids: ${skipped.map((entry) => `${entry.id} (${entry.reason})`).join(", ")}.`];
			if (readableSet.size === 0) lines.push("Note: no other indexed workspaces are currently available for cross-workspace reading.");
			return lines.join("\n");
		}
		const controller = getWorkspaceSearchController(this.ctx);
		if (controller === void 0) return JSON.stringify({
			ok: false,
			reason: "search_engine_unavailable"
		});
		const res = await controller.searchSessionsAdvanced({
			query: args.query,
			workspaceIds: targetWorkspaceIds,
			limit,
			matchesPerSession,
			...cursor === void 0 ? {} : { cursor },
			...eventTypes === void 0 ? {} : { eventTypes },
			...surfaces === void 0 ? {} : { surfaces }
		}, { signal: exec.signal });
		const titleMap = this.workspaceTitleMap();
		const output = formatSessionSearchOutput(res.items.map((hit) => ({
			...hit,
			workspaceTitle: hit.workspaceTitle ?? titleMap.get(hit.workspaceId) ?? null
		})), res.nextCursor, true);
		if (skipped.length === 0) return output;
		return `${output}\nNote: skipped workspace_ids: ${skipped.map((entry) => `${entry.id} (${entry.reason})`).join(", ")}.`;
	}
	async dispose() {
		if (this.disposed) return;
		this.disposed = true;
		this.detachToolsService();
		this.detachSystemPrompt();
		this.detachIndexStateListener();
		for (const unsub of this.disposers.splice(0)) try {
			unsub();
		} catch {}
		for (const agent of this.activeAgents) this.registry.delete(agent);
		this.activeAgents.clear();
		this.compactedSessions.clear();
		this.externalPanelHosts.clear();
		this.hostListeners.clear();
		await this.policyStore.close();
	}
};
function formatSessionSearchOutput(items, nextCursor, includeWorkspace) {
	if (items.length === 0) return "No matching sessions found.";
	const lines = [`Session search results (${items.length}):`];
	for (const [index, hit] of items.entries()) {
		const wsSuffix = includeWorkspace ? ` | workspaceId=${hit.workspaceId} | workspaceTitle=${hit.workspaceTitle ?? "untitled"}` : "";
		const matches = hit.matches && hit.matches.length > 0 ? hit.matches : [hit.bestMatch];
		const totalMatches = Math.max(hit.matchCount, matches.length);
		lines.push("", `${index + 1}. Session ${hit.sessionId} — ${hit.title ?? "untitled"}${wsSuffix}`);
		if (matches.length === 1) {
			const m = matches[0];
			lines.push(`   Match (1 of ${totalMatches}): seq ${m.seq} | ${m.type} | ${m.surface} | ${formatTime(m.time)}`, `   Snippet: ${m.snippet}`);
		} else {
			lines.push(`   Matches (${matches.length} of ${totalMatches}):`);
			for (const m of matches) lines.push(`   - seq ${m.seq} | ${m.type} | ${m.surface} | ${formatTime(m.time)}`, `     Snippet: ${m.snippet}`);
		}
	}
	if (nextCursor !== null) lines.push("", `Next cursor: ${nextCursor}`);
	const output = lines.join("\n");
	if (Buffer.byteLength(output, "utf8") <= 24576) return output;
	const suffix = nextCursor !== null ? `\n... [truncated at 24 KiB limit; lower limit or matches_per_session to see more]\nNext cursor: ${nextCursor}` : "\n... [truncated at 24 KiB limit; lower limit or matches_per_session to see more]";
	return truncateUtf8(output, MAX_TOOL_SEARCH_OUTPUT_BYTES, suffix);
}
function formatEventSearchOutput(sessionId, title, items, nextCursor, totalMatched) {
	const lines = [`Session ${sessionId} — ${title ?? "untitled"}`];
	if (items.length === 0) {
		lines.push("", "No matching events found.");
		return lines.join("\n");
	}
	lines.push("", `Event search results (${items.length} of ${totalMatched}):`);
	for (const [index, hit] of items.entries()) lines.push(`${index + 1}. seq ${hit.seq} | ${hit.type} | ${hit.surface} | ${formatTime(hit.time)}`, `   Snippet: ${hit.snippet}`);
	if (nextCursor !== null) lines.push("", `Next cursor: ${nextCursor}`);
	return lines.join("\n");
}
function safeListWorkspaces(registry) {
	if (registry === void 0 || typeof registry.list !== "function") return [];
	try {
		const list = registry.list();
		return Array.isArray(list) ? list : [];
	} catch {
		return [];
	}
}
function isSessionLike(value) {
	if (typeof value !== "object" || value === null) return false;
	const rec = value;
	return typeof rec.header === "object" && rec.header !== null && "id" in rec.header;
}
function isAgentLike(value) {
	if (typeof value !== "object" || value === null) return false;
	return isSessionLike(value.session);
}
function isRecord(value) {
	return typeof value === "object" && value !== null;
}
/**
* Unwrap an Agent from a DSH lifecycle event payload (`{ agent, ... }`) while
* remaining compatible with lightweight tests that emit the Agent directly.
*/
function extractAgentFromEventPayload(payload) {
	if (!isRecord(payload)) return void 0;
	if (isAgentLike(payload.agent)) return payload.agent;
	if (isAgentLike(payload)) return payload;
}
/** Narrow validation error helper for route handlers. */
function assertValidCrossWorkspaceMode(value, field) {
	if (value === "inherit" || value === "enabled" || value === "disabled") return value;
	throw new SessionManagerError("invalid_request", `${field} must be "inherit", "enabled", or "disabled".`);
}
// lib/types/server/upgrade/old-generations.js
/**
* Legacy generation-file scan and safe cleanup beside current JSONL artifacts.
*/
function isErrnoCode(error, code) {
	return typeof error === "object" && error !== null && "code" in error && error.code === code;
}
function isDirectChildOfDirectory(dir, path) {
	const resolvedDir = resolve(dir);
	const resolvedPath = resolve(path);
	if (dirname(resolvedPath) !== resolvedDir) return false;
	const rel = relative(resolvedDir, resolvedPath);
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}
function abortError$1(signal) {
	const reason = signal?.reason;
	if (reason instanceof Error) return reason;
	const error = /* @__PURE__ */ new Error("Old-generation cleanup cancelled");
	error.name = "AbortError";
	return error;
}
function normalizeRequestedIds$1(sessionIds) {
	if (sessionIds === void 0 || sessionIds.length === 0) return null;
	const seen = /* @__PURE__ */ new Set();
	const result = [];
	for (const id of sessionIds) {
		if (seen.has(id)) continue;
		seen.add(id);
		result.push(id);
	}
	return result;
}
/**
* Scan and clean legacy generation files for the JSONL backend.
*
* Only sessions already at the current format are considered, and every unlink
* re-validates that the path is a direct, regular, older-generation child of
* the session directory (never `session.lock` or the canonical artifact).
*/
var OldGenerationService = class {
	ctx;
	options;
	lastScan = null;
	constructor(ctx, options = {}) {
		this.ctx = ctx;
		this.options = options;
	}
	/** Return the cached old-generation scan result, when available. */
	getCachedScan() {
		if (this.lastScan === null) return null;
		return {
			...this.lastScan,
			fromCache: true
		};
	}
	/** Clear the cached old-generation scan result. */
	invalidateScanCache() {
		this.lastScan = null;
	}
	/** Schedule a deduplicated background old-generation scan through `PluginTaskHub`. */
	startBackgroundScan(taskHub, options = {}) {
		if (options.force === true) this.invalidateScanCache();
		const handle = taskHub.submit({
			domain: "oldGenerations",
			kind: "oldgen_scan",
			title: "Scan old session generations",
			cancellable: true,
			indeterminate: true,
			locks: [{
				resource: "fs:sessions",
				mode: "read"
			}],
			dedupeKey: "oldgen:scan",
			run: (taskCtx) => this.scanOldGenerations(taskCtx.signal, (patch) => taskCtx.updateProgress(patch)),
			onSummary: (result) => ({
				totalFiles: result.totalFiles,
				reclaimableBytes: result.totalBytes,
				sessionCount: result.sessions.length
			})
		});
		handle.promise.catch(() => {});
		return {
			task: handle.task,
			reused: handle.reused
		};
	}
	/** Scan every current JSONL session directory for older generation files. */
	async scanOldGenerations(signal, onProgress) {
		signal?.throwIfAborted();
		onProgress?.({
			stage: "listing",
			completed: 0,
			total: 0,
			indeterminate: true
		});
		const snapshots = await this.ctx.sessionPersistence.list({ signal });
		const result = await this.scanFromSnapshots(snapshots, signal, onProgress);
		this.lastScan = result;
		return result;
	}
	/**
	* Remove legacy generation files for the requested sessions (or every
	* session that currently has any).
	*
	* Each target is re-`stat`ed before any unlink to prove its canonical
	* artifact is still the current v4 generation; only canonical, older,
	* same-compression regular files directly inside that session directory are
	* ever removed.
	*/
	async cleanOldGenerations(request = {}, signal, taskHubOverride) {
		const hub = taskHubOverride ?? this.options.taskHub;
		if (hub === void 0) {
			const result = await this.runClean(request, signal);
			this.invalidateScanCache();
			return result;
		}
		const requested = normalizeRequestedIds$1(request.sessionIds);
		const handle = hub.submit({
			domain: "oldGenerations",
			kind: "oldgen_clean",
			title: "Clean old session generations",
			total: requested?.length ?? 0,
			indeterminate: requested === null,
			cancellable: true,
			locks: [{
				resource: "fs:sessions",
				mode: "write"
			}],
			run: (taskCtx) => this.runClean(request, taskCtx.signal, (patch) => taskCtx.updateProgress(patch)),
			onSummary: (result) => ({
				deletedFiles: result.deletedFiles,
				freedBytes: result.freedBytes,
				cleanedCount: result.cleanedSessionIds.length,
				errorCount: result.errors.length
			})
		});
		const onAbort = () => {
			hub.cancelTask(handle.task.taskId).catch(() => {});
		};
		if (signal?.aborted === true) onAbort();
		else signal?.addEventListener("abort", onAbort, { once: true });
		try {
			const result = await handle.promise;
			this.invalidateScanCache();
			return result;
		} finally {
			signal?.removeEventListener("abort", onAbort);
		}
	}
	async runClean(request, signal, onProgress) {
		signal?.throwIfAborted();
		onProgress?.({
			stage: "listing",
			completed: 0,
			total: 0,
			indeterminate: true
		});
		const snapshots = await this.ctx.sessionPersistence.list({ signal });
		const { backend } = detectBackend(snapshots);
		if (backend !== "jsonl") throw new UnsupportedBackendError("Old-generation cleanup is only supported on the JSONL persistence backend.");
		const requested = normalizeRequestedIds$1(request.sessionIds);
		let targets;
		if (requested !== null) targets = requested;
		else targets = (await this.scanFromSnapshots(snapshots, signal)).sessions.map((session) => session.sessionId);
		const result = {
			deletedFiles: 0,
			freedBytes: 0,
			skipped: [],
			errors: [],
			cleanedSessionIds: []
		};
		onProgress?.({
			stage: "deleting",
			completed: 0,
			total: targets.length,
			indeterminate: targets.length === 0
		});
		let processed = 0;
		for (const id of targets) {
			if (signal?.aborted) throw abortError$1(signal);
			await this.cleanOne(id, result, signal);
			processed += 1;
			onProgress?.({
				stage: "deleting",
				scopeLabel: id,
				completed: processed,
				total: targets.length,
				indeterminate: false,
				failedCount: result.errors.length
			});
		}
		return result;
	}
	async scanFromSnapshots(snapshots, signal, onProgress) {
		const { backend } = detectBackend(snapshots);
		const scannedAt = Date.now();
		if (backend !== "jsonl") return {
			backend,
			sessions: [],
			totalFiles: 0,
			totalBytes: 0,
			scannedAt
		};
		const archivedIds = readArchivedSessionIds(this.ctx);
		const sessions = [];
		onProgress?.({
			stage: "scanning",
			completed: 0,
			total: snapshots.length,
			indeterminate: snapshots.length === 0
		});
		let scanned = 0;
		for (const snapshot of snapshots) {
			if (signal?.aborted) throw abortError$1(signal);
			const item = await this.inspectSnapshot(snapshot, archivedIds);
			if (item !== null) sessions.push(item);
			scanned += 1;
			onProgress?.({
				stage: "scanning",
				completed: scanned,
				total: snapshots.length,
				indeterminate: false
			});
		}
		sessions.sort((a, b) => a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0);
		let totalFiles = 0;
		let totalBytes = 0;
		for (const session of sessions) {
			totalFiles += session.fileCount;
			totalBytes += session.totalBytes;
		}
		return {
			backend,
			sessions,
			totalFiles,
			totalBytes,
			scannedAt
		};
	}
	async inspectSnapshot(snapshot, archivedIds) {
		if (snapshot.formatStatus !== "current") return null;
		const location = snapshot.location;
		if (location?.kind !== "jsonl") return null;
		const compression = inferCompressionFromLogPath(location.path);
		if (compression === void 0) return null;
		const currentVersion = parseGenerationFilename(basename(location.path), compression);
		if (currentVersion !== 4) return null;
		const files = await this.readOldGenerationFiles(location.path, compression, currentVersion);
		if (files.length === 0) return null;
		const id = String(snapshot.header.id);
		const totalBytes = files.reduce((sum, file) => sum + file.sizeBytes, 0);
		return {
			sessionId: id,
			title: readSessionTitle(this.ctx, snapshot.header),
			cwd: snapshot.header.cwd ?? null,
			archived: archivedIds.has(id),
			currentVersion,
			currentPath: location.path,
			files,
			fileCount: files.length,
			totalBytes
		};
	}
	async readOldGenerationFiles(currentPath, compression, currentVersion) {
		const dir = dirname(currentPath);
		let entries;
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			return [];
		}
		const files = [];
		for (const entry of entries) {
			if (!entry.isFile()) continue;
			const version = parseGenerationFilename(entry.name, compression);
			if (version === void 0) continue;
			if (version >= 4) continue;
			if (version >= currentVersion) continue;
			if (entry.name === "session.lock") continue;
			const path = join(dir, entry.name);
			if (!isDirectChildOfDirectory(dir, path)) continue;
			if (resolve(path) === resolve(currentPath)) continue;
			let info;
			try {
				info = await stat(path);
			} catch {
				continue;
			}
			if (!info.isFile()) continue;
			files.push({
				name: entry.name,
				path,
				version,
				sizeBytes: info.size
			});
		}
		files.sort((a, b) => a.version - b.version || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		return files;
	}
	async cleanOne(id, result, signal) {
		const live = isSessionLive(this.ctx, id);
		const running = live ? false : isSessionRunning(this.ctx, id);
		if (live || running) {
			result.skipped.push({
				sessionId: id,
				path: null,
				reason: "in_use",
				message: running ? "Session is currently running; old generations were left untouched." : "Session is currently live in the host process; old generations were left untouched."
			});
			return;
		}
		let snapshot;
		try {
			snapshot = await this.ctx.sessionPersistence.stat(SessionId(id), { signal });
		} catch (error) {
			if (signal?.aborted) throw abortError$1(signal);
			const classified = classifyUpgradeError(error);
			if (classified.kind === "aborted") throw abortError$1(signal);
			if (classified.kind === "corrupt") {
				this.pushSkip(result, id, classified.path, "corrupt", classified.message);
				return;
			}
			if (classified.kind === "not_found") {
				this.pushSkip(result, id, null, "not_found", classified.message);
				return;
			}
			if (classified.kind === "unsupported") {
				this.pushSkip(result, id, classified.path, "not_current", classified.message);
				return;
			}
			result.errors.push({
				sessionId: id,
				path: classified.path,
				message: classified.message
			});
			return;
		}
		if (snapshot === void 0) {
			this.pushSkip(result, id, null, "not_found", `session "${id}" not found`);
			return;
		}
		const location = snapshot.location;
		if (snapshot.formatStatus !== "current" || location?.kind !== "jsonl") {
			this.pushSkip(result, id, location?.path ?? null, "not_current", `Session is not at the current format (formatStatus=${snapshot.formatStatus ?? "unknown"}, locationKind=${location?.kind ?? "none"}).`);
			return;
		}
		const compression = inferCompressionFromLogPath(location.path);
		if (compression === void 0) {
			this.pushSkip(result, id, location.path, "not_current", "Current artifact path has an unrecognized JSONL encoding.");
			return;
		}
		const currentVersion = parseGenerationFilename(basename(location.path), compression);
		if (currentVersion !== 4) {
			this.pushSkip(result, id, location.path, "not_current", `Current artifact is not a v4 generation.`);
			return;
		}
		const files = await this.readOldGenerationFiles(location.path, compression, currentVersion);
		if (files.length === 0) {
			this.pushSkip(result, id, location.path, "nothing_to_clean", "No legacy generation files were found.");
			return;
		}
		const dir = dirname(location.path);
		let deletedForSession = false;
		for (const file of files) {
			if (signal?.aborted) throw abortError$1(signal);
			if (!isDirectChildOfDirectory(dir, file.path)) continue;
			if (resolve(file.path) === resolve(location.path)) continue;
			if (basename(file.path) === "session.lock") continue;
			const version = parseGenerationFilename(basename(file.path), compression);
			if (version === void 0 || version >= 4 || version >= currentVersion) continue;
			try {
				const info = await lstat(file.path);
				if (!info.isFile()) continue;
				await unlink(file.path);
				result.deletedFiles += 1;
				result.freedBytes += info.size;
				deletedForSession = true;
			} catch (error) {
				if (isErrnoCode(error, "ENOENT")) continue;
				result.errors.push({
					sessionId: id,
					path: file.path,
					message: errorMessage(error)
				});
			}
		}
		if (deletedForSession) result.cleanedSessionIds.push(id);
	}
	pushSkip(result, sessionId, path, reason, message) {
		result.skipped.push({
			sessionId,
			path,
			reason,
			message
		});
	}
};
// lib/types/server/upgrade/upgrade-service.js
/**
* Format-upgrade scan and serial upgrade job manager.
*/
function createDeferred() {
	let resolve;
	return {
		promise: new Promise((res) => {
			resolve = res;
		}),
		resolve
	};
}
function idleJobSnapshot() {
	return {
		status: "idle",
		total: 0,
		completed: 0,
		succeeded: 0,
		skipped: 0,
		failed: 0,
		currentId: null,
		startedAt: null,
		finishedAt: null,
		requestedIds: null,
		results: [],
		cancelRequested: false,
		error: null
	};
}
function cloneJob(job) {
	return {
		...job,
		requestedIds: job.requestedIds === null ? null : [...job.requestedIds],
		results: job.results.map((result) => ({ ...result }))
	};
}
function normalizeRequestedIds(sessionIds) {
	if (sessionIds === void 0 || sessionIds.length === 0) return null;
	const seen = /* @__PURE__ */ new Set();
	const result = [];
	for (const id of sessionIds) {
		if (seen.has(id)) continue;
		seen.add(id);
		result.push(id);
	}
	return result;
}
function abortError(signal) {
	const reason = signal.reason;
	if (reason instanceof Error) return reason;
	const error = /* @__PURE__ */ new Error("Upgrade cancelled");
	error.name = "AbortError";
	return error;
}
function outcomeKindForClassified(classified) {
	switch (classified.kind) {
		case "skipped_in_use": return "skipped_in_use";
		case "unsupported": return "unsupported";
		case "corrupt": return "corrupt";
		case "not_found": return "not_found";
		default: return "error";
	}
}
/**
* Serial, cancellable format-upgrade service for the JSONL backend.
*
* Jobs run one at a time in child-before-parent order under the hub's
* `fs:sessions` write lock. `activeStart` lets cancellation wait for the scan
* phase, while `activeRun` drains the upgrade loop.
*/
var UpgradeService = class {
	ctx;
	options;
	job = null;
	starting = false;
	disposed = false;
	activeController = null;
	activeRun = null;
	activeStart = null;
	activeTaskId = null;
	constructor(ctx, options = {}) {
		this.ctx = ctx;
		this.options = options;
	}
	/**
	* Scan every stored session once and return the migration candidates.
	*
	* `storedVersion` is parsed from the canonical artifact basename, never from
	* `header.version` (the backend already translates headers to the current
	* logical version). Archived sessions are included.
	*/
	async scanUpgrade(signal) {
		signal?.throwIfAborted();
		const snapshots = await this.ctx.sessionPersistence.list({ signal });
		const { backend } = detectBackend(snapshots);
		const archivedIds = readArchivedSessionIds(this.ctx);
		const candidates = [];
		let currentSessions = 0;
		for (const snapshot of snapshots) {
			if (snapshot.formatStatus === "current") currentSessions += 1;
			if (snapshot.formatStatus !== "migration-required") continue;
			const location = snapshot.location;
			if (location?.kind !== "jsonl") continue;
			const compression = inferCompressionFromLogPath(location.path);
			const storedVersion = compression === void 0 ? null : parseGenerationFilename(basename(location.path), compression) ?? null;
			const header = snapshot.header;
			const id = String(header.id);
			const runtime = readSessionRuntime(this.ctx, id, archivedIds);
			candidates.push({
				sessionId: id,
				title: readSessionTitle(this.ctx, header),
				cwd: header.cwd ?? null,
				origin: header.origin ?? null,
				parentSessionId: header.parentSession ?? null,
				archived: runtime.archived,
				inUse: runtime.live || runtime.running,
				storedVersion,
				targetVersion: 4,
				formatStatus: "migration-required",
				path: location.path,
				sizeBytes: snapshot.sizeBytes ?? 0,
				createdAt: header.createdAt ?? null
			});
		}
		const orderedCandidates = sortUpgradeOrder(candidates.map((candidate) => ({
			candidate,
			id: candidate.sessionId,
			parentSession: candidate.parentSessionId ?? void 0,
			createdAt: candidate.createdAt ?? void 0
		}))).map((entry) => entry.candidate);
		return {
			backend,
			candidates: orderedCandidates,
			totalSessions: snapshots.length,
			currentSessions,
			inUseCount: orderedCandidates.filter((candidate) => candidate.inUse).length,
			targetVersion: 4,
			scannedAt: Date.now()
		};
	}
	/** Current or most recent job snapshot; idle before the first run. */
	getJob() {
		if (this.job === null) return idleJobSnapshot();
		return cloneJob(this.job);
	}
	/** Compact progress summary; `null` before the first run. */
	getJobSummary() {
		const job = this.job;
		if (job === null || job.status === "idle") return null;
		return {
			status: job.status,
			total: job.total,
			completed: job.completed,
			succeeded: job.succeeded,
			skipped: job.skipped,
			failed: job.failed,
			currentId: job.currentId,
			startedAt: job.startedAt,
			finishedAt: job.finishedAt
		};
	}
	/**
	* Start a serial upgrade job and return its initial running snapshot.
	*
	* The job runs asynchronously with concurrency 1 in child-before-parent
	* order. A second concurrent start rejects with `job_already_running`.
	*/
	async startUpgrade(request = {}) {
		if (this.disposed) throw new Error("UpgradeService has been disposed");
		if (this.starting || this.job?.status === "running") throw new JobAlreadyRunningError();
		this.starting = true;
		const controller = new AbortController();
		this.activeController = controller;
		const startedAt = Date.now();
		const deferred = createDeferred();
		this.activeStart = deferred.promise;
		try {
			const scan = await this.scanUpgrade(controller.signal);
			if (scan.backend !== "jsonl") throw new UnsupportedBackendError("Format upgrade is only supported on the JSONL persistence backend.");
			const requested = normalizeRequestedIds(request.sessionIds);
			if (controller.signal.aborted) {
				const cancelled = {
					...idleJobSnapshot(),
					status: "cancelled",
					startedAt,
					finishedAt: Date.now(),
					requestedIds: requested,
					cancelRequested: true
				};
				this.job = cancelled;
				return cloneJob(cancelled);
			}
			const candidateById = new Map(scan.candidates.map((candidate) => [candidate.sessionId, candidate]));
			let items;
			if (requested === null) items = scan.candidates.map((candidate) => ({
				id: candidate.sessionId,
				path: candidate.path
			}));
			else items = sortUpgradeOrder(requested.map((id) => {
				const candidate = candidateById.get(id);
				return {
					id,
					parentSession: candidate?.parentSessionId ?? void 0,
					createdAt: candidate?.createdAt ?? void 0
				};
			})).map((entry) => ({
				id: entry.id,
				path: candidateById.get(entry.id)?.path ?? null
			}));
			const job = {
				status: "running",
				total: items.length,
				completed: 0,
				succeeded: 0,
				skipped: 0,
				failed: 0,
				currentId: null,
				startedAt,
				finishedAt: null,
				requestedIds: requested,
				results: [],
				cancelRequested: false,
				error: null
			};
			this.job = job;
			const hub = this.options.taskHub;
			let run;
			if (hub === void 0) run = this.executeJob(job, items, controller.signal);
			else {
				const handle = hub.submit({
					domain: "upgrade",
					kind: "upgrade_run",
					title: "Upgrade session format",
					total: items.length,
					cancellable: true,
					locks: [{
						resource: "fs:sessions",
						mode: "write"
					}],
					run: async (taskCtx) => {
						const onTaskAbort = () => {
							job.cancelRequested = true;
							controller.abort();
						};
						if (taskCtx.signal.aborted) onTaskAbort();
						else taskCtx.signal.addEventListener("abort", onTaskAbort, { once: true });
						try {
							await this.executeJob(job, items, controller.signal, taskCtx);
						} finally {
							taskCtx.signal.removeEventListener("abort", onTaskAbort);
						}
					},
					onCancelBeforeStart: () => {
						job.cancelRequested = true;
						job.currentId = null;
						job.finishedAt = Date.now();
						if (job.status === "running") job.status = "cancelled";
						controller.abort();
					},
					onSummary: () => ({
						succeeded: job.succeeded,
						skipped: job.skipped,
						failed: job.failed
					})
				});
				this.activeTaskId = handle.task.taskId;
				run = handle.promise.catch(() => {});
			}
			this.activeRun = run;
			const clear = () => {
				if (this.activeRun === run) {
					this.activeRun = null;
					this.activeTaskId = null;
				}
				if (this.activeController === controller) this.activeController = null;
			};
			run.then(clear, clear);
			return cloneJob(job);
		} catch (error) {
			if (this.activeController === controller) this.activeController = null;
			if (controller.signal.aborted) {
				const cancelled = {
					...idleJobSnapshot(),
					status: "cancelled",
					startedAt,
					finishedAt: Date.now(),
					cancelRequested: true
				};
				this.job = cancelled;
				return cloneJob(cancelled);
			}
			throw error;
		} finally {
			this.starting = false;
			if (this.activeStart === deferred.promise) this.activeStart = null;
			deferred.resolve();
		}
	}
	/**
	* Request cancellation of the active job and wait until it has settled.
	* Returns the current snapshot (idle before any run, or the last result).
	*/
	async cancelUpgrade() {
		const start = this.activeStart;
		if (start !== null) {
			this.activeController?.abort();
			try {
				await start;
			} catch {}
		}
		const job = this.job;
		const controller = this.activeController;
		const taskId = this.activeTaskId;
		if (job !== null && job.status === "running" && controller !== null) {
			job.cancelRequested = true;
			controller.abort();
			if (taskId !== null && this.options.taskHub !== void 0) try {
				await this.options.taskHub.cancelTask(taskId);
			} catch (error) {
				error instanceof TaskNotFoundError;
			}
			const run = this.activeRun;
			if (run !== null) try {
				await run;
			} catch {}
		}
		return this.getJob();
	}
	/** Abort and drain any active job when the plugin unloads. */
	async dispose() {
		this.disposed = true;
		const start = this.activeStart;
		const controller = this.activeController;
		const taskId = this.activeTaskId;
		const run = this.activeRun;
		if (this.job !== null && this.job.status === "running") this.job.cancelRequested = true;
		controller?.abort();
		if (start !== null) try {
			await start;
		} catch {}
		if (taskId !== null && this.options.taskHub !== void 0) try {
			await this.options.taskHub.cancelTask(taskId);
		} catch {}
		if (run !== null) try {
			await run;
		} catch {}
		this.starting = false;
	}
	async executeJob(job, items, signal, taskCtx) {
		try {
			taskCtx?.updateProgress({
				stage: "upgrading",
				completed: 0,
				total: job.total,
				indeterminate: job.total === 0
			});
			for (const item of items) {
				if (signal.aborted || taskCtx?.signal.aborted === true) break;
				job.currentId = item.id;
				taskCtx?.updateProgress({
					stage: "upgrading",
					scopeLabel: item.id,
					completed: job.completed,
					total: job.total,
					indeterminate: false,
					failedCount: job.failed
				});
				const startedAt = Date.now();
				let outcome;
				try {
					outcome = await this.upgradeOne(item, signal, startedAt);
				} catch (error) {
					if (signal.aborted || classifyUpgradeError(error).kind === "aborted") break;
					outcome = this.finishOutcome(item.id, "error", errorMessage(error), item.path, startedAt);
				}
				job.results.push(outcome);
				job.completed = job.results.length;
				switch (outcome.outcome) {
					case "upgraded":
						job.succeeded += 1;
						break;
					case "skipped_in_use":
					case "already_current":
						job.skipped += 1;
						break;
					default: job.failed += 1;
				}
				job.currentId = null;
				taskCtx?.updateProgress({
					stage: "upgrading",
					scopeLabel: null,
					completed: job.completed,
					total: job.total,
					indeterminate: false,
					failedCount: job.failed
				});
			}
		} catch (error) {
			if (!signal.aborted && taskCtx?.signal.aborted !== true) {
				job.status = "failed";
				job.error = errorMessage(error);
			}
		} finally {
			job.currentId = null;
			job.finishedAt = Date.now();
			const aborted = signal.aborted || taskCtx?.signal.aborted === true;
			if (job.status === "running") job.status = aborted && job.completed < job.total ? "cancelled" : "completed";
			if (job.succeeded > 0) try {
				this.options.onCompleted?.();
			} catch {}
		}
	}
	async upgradeOne(item, signal, startedAt) {
		const id = item.id;
		const sessionId = SessionId(id);
		if (signal.aborted) throw abortError(signal);
		let before;
		try {
			before = await this.ctx.sessionPersistence.stat(sessionId, { signal });
		} catch (error) {
			if (signal.aborted || classifyUpgradeError(error).kind === "aborted") throw abortError(signal);
			const classified = classifyUpgradeError(error);
			return this.finishOutcome(id, outcomeKindForClassified(classified), classified.message, classified.path ?? item.path, startedAt);
		}
		if (signal.aborted) throw abortError(signal);
		if (before === void 0) return this.finishOutcome(id, "not_found", `session "${id}" not found`, item.path, startedAt);
		if (before.formatStatus === "current") return this.finishOutcome(id, "already_current", "Session is already at the current format version.", before.location?.path ?? item.path, startedAt);
		if (before.formatStatus !== "migration-required") return this.finishOutcome(id, "already_current", "Session does not require migration.", before.location?.path ?? item.path, startedAt);
		if (before.location?.kind !== "jsonl") return this.finishOutcome(id, "unsupported", `Persistence location kind "${before.location?.kind ?? "unknown"}" is not supported.`, before.location?.path ?? item.path, startedAt);
		let retried = false;
		while (true) try {
			await (await this.ctx.sessionPersistence.open(sessionId, "write", { signal })).close();
			break;
		} catch (error) {
			if (signal.aborted || classifyUpgradeError(error).kind === "aborted") throw abortError(signal);
			const classified = classifyUpgradeError(error);
			if (classified.retryable && !retried) {
				retried = true;
				continue;
			}
			return this.finishOutcome(id, outcomeKindForClassified(classified), classified.message, classified.path ?? before.location?.path ?? item.path, startedAt);
		}
		if (signal.aborted) throw abortError(signal);
		let after;
		try {
			after = await this.ctx.sessionPersistence.stat(sessionId, { signal });
		} catch (error) {
			if (signal.aborted || classifyUpgradeError(error).kind === "aborted") throw abortError(signal);
			const classified = classifyUpgradeError(error);
			return this.finishOutcome(id, outcomeKindForClassified(classified), classified.message, classified.path ?? before.location?.path ?? item.path, startedAt);
		}
		if (after === void 0) return this.finishOutcome(id, "not_found", `session "${id}" disappeared after upgrade`, before.location?.path ?? item.path, startedAt);
		if (after.formatStatus === "current") return this.finishOutcome(id, "upgraded", null, after.location?.path ?? before.location?.path ?? item.path, startedAt);
		return this.finishOutcome(id, "error", `Upgrade did not produce a current-format artifact (formatStatus=${after.formatStatus ?? "unknown"}).`, after.location?.path ?? before.location?.path ?? item.path, startedAt);
	}
	finishOutcome(sessionId, outcome, message, path, startedAt) {
		const finishedAt = Date.now();
		return {
			sessionId,
			outcome,
			message,
			path,
			startedAt,
			finishedAt,
			durationMs: Math.max(0, finishedAt - startedAt)
		};
	}
};
// lib/types/index.js
const name = "session-manager";
/**
* Required services. Optional services (`workspaceRegistry`, `agents`,
* `sessionTitle`) are read through `ctx.get(...)`: Cordis 4 object-form
* `inject` is intercept config, not a required/optional split.
*/
const inject = [
	"connection",
	"sessionPersistence",
	"sessions",
	"sessionProjections"
];
/** Wire services and routes for the host half. */
function apply(ctx) {
	const taskHub = new PluginTaskHub();
	taskHub.registerExternalProvider(createSearchTaskProvider(ctx));
	const oldGenerations = new OldGenerationService(ctx, { taskHub });
	const upgrade = new UpgradeService(ctx, {
		taskHub,
		onCompleted: () => {
			oldGenerations.invalidateScanCache();
		}
	});
	const agentTracker = new AgentDisposeTracker();
	agentTracker.install(ctx);
	const searchTools = new SessionSearchToolsManager(ctx);
	searchTools.start();
	const provide = ctx.provide;
	if (typeof provide === "function") provide.call(ctx, "sessionSearchTools", searchTools);
	else ctx.sessionSearchTools = searchTools;
	const attachments = new AttachmentCleanupService(ctx, { taskHub });
	const onSessionsDeleted = async (ids) => {
		attachments.invalidateScanCache();
		oldGenerations.invalidateScanCache();
		await searchTools.deleteSessionPolicies(ids);
	};
	const archiveDelete = new ArchiveDeleteService(ctx, {
		agentTracker,
		taskHub,
		onSessionsDeleted
	});
	const rollback = new RollbackService(ctx, {
		agentTracker,
		taskHub,
		onSessionsDeleted
	});
	ctx.effect(() => async () => {
		await upgrade.dispose();
		await taskHub.dispose();
	}, "session-manager: task hub & upgrade service");
	ctx.effect(() => async () => {
		await searchTools.dispose();
	}, "session-manager: search tools");
	registerRoutes(ctx, {
		upgrade,
		oldGenerations,
		archiveDelete,
		attachments,
		rollback,
		searchTools,
		taskHub
	});
}
export { ALL_SEARCH_TOOL_NAMES, API_BASE, API_ENDPOINTS, API_ERROR_CODES, API_METHODS, ATTACHMENT_ID_PATTERN, AgentDisposeTracker, ArchiveDeleteService, AttachmentCleanupInProgressError, AttachmentCleanupService, AttachmentNotFoundError, AttachmentReferenceScanner, BASE_TOOL_NAMES, CROSS_WORKSPACE_SEARCH_PARAMETERS, CROSS_WORKSPACE_TOOL_NAME, CURRENT_FORMAT_VERSION, CURRENT_SESSION_ONLY_HINT, CURRENT_SESSION_TOOL_NAMES, ConfirmationRequiredError, ConflictError, DEFAULT_GRACE_MINUTES, DEFAULT_TOOL_MATCHES_PER_SESSION, DeleteInProgressError, FALLBACK_LINE_REGEX, InvalidQueryError, JobAlreadyRunningError, MAX_EVENT_READ_BYTES, MAX_EVENT_READ_WINDOW, MAX_GRACE_MINUTES, MAX_MATCHES_PER_SESSION, MAX_RECENT_PLUGIN_TASKS, MAX_TOOL_LIMIT, MAX_TOOL_SEARCH_OUTPUT_BYTES, MAX_TRACE_DEPTH, MAX_TRACE_NODES, OldGenerationService, PLUGIN_ID, PLUGIN_VERSION, PluginTaskHub, RollbackInProgressError, RollbackInheritedPrefixError, RollbackInvalidCutError, RollbackPlanStaleError, RollbackService, RollbackUnsupportedSessionError, SEARCH_TOOLS_POLICY_DOMAIN_SPEC, SEARCH_TOOL_PROMPT_ORDER, SEARCH_TOOL_PROMPT_SECTION, SESSION_EVENT_READ_PARAMETERS, SESSION_EVENT_SEARCH_PARAMETERS, SESSION_EVENT_TRACE_PARAMETERS, SESSION_SEARCH_PARAMETERS, SESSION_TRACE_PARAMETERS, ScopedAgentToolRegistry, SearchEngineUnavailableError, SearchToolPolicyStore, SessionActiveError, SessionManagerError, SessionNotArchivedError, SessionNotFoundError, SessionSearchToolsManager, StaleCursorError, TaskNotFoundError, UNGROUPED_WORKSPACE_ID, UnreadableSessionsError, UnsupportedBackendError, UpgradeService, WORKSPACE_NOT_INDEXED_HINT, WORKSPACE_SEARCH_ENGINE_TAG, WorkerDegradedError, WorkspaceIndexDisabledError, WorkspaceNotFoundError, apply, assertValidCrossWorkspaceMode, atomicRewriteV4Jsonl, buildReverseParentTree, checkStopGate, classifyRollbackSubsessions, classifyUpgradeError, collectAttachmentIdsFromJsonl, collectAttachmentIdsFromValue, compressZstdFrame, computeConfirmationLevel, computeRollbackPlanHash, countDescendantsByOrigin, createSearchTaskProvider, crossWorkspaceModeSchema, decompressZstdFrames, defaultSearchToolGlobalPolicy, defaultSearchToolSessionPolicy, defaultSearchToolWorkspacePolicy, detectBackend, detectBackendKind, errorMessage, errorResponse, getWorkspaceSearchController, inferCompressionFromLogPath, inject, isAbortError, isApiErr, isApiErrorCode, isApiOk, isSessionLive, isSessionRunning, isZstdBuffer, isZstdTarget, mapIndexTaskSnapshot, measureDirectoryBytes, name, normalizeGraceMinutes, parseGenerationFilename, planArchiveDeletion, probeImageBuffer, probeImageFile, readArchivedSessionIds, readSessionRuntime, readSessionTitle, readV4Jsonl, registerRoutes, resolveEffectiveToolPolicy, resolveRollbackBoundary, rewriteHeaderLineIsSeeded, scanZstdFrames, searchToolGlobalPolicySchema, searchToolSessionPolicySchema, searchToolWorkspacePolicySchema, sortLeafToRoot, sortUpgradeOrder };
