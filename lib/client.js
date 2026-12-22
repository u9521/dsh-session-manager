window.__ModuleLoader__.load({
	id: "dsh-session-manager",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react = require("react");
		let react_jsx_runtime = require("react/jsx-runtime");
		let _tanstack_react_virtual = require("@tanstack/react-virtual");
		let _deepseek_ai_dsh_client_store = require("@deepseek-ai/dsh-client-store");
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
		function isApiErr(value) {
			return typeof value === "object" && value !== null && value.ok === false;
		}
		function isApiOk(value) {
			return typeof value === "object" && value !== null && value.ok === true;
		}
		// lib/types/client/api.js
		/**
		* Typed rejection thrown by every client call.
		*
		* `code` is stable for the UI's locale lookup; `status` is the HTTP status
		* (0 for a network failure); `details` carries the host's structured context
		* when the response supplied one.
		*/
		var SessionManagerApiError = class extends Error {
			code;
			status;
			details;
			constructor(message, options) {
				super(message);
				this.name = "SessionManagerApiError";
				this.code = options.code;
				this.status = options.status;
				this.details = options.details;
			}
		};
		function asApiResult(value) {
			if (isApiOk(value)) return value;
			if (isApiErr(value)) return value;
			return null;
		}
		async function readJson(response) {
			try {
				return await response.json();
			} catch {
				return;
			}
		}
		function isAbortError(error) {
			return typeof error === "object" && error !== null && "name" in error && error.name === "AbortError";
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
		async function request(endpoint, options = {}) {
			const method = API_METHODS[endpoint];
			const headers = { Accept: "application/json" };
			const init = {
				method,
				credentials: "same-origin",
				headers
			};
			if (options.signal !== void 0) init.signal = options.signal;
			if (method === "POST") {
				headers["Content-Type"] = "application/json";
				init.body = JSON.stringify(options.body ?? {});
			}
			let response;
			try {
				const url = `${API_ENDPOINTS[endpoint]}${options.query ?? ""}`;
				response = await fetch(url, init);
			} catch (error) {
				if (isAbortError(error)) throw error;
				throw new SessionManagerApiError(error instanceof Error ? error.message : String(error), {
					code: "network_error",
					status: 0
				});
			}
			const payload = await readJson(response);
			if (response.status === 401 || response.status === 403) {
				const code = response.status === 401 ? "unauthorized" : "forbidden";
				const failure = isApiErr(payload) ? payload : void 0;
				throw new SessionManagerApiError(failure?.error ?? (response.status === 401 ? "Unauthorized" : "Forbidden"), {
					code,
					status: response.status,
					details: failure?.details
				});
			}
			const result = asApiResult(payload);
			if (result !== null && !result.ok) throw new SessionManagerApiError(result.error || result.code, {
				code: result.code,
				status: response.status,
				details: result.details
			});
			if (!response.ok) throw new SessionManagerApiError(`HTTP ${response.status}`, {
				code: "http_error",
				status: response.status
			});
			if (result !== null && result.ok) return result.data;
			throw new SessionManagerApiError("Unexpected response from host", {
				code: "invalid_response",
				status: response.status
			});
		}
		/** Read plugin status, capabilities, and the latest upgrade job summary. */
		function getStatus(signal) {
			return request("getStatus", { signal });
		}
		/** Scan stored sessions for `migration-required` format versions. */
		function scanUpgrade(signal) {
			return request("scanUpgrade", { signal });
		}
		/**
		* Start a format-upgrade job.
		* @param sessionIds - sessions to upgrade; omit (or pass an empty array) to
		*   upgrade every candidate discovered at job start.
		*/
		function startUpgrade(sessionIds, signal) {
			return request("startUpgrade", {
				body: sessionIds !== void 0 && sessionIds.length > 0 ? { sessionIds: [...sessionIds] } : {},
				signal
			});
		}
		/** Poll the current or most recent upgrade job, including per-session outcomes. */
		function getUpgradeJob(signal) {
			return request("getUpgradeJob", { signal });
		}
		/** Request cancellation of the running upgrade job. */
		function cancelUpgrade(signal) {
			return request("cancelUpgrade", {
				body: {},
				signal
			});
		}
		/** Scan current sessions for leftover legacy generation files. */
		function scanOldGenerations(signal) {
			return request("scanOldGenerations", { signal });
		}
		/** Read the cached old-generation scan result without scanning again. */
		function getCachedOldGenerationsScan() {
			return request("scanOldGenerations", { query: "?cached=only" });
		}
		/** Start (or reuse) a background old-generation scan task through the task hub. */
		function startOldGenerationsScan(body, signal) {
			return request("startOldGenerationsScan", {
				body: body ?? {},
				signal
			});
		}
		/**
		* Delete legacy generation files.
		* @param sessionIds - sessions to clean; omit (or pass an empty array) to clean
		*   every session that currently has legacy generation files.
		*/
		function cleanOldGenerations(sessionIds, signal) {
			return request("cleanOldGenerations", {
				body: sessionIds !== void 0 && sessionIds.length > 0 ? { sessionIds: [...sessionIds] } : {},
				signal
			});
		}
		/** List archived sessions with cascade sizes and live-handle flags. */
		function listArchived(signal) {
			return request("listArchived", { signal });
		}
		/** Remove the archive flag from one or more archived sessions. */
		function unarchiveArchived(body, signal) {
			return request("unarchiveArchived", {
				body,
				signal
			});
		}
		/**
		* Inspect archived sessions for cascade, rewind, schedule, and stop-gate
		* blockers before deletion.
		* @param body - target archived sessions plus any rewind ids selected for
		*   deletion in the current preview.
		*/
		function inspectDelete(body, signal) {
			return request("inspectDelete", {
				body,
				signal
			});
		}
		/**
		* Permanently delete archived sessions with explicit rewind and schedule
		* decisions.
		* @param body - target sessions, per-rewind keep/delete decisions, and the
		*   schedule task ids confirmed for deletion.
		*/
		function executeDelete(body, signal) {
			return request("executeDelete", {
				body,
				signal
			});
		}
		/** Inspect the exact scope and blockers of an in-place user-message rollback. */
		function inspectRollback(body, signal) {
			return request("rollbackInspect", {
				body,
				signal
			});
		}
		/** Execute an inspected in-place user-message rollback. */
		function executeRollback(body, signal) {
			return request("rollbackExecute", {
				body,
				signal
			});
		}
		/** Scan the local attachment store for objects unreferenced by any session. */
		function scanAttachments(graceMinutes, signal) {
			return request("scanAttachments", {
				signal,
				query: graceMinutes !== void 0 ? `?graceMinutes=${encodeURIComponent(String(graceMinutes))}` : ""
			});
		}
		/**
		* Read the cached attachment scan result without starting a fresh scan.
		* Resolves to `null` when the host has no cached result for this grace period.
		*/
		function getCachedAttachmentsScan(graceMinutes) {
			const params = new URLSearchParams();
			params.set("cached", "only");
			if (graceMinutes !== void 0) params.set("graceMinutes", String(graceMinutes));
			return request("scanAttachments", { query: `?${params.toString()}` });
		}
		/** Start (or reuse) a background attachment scan task through the task hub. */
		function startAttachmentsScan(body, signal) {
			return request("startAttachmentsScan", {
				body: body ?? {},
				signal
			});
		}
		/** Permanently delete explicitly selected unreferenced attachments. */
		function cleanAttachments(body, signal) {
			return request("cleanAttachments", {
				body,
				signal
			});
		}
		/** Build the same-origin preview URL for one attachment id. */
		function attachmentPreviewUrl(attachmentId) {
			return `${API_ENDPOINTS.previewAttachment}?id=${encodeURIComponent(attachmentId)}`;
		}
		/** Read the search index backend status, aggregate metrics, and workspace list. */
		function getSearchIndexStatus(signal) {
			return request("getSearchIndexStatus", { signal });
		}
		/** Toggle or tune one workspace's search index configuration. */
		function updateWorkspaceIndex(body, signal) {
			return request("updateWorkspaceIndex", {
				body,
				signal
			});
		}
		/** Rebuild the search index for one workspace from scratch. */
		function rebuildWorkspaceIndex(workspaceId, signal) {
			return request("rebuildWorkspaceIndex", {
				body: { workspaceId },
				signal
			});
		}
		/** Drop all indexed documents stored for one workspace. */
		function clearWorkspaceIndex(workspaceId, signal) {
			return request("clearWorkspaceIndex", {
				body: { workspaceId },
				signal
			});
		}
		/**
		* Cancel an in-flight workspace backfill job or one specific task.
		* @param target - either a request object with `workspaceId` / `taskId`, or a
		*   bare workspace id for convenience.
		*/
		function cancelWorkspaceIndex(target, signal) {
			return request("cancelWorkspaceIndex", {
				body: typeof target === "string" ? { workspaceId: target } : target,
				signal
			});
		}
		/** Trigger an index database compaction (optimize + incremental vacuum). */
		function compactSearchIndex(body, signal) {
			return request("compactSearchIndex", {
				body: body ?? {},
				signal
			});
		}
		/** Search indexed sessions with the advanced filter set. */
		function searchSessions(body, signal) {
			return request("searchSessions", {
				body,
				signal
			});
		}
		/** Expand one session hit into its individual matching event hits. */
		function searchEvents(body, signal) {
			return request("searchEvents", {
				body,
				signal
			});
		}
		/** Read the unified background task hub status (active, queued, recent, alerts). */
		function getTasks(signal) {
			return request("getTasks", { signal });
		}
		/** Request cancellation of one active or queued background task. */
		function cancelTask(taskId, signal) {
			return request("cancelTask", {
				body: { taskId },
				signal
			});
		}
		/** Retry degraded background workers and return the refreshed hub status. */
		function retryTasksWorker(signal) {
			return request("retryTasksWorker", {
				body: {},
				signal
			});
		}
		/** Read the global, per-workspace, and active-agent exposure policy status. */
		function getSearchToolPolicy(signal) {
			return request("getSearchToolPolicy", { signal });
		}
		/** Update the global search tool policy or one workspace's tool policy. */
		function updateSearchToolPolicy(body, signal) {
			return request("updateSearchToolPolicy", {
				body,
				signal
			});
		}
		/** Read the effective tool policy for one session (standalone panel slot). */
		function getSessionToolPolicy(sessionId, signal) {
			return request("getSessionToolPolicy", {
				signal,
				query: `?sessionId=${encodeURIComponent(sessionId)}`
			});
		}
		/** Update the per-session cross-workspace search override. */
		function updateSessionToolPolicy(body, signal) {
			return request("updateSessionToolPolicy", {
				body,
				signal
			});
		}
		// lib/types/client/errors.js
		/**
		* Turn a thrown client failure into localized copy.
		*
		* Typed {@link SessionManagerApiError} codes map to `error.<code>` keys in the
		* `sessionManager` namespace; anything else falls back to the error's own
		* message so host prose and test errors stay visible.
		*/
		function errorMessage(error, t) {
			if (error instanceof SessionManagerApiError) {
				const key = `error.${error.code}`;
				const localized = t(key, {
					status: error.status,
					message: error.message
				});
				if (localized !== key) return localized;
				return error.message || t("error.http_error", { status: error.status });
			}
			if (error instanceof Error) return error.message;
			return String(error);
		}
		// lib/types/client/format.js
		/**
		* Pure formatting helpers shared by the Session Manager panel.
		*
		* Kept free of React, DOM, and locale dependencies so they are trivially
		* testable and safe to reuse across every management section.
		*/
		const BYTE_UNITS = [
			"B",
			"KB",
			"MB",
			"GB",
			"TB",
			"PB"
		];
		/**
		* Format a byte count with binary units (1 KB = 1024 B).
		* @param bytes - raw byte count; non-finite or non-positive values render as `0 B`.
		* @returns compact human-readable size such as `1.5 KB` or `2.25 MB`.
		*/
		function formatBytes(bytes) {
			if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
			const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), BYTE_UNITS.length - 1);
			const unit = BYTE_UNITS[exponent] ?? "B";
			if (exponent === 0) return `${Math.round(bytes)} B`;
			const value = bytes / 1024 ** exponent;
			const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2;
			return `${value.toFixed(digits).replace(/\.0+$/, "").replace(/(\.\d*?)0+$/, "$1")} ${unit}`;
		}
		function pad2(value) {
			return value < 10 ? `0${value}` : String(value);
		}
		/**
		* Format epoch milliseconds as a compact local timestamp (`YYYY-MM-DD HH:mm`).
		* @param ms - epoch milliseconds, or null/undefined when unknown.
		* @returns the formatted timestamp, or an em dash when unavailable.
		*/
		function formatTimestamp(ms) {
			if (ms === null || ms === void 0 || !Number.isFinite(ms)) return "—";
			const date = new Date(ms);
			if (Number.isNaN(date.getTime())) return "—";
			return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
		}
		/**
		* Abbreviate a session id for dense rows while keeping the full value in a title.
		* @param id - full session id.
		* @param maxLength - maximum characters kept; defaults to 8.
		* @returns the id itself when short enough, otherwise its leading characters.
		*/
		function shortId(id, maxLength = 8) {
			if (maxLength <= 0) return "";
			return id.length <= maxLength ? id : id.slice(0, maxLength);
		}
		/**
		* Render a format version as `vN`.
		* @param version - numeric generation, or null/undefined when unknown.
		* @returns the formatted version, or an em dash when unknown.
		*/
		function formatVersion(version) {
			if (version === null || version === void 0 || !Number.isFinite(version)) return "—";
			return `v${version}`;
		}
		// lib/types/client/locale/en.js
		/**
		* English copy for the Session Manager panel.
		*
		* Flat dictionary: the key is the whole dotted path, which is exactly what the
		* locale namespace `sessionManager` declares. `en` is the single source of
		* truth for the key union; `zh` must cover every key.
		*/
		const en = {
			"panel.title": "Session Manager",
			"panel.subtitle": "Upgrade session formats, clean up legacy generations, archives, and orphaned attachments, search indexed workspaces, and roll back messages in place.",
			"panel.refresh": "Refresh",
			"panel.retry": "Retry",
			"panel.dismiss": "Dismiss",
			"panel.loading": "Loading…",
			"panel.version": "v{version}",
			"tabs.label": "Session management sections",
			"tabs.upgrade": "Format Upgrade",
			"tabs.oldGenerations": "Legacy Cleanup",
			"tabs.search": "Search & Index",
			"tabs.archive": "Archive Cleanup",
			"tabs.attachments": "Attachment Cleanup",
			"status.unsupported.title": "Unsupported storage backend",
			"status.unsupported.body": "Format upgrade and old-generation cleanup only support the JSONL persistence backend. Current backend: {detail}.",
			"status.unsupported.defaultDetail": "unsupported backend",
			"status.unsupported.writeDisabled": "Write actions are disabled for this backend.",
			"status.backend": "Backend",
			"status.backend.jsonl": "JSONL",
			"status.backend.unsupported": "Unsupported",
			"metrics.totalSessions": "Stored sessions",
			"metrics.currentSessions": "Already current",
			"metrics.upgradeCandidates": "Need upgrade",
			"metrics.inUse": "In use",
			"metrics.affectedSessions": "Affected sessions",
			"metrics.legacyFiles": "Legacy files",
			"metrics.reclaimable": "Reclaimable space",
			"badge.archived": "Archived",
			"badge.inUse": "In use",
			"badge.running": "Running",
			"badge.migrationRequired": "Migration required",
			"badge.current": "Current",
			"badge.legacy": "Legacy",
			"badge.origin.subagent": "Subagent",
			"badge.origin.side": "Side",
			"badge.origin.rewind": "Rewind",
			"badge.untitled": "Untitled session",
			"selection.selectAll": "Select all",
			"selection.selectNone": "Select none",
			"selection.selectSession": "Select session {id}",
			"selection.selectAllUpgrade": "Select all upgradable sessions",
			"selection.selectAllOldGen": "Select all sessions with legacy files",
			"selection.selectAllArchived": "Select all archived sessions",
			"selection.selectedCount": "{selected} of {total} selected",
			"upgrade.title": "Format upgrade",
			"upgrade.description": "Sessions stored in an older format are migrated in place to v{target}. Legacy generation files are kept and can be cleaned up in the Legacy Cleanup tab.",
			"upgrade.descriptionGeneric": "Sessions stored in an older format are migrated in place to the current format. Legacy generation files are kept and can be cleaned up in the Legacy Cleanup tab.",
			"upgrade.refresh": "Rescan upgrade candidates",
			"upgrade.scanning": "Scanning sessions for legacy formats…",
			"upgrade.empty": "All stored sessions are already at the current format version.",
			"upgrade.emptyArchivedHidden": "No sessions need an upgrade while archived sessions are hidden.",
			"upgrade.upgradeSelected": "Upgrade selected ({count})",
			"upgrade.upgradeAll": "Upgrade all ({count})",
			"upgrade.starting": "Starting upgrade…",
			"upgrade.inUseHint": "This session is currently in use and will be skipped by the upgrade.",
			"upgrade.storedVersion": "Stored",
			"upgrade.targetVersion": "Target",
			"upgrade.noSelection": "Select at least one session to upgrade.",
			"upgrade.loadError": "Failed to load upgrade candidates: {message}",
			"upgrade.actionError": "Upgrade action failed: {message}",
			"job.title": "Upgrade progress",
			"job.status.idle": "Idle",
			"job.status.running": "Running",
			"job.status.completed": "Completed",
			"job.status.cancelled": "Cancelled",
			"job.status.failed": "Failed",
			"job.progress": "{completed} / {total} processed",
			"job.current": "Upgrading {id}…",
			"job.cancelling": "Cancellation requested…",
			"job.cancel": "Cancel upgrade",
			"job.cancellingButton": "Cancelling…",
			"job.startedAt": "Started {time}",
			"job.finishedAt": "Finished {time}",
			"job.summary": "{succeeded} upgraded · {skipped} skipped · {failed} failed",
			"job.results": "Outcomes",
			"job.noResults": "No per-session outcomes were reported.",
			"job.error": "Upgrade job failed: {message}",
			"job.pollError": "Lost contact while polling upgrade progress: {message}",
			"job.requestedAll": "All candidates at start time",
			"job.requestedCount": "{count} selected session(s)",
			"outcome.upgraded": "Upgraded",
			"outcome.skipped_in_use": "Skipped (in use)",
			"outcome.unsupported": "Unsupported",
			"outcome.corrupt": "Corrupt",
			"outcome.not_found": "Not found",
			"outcome.already_current": "Already current",
			"outcome.error": "Error",
			"oldGen.title": "Old generation cleanup",
			"oldGen.description": "Legacy generation files are left beside a session when it is upgraded. Removing them frees disk space without touching the current artifact or session locks.",
			"oldGen.refresh": "Rescan legacy files",
			"oldGen.scanning": "Scanning for legacy generation files…",
			"oldGen.empty": "No legacy generation files were found.",
			"oldGen.emptyArchivedHidden": "No legacy generation files were found while archived sessions are hidden.",
			"oldGen.currentVersion": "Current {version}",
			"oldGen.legacyVersion": "Legacy {version}",
			"oldGen.fileCount": "{count} legacy file(s)",
			"oldGen.showFiles": "Show legacy files for {name}",
			"oldGen.hideFiles": "Hide legacy files for {name}",
			"oldGen.showShort": "Show",
			"oldGen.hideShort": "Hide",
			"oldGen.fileName": "File",
			"oldGen.fileVersion": "Version",
			"oldGen.fileSize": "Size",
			"oldGen.filePath": "Path",
			"oldGen.cleanSelected": "Clean selected ({count})",
			"oldGen.cleanAll": "Clean all ({count})",
			"oldGen.cleaning": "Cleaning…",
			"oldGen.loadError": "Failed to load legacy generation files: {message}",
			"oldGen.cleanError": "Cleanup failed: {message}",
			"oldGen.nothingSelected": "Select at least one session to clean.",
			"oldGen.confirm.title": "Delete legacy generation files?",
			"oldGen.confirm.body": "This permanently deletes {files} legacy file(s) from {sessions} session(s) and frees {bytes}.",
			"oldGen.confirm.safety": "Only legacy generation files are deleted. Current {version} files and session.lock are never touched.",
			"oldGen.confirm.cancel": "Cancel",
			"oldGen.confirm.confirm": "Delete legacy files",
			"oldGen.confirm.close": "Close dialog",
			"oldGen.result.title": "Cleanup complete",
			"oldGen.result.summary": "Deleted {files} file(s) and freed {bytes}.",
			"oldGen.result.skipped": "Skipped sessions",
			"oldGen.result.errors": "File errors",
			"oldGen.result.skip.in_use": "In use",
			"oldGen.result.skip.not_current": "Not current",
			"oldGen.result.skip.not_found": "Not found",
			"oldGen.result.skip.corrupt": "Corrupt",
			"oldGen.result.skip.nothing_to_clean": "Nothing to clean",
			"archive.title": "Archive cleanup",
			"archive.description": "Permanently delete archived sessions and their cascading descendants after reviewing rewind branches and linked schedule tasks.",
			"archive.refresh": "Rescan archived sessions",
			"archive.loading": "Loading archived sessions…",
			"archive.empty": "No archived sessions to clean up.",
			"archive.emptyFiltered": "No archived sessions match the current filter.",
			"archive.loadError": "Failed to load archived sessions: {message}",
			"archive.unsupported": "Archive cleanup only supports the JSONL persistence backend.",
			"archive.search.label": "Filter archived sessions",
			"archive.search.placeholder": "Filter by title, ID, workspace, or cwd",
			"archive.deleteSelected": "Permanently delete selected ({count})",
			"archive.deleteOne": "Delete",
			"archive.deleteOneLabel": "Delete archived session {name}",
			"archive.metric.archived": "Archived sessions",
			"archive.metric.cascade": "Cascade descendants",
			"archive.metric.reclaimable": "Reclaimable space",
			"archive.metric.live": "Resident memory handles",
			"archive.badge.live": "In memory",
			"archive.badge.missing": "Missing on disk",
			"archive.badge.subagent": "Subagent ×{count}",
			"archive.badge.side": "Side ×{count}",
			"archive.badge.rewind": "Rewind ×{count}",
			"archive.createdAt": "Created {time}",
			"archive.createdAtTitle": "Created at",
			"archive.result.title": "Deletion complete",
			"archive.result.summary": "Deleted {deleted} session(s), freed {bytes}, released {live} memory handle(s), kept {kept} rewind branch(es), deleted {schedules} schedule task(s).",
			"archive.result.domains": "Cleaned storage domains",
			"archive.result.domainItem": "{domain}: {count}",
			"archive.result.errors": "Failures",
			"attachments.title": "Unreferenced Attachments",
			"attachments.description": "Scan the local content-addressed attachment store for images and files not referenced by any session. The grace period protects recent draft attachments that have not been sent yet.",
			"attachments.refresh": "Rescan attachments",
			"attachments.scanning": "Scanning unreferenced attachments…",
			"attachments.loadError": "Failed to load unreferenced attachments: {message}",
			"attachments.cleanError": "Attachment cleanup failed: {message}",
			"attachments.grace.label": "Grace period",
			"attachments.grace.0": "No grace period",
			"attachments.grace.15": "15 minutes",
			"attachments.grace.60": "1 hour",
			"attachments.grace.1440": "24 hours",
			"attachments.grace.10080": "7 days",
			"attachments.metric.total": "Total attachments",
			"attachments.metric.unreferenced": "Unreferenced attachments",
			"attachments.metric.reclaimable": "Reclaimable space",
			"attachments.metric.protected": "In grace period",
			"attachments.meta.sessions": "Scanned {count} session(s)",
			"attachments.meta.duration": "Took {ms} ms",
			"attachments.meta.referenced": "{count} attachment(s) referenced",
			"attachments.unsupported": "Attachment cleanup is not supported on this host.",
			"attachments.unsupported.defaultReason": "The local attachment store is not available.",
			"attachments.runningWarning": "{count} running session(s) detected",
			"attachments.runningWarningBody": "Cleaning will be blocked while sessions are running. Wait for them to stop, then rescan and clean.",
			"attachments.unreadableWarning": "{count} session(s) could not be read",
			"attachments.unreadableWarningBody": "Attachments referenced only by these sessions could be misclassified as unreferenced. Review the details before cleaning.",
			"attachments.search.label": "Filter unreferenced attachments",
			"attachments.search.placeholder": "Filter by hash, file name, or MIME type",
			"attachments.filter.label": "Filter by attachment type",
			"attachments.filter.all": "All",
			"attachments.filter.image": "Images",
			"attachments.filter.file": "Files",
			"attachments.selectAll": "Select all visible",
			"attachments.selectItem": "Select attachment {name}",
			"attachments.clearSelection": "Clear selection",
			"attachments.cleanSelected": "Clean selected ({count})",
			"attachments.cleanOne": "Clean",
			"attachments.cleanOneLabel": "Clean attachment {name}",
			"attachments.cleaning": "Cleaning…",
			"attachments.kind.image": "Image",
			"attachments.kind.file": "File",
			"attachments.thumbAlt": "Preview of {name}",
			"attachments.preview.open": "Open full preview for {name}",
			"attachments.empty": "No unreferenced attachments were found.",
			"attachments.emptyFiltered": "No unreferenced attachments match the current filter.",
			"attachments.modifiedAtTitle": "Modified at",
			"attachments.protected.summary": "{count} recently uploaded or modified unreferenced attachment(s) are within the grace period",
			"attachments.protected.note": "These may be unsent draft attachments. They are read-only here; shorten the grace period and rescan to clean them.",
			"attachments.protected.expand": "Show",
			"attachments.protected.collapse": "Hide",
			"attachments.protected.toggleShow": "Show protected attachments",
			"attachments.protected.toggleHide": "Hide protected attachments",
			"attachments.confirm.title": "Clean unreferenced attachments?",
			"attachments.confirm.body": "Permanently delete {count} unreferenced attachment(s) and free {bytes}.",
			"attachments.confirm.facts.count": "Attachments to clean",
			"attachments.confirm.facts.images": "Images",
			"attachments.confirm.facts.files": "Files",
			"attachments.confirm.irreversible": "Deleted attachment objects and filename links are removed from disk immediately. There is no recycle bin and the data cannot be recovered.",
			"attachments.confirm.unreadableTitle": "{count} session(s) could not be read",
			"attachments.confirm.unreadableAck": "I understand {count} session(s) could not be read and want to clean the selected attachments anyway.",
			"attachments.confirm.cancel": "Cancel",
			"attachments.confirm.confirm": "Clean attachments",
			"attachments.confirm.close": "Close dialog",
			"attachments.result.title": "Cleanup complete",
			"attachments.result.summary": "Deleted {deleted} attachment(s) ({files} file(s)) and freed {bytes}.",
			"attachments.result.skipped": "Skipped attachments",
			"attachments.result.errors": "File errors",
			"attachments.skip.not_found": "Not found",
			"attachments.skip.referenced": "Referenced",
			"attachments.skip.in_grace_period": "In grace period",
			"attachments.skip.invalid_id": "Invalid ID",
			"attachments.lightbox.title": "Image preview",
			"attachments.lightbox.close": "Close preview",
			"attachments.lightbox.id": "Attachment ID",
			"attachments.lightbox.mime": "MIME type",
			"attachments.lightbox.dimensions": "Dimensions",
			"attachments.lightbox.size": "Size",
			"attachments.lightbox.modified": "Modified",
			"delete.modal.title": "Permanently delete archived sessions?",
			"delete.modal.targetHint": "Target: {title}",
			"delete.modal.close": "Close dialog",
			"delete.modal.reinspect": "Re-inspect",
			"delete.modal.inspecting": "Checking deletion safety…",
			"delete.modal.refreshing": "Refreshing preview…",
			"delete.modal.inspectError": "Failed to inspect deletion: {message}",
			"delete.modal.executeError": "Deletion failed: {message}",
			"delete.modal.cancel": "Cancel",
			"delete.modal.confirm": "Delete permanently",
			"delete.modal.deleting": "Deleting…",
			"delete.modal.blockers.title": "Blocked: stop running work before deleting",
			"delete.modal.blockers.body": "The following activity prevents deletion. Stop it or restart the host, then re-inspect.",
			"delete.modal.blocker.kind.agent_running": "Agent running",
			"delete.modal.blocker.kind.job_running": "Job running",
			"delete.modal.blocker.kind.terminal_running": "Terminal running",
			"delete.modal.blocker.kind.session_activity": "Session activity",
			"delete.modal.blocker.kind.untracked_live_session": "Untracked live session",
			"delete.modal.facts.targets": "Archived targets",
			"delete.modal.facts.cascadeSubagents": "Cascade subagents",
			"delete.modal.facts.cascadeSides": "Cascade side sessions",
			"delete.modal.facts.totalDelete": "Total to delete",
			"delete.modal.facts.reclaimable": "Estimated space freed",
			"delete.modal.idleHint": "This will safely release {count} idle session memory handle(s) before deleting disk files.",
			"delete.modal.cascade.title": "Cascade deletions",
			"delete.modal.cascade.body": "These subagent and side sessions have no UI entry once the parent session is deleted and will be physically deleted with it.",
			"delete.modal.rewind.title": "Rewind branches need a decision",
			"delete.modal.rewind.body": "Each rewind descendant can be kept as an independent root (its JSONL file is not modified) or deleted physically.",
			"delete.modal.rewind.groupLabel": "Decision for {name}",
			"delete.modal.rewind.keep": "Keep as independent root",
			"delete.modal.rewind.keepHint": "The JSONL file is left untouched",
			"delete.modal.rewind.delete": "Delete permanently",
			"delete.modal.rewind.deleteHint": "Also deletes {count} cascade descendant(s) ({bytes})",
			"delete.modal.rewind.notArchived": "Not archived",
			"delete.modal.rewindIncomplete": "Choose keep or delete for every rewind branch first.",
			"delete.modal.schedules.title": "Linked schedule tasks",
			"delete.modal.schedules.body": "Required tasks must be checked before deletion. Optional tasks are ended or only historically involved and can be kept.",
			"delete.modal.schedules.requiredGroup": "Required confirmations",
			"delete.modal.schedules.optionalGroup": "Optional tasks",
			"delete.modal.schedules.status.active": "Running",
			"delete.modal.schedules.status.paused": "Paused",
			"delete.modal.schedules.status.ended": "Ended",
			"delete.modal.schedules.relation.direct": "Direct target",
			"delete.modal.schedules.relation.involved": "Historically involved",
			"delete.modal.schedules.required": "Must confirm",
			"delete.modal.schedules.optional": "Optional",
			"delete.modal.schedules.checkbox": "Confirm deletion of schedule task {title}",
			"delete.modal.schedules.requiredSchedulesIncomplete": "Check every required schedule task before deleting.",
			"delete.modal.irreversible": "This permanently deletes the session directories from disk with `rm -rf`. There is no recycle bin and the data cannot be recovered.",
			"contextMenu.unarchiveArchived": "Unarchive session",
			"contextMenu.deleteArchived": "Delete archived session permanently",
			"contextMenu.deleted": "Deleted {count} session(s), freed {bytes}.",
			"contextMenu.failed": "Failed to delete archived session",
			"contextMenu.workspaceSearch": "Search sessions in this workspace",
			"error.unauthorized": "Your browser session is not authenticated or has expired. Reopen the token link printed by `dsh web` and reload the page.",
			"error.forbidden": "The request was rejected by the DSH Host/Origin check. If you reach this deployment through a non-loopback address, add it to client-connection trustedHosts.",
			"error.unsupported_backend": "This storage backend is not supported for this operation.",
			"error.job_already_running": "An upgrade job is already running. Wait for it to finish or cancel it first.",
			"error.delete_in_progress": "Another delete operation is already in progress. Wait for it to finish and try again.",
			"error.attachment_cleanup_in_progress": "Another attachment cleanup is already in progress. Wait for it to finish and try again.",
			"error.unreadable_sessions": "Some sessions could not be read. Confirm that you want to continue despite unreadable sessions.",
			"error.attachment_not_found": "One or more requested attachments were not found.",
			"error.invalid_request": "The request was invalid.",
			"error.session_not_found": "The requested session was not found.",
			"error.session_not_archived": "One or more requested sessions are not archived.",
			"error.session_active": "One or more sessions still have running work. Stop them or restart the host, then try again.",
			"error.confirmation_required": "Required confirmations are missing (rewind decisions or required schedule tasks). Review the dialog and try again.",
			"error.not_implemented": "This operation is not implemented yet.",
			"error.internal_error": "The host reported an internal error.",
			"error.http_error": "Request failed (HTTP {status}).",
			"error.network_error": "Could not reach the DSH host: {message}",
			"error.invalid_response": "The host returned an unexpected response.",
			"search.title": "Advanced Session Search",
			"search.description": "Search indexed sessions by Chinese words, identifiers, or quoted phrases, then narrow results by workspace and event scope.",
			"search.unavailable.title": "Search backend is not active",
			"search.unavailable.body": "The dsh-session-manager/query search backend is not mounted as ctx.sessionQuery. Restart or reload dsh web so the plugin query backend takes effect.",
			"search.unavailable.reason": "Reason: {reason}",
			"search.noWorkspace.title": "No workspace index is enabled",
			"search.noWorkspace.body": "Enable indexing for at least one workspace in Workspace Index Management below before searching.",
			"search.form.label": "Search indexed sessions",
			"search.form.placeholder": "Search words, identifiers, or \"quoted phrases\"",
			"search.form.submit": "Search",
			"search.form.searching": "Searching…",
			"search.form.clear": "Clear",
			"search.form.workspace.label": "Workspace",
			"search.form.workspace.all": "All enabled workspaces",
			"search.form.eventRange.label": "Event scope",
			"search.form.eventRange.messages": "Messages",
			"search.form.eventRange.all": "All indexed events",
			"search.form.eventRange.tools": "Tool calls",
			"search.form.matchesPerSession.label": "Matches per session",
			"search.hint": "Enter a query to search indexed sessions.",
			"search.empty": "No matching sessions were found.",
			"search.summary.sessions": "{count} matching session(s)",
			"search.summary.took": "{ms} ms",
			"search.summary.tokens": "Query tokens",
			"search.error": "Search failed: {message}",
			"search.staleCursor.title": "Search cursor is stale",
			"search.staleCursor.body": "The index changed while viewing this page. Run the search again to refresh results.",
			"search.staleCursor.action": "Search again",
			"search.badge.hits": "{count} hit(s)",
			"search.badge.match.title": "Title match",
			"search.badge.match.body": "Body match",
			"search.badge.match.both": "Title and body match",
			"search.badge.liveOverlay": "Live (not persisted)",
			"search.bestMatch": "Best match",
			"search.openSession": "Open session",
			"search.openSessionUnavailable": "Host session navigation is unavailable",
			"search.expandHits": "Show all hits ({count})",
			"search.collapseHits": "Hide hits",
			"search.hit.seq": "#{seq}",
			"search.surface.current": "current",
			"search.surface.shadowed": "shadowed",
			"search.surface.log-only": "log-only",
			"search.events.loading": "Loading hits…",
			"search.events.empty": "No matching hits were returned.",
			"search.events.error": "Failed to load hits: {message}",
			"search.loadMoreSessions": "Load more sessions",
			"search.loadMoreEvents": "Load more hits",
			"search.workspace.ungrouped": "Ungrouped sessions",
			"search.workspace.ungroupedDescription": "Sessions that are not attached to any registered workspace",
			"search.workspace.includeToolResult": "Index tool results",
			"search.stats.dbSize": "Index storage",
			"search.stats.logicalSize": "Logical index estimate",
			"search.stats.reclaimable": "Reclaimable space",
			"search.stats.compact": "Compact",
			"search.stats.compacting": "Compacting…",
			"search.tasks.phase.queued": "Queued",
			"search.tasks.phase.scanning": "Scanning",
			"search.tasks.phase.indexing": "Indexing",
			"search.tasks.phase.compacting": "Compacting",
			"search.tasks.phase.completed": "Completed",
			"search.tasks.phase.cancelled": "Cancelled",
			"search.tasks.phase.failed": "Failed",
			"search.tasks.cancel": "Cancel task",
			"searchIndex.title": "Workspace Index Management",
			"searchIndex.description": "Enable or disable the full-text index per workspace, tune its options, and rebuild or clear indexed data.",
			"searchIndex.refresh": "Refresh index status",
			"searchIndex.loading": "Loading index status…",
			"searchIndex.loadError": "Failed to load index status: {message}",
			"searchIndex.metric.enabledWorkspaces": "Enabled workspaces",
			"searchIndex.metric.indexedSessions": "Indexed sessions",
			"searchIndex.status.enabled": "Enabled",
			"searchIndex.status.disabled": "Disabled",
			"searchIndex.status.indexing": "Indexing {completed}/{total}",
			"searchIndex.status.error": "Error",
			"searchIndex.stat.sessions": "{indexed}/{total} sessions",
			"searchIndex.stat.logicalSize": "Logical size {size}",
			"searchIndex.stat.lastIndexed": "Last indexed {time}",
			"searchIndex.badge.needsTokenizerRebuild": "Tokenizer rebuild needed",
			"searchIndex.action.enable": "Enable indexing",
			"searchIndex.action.disable": "Disable indexing",
			"searchIndex.action.rebuild": "Rebuild index",
			"searchIndex.action.clear": "Clear index",
			"searchIndex.action.cancel": "Cancel",
			"searchIndex.error": "Index action failed: {message}",
			"searchIndex.lastError": "Last error: {message}",
			"error.search_engine_unavailable": "The search index backend is not available. Restart dsh web to load dsh-session-manager/query.",
			"error.invalid_query": "The search query is invalid. Check quoting and syntax and try again.",
			"error.stale_cursor": "The search cursor is stale because the index changed. Run the search again.",
			"error.workspace_not_found": "The requested workspace was not found.",
			"error.workspace_index_disabled": "Search indexing is disabled for this workspace. Enable it in Workspace Index Management first.",
			"error.task_not_found": "The requested background task was not found. It may have already finished or been cancelled.",
			"error.worker_degraded": "The background index worker is degraded. Check the error and try again.",
			"panel.summary.totalSize": "Total footprint {bytes}",
			"panel.summary.reclaimable": "Reclaimable {bytes}",
			"panel.summary.runningTask": "Running: {task}",
			"panel.summary.idleTask": "No active background tasks",
			"panel.closeDialog": "Close dialog",
			"panel.sort.sizeDesc": "Sorted by size (desc)",
			"panel.sort.ariaLabel": "Sort list",
			"panel.sort.sizeAsc": "Size (asc)",
			"panel.sort.createdDesc": "Created (newest first)",
			"panel.sort.createdAsc": "Created (oldest first)",
			"panel.sort.modifiedDesc": "Modified (newest first)",
			"panel.sort.modifiedAsc": "Modified (oldest first)",
			"panel.sort.filesDesc": "Legacy files (desc)",
			"panel.sort.filesAsc": "Legacy files (asc)",
			"panel.sort.titleAsc": "Title (A–Z)",
			"panel.sort.titleDesc": "Title (Z–A)",
			"panel.retryScan": "Retry scan",
			"panel.retryFailed": "Retry failed items",
			"panel.resetFilters": "Reset filters",
			"panel.durationMs": "{ms} ms",
			"list.col.session": "Session",
			"list.col.version": "Format",
			"list.col.size": "Size",
			"list.col.time": "Created",
			"list.col.files": "Legacy files",
			"list.col.reclaimable": "Reclaimable",
			"list.col.action": "Action",
			"list.col.createdAt": "Created",
			"list.col.attachment": "Attachment",
			"list.col.type": "Type",
			"filter.all": "All",
			"filter.activeOnly": "Active only",
			"filter.archivedOnly": "Archived only",
			"filter.searchPlaceholder": "Filter by title, ID, or path…",
			"selection.invertSelection": "Invert selection",
			"selection.batchRegion": "Batch actions",
			"upgrade.emptyTitle": "All sessions are up to date",
			"upgrade.emptyHiddenTitle": "No matching upgrade candidates",
			"upgrade.loadingAria": "Loading upgrade candidates",
			"upgrade.notifyDone": "Upgraded {upgraded} session(s)",
			"upgrade.taskSummary": "Format upgrade {completed} / {total}",
			"oldGen.emptyTitle": "No legacy generation files found",
			"oldGen.emptyHiddenTitle": "No matching legacy sessions",
			"oldGen.loadingAria": "Loading legacy generation files",
			"oldGen.notifyDone": "Cleaned {files} legacy file(s), freed {bytes}",
			"oldGen.modal.cancelLabel": "Keep legacy files",
			"oldGen.modal.confirmLabel": "Clean {files} legacy file(s)",
			"archive.emptyTitle": "No archived sessions",
			"archive.emptyFilteredTitle": "No archived sessions match your filter",
			"archive.loadingAria": "Loading archived sessions",
			"archive.notifyDone": "Permanently deleted {count} session(s), freed {bytes}",
			"archive.unarchive": "Unarchive",
			"archive.unarchiveOneLabel": "Unarchive session {title}",
			"archive.unarchiveSelected": "Unarchive selected ({count})",
			"archive.unarchiving": "Unarchiving…",
			"archive.notifyUnarchived": "Unarchived {count} session(s)",
			"archive.notifyUnarchivedPartial": "Unarchived {unarchived} session(s); {failed} failed",
			"archive.notifyUnarchivedSkipped": "Skipped {skipped} session(s) that are no longer archived",
			"archive.unarchiveFailed": "Failed to unarchive session(s): {error}",
			"deleteModal.l1.title": "Permanently delete {count} archived session(s) and cascade items",
			"deleteModal.l2.title": "Permanently delete archived session",
			"deleteModal.l1.countdown": "Delete permanently ({seconds})",
			"deleteModal.l1.countdownReady": "Countdown finished. Permanent deletion can now be confirmed.",
			"deleteModal.l1.irreversible": "This operation cannot be undone. Session files and selected dependencies will be permanently removed from disk.",
			"deleteModal.l1.confirmAction": "Delete permanently ({count})",
			"deleteModal.l2.confirmAction": "Delete session permanently",
			"deleteModal.l2.safeBoundary": "No subagents, side sessions, rewinds, or schedules are affected. Only this archived session directory will be removed.",
			"deleteModal.cancelLabel": "Keep sessions",
			"deleteModal.reinspect": "Re-check dependencies",
			"attachments.kind.imageShort": "IMG",
			"attachments.kind.fileShort": "FILE",
			"attachments.emptyTitle": "No unreferenced attachments found",
			"attachments.emptyFilteredTitle": "No attachments match your filter",
			"attachments.loadingAria": "Loading unreferenced attachments",
			"attachments.notifyDone": "Deleted {count} unreferenced attachment(s), freed {bytes}",
			"attachments.protected.toggle": "Protected within grace window ({count})",
			"attachments.protected.heading": "Attachments inside the protection window are skipped during cleanup.",
			"attachments.modal.cancelLabel": "Keep attachments",
			"attachments.modal.confirmLabel": "Delete {count} attachment(s)",
			"attachments.lightbox.closeLabel": "Close image preview",
			"search.syntaxHelp.toggle": "Syntax help",
			"search.syntaxHelp.title": "Query syntax guide",
			"search.syntaxHelp.phrase": "\"exact phrase\" — match words in order",
			"search.syntaxHelp.boolean": "AND / OR — combine or alternate terms",
			"search.syntaxHelp.exclude": "-term — exclude matching results",
			"search.syntaxHelp.field": "field:value — supported fields: workspace:, type:, session:, title:",
			"search.syntaxError.unknownField": "Unknown field \"{field}:\". Check the syntax help for supported fields.",
			"search.syntaxError.unclosedQuote": "Unclosed quotation mark in query. Close the quote or check the syntax help.",
			"search.syntaxError.openHelp": "View syntax help",
			"search.chip.remove": "Remove filter {label}",
			"search.chip.workspace": "Workspace: {value}",
			"search.chip.range": "Range: {value}",
			"search.shortcutHint": "Press / to search, Esc to clear",
			"search.emptyGuideTitle": "Enter keywords to search indexed sessions",
			"search.emptyNoHitsTitle": "No matching sessions found",
			"search.loadingAria": "Searching indexed sessions",
			"search.indexLoadingAria": "Loading workspace index status",
			"searchIndex.notifyRebuilt": "Started index rebuild for {workspace}",
			"searchIndex.notifyCleared": "Cleared index for {workspace}",
			"searchIndex.notifyUpdated": "Updated index settings for {workspace}",
			"searchIndex.notifyDisabled": "Indexing disabled and cleared for {title}.",
			"searchIndex.notifyCompacted": "Started index compaction",
			"searchIndex.selectAllLabel": "Select all workspaces",
			"searchIndex.selectWorkspace": "Select workspace \"{title}\"",
			"searchIndex.batchRegion": "Workspace index batch actions",
			"searchIndex.batch.selectedCount": "{count} workspace(s) selected",
			"searchIndex.batch.enable": "Enable indexing",
			"searchIndex.batch.disable": "Disable & clear",
			"searchIndex.batch.rebuild": "Rebuild",
			"searchIndex.batch.clear": "Clear index",
			"searchIndex.batch.cancel": "Cancel indexing",
			"searchIndex.batch.notifyDone": "Updated {count} workspace(s).",
			"searchIndex.batch.notifyPartial": "Updated {succeeded} workspace(s); {failed} failed.",
			"search.tools.title": "Model Session Search Tools",
			"search.tools.description": "Read-only session search tools available to models. Changes take effect on the next model request; when disabled, models cannot see the tools at all.",
			"search.tools.enabled": "Enable model session search tools",
			"search.tools.enabledHint": "Off by default. When enabled, models can call the read-only session search tools.",
			"search.tools.onlyIndexed": "Enable only for indexed workspaces",
			"search.tools.onlyIndexedHint": "When on, workspaces without indexing enabled do not expose search tools to models.",
			"search.tools.onlyIndexedOffHint": "In workspaces without indexing, models can still search the current session history; cross-session search returns a structured hint without scanning disk.",
			"search.tools.allowCurrentSession": "Allow current-session search in unindexed workspaces",
			"search.tools.allowCurrentSessionHint": "When on, models in unindexed workspaces can still search the current session history; cross-session search stays blocked.",
			"search.tools.allowCurrentSessionOffHint": "All workspaces currently have full tool access, so current-session search is always allowed. This option only applies when \"Enable only for indexed workspaces\" is on.",
			"search.tools.allowCrossDefault": "Allow cross-workspace search by default",
			"search.tools.allowCrossDefaultHint": "Can be overridden per workspace or per session.",
			"search.tools.status.enabled": "Enabled",
			"search.tools.status.disabled": "Disabled",
			"search.tools.integration.linked": "External panel host linked",
			"search.tools.integration.standalone": "Standalone panel mode",
			"search.tools.refresh": "Refresh tool policy",
			"search.tools.loadingAria": "Loading model search tool policy",
			"search.tools.loadError": "Could not load the model search tool policy: {message}",
			"search.tools.loadErrorHint": "Search and workspace indexing still work; try again later.",
			"search.tools.saveError": "Failed to save the model search tool policy: {message}",
			"search.tools.saving": "Saving…",
			"search.tools.exposureSummary": "Active agents: {active} · base tools visible: {base} · current-session only: {currentSessionOnly} · cross-workspace visible: {cross} · hidden: {hidden}",
			"search.tools.exposure.activeAgents": "Active agents",
			"search.tools.exposure.baseVisible": "Base tools visible",
			"search.tools.exposure.currentSessionOnly": "Current-session only",
			"search.tools.exposure.crossVisible": "Cross-workspace visible",
			"search.tools.exposure.hidden": "Hidden",
			"search.workspace.toolDisabled": "Allow model to use search tools",
			"search.workspace.toolDisabledHint": "Uncheck to force-disable all model search tools for this workspace",
			"search.workspace.allowCrossRead": "Allow cross-workspace reads",
			"search.workspace.allowCrossReadHint": "Uncheck to protect sensitive repositories from other workspaces",
			"search.workspace.crossMode.label": "Cross-workspace search",
			"search.workspace.crossMode.inherit": "Inherit global",
			"search.workspace.crossMode.enabled": "Allow",
			"search.workspace.crossMode.disabled": "Block",
			"search.workspace.currentSessionMode.label": "Current-session search",
			"search.workspace.currentSessionMode.inherit": "Inherit global",
			"search.workspace.currentSessionMode.enabled": "Allow",
			"search.workspace.currentSessionMode.disabled": "Block",
			"search.workspace.currentSessionMode.fullToolsHint": "Full workspace search is enabled here, so current-session search is always allowed; this option has no effect",
			"search.workspace.currentSessionMode.toolsDisabledHint": "All model search tools are disabled for this workspace, including current-session search",
			"search.sessionPanel.title": "Model session search",
			"search.sessionPanel.crossMode.label": "Cross-workspace search override",
			"search.sessionPanel.crossMode.inherit": "Inherit workspace setting",
			"search.sessionPanel.crossMode.enabled": "Force on",
			"search.sessionPanel.crossMode.disabled": "Force off",
			"search.sessionPanel.crossMode.unavailable": "Cross-workspace search cannot be enabled in current-session-only mode",
			"search.sessionPanel.effective.hidden": "Base tools hidden (global switch is off or this workspace disables tools)",
			"search.sessionPanel.effective.currentSessionOnly": "Current-session history search only (cross-workspace search is unavailable)",
			"search.sessionPanel.effective.baseOnly": "Base tools visible; cross-workspace search is off",
			"search.sessionPanel.effective.crossEnabled": "Base tools visible; cross-workspace search is on",
			"search.sessionPanel.effective.notIndexed": "This workspace is not indexed; cross-session search returns a hint",
			"search.sessionPanel.saveError": "Failed to save the session tool policy: {message}",
			"tasks.title": "Background tasks",
			"tasks.retry": "Retry",
			"tasks.jumpToTab": "View tab",
			"tasks.dismiss": "Dismiss",
			"tasks.actionError": "Background task action failed: {message}",
			"tasks.domain.searchIndex": "Search index",
			"tasks.domain.upgrade": "Format upgrade",
			"tasks.domain.attachments": "Attachments",
			"tasks.domain.oldGenerations": "Legacy cleanup",
			"tasks.domain.archiveDelete": "Archive delete",
			"tasks.domain.rollback": "Rollback",
			"tasks.kind.search_incremental": "Update index",
			"tasks.kind.search_rebuild": "Rebuild index",
			"tasks.kind.search_session_reindex": "Reindex session",
			"tasks.kind.search_clear": "Clear workspace index",
			"tasks.kind.search_compact": "Compact index",
			"tasks.kind.upgrade_run": "Format upgrade",
			"tasks.kind.attachments_scan": "Scan unreferenced attachments",
			"tasks.kind.attachments_clean": "Clean unreferenced attachments",
			"tasks.kind.oldgen_scan": "Scan legacy files",
			"tasks.kind.oldgen_clean": "Clean legacy files",
			"tasks.kind.archive_delete": "Delete archived sessions",
			"tasks.kind.rollback_execute": "Run rollback",
			"tasks.phase.queued": "Queued",
			"tasks.phase.running": "Running",
			"tasks.phase.cancelling": "Cancelling",
			"tasks.phase.completed": "Completed",
			"tasks.phase.cancelled": "Cancelled",
			"tasks.phase.failed": "Failed",
			"tasks.stage.queued": "Waiting",
			"tasks.stage.running": "In progress",
			"tasks.stage.cancelling": "Cancelling…",
			"tasks.stage.enumerating": "Enumerating attachments",
			"tasks.stage.scanning_refs": "Scanning references",
			"tasks.stage.classifying": "Classifying attachments",
			"tasks.stage.listing": "Listing sessions",
			"tasks.stage.deleting": "Deleting",
			"tasks.stage.scanning": "Scanning",
			"tasks.stage.indexing": "Indexing",
			"tasks.stage.compacting": "Compacting",
			"tasks.stage.completed": "Completed",
			"tasks.stage.cancelled": "Cancelled",
			"tasks.stage.failed": "Failed",
			"tasks.summary.running": "{count} active ({task})",
			"tasks.summary.indeterminate": "In progress…",
			"tasks.summary.queued": "{count} queued",
			"tasks.fold.more": "{count} more task(s) running or queued · Show",
			"tasks.fold.less": "Hide {count} other task(s)",
			"tasks.failed.title": "Background task failed: {task}",
			"tasks.failed.unknownError": "The task did not report an error message.",
			"tasks.alert.error": "Background task error",
			"tasks.alert.warn": "Background task warning",
			"attachments.scan.cachedAt": "Last scanned {time}",
			"attachments.scanningBackground": "Scanning attachments in the background…",
			"oldGen.scan.cachedAt": "Last scanned {time}",
			"oldGen.scanningBackground": "Scanning legacy files in the background…",
			"session.idLabel": "Session ID",
			"session.showDetails": "Show details for {name}",
			"session.hideDetails": "Hide details for {name}",
			"rollback.action.label": "Roll back",
			"rollback.action.tooltip": "Roll back this message and everything after it into the input box",
			"rollback.action.disabled.running": "Stop the running session before rolling back",
			"rollback.modal.title": "Roll back this message?",
			"rollback.modal.titleFirstReset": "Roll back first message and reset session?",
			"rollback.modal.subtitle": "Session: {title}",
			"rollback.modal.loading": "Inspecting rollback scope and related sessions…",
			"rollback.modal.loadError": "Failed to inspect rollback scope: {message}",
			"rollback.modal.recheck": "Re-check",
			"rollback.modal.confirm": "Roll back now",
			"rollback.modal.confirming": "Rolling back…",
			"rollback.modal.cancel": "Cancel",
			"rollback.modal.irreversible": "This truncates the session log in place. Removed messages and cascaded subsessions cannot be recovered.",
			"rollback.modal.messageLabel": "Message to recall into the input box",
			"rollback.modal.emptyText": "(This message has no plain text content)",
			"rollback.modal.statsSummary": "Removes {turns} turn(s), {messages} message(s) ({events} event(s) total).",
			"rollback.modal.firstResetNotice": "Rolling back the first user message clears all events and reopens this session as a fresh blank session (session-level settings are kept).",
			"rollback.modal.inheritedNotice": "This message is in inherited history. Rolling back rewrites only this forked session’s inherited boundary and leaves the source session untouched.",
			"rollback.modal.upgradeNotice": "This session uses an older JSONL format and will be upgraded to v4 automatically before truncation.",
			"rollback.modal.workspaceFilesWarning": "Note: Rollback only reverts conversation context, Goal, and Timeline. Local workspace file edits are not reverted.",
			"rollback.modal.attachmentsNotice": "This message contains image/file attachments. Only plain text is restored to the input box; re-attach files manually if needed.",
			"rollback.modal.deletedSubagentsTitle": "Post-cut subagents to be permanently deleted ({count})",
			"rollback.modal.deletedSideTitle": "Post-cut side sessions to be permanently deleted ({count})",
			"rollback.modal.preservedSubagentsTitle": "Earlier subagents kept ({count})",
			"rollback.modal.preservedSubagentsHint": "Created before the cut point and kept under this session; their own internal logs are not rolled back.",
			"rollback.modal.preservedDerivedTitle": "Independent fork/rewind sessions kept ({count})",
			"rollback.modal.schedulesTitle": "Active schedules bound to this session ({count})",
			"rollback.modal.schedulesHint": "Schedules are unaffected by rollback and will continue firing as configured.",
			"rollback.modal.blockersTitle": "Blocked by active work — stop these first",
			"rollback.modal.blockersHint": "Rollback does not force-kill running work. Stop the items below and click Re-check.",
			"rollback.modal.untrackedHint": "A live session handle opened before this plugin loaded cannot be disposed safely. Restart DSH and try again.",
			"rollback.modal.executeError": "Rollback failed: {message}",
			"rollback.modal.planStaleError": "The session changed since preview. Click Re-check to refresh the rollback plan.",
			"rollback.modal.fallbackTitle": "Rollback completed, but restoring draft failed",
			"rollback.modal.fallbackHint": "The session log was truncated, but browser storage blocked auto-filling the input box. Save the text below, then reload the page.",
			"rollback.modal.reloadNow": "Reload page now",
			"rollback.modal.warningsTitle": "Non-fatal warnings"
		};
		// lib/types/client/locale/zh.js
		const zh = {
			"panel.title": "会话管家",
			"panel.subtitle": "提供会话格式升级、旧代与归档清理、附件清理、全文搜索与索引，以及消息原地撤回。",
			"panel.refresh": "刷新",
			"panel.retry": "重试",
			"panel.dismiss": "关闭",
			"panel.loading": "加载中…",
			"panel.version": "v{version}",
			"tabs.label": "会话管家分区",
			"tabs.upgrade": "格式升级",
			"tabs.oldGenerations": "旧代清理",
			"tabs.search": "搜索与索引",
			"tabs.archive": "归档清理",
			"tabs.attachments": "附件清理",
			"status.unsupported.title": "不支持的存储后端",
			"status.unsupported.body": "格式升级与旧代清理仅支持 JSONL 持久化后端。当前后端：{detail}。",
			"status.unsupported.defaultDetail": "不支持的后端",
			"status.unsupported.writeDisabled": "此后端下写操作已禁用。",
			"status.backend": "后端",
			"status.backend.jsonl": "JSONL",
			"status.backend.unsupported": "不支持",
			"metrics.totalSessions": "已存会话",
			"metrics.currentSessions": "已是当前格式",
			"metrics.upgradeCandidates": "待升级",
			"metrics.inUse": "使用中",
			"metrics.affectedSessions": "受影响会话",
			"metrics.legacyFiles": "旧代文件",
			"metrics.reclaimable": "可释放空间",
			"badge.archived": "已归档",
			"badge.inUse": "使用中",
			"badge.running": "运行中",
			"badge.migrationRequired": "需要迁移",
			"badge.current": "当前格式",
			"badge.legacy": "旧代",
			"badge.origin.subagent": "子代理",
			"badge.origin.side": "Side",
			"badge.origin.rewind": "Rewind",
			"badge.untitled": "未命名会话",
			"selection.selectAll": "全选",
			"selection.selectNone": "取消全选",
			"selection.selectSession": "选择会话 {id}",
			"selection.selectAllUpgrade": "选择所有可升级会话",
			"selection.selectAllOldGen": "选择所有含旧代文件的会话",
			"selection.selectAllArchived": "选择所有归档会话",
			"selection.selectedCount": "已选 {selected} / {total}",
			"upgrade.title": "格式升级",
			"upgrade.description": "旧格式会话会原地迁移到 v{target}。旧代文件会保留，可在「旧代清理」标签页清理。",
			"upgrade.descriptionGeneric": "旧格式会话会原地迁移到当前格式。旧代文件会保留，可在「旧代清理」标签页清理。",
			"upgrade.refresh": "重新扫描待升级会话",
			"upgrade.scanning": "正在扫描旧格式会话…",
			"upgrade.empty": "所有已存会话均已是当前格式版本。",
			"upgrade.emptyArchivedHidden": "隐藏归档会话后，没有需要升级的会话。",
			"upgrade.upgradeSelected": "升级所选（{count}）",
			"upgrade.upgradeAll": "全部升级（{count}）",
			"upgrade.starting": "正在启动升级…",
			"upgrade.inUseHint": "该会话正在使用中，升级时会跳过。",
			"upgrade.storedVersion": "当前存储",
			"upgrade.targetVersion": "目标",
			"upgrade.noSelection": "请至少选择一个要升级的会话。",
			"upgrade.loadError": "加载待升级会话失败：{message}",
			"upgrade.actionError": "升级操作失败：{message}",
			"job.title": "升级进度",
			"job.status.idle": "空闲",
			"job.status.running": "运行中",
			"job.status.completed": "已完成",
			"job.status.cancelled": "已取消",
			"job.status.failed": "失败",
			"job.progress": "已处理 {completed} / {total}",
			"job.current": "正在升级 {id}…",
			"job.cancelling": "已请求取消…",
			"job.cancel": "取消升级",
			"job.cancellingButton": "正在取消…",
			"job.startedAt": "开始于 {time}",
			"job.finishedAt": "结束于 {time}",
			"job.summary": "成功 {succeeded} · 跳过 {skipped} · 失败 {failed}",
			"job.results": "处理结果",
			"job.noResults": "没有逐会话的处理结果。",
			"job.error": "升级任务失败：{message}",
			"job.pollError": "轮询升级进度时失去联系：{message}",
			"job.requestedAll": "启动时的全部候选",
			"job.requestedCount": "已选 {count} 个会话",
			"outcome.upgraded": "已升级",
			"outcome.skipped_in_use": "跳过（使用中）",
			"outcome.unsupported": "不支持",
			"outcome.corrupt": "已损坏",
			"outcome.not_found": "未找到",
			"outcome.already_current": "已是当前格式",
			"outcome.error": "错误",
			"oldGen.title": "旧代文件清理",
			"oldGen.description": "会话升级后，旧 generation 文件仍会留在会话目录中。删除这些文件可释放磁盘空间，不会触碰当前文件或会话锁。",
			"oldGen.refresh": "重新扫描旧代文件",
			"oldGen.scanning": "正在扫描历史旧代文件…",
			"oldGen.empty": "未发现历史旧代文件。",
			"oldGen.emptyArchivedHidden": "隐藏归档会话后，未发现历史旧代文件。",
			"oldGen.currentVersion": "当前 {version}",
			"oldGen.legacyVersion": "旧代 {version}",
			"oldGen.fileCount": "{count} 个旧代文件",
			"oldGen.showFiles": "展开 {name} 的旧代文件",
			"oldGen.hideFiles": "收起 {name} 的旧代文件",
			"oldGen.showShort": "展开",
			"oldGen.hideShort": "收起",
			"oldGen.fileName": "文件名",
			"oldGen.fileVersion": "版本",
			"oldGen.fileSize": "大小",
			"oldGen.filePath": "路径",
			"oldGen.cleanSelected": "清理所选（{count}）",
			"oldGen.cleanAll": "清理全部（{count}）",
			"oldGen.cleaning": "正在清理…",
			"oldGen.loadError": "加载旧代文件失败：{message}",
			"oldGen.cleanError": "清理失败：{message}",
			"oldGen.nothingSelected": "请至少选择一个要清理的会话。",
			"oldGen.confirm.title": "删除历史旧代文件？",
			"oldGen.confirm.body": "将永久删除 {sessions} 个会话中的 {files} 个旧代文件，并释放 {bytes}。",
			"oldGen.confirm.safety": "仅删除历史旧代文件，当前 {version} 文件与 session.lock 均不会被触碰。",
			"oldGen.confirm.cancel": "取消",
			"oldGen.confirm.confirm": "删除旧代文件",
			"oldGen.confirm.close": "关闭对话框",
			"oldGen.result.title": "清理完成",
			"oldGen.result.summary": "已删除 {files} 个文件，释放 {bytes}。",
			"oldGen.result.skipped": "跳过的会话",
			"oldGen.result.errors": "文件错误",
			"oldGen.result.skip.in_use": "使用中",
			"oldGen.result.skip.not_current": "不是当前格式",
			"oldGen.result.skip.not_found": "未找到",
			"oldGen.result.skip.corrupt": "已损坏",
			"oldGen.result.skip.nothing_to_clean": "无需清理",
			"archive.title": "归档清理",
			"archive.description": "在核对回溯分支与关联定时任务后，永久删除归档会话及其级联后代。",
			"archive.refresh": "重新扫描归档会话",
			"archive.loading": "正在加载归档会话…",
			"archive.empty": "没有可清理的归档会话。",
			"archive.emptyFiltered": "没有符合当前过滤条件的归档会话。",
			"archive.loadError": "加载归档会话失败：{message}",
			"archive.unsupported": "归档清理仅支持 JSONL 持久化后端。",
			"archive.search.label": "过滤归档会话",
			"archive.search.placeholder": "按标题、ID、工作区或 cwd 过滤",
			"archive.deleteSelected": "永久删除所选（{count}）",
			"archive.deleteOne": "删除",
			"archive.deleteOneLabel": "删除归档会话 {name}",
			"archive.metric.archived": "已归档会话",
			"archive.metric.cascade": "关联级联后代",
			"archive.metric.reclaimable": "可释放空间",
			"archive.metric.live": "驻留内存句柄",
			"archive.badge.live": "内存驻留",
			"archive.badge.missing": "已缺失磁盘",
			"archive.badge.subagent": "子代理 ×{count}",
			"archive.badge.side": "Side ×{count}",
			"archive.badge.rewind": "回溯 ×{count}",
			"archive.createdAt": "创建于 {time}",
			"archive.createdAtTitle": "创建时间",
			"archive.result.title": "删除完成",
			"archive.result.summary": "已删除 {deleted} 个会话，释放 {bytes}，释放 {live} 个内存句柄，保留 {kept} 条回溯分支，删除 {schedules} 个定时任务。",
			"archive.result.domains": "清理的存储域",
			"archive.result.domainItem": "{domain}：{count}",
			"archive.result.errors": "失败明细",
			"attachments.title": "未引用附件清理",
			"attachments.description": "扫描本地内容寻址附件库中未被任何会话引用的图片与文件；保护期用于避免误删输入框中尚未发送的草稿附件。",
			"attachments.refresh": "重新扫描",
			"attachments.scanning": "正在扫描未引用附件…",
			"attachments.loadError": "加载未引用附件失败：{message}",
			"attachments.cleanError": "附件清理失败：{message}",
			"attachments.grace.label": "保护期",
			"attachments.grace.0": "不设保护期",
			"attachments.grace.15": "15 分钟",
			"attachments.grace.60": "1 小时",
			"attachments.grace.1440": "24 小时",
			"attachments.grace.10080": "7 天",
			"attachments.metric.total": "附件总数",
			"attachments.metric.unreferenced": "可清理孤立附件",
			"attachments.metric.reclaimable": "可释放空间",
			"attachments.metric.protected": "保护期内",
			"attachments.meta.sessions": "已扫描 {count} 个会话",
			"attachments.meta.duration": "耗时 {ms} ms",
			"attachments.meta.referenced": "已引用 {count} 个附件",
			"attachments.unsupported": "当前宿主不支持附件清理。",
			"attachments.unsupported.defaultReason": "本地附件库不可用。",
			"attachments.runningWarning": "检测到 {count} 个运行中会话",
			"attachments.runningWarningBody": "执行清理将被门禁拦截，请等待会话停止后重新扫描再清理。",
			"attachments.unreadableWarning": "{count} 个会话无法读取",
			"attachments.unreadableWarningBody": "仅被这些会话引用的附件可能被误判为未引用，清理前请核对明细。",
			"attachments.search.label": "过滤未引用附件",
			"attachments.search.placeholder": "按 hash、文件名或 MIME 类型过滤",
			"attachments.filter.label": "按附件类型筛选",
			"attachments.filter.all": "全部",
			"attachments.filter.image": "图片",
			"attachments.filter.file": "文件",
			"attachments.selectAll": "全选当前可见项",
			"attachments.selectItem": "选择附件 {name}",
			"attachments.clearSelection": "清空选择",
			"attachments.cleanSelected": "清理所选（{count}）",
			"attachments.cleanOne": "清理",
			"attachments.cleanOneLabel": "清理附件 {name}",
			"attachments.cleaning": "正在清理…",
			"attachments.kind.image": "图片",
			"attachments.kind.file": "文件",
			"attachments.thumbAlt": "{name} 的预览图",
			"attachments.preview.open": "打开 {name} 的大图预览",
			"attachments.empty": "未发现未引用附件。",
			"attachments.emptyFiltered": "没有符合当前过滤条件的未引用附件。",
			"attachments.modifiedAtTitle": "修改时间",
			"attachments.protected.summary": "{count} 个最近上传/修改的未引用附件处于保护期内",
			"attachments.protected.note": "可能是尚未发送的草稿附件。此处仅只读展示；如需清理可调短保护期后重新扫描。",
			"attachments.protected.expand": "展开",
			"attachments.protected.collapse": "收起",
			"attachments.protected.toggleShow": "展开保护期内的附件",
			"attachments.protected.toggleHide": "收起保护期内的附件",
			"attachments.confirm.title": "清理未引用附件？",
			"attachments.confirm.body": "将永久删除 {count} 个未引用附件，预计释放 {bytes}。",
			"attachments.confirm.facts.count": "待清理附件数",
			"attachments.confirm.facts.images": "图片数",
			"attachments.confirm.facts.files": "文件数",
			"attachments.confirm.irreversible": "删除会立即从磁盘移除附件对象与文件名链接，没有回收站，且不可恢复。",
			"attachments.confirm.unreadableTitle": "{count} 个会话无法读取",
			"attachments.confirm.unreadableAck": "我了解有 {count} 个会话无法读取，仍继续清理所选附件",
			"attachments.confirm.cancel": "取消",
			"attachments.confirm.confirm": "确认清理",
			"attachments.confirm.close": "关闭对话框",
			"attachments.result.title": "清理完成",
			"attachments.result.summary": "已删除 {deleted} 个附件（{files} 个文件），释放 {bytes}。",
			"attachments.result.skipped": "跳过的附件",
			"attachments.result.errors": "失败明细",
			"attachments.skip.not_found": "未找到",
			"attachments.skip.referenced": "已被引用",
			"attachments.skip.in_grace_period": "保护期内",
			"attachments.skip.invalid_id": "无效 ID",
			"attachments.lightbox.title": "图片预览",
			"attachments.lightbox.close": "关闭预览",
			"attachments.lightbox.id": "附件 ID",
			"attachments.lightbox.mime": "MIME 类型",
			"attachments.lightbox.dimensions": "分辨率",
			"attachments.lightbox.size": "大小",
			"attachments.lightbox.modified": "修改时间",
			"delete.modal.title": "永久删除归档会话？",
			"delete.modal.targetHint": "目标：{title}",
			"delete.modal.close": "关闭对话框",
			"delete.modal.reinspect": "重新检查",
			"delete.modal.inspecting": "正在检查删除安全性…",
			"delete.modal.refreshing": "正在刷新预览…",
			"delete.modal.inspectError": "检查删除安全性失败：{message}",
			"delete.modal.executeError": "删除失败：{message}",
			"delete.modal.cancel": "取消",
			"delete.modal.confirm": "永久删除",
			"delete.modal.deleting": "正在删除…",
			"delete.modal.blockers.title": "已阻断：请先停止正在运行的工作",
			"delete.modal.blockers.body": "以下活动会阻止删除。请停止这些活动或重启宿主后重新检查。",
			"delete.modal.blocker.kind.agent_running": "代理运行中",
			"delete.modal.blocker.kind.job_running": "任务运行中",
			"delete.modal.blocker.kind.terminal_running": "终端运行中",
			"delete.modal.blocker.kind.session_activity": "会话活动",
			"delete.modal.blocker.kind.untracked_live_session": "未跟踪的活跃会话",
			"delete.modal.facts.targets": "目标归档会话",
			"delete.modal.facts.cascadeSubagents": "级联子代理",
			"delete.modal.facts.cascadeSides": "级联 side 会话",
			"delete.modal.facts.totalDelete": "将删除总数",
			"delete.modal.facts.reclaimable": "预计释放空间",
			"delete.modal.idleHint": "删除磁盘文件前，将先安全释放 {count} 个空闲会话的内存句柄。",
			"delete.modal.cascade.title": "级联删除",
			"delete.modal.cascade.body": "这些 subagent 与 side 会话在主会话删除后没有 UI 入口，将随主会话一并物理删除。",
			"delete.modal.rewind.title": "回溯分支需要确认",
			"delete.modal.rewind.body": "每条回溯子会话都可以保留为独立根（不修改其 JSONL 文件），或一并物理删除。",
			"delete.modal.rewind.groupLabel": "{name} 的处理方式",
			"delete.modal.rewind.keep": "保留为独立根",
			"delete.modal.rewind.keepHint": "不修改其 JSONL 文件",
			"delete.modal.rewind.delete": "一并物理删除",
			"delete.modal.rewind.deleteHint": "附带删除 {count} 个级联后代（{bytes}）",
			"delete.modal.rewind.notArchived": "未归档",
			"delete.modal.rewindIncomplete": "请先为每条回溯分支选择保留或删除。",
			"delete.modal.schedules.title": "关联定时任务",
			"delete.modal.schedules.body": "必选任务必须勾选确认后才能删除。可选任务为已结束或仅历史参与的任务，可以保留。",
			"delete.modal.schedules.requiredGroup": "必选确认",
			"delete.modal.schedules.optionalGroup": "可选任务",
			"delete.modal.schedules.status.active": "运行中",
			"delete.modal.schedules.status.paused": "已暂停",
			"delete.modal.schedules.status.ended": "已结束",
			"delete.modal.schedules.relation.direct": "直接指向",
			"delete.modal.schedules.relation.involved": "历史参与",
			"delete.modal.schedules.required": "必须勾选确认",
			"delete.modal.schedules.optional": "可选",
			"delete.modal.schedules.checkbox": "确认删除定时任务 {title}",
			"delete.modal.schedules.requiredSchedulesIncomplete": "请先勾选所有必选的定时任务。",
			"delete.modal.irreversible": "这将直接对会话目录执行物理 `rm -rf`，没有回收站，且不可恢复。",
			"contextMenu.unarchiveArchived": "取消归档",
			"contextMenu.deleteArchived": "永久删除归档会话",
			"contextMenu.deleted": "已删除 {count} 个会话，释放 {bytes}。",
			"contextMenu.failed": "删除归档会话失败",
			"contextMenu.workspaceSearch": "搜索此工作区的会话",
			"error.unauthorized": "浏览器会话尚未认证或已过期。请重新打开 `dsh web` 打印的令牌链接并刷新页面。",
			"error.forbidden": "请求被 DSH 的 Host/Origin 校验拒绝。如果通过非回环地址访问此部署，请将其加入 client-connection 的 trustedHosts。",
			"error.unsupported_backend": "当前存储后端不支持此操作。",
			"error.job_already_running": "已有升级任务正在运行，请等待完成或先取消。",
			"error.delete_in_progress": "已有删除操作正在进行，请等待完成后重试。",
			"error.attachment_cleanup_in_progress": "已有附件清理操作正在进行，请等待完成后重试。",
			"error.unreadable_sessions": "存在无法读取的会话。请先确认仍要继续清理。",
			"error.attachment_not_found": "一个或多个请求的附件不存在。",
			"error.invalid_request": "请求无效。",
			"error.session_not_found": "未找到指定会话。",
			"error.session_not_archived": "一个或多个请求的会话尚未归档。",
			"error.session_active": "一个或多个会话仍有正在运行的工作。请停止它们或重启宿主后重试。",
			"error.confirmation_required": "缺少必要的确认（回溯分支决定或必选定时任务）。请检查弹窗后重试。",
			"error.not_implemented": "该操作尚未实现。",
			"error.internal_error": "宿主报告了内部错误。",
			"error.http_error": "请求失败（HTTP {status}）。",
			"error.network_error": "无法连接到 DSH 宿主：{message}",
			"error.invalid_response": "宿主返回了无法识别的响应。",
			"search.title": "高级会话搜索",
			"search.description": "按中文词、英文标识或带引号的短语搜索已索引会话，并按工作区与事件范围筛选结果。",
			"search.unavailable.title": "搜索后端未生效",
			"search.unavailable.body": "dsh-session-manager/query 搜索后端未挂载为 ctx.sessionQuery。请重启或重新加载 dsh web 让插件查询后端生效。",
			"search.unavailable.reason": "原因：{reason}",
			"search.noWorkspace.title": "尚未开启任何工作区索引",
			"search.noWorkspace.body": "请先在下方「工作区索引管理」中为至少一个工作区开启索引后再搜索。",
			"search.form.label": "搜索已索引会话",
			"search.form.placeholder": "搜索词、标识符或“带引号的短语”",
			"search.form.submit": "搜索",
			"search.form.searching": "搜索中…",
			"search.form.clear": "清空",
			"search.form.workspace.label": "工作区",
			"search.form.workspace.all": "全部已开启工作区",
			"search.form.eventRange.label": "事件范围",
			"search.form.eventRange.messages": "消息",
			"search.form.eventRange.all": "全部已索引事件",
			"search.form.eventRange.tools": "工具调用",
			"search.form.matchesPerSession.label": "每会话命中条数",
			"search.hint": "输入查询词以搜索已索引会话。",
			"search.empty": "没有匹配的会话。",
			"search.summary.sessions": "命中 {count} 个会话",
			"search.summary.took": "耗时 {ms} ms",
			"search.summary.tokens": "分词预览",
			"search.error": "搜索失败：{message}",
			"search.staleCursor.title": "搜索游标已失效",
			"search.staleCursor.body": "索引在查看期间发生变化，请重新搜索以刷新结果。",
			"search.staleCursor.action": "重新搜索",
			"search.badge.hits": "{count} 条命中",
			"search.badge.match.title": "标题命中",
			"search.badge.match.body": "正文命中",
			"search.badge.match.both": "标题与正文",
			"search.badge.liveOverlay": "实时未落盘",
			"search.bestMatch": "最佳命中",
			"search.openSession": "打开会话",
			"search.openSessionUnavailable": "宿主会话导航不可用",
			"search.expandHits": "展开全部命中 ({count})",
			"search.collapseHits": "收起命中",
			"search.hit.seq": "#{seq}",
			"search.surface.current": "当前",
			"search.surface.shadowed": "被覆盖",
			"search.surface.log-only": "仅日志",
			"search.events.loading": "正在加载命中…",
			"search.events.empty": "没有逐条命中。",
			"search.events.error": "加载命中失败：{message}",
			"search.loadMoreSessions": "加载更多会话",
			"search.loadMoreEvents": "加载更多命中",
			"search.workspace.ungrouped": "未归组会话",
			"search.workspace.ungroupedDescription": "不属于任何已注册工作区的会话",
			"search.workspace.includeToolResult": "索引工具返回内容",
			"search.stats.dbSize": "索引库占用",
			"search.stats.logicalSize": "有效索引估算",
			"search.stats.reclaimable": "可回收空间",
			"search.stats.compact": "整理压缩",
			"search.stats.compacting": "压缩中…",
			"search.tasks.phase.queued": "排队中",
			"search.tasks.phase.scanning": "扫描中",
			"search.tasks.phase.indexing": "索引中",
			"search.tasks.phase.compacting": "压缩中",
			"search.tasks.phase.completed": "已完成",
			"search.tasks.phase.cancelled": "已取消",
			"search.tasks.phase.failed": "失败",
			"search.tasks.cancel": "取消任务",
			"searchIndex.title": "工作区索引管理",
			"searchIndex.description": "按工作区开启或关闭全文索引，调整索引选项，并重建或清空已索引数据。",
			"searchIndex.refresh": "刷新索引状态",
			"searchIndex.loading": "正在加载索引状态…",
			"searchIndex.loadError": "加载索引状态失败：{message}",
			"searchIndex.metric.enabledWorkspaces": "已开启工作区",
			"searchIndex.metric.indexedSessions": "已索引会话",
			"searchIndex.status.enabled": "已启用",
			"searchIndex.status.disabled": "未启用",
			"searchIndex.status.indexing": "索引中 {completed}/{total}",
			"searchIndex.status.error": "异常",
			"searchIndex.stat.sessions": "{indexed}/{total} 会话",
			"searchIndex.stat.logicalSize": "逻辑体积 {size}",
			"searchIndex.stat.lastIndexed": "上次索引 {time}",
			"searchIndex.badge.needsTokenizerRebuild": "需重建分词索引",
			"searchIndex.action.enable": "开启索引",
			"searchIndex.action.disable": "关闭索引",
			"searchIndex.action.rebuild": "重建索引",
			"searchIndex.action.clear": "清空索引",
			"searchIndex.action.cancel": "取消",
			"searchIndex.error": "索引操作失败：{message}",
			"searchIndex.lastError": "上次错误：{message}",
			"error.search_engine_unavailable": "搜索索引后端不可用。请重启 dsh web 以加载 dsh-session-manager/query。",
			"error.invalid_query": "搜索查询无效。请检查引号与语法后重试。",
			"error.stale_cursor": "索引已变化，搜索游标失效。请重新搜索。",
			"error.workspace_not_found": "未找到指定的工作区。",
			"error.workspace_index_disabled": "该工作区的搜索索引未开启。请先在「工作区索引管理」中开启索引。",
			"error.task_not_found": "未找到指定的后台任务，它可能已完成或已取消。",
			"error.worker_degraded": "后台索引 Worker 处于降级状态，请检查错误后重试。",
			"panel.summary.totalSize": "总占用 {bytes}",
			"panel.summary.reclaimable": "可释放 {bytes}",
			"panel.summary.runningTask": "运行中任务：{task}",
			"panel.summary.idleTask": "当前无后台任务",
			"panel.closeDialog": "关闭对话框",
			"panel.sort.sizeDesc": "按大小降序",
			"panel.sort.ariaLabel": "列表排序",
			"panel.sort.sizeAsc": "按大小升序",
			"panel.sort.createdDesc": "按创建时间降序",
			"panel.sort.createdAsc": "按创建时间升序",
			"panel.sort.modifiedDesc": "按修改时间降序",
			"panel.sort.modifiedAsc": "按修改时间升序",
			"panel.sort.filesDesc": "按旧代文件数降序",
			"panel.sort.filesAsc": "按旧代文件数升序",
			"panel.sort.titleAsc": "按标题升序",
			"panel.sort.titleDesc": "按标题降序",
			"panel.retryScan": "重试扫描",
			"panel.retryFailed": "重试失败项",
			"panel.resetFilters": "重置筛选",
			"panel.durationMs": "{ms} 毫秒",
			"list.col.session": "会话",
			"list.col.version": "格式",
			"list.col.size": "大小",
			"list.col.time": "创建时间",
			"list.col.files": "旧代文件",
			"list.col.reclaimable": "可释放",
			"list.col.action": "操作",
			"list.col.createdAt": "创建时间",
			"list.col.attachment": "附件",
			"list.col.type": "类型",
			"filter.all": "全部",
			"filter.activeOnly": "仅活跃",
			"filter.archivedOnly": "仅归档",
			"filter.searchPlaceholder": "按标题、ID 或路径筛选…",
			"selection.invertSelection": "反选",
			"selection.batchRegion": "批量操作",
			"upgrade.emptyTitle": "全部会话已是当前格式",
			"upgrade.emptyHiddenTitle": "筛选后没有待升级会话",
			"upgrade.loadingAria": "正在加载待升级会话",
			"upgrade.notifyDone": "已完成 {upgraded} 个会话的格式升级",
			"upgrade.taskSummary": "格式升级 {completed} / {total}",
			"oldGen.emptyTitle": "未发现历史旧代文件",
			"oldGen.emptyHiddenTitle": "筛选后没有含旧代文件的会话",
			"oldGen.loadingAria": "正在加载旧代文件列表",
			"oldGen.notifyDone": "已清理 {files} 个旧代文件，释放 {bytes}",
			"oldGen.modal.cancelLabel": "保留旧代文件",
			"oldGen.modal.confirmLabel": "清理 {files} 个旧代文件",
			"archive.emptyTitle": "没有归档会话",
			"archive.emptyFilteredTitle": "筛选后没有匹配的归档会话",
			"archive.loadingAria": "正在加载归档会话",
			"archive.notifyDone": "已永久删除 {count} 个归档会话，释放 {bytes}",
			"archive.unarchive": "取消归档",
			"archive.unarchiveOneLabel": "取消归档会话 {title}",
			"archive.unarchiveSelected": "取消归档所选（{count}）",
			"archive.unarchiving": "正在取消归档…",
			"archive.notifyUnarchived": "已取消归档 {count} 个会话",
			"archive.notifyUnarchivedPartial": "已取消归档 {unarchived} 个会话，{failed} 个失败",
			"archive.notifyUnarchivedSkipped": "已跳过 {skipped} 个不再处于归档状态的会话",
			"archive.unarchiveFailed": "取消归档失败：{error}",
			"deleteModal.l1.title": "永久删除 {count} 个归档会话及级联项",
			"deleteModal.l2.title": "永久删除该归档会话",
			"deleteModal.l1.countdown": "永久删除（{seconds}）",
			"deleteModal.l1.countdownReady": "倒计时已结束，现在可以确认永久删除。",
			"deleteModal.l1.irreversible": "此操作不可撤销，会话文件与已勾选依赖将从磁盘永久清除。",
			"deleteModal.l1.confirmAction": "永久删除（{count}）",
			"deleteModal.l2.confirmAction": "永久删除会话",
			"deleteModal.l2.safeBoundary": "未检测到子代理、Side、Rewind 或定时任务级联，仅移除此归档会话目录。",
			"deleteModal.cancelLabel": "保留会话",
			"deleteModal.reinspect": "重新检查",
			"attachments.kind.imageShort": "图片",
			"attachments.kind.fileShort": "文件",
			"attachments.emptyTitle": "未发现孤立附件",
			"attachments.emptyFilteredTitle": "筛选后没有匹配的附件",
			"attachments.loadingAria": "正在加载未引用附件",
			"attachments.notifyDone": "已清理 {count} 个未引用附件，释放 {bytes}",
			"attachments.protected.toggle": "保护期内跳过项（{count}）",
			"attachments.protected.heading": "处于保护窗口内的未引用附件将在本次清理中跳过，防止误删草稿。",
			"attachments.modal.cancelLabel": "保留附件",
			"attachments.modal.confirmLabel": "清理 {count} 个附件",
			"attachments.lightbox.closeLabel": "关闭大图预览",
			"search.syntaxHelp.toggle": "语法帮助",
			"search.syntaxHelp.title": "搜索语法说明",
			"search.syntaxHelp.phrase": "\"精确短语\" —— 按原顺序匹配词组",
			"search.syntaxHelp.boolean": "AND / OR —— 组合或并列多个关键词",
			"search.syntaxHelp.exclude": "-关键词 —— 排除包含该词的结果",
			"search.syntaxHelp.field": "字段前缀 —— 支持 workspace:、type:、session:、title:",
			"search.syntaxError.unknownField": "未知字段前缀“{field}:”，请查看语法帮助确认支持的字段。",
			"search.syntaxError.unclosedQuote": "引号未闭合，请补全双引号或查看语法帮助。",
			"search.syntaxError.openHelp": "查看语法帮助",
			"search.chip.remove": "移除条件 {label}",
			"search.chip.workspace": "工作区：{value}",
			"search.chip.range": "范围：{value}",
			"search.shortcutHint": "按 / 聚焦搜索，Esc 清空",
			"search.emptyGuideTitle": "输入关键词检索已索引会话",
			"search.emptyNoHitsTitle": "未找到匹配的会话结果",
			"search.loadingAria": "正在搜索已索引会话",
			"search.indexLoadingAria": "正在加载工作区索引状态",
			"searchIndex.notifyRebuilt": "已开始重建 {workspace} 的索引",
			"searchIndex.notifyCleared": "已清空 {workspace} 的索引",
			"searchIndex.notifyUpdated": "已更新 {workspace} 的索引配置",
			"searchIndex.notifyDisabled": "已关闭并清空「{title}」的索引。",
			"searchIndex.notifyCompacted": "已开始整理压缩索引",
			"searchIndex.selectAllLabel": "全选工作区",
			"searchIndex.selectWorkspace": "选择工作区「{title}」",
			"searchIndex.batchRegion": "工作区索引批量操作",
			"searchIndex.batch.selectedCount": "已选 {count} 个工作区",
			"searchIndex.batch.enable": "批量开启索引",
			"searchIndex.batch.disable": "批量关闭并清空",
			"searchIndex.batch.rebuild": "批量重建",
			"searchIndex.batch.clear": "批量清空",
			"searchIndex.batch.cancel": "批量取消",
			"searchIndex.batch.notifyDone": "已处理 {count} 个工作区。",
			"searchIndex.batch.notifyPartial": "已处理 {succeeded} 个工作区，{failed} 个失败。",
			"search.tools.title": "模型会话搜索工具",
			"search.tools.description": "管理模型可调用的只读会话搜索工具。变更在下次模型请求生效，关闭时模型完全不可见。",
			"search.tools.enabled": "启用模型会话搜索工具",
			"search.tools.enabledHint": "默认关闭；开启后模型可调用只读会话搜索工具。",
			"search.tools.onlyIndexed": "仅对已开启索引的工作区启用",
			"search.tools.onlyIndexedHint": "开启后，未开启索引的工作区不会向模型暴露搜索工具。",
			"search.tools.onlyIndexedOffHint": "未开启索引的工作区中，模型仍可检索当前会话历史；跨会话搜索会返回提示且不会扫描磁盘。",
			"search.tools.allowCurrentSession": "未索引工作区允许搜索当前会话",
			"search.tools.allowCurrentSessionHint": "开启后，未索引工作区的模型仍可检索当前会话历史；跨会话搜索仍会被拒绝。",
			"search.tools.allowCurrentSessionOffHint": "当前已对全部工作区开放完整工具，所有工作区始终允许搜索当前会话，此项仅在开启“仅对已开启索引的工作区启用”时生效。",
			"search.tools.allowCrossDefault": "默认允许跨工作区搜索工具",
			"search.tools.allowCrossDefaultHint": "可按工作区或单会话覆盖此默认策略。",
			"search.tools.status.enabled": "已启用",
			"search.tools.status.disabled": "已关闭",
			"search.tools.integration.linked": "已由外部插件接管",
			"search.tools.integration.standalone": "独立面板模式",
			"search.tools.refresh": "刷新工具策略",
			"search.tools.loadingAria": "正在加载模型搜索工具策略",
			"search.tools.loadError": "无法读取模型搜索工具策略：{message}",
			"search.tools.loadErrorHint": "搜索与工作区索引功能不受影响；稍后可点击重试。",
			"search.tools.saveError": "保存模型搜索工具策略失败：{message}",
			"search.tools.saving": "保存中…",
			"search.tools.exposureSummary": "活跃 Agent {active} 个：基础工具可见 {base} 个，仅当前会话 {currentSessionOnly} 个，跨区工具可见 {cross} 个，隐藏 {hidden} 个",
			"search.tools.exposure.activeAgents": "活跃 Agent",
			"search.tools.exposure.baseVisible": "基础工具可见",
			"search.tools.exposure.currentSessionOnly": "仅当前会话",
			"search.tools.exposure.crossVisible": "跨区工具可见",
			"search.tools.exposure.hidden": "隐藏",
			"search.workspace.toolDisabled": "允许模型使用搜索工具",
			"search.workspace.toolDisabledHint": "取消勾选将强制禁用该工作区的全部模型搜索工具",
			"search.workspace.allowCrossRead": "允许被跨区搜索",
			"search.workspace.allowCrossReadHint": "取消勾选可保护敏感仓库不被其他工作区读取",
			"search.workspace.crossMode.label": "跨区搜索能力",
			"search.workspace.crossMode.inherit": "继承全局",
			"search.workspace.crossMode.enabled": "允许",
			"search.workspace.crossMode.disabled": "禁止",
			"search.workspace.currentSessionMode.label": "当前会话搜索",
			"search.workspace.currentSessionMode.inherit": "继承全局",
			"search.workspace.currentSessionMode.enabled": "允许",
			"search.workspace.currentSessionMode.disabled": "禁止",
			"search.workspace.currentSessionMode.fullToolsHint": "该工作区已启用完整工作区搜索，始终允许搜索当前会话，此项无效",
			"search.workspace.currentSessionMode.toolsDisabledHint": "该工作区已禁用全部模型搜索工具，当前会话搜索也不可用",
			"search.sessionPanel.title": "模型会话搜索",
			"search.sessionPanel.crossMode.label": "跨工作区搜索覆盖",
			"search.sessionPanel.crossMode.inherit": "继承工作区设置",
			"search.sessionPanel.crossMode.enabled": "强制开启",
			"search.sessionPanel.crossMode.disabled": "强制关闭",
			"search.sessionPanel.crossMode.unavailable": "仅当前会话模式下不可开启跨工作区搜索",
			"search.sessionPanel.effective.hidden": "基础工具不可见（总开关未开启或当前工作区已禁用工具）",
			"search.sessionPanel.effective.currentSessionOnly": "仅当前会话历史检索（未开启跨工作区搜索）",
			"search.sessionPanel.effective.baseOnly": "基础工具可见，跨区未开启",
			"search.sessionPanel.effective.crossEnabled": "基础工具可见，跨区已开启",
			"search.sessionPanel.effective.notIndexed": "当前工作区未开启索引，跨会话搜索将返回提示",
			"search.sessionPanel.saveError": "保存会话工具策略失败：{message}",
			"tasks.title": "后台任务",
			"tasks.retry": "重试",
			"tasks.jumpToTab": "前往查看",
			"tasks.dismiss": "关闭",
			"tasks.actionError": "后台任务操作失败：{message}",
			"tasks.domain.searchIndex": "索引",
			"tasks.domain.upgrade": "格式升级",
			"tasks.domain.attachments": "附件",
			"tasks.domain.oldGenerations": "旧代",
			"tasks.domain.archiveDelete": "归档删除",
			"tasks.domain.rollback": "回滚",
			"tasks.kind.search_incremental": "更新索引",
			"tasks.kind.search_rebuild": "重建索引",
			"tasks.kind.search_session_reindex": "重建会话索引",
			"tasks.kind.search_clear": "清空工作区索引",
			"tasks.kind.search_compact": "整理压缩索引",
			"tasks.kind.upgrade_run": "格式升级",
			"tasks.kind.attachments_scan": "扫描未引用附件",
			"tasks.kind.attachments_clean": "清理未引用附件",
			"tasks.kind.oldgen_scan": "扫描旧代文件",
			"tasks.kind.oldgen_clean": "清理旧代文件",
			"tasks.kind.archive_delete": "永久删除归档会话",
			"tasks.kind.rollback_execute": "执行回滚",
			"tasks.phase.queued": "排队中",
			"tasks.phase.running": "运行中",
			"tasks.phase.cancelling": "取消中",
			"tasks.phase.completed": "已完成",
			"tasks.phase.cancelled": "已取消",
			"tasks.phase.failed": "失败",
			"tasks.stage.queued": "等待执行",
			"tasks.stage.running": "处理中",
			"tasks.stage.cancelling": "正在取消…",
			"tasks.stage.enumerating": "枚举附件中",
			"tasks.stage.scanning_refs": "扫描引用中",
			"tasks.stage.classifying": "分类附件中",
			"tasks.stage.listing": "列出会话中",
			"tasks.stage.deleting": "删除中",
			"tasks.stage.scanning": "扫描中",
			"tasks.stage.indexing": "索引中",
			"tasks.stage.compacting": "压缩中",
			"tasks.stage.completed": "已完成",
			"tasks.stage.cancelled": "已取消",
			"tasks.stage.failed": "失败",
			"tasks.summary.running": "运行中 {count} 项（{task}）",
			"tasks.summary.indeterminate": "处理中…",
			"tasks.summary.queued": "排队 {count}",
			"tasks.fold.more": "另有 {count} 个任务运行/排队中 · 展开查看",
			"tasks.fold.less": "收起其余 {count} 个任务",
			"tasks.failed.title": "后台任务失败：{task}",
			"tasks.failed.unknownError": "任务未返回错误信息。",
			"tasks.alert.error": "后台任务异常",
			"tasks.alert.warn": "后台任务警告",
			"attachments.scan.cachedAt": "上次扫描 {time}",
			"attachments.scanningBackground": "正在后台扫描附件…",
			"oldGen.scan.cachedAt": "上次扫描 {time}",
			"oldGen.scanningBackground": "正在后台扫描旧代文件…",
			"session.idLabel": "会话 ID",
			"session.showDetails": "展开 {name} 的详情",
			"session.hideDetails": "收起 {name} 的详情",
			"rollback.action.label": "撤回",
			"rollback.action.tooltip": "撤回此条消息及后续内容并回到输入框编辑",
			"rollback.action.disabled.running": "会话正在运行，停止后才可撤回",
			"rollback.modal.title": "确认撤回此消息？",
			"rollback.modal.titleFirstReset": "确认撤回首条消息并重置为新会话？",
			"rollback.modal.subtitle": "会话：{title}",
			"rollback.modal.loading": "正在检查撤回范围与关联会话…",
			"rollback.modal.loadError": "检查撤回范围失败：{message}",
			"rollback.modal.recheck": "重新检查",
			"rollback.modal.confirm": "确认撤回",
			"rollback.modal.confirming": "正在撤回…",
			"rollback.modal.cancel": "取消",
			"rollback.modal.irreversible": "此操作将原地截断会话日志，被撤回的消息与级联子会话无法恢复。",
			"rollback.modal.messageLabel": "将被撤回并回填到输入框的消息",
			"rollback.modal.emptyText": "（该消息无纯文本内容）",
			"rollback.modal.statsSummary": "将移除 {turns} 轮对话、{messages} 条消息（共 {events} 条事件）。",
			"rollback.modal.firstResetNotice": "撤回第 1 条用户消息将清空全部事件并作为全新空白会话重新打开（已保存的会话级设置会保留）。",
			"rollback.modal.inheritedNotice": "该消息位于继承的历史记录中。撤回仅改写当前分支会话的继承边界，不会影响源会话。",
			"rollback.modal.upgradeNotice": "该会话为旧版 JSONL 格式，撤回前会自动升级为 v4 格式。",
			"rollback.modal.workspaceFilesWarning": "注意：撤回仅回滚会话上下文、Goal 与 Timeline，不会撤销 AI 对工作区本地文件的修改。",
			"rollback.modal.attachmentsNotice": "该消息包含图片或文件附件，撤回后仅会将纯文本回填到输入框，附件需手动重新添加。",
			"rollback.modal.deletedSubagentsTitle": "将被永久删除的后建子代理（{count}）",
			"rollback.modal.deletedSideTitle": "将被永久删除的后建 Side 会话（{count}）",
			"rollback.modal.preservedSubagentsTitle": "将保留的先前子代理（{count}）",
			"rollback.modal.preservedSubagentsHint": "这些子代理创建于撤回点之前，将继续归属当前会话；它们各自的内部对话日志不会被回滚。",
			"rollback.modal.preservedDerivedTitle": "独立保留的分支/Rewind 会话（{count}）",
			"rollback.modal.schedulesTitle": "绑定到此会话的活跃定时任务（{count}）",
			"rollback.modal.schedulesHint": "定时任务不受撤回影响，仍会按原计划继续触发。",
			"rollback.modal.blockersTitle": "存在阻塞项，请先停止后再试",
			"rollback.modal.blockersHint": "撤回不会自动强杀运行中的任务；请手动停止下列活动后点击「重新检查」。",
			"rollback.modal.untrackedHint": "检测到插件加载前已打开的活跃会话句柄，请重启 DSH 服务后再执行撤回。",
			"rollback.modal.executeError": "撤回失败：{message}",
			"rollback.modal.planStaleError": "会话在预览后发生了变化，请点击「重新检查」刷新撤回范围。",
			"rollback.modal.fallbackTitle": "撤回已完成，但写入输入框草稿失败",
			"rollback.modal.fallbackHint": "会话日志已成功截断，但由于浏览器存储受限未能自动填入输入框。请先保存下方文本，再点击刷新页面加载最新会话。",
			"rollback.modal.reloadNow": "立即刷新页面",
			"rollback.modal.warningsTitle": "非致命警告"
		};
		// lib/types/client/locale/index.js
		/** Dictionary namespace owned by this plugin. */
		const NS = "sessionManager";
		function interpolate(template, params) {
			if (params === void 0) return template;
			return template.replace(/\{(\w+)\}/g, (match, name) => name in params ? String(params[name]) : match);
		}
		/** Build a standalone translator over a flat dictionary (used outside the slot renderer). */
		function createTranslator(dictionary) {
			return (key, params) => interpolate(dictionary[key] ?? key, params);
		}
		const fallbackTranslator = createTranslator(en);
		/**
		* Widen the framework-injected typed seat to {@link Translator}.
		* Falls back to the English dictionary when a component is rendered directly
		* (tests, standalone previews) without the slot renderer's locale seat.
		*/
		function toTranslator(t) {
			if (t === void 0) return fallbackTranslator;
			return (key, params) => t(key, params);
		}
		// lib/types/client/ui/PortalContext.js
		const PortalComponentContext = (0, react.createContext)(null);
		/**
		* Supplies the host document portal to nested modals so they can mount above
		* host chrome with working pointer events and top-inset clearance.
		*/
		function PortalProvider({ useDocumentPortal, children }) {
			const portalComponent = useDocumentPortal ? useDocumentPortal() : null;
			return (0, react_jsx_runtime.jsx)(PortalComponentContext.Provider, {
				value: portalComponent,
				children
			});
		}
		/** Read the portal component supplied by the nearest {@link PortalProvider}. */
		function useDocumentPortalComponent() {
			return (0, react.useContext)(PortalComponentContext);
		}
		// lib/types/client/ui/Badge.js
		/**
		* Small status dot rendered before badge or row text.
		*
		* Decorative only: the adjacent text (or the row's accessible name) carries
		* the meaning, so the dot is hidden from assistive technology.
		*/
		function StateDot({ variant = "active", className, ...rest }) {
			const classes = [
				"dsm-dot",
				`dsm-dot--${variant}`,
				className
			].filter(Boolean).join(" ");
			return (0, react_jsx_runtime.jsx)("span", {
				className: classes,
				"aria-hidden": "true",
				...rest
			});
		}
		/**
		* Compact status or metadata pill. Use the semantic `variant` for tone and
		* the optional `dot` for live/health state; keep the label meaningful on its
		* own since the dot is decorative.
		*/
		function Badge({ variant = "neutral", dot, className, children, ...rest }) {
			const classes = [
				"dsm-badge",
				`dsm-badge--${variant}`,
				className
			].filter(Boolean).join(" ");
			return (0, react_jsx_runtime.jsxs)("span", {
				className: classes,
				...rest,
				children: [dot !== void 0 ? (0, react_jsx_runtime.jsx)(StateDot, { variant: dot }) : null, children]
			});
		}
		const badgeStyles = `
.dsm-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
  white-space: nowrap;
}

.dsm-badge--neutral {
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
}

.dsm-badge--outline {
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l4);
  color: var(--dsw-alias-label-tertiary);
}

.dsm-badge--info {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent);
  color: var(--dsw-alias-state-business-primary);
}

.dsm-badge--warn {
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 14%, transparent);
  color: color-mix(in srgb, var(--dsw-alias-state-warn-label) 45%, var(--dsw-alias-label-primary));
}

.dsm-badge--danger {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent);
  color: var(--dsw-alias-state-error-primary);
}

.dsm-badge--success {
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent);
  color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 65%, var(--dsw-alias-label-primary));
}

.dsm-dot {
  display: inline-block;
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
}

.dsm-dot--active {
  background: var(--dsw-alias-state-business-primary);
  animation: dsm-pulse 1.8s ease-in-out infinite;
}

.dsm-dot--warn {
  background: var(--dsw-alias-state-warn-primary);
}

.dsm-dot--success {
  background: var(--dsw-alias-state-success-primary);
}

.dsm-dot--danger {
  background: var(--dsw-alias-state-error-primary);
}

@keyframes dsm-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.4; }
}

@media (prefers-reduced-motion: reduce) {
  .dsm-dot--active {
    animation: none;
  }
}
`;
		// lib/types/client/ui/Icons.js
		function baseSvgProps(size, strokeWidth, viewBox, rest) {
			return {
				xmlns: "http://www.w3.org/2000/svg",
				width: size,
				height: size,
				viewBox,
				fill: "none",
				stroke: "currentColor",
				strokeWidth,
				"aria-hidden": true,
				...rest
			};
		}
		function IconRefresh({ size = 16, strokeWidth = 1.3, ...rest }) {
			return (0, react_jsx_runtime.jsxs)("svg", {
				...baseSvgProps(size, strokeWidth, "0 0 16 16", rest),
				children: [(0, react_jsx_runtime.jsx)("path", {
					vectorEffect: "non-scaling-stroke",
					d: "M14.5001 8C14.5 9.28552 14.1188 10.5422 13.4045 11.611C12.6903 12.6799 11.6752 13.5129 10.4875 14.0049C9.29982 14.4968 7.99295 14.6255 6.73212 14.3747C5.4713 14.124 4.31314 13.505 3.4041 12.596C2.49514 11.687 1.87614 10.5288 1.62537 9.26798C1.37459 8.00716 1.50331 6.70028 1.99525 5.51261C2.48719 4.32494 3.32025 3.30981 4.3891 2.59557C5.45795 1.88134 6.71458 1.50008 8.0001 1.5C9.9001 1.5 11.7001 2.3 13.0001 3.6L14.5001 5.1",
					stroke: "currentColor"
				}), (0, react_jsx_runtime.jsx)("path", {
					vectorEffect: "non-scaling-stroke",
					d: "M14.4999 1.5V5.1H10.8999",
					stroke: "currentColor"
				})]
			});
		}
		function IconTrash({ size = 16, strokeWidth = 1.3, ...rest }) {
			return (0, react_jsx_runtime.jsxs)("svg", {
				...baseSvgProps(size, strokeWidth, "0 0 16 16", rest),
				children: [
					(0, react_jsx_runtime.jsx)("path", {
						vectorEffect: "non-scaling-stroke",
						d: "M1.28149 3.88831H14.7187",
						stroke: "currentColor"
					}),
					(0, react_jsx_runtime.jsx)("path", {
						vectorEffect: "non-scaling-stroke",
						d: "M5.41602 3.88833V2.47962C5.41602 2.29282 5.52492 2.11366 5.71876 1.98157C5.9126 1.84948 6.17551 1.77527 6.44964 1.77527H9.55053C9.82466 1.77527 10.0876 1.84948 10.2814 1.98157C10.4753 2.11366 10.5842 2.29282 10.5842 2.47962V3.88833",
						stroke: "currentColor"
					}),
					(0, react_jsx_runtime.jsx)("path", {
						vectorEffect: "non-scaling-stroke",
						d: "M2.57349 3.88831L3.19366 13.2943C3.21937 13.5502 3.33952 13.7872 3.53065 13.9593C3.72178 14.1313 3.97016 14.2259 4.22729 14.2246H11.7728C12.0299 14.2259 12.2783 14.1313 12.4694 13.9593C12.6605 13.7872 12.7807 13.5502 12.8064 13.2943L13.4266 3.88831",
						stroke: "currentColor"
					}),
					(0, react_jsx_runtime.jsx)("path", {
						vectorEffect: "non-scaling-stroke",
						d: "M6.44946 6.98926V11.1238",
						stroke: "currentColor"
					}),
					(0, react_jsx_runtime.jsx)("path", {
						vectorEffect: "non-scaling-stroke",
						d: "M9.55054 6.98926V11.1238",
						stroke: "currentColor"
					})
				]
			});
		}
		function IconWarningTriangle({ size = 16, strokeWidth = 1.3, ...rest }) {
			return (0, react_jsx_runtime.jsxs)("svg", {
				...baseSvgProps(size, strokeWidth, "0 0 16 16", {
					strokeLinecap: "round",
					strokeLinejoin: "round",
					...rest
				}),
				children: [(0, react_jsx_runtime.jsx)("path", {
					vectorEffect: "non-scaling-stroke",
					d: "M6.87 2.6a1.33 1.33 0 0 1 2.26 0l5.34 9.33A1.33 1.33 0 0 1 13.33 14H2.67a1.33 1.33 0 0 1-1.14-2.07Z",
					stroke: "currentColor"
				}), (0, react_jsx_runtime.jsx)("path", {
					vectorEffect: "non-scaling-stroke",
					d: "M8 6v3m0 2.33h.01",
					stroke: "currentColor"
				})]
			});
		}
		function IconWarning({ size = 16, strokeWidth = 1.3, ...rest }) {
			return (0, react_jsx_runtime.jsxs)("svg", {
				...baseSvgProps(size, strokeWidth, "0 0 16 16", rest),
				children: [
					(0, react_jsx_runtime.jsx)("path", {
						vectorEffect: "non-scaling-stroke",
						d: "M8 14.5C11.5899 14.5 14.5 11.5899 14.5 8C14.5 4.41015 11.5899 1.5 8 1.5C4.41015 1.5 1.5 4.41015 1.5 8C1.5 11.5899 4.41015 14.5 8 14.5Z",
						stroke: "currentColor"
					}),
					(0, react_jsx_runtime.jsx)("path", {
						vectorEffect: "non-scaling-stroke",
						d: "M8 4.29199V9.79199",
						stroke: "currentColor"
					}),
					(0, react_jsx_runtime.jsx)("path", {
						vectorEffect: "non-scaling-stroke",
						d: "M8 10.708V11.708",
						stroke: "currentColor"
					})
				]
			});
		}
		function IconInfo({ size = 16, strokeWidth = 1.3, ...rest }) {
			return (0, react_jsx_runtime.jsxs)("svg", {
				...baseSvgProps(size, strokeWidth, "0 0 16 16", rest),
				children: [(0, react_jsx_runtime.jsx)("circle", {
					vectorEffect: "non-scaling-stroke",
					cx: "8",
					cy: "8",
					r: "6.5",
					stroke: "currentColor"
				}), (0, react_jsx_runtime.jsx)("path", {
					vectorEffect: "non-scaling-stroke",
					d: "M8 7V11M8 4.5V5.5",
					stroke: "currentColor"
				})]
			});
		}
		function IconClose({ size = 16, strokeWidth = 1.3, ...rest }) {
			return (0, react_jsx_runtime.jsxs)("svg", {
				...baseSvgProps(size, strokeWidth, "0 0 16 16", rest),
				children: [(0, react_jsx_runtime.jsx)("path", {
					vectorEffect: "non-scaling-stroke",
					d: "M2.5 2.5L13.5 13.5",
					stroke: "currentColor"
				}), (0, react_jsx_runtime.jsx)("path", {
					vectorEffect: "non-scaling-stroke",
					d: "M13.5 2.5L2.5 13.5",
					stroke: "currentColor"
				})]
			});
		}
		function IconCheck({ size = 16, strokeWidth = 1.3, ...rest }) {
			return (0, react_jsx_runtime.jsx)("svg", {
				...baseSvgProps(size, strokeWidth, "0 0 16 16", rest),
				children: (0, react_jsx_runtime.jsx)("path", {
					vectorEffect: "non-scaling-stroke",
					d: "M2.25 8.5L5.49732 11.7473C5.90519 12.1552 6.57263 12.1344 6.95426 11.7018L13.75 4",
					stroke: "currentColor"
				})
			});
		}
		function IconCheckCircle({ size = 16, strokeWidth = 1.3, ...rest }) {
			return (0, react_jsx_runtime.jsxs)("svg", {
				...baseSvgProps(size, strokeWidth, "0 0 16 16", rest),
				children: [(0, react_jsx_runtime.jsx)("circle", {
					vectorEffect: "non-scaling-stroke",
					cx: "8",
					cy: "8",
					r: "6.5",
					stroke: "currentColor"
				}), (0, react_jsx_runtime.jsx)("path", {
					vectorEffect: "non-scaling-stroke",
					d: "M4.5 8L7 10.5L11.5 6",
					stroke: "currentColor",
					strokeLinejoin: "round"
				})]
			});
		}
		function IconChevronDown({ size = 16, strokeWidth = 1.3, ...rest }) {
			return (0, react_jsx_runtime.jsx)("svg", {
				...baseSvgProps(size, strokeWidth, "1 1 14 14", rest),
				children: (0, react_jsx_runtime.jsx)("path", {
					vectorEffect: "non-scaling-stroke",
					d: "M4 6L7.29289 9.29289C7.68342 9.68342 8.31658 9.68342 8.70711 9.29289L12 6",
					stroke: "currentColor"
				})
			});
		}
		function IconChevronUp({ size = 16, strokeWidth = 1.3, ...rest }) {
			return (0, react_jsx_runtime.jsx)("svg", {
				...baseSvgProps(size, strokeWidth, "1 1 14 14", rest),
				children: (0, react_jsx_runtime.jsx)("path", {
					vectorEffect: "non-scaling-stroke",
					d: "M12 10L8.70711 6.70711C8.31658 6.31658 7.68342 6.31658 7.29289 6.70711L4 10",
					stroke: "currentColor"
				})
			});
		}
		function IconSearch({ size = 16, strokeWidth = 1.3, ...rest }) {
			return (0, react_jsx_runtime.jsxs)("svg", {
				...baseSvgProps(size, strokeWidth, "0 0 16 16", rest),
				children: [(0, react_jsx_runtime.jsx)("path", {
					vectorEffect: "non-scaling-stroke",
					d: "M6.58727 11.8586C9.55061 11.8586 11.9529 9.45637 11.9529 6.49304C11.9529 3.5297 9.55061 1.12744 6.58727 1.12744C3.62394 1.12744 1.22168 3.5297 1.22168 6.49304C1.22168 9.45637 3.62394 11.8586 6.58727 11.8586Z",
					stroke: "currentColor"
				}), (0, react_jsx_runtime.jsx)("path", {
					vectorEffect: "non-scaling-stroke",
					d: "M10.2991 10.3933L14.7783 14.8725",
					stroke: "currentColor"
				})]
			});
		}
		function IconArchive({ size = 16, strokeWidth = 1.3, ...rest }) {
			return (0, react_jsx_runtime.jsxs)("svg", {
				...baseSvgProps(size, strokeWidth, "0 0 16 16", rest),
				children: [
					(0, react_jsx_runtime.jsx)("path", {
						vectorEffect: "non-scaling-stroke",
						d: "M13.5 2.5H2.5C1.94772 2.5 1.5 2.94772 1.5 3.5V4.5C1.5 5.05228 1.94772 5.5 2.5 5.5H13.5C14.0523 5.5 14.5 5.05228 14.5 4.5V3.5C14.5 2.94772 14.0523 2.5 13.5 2.5Z",
						stroke: "currentColor"
					}),
					(0, react_jsx_runtime.jsx)("path", {
						vectorEffect: "non-scaling-stroke",
						d: "M2.5 5.5V13.5C2.5 13.7652 2.60536 14.0196 2.79289 14.2071C2.98043 14.3946 3.23478 14.5 3.5 14.5H12.5C12.7652 14.5 13.0196 14.3946 13.2071 14.2071C13.3946 14.0196 13.5 13.7652 13.5 13.5V5.5",
						stroke: "currentColor"
					}),
					(0, react_jsx_runtime.jsx)("path", {
						vectorEffect: "non-scaling-stroke",
						d: "M6.5 9.5H9.5",
						stroke: "currentColor"
					})
				]
			});
		}
		function IconUnarchive({ size = 16, strokeWidth = 1.3, ...rest }) {
			return (0, react_jsx_runtime.jsxs)("svg", {
				...baseSvgProps(size, strokeWidth, "0 0 16 16", rest),
				children: [
					(0, react_jsx_runtime.jsx)("path", {
						vectorEffect: "non-scaling-stroke",
						d: "M13.5 2.5H2.5C1.94772 2.5 1.5 2.94772 1.5 3.5V4.5C1.5 5.05228 1.94772 5.5 2.5 5.5H13.5C14.0523 5.5 14.5 5.05228 14.5 4.5V3.5C14.5 2.94772 14.0523 2.5 13.5 2.5Z",
						stroke: "currentColor"
					}),
					(0, react_jsx_runtime.jsx)("path", {
						vectorEffect: "non-scaling-stroke",
						d: "M2.5 5.5V13.5C2.5 13.7652 2.60536 14.0196 2.79289 14.2071C2.98043 14.3946 3.23478 14.5 3.5 14.5H12.5C12.7652 14.5 13.0196 14.3946 13.2071 14.2071C13.3946 14.0196 13.5 13.7652 13.5 13.5V5.5",
						stroke: "currentColor"
					}),
					(0, react_jsx_runtime.jsx)("path", {
						vectorEffect: "non-scaling-stroke",
						d: "M8 12.2V7.6",
						stroke: "currentColor"
					}),
					(0, react_jsx_runtime.jsx)("path", {
						vectorEffect: "non-scaling-stroke",
						d: "M5.8 9.6L8 7.4L10.2 9.6",
						stroke: "currentColor",
						strokeLinejoin: "round"
					})
				]
			});
		}
		function IconRollback({ size = 16, strokeWidth = 1.3, ...rest }) {
			return (0, react_jsx_runtime.jsxs)("svg", {
				...baseSvgProps(size, strokeWidth, "0 0 16 16", {
					strokeLinecap: "round",
					strokeLinejoin: "round",
					...rest
				}),
				children: [(0, react_jsx_runtime.jsx)("path", {
					vectorEffect: "non-scaling-stroke",
					d: "M5.5 2.5L2 6L5.5 9.5",
					stroke: "currentColor"
				}), (0, react_jsx_runtime.jsx)("path", {
					vectorEffect: "non-scaling-stroke",
					d: "M2 6H9.5C11.9853 6 14 8.01472 14 10.5C14 12.9853 11.9853 15 9.5 15H6",
					stroke: "currentColor"
				})]
			});
		}
		// lib/types/client/ui/Banner.js
		function defaultBannerIcon(variant) {
			switch (variant) {
				case "error": return (0, react_jsx_runtime.jsx)(IconWarning, {});
				case "warn": return (0, react_jsx_runtime.jsx)(IconWarningTriangle, {});
				case "success": return (0, react_jsx_runtime.jsx)(IconCheckCircle, {});
				default: return (0, react_jsx_runtime.jsx)(IconInfo, {});
			}
		}
		/**
		* Inline message block with a variant icon, title, optional description and
		* action slot. Error banners announce via `role="alert"`; other variants use
		* the quieter `role="status"` so they do not interrupt screen readers.
		*/
		function Banner({ variant = "info", title, description, actions, children, icon, className }) {
			const classes = [
				"dsm-banner",
				`dsm-banner--${variant}`,
				className
			].filter(Boolean).join(" ");
			return (0, react_jsx_runtime.jsxs)("div", {
				className: classes,
				role: variant === "error" ? "alert" : "status",
				children: [(0, react_jsx_runtime.jsx)("span", {
					className: "dsm-banner-icon",
					"aria-hidden": "true",
					children: icon ?? defaultBannerIcon(variant)
				}), (0, react_jsx_runtime.jsxs)("div", {
					className: "dsm-banner-body",
					children: [
						(0, react_jsx_runtime.jsxs)("div", {
							className: "dsm-banner-head",
							children: [(0, react_jsx_runtime.jsx)("span", {
								className: "dsm-banner-title",
								children: title
							}), actions !== void 0 && actions !== null ? (0, react_jsx_runtime.jsx)("div", {
								className: "dsm-banner-actions",
								children: actions
							}) : null]
						}),
						description !== void 0 && description !== null && description !== "" ? (0, react_jsx_runtime.jsx)("p", {
							className: "dsm-banner-desc",
							children: description
						}) : null,
						children
					]
				})]
			});
		}
		const bannerStyles = `
.dsm-banner {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 12px 16px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-layer-1);
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-primary);
}

.dsm-banner-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 16px;
  height: 20px;
}

.dsm-banner-body {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.dsm-banner-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px 12px;
}

.dsm-banner-title {
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}

.dsm-banner-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex: none;
}

.dsm-banner-desc {
  margin: 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-banner--error {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 24%, transparent);
  background: var(--dsw-alias-interactive-bg-hover-danger);
}

.dsm-banner--error .dsm-banner-icon {
  color: var(--dsw-alias-state-error-primary);
}

.dsm-banner--warn {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 28%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 8%, transparent);
}

.dsm-banner--warn .dsm-banner-icon {
  color: var(--dsw-alias-state-warn-primary);
}

.dsm-banner--info .dsm-banner-icon {
  color: var(--dsw-alias-state-business-primary);
}

.dsm-banner--success .dsm-banner-icon {
  color: var(--dsw-alias-state-success-primary);
}
`;
		// lib/types/client/ui/Button.js
		/**
		* Shared action button. `loading` forces the disabled state and sets
		* `aria-busy`; clicks are swallowed while disabled so pending actions cannot
		* be submitted twice.
		*/
		const Button = (0, react.forwardRef)(function Button({ variant = "secondary", size = "md", icon, countdownProgress, loading = false, disabled, type = "button", className, children, onClick, "aria-disabled": ariaDisabled, ...rest }, ref) {
			const isDisabled = Boolean(disabled || loading);
			const hasCountdown = countdownProgress !== void 0;
			const clampedProgress = countdownProgress === void 0 ? 0 : Math.min(100, Math.max(0, countdownProgress));
			const classes = [
				"dsm-btn",
				`dsm-btn--${size}`,
				`dsm-btn--${variant}`,
				hasCountdown ? "dsm-btn--countdown" : void 0,
				className
			].filter(Boolean).join(" ");
			return (0, react_jsx_runtime.jsxs)("button", {
				ref,
				type,
				className: classes,
				disabled: isDisabled,
				"aria-busy": loading || void 0,
				"aria-disabled": ariaDisabled ?? (isDisabled ? true : void 0),
				onClick: (event) => {
					if (isDisabled) {
						event.preventDefault();
						return;
					}
					onClick?.(event);
				},
				...rest,
				children: [
					icon !== void 0 && icon !== null ? (0, react_jsx_runtime.jsx)("span", {
						className: "dsm-btn-icon",
						"aria-hidden": "true",
						children: icon
					}) : null,
					children,
					hasCountdown && clampedProgress > 0 ? (0, react_jsx_runtime.jsx)("span", {
						className: "dsm-btn-countdown-bar",
						"aria-hidden": "true",
						style: { transform: `scaleX(${clampedProgress / 100})` }
					}) : null
				]
			});
		});
		const buttonStyles = `
.dsm-btn {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 32px;
  padding: 0 16px;
  border: 0;
  border-radius: var(--dsw-radius-md);
  font-family: inherit;
  font-size: 13px;
  font-weight: 500;
  line-height: 20px;
  white-space: nowrap;
  cursor: pointer;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  transition: background-color var(--ds-transition-duration-fast) var(--ds-ease-in-out),
    color var(--ds-transition-duration-fast) var(--ds-ease-in-out),
    opacity var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}

.dsm-btn-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
}

.dsm-btn--sm {
  height: 28px;
  padding: 0 12px;
  font-size: 12px;
  line-height: 18px;
  border-radius: var(--dsw-radius-sm);
}

.dsm-btn--md {
  height: 32px;
  padding: 0 16px;
  font-size: 13px;
  line-height: 20px;
  border-radius: var(--dsw-radius-md);
}

.dsm-btn--primary {
  background: var(--dsw-alias-button-primary-fill);
  color: var(--dsw-alias-label-primary-foreground);
}

@media (hover: hover) {
  .dsm-btn--primary:hover:not(:disabled) {
    background: var(--dsw-alias-button-primary-hover);
  }
}

.dsm-btn--secondary {
  background: transparent;
  color: var(--dsw-alias-label-primary);
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l4);
}

@media (hover: hover) {
  .dsm-btn--secondary:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}

.dsm-btn--secondary:active:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-active);
}

.dsm-btn--ghost {
  background: transparent;
  color: var(--dsw-alias-label-secondary);
}

@media (hover: hover) {
  .dsm-btn--ghost:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}

.dsm-btn--ghost:active:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-active);
}

.dsm-btn--danger {
  background: var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-label-primary-foreground);
}

@media (hover: hover) {
  .dsm-btn--danger:hover:not(:disabled) {
    opacity: 0.9;
  }
}

.dsm-btn--danger-outline {
  background: transparent;
  color: var(--dsw-alias-state-error-primary);
  box-shadow: inset 0 0 0 0.5px color-mix(in srgb, var(--dsw-alias-state-error-primary) 30%, transparent);
}

@media (hover: hover) {
  .dsm-btn--danger-outline:hover:not(:disabled) {
    background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent);
  }
}

.dsm-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.dsm-btn:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}

.dsm-btn--countdown {
  position: relative;
  overflow: hidden;
  font-variant-numeric: tabular-nums;
}

.dsm-btn-countdown-bar {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 2px;
  background: color-mix(in srgb, var(--dsw-alias-label-primary-foreground) 45%, transparent);
  transform-origin: left center;
  transition: transform 950ms linear;
}

@media (prefers-reduced-motion: reduce) {
  .dsm-btn,
  .dsm-btn-countdown-bar {
    transition: none;
  }
}
`;
		// lib/types/client/ui/Checkbox.js
		/**
		* Accessible checkbox with an indeterminate state. The native input owns
		* state and focus; the check mark and dash are purely visual layers.
		*/
		function Checkbox({ checked, indeterminate = false, disabled = false, onChange, ariaLabel, id, stopPropagation = false, className }) {
			const inputRef = (0, react.useRef)(null);
			(0, react.useLayoutEffect)(() => {
				if (inputRef.current !== null) inputRef.current.indeterminate = Boolean(indeterminate);
			}, [indeterminate]);
			const wrapClasses = ["dsm-checkbox-wrap", className].filter(Boolean).join(" ");
			return (0, react_jsx_runtime.jsxs)("span", {
				className: wrapClasses,
				onClick: stopPropagation ? (event) => event.stopPropagation() : void 0,
				children: [
					(0, react_jsx_runtime.jsx)("input", {
						ref: inputRef,
						id,
						type: "checkbox",
						className: "dsm-checkbox",
						checked,
						disabled,
						"aria-label": ariaLabel,
						"aria-checked": indeterminate ? "mixed" : void 0,
						onChange: (event) => {
							onChange(event.target.checked);
						},
						onClick: stopPropagation ? (event) => event.stopPropagation() : void 0
					}),
					(0, react_jsx_runtime.jsx)("span", {
						className: "dsm-checkbox-mark",
						"aria-hidden": "true",
						children: (0, react_jsx_runtime.jsx)(IconCheck, {
							size: 12,
							strokeWidth: 1.8
						})
					}),
					(0, react_jsx_runtime.jsx)("span", {
						className: "dsm-checkbox-dash",
						"aria-hidden": "true"
					})
				]
			});
		}
		const checkboxStyles = `
.dsm-checkbox-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 16px;
  height: 16px;
}

.dsm-checkbox {
  appearance: none;
  box-sizing: border-box;
  width: 16px;
  height: 16px;
  margin: 0;
  border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-bg-layer-1);
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease;
}

.dsm-checkbox:checked,
.dsm-checkbox:indeterminate {
  border-color: var(--dsw-alias-button-primary-fill);
  background: var(--dsw-alias-button-primary-fill);
}

.dsm-checkbox:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.dsm-checkbox:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}

.dsm-checkbox-mark,
.dsm-checkbox-dash {
  position: absolute;
  inset: 0;
  margin: auto;
  pointer-events: none;
  visibility: hidden;
  color: var(--dsw-alias-label-primary-foreground);
}

.dsm-checkbox-mark {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 12px;
  height: 12px;
}

.dsm-checkbox-dash {
  width: 8px;
  height: 2px;
  border-radius: 1px;
  background: var(--dsw-alias-label-primary-foreground);
}

.dsm-checkbox:checked:not(:indeterminate) + .dsm-checkbox-mark {
  visibility: visible;
}

.dsm-checkbox:indeterminate ~ .dsm-checkbox-dash {
  visibility: visible;
}

@media (prefers-reduced-motion: reduce) {
  .dsm-checkbox {
    transition: none;
  }
}
`;
		// lib/types/client/ui/IconButton.js
		/**
		* Square icon-only button. `aria-label` is required so the control stays
		* accessible; `danger` switches it to the error palette for destructive actions.
		*/
		const IconButton = (0, react.forwardRef)(function IconButton({ danger = false, icon, children, type = "button", className, ...rest }, ref) {
			const classes = [
				"dsm-icon-btn",
				danger ? "dsm-icon-btn--danger" : void 0,
				className
			].filter(Boolean).join(" ");
			return (0, react_jsx_runtime.jsx)("button", {
				ref,
				type,
				className: classes,
				...rest,
				children: icon ?? children
			});
		});
		const iconButtonStyles = `
.dsm-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
  transition: background-color var(--ds-transition-duration-fast) var(--ds-ease-in-out),
    color var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}

@media (hover: hover) {
  .dsm-icon-btn:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}

.dsm-icon-btn:active:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-active);
}

.dsm-icon-btn--danger {
  color: var(--dsw-alias-state-error-primary);
}

@media (hover: hover) {
  .dsm-icon-btn--danger:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover-danger);
    color: var(--dsw-alias-state-error-primary);
  }
}

.dsm-icon-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.dsm-icon-btn:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}

@media (prefers-reduced-motion: reduce) {
  .dsm-icon-btn {
    transition: none;
  }
}
`;
		// lib/types/client/ui/z-index.js
		/**
		* Stacking layers for plugin overlays.
		*
		* Ordering is intentional: a lightbox preview may open above a modal, and
		* toasts must remain visible above both.
		*/
		const Z_INDEX = {
			MODAL: 1e3,
			LIGHTBOX: 1100,
			TOAST: 1200
		};
		// lib/types/client/ui/Modal.js
		const FOCUSABLE_SELECTOR = "button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex=\"-1\"])";
		const handledKeyEvents = /* @__PURE__ */ new WeakSet();
		function getFocusableElements(root) {
			return Array.from(root.querySelectorAll(FOCUSABLE_SELECTOR)).filter((el) => el.closest("[hidden]") === null && el.getAttribute("aria-hidden") !== "true");
		}
		/**
		* Modal dialog primitive with an explicit focus trap, Escape-to-close,
		* focus restoration to the previously active element, and optional host
		* document portal mounting.
		*/
		function Modal({ open, onClose, title, titleIcon, closeLabel, children, footer, maxWidth, zIndex = Z_INDEX.MODAL, variant = "dialog", dismissible = true, initialFocusRef, useDocumentPortal, className, onKeyDownCapture }) {
			const titleId = (0, react.useId)();
			const dialogRef = (0, react.useRef)(null);
			const previousFocusRef = (0, react.useRef)(null);
			const wasOpenRef = (0, react.useRef)(false);
			const onCloseRef = (0, react.useRef)(onClose);
			onCloseRef.current = onClose;
			const dismissibleRef = (0, react.useRef)(dismissible);
			dismissibleRef.current = dismissible;
			const openRef = (0, react.useRef)(open);
			openRef.current = open;
			const contextPortal = useDocumentPortalComponent();
			const Portal = (useDocumentPortal ? useDocumentPortal() : null) ?? contextPortal;
			const handleDocumentKeyDown = (0, react.useRef)((event) => {
				if (!openRef.current || handledKeyEvents.has(event)) return;
				handledKeyEvents.add(event);
				if (event.key === "Escape") {
					if (dismissibleRef.current) {
						event.preventDefault();
						onCloseRef.current();
					}
					return;
				}
				if (event.key !== "Tab") return;
				const root = dialogRef.current;
				if (root === null) return;
				const focusable = getFocusableElements(root);
				if (focusable.length === 0) {
					event.preventDefault();
					root.focus();
					return;
				}
				const first = focusable[0];
				const last = focusable[focusable.length - 1];
				if (first === void 0 || last === void 0) return;
				const active = document.activeElement;
				if (event.shiftKey) {
					if (active === first || active === root || active === null || !root.contains(active)) {
						event.preventDefault();
						last.focus();
					}
				} else if (active === last || active === null || !root.contains(active)) {
					event.preventDefault();
					first.focus();
				}
			}).current;
			(0, react.useLayoutEffect)(() => {
				if (open && !wasOpenRef.current) {
					previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
					wasOpenRef.current = true;
					const preferred = initialFocusRef?.current;
					if (preferred !== void 0 && preferred !== null && preferred.isConnected) preferred.focus();
					else if (dialogRef.current !== null) (getFocusableElements(dialogRef.current)[0] ?? dialogRef.current).focus();
					return;
				}
				if (!open && wasOpenRef.current) {
					wasOpenRef.current = false;
					const prev = previousFocusRef.current;
					previousFocusRef.current = null;
					if (prev !== null && prev.isConnected) prev.focus();
				}
			}, [open, initialFocusRef]);
			(0, react.useEffect)(() => {
				return () => {
					if (wasOpenRef.current) {
						wasOpenRef.current = false;
						const prev = previousFocusRef.current;
						previousFocusRef.current = null;
						if (prev !== null && prev.isConnected) prev.focus();
					}
				};
			}, []);
			(0, react.useEffect)(() => {
				if (!open || Portal !== null) return;
				document.addEventListener("keydown", handleDocumentKeyDown);
				if (onKeyDownCapture !== void 0) document.addEventListener("keydown", onKeyDownCapture, true);
				return () => {
					document.removeEventListener("keydown", handleDocumentKeyDown);
					if (onKeyDownCapture !== void 0) document.removeEventListener("keydown", onKeyDownCapture, true);
				};
			}, [
				open,
				Portal,
				handleDocumentKeyDown,
				onKeyDownCapture
			]);
			if (!open) return null;
			const dialogClasses = [
				"dsm-modal-dialog",
				variant === "lightbox" ? "dsm-modal-dialog--lightbox" : void 0,
				className
			].filter(Boolean).join(" ");
			const hasHeader = title !== void 0 || titleIcon !== void 0;
			const content = (0, react_jsx_runtime.jsxs)("div", {
				className: "dsm-modal-root",
				role: "presentation",
				style: zIndex !== Z_INDEX.MODAL ? { zIndex } : void 0,
				onKeyDown: (event) => {
					handleDocumentKeyDown(event.nativeEvent);
				},
				children: [(0, react_jsx_runtime.jsx)("div", {
					className: "dsm-modal-mask",
					"aria-hidden": "true",
					onClick: () => {
						if (dismissible) onClose();
					}
				}), (0, react_jsx_runtime.jsxs)("div", {
					ref: dialogRef,
					tabIndex: -1,
					className: dialogClasses,
					role: "dialog",
					"aria-modal": "true",
					"aria-labelledby": title !== void 0 ? titleId : void 0,
					style: maxWidth !== void 0 ? { width: `min(${maxWidth}px, 100%)` } : void 0,
					children: [
						hasHeader ? (0, react_jsx_runtime.jsxs)("div", {
							className: "dsm-modal-header",
							children: [(0, react_jsx_runtime.jsxs)("h2", {
								className: "dsm-modal-title",
								id: titleId,
								children: [titleIcon !== void 0 && titleIcon !== null ? (0, react_jsx_runtime.jsx)("span", {
									className: "dsm-modal-title-icon",
									"aria-hidden": "true",
									children: titleIcon
								}) : null, (0, react_jsx_runtime.jsx)("span", { children: title })]
							}), (0, react_jsx_runtime.jsx)(IconButton, {
								"aria-label": closeLabel,
								disabled: !dismissible,
								onClick: () => {
									if (dismissible) onClose();
								},
								icon: (0, react_jsx_runtime.jsx)(IconClose, {})
							})]
						}) : null,
						(0, react_jsx_runtime.jsx)("div", {
							className: "dsm-modal-body",
							children
						}),
						footer !== void 0 && footer !== null ? (0, react_jsx_runtime.jsx)("div", {
							className: "dsm-modal-footer",
							children: footer
						}) : null
					]
				})]
			});
			if (Portal !== null) return (0, react_jsx_runtime.jsx)(Portal, {
				onKeyDown: handleDocumentKeyDown,
				onKeyDownCapture,
				children: content
			});
			return content;
		}
		const modalStyles = `
.dsm-modal-root {
  pointer-events: auto;
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: max(24px, var(--dsh-frame-overlay-top, 24px)) 24px;
}

.dsm-modal-mask {
  position: absolute;
  inset: 0;
  backdrop-filter: var(--dsw-mask-blur);
}

.dsm-modal-mask::after {
  content: '';
  position: absolute;
  inset: 0;
  background: var(--dsw-alias-bg-mask-1);
  animation: dsm-modal-enter var(--ds-transition-duration) var(--ds-ease-in-out);
}

.dsm-modal-dialog {
  position: relative;
  z-index: 1;
  display: flex;
  flex-direction: column;
  gap: 20px;
  width: min(480px, 100%);
  max-height: calc(100dvh - 48px);
  padding: 0 0 24px;
  overflow: hidden;
  border: 0;
  border-radius: var(--dsw-radius-panel);
  background: var(--dsw-alias-bg-layer-2);
  box-shadow: var(--dsw-elevation-prominent);
  animation: dsm-modal-enter var(--ds-transition-duration) var(--ds-ease-in-out);
}

.dsm-modal-dialog--lightbox {
  width: min(760px, 100%);
}

@keyframes dsm-modal-enter {
  from { opacity: 0; }
  to { opacity: 1; }
}

.dsm-modal-dialog:focus {
  outline: none;
}

.dsm-modal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex: none;
  padding: 24px 24px 0;
}

.dsm-modal-title {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin: 0;
  font-size: 16px;
  font-weight: 500;
  line-height: 24px;
  color: var(--dsw-alias-label-primary);
}

.dsm-modal-title-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 16px;
  height: 24px;
  color: var(--dsw-alias-state-error-primary);
}

.dsm-modal-body {
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-height: 0;
  padding: 0 24px;
  overflow-y: auto;
  overscroll-behavior: contain;
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}

.dsm-modal-desc {
  margin: 0;
  font-size: 14px;
  line-height: 22px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-modal-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  flex: none;
  padding: 0 24px;
}

.dsm-lightbox-body {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 120px;
  max-height: 60vh;
  padding: 12px;
  overflow: auto;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}

.dsm-lightbox-img {
  display: block;
  max-width: 100%;
  max-height: 56vh;
  object-fit: contain;
  border-radius: var(--dsw-radius-sm);
}

.dsm-lightbox-id {
  font-family: var(--ds-font-family-code);
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}

@media (prefers-reduced-motion: reduce) {
  .dsm-modal-mask::after,
  .dsm-modal-dialog {
    animation: none;
  }
}
`;
		// lib/types/client/ui/ConfirmDialog.js
		/**
		* L1/L2 confirmation dialog built on {@link Modal}.
		*
		* L1 blocks the confirm button behind a countdown and announces readiness via
		* a polite live region; L2 confirms immediately. Cancel receives initial focus
		* so accidental Enter/Space never triggers a destructive action.
		*/
		function ConfirmDialog({ level, open, title, description, children, irreversibleText, cancelLabel, confirmLabel, countdownLabel, countdownReadyAnnouncement, countdownSeconds, countdownResetKey, confirmDisabled = false, busy = false, closeLabel, onCancel, onConfirm, extraFooterActions, maxWidth, useDocumentPortal, className }) {
			const cancelButtonRef = (0, react.useRef)(null);
			const totalSeconds = level === "L1" ? Math.max(0, countdownSeconds ?? 5) : 0;
			const [remaining, setRemaining] = (0, react.useState)(totalSeconds);
			const [announcement, setAnnouncement] = (0, react.useState)("");
			const tickedToZeroRef = (0, react.useRef)(false);
			(0, react.useEffect)(() => {
				tickedToZeroRef.current = false;
				setRemaining(totalSeconds);
				setAnnouncement("");
			}, [
				open,
				totalSeconds,
				countdownResetKey
			]);
			(0, react.useEffect)(() => {
				if (!open || remaining <= 0) return;
				const timer = window.setInterval(() => {
					setRemaining((prev) => {
						if (prev <= 1) {
							tickedToZeroRef.current = true;
							return 0;
						}
						return prev - 1;
					});
				}, 1e3);
				return () => {
					window.clearInterval(timer);
				};
			}, [
				open,
				remaining > 0,
				countdownResetKey
			]);
			(0, react.useEffect)(() => {
				if (open && level === "L1" && remaining === 0 && tickedToZeroRef.current && countdownReadyAnnouncement !== void 0 && countdownReadyAnnouncement !== "") {
					tickedToZeroRef.current = false;
					setAnnouncement(countdownReadyAnnouncement);
				}
			}, [
				open,
				level,
				remaining,
				countdownReadyAnnouncement
			]);
			const isCountdownActive = remaining > 0;
			const isConfirmBlocked = isCountdownActive || confirmDisabled || busy;
			const resolvedConfirmLabel = isCountdownActive ? countdownLabel ? countdownLabel(remaining) : `${confirmLabel}（${remaining}）` : confirmLabel;
			const countdownProgress = level === "L1" && totalSeconds > 0 && isCountdownActive ? remaining / totalSeconds * 100 : void 0;
			return (0, react_jsx_runtime.jsxs)(Modal, {
				open,
				onClose: onCancel,
				title,
				titleIcon: level === "L1" ? (0, react_jsx_runtime.jsx)(IconWarningTriangle, {}) : void 0,
				closeLabel,
				dismissible: !busy,
				initialFocusRef: cancelButtonRef,
				maxWidth,
				useDocumentPortal,
				className,
				footer: (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
					extraFooterActions,
					(0, react_jsx_runtime.jsx)(Button, {
						ref: cancelButtonRef,
						variant: "secondary",
						size: "md",
						disabled: busy,
						onClick: onCancel,
						children: cancelLabel
					}),
					(0, react_jsx_runtime.jsx)(Button, {
						variant: "danger",
						size: "md",
						disabled: isConfirmBlocked,
						"aria-disabled": isCountdownActive ? true : void 0,
						countdownProgress,
						onClick: () => {
							if (isConfirmBlocked) return;
							onConfirm();
						},
						children: resolvedConfirmLabel
					})
				] }),
				children: [
					description !== void 0 && description !== null && description !== "" ? (0, react_jsx_runtime.jsx)("p", {
						className: "dsm-modal-desc",
						children: description
					}) : null,
					children,
					level === "L1" && irreversibleText !== void 0 && irreversibleText !== "" ? (0, react_jsx_runtime.jsxs)("div", {
						className: "dsm-irreversible-strip",
						role: "note",
						children: [(0, react_jsx_runtime.jsx)("span", {
							className: "dsm-irreversible-icon",
							"aria-hidden": "true",
							children: (0, react_jsx_runtime.jsx)(IconWarningTriangle, {})
						}), (0, react_jsx_runtime.jsx)("span", { children: irreversibleText })]
					}) : null,
					(0, react_jsx_runtime.jsx)("div", {
						className: "dsm-sr-only",
						"aria-live": "polite",
						children: announcement
					})
				]
			});
		}
		const confirmDialogStyles = `
.dsm-cascade-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 16px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-layer-1);
}

.dsm-cascade-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.dsm-cascade-heading {
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}

.dsm-cascade-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: clamp(120px, 24vh, 220px);
  margin: 0;
  padding: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  list-style: none;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-primary);
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}

.dsm-cascade-item {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
}

.dsm-cascade-title {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dsm-cascade-meta {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.dsm-cascade-toggle {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
}

.dsm-irreversible-strip {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 12px;
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 26%, transparent);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-interactive-bg-hover-danger);
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-state-error-primary);
}

.dsm-irreversible-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 16px;
  height: 18px;
}
`;
		// lib/types/client/ui/Skeleton.js
		/**
		* Busy placeholder that mirrors the column layout of a list variant. Exposed
		* as one `aria-busy` region with a label so screen readers announce loading
		* instead of reading decorative bars.
		*/
		function SkeletonList({ rows = 5, variant = "upgrade", ariaLabel, className }) {
			const classes = ["dsm-list-shell", className].filter(Boolean).join(" ");
			const rowClass = variant === "upgrade" ? "dsm-skeleton-row" : `dsm-skeleton-row dsm-skeleton-row--${variant}`;
			return (0, react_jsx_runtime.jsx)("div", {
				className: classes,
				"aria-busy": "true",
				"aria-label": ariaLabel,
				children: Array.from({ length: Math.max(1, rows) }, (_, index) => {
					const titleClass = index % 2 === 1 ? "dsm-skeleton-fill dsm-sk-title dsm-sk-title--short" : "dsm-skeleton-fill dsm-sk-title";
					if (variant === "secondary") return (0, react_jsx_runtime.jsxs)("div", {
						className: rowClass,
						children: [
							(0, react_jsx_runtime.jsx)("span", { className: titleClass }),
							(0, react_jsx_runtime.jsx)("span", { className: "dsm-skeleton-fill dsm-sk-ver" }),
							(0, react_jsx_runtime.jsx)("span", { className: "dsm-skeleton-fill dsm-sk-size" })
						]
					}, index);
					if (variant === "search") return (0, react_jsx_runtime.jsxs)("div", {
						className: rowClass,
						children: [
							(0, react_jsx_runtime.jsx)("span", { className: titleClass }),
							(0, react_jsx_runtime.jsx)("span", { className: "dsm-skeleton-fill dsm-sk-size" }),
							(0, react_jsx_runtime.jsx)("span", { className: "dsm-skeleton-fill dsm-sk-time" })
						]
					}, index);
					return (0, react_jsx_runtime.jsxs)("div", {
						className: rowClass,
						children: [
							(0, react_jsx_runtime.jsx)("span", { className: "dsm-skeleton-fill dsm-sk-box" }),
							(0, react_jsx_runtime.jsx)("span", { className: titleClass }),
							(0, react_jsx_runtime.jsx)("span", { className: "dsm-skeleton-fill dsm-sk-ver" }),
							(0, react_jsx_runtime.jsx)("span", { className: "dsm-skeleton-fill dsm-sk-size" }),
							(0, react_jsx_runtime.jsx)("span", { className: "dsm-skeleton-fill dsm-sk-time" })
						]
					}, index);
				})
			});
		}
		/** Metric-card placeholders matching {@link MetricsStrip}'s 3/4 column grid. */
		function SkeletonMetrics({ columns = 4, ariaLabel, className }) {
			const classes = [
				"dsm-metrics-strip",
				columns === 3 ? "dsm-metrics-strip--3" : void 0,
				className
			].filter(Boolean).join(" ");
			return (0, react_jsx_runtime.jsx)("div", {
				className: classes,
				"aria-busy": "true",
				"aria-label": ariaLabel,
				children: Array.from({ length: columns }, (_, index) => (0, react_jsx_runtime.jsxs)("div", {
					className: "dsm-metric-cell",
					children: [(0, react_jsx_runtime.jsx)("span", { className: "dsm-skeleton-fill dsm-sk-metric-label" }), (0, react_jsx_runtime.jsx)("span", { className: "dsm-skeleton-fill dsm-sk-metric-value" })]
				}, index))
			});
		}
		const skeletonStyles = `
.dsm-skeleton-fill {
  display: block;
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-bg-skeleton);
  animation: dsm-skeleton-pulse 2s cubic-bezier(0.36, 0, 0.64, 1) infinite;
}

@keyframes dsm-skeleton-pulse {
  0% { opacity: 1; }
  40% { opacity: 0.55; }
  80%, 100% { opacity: 1; }
}

.dsm-skeleton-row {
  display: grid;
  grid-template-columns: 28px minmax(0, 1fr) 96px 88px 80px;
  align-items: center;
  gap: 12px;
  min-height: 40px;
  padding: 8px 12px;
}

.dsm-skeleton-row--oldgen {
  grid-template-columns: 28px minmax(0, 1fr) 112px 88px 72px;
}

.dsm-skeleton-row--archive,
.dsm-skeleton-row--attachments {
  grid-template-columns: 28px minmax(0, 1fr) 96px 88px 72px;
}

.dsm-skeleton-row--search {
  grid-template-columns: minmax(0, 1fr) 88px 80px;
}

.dsm-skeleton-row--secondary {
  grid-template-columns: minmax(0, 1fr) 88px 88px;
  min-height: 32px;
  padding: 4px 12px;
}

.dsm-skeleton-row + .dsm-skeleton-row {
  border-top: 0.5px solid var(--dsw-alias-border-l3);
}

.dsm-sk-box { width: 16px; height: 16px; }
.dsm-sk-title { width: 62%; height: 16px; }
.dsm-sk-title--short { width: 46%; }
.dsm-sk-ver { width: 56px; height: 12px; }
.dsm-sk-size { width: 64px; height: 16px; justify-self: end; }
.dsm-sk-time { width: 48px; height: 12px; justify-self: end; }
.dsm-sk-metric-label { width: 56%; height: 12px; }
.dsm-sk-metric-value { width: 42%; height: 24px; }

@media (max-width: 767px) {
  .dsm-skeleton-row {
    grid-template-columns: 28px minmax(0, 1fr) 76px;
  }
  .dsm-skeleton-row--oldgen,
  .dsm-skeleton-row--archive,
  .dsm-skeleton-row--attachments {
    grid-template-columns: 28px minmax(0, 1fr) 76px 64px;
  }
  .dsm-skeleton-row--search {
    grid-template-columns: minmax(0, 1fr) 76px;
  }
  .dsm-sk-ver,
  .dsm-sk-time {
    display: none;
  }
}

@media (prefers-reduced-motion: reduce) {
  .dsm-skeleton-fill {
    animation: none;
  }
}
`;
		// lib/types/client/actions/DeleteConfirmModal.js
		/**
		* Shared L1/L2 archive deletion dialog backed by {@link ConfirmDialog}.
		*
		* Automatically classifies single-target deletions with zero cascade/deps as
		* **L2** (standard confirmation with safety boundary) and batch or
		* cascade/dependency deletions as **L1** (cascade inventory + irreversible strip
		* + 5-second countdown that resets when scope or dependencies change).
		*/
		function DeleteConfirmModal({ sessionIds, titleHint, t, useDocumentPortal, onClose, onDeleted, refreshHostSessions, onTasksActivity }) {
			const translate = t ?? toTranslator(void 0);
			const [inspect, setInspect] = (0, react.useState)(null);
			const [inspecting, setInspecting] = (0, react.useState)(true);
			const [inspectError, setInspectError] = (0, react.useState)(null);
			const [executing, setExecuting] = (0, react.useState)(false);
			const [executeError, setExecuteError] = (0, react.useState)(null);
			const [rewindDecisions, setRewindDecisions] = (0, react.useState)({});
			const [scheduleChecked, setScheduleChecked] = (0, react.useState)(() => /* @__PURE__ */ new Set());
			const [reinspectSeq, setReinspectSeq] = (0, react.useState)(0);
			const [scopeRevision, setScopeRevision] = (0, react.useState)(0);
			const mountedRef = (0, react.useRef)(true);
			const inspectRequestRef = (0, react.useRef)(0);
			const executingRef = (0, react.useRef)(false);
			const onTasksActivityRef = (0, react.useRef)(onTasksActivity);
			onTasksActivityRef.current = onTasksActivity;
			const sessionKey = sessionIds.join("\0");
			(0, react.useEffect)(() => {
				mountedRef.current = true;
				return () => {
					mountedRef.current = false;
				};
			}, []);
			(0, react.useEffect)(() => {
				executingRef.current = executing;
			}, [executing]);
			const runInspect = (0, react.useCallback)(async (deleteRewindIds, preserveChoices = false) => {
				const requestId = ++inspectRequestRef.current;
				setInspecting(true);
				setInspectError(null);
				try {
					const result = await inspectDelete({
						sessionIds: [...sessionIds],
						...deleteRewindIds.length > 0 ? { deleteRewindIds: [...deleteRewindIds] } : {}
					});
					if (!mountedRef.current || requestId !== inspectRequestRef.current) return;
					setInspect(result);
					setRewindDecisions((prev) => {
						const next = {};
						for (const blocker of result.rewindBlockers) {
							const existing = prev[blocker.sessionId];
							if (existing !== void 0) next[blocker.sessionId] = existing;
						}
						return next;
					});
					setScheduleChecked((prev) => {
						const available = new Set(result.scheduleBlockers.map((task) => task.id));
						const next = /* @__PURE__ */ new Set();
						for (const id of prev) if (available.has(id)) next.add(id);
						if (!preserveChoices) {
							for (const task of result.scheduleBlockers) if (task.required) next.add(task.id);
						}
						return next;
					});
				} catch (error) {
					if (!mountedRef.current || requestId !== inspectRequestRef.current) return;
					setInspectError(error);
				} finally {
					if (mountedRef.current && requestId === inspectRequestRef.current) setInspecting(false);
				}
			}, [sessionKey]);
			(0, react.useEffect)(() => {
				setInspect(null);
				setInspectError(null);
				setExecuteError(null);
				setRewindDecisions({});
				setScheduleChecked(/* @__PURE__ */ new Set());
				setReinspectSeq(0);
				setScopeRevision(0);
				runInspect([], false);
			}, [runInspect]);
			const rewindBlockers = inspect?.rewindBlockers ?? [];
			const scheduleBlockers = inspect?.scheduleBlockers ?? [];
			const activeBlockers = inspect?.activeBlockers ?? [];
			const targets = inspect?.targets ?? [];
			const cascade = inspect?.cascade ?? [];
			const idleLive = inspect?.idleLiveSessions ?? [];
			const currentDeleteRewindIds = (0, react.useMemo)(() => rewindBlockers.filter((blocker) => rewindDecisions[blocker.sessionId] === "delete").map((blocker) => blocker.sessionId), [rewindBlockers, rewindDecisions]);
			const requiredSchedules = (0, react.useMemo)(() => scheduleBlockers.filter((task) => task.required), [scheduleBlockers]);
			const optionalSchedules = (0, react.useMemo)(() => scheduleBlockers.filter((task) => !task.required), [scheduleBlockers]);
			const rewindIncomplete = rewindBlockers.some((blocker) => rewindDecisions[blocker.sessionId] === void 0);
			const requiredUnchecked = requiredSchedules.filter((task) => !scheduleChecked.has(task.id));
			const blockersPresent = inspect !== null && (activeBlockers.length > 0 || !inspect.summary.canExecute);
			const canExecute = inspect !== null && inspect !== null && !inspecting && inspectError === null && !executing && !blockersPresent && !rewindIncomplete && requiredUnchecked.length === 0;
			const hasCascadeOrDeps = inspect !== null && (cascade.length > 0 || rewindBlockers.length > 0 || scheduleBlockers.length > 0 || inspect.summary.cascadeSubagentCount > 0 || inspect.summary.cascadeSideCount > 0 || inspect.summary.includedRewindCount > 0);
			const level = sessionIds.length > 1 || hasCascadeOrDeps ? "L1" : "L2";
			const requestClose = () => {
				if (executingRef.current) return;
				onClose();
			};
			const reinspect = () => {
				if (executingRef.current) return;
				setReinspectSeq((seq) => seq + 1);
				runInspect(currentDeleteRewindIds, true);
			};
			const chooseRewind = (sessionId, decision) => {
				if (executingRef.current) return;
				const nextDecisions = {
					...rewindDecisions,
					[sessionId]: decision
				};
				setRewindDecisions(nextDecisions);
				setScopeRevision((rev) => rev + 1);
				const nextDeleteIds = rewindBlockers.filter((blocker) => nextDecisions[blocker.sessionId] === "delete").map((blocker) => blocker.sessionId);
				runInspect(nextDeleteIds, true);
			};
			const toggleSchedule = (scheduleId, checked) => {
				setScheduleChecked((prev) => {
					const next = new Set(prev);
					if (checked) next.add(scheduleId);
					else next.delete(scheduleId);
					return next;
				});
				setScopeRevision((rev) => rev + 1);
			};
			const handleExecute = async () => {
				if (!canExecute || inspect === null || executingRef.current) return;
				executingRef.current = true;
				setExecuting(true);
				setExecuteError(null);
				const rewindPayload = {};
				for (const blocker of inspect.rewindBlockers) {
					const decision = rewindDecisions[blocker.sessionId];
					if (decision !== void 0) rewindPayload[blocker.sessionId] = decision;
				}
				const deleteScheduleIds = inspect.scheduleBlockers.filter((task) => scheduleChecked.has(task.id)).map((task) => task.id);
				const body = {
					sessionIds: [...sessionIds],
					...inspect.rewindBlockers.length > 0 ? { rewindDecisions: rewindPayload } : {},
					...inspect.scheduleBlockers.length > 0 ? { deleteScheduleIds } : {}
				};
				let result;
				onTasksActivityRef.current?.();
				try {
					result = await executeDelete(body);
				} catch (error) {
					onTasksActivityRef.current?.();
					if (!mountedRef.current) return;
					executingRef.current = false;
					setExecuteError(error);
					setExecuting(false);
					return;
				}
				onTasksActivityRef.current?.();
				if (!mountedRef.current) return;
				try {
					await refreshHostSessions?.();
				} catch {}
				if (!mountedRef.current) return;
				onDeleted?.(result);
				onClose();
			};
			const targetCount = inspect?.summary.totalDeleteCount ?? sessionIds.length;
			const totalBytes = inspect?.summary.totalBytes ?? 0;
			const dialogTitle = level === "L1" ? translate("deleteModal.l1.title", { count: targetCount }) : translate("deleteModal.l2.title");
			const dialogDescription = inspect !== null ? `${translate("delete.modal.facts.totalDelete")}: ${inspect.summary.totalDeleteCount} · ${translate("delete.modal.facts.reclaimable")}: ${formatBytes(totalBytes)}` : titleHint !== void 0 && titleHint !== "" ? translate("delete.modal.targetHint", { title: titleHint }) : translate("delete.modal.inspecting");
			const confirmLabel = executing ? translate("delete.modal.deleting") : level === "L1" ? translate("deleteModal.l1.confirmAction", { count: targetCount }) : translate("deleteModal.l2.confirmAction");
			const renderSchedule = (task) => {
				const checked = scheduleChecked.has(task.id);
				return (0, react_jsx_runtime.jsx)("li", {
					className: "dsm-schedule-card",
					"data-checked": checked ? "true" : "false",
					"data-required": task.required ? "true" : "false",
					children: (0, react_jsx_runtime.jsxs)("label", {
						className: "dsm-schedule-label",
						children: [(0, react_jsx_runtime.jsx)(Checkbox, {
							checked,
							disabled: executing,
							ariaLabel: translate("delete.modal.schedules.checkbox", { title: task.title }),
							onChange: (nextChecked) => {
								toggleSchedule(task.id, nextChecked);
							}
						}), (0, react_jsx_runtime.jsxs)("span", {
							className: "dsm-schedule-main",
							children: [(0, react_jsx_runtime.jsx)("span", {
								className: "dsm-schedule-title",
								title: task.title,
								children: task.title
							}), (0, react_jsx_runtime.jsxs)("span", {
								className: "dsm-schedule-meta",
								children: [
									(0, react_jsx_runtime.jsx)(Badge, {
										variant: "neutral",
										children: translate(`delete.modal.schedules.status.${task.status}`)
									}),
									(0, react_jsx_runtime.jsx)(Badge, {
										variant: "outline",
										children: translate(`delete.modal.schedules.relation.${task.relation}`)
									}),
									(0, react_jsx_runtime.jsx)(Badge, {
										variant: task.required ? "warn" : "neutral",
										children: task.required ? translate("delete.modal.schedules.required") : translate("delete.modal.schedules.optional")
									})
								]
							})]
						})]
					})
				}, task.id);
			};
			return (0, react_jsx_runtime.jsxs)(ConfirmDialog, {
				level,
				open: true,
				title: dialogTitle,
				description: dialogDescription,
				irreversibleText: level === "L1" ? translate("deleteModal.l1.irreversible") : void 0,
				cancelLabel: translate("deleteModal.cancelLabel"),
				confirmLabel,
				countdownLabel: (seconds) => translate("deleteModal.l1.countdown", { seconds }),
				countdownReadyAnnouncement: translate("deleteModal.l1.countdownReady"),
				countdownSeconds: 5,
				countdownResetKey: `${sessionKey}:${reinspectSeq}:${scopeRevision}`,
				confirmDisabled: !canExecute,
				busy: executing,
				closeLabel: translate("panel.closeDialog"),
				onCancel: requestClose,
				onConfirm: () => {
					handleExecute();
				},
				maxWidth: 560,
				useDocumentPortal,
				children: [
					executeError ? (0, react_jsx_runtime.jsx)(Banner, {
						variant: "error",
						title: translate("delete.modal.executeError", { message: errorMessage(executeError, translate) }),
						actions: (0, react_jsx_runtime.jsx)(Button, {
							variant: "secondary",
							size: "sm",
							icon: (0, react_jsx_runtime.jsx)(IconRefresh, {}),
							onClick: reinspect,
							disabled: executing,
							children: translate("deleteModal.reinspect")
						})
					}) : null,
					inspect === null && inspecting ? (0, react_jsx_runtime.jsx)(SkeletonList, {
						rows: 3,
						variant: "secondary",
						ariaLabel: translate("delete.modal.inspecting")
					}) : null,
					inspectError ? (0, react_jsx_runtime.jsx)(Banner, {
						variant: "error",
						title: translate("delete.modal.inspectError", { message: errorMessage(inspectError, translate) }),
						actions: (0, react_jsx_runtime.jsx)(Button, {
							variant: "secondary",
							size: "sm",
							icon: (0, react_jsx_runtime.jsx)(IconRefresh, {}),
							onClick: reinspect,
							disabled: executing,
							children: translate("deleteModal.reinspect")
						})
					}) : null,
					inspect !== null && inspectError === null ? (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
						blockersPresent ? (0, react_jsx_runtime.jsxs)("section", {
							className: "dsm-blocker-box",
							"aria-label": translate("delete.modal.blockers.title"),
							children: [
								(0, react_jsx_runtime.jsxs)("div", {
									className: "dsm-blocker-header",
									children: [(0, react_jsx_runtime.jsx)("span", {
										className: "dsm-blocker-title",
										children: translate("delete.modal.blockers.title")
									}), (0, react_jsx_runtime.jsx)(Button, {
										variant: "secondary",
										size: "sm",
										icon: (0, react_jsx_runtime.jsx)(IconRefresh, {}),
										onClick: reinspect,
										disabled: inspecting || executing,
										children: translate("deleteModal.reinspect")
									})]
								}),
								(0, react_jsx_runtime.jsx)("p", {
									className: "dsm-blocker-body",
									children: translate("delete.modal.blockers.body")
								}),
								(0, react_jsx_runtime.jsx)("ul", {
									className: "dsm-blocker-list",
									children: activeBlockers.map((blocker, index) => (0, react_jsx_runtime.jsxs)("li", {
										className: "dsm-blocker-item",
										children: [
											(0, react_jsx_runtime.jsx)("span", {
												className: "dsm-blocker-session",
												children: blocker.sessionTitle ?? shortId(blocker.sessionId)
											}),
											(0, react_jsx_runtime.jsx)(Badge, {
												variant: "danger",
												children: translate(`delete.modal.blocker.kind.${blocker.kind}`)
											}),
											(0, react_jsx_runtime.jsx)("span", {
												className: "dsm-blocker-detail",
												children: blocker.detail
											})
										]
									}, `${blocker.sessionId}-${blocker.kind}-${index}`))
								})
							]
						}) : null,
						level === "L2" && !blockersPresent ? (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0, react_jsx_runtime.jsx)(Banner, {
							variant: "info",
							title: translate("deleteModal.l2.safeBoundary")
						}), idleLive.length > 0 ? (0, react_jsx_runtime.jsx)("p", {
							className: "dsm-delete-section-body",
							children: translate("delete.modal.idleHint", { count: idleLive.length })
						}) : null] }) : null,
						level === "L1" ? (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
							(0, react_jsx_runtime.jsxs)("div", {
								className: "dsm-cascade-box",
								"aria-label": translate("delete.modal.cascade.title"),
								children: [
									(0, react_jsx_runtime.jsxs)("div", {
										className: "dsm-cascade-head",
										children: [(0, react_jsx_runtime.jsx)("span", {
											className: "dsm-cascade-heading",
											children: translate("delete.modal.cascade.title")
										}), (0, react_jsx_runtime.jsx)(Button, {
											variant: "ghost",
											size: "sm",
											icon: (0, react_jsx_runtime.jsx)(IconRefresh, {}),
											onClick: reinspect,
											disabled: inspecting || executing,
											children: translate("deleteModal.reinspect")
										})]
									}),
									(0, react_jsx_runtime.jsxs)("ul", {
										className: "dsm-cascade-list",
										children: [targets.map((target) => {
											const label = target.title ?? shortId(target.sessionId);
											return (0, react_jsx_runtime.jsxs)("li", {
												className: "dsm-cascade-item",
												children: [
													(0, react_jsx_runtime.jsx)("span", {
														className: "dsm-cascade-title",
														title: label,
														children: label
													}),
													target.missingOnDisk ? (0, react_jsx_runtime.jsx)(Badge, {
														variant: "neutral",
														children: translate("archive.badge.missing")
													}) : target.live ? (0, react_jsx_runtime.jsx)(Badge, {
														variant: "info",
														children: translate("archive.badge.live")
													}) : null,
													(0, react_jsx_runtime.jsxs)("span", {
														className: "dsm-cascade-meta",
														title: target.sessionId,
														children: [
															shortId(target.sessionId),
															" ·",
															" ",
															formatBytes(target.sizeBytes)
														]
													})
												]
											}, target.sessionId);
										}), cascade.map((item) => {
											const label = item.title ?? shortId(item.sessionId);
											return (0, react_jsx_runtime.jsxs)("li", {
												className: "dsm-cascade-item",
												children: [
													(0, react_jsx_runtime.jsx)(Badge, {
														variant: "outline",
														children: translate(`badge.origin.${item.origin}`)
													}),
													(0, react_jsx_runtime.jsx)("span", {
														className: "dsm-cascade-title",
														title: label,
														children: label
													}),
													(0, react_jsx_runtime.jsxs)("span", {
														className: "dsm-cascade-meta",
														title: item.sessionId,
														children: [
															shortId(item.sessionId),
															" ·",
															" ",
															formatBytes(item.sizeBytes)
														]
													})
												]
											}, item.sessionId);
										})]
									}),
									idleLive.length > 0 ? (0, react_jsx_runtime.jsx)("p", {
										className: "dsm-delete-section-body",
										children: translate("delete.modal.idleHint", { count: idleLive.length })
									}) : null
								]
							}),
							rewindBlockers.length > 0 ? (0, react_jsx_runtime.jsxs)("section", {
								className: "dsm-delete-section",
								"aria-label": translate("delete.modal.rewind.title"),
								children: [
									(0, react_jsx_runtime.jsx)("h3", {
										className: "dsm-delete-section-title",
										children: translate("delete.modal.rewind.title")
									}),
									(0, react_jsx_runtime.jsx)("p", {
										className: "dsm-delete-section-body",
										children: translate("delete.modal.rewind.body")
									}),
									(0, react_jsx_runtime.jsx)("ul", {
										className: "dsm-rewind-list",
										children: rewindBlockers.map((blocker) => {
											const label = blocker.title ?? shortId(blocker.sessionId);
											const decision = rewindDecisions[blocker.sessionId];
											const radioName = `dsm-rewind-${blocker.sessionId}`;
											return (0, react_jsx_runtime.jsxs)("li", {
												className: "dsm-rewind-card",
												"data-decided": decision !== void 0 ? "true" : "false",
												children: [(0, react_jsx_runtime.jsxs)("div", {
													className: "dsm-rewind-head",
													children: [(0, react_jsx_runtime.jsx)("span", {
														className: "dsm-rewind-title",
														title: label,
														children: label
													}), (0, react_jsx_runtime.jsx)("span", {
														className: "dsm-cascade-meta",
														children: formatBytes(blocker.sizeBytes)
													})]
												}), (0, react_jsx_runtime.jsxs)("div", {
													className: "dsm-rewind-options",
													children: [(0, react_jsx_runtime.jsxs)("label", {
														className: "dsm-radio-option",
														"data-checked": decision === "keep" ? "true" : "false",
														children: [(0, react_jsx_runtime.jsx)("input", {
															type: "radio",
															name: radioName,
															checked: decision === "keep",
															disabled: executing,
															"aria-label": translate("delete.modal.rewind.keep"),
															onChange: () => {
																chooseRewind(blocker.sessionId, "keep");
															}
														}), (0, react_jsx_runtime.jsxs)("span", {
															className: "dsm-radio-text",
															children: [(0, react_jsx_runtime.jsx)("span", {
																className: "dsm-radio-label",
																children: translate("delete.modal.rewind.keep")
															}), (0, react_jsx_runtime.jsx)("span", {
																className: "dsm-radio-hint",
																children: translate("delete.modal.rewind.keepHint")
															})]
														})]
													}), (0, react_jsx_runtime.jsxs)("label", {
														className: "dsm-radio-option",
														"data-checked": decision === "delete" ? "true" : "false",
														children: [(0, react_jsx_runtime.jsx)("input", {
															type: "radio",
															name: radioName,
															checked: decision === "delete",
															disabled: executing,
															"aria-label": translate("delete.modal.rewind.delete"),
															onChange: () => {
																chooseRewind(blocker.sessionId, "delete");
															}
														}), (0, react_jsx_runtime.jsxs)("span", {
															className: "dsm-radio-text",
															children: [(0, react_jsx_runtime.jsx)("span", {
																className: "dsm-radio-label",
																children: translate("delete.modal.rewind.delete")
															}), (0, react_jsx_runtime.jsx)("span", {
																className: "dsm-radio-hint",
																children: translate("delete.modal.rewind.deleteHint", {
																	count: blocker.cascadeCount,
																	bytes: formatBytes(blocker.cascadeBytes)
																})
															})]
														})]
													})]
												})]
											}, blocker.sessionId);
										})
									}),
									rewindIncomplete ? (0, react_jsx_runtime.jsx)("div", {
										className: "dsm-inline-warning",
										role: "status",
										children: translate("delete.modal.rewindIncomplete")
									}) : null
								]
							}) : null,
							scheduleBlockers.length > 0 ? (0, react_jsx_runtime.jsxs)("section", {
								className: "dsm-delete-section",
								"aria-label": translate("delete.modal.schedules.title"),
								children: [
									(0, react_jsx_runtime.jsx)("h3", {
										className: "dsm-delete-section-title",
										children: translate("delete.modal.schedules.title")
									}),
									(0, react_jsx_runtime.jsx)("p", {
										className: "dsm-delete-section-body",
										children: translate("delete.modal.schedules.body")
									}),
									requiredSchedules.length > 0 ? (0, react_jsx_runtime.jsxs)("div", {
										className: "dsm-schedule-group",
										children: [(0, react_jsx_runtime.jsx)("div", {
											className: "dsm-schedule-group-title",
											children: translate("delete.modal.schedules.requiredGroup")
										}), (0, react_jsx_runtime.jsx)("ul", {
											className: "dsm-schedule-list",
											children: requiredSchedules.map(renderSchedule)
										})]
									}) : null,
									optionalSchedules.length > 0 ? (0, react_jsx_runtime.jsxs)("div", {
										className: "dsm-schedule-group",
										children: [(0, react_jsx_runtime.jsx)("div", {
											className: "dsm-schedule-group-title",
											children: translate("delete.modal.schedules.optionalGroup")
										}), (0, react_jsx_runtime.jsx)("ul", {
											className: "dsm-schedule-list",
											children: optionalSchedules.map(renderSchedule)
										})]
									}) : null,
									requiredUnchecked.length > 0 ? (0, react_jsx_runtime.jsx)("div", {
										className: "dsm-inline-warning",
										role: "status",
										children: translate("delete.modal.schedules.requiredSchedulesIncomplete")
									}) : null
								]
							}) : null
						] }) : null
					] }) : null
				]
			});
		}
		// lib/types/client/actions/ArchiveDeleteOverlay.js
		/**
		* `shell.overlay` host for the shared archive-delete confirmation dialog.
		*
		* Wraps the shared {@link DeleteConfirmModal} in {@link PortalProvider} so the
		* underlying {@link Modal} mounts via `useDocumentPortal()` with
		* `pointer-events: auto` and top inset clearance.
		*/
		function ArchiveDeleteOverlay({ deleteStore, t, useDocumentPortal, refreshHostSessions, notify }) {
			const subscribe = (0, react.useCallback)((listener) => deleteStore.subscribe(listener), [deleteStore]);
			const getSnapshot = (0, react.useCallback)(() => deleteStore.getSnapshot(), [deleteStore]);
			const state = (0, react.useSyncExternalStore)(subscribe, getSnapshot);
			if (state === null) return null;
			const translate = toTranslator(t);
			return (0, react_jsx_runtime.jsx)(PortalProvider, {
				useDocumentPortal,
				children: (0, react_jsx_runtime.jsx)(DeleteConfirmModal, {
					sessionIds: state.sessionIds,
					titleHint: state.titleHint,
					t: translate,
					useDocumentPortal,
					onClose: () => {
						deleteStore.close();
					},
					onDeleted: (result) => {
						if (state.onCompleted !== void 0) {
							state.onCompleted(result);
							return;
						}
						if (result.errors.length === 0) notify?.(translate("contextMenu.deleted", {
							count: result.deletedSessions.length,
							bytes: formatBytes(result.freedBytes)
						}), true);
					},
					refreshHostSessions
				})
			});
		}
		// lib/types/client/actions/delete-store.js
		/**
		* Create one plugin-scoped archive-delete dialog store.
		*
		* A factory (rather than a module singleton) keeps dialog state isolated per
		* plugin instance and per test.
		*/
		function createArchiveDeleteDialogStore() {
			let state = null;
			const listeners = /* @__PURE__ */ new Set();
			const emit = () => {
				for (const listener of [...listeners]) listener();
			};
			return {
				getSnapshot: () => state,
				subscribe(listener) {
					listeners.add(listener);
					return () => {
						listeners.delete(listener);
					};
				},
				open(payload) {
					state = {
						open: true,
						sessionIds: [...payload.sessionIds],
						...payload.titleHint === void 0 ? {} : { titleHint: payload.titleHint },
						...payload.onCompleted === void 0 ? {} : { onCompleted: payload.onCompleted }
					};
					emit();
				},
				close() {
					if (state === null) return;
					state = null;
					emit();
				}
			};
		}
		// lib/types/client/actions/draft-restore.js
		/**
		* Synchronous browser-storage handoff for an executed in-place rollback.
		*
		* The Host truncates the session log and disposes its live handle; the client
		* then writes the recalled text into the conversation draft storage and
		* reloads the page in the same synchronous stack. Nothing here awaits: the
		* reload must observe the already-written draft and must not race a pending
		* connection reconnect (which can trip RemoteJournalStream protocol checks).
		*/
		/** Keys owned by the host Conversation and Workspace navigation stores. */
		const CONVERSATION_KEY_PREFIX = "dsh.conversation.";
		const CURRENT_SESSION_KEY = "dsh.sessions.current";
		function resolveStorage(storage) {
			if (storage !== void 0) return storage;
			if (typeof window !== "undefined") return window.localStorage;
			return globalThis.localStorage;
		}
		function parseObject(raw) {
			if (raw === null) return {};
			try {
				const parsed = JSON.parse(raw);
				if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return parsed;
			} catch {}
			return {};
		}
		/**
		* Overwrite one session's conversation draft while preserving its view state.
		*
		* Writes `dsh.conversation.<sessionId>` with `draft: { text, references: [] }`
		* (plus existing fields, with `view` / `viewRequest` defaulted to null), and
		* points `dsh.sessions.current` at the same session unless it already does.
		* Any storage exception is captured so the dialog can show its fallback view.
		* @param sessionId - session whose draft is being restored.
		* @param text - plain recalled message text to place in the composer.
		* @param storage - optional Storage override; defaults to `window.localStorage`.
		* @returns `{ ok: true }` after both writes, or `{ ok: false, error }`.
		*/
		function writeRollbackDraftToStorage(sessionId, text, storage) {
			try {
				const target = resolveStorage(storage);
				const conversationKey = CONVERSATION_KEY_PREFIX + sessionId;
				const existing = parseObject(target.getItem(conversationKey));
				const next = {
					...existing,
					draft: {
						text,
						references: []
					},
					view: existing.view ?? null,
					viewRequest: existing.viewRequest ?? null
				};
				target.setItem(conversationKey, JSON.stringify(next));
				const currentRaw = target.getItem(CURRENT_SESSION_KEY);
				let currentMatches = false;
				if (currentRaw !== null) try {
					const parsed = JSON.parse(currentRaw);
					currentMatches = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) && parsed.sessionId === sessionId;
				} catch {
					currentMatches = false;
				}
				if (!currentMatches) target.setItem(CURRENT_SESSION_KEY, JSON.stringify({ sessionId }));
				return { ok: true };
			} catch (error) {
				return {
					ok: false,
					error
				};
			}
		}
		/**
		* Write the recalled draft and reload the page synchronously.
		*
		* When the storage write fails the page is intentionally left untouched so
		* the caller can render the selectable-text fallback; only a successful write
		* triggers `reload()` on the same synchronous call stack.
		* @param sessionId - session whose draft is being restored.
		* @param text - plain recalled message text to place in the composer.
		* @param deps - optional Storage and reload overrides (tests).
		* @returns `{ ok: true }` after reload was invoked, or `{ ok: false, error }`.
		*/
		function restoreDraftAndReload(sessionId, text, deps) {
			const written = writeRollbackDraftToStorage(sessionId, text, deps?.storage);
			if (!written.ok) return written;
			const reload = deps?.reload ?? (() => {
				window.location.reload();
			});
			try {
				reload();
			} catch (error) {
				return {
					ok: false,
					error
				};
			}
			return { ok: true };
		}
		// lib/types/client/actions/RollbackConfirmModal.js
		function SessionList({ items, translate }) {
			return (0, react_jsx_runtime.jsx)("ul", {
				className: "dsm-rollback-list",
				children: items.map((item) => {
					const label = item.title ?? shortId(item.sessionId);
					return (0, react_jsx_runtime.jsxs)("li", {
						className: "dsm-rollback-item",
						children: [
							(0, react_jsx_runtime.jsx)(Badge, {
								variant: "outline",
								children: translate(`badge.origin.${item.origin}`)
							}),
							(0, react_jsx_runtime.jsx)("span", {
								className: "dsm-rollback-item-title",
								title: item.sessionId,
								children: label
							}),
							(0, react_jsx_runtime.jsxs)("span", {
								className: "dsm-rollback-item-meta",
								children: [
									shortId(item.sessionId),
									" · ",
									formatBytes(item.sizeBytes)
								]
							})
						]
					}, item.sessionId);
				})
			});
		}
		function ScheduleList({ items, translate }) {
			return (0, react_jsx_runtime.jsx)("ul", {
				className: "dsm-rollback-list",
				children: items.map((task) => (0, react_jsx_runtime.jsxs)("li", {
					className: "dsm-rollback-item",
					children: [
						(0, react_jsx_runtime.jsx)("span", {
							className: "dsm-rollback-item-title",
							children: task.title === "" ? shortId(task.id) : task.title
						}),
						(0, react_jsx_runtime.jsx)(Badge, {
							variant: "neutral",
							children: translate(`delete.modal.schedules.status.${task.status}`)
						}),
						(0, react_jsx_runtime.jsx)(Badge, {
							variant: "outline",
							children: translate(`delete.modal.schedules.relation.${task.relation}`)
						})
					]
				}, task.id))
			});
		}
		/**
		* L1/L2 rollback confirmation dialog backed by {@link ConfirmDialog}.
		*
		* Automatically inspects the rollback scope on open, disables confirmation
		* while hard blockers exist, and renders the recall fallback view when the
		* session was truncated but browser storage could not accept the draft.
		*/
		function RollbackConfirmModal({ sessionId, cutSeq, messageId, t, useDocumentPortal, onClose, restoreDraft = restoreDraftAndReload, writeDraft = writeRollbackDraftToStorage, reload }) {
			const translate = t === void 0 ? toTranslator(void 0) : (key, params) => t(key, params);
			const [preview, setPreview] = (0, react.useState)(null);
			const [inspecting, setInspecting] = (0, react.useState)(true);
			const [inspectError, setInspectError] = (0, react.useState)(null);
			const [executing, setExecuting] = (0, react.useState)(false);
			const [executeError, setExecuteError] = (0, react.useState)(null);
			const [planStale, setPlanStale] = (0, react.useState)(false);
			const [reinspectSeq, setReinspectSeq] = (0, react.useState)(0);
			const [resultView, setResultView] = (0, react.useState)(null);
			const mountedRef = (0, react.useRef)(true);
			const inspectRequestRef = (0, react.useRef)(0);
			const executingRef = (0, react.useRef)(false);
			const targetKey = `${sessionId}:${cutSeq}:${messageId ?? ""}`;
			(0, react.useEffect)(() => {
				mountedRef.current = true;
				return () => {
					mountedRef.current = false;
				};
			}, []);
			(0, react.useEffect)(() => {
				executingRef.current = executing;
			}, [executing]);
			const runInspect = (0, react.useCallback)(async () => {
				const requestId = ++inspectRequestRef.current;
				setInspecting(true);
				setInspectError(null);
				setExecuteError(null);
				setPlanStale(false);
				try {
					const result = await inspectRollback({
						sessionId,
						cutSeq,
						...messageId === void 0 ? {} : { messageId }
					});
					if (!mountedRef.current || requestId !== inspectRequestRef.current) return;
					setPreview(result);
				} catch (error) {
					if (!mountedRef.current || requestId !== inspectRequestRef.current) return;
					setInspectError(error);
				} finally {
					if (mountedRef.current && requestId === inspectRequestRef.current) setInspecting(false);
				}
			}, [
				sessionId,
				cutSeq,
				messageId
			]);
			(0, react.useEffect)(() => {
				setPreview(null);
				setInspectError(null);
				setExecuteError(null);
				setPlanStale(false);
				setResultView(null);
				setReinspectSeq(0);
				runInspect();
			}, [runInspect, targetKey]);
			const requestClose = () => {
				if (executingRef.current) return;
				onClose();
			};
			const reinspect = () => {
				if (executingRef.current) return;
				setReinspectSeq((seq) => seq + 1);
				runInspect();
			};
			const reloadPage = () => {
				if (resultView !== null && resultView.draftError === null) writeDraft(resultView.result.sessionId, resultView.result.recalledText);
				const action = reload ?? (() => {
					window.location.reload();
				});
				try {
					action();
				} catch {}
			};
			const blockersPresent = preview !== null && (preview.blockers.length > 0 || preview.canExecute === false);
			const canExecute = preview !== null && preview.canExecute && preview.blockers.length === 0 && inspectError === null && !inspecting && !executing && !planStale && resultView === null;
			const handleExecute = async () => {
				if (preview === null || !canExecute || executingRef.current) return;
				executingRef.current = true;
				setExecuting(true);
				setExecuteError(null);
				setPlanStale(false);
				let result;
				try {
					result = await executeRollback({
						sessionId,
						cutSeq,
						...messageId === void 0 ? {} : { messageId },
						expectedPlanHash: preview.planHash
					});
				} catch (error) {
					if (!mountedRef.current) return;
					executingRef.current = false;
					setExecuting(false);
					if (error instanceof SessionManagerApiError && error.code === "rollback_plan_stale") setPlanStale(true);
					setExecuteError(error);
					return;
				}
				if (!mountedRef.current) return;
				if ((result.warnings ?? []).length > 0) {
					const written = writeDraft(result.sessionId, result.recalledText);
					executingRef.current = false;
					setExecuting(false);
					setResultView({
						result,
						draftError: written.ok ? null : written.error
					});
					return;
				}
				const restored = reload === void 0 ? restoreDraft(result.sessionId, result.recalledText) : restoreDraft(result.sessionId, result.recalledText, { reload });
				if (restored.ok) return;
				executingRef.current = false;
				setExecuting(false);
				setResultView({
					result,
					draftError: restored.error
				});
			};
			if (resultView !== null) {
				const draftFailed = resultView.draftError !== null;
				const warnings = resultView.result.warnings ?? [];
				const resultTitle = draftFailed ? translate("rollback.modal.fallbackTitle") : translate("rollback.modal.warningsTitle");
				return (0, react_jsx_runtime.jsxs)(Modal, {
					open: true,
					onClose: () => {},
					title: resultTitle,
					closeLabel: translate("panel.closeDialog"),
					dismissible: false,
					maxWidth: 560,
					useDocumentPortal,
					footer: (0, react_jsx_runtime.jsx)(Button, {
						variant: "primary",
						size: "md",
						onClick: reloadPage,
						children: translate("rollback.modal.reloadNow")
					}),
					children: [
						draftFailed ? (0, react_jsx_runtime.jsx)("p", {
							className: "dsm-modal-desc",
							children: translate("rollback.modal.fallbackHint")
						}) : null,
						warnings.length > 0 ? (0, react_jsx_runtime.jsxs)("section", {
							className: "dsm-delete-section",
							"aria-label": translate("rollback.modal.warningsTitle"),
							children: [draftFailed ? (0, react_jsx_runtime.jsx)("h3", {
								className: "dsm-delete-section-title",
								children: translate("rollback.modal.warningsTitle")
							}) : null, (0, react_jsx_runtime.jsx)("ul", {
								className: "dsm-rollback-list",
								children: warnings.map((warning, index) => (0, react_jsx_runtime.jsx)("li", {
									className: "dsm-rollback-item",
									children: (0, react_jsx_runtime.jsx)("span", {
										className: "dsm-rollback-item-title",
										children: warning
									})
								}, `${index}-${warning}`))
							})]
						}) : null,
						(0, react_jsx_runtime.jsxs)("label", {
							className: "dsm-rollback-fallback-field",
							children: [(0, react_jsx_runtime.jsx)("span", {
								className: "dsm-delete-section-title",
								children: translate("rollback.modal.messageLabel")
							}), (0, react_jsx_runtime.jsx)("textarea", {
								className: "dsm-rollback-fallback-text",
								readOnly: true,
								rows: 6,
								value: resultView.result.recalledText
							})]
						})
					]
				});
			}
			const level = preview?.confirmationLevel ?? "L2";
			const dialogTitle = preview?.isFirstUserMessageReset ? translate("rollback.modal.titleFirstReset") : translate("rollback.modal.title");
			const dialogDescription = preview === null ? void 0 : translate("rollback.modal.subtitle", { title: preview.sessionTitle === "" ? sessionId : preview.sessionTitle });
			const confirmLabel = executing ? translate("rollback.modal.confirming") : translate("rollback.modal.confirm");
			const executeErrorTitle = planStale ? translate("rollback.modal.planStaleError") : translate("rollback.modal.executeError", { message: executeError === null ? "" : errorMessage(executeError, translate) });
			return (0, react_jsx_runtime.jsxs)(ConfirmDialog, {
				level,
				open: true,
				title: dialogTitle,
				description: dialogDescription,
				irreversibleText: translate("rollback.modal.irreversible"),
				cancelLabel: translate("rollback.modal.cancel"),
				confirmLabel,
				countdownSeconds: 5,
				countdownResetKey: `${targetKey}:${reinspectSeq}:${preview?.planHash ?? ""}`,
				confirmDisabled: !canExecute,
				busy: executing,
				closeLabel: translate("panel.closeDialog"),
				onCancel: requestClose,
				onConfirm: () => {
					handleExecute();
				},
				extraFooterActions: preview !== null && inspectError === null && executeError === null && !blockersPresent ? (0, react_jsx_runtime.jsx)(Button, {
					variant: "ghost",
					size: "sm",
					icon: (0, react_jsx_runtime.jsx)(IconRefresh, {}),
					onClick: reinspect,
					disabled: inspecting || executing,
					children: translate("rollback.modal.recheck")
				}) : void 0,
				maxWidth: 560,
				useDocumentPortal,
				children: [
					executeError !== null ? (0, react_jsx_runtime.jsx)(Banner, {
						variant: "error",
						title: executeErrorTitle,
						actions: (0, react_jsx_runtime.jsx)(Button, {
							variant: "secondary",
							size: "sm",
							icon: (0, react_jsx_runtime.jsx)(IconRefresh, {}),
							onClick: reinspect,
							disabled: executing,
							children: translate("rollback.modal.recheck")
						})
					}) : null,
					preview === null && inspecting ? (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0, react_jsx_runtime.jsx)("p", {
						className: "dsm-rollback-loading",
						children: translate("rollback.modal.loading")
					}), (0, react_jsx_runtime.jsx)(SkeletonList, {
						rows: 3,
						variant: "secondary",
						ariaLabel: translate("rollback.modal.loading")
					})] }) : null,
					inspectError !== null ? (0, react_jsx_runtime.jsx)(Banner, {
						variant: "error",
						title: translate("rollback.modal.loadError", { message: errorMessage(inspectError, translate) }),
						actions: (0, react_jsx_runtime.jsx)(Button, {
							variant: "secondary",
							size: "sm",
							icon: (0, react_jsx_runtime.jsx)(IconRefresh, {}),
							onClick: reinspect,
							disabled: executing,
							children: translate("rollback.modal.recheck")
						})
					}) : null,
					preview !== null && inspectError === null ? (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
						blockersPresent ? (0, react_jsx_runtime.jsxs)("section", {
							className: "dsm-blocker-box",
							"aria-label": translate("rollback.modal.blockersTitle"),
							children: [
								(0, react_jsx_runtime.jsxs)("div", {
									className: "dsm-blocker-header",
									children: [(0, react_jsx_runtime.jsx)("span", {
										className: "dsm-blocker-title",
										children: translate("rollback.modal.blockersTitle")
									}), executeError === null ? (0, react_jsx_runtime.jsx)(Button, {
										variant: "secondary",
										size: "sm",
										icon: (0, react_jsx_runtime.jsx)(IconRefresh, {}),
										onClick: reinspect,
										disabled: inspecting || executing,
										children: translate("rollback.modal.recheck")
									}) : null]
								}),
								(0, react_jsx_runtime.jsx)("p", {
									className: "dsm-blocker-body",
									children: translate("rollback.modal.blockersHint")
								}),
								(0, react_jsx_runtime.jsx)("ul", {
									className: "dsm-blocker-list",
									children: preview.blockers.map((blocker, index) => (0, react_jsx_runtime.jsxs)("li", {
										className: "dsm-blocker-item",
										children: [
											(0, react_jsx_runtime.jsx)("span", {
												className: "dsm-blocker-session",
												children: blocker.sessionTitle ?? shortId(blocker.sessionId)
											}),
											(0, react_jsx_runtime.jsx)(Badge, {
												variant: "danger",
												children: translate(`delete.modal.blocker.kind.${blocker.kind}`)
											}),
											(0, react_jsx_runtime.jsx)("span", {
												className: "dsm-blocker-detail",
												children: blocker.detail
											})
										]
									}, `${blocker.sessionId}-${blocker.kind}-${index}`))
								}),
								preview.blockers.some((blocker) => blocker.kind === "untracked_live_session") ? (0, react_jsx_runtime.jsx)("p", {
									className: "dsm-blocker-body",
									children: translate("rollback.modal.untrackedHint")
								}) : null
							]
						}) : null,
						(0, react_jsx_runtime.jsxs)("section", {
							className: "dsm-delete-section",
							"aria-label": translate("rollback.modal.messageLabel"),
							children: [(0, react_jsx_runtime.jsx)("h3", {
								className: "dsm-delete-section-title",
								children: translate("rollback.modal.messageLabel")
							}), (0, react_jsx_runtime.jsx)("div", {
								className: "dsm-rollback-preview",
								"data-empty": preview.messagePreview.trim() === "" ? "true" : "false",
								children: preview.messagePreview.trim() === "" ? translate("rollback.modal.emptyText") : preview.messagePreview
							})]
						}),
						(0, react_jsx_runtime.jsx)("p", {
							className: "dsm-rollback-stats",
							children: translate("rollback.modal.statsSummary", {
								turns: preview.removedTurns,
								messages: preview.removedMessages,
								events: preview.removedEvents
							})
						}),
						preview.isFirstUserMessageReset ? (0, react_jsx_runtime.jsx)(Banner, {
							variant: "warn",
							title: translate("rollback.modal.firstResetNotice")
						}) : null,
						preview.rewritesInheritedPrefix ? (0, react_jsx_runtime.jsx)(Banner, {
							variant: "info",
							title: translate("rollback.modal.inheritedNotice")
						}) : null,
						preview.requiresUpgradeToV4 ? (0, react_jsx_runtime.jsx)(Banner, {
							variant: "info",
							title: translate("rollback.modal.upgradeNotice")
						}) : null,
						preview.hasNonTextAttachments ? (0, react_jsx_runtime.jsx)(Banner, {
							variant: "warn",
							title: translate("rollback.modal.attachmentsNotice")
						}) : null,
						(0, react_jsx_runtime.jsx)(Banner, {
							variant: "warn",
							title: translate("rollback.modal.workspaceFilesWarning")
						}),
						preview.deletedSubagents.length > 0 ? (0, react_jsx_runtime.jsxs)("section", {
							className: "dsm-delete-section",
							"aria-label": translate("rollback.modal.deletedSubagentsTitle", { count: preview.deletedSubagents.length }),
							children: [(0, react_jsx_runtime.jsx)("h3", {
								className: "dsm-delete-section-title",
								children: translate("rollback.modal.deletedSubagentsTitle", { count: preview.deletedSubagents.length })
							}), (0, react_jsx_runtime.jsx)(SessionList, {
								items: preview.deletedSubagents,
								translate
							})]
						}) : null,
						preview.deletedSideSessions.length > 0 ? (0, react_jsx_runtime.jsxs)("section", {
							className: "dsm-delete-section",
							"aria-label": translate("rollback.modal.deletedSideTitle", { count: preview.deletedSideSessions.length }),
							children: [(0, react_jsx_runtime.jsx)("h3", {
								className: "dsm-delete-section-title",
								children: translate("rollback.modal.deletedSideTitle", { count: preview.deletedSideSessions.length })
							}), (0, react_jsx_runtime.jsx)(SessionList, {
								items: preview.deletedSideSessions,
								translate
							})]
						}) : null,
						preview.preservedSubagents.length > 0 ? (0, react_jsx_runtime.jsxs)("section", {
							className: "dsm-delete-section",
							"aria-label": translate("rollback.modal.preservedSubagentsTitle", { count: preview.preservedSubagents.length }),
							children: [
								(0, react_jsx_runtime.jsx)("h3", {
									className: "dsm-delete-section-title",
									children: translate("rollback.modal.preservedSubagentsTitle", { count: preview.preservedSubagents.length })
								}),
								(0, react_jsx_runtime.jsx)("p", {
									className: "dsm-delete-section-body",
									children: translate("rollback.modal.preservedSubagentsHint")
								}),
								(0, react_jsx_runtime.jsx)(SessionList, {
									items: preview.preservedSubagents,
									translate
								})
							]
						}) : null,
						preview.preservedDerivedSessions.length > 0 ? (0, react_jsx_runtime.jsxs)("section", {
							className: "dsm-delete-section",
							"aria-label": translate("rollback.modal.preservedDerivedTitle", { count: preview.preservedDerivedSessions.length }),
							children: [(0, react_jsx_runtime.jsx)("h3", {
								className: "dsm-delete-section-title",
								children: translate("rollback.modal.preservedDerivedTitle", { count: preview.preservedDerivedSessions.length })
							}), (0, react_jsx_runtime.jsx)(SessionList, {
								items: preview.preservedDerivedSessions,
								translate
							})]
						}) : null,
						preview.activeSchedules.length > 0 ? (0, react_jsx_runtime.jsxs)("section", {
							className: "dsm-delete-section",
							"aria-label": translate("rollback.modal.schedulesTitle", { count: preview.activeSchedules.length }),
							children: [
								(0, react_jsx_runtime.jsx)("h3", {
									className: "dsm-delete-section-title",
									children: translate("rollback.modal.schedulesTitle", { count: preview.activeSchedules.length })
								}),
								(0, react_jsx_runtime.jsx)("p", {
									className: "dsm-delete-section-body",
									children: translate("rollback.modal.schedulesHint")
								}),
								(0, react_jsx_runtime.jsx)(ScheduleList, {
									items: preview.activeSchedules,
									translate
								})
							]
						}) : null,
						level === "L2" ? (0, react_jsx_runtime.jsxs)("div", {
							className: "dsm-irreversible-strip",
							role: "note",
							children: [(0, react_jsx_runtime.jsx)("span", {
								className: "dsm-irreversible-icon",
								"aria-hidden": "true",
								children: (0, react_jsx_runtime.jsx)(IconWarningTriangle, {})
							}), (0, react_jsx_runtime.jsx)("span", { children: translate("rollback.modal.irreversible") })]
						}) : null
					] }) : null
				]
			});
		}
		const rollbackModalStyles = `
.dsm-rollback-loading {
  margin: 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-rollback-preview {
  margin: 0;
  padding: 10px 12px;
  max-height: clamp(96px, 20vh, 180px);
  overflow-y: auto;
  overscroll-behavior: contain;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 13px;
  line-height: 20px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}

.dsm-rollback-preview[data-empty='true'] {
  color: var(--dsw-alias-label-tertiary);
  font-style: italic;
}

.dsm-rollback-stats {
  margin: 0;
  font-size: 13px;
  line-height: 20px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary);
}

.dsm-rollback-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: clamp(120px, 22vh, 200px);
  margin: 0;
  padding: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  list-style: none;
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}

.dsm-rollback-item {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 8px;
  padding: 6px 8px;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-1);
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-rollback-item-title {
  flex: 1 1 140px;
  min-width: 0;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}

.dsm-rollback-item-meta {
  font-size: 12px;
  line-height: 18px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-tertiary);
  overflow-wrap: anywhere;
}

.dsm-rollback-fallback-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.dsm-rollback-fallback-text {
  box-sizing: border-box;
  width: 100%;
  min-height: 120px;
  max-height: 40vh;
  padding: 8px 10px;
  border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 13px;
  line-height: 20px;
  resize: vertical;
}

.dsm-rollback-fallback-text:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}
`;
		// lib/types/client/actions/RollbackOverlay.js
		/**
		* `shell.overlay` host for the rollback confirmation dialog.
		*
		* Wraps {@link RollbackConfirmModal} in {@link PortalProvider} so the
		* underlying {@link Modal} mounts via `useDocumentPortal()` with
		* `pointer-events: auto` and top inset clearance.
		*/
		function RollbackOverlay({ rollbackStore, t, useDocumentPortal }) {
			const subscribe = (0, react.useCallback)((listener) => rollbackStore.subscribe(listener), [rollbackStore]);
			const getSnapshot = (0, react.useCallback)(() => rollbackStore.getSnapshot(), [rollbackStore]);
			const state = (0, react.useSyncExternalStore)(subscribe, getSnapshot);
			if (state === null) return null;
			const translate = t === void 0 ? toTranslator(void 0) : (key, params) => t(key, params);
			return (0, react_jsx_runtime.jsx)(PortalProvider, {
				useDocumentPortal,
				children: (0, react_jsx_runtime.jsx)(RollbackConfirmModal, {
					sessionId: state.sessionId,
					cutSeq: state.cutSeq,
					messageId: state.messageId,
					t: translate,
					useDocumentPortal,
					onClose: () => {
						rollbackStore.close();
					}
				}, `${state.sessionId}:${state.cutSeq}:${state.messageId ?? ""}`)
			});
		}
		// lib/types/client/actions/UserMessageRollbackAction.js
		const EMPTY_CHAT_SNAPSHOT = {};
		const EMPTY_SESSION_SNAPSHOT = {
			running: false,
			pendingSubmissions: []
		};
		const EMPTY_SESSIONS_SNAPSHOT = { byId: {} };
		const EMPTY_WORKSPACES_SNAPSHOT = { archivedSessionIds: [] };
		function fallbackSelectorHook(snapshot) {
			return (selector) => selector(snapshot);
		}
		const defaultUseChat = fallbackSelectorHook(EMPTY_CHAT_SNAPSHOT);
		const defaultUseSession = fallbackSelectorHook(EMPTY_SESSION_SNAPSHOT);
		const defaultUseSessions = fallbackSelectorHook(EMPTY_SESSIONS_SNAPSHOT);
		const defaultUseWorkspaces = fallbackSelectorHook(EMPTY_WORKSPACES_SNAPSHOT);
		function isRecord(value) {
			return typeof value === "object" && value !== null;
		}
		function readNumber(value) {
			return typeof value === "number" && Number.isFinite(value) ? value : void 0;
		}
		function collectNodes(source) {
			if (source === void 0 || source === null) return [];
			if (Array.isArray(source)) return [...source];
			if (source instanceof Map) return [...source.values()];
			if (typeof source === "object") {
				const candidate = source;
				if (typeof candidate.values === "function") try {
					return [...candidate.values()];
				} catch {
					return [];
				}
			}
			return [];
		}
		function nodeMessageSeq(node, messageId) {
			if (!isRecord(node)) return void 0;
			if (node.kind !== "user") return void 0;
			const data = isRecord(node.data) ? node.data : void 0;
			if ((typeof node.messageId === "string" ? node.messageId : typeof data?.messageId === "string" ? data.messageId : void 0) !== messageId) return void 0;
			return readNumber(data?.seq) ?? readNumber(node.seq) ?? readNumber(node.anchorSeq);
		}
		/**
		* Locate the durable user message node by id across both snapshot projections:
		* the compatibility `legacy.nodes` slice and the live `nodes` store values.
		*/
		function findUserMessageSeq(snapshot, messageId) {
			for (const node of collectNodes(snapshot.legacy?.nodes)) {
				const seq = nodeMessageSeq(node, messageId);
				if (seq !== void 0) return seq;
			}
			for (const node of collectNodes(snapshot.nodes)) {
				const seq = nodeMessageSeq(node, messageId);
				if (seq !== void 0) return seq;
			}
		}
		/**
		* Compact rollback icon button rendered in one user message's action row.
		*
		* Visibility mirrors the host rules: hidden when the backend capability is
		* off, for subagent/side/archived sessions, or when the message has no durable
		* seq. Messages in an inherited prefix remain rollbackable in place; only a
		* running session renders a disabled button with an explanatory tooltip.
		*/
		function UserMessageRollbackAction({ messageId, sessionId, useChat, useSession, useSessions, useWorkspaces, rollbackStore, isSessionSupported, t }) {
			const translate = t === void 0 ? toTranslator(void 0) : (key, params) => t(key, params);
			const chatHook = useChat ?? defaultUseChat;
			const sessionHook = useSession ?? defaultUseSession;
			const sessionsHook = useSessions ?? defaultUseSessions;
			const workspacesHook = useWorkspaces ?? defaultUseWorkspaces;
			const messageSeq = chatHook((snapshot) => findUserMessageSeq(snapshot, messageId));
			const running = sessionHook((snapshot) => snapshot?.running === true || (snapshot?.pendingSubmissions?.length ?? 0) > 0);
			const isSubagentSession = sessionHook((snapshot) => snapshot?.subagent != null);
			const origin = sessionsHook((snapshot) => snapshot?.byId?.[sessionId]?.origin ?? null);
			const archived = workspacesHook((snapshot) => snapshot?.archivedSessionIds?.includes(sessionId) === true);
			const supportedOverride = typeof isSessionSupported === "function" ? isSessionSupported(sessionId) : isSessionSupported;
			const subscribe = (0, react.useCallback)((listener) => {
				if (typeof rollbackStore.subscribe === "function") return rollbackStore.subscribe(listener);
				return () => {};
			}, [rollbackStore]);
			const getCapability = (0, react.useCallback)(() => typeof rollbackStore.getCapability === "function" ? rollbackStore.getCapability() : "available", [rollbackStore]);
			const capability = (0, react.useSyncExternalStore)(subscribe, getCapability);
			(0, react.useEffect)(() => {
				if (supportedOverride === true) return;
				if (typeof rollbackStore.ensureCapability === "function") rollbackStore.ensureCapability();
			}, [rollbackStore, supportedOverride]);
			if (typeof messageId !== "string" || messageId === "") return null;
			if (typeof sessionId !== "string" || sessionId === "") return null;
			if (supportedOverride === false) return null;
			if (supportedOverride !== true && capability !== "available") return null;
			if (origin === "subagent" || origin === "side" || isSubagentSession || archived) return null;
			if (messageSeq === void 0) return null;
			const disabledReason = running ? "running" : null;
			const tooltip = disabledReason === "running" ? translate("rollback.action.disabled.running") : translate("rollback.action.tooltip");
			const label = translate("rollback.action.label");
			return (0, react_jsx_runtime.jsx)("button", {
				type: "button",
				className: "dsm-rollback-action",
				"aria-label": label,
				title: tooltip,
				disabled: disabledReason !== null,
				"aria-disabled": disabledReason !== null || void 0,
				"data-unavailable": disabledReason !== null || void 0,
				"data-rollback-disabled": disabledReason ?? void 0,
				onClick: (event) => {
					event.preventDefault();
					event.stopPropagation();
					if (disabledReason !== null) return;
					rollbackStore.open({
						sessionId,
						cutSeq: messageSeq,
						messageId
					});
				},
				children: (0, react_jsx_runtime.jsx)(IconRollback, {})
			});
		}
		const rollbackActionStyles = `
.dsm-rollback-action {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: calc(28px + var(--dsh-content-font-delta, 0px));
  height: calc(28px + var(--dsh-content-font-delta, 0px));
  padding: 6px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
  transition: background-color var(--ds-transition-duration-fast) var(--ds-ease-in-out),
    color var(--ds-transition-duration-fast) var(--ds-ease-in-out),
    opacity var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}

.dsm-rollback-action svg {
  flex: none;
  width: calc(15px + var(--dsh-content-font-delta, 0px));
  height: calc(15px + var(--dsh-content-font-delta, 0px));
}

@media (hover: hover) {
  .dsm-rollback-action:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-secondary);
  }
}

.dsm-rollback-action:disabled {
  cursor: default;
  opacity: 0.4;
}

@media (hover: hover) {
  .dsm-rollback-action:disabled:hover {
    background: transparent;
    color: var(--dsw-alias-label-tertiary);
  }
}

.dsm-rollback-action:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}

@media (prefers-reduced-motion: reduce) {
  .dsm-rollback-action {
    transition: none;
  }
}
`;
		// lib/types/client/actions/rollback-store.js
		async function defaultProbeCapability() {
			return (await getStatus()).capabilities.rollback === true;
		}
		/**
		* Create one plugin-scoped rollback dialog store.
		*
		* The store also owns the single cached capability probe: every mounted user
		* message action shares one `GET /status` request instead of issuing one per
		* message row.
		* @param options - optional capability probe override for tests.
		* @returns the rollback dialog store.
		*/
		function createRollbackStore(options = {}) {
			let state = null;
			let capability = "unknown";
			let capabilityPromise = null;
			const listeners = /* @__PURE__ */ new Set();
			const emit = () => {
				for (const listener of [...listeners]) listener();
			};
			const probe = options.probeCapability ?? defaultProbeCapability;
			const runProbe = async () => {
				try {
					capability = await probe() ? "available" : "unavailable";
				} catch {
					capability = "unavailable";
				}
				emit();
				return capability;
			};
			return {
				getSnapshot: () => state,
				subscribe(listener) {
					listeners.add(listener);
					return () => {
						listeners.delete(listener);
					};
				},
				open(payload) {
					state = {
						open: true,
						sessionId: payload.sessionId,
						cutSeq: payload.cutSeq,
						...payload.messageId === void 0 ? {} : { messageId: payload.messageId }
					};
					emit();
				},
				close() {
					if (state === null) return;
					state = null;
					emit();
				},
				getCapability: () => capability,
				ensureCapability() {
					if (capability !== "unknown") return Promise.resolve(capability);
					if (capabilityPromise === null) capabilityPromise = runProbe().finally(() => {
						capabilityPromise = null;
					});
					return capabilityPromise;
				},
				resetCapability() {
					capability = "unknown";
					capabilityPromise = null;
					emit();
				}
			};
		}
		// lib/types/client/ui/ProgressBar.js
		/**
		* Accessible progress bar. Values are clamped to the total; an indeterminate
		* bar omits `aria-valuenow` because no meaningful percentage exists.
		*/
		function ProgressBar({ value, total, ariaLabel, status = "running", indeterminate = false, className }) {
			const safeMax = Math.max(1, total);
			const hasKnownTotal = total > 0;
			const clampedValue = hasKnownTotal ? Math.min(Math.max(0, value), total) : 0;
			const percent = hasKnownTotal ? Math.round(clampedValue / total * 100) : 0;
			const trackClasses = [
				"dsm-progress-track",
				indeterminate ? "dsm-progress-track--indeterminate" : void 0,
				className
			].filter(Boolean).join(" ");
			const fillClasses = ["dsm-progress-fill", `dsm-progress-fill--${status}`].join(" ");
			return (0, react_jsx_runtime.jsx)("div", {
				className: trackClasses,
				role: "progressbar",
				"aria-valuemin": 0,
				"aria-valuemax": safeMax,
				"aria-valuenow": !indeterminate && hasKnownTotal ? clampedValue : void 0,
				"aria-label": ariaLabel,
				children: (0, react_jsx_runtime.jsx)("div", {
					className: fillClasses,
					style: indeterminate ? void 0 : { width: `${percent}%` }
				})
			});
		}
		function dotVariantForStatus(status) {
			switch (status) {
				case "completed": return "success";
				case "cancelled": return "warn";
				case "failed": return "danger";
				default: return "active";
			}
		}
		/**
		* Task status card combining a state dot, progress bar, current item, and an
		* optional cancel action that is only enabled while the task is running.
		*/
		function TaskCard({ title, badge, processed, total, progressText, currentItem, onCancel, cancelling = false, cancelLabel, actions, status = "running", indeterminate = false, progressAriaLabel, regionAriaLabel, className }) {
			const percent = total > 0 ? Math.round(Math.min(Math.max(0, processed), total) / total * 100) : 0;
			const resolvedProgressText = progressText !== void 0 ? progressText : `${processed} / ${total} (${percent}%)`;
			const resolvedProgressLabel = progressAriaLabel ?? (typeof title === "string" ? title : "Progress");
			const resolvedRegionLabel = regionAriaLabel ?? (typeof title === "string" ? title : void 0);
			const cardClasses = ["dsm-task-card", className].filter(Boolean).join(" ");
			return (0, react_jsx_runtime.jsxs)("div", {
				className: cardClasses,
				role: "region",
				"aria-label": resolvedRegionLabel,
				children: [
					(0, react_jsx_runtime.jsxs)("div", {
						className: "dsm-task-head",
						children: [(0, react_jsx_runtime.jsxs)("div", {
							className: "dsm-task-info",
							children: [
								(0, react_jsx_runtime.jsx)(StateDot, { variant: dotVariantForStatus(status) }),
								(0, react_jsx_runtime.jsx)("span", {
									className: "dsm-task-title",
									children: title
								}),
								badge,
								(0, react_jsx_runtime.jsx)("span", {
									className: "dsm-task-meta",
									children: resolvedProgressText
								})
							]
						}), actions !== void 0 && actions !== null || onCancel !== void 0 && cancelLabel !== void 0 ? (0, react_jsx_runtime.jsxs)("div", {
							className: "dsm-task-actions",
							children: [actions, onCancel !== void 0 && cancelLabel !== void 0 ? (0, react_jsx_runtime.jsx)(Button, {
								variant: "ghost",
								size: "sm",
								disabled: cancelling || status !== "running",
								onClick: onCancel,
								children: cancelLabel
							}) : null]
						}) : null]
					}),
					(0, react_jsx_runtime.jsx)(ProgressBar, {
						value: processed,
						total,
						status,
						indeterminate,
						ariaLabel: resolvedProgressLabel
					}),
					currentItem !== void 0 && currentItem !== null && currentItem !== "" ? (0, react_jsx_runtime.jsx)("div", {
						className: "dsm-task-current",
						children: currentItem
					}) : null
				]
			});
		}
		const progressBarStyles = `
.dsm-task-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 12px 16px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-layer-1);
}

.dsm-task-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 16px;
}

.dsm-task-info {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
  font-size: 13px;
  line-height: 20px;
}

.dsm-task-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex: none;
}

.dsm-task-title {
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}

.dsm-task-meta {
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
}

.dsm-task-current {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dsm-progress-track {
  width: 100%;
  height: 4px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-module-platform);
  overflow: hidden;
}

.dsm-progress-track--indeterminate .dsm-progress-fill {
  width: 40%;
  animation: dsm-progress-indeterminate 1.4s var(--ds-ease-in-out) infinite;
}

.dsm-progress-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--dsw-alias-state-business-primary);
  transition: width 240ms var(--ds-ease-in-out);
}

.dsm-progress-fill--completed {
  background: var(--dsw-alias-state-success-primary);
}

.dsm-progress-fill--cancelled {
  background: var(--dsw-alias-state-warn-primary);
}

.dsm-progress-fill--failed {
  background: var(--dsw-alias-state-error-primary);
}

@keyframes dsm-progress-indeterminate {
  0% {
    transform: translateX(-100%);
  }
  100% {
    transform: translateX(250%);
  }
}

@media (prefers-reduced-motion: reduce) {
  .dsm-progress-fill {
    transition: none;
  }
  .dsm-progress-track--indeterminate .dsm-progress-fill {
    animation: none;
    width: 100%;
  }
}
`;
		// lib/types/client/ui/Tabs.js
		/**
		* Accessible tab list with roving tabindex and Arrow/Home/End keyboard
		* navigation. Only the selected tab is tabbable; arrow keys move selection and
		* focus together, matching the WAI-ARIA tabs pattern.
		*/
		function Tabs({ tabs, activeTab, onChange, ariaLabel, baseId, className }) {
			const tabRefs = (0, react.useRef)({});
			const onTabKeyDown = (event, index) => {
				if (tabs.length === 0) return;
				let nextIndex = null;
				if (event.key === "ArrowRight") nextIndex = (index + 1) % tabs.length;
				else if (event.key === "ArrowLeft") nextIndex = (index - 1 + tabs.length) % tabs.length;
				else if (event.key === "Home") nextIndex = 0;
				else if (event.key === "End") nextIndex = tabs.length - 1;
				if (nextIndex === null) return;
				event.preventDefault();
				const nextTab = tabs[nextIndex];
				if (nextTab === void 0) return;
				onChange(nextTab.id);
				tabRefs.current[nextTab.id]?.focus();
			};
			const classes = ["dsm-tabs", className].filter(Boolean).join(" ");
			return (0, react_jsx_runtime.jsx)("div", {
				className: classes,
				role: "tablist",
				"aria-label": ariaLabel,
				children: tabs.map((tab, index) => {
					const selected = activeTab === tab.id;
					return (0, react_jsx_runtime.jsx)("button", {
						ref: (node) => {
							tabRefs.current[tab.id] = node;
						},
						type: "button",
						role: "tab",
						id: `${baseId}-tab-${tab.id}`,
						"aria-selected": selected,
						"aria-controls": `${baseId}-panel-${tab.id}`,
						tabIndex: selected ? 0 : -1,
						className: "dsm-tab",
						onClick: () => {
							onChange(tab.id);
						},
						onKeyDown: (event) => {
							onTabKeyDown(event, index);
						},
						children: tab.label
					}, tab.id);
				})
			});
		}
		const tabsStyles = `
.dsm-tabs-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.dsm-tabs {
  position: relative;
  display: inline-grid;
  grid-auto-flow: column;
  grid-auto-columns: minmax(max-content, 1fr);
  padding: 4px;
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-module-platform);
  max-width: 100%;
  overflow-x: auto;
}

.dsm-tab {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 32px;
  padding: 0 16px;
  border: 0;
  border-radius: var(--dsw-radius-md);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-family: inherit;
  font-size: 13px;
  font-weight: 400;
  line-height: 20px;
  white-space: nowrap;
  cursor: pointer;
  transition: color 180ms ease, background-color 180ms ease;
}

.dsm-tab[aria-selected='true'] {
  background: var(--dsw-alias-bg-layer-3);
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l3);
}

@media (hover: hover) {
  .dsm-tab:hover:not([aria-selected='true']):not(:disabled) {
    color: var(--dsw-alias-label-primary);
  }
}

.dsm-tab:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: -2px;
}

@media (prefers-reduced-motion: reduce) {
  .dsm-tab {
    transition: none;
  }
}
`;
		// lib/types/client/ui/BatchBar.js
		/**
		* Batch-action toolbar shown once at least one row is selected. The leading
		* checkbox reflects all/none/indeterminate state, and `actions` hosts the
		* bulk operation buttons.
		*/
		function BatchBar({ selectedCount, totalSelectable, summaryText, invertLabel, selectAllLabel, regionLabel, onToggleAll, onInvert, actions, disabled = false, className }) {
			if (selectedCount <= 0) return null;
			const allSelected = totalSelectable > 0 && selectedCount >= totalSelectable;
			const indeterminate = selectedCount > 0 && selectedCount < totalSelectable;
			const classes = ["dsm-batch-bar", className].filter(Boolean).join(" ");
			return (0, react_jsx_runtime.jsxs)("div", {
				className: classes,
				role: "region",
				"aria-label": regionLabel,
				children: [(0, react_jsx_runtime.jsxs)("div", {
					className: "dsm-batch-left",
					children: [
						(0, react_jsx_runtime.jsx)(Checkbox, {
							checked: allSelected,
							indeterminate,
							disabled: disabled || totalSelectable <= 0,
							ariaLabel: selectAllLabel,
							onChange: () => {
								onToggleAll();
							}
						}),
						(0, react_jsx_runtime.jsx)("span", {
							className: "dsm-batch-count",
							children: summaryText
						}),
						(0, react_jsx_runtime.jsx)(Button, {
							variant: "ghost",
							size: "sm",
							disabled,
							onClick: onInvert,
							children: invertLabel
						})
					]
				}), (0, react_jsx_runtime.jsx)("div", {
					className: "dsm-batch-actions",
					children: actions
				})]
			});
		}
		const batchBarStyles = `
.dsm-batch-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 16px;
  min-height: 40px;
  padding: 6px 12px;
  border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-2);
}

.dsm-batch-left {
  display: flex;
  align-items: center;
  gap: 12px;
}

.dsm-batch-count {
  font-size: 13px;
  font-weight: 500;
  line-height: 20px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary);
}

.dsm-batch-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
`;
		// lib/types/client/ui/EmptyState.js
		/**
		* Centered zero-state block with an optional decorative icon, title,
		* description, and action slot.
		*/
		function EmptyState({ icon, title, description, action, className }) {
			const classes = ["dsm-empty", className].filter(Boolean).join(" ");
			return (0, react_jsx_runtime.jsxs)("div", {
				className: classes,
				children: [
					icon !== void 0 && icon !== null ? (0, react_jsx_runtime.jsx)("span", {
						className: "dsm-empty-icon",
						"aria-hidden": "true",
						children: icon
					}) : null,
					(0, react_jsx_runtime.jsx)("h3", {
						className: "dsm-empty-title",
						children: title
					}),
					description !== void 0 && description !== null && description !== "" ? (0, react_jsx_runtime.jsx)("p", {
						className: "dsm-empty-desc",
						children: description
					}) : null,
					action !== void 0 && action !== null ? (0, react_jsx_runtime.jsx)("div", {
						className: "dsm-empty-action",
						children: action
					}) : null
				]
			});
		}
		const emptyStateStyles = `
.dsm-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 32px 16px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-layer-1);
  text-align: center;
}

.dsm-empty-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: var(--dsw-radius-md);
  border: 0.5px solid var(--dsw-alias-border-l3);
  color: var(--dsw-alias-label-tertiary);
}

.dsm-empty-title {
  margin: 0;
  font-size: 14px;
  font-weight: 500;
  line-height: 20px;
  color: var(--dsw-alias-label-primary);
}

.dsm-empty-desc {
  margin: 0;
  max-width: 440px;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-tertiary);
}

.dsm-empty-action {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  margin-top: 4px;
}
`;
		const INTERACTIVE_TARGET_SELECTOR = "input, button, a, label, select, textarea, [role=\"button\"], [role=\"checkbox\"], [role=\"link\"]";
		/**
		* Decide whether a row click should be ignored by the row's own selection
		* toggle.
		*
		* Returns true for clicks originating on interactive descendants (so nested
		* checkboxes/buttons keep their own behavior) and for clicks made while text
		* is selected (so drag-to-copy does not accidentally toggle selection).
		*/
		function isInteractiveRowClick(event) {
			if (event.target instanceof Element && event.target.closest(INTERACTIVE_TARGET_SELECTOR) !== null) return true;
			if (typeof window !== "undefined") {
				if ((window.getSelection()?.toString() ?? "").length > 0) return true;
			}
			return false;
		}
		/** Rounded container that frames a header and one or more list rows. */
		function ListShell({ className, children, ...rest }) {
			const classes = ["dsm-list-shell", className].filter(Boolean).join(" ");
			return (0, react_jsx_runtime.jsx)("div", {
				className: classes,
				...rest,
				children
			});
		}
		/**
		* Presentational column header for a {@link ListShell}. It is hidden from
		* assistive technology because each row exposes its own labels.
		*/
		function ListHeader({ variant = "upgrade", className, children, ...rest }) {
			const classes = [
				"dsm-list-header",
				variant !== "upgrade" ? `dsm-list-header--${variant}` : void 0,
				className
			].filter(Boolean).join(" ");
			return (0, react_jsx_runtime.jsx)("div", {
				className: classes,
				"aria-hidden": "true",
				...rest,
				children
			});
		}
		/**
		* Selectable list row. A plain click anywhere outside interactive descendants
		* invokes `onToggle`; the row itself stays a non-button container so it can
		* host checkboxes and action buttons without nested-interactive violations.
		*/
		function ListRow({ variant = "upgrade", selected = false, disabled = false, onToggle, onClick, className, children, ...rest }) {
			const classes = [
				"dsm-list-row",
				variant !== "upgrade" ? `dsm-list-row--${variant}` : void 0,
				className
			].filter(Boolean).join(" ");
			return (0, react_jsx_runtime.jsx)("div", {
				className: classes,
				"data-selected": selected ? "true" : "false",
				"data-disabled": disabled ? "true" : "false",
				onClick: (event) => {
					onClick?.(event);
					if (disabled || onToggle === void 0) return;
					if (isInteractiveRowClick(event)) return;
					onToggle();
				},
				...rest,
				children
			});
		}
		/**
		* Compact secondary row for drawer contents (file or event details), rendered
		* as a list item by default or as a div when nested inside custom markup.
		*/
		function SubRow({ variant = "file", as = "li", className, children, ...rest }) {
			const classes = [
				"dsm-subrow",
				variant !== "file" ? `dsm-subrow--${variant}` : void 0,
				className
			].filter(Boolean).join(" ");
			if (as === "div") return (0, react_jsx_runtime.jsx)("div", {
				className: classes,
				...rest,
				children
			});
			return (0, react_jsx_runtime.jsx)("li", {
				className: classes,
				...rest,
				children
			});
		}
		/**
		* Collapsible detail drawer attached below a row. `keepMounted` keeps the
		* subtree in the DOM (hidden) so stateful children are preserved while closed.
		*/
		function ListDrawer({ open = true, keepMounted = false, footer, className, children, ...rest }) {
			if (!open && !keepMounted) return null;
			const classes = ["dsm-drawer", className].filter(Boolean).join(" ");
			return (0, react_jsx_runtime.jsxs)("div", {
				className: classes,
				hidden: !open,
				...rest,
				children: [children, footer !== void 0 && footer !== null ? (0, react_jsx_runtime.jsx)("p", {
					className: "dsm-drawer-foot",
					children: footer
				}) : null]
			});
		}
		/**
		* Renders items as a plain list below `threshold` and as a windowed
		* virtualized list above it, keeping both modes on the same markup contract.
		*/
		function VirtualList({ items, estimateSize = 40, overscan = 8, maxHeight = 480, threshold = 200, getItemKey, renderItem, className, listClassName, ariaLabel }) {
			const scrollRef = (0, react.useRef)(null);
			const isVirtualized = items.length > threshold;
			const initialHeight = typeof maxHeight === "number" ? maxHeight : 480;
			const virtualizer = (0, _tanstack_react_virtual.useVirtualizer)({
				count: isVirtualized ? items.length : 0,
				getScrollElement: () => scrollRef.current,
				estimateSize: () => estimateSize,
				overscan,
				initialRect: {
					width: 800,
					height: initialHeight
				},
				getItemKey: (index) => {
					const item = items[index];
					if (item !== void 0 && getItemKey !== void 0) return getItemKey(item, index);
					return index;
				}
			});
			if (!isVirtualized) {
				const listClasses = [
					"dsm-list",
					listClassName,
					className
				].filter(Boolean).join(" ");
				return (0, react_jsx_runtime.jsx)("ul", {
					className: listClasses,
					"aria-label": ariaLabel,
					children: items.map((item, index) => (0, react_jsx_runtime.jsx)("li", {
						className: "dsm-list-item",
						children: renderItem(item, index)
					}, getItemKey !== void 0 ? getItemKey(item, index) : index))
				});
			}
			const scrollClasses = ["dsm-virtual-scroll", className].filter(Boolean).join(" ");
			const listClasses = [
				"dsm-list",
				"dsm-virtual-list",
				listClassName
			].filter(Boolean).join(" ");
			const resolvedMaxHeight = typeof maxHeight === "number" ? `${maxHeight}px` : maxHeight;
			return (0, react_jsx_runtime.jsx)("div", {
				ref: scrollRef,
				className: scrollClasses,
				style: { maxHeight: resolvedMaxHeight },
				children: (0, react_jsx_runtime.jsx)("ul", {
					className: listClasses,
					"aria-label": ariaLabel,
					style: {
						height: `${virtualizer.getTotalSize()}px`,
						position: "relative"
					},
					children: virtualizer.getVirtualItems().map((virtualItem) => {
						const item = items[virtualItem.index];
						if (item === void 0) return null;
						return (0, react_jsx_runtime.jsx)("li", {
							ref: virtualizer.measureElement,
							"data-index": virtualItem.index,
							className: "dsm-list-item dsm-virtual-item",
							style: {
								position: "absolute",
								top: 0,
								left: 0,
								width: "100%",
								transform: `translateY(${virtualItem.start}px)`
							},
							children: renderItem(item, virtualItem.index)
						}, virtualItem.key);
					})
				})
			});
		}
		const listRowStyles = `
.dsm-list-shell {
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-base);
  overflow: hidden;
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}

.dsm-list-header {
  display: grid;
  grid-template-columns: 28px minmax(0, 1fr) 96px 88px 80px 72px;
  align-items: center;
  gap: 12px;
  min-height: 32px;
  padding: 0 12px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l3);
  background: var(--dsw-alias-bg-layer-1);
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}

.dsm-list-header--oldgen {
  grid-template-columns: 28px minmax(0, 1fr) 112px 88px 72px;
}

.dsm-list-header--archive {
  grid-template-columns: 28px minmax(0, 1fr) 96px 88px 104px;
}

.dsm-list-header--attachments {
  grid-template-columns: 28px minmax(0, 1fr) 96px 88px 72px;
}

.dsm-list-header--search {
  grid-template-columns: minmax(0, 1fr) 88px 80px;
}

.dsm-col-right {
  text-align: right;
  justify-self: end;
}

.dsm-list {
  margin: 0;
  padding: 0;
  list-style: none;
}

.dsm-virtual-scroll {
  overflow-y: auto;
  overscroll-behavior: contain;
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}

.dsm-virtual-list {
  width: 100%;
}

.dsm-list-item + .dsm-list-item {
  border-top: 0.5px solid var(--dsw-alias-border-l3);
}

.dsm-virtual-item {
  border-top: 0.5px solid var(--dsw-alias-border-l3);
}

.dsm-virtual-item[data-index='0'] {
  border-top: 0;
}

.dsm-list-row {
  display: grid;
  grid-template-columns: 28px minmax(0, 1fr) 96px 88px 80px 72px;
  align-items: center;
  gap: 12px;
  min-height: 40px;
  padding: 8px 12px;
  cursor: pointer;
  transition: background-color var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}

.dsm-list-row--oldgen {
  grid-template-columns: 28px minmax(0, 1fr) 112px 88px 72px;
}

.dsm-list-row--archive {
  grid-template-columns: 28px minmax(0, 1fr) 96px 88px 104px;
}

.dsm-list-row--attachments {
  grid-template-columns: 28px minmax(0, 1fr) 96px 88px 72px;
}

.dsm-list-row--search {
  grid-template-columns: minmax(0, 1fr) auto;
}

.dsm-list-row[data-disabled='true'] {
  cursor: default;
}

.dsm-list-row[data-selected='true'] {
  background: var(--dsw-alias-bg-multi-select);
}

@media (hover: hover) {
  .dsm-list-row:not([data-disabled='true']):not([data-selected='true']):hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}

.dsm-row-main {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.dsm-row-title-line {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.dsm-row-title {
  font-size: 14px;
  font-weight: 400;
  line-height: 20px;
  color: var(--dsw-alias-label-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dsm-row-id {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  white-space: nowrap;
}

.dsm-row-hint {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}

.dsm-row-version {
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.dsm-row-size {
  font-size: 13px;
  font-weight: 500;
  line-height: 20px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary);
  text-align: right;
  white-space: nowrap;
}

.dsm-row-time {
  font-size: 12px;
  line-height: 18px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-tertiary);
  text-align: right;
  white-space: nowrap;
}

.dsm-row-actions {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 4px;
}

.dsm-drawer {
  padding: 4px 12px 12px 48px;
  border-top: 0.5px solid var(--dsw-alias-border-l3);
  background: var(--dsw-alias-bg-layer-1);
}

.dsm-drawer-meta {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px 0;
}

.dsm-drawer-meta + .dsm-sublist,
.dsm-drawer-meta + .dsm-skeleton-list,
.dsm-drawer-meta + .dsm-banner,
.dsm-drawer-meta + .dsm-empty {
  margin-top: 4px;
  padding-top: 8px;
  border-top: 0.5px solid var(--dsw-alias-border-l3);
}

.dsm-drawer-meta-row {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
  font-size: 12px;
  line-height: 18px;
}

.dsm-drawer-meta-label {
  flex: none;
  color: var(--dsw-alias-label-tertiary);
}

.dsm-drawer-meta-value {
  min-width: 0;
  color: var(--dsw-alias-label-secondary);
  overflow-wrap: anywhere;
  user-select: text;
}

.dsm-sublist {
  margin: 0;
  padding: 0;
  list-style: none;
}

.dsm-subrow {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 88px 88px;
  align-items: center;
  gap: 12px;
  min-height: 32px;
  padding: 4px 0;
  font-size: 13px;
  line-height: 20px;
}

.dsm-subrow--event {
  grid-template-columns: 64px minmax(0, 1fr) 88px;
}

.dsm-subrow + .dsm-subrow {
  border-top: 0.5px solid var(--dsw-alias-border-l3);
}

.dsm-subrow-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-primary);
}

.dsm-subrow-size {
  text-align: right;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary);
}

.dsm-drawer-foot {
  margin: 8px 0 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@media (max-width: 767px) {
  .dsm-list-header,
  .dsm-list-row,
  .dsm-list-header--oldgen,
  .dsm-list-row--oldgen,
  .dsm-list-header--attachments,
  .dsm-list-row--attachments {
    grid-template-columns: 28px minmax(0, 1fr) 76px 64px;
  }
  .dsm-list-header--archive,
  .dsm-list-row--archive {
    grid-template-columns: 28px minmax(0, 1fr) 76px 104px;
  }
  .dsm-col-ver,
  .dsm-col-time,
  .dsm-row-version,
  .dsm-row-time {
    display: none;
  }
  .dsm-drawer {
    padding-left: 20px;
  }
  .dsm-subrow--event {
    grid-template-columns: 56px minmax(0, 1fr);
  }
}

@media (prefers-reduced-motion: reduce) {
  .dsm-list-row {
    transition: none;
  }
}
`;
		// lib/types/client/ui/MetricsStrip.js
		/**
		* Compact grid of labelled metrics. Defaults to four columns, or three when
		* three items are supplied; item tones map to semantic status colors.
		*/
		function MetricsStrip({ items, columns, ariaLabel, className }) {
			const classes = [
				"dsm-metrics-strip",
				(columns ?? (items.length === 3 ? 3 : 4)) === 3 ? "dsm-metrics-strip--3" : void 0,
				className
			].filter(Boolean).join(" ");
			return (0, react_jsx_runtime.jsx)("div", {
				className: classes,
				"aria-label": ariaLabel,
				children: items.map((item, index) => {
					const tone = item.tone ?? "default";
					const valueClass = [
						"dsm-metric-value",
						"dsm-num",
						tone !== "default" ? `dsm-metric-value--${tone}` : void 0
					].filter(Boolean).join(" ");
					return (0, react_jsx_runtime.jsxs)("div", {
						className: "dsm-metric-cell",
						children: [
							(0, react_jsx_runtime.jsx)("span", {
								className: "dsm-metric-label",
								children: item.label
							}),
							(0, react_jsx_runtime.jsx)("span", {
								className: valueClass,
								children: item.value
							}),
							item.hint !== void 0 && item.hint !== null && item.hint !== "" ? (0, react_jsx_runtime.jsx)("span", {
								className: "dsm-metric-hint",
								children: item.hint
							}) : null
						]
					}, index);
				})
			});
		}
		const metricsStripStyles = `
.dsm-metrics-strip {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-layer-1);
  overflow: hidden;
}

.dsm-metrics-strip--3 {
  grid-template-columns: repeat(3, minmax(0, 1fr));
}

.dsm-metric-cell {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 12px 16px;
  min-width: 0;
}

.dsm-metric-cell + .dsm-metric-cell {
  border-left: 0.5px solid var(--dsw-alias-border-l3);
}

.dsm-metric-label {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}

.dsm-metric-value {
  font-size: 16px;
  font-weight: 500;
  line-height: 24px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary);
}

.dsm-metric-hint {
  font-size: 12px;
  line-height: 18px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-tertiary);
}

.dsm-metric-value--warn {
  color: var(--dsw-alias-state-warn-primary);
}

.dsm-metric-value--danger {
  color: var(--dsw-alias-state-error-primary);
}

.dsm-metric-value--success {
  color: var(--dsw-alias-state-success-primary);
}

@media (max-width: 767px) {
  .dsm-metrics-strip,
  .dsm-metrics-strip--3 {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .dsm-metric-cell + .dsm-metric-cell {
    border-left: 0;
  }
  .dsm-metric-cell:nth-child(even) {
    border-left: 0.5px solid var(--dsw-alias-border-l3);
  }
  .dsm-metric-cell:nth-child(n + 3) {
    border-top: 0.5px solid var(--dsw-alias-border-l3);
  }
}
`;
		// lib/types/client/ui/SearchInput.js
		/**
		* Search input with a leading icon and an optional clear button that appears
		* only when a value is present and `onClear` is supplied.
		*/
		const SearchInput = (0, react.forwardRef)(function SearchInput({ size = "md", value, onClear, clearLabel, className, containerClassName, ...rest }, ref) {
			const showClear = typeof value === "string" && value.length > 0 && onClear !== void 0;
			const boxClasses = ["dsm-search-box", containerClassName].filter(Boolean).join(" ");
			const inputClasses = [
				"dsm-input",
				"dsm-input--search",
				size !== "md" ? `dsm-input--${size}` : void 0,
				showClear ? "dsm-input--clearable" : void 0,
				className
			].filter(Boolean).join(" ");
			return (0, react_jsx_runtime.jsxs)("div", {
				className: boxClasses,
				children: [
					(0, react_jsx_runtime.jsx)("span", {
						className: "dsm-search-icon",
						"aria-hidden": "true",
						children: (0, react_jsx_runtime.jsx)(IconSearch, { size: 16 })
					}),
					(0, react_jsx_runtime.jsx)("input", {
						ref,
						type: "search",
						className: inputClasses,
						value,
						...rest
					}),
					showClear ? (0, react_jsx_runtime.jsx)("button", {
						type: "button",
						className: "dsm-search-clear",
						"aria-label": clearLabel ?? "Clear",
						onClick: onClear,
						children: (0, react_jsx_runtime.jsx)(IconClose, {
							size: 12,
							strokeWidth: 1.5
						})
					}) : null
				]
			});
		});
		const searchInputStyles = `
.dsm-search-box {
  position: relative;
  display: inline-flex;
  align-items: center;
  width: 240px;
  max-width: 100%;
}

.dsm-search-icon {
  position: absolute;
  left: 12px;
  color: var(--dsw-alias-label-tertiary);
  pointer-events: none;
  display: inline-flex;
}

.dsm-input {
  width: 100%;
  height: 32px;
  padding: 0 12px;
  border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 13px;
  line-height: 20px;
}

.dsm-input::-webkit-search-cancel-button {
  -webkit-appearance: none;
  appearance: none;
}

.dsm-input--sm {
  height: 28px;
  font-size: 12px;
  line-height: 18px;
  border-radius: var(--dsw-radius-sm);
}

.dsm-input--lg {
  height: 40px;
  padding: 0 12px;
  font-size: 14px;
  line-height: 20px;
}

.dsm-input--search {
  padding-left: 32px;
}

.dsm-input--clearable {
  padding-right: 32px;
}

.dsm-input::placeholder {
  color: var(--dsw-alias-label-tertiary);
}

.dsm-input:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}

.dsm-search-clear {
  position: absolute;
  right: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
}

@media (hover: hover) {
  .dsm-search-clear:hover {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}

.dsm-search-clear:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}

@media (max-width: 767px) {
  .dsm-search-box {
    width: 100%;
  }
}

@media (pointer: coarse) {
  .dsm-input {
    font-size: 16px;
  }
}
`;
		// lib/types/client/ui/SectionHeader.js
		/**
		* Section heading row with optional description and right-aligned actions;
		* `titleId` lets the enclosing section reference the heading via
		* `aria-labelledby`.
		*/
		function SectionHeader({ title, titleId, description, actions, className }) {
			const classes = ["dsm-section-head", className].filter(Boolean).join(" ");
			return (0, react_jsx_runtime.jsxs)("div", {
				className: classes,
				children: [(0, react_jsx_runtime.jsxs)("div", {
					className: "dsm-section-heading",
					children: [(0, react_jsx_runtime.jsx)("h2", {
						className: "dsm-section-title",
						id: titleId,
						children: title
					}), description !== void 0 && description !== null && description !== "" ? (0, react_jsx_runtime.jsx)("p", {
						className: "dsm-section-desc",
						children: description
					}) : null]
				}), actions !== void 0 && actions !== null ? (0, react_jsx_runtime.jsx)("div", {
					className: "dsm-section-actions",
					children: actions
				}) : null]
			});
		}
		const sectionHeaderStyles = `
.dsm-section-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px 16px;
}

.dsm-section-heading {
  flex: 1 1 300px;
  min-width: 0;
}

.dsm-section-title {
  margin: 0;
  font-size: 16px;
  font-weight: 500;
  line-height: 24px;
  color: var(--dsw-alias-label-primary);
}

.dsm-section-desc {
  margin: 4px 0 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-section-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
}
`;
		// lib/types/client/ui/SortSelect.js
		/**
		* Native select wrapper for choosing a sort order; options and their labels
		* are supplied by the caller so sorting stays localizable.
		*/
		function SortSelect({ value, options, onChange, ariaLabel, disabled = false, className }) {
			const wrapperClass = ["dsm-sort-select", className].filter(Boolean).join(" ");
			return (0, react_jsx_runtime.jsx)("div", {
				className: wrapperClass,
				children: (0, react_jsx_runtime.jsx)("select", {
					className: "dsm-select",
					value,
					"aria-label": ariaLabel,
					disabled,
					onChange: (event) => {
						onChange(event.target.value);
					},
					children: options.map((option) => (0, react_jsx_runtime.jsx)("option", {
						value: option.value,
						children: option.label
					}, option.value))
				})
			});
		}
		const sortSelectStyles = `
.dsm-sort-select {
  display: inline-flex;
  align-items: center;
}
`;
		// lib/types/client/panel/list-sort.js
		/** Compare two display strings deterministically using locale collation. */
		function compareText(a, b) {
			return a.localeCompare(b);
		}
		/**
		* Compare two nullable numeric timestamps/values, always placing `null` and
		* `undefined` after concrete numbers regardless of sort direction.
		*/
		function compareNullableNumber(a, b, direction) {
			const aMissing = a === null || a === void 0;
			const bMissing = b === null || b === void 0;
			if (aMissing && bMissing) return 0;
			if (aMissing) return 1;
			if (bMissing) return -1;
			return direction === "asc" ? a - b : b - a;
		}
		/** Return a shallow-copied array sorted with the provided comparator. */
		function sortItems(items, compare) {
			return [...items].sort(compare);
		}
		// lib/types/client/panel/selection.js
		/**
		* Return every id in `selectableIds` that is not currently in `selected`.
		* Hidden or non-selectable ids outside `selectableIds` are automatically dropped.
		*/
		function invertSelection(selected, selectableIds) {
			const next = /* @__PURE__ */ new Set();
			for (const id of selectableIds) if (!selected.has(id)) next.add(id);
			return next;
		}
		// lib/types/client/panel/ArchiveDeleteSection.js
		function matchesFilter$1(session, query) {
			if (query === "") return true;
			return [
				session.title ?? "",
				session.sessionId,
				session.workspaceTitle ?? "",
				session.workspaceId ?? "",
				session.cwd ?? ""
			].join("\n").toLowerCase().includes(query);
		}
		/**
		* Archive cleanup section: lists archived sessions sorted by size descending,
		* supports search and multi-select with {@link BatchBar}, and opens the shared
		* L1/L2 {@link DeleteConfirmModal} for single or batch physical deletion.
		*/
		function ArchiveDeleteSection({ t, refreshToken = 0, writeDisabled = false, refreshHostSessions, notify, onSummaryChange, onTasksActivity }) {
			const translate = t ?? toTranslator(void 0);
			const headingId = (0, react.useId)();
			const [scan, setScan] = (0, react.useState)(null);
			const [loading, setLoading] = (0, react.useState)(true);
			const [loadError, setLoadError] = (0, react.useState)(null);
			const [filter, setFilter] = (0, react.useState)("");
			const [sortOrder, setSortOrder] = (0, react.useState)("size-desc");
			const [selectedIds, setSelectedIds] = (0, react.useState)(() => /* @__PURE__ */ new Set());
			const [expandedIds, setExpandedIds] = (0, react.useState)(() => /* @__PURE__ */ new Set());
			const [unarchiving, setUnarchiving] = (0, react.useState)(false);
			const [pendingIds, setPendingIds] = (0, react.useState)(null);
			const [pendingTitle, setPendingTitle] = (0, react.useState)(void 0);
			const [result, setResult] = (0, react.useState)(null);
			const mountedRef = (0, react.useRef)(true);
			const notifyRef = (0, react.useRef)(notify);
			const onSummaryChangeRef = (0, react.useRef)(onSummaryChange);
			const onTasksActivityRef = (0, react.useRef)(onTasksActivity);
			const translateRef = (0, react.useRef)(translate);
			(0, react.useEffect)(() => {
				mountedRef.current = true;
				return () => {
					mountedRef.current = false;
				};
			}, []);
			(0, react.useEffect)(() => {
				notifyRef.current = notify;
			}, [notify]);
			(0, react.useEffect)(() => {
				onSummaryChangeRef.current = onSummaryChange;
			}, [onSummaryChange]);
			(0, react.useEffect)(() => {
				translateRef.current = translate;
			}, [translate]);
			(0, react.useEffect)(() => {
				onTasksActivityRef.current = onTasksActivity;
			}, [onTasksActivity]);
			const load = (0, react.useCallback)(async (isCancelled = () => false) => {
				if (isCancelled() || !mountedRef.current) return;
				setLoading(true);
				setLoadError(null);
				try {
					const next = await listArchived();
					if (isCancelled() || !mountedRef.current) return;
					setScan(next);
					setSelectedIds((prev) => new Set([...prev].filter((id) => next.sessions.some((session) => session.sessionId === id))));
					setExpandedIds((prev) => new Set([...prev].filter((id) => next.sessions.some((session) => session.sessionId === id))));
				} catch (error) {
					if (isCancelled() || !mountedRef.current) return;
					setLoadError(error);
				} finally {
					if (!isCancelled() && mountedRef.current) setLoading(false);
				}
			}, []);
			(0, react.useEffect)(() => {
				let cancelled = false;
				load(() => cancelled);
				return () => {
					cancelled = true;
				};
			}, [load, refreshToken]);
			const sortedSessions = (0, react.useMemo)(() => {
				return sortItems(scan?.sessions ?? [], (a, b) => {
					switch (sortOrder) {
						case "size-asc": return a.sizeBytes - b.sizeBytes;
						case "created-desc": return compareNullableNumber(a.createdAt, b.createdAt, "desc");
						case "created-asc": return compareNullableNumber(a.createdAt, b.createdAt, "asc");
						case "title-asc": return compareText(a.title || a.sessionId, b.title || b.sessionId);
						case "title-desc": return compareText(b.title || b.sessionId, a.title || a.sessionId);
						default: return b.sizeBytes - a.sizeBytes;
					}
				});
			}, [scan?.sessions, sortOrder]);
			const sortOptions = (0, react.useMemo)(() => [
				{
					value: "size-desc",
					label: translate("panel.sort.sizeDesc")
				},
				{
					value: "size-asc",
					label: translate("panel.sort.sizeAsc")
				},
				{
					value: "created-desc",
					label: translate("panel.sort.createdDesc")
				},
				{
					value: "created-asc",
					label: translate("panel.sort.createdAsc")
				},
				{
					value: "title-asc",
					label: translate("panel.sort.titleAsc")
				},
				{
					value: "title-desc",
					label: translate("panel.sort.titleDesc")
				}
			], [translate]);
			const normalizedFilter = filter.trim().toLowerCase();
			const visibleSessions = (0, react.useMemo)(() => sortedSessions.filter((session) => matchesFilter$1(session, normalizedFilter)), [sortedSessions, normalizedFilter]);
			(0, react.useEffect)(() => {
				const visibleSet = new Set(visibleSessions.map((s) => s.sessionId));
				setSelectedIds((prev) => {
					let changed = false;
					const next = /* @__PURE__ */ new Set();
					for (const id of prev) if (visibleSet.has(id)) next.add(id);
					else changed = true;
					return changed ? next : prev;
				});
			}, [visibleSessions]);
			const totalBytes = scan?.totalBytes ?? 0;
			(0, react.useEffect)(() => {
				onSummaryChangeRef.current?.({
					totalBytes,
					reclaimableBytes: totalBytes
				});
			}, [totalBytes]);
			const selectedSessions = (0, react.useMemo)(() => visibleSessions.filter((session) => selectedIds.has(session.sessionId)), [visibleSessions, selectedIds]);
			const localUnsupported = scan?.backend === "unsupported" || loadError instanceof SessionManagerApiError && loadError.code === "unsupported_backend";
			const writeBlocked = writeDisabled || localUnsupported;
			const toggleSession = (sessionId) => {
				setSelectedIds((prev) => {
					const next = new Set(prev);
					if (next.has(sessionId)) next.delete(sessionId);
					else next.add(sessionId);
					return next;
				});
			};
			const toggleExpanded = (sessionId) => {
				setExpandedIds((prev) => {
					const next = new Set(prev);
					if (next.has(sessionId)) next.delete(sessionId);
					else next.add(sessionId);
					return next;
				});
			};
			const toggleAllVisible = () => {
				if (writeBlocked) return;
				const allSelected = visibleSessions.length > 0 && visibleSessions.every((session) => selectedIds.has(session.sessionId));
				setSelectedIds((prev) => {
					const next = new Set(prev);
					if (allSelected) for (const session of visibleSessions) next.delete(session.sessionId);
					else for (const session of visibleSessions) next.add(session.sessionId);
					return next;
				});
			};
			const handleInvertSelection = () => {
				if (writeBlocked) return;
				setSelectedIds((prev) => invertSelection(prev, visibleSessions.map((session) => session.sessionId)));
			};
			const handleUnarchive = async (sessionIds) => {
				if (writeBlocked || unarchiving || sessionIds.length === 0) return;
				setUnarchiving(true);
				try {
					const next = await unarchiveArchived({ sessionIds });
					if (!mountedRef.current) return;
					const removedSet = /* @__PURE__ */ new Set([...next.unarchivedSessionIds, ...next.skippedSessionIds]);
					if (removedSet.size > 0) setSelectedIds((prev) => new Set([...prev].filter((id) => !removedSet.has(id))));
					if (next.errors.length > 0) {
						if (next.unarchivedSessionIds.length > 0) notifyRef.current?.(translateRef.current("archive.notifyUnarchivedPartial", {
							unarchived: next.unarchivedSessionIds.length,
							failed: next.errors.length
						}), false);
						else {
							const detail = next.errors.map((item) => item.message).join("; ");
							notifyRef.current?.(translateRef.current("archive.unarchiveFailed", { error: detail }), false);
						}
					} else if (next.unarchivedSessionIds.length === 0 && next.skippedSessionIds.length > 0) notifyRef.current?.(translateRef.current("archive.notifyUnarchivedSkipped", { skipped: next.skippedSessionIds.length }), true);
					else notifyRef.current?.(translateRef.current("archive.notifyUnarchived", { count: next.unarchivedSessionIds.length }), true);
					onTasksActivityRef.current?.();
					load();
					if (next.unarchivedSessionIds.length > 0) refreshHostSessions?.();
				} catch (error) {
					if (!mountedRef.current) return;
					notifyRef.current?.(translateRef.current("archive.unarchiveFailed", { error: errorMessage(error, translateRef.current) }), false);
				} finally {
					if (mountedRef.current) setUnarchiving(false);
				}
			};
			const openSingleDelete = (session) => {
				if (writeBlocked) return;
				setPendingIds([session.sessionId]);
				setPendingTitle(session.title ?? void 0);
			};
			const openBatchDelete = () => {
				if (writeBlocked || selectedSessions.length === 0) return;
				setPendingIds(selectedSessions.map((session) => session.sessionId));
				setPendingTitle(selectedSessions.length === 1 ? selectedSessions[0]?.title ?? void 0 : void 0);
			};
			const handleDeleted = (next) => {
				const deletedSet = new Set(next.deletedSessions.map((item) => item.sessionId));
				setSelectedIds((prev) => new Set([...prev].filter((id) => !deletedSet.has(id))));
				if (next.errors.length === 0) {
					setResult(null);
					notifyRef.current?.(translateRef.current("archive.notifyDone", {
						count: next.deletedSessions.length,
						bytes: formatBytes(next.freedBytes)
					}), true);
				} else setResult(next);
				load();
				refreshHostSessions?.();
			};
			const domainEntries = Object.entries(result?.cleanedDomains ?? {});
			const metricItems = scan ? [
				{
					label: translate("archive.metric.archived"),
					value: scan.totalArchived
				},
				{
					label: translate("archive.metric.cascade"),
					value: scan.totalCascadeDescendants
				},
				{
					label: translate("archive.metric.reclaimable"),
					value: formatBytes(scan.totalBytes),
					tone: scan.totalBytes > 0 ? "warn" : "default"
				},
				{
					label: translate("archive.metric.live"),
					value: scan.liveCount,
					tone: scan.liveCount > 0 ? "warn" : "default"
				}
			] : [];
			return (0, react_jsx_runtime.jsxs)("section", {
				className: "dsm-section",
				"aria-labelledby": headingId,
				children: [
					(0, react_jsx_runtime.jsx)(SectionHeader, {
						title: translate("archive.title"),
						titleId: headingId,
						description: translate("archive.description"),
						actions: (0, react_jsx_runtime.jsx)(Button, {
							variant: "secondary",
							size: "sm",
							icon: (0, react_jsx_runtime.jsx)(IconRefresh, {}),
							onClick: () => {
								load();
							},
							disabled: loading,
							children: loading ? translate("panel.loading") : translate("archive.refresh")
						})
					}),
					localUnsupported ? (0, react_jsx_runtime.jsx)(Banner, {
						variant: "warn",
						title: translate("status.unsupported.title"),
						description: translate("archive.unsupported")
					}) : null,
					loadError && !localUnsupported ? (0, react_jsx_runtime.jsx)(Banner, {
						variant: "error",
						title: translate("archive.loadError", { message: errorMessage(loadError, translate) }),
						actions: (0, react_jsx_runtime.jsx)(Button, {
							variant: "secondary",
							size: "sm",
							icon: (0, react_jsx_runtime.jsx)(IconRefresh, {}),
							onClick: () => {
								load();
							},
							children: translate("panel.retry")
						})
					}) : null,
					result !== null ? (0, react_jsx_runtime.jsxs)(Banner, {
						variant: result.errors.length > 0 ? "error" : "info",
						title: translate("archive.result.title"),
						description: translate("archive.result.summary", {
							deleted: result.deletedSessions.length,
							bytes: formatBytes(result.freedBytes),
							live: result.releasedLiveIds.length,
							kept: result.keptRewindIds.length,
							schedules: result.deletedScheduleIds.length
						}),
						actions: (0, react_jsx_runtime.jsx)(Button, {
							variant: "ghost",
							size: "sm",
							onClick: () => {
								setResult(null);
							},
							children: translate("panel.dismiss")
						}),
						children: [domainEntries.length > 0 ? (0, react_jsx_runtime.jsxs)("div", {
							className: "dsm-delete-section",
							children: [(0, react_jsx_runtime.jsx)("span", {
								className: "dsm-delete-section-title",
								children: translate("archive.result.domains")
							}), (0, react_jsx_runtime.jsx)("div", {
								className: "dsm-result-domains",
								children: domainEntries.map(([domain, count]) => (0, react_jsx_runtime.jsx)(Badge, {
									variant: "outline",
									className: "dsm-num",
									children: translate("archive.result.domainItem", {
										domain,
										count
									})
								}, domain))
							})]
						}) : null, result.errors.length > 0 ? (0, react_jsx_runtime.jsxs)("div", {
							className: "dsm-delete-section",
							children: [(0, react_jsx_runtime.jsx)("span", {
								className: "dsm-delete-section-title",
								children: translate("archive.result.errors")
							}), (0, react_jsx_runtime.jsx)("ul", {
								className: "dsm-outcome-list",
								children: result.errors.map((failure, index) => (0, react_jsx_runtime.jsxs)("li", {
									className: "dsm-outcome-row",
									children: [
										(0, react_jsx_runtime.jsx)(Badge, {
											variant: "danger",
											children: failure.code
										}),
										failure.sessionId !== void 0 ? (0, react_jsx_runtime.jsx)("span", {
											className: "dsm-outcome-id",
											title: failure.sessionId,
											children: shortId(failure.sessionId)
										}) : null,
										(0, react_jsx_runtime.jsx)("span", {
											className: "dsm-outcome-message",
											children: failure.message
										})
									]
								}, `${failure.sessionId ?? failure.scheduleId ?? failure.code}-${index}`))
							})]
						}) : null]
					}) : null,
					scan !== null ? (0, react_jsx_runtime.jsx)(MetricsStrip, {
						items: metricItems,
						columns: 4
					}) : loading ? (0, react_jsx_runtime.jsx)(SkeletonMetrics, {
						columns: 4,
						ariaLabel: translate("archive.loadingAria")
					}) : null,
					scan === null ? loading ? (0, react_jsx_runtime.jsx)(SkeletonList, {
						rows: 5,
						variant: "archive",
						ariaLabel: translate("archive.loadingAria")
					}) : null : sortedSessions.length === 0 ? (0, react_jsx_runtime.jsx)(EmptyState, {
						icon: (0, react_jsx_runtime.jsx)(IconArchive, { size: 20 }),
						title: translate("archive.emptyTitle"),
						description: translate("archive.empty")
					}) : (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
						(0, react_jsx_runtime.jsxs)("div", {
							className: "dsm-toolbar",
							children: [(0, react_jsx_runtime.jsx)("div", { className: "dsm-toolbar-left" }), (0, react_jsx_runtime.jsxs)("div", {
								className: "dsm-toolbar-right",
								children: [(0, react_jsx_runtime.jsx)(SortSelect, {
									value: sortOrder,
									options: sortOptions,
									ariaLabel: translate("panel.sort.ariaLabel"),
									onChange: (value) => setSortOrder(value)
								}), (0, react_jsx_runtime.jsx)(SearchInput, {
									value: filter,
									onChange: (event) => {
										setFilter(event.target.value);
									},
									onClear: () => setFilter(""),
									clearLabel: translate("search.form.clear"),
									placeholder: translate("archive.search.placeholder"),
									"aria-label": translate("archive.search.label")
								})]
							})]
						}),
						(0, react_jsx_runtime.jsx)(BatchBar, {
							selectedCount: selectedSessions.length,
							totalSelectable: visibleSessions.length,
							summaryText: translate("selection.selectedCount", {
								selected: selectedSessions.length,
								total: visibleSessions.length
							}),
							invertLabel: translate("selection.invertSelection"),
							selectAllLabel: translate("selection.selectAllArchived"),
							regionLabel: translate("selection.batchRegion"),
							onToggleAll: toggleAllVisible,
							onInvert: handleInvertSelection,
							disabled: writeBlocked || unarchiving,
							actions: (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0, react_jsx_runtime.jsx)(Button, {
								variant: "secondary",
								size: "sm",
								icon: (0, react_jsx_runtime.jsx)(IconUnarchive, {}),
								onClick: () => {
									handleUnarchive(selectedSessions.map((session) => session.sessionId));
								},
								disabled: writeBlocked || unarchiving || selectedSessions.length === 0,
								children: unarchiving ? translate("archive.unarchiving") : translate("archive.unarchiveSelected", { count: selectedIds.size })
							}), (0, react_jsx_runtime.jsx)(Button, {
								variant: "danger",
								size: "sm",
								icon: (0, react_jsx_runtime.jsx)(IconTrash, {}),
								onClick: openBatchDelete,
								disabled: writeBlocked || unarchiving || selectedSessions.length === 0,
								children: translate("archive.deleteSelected", { count: selectedSessions.length })
							})] })
						}),
						visibleSessions.length === 0 ? (0, react_jsx_runtime.jsx)(EmptyState, {
							icon: (0, react_jsx_runtime.jsx)(IconSearch, { size: 20 }),
							title: translate("archive.emptyFilteredTitle"),
							description: translate("archive.emptyFiltered"),
							action: (0, react_jsx_runtime.jsx)(Button, {
								variant: "secondary",
								size: "sm",
								onClick: () => setFilter(""),
								children: translate("panel.resetFilters")
							})
						}) : (0, react_jsx_runtime.jsxs)(ListShell, { children: [(0, react_jsx_runtime.jsxs)(ListHeader, {
							variant: "archive",
							children: [
								(0, react_jsx_runtime.jsx)("span", {}),
								(0, react_jsx_runtime.jsx)("span", { children: translate("list.col.session") }),
								(0, react_jsx_runtime.jsx)("span", {
									className: "dsm-col-right dsm-col-time",
									children: translate("list.col.createdAt")
								}),
								(0, react_jsx_runtime.jsx)("span", {
									className: "dsm-col-right",
									children: translate("list.col.size")
								}),
								(0, react_jsx_runtime.jsx)("span", {
									className: "dsm-col-right",
									children: translate("list.col.action")
								})
							]
						}), (0, react_jsx_runtime.jsx)(VirtualList, {
							items: visibleSessions,
							estimateSize: 48,
							getItemKey: (session) => session.sessionId,
							renderItem: (session, index) => {
								const label = session.title ?? translate("badge.untitled");
								const selected = selectedIds.has(session.sessionId);
								const expanded = expandedIds.has(session.sessionId);
								const drawerId = `${headingId}-details-${index}`;
								return (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0, react_jsx_runtime.jsxs)(ListRow, {
									variant: "archive",
									selected,
									onToggle: () => toggleExpanded(session.sessionId),
									children: [
										(0, react_jsx_runtime.jsx)(Checkbox, {
											checked: selected,
											disabled: writeBlocked,
											stopPropagation: true,
											ariaLabel: translate("selection.selectSession", { id: shortId(session.sessionId) }),
											onChange: () => toggleSession(session.sessionId)
										}),
										(0, react_jsx_runtime.jsxs)("div", {
											className: "dsm-row-main",
											children: [(0, react_jsx_runtime.jsxs)("div", {
												className: "dsm-row-title-line",
												children: [
													(0, react_jsx_runtime.jsx)("span", {
														className: "dsm-row-title",
														title: label,
														children: label
													}),
													session.workspaceTitle !== null && session.workspaceTitle !== "" ? (0, react_jsx_runtime.jsx)(Badge, {
														variant: "outline",
														children: session.workspaceTitle
													}) : null,
													session.running ? (0, react_jsx_runtime.jsx)(Badge, {
														variant: "warn",
														dot: "warn",
														children: translate("badge.running")
													}) : session.live ? (0, react_jsx_runtime.jsx)(Badge, {
														variant: "info",
														children: translate("archive.badge.live")
													}) : null,
													session.missingOnDisk ? (0, react_jsx_runtime.jsx)(Badge, {
														variant: "neutral",
														children: translate("archive.badge.missing")
													}) : null,
													session.descendants.subagentCount > 0 ? (0, react_jsx_runtime.jsx)(Badge, {
														variant: "outline",
														className: "dsm-num",
														children: translate("archive.badge.subagent", { count: session.descendants.subagentCount })
													}) : null,
													session.descendants.sideCount > 0 ? (0, react_jsx_runtime.jsx)(Badge, {
														variant: "outline",
														className: "dsm-num",
														children: translate("archive.badge.side", { count: session.descendants.sideCount })
													}) : null,
													session.descendants.rewindCount > 0 ? (0, react_jsx_runtime.jsx)(Badge, {
														variant: "outline",
														className: "dsm-num",
														children: translate("archive.badge.rewind", { count: session.descendants.rewindCount })
													}) : null
												]
											}), session.cwd !== null && session.cwd !== "" ? (0, react_jsx_runtime.jsx)("span", {
												className: "dsm-row-hint dsm-mono",
												title: session.cwd,
												children: session.cwd
											}) : null]
										}),
										(0, react_jsx_runtime.jsx)("span", {
											className: "dsm-row-time",
											children: formatTimestamp(session.createdAt)
										}),
										(0, react_jsx_runtime.jsx)("span", {
											className: "dsm-row-size",
											children: formatBytes(session.sizeBytes)
										}),
										(0, react_jsx_runtime.jsxs)("span", {
											className: "dsm-col-right dsm-row-actions",
											children: [
												(0, react_jsx_runtime.jsx)(IconButton, {
													icon: expanded ? (0, react_jsx_runtime.jsx)(IconChevronUp, {}) : (0, react_jsx_runtime.jsx)(IconChevronDown, {}),
													"aria-expanded": expanded,
													"aria-controls": drawerId,
													"aria-label": expanded ? translate("session.hideDetails", { name: label }) : translate("session.showDetails", { name: label }),
													title: expanded ? translate("oldGen.hideShort") : translate("oldGen.showShort"),
													onClick: () => toggleExpanded(session.sessionId)
												}),
												(0, react_jsx_runtime.jsx)(IconButton, {
													icon: (0, react_jsx_runtime.jsx)(IconUnarchive, {}),
													"aria-label": translate("archive.unarchiveOneLabel", { title: label }),
													title: translate("archive.unarchive"),
													disabled: writeBlocked || unarchiving,
													onClick: () => {
														handleUnarchive([session.sessionId]);
													}
												}),
												(0, react_jsx_runtime.jsx)(IconButton, {
													danger: true,
													icon: (0, react_jsx_runtime.jsx)(IconTrash, {}),
													"aria-label": translate("archive.deleteOneLabel", { name: label }),
													disabled: writeBlocked || unarchiving,
													onClick: () => {
														openSingleDelete(session);
													}
												})
											]
										})
									]
								}), (0, react_jsx_runtime.jsx)(ListDrawer, {
									open: expanded,
									id: drawerId,
									children: (0, react_jsx_runtime.jsxs)("div", {
										className: "dsm-drawer-meta",
										children: [(0, react_jsx_runtime.jsxs)("div", {
											className: "dsm-drawer-meta-row",
											children: [(0, react_jsx_runtime.jsx)("span", {
												className: "dsm-drawer-meta-label",
												children: translate("session.idLabel")
											}), (0, react_jsx_runtime.jsx)("span", {
												className: "dsm-drawer-meta-value dsm-mono",
												children: session.sessionId
											})]
										}), session.path !== null && session.path !== "" ? (0, react_jsx_runtime.jsxs)("div", {
											className: "dsm-drawer-meta-row",
											children: [(0, react_jsx_runtime.jsx)("span", {
												className: "dsm-drawer-meta-label",
												children: translate("oldGen.filePath")
											}), (0, react_jsx_runtime.jsx)("span", {
												className: "dsm-drawer-meta-value dsm-mono",
												children: session.path
											})]
										}) : null]
									})
								})] });
							}
						})] })
					] }),
					pendingIds !== null ? (0, react_jsx_runtime.jsx)(DeleteConfirmModal, {
						sessionIds: pendingIds,
						titleHint: pendingTitle,
						t: translate,
						onClose: () => {
							setPendingIds(null);
							setPendingTitle(void 0);
						},
						onDeleted: handleDeleted,
						refreshHostSessions,
						onTasksActivity
					}) : null
				]
			});
		}
		// lib/types/client/ui/FilterChip.js
		/**
		* Toggleable filter chip. When `onRemove` is provided it renders a removable
		* chip with separate trigger and remove buttons so each action is independently
		* focusable and labelled.
		*/
		function FilterChip({ active = false, onClick, onRemove, removeLabel, disabled = false, children, className, title }) {
			if (onRemove !== void 0) {
				const classes = [
					"dsm-filter-chip",
					"dsm-filter-chip--removable",
					className
				].filter(Boolean).join(" ");
				return (0, react_jsx_runtime.jsxs)("span", {
					className: classes,
					"data-active": active ? "true" : void 0,
					title,
					children: [onClick !== void 0 ? (0, react_jsx_runtime.jsx)("button", {
						type: "button",
						className: "dsm-filter-chip-trigger",
						"aria-pressed": active,
						disabled,
						onClick,
						children
					}) : (0, react_jsx_runtime.jsx)("span", {
						className: "dsm-filter-chip-label",
						children
					}), (0, react_jsx_runtime.jsx)("button", {
						type: "button",
						className: "dsm-filter-chip-remove",
						"aria-label": removeLabel ?? "Remove",
						disabled,
						onClick: onRemove,
						children: (0, react_jsx_runtime.jsx)(IconClose, {
							size: 12,
							strokeWidth: 1.5
						})
					})]
				});
			}
			const classes = ["dsm-filter-chip", className].filter(Boolean).join(" ");
			return (0, react_jsx_runtime.jsx)("button", {
				type: "button",
				className: classes,
				"aria-pressed": active,
				disabled,
				onClick,
				title,
				children
			});
		}
		const filterChipStyles = `
.dsm-filter-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 24px;
  padding: 0 12px;
  border: 0;
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  font-family: inherit;
  font-size: 12px;
  font-weight: 400;
  line-height: 18px;
  white-space: nowrap;
  cursor: pointer;
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l3);
  transition: background-color var(--ds-transition-duration-fast) var(--ds-ease-in-out),
    color var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}

@media (hover: hover) {
  .dsm-filter-chip:hover:not([aria-pressed='true']):not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}

.dsm-filter-chip[aria-pressed='true'],
.dsm-filter-chip--removable[data-active='true'] {
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-button-ghost-active-fill);
  font-weight: 500;
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-button-ghost-active-border);
}

.dsm-filter-chip:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.dsm-filter-chip:focus-visible,
.dsm-filter-chip-trigger:focus-visible,
.dsm-filter-chip-remove:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}

.dsm-filter-chip--removable {
  padding: 0 6px 0 12px;
  gap: 4px;
  cursor: default;
}

.dsm-filter-chip-label {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.dsm-filter-chip-trigger {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
}

.dsm-filter-chip-remove {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
}

@media (hover: hover) {
  .dsm-filter-chip-remove:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}

.dsm-filter-chip-remove:disabled,
.dsm-filter-chip-trigger:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

@media (prefers-reduced-motion: reduce) {
  .dsm-filter-chip {
    transition: none;
  }
}
`;
		// lib/types/client/panel/AttachmentsSection.js
		const GRACE_OPTIONS = [
			0,
			15,
			60,
			1440,
			10080
		];
		const DEFAULT_GRACE_MINUTES = 60;
		const KIND_FILTERS = [
			{
				value: "all",
				labelKey: "attachments.filter.all"
			},
			{
				value: "image",
				labelKey: "attachments.filter.image"
			},
			{
				value: "file",
				labelKey: "attachments.filter.file"
			}
		];
		function shortAttachmentId(id) {
			const colon = id.indexOf(":");
			if (colon >= 0) return `${id.slice(0, colon + 1)}${id.slice(colon + 1).slice(0, 8)}…`;
			return `${id.slice(0, 12)}…`;
		}
		function basenameOf(path) {
			const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
			return slash >= 0 && slash < path.length - 1 ? path.slice(slash + 1) : path;
		}
		function mimeLabel(mediaType) {
			if (mediaType === null || mediaType === "") return null;
			const slash = mediaType.indexOf("/");
			return (slash >= 0 ? mediaType.slice(slash + 1) : mediaType).toUpperCase();
		}
		function attachmentTitle(item) {
			if (item.kind === "image") {
				const parts = [];
				const mime = mimeLabel(item.mediaType);
				if (mime !== null) parts.push(mime);
				if (item.width !== null && item.height !== null) parts.push(`${item.width} × ${item.height}`);
				if (parts.length > 0) return parts.join(" · ");
				if (item.fileNames.length > 0) return item.fileNames.join(", ");
				return shortAttachmentId(item.attachmentId);
			}
			return item.fileNames.length > 0 ? item.fileNames.join(", ") : shortAttachmentId(item.attachmentId);
		}
		function compareBySizeDesc(a, b) {
			return b.sizeBytes - a.sizeBytes || b.modifiedAt - a.modifiedAt || compareText(a.attachmentId, b.attachmentId);
		}
		function compareAttachments(a, b, sortOrder) {
			switch (sortOrder) {
				case "size-asc": return a.sizeBytes - b.sizeBytes || b.modifiedAt - a.modifiedAt || compareText(a.attachmentId, b.attachmentId);
				case "modified-desc": return b.modifiedAt - a.modifiedAt || compareText(a.attachmentId, b.attachmentId);
				case "modified-asc": return a.modifiedAt - b.modifiedAt || compareText(a.attachmentId, b.attachmentId);
				case "title-asc": return compareText(attachmentTitle(a), attachmentTitle(b)) || compareText(a.attachmentId, b.attachmentId);
				case "title-desc": return compareText(attachmentTitle(b), attachmentTitle(a)) || compareText(a.attachmentId, b.attachmentId);
				default: return compareBySizeDesc(a, b);
			}
		}
		function matchesFilter(item, query) {
			if (query === "") return true;
			return [
				item.attachmentId,
				item.fileNames.join(" "),
				item.mediaType ?? "",
				item.path
			].join("\n").toLowerCase().includes(query);
		}
		function matchesKind(item, kind) {
			return kind === "all" || item.kind === kind;
		}
		/**
		* Unreferenced attachment cleanup section: scans the local content-addressed
		* attachment store, previews unreferenced images and files, supports grace-period
		* selection, search, type filtering, multi-select, and L2 confirmation.
		*/
		function AttachmentsSection({ t, refreshToken = 0, notify, onReclaimableChange, onTasksActivity, activeScanTask = null }) {
			const translate = t ?? toTranslator(void 0);
			const headingId = (0, react.useId)();
			const ackCheckboxId = (0, react.useId)();
			const [scan, setScan] = (0, react.useState)(null);
			const [loading, setLoading] = (0, react.useState)(true);
			const [backgroundScanning, setBackgroundScanning] = (0, react.useState)(false);
			const [loadError, setLoadError] = (0, react.useState)(null);
			const [graceMinutes, setGraceMinutes] = (0, react.useState)(DEFAULT_GRACE_MINUTES);
			const [filter, setFilter] = (0, react.useState)("");
			const [kindFilter, setKindFilter] = (0, react.useState)("all");
			const [sortOrder, setSortOrder] = (0, react.useState)("size-desc");
			const [selectedIds, setSelectedIds] = (0, react.useState)(() => /* @__PURE__ */ new Set());
			const [protectedExpanded, setProtectedExpanded] = (0, react.useState)(false);
			const [pending, setPending] = (0, react.useState)(null);
			const [lastTargets, setLastTargets] = (0, react.useState)([]);
			const [ackUnreadable, setAckUnreadable] = (0, react.useState)(false);
			const [cleaning, setCleaning] = (0, react.useState)(false);
			const [cleanError, setCleanError] = (0, react.useState)(null);
			const [result, setResult] = (0, react.useState)(null);
			const [lightbox, setLightbox] = (0, react.useState)(null);
			const [thumbErrors, setThumbErrors] = (0, react.useState)(() => /* @__PURE__ */ new Set());
			const mountedRef = (0, react.useRef)(true);
			const loadSeqRef = (0, react.useRef)(0);
			const scanStartedRef = (0, react.useRef)(false);
			const activeScanTaskRef = (0, react.useRef)(activeScanTask);
			activeScanTaskRef.current = activeScanTask;
			const notifyRef = (0, react.useRef)(notify);
			notifyRef.current = notify;
			const onReclaimableChangeRef = (0, react.useRef)(onReclaimableChange);
			onReclaimableChangeRef.current = onReclaimableChange;
			const onTasksActivityRef = (0, react.useRef)(onTasksActivity);
			onTasksActivityRef.current = onTasksActivity;
			(0, react.useEffect)(() => {
				mountedRef.current = true;
				return () => {
					mountedRef.current = false;
				};
			}, []);
			const applyScanResult = (0, react.useCallback)((next) => {
				setScan(next);
				setThumbErrors(/* @__PURE__ */ new Set());
				setSelectedIds((prev) => new Set([...prev].filter((id) => next.unreferenced.some((item) => item.attachmentId === id))));
			}, []);
			const load = (0, react.useCallback)(async (grace, options) => {
				const seq = loadSeqRef.current + 1;
				loadSeqRef.current = seq;
				if (!mountedRef.current) return;
				setLoading(true);
				setLoadError(null);
				const isCurrent = () => mountedRef.current && seq === loadSeqRef.current;
				try {
					if (options?.force === true) try {
						await startAttachmentsScan({
							graceMinutes: grace,
							force: true
						});
						if (!isCurrent()) return;
						scanStartedRef.current = true;
						setBackgroundScanning(true);
						setLoading(false);
						onTasksActivityRef.current?.();
						return;
					} catch {
						const next = await scanAttachments(grace);
						if (!isCurrent()) return;
						applyScanResult(next);
						scanStartedRef.current = false;
						setBackgroundScanning(false);
						setLoading(false);
						return;
					}
					let cached;
					try {
						cached = await getCachedAttachmentsScan(grace);
					} catch {
						cached = await scanAttachments(grace);
					}
					if (!isCurrent()) return;
					if (cached !== null) {
						applyScanResult(cached);
						scanStartedRef.current = false;
						setBackgroundScanning(false);
						setLoading(false);
						return;
					}
					if (scanStartedRef.current) {
						setBackgroundScanning(activeScanTaskRef.current !== null);
						setLoading(false);
						return;
					}
					try {
						await startAttachmentsScan({ graceMinutes: grace });
						if (!isCurrent()) return;
						scanStartedRef.current = true;
						setBackgroundScanning(true);
						setLoading(false);
						onTasksActivityRef.current?.();
					} catch {
						const next = await scanAttachments(grace);
						if (!isCurrent()) return;
						applyScanResult(next);
						scanStartedRef.current = false;
						setBackgroundScanning(false);
						setLoading(false);
					}
				} catch (error) {
					if (!isCurrent()) return;
					setLoadError(error);
					setLoading(false);
				}
			}, [applyScanResult]);
			(0, react.useEffect)(() => {
				load(graceMinutes);
			}, [
				load,
				graceMinutes,
				refreshToken
			]);
			(0, react.useEffect)(() => {
				onReclaimableChangeRef.current?.(scan !== null && scan.supported ? scan.unreferencedBytes : 0);
			}, [scan]);
			const items = (0, react.useMemo)(() => sortItems(scan?.unreferenced ?? [], (a, b) => compareAttachments(a, b, sortOrder)), [scan, sortOrder]);
			const protectedItems = (0, react.useMemo)(() => sortItems(scan?.protectedRecent ?? [], (a, b) => compareAttachments(a, b, sortOrder)), [scan, sortOrder]);
			const sortOptions = (0, react.useMemo)(() => [
				{
					value: "size-desc",
					label: translate("panel.sort.sizeDesc")
				},
				{
					value: "size-asc",
					label: translate("panel.sort.sizeAsc")
				},
				{
					value: "modified-desc",
					label: translate("panel.sort.modifiedDesc")
				},
				{
					value: "modified-asc",
					label: translate("panel.sort.modifiedAsc")
				},
				{
					value: "title-asc",
					label: translate("panel.sort.titleAsc")
				},
				{
					value: "title-desc",
					label: translate("panel.sort.titleDesc")
				}
			], [translate]);
			const normalizedFilter = filter.trim().toLowerCase();
			const visibleItems = (0, react.useMemo)(() => items.filter((item) => matchesKind(item, kindFilter) && matchesFilter(item, normalizedFilter)), [
				items,
				kindFilter,
				normalizedFilter
			]);
			(0, react.useEffect)(() => {
				const visibleSet = new Set(visibleItems.map((item) => item.attachmentId));
				setSelectedIds((prev) => {
					let changed = false;
					const next = /* @__PURE__ */ new Set();
					for (const id of prev) if (visibleSet.has(id)) next.add(id);
					else changed = true;
					return changed ? next : prev;
				});
			}, [visibleItems]);
			const allVisibleSelected = visibleItems.length > 0 && visibleItems.every((item) => selectedIds.has(item.attachmentId));
			const selectedItems = (0, react.useMemo)(() => visibleItems.filter((item) => selectedIds.has(item.attachmentId)), [visibleItems, selectedIds]);
			const localUnsupported = scan?.supported === false || loadError instanceof SessionManagerApiError && loadError.code === "unsupported_backend";
			const scanningBackground = backgroundScanning || activeScanTask !== void 0 && activeScanTask !== null;
			const writeBlocked = localUnsupported || cleaning;
			const unreadableSessions = scan?.unreadableSessions ?? [];
			const pendingItems = pending?.items ?? [];
			const pendingBytes = pendingItems.reduce((sum, item) => sum + item.sizeBytes, 0);
			const pendingImages = pendingItems.filter((item) => item.kind === "image").length;
			const pendingFiles = pendingItems.filter((item) => item.kind === "file").length;
			const protectedCount = Math.max(scan?.protectedRecentCount ?? 0, protectedItems.length);
			const protectedListId = `${headingId}-protected`;
			const hasActiveFilter = normalizedFilter !== "" || kindFilter !== "all";
			const toggleItem = (attachmentId) => {
				if (writeBlocked) return;
				setSelectedIds((prev) => {
					const next = new Set(prev);
					if (next.has(attachmentId)) next.delete(attachmentId);
					else next.add(attachmentId);
					return next;
				});
			};
			const toggleAllVisible = () => {
				if (writeBlocked) return;
				setSelectedIds((prev) => {
					const next = new Set(prev);
					if (allVisibleSelected) for (const item of visibleItems) next.delete(item.attachmentId);
					else for (const item of visibleItems) next.add(item.attachmentId);
					return next;
				});
			};
			const handleInvertSelection = () => {
				if (writeBlocked) return;
				setSelectedIds((prev) => invertSelection(prev, visibleItems.map((item) => item.attachmentId)));
			};
			const markThumbError = (attachmentId) => {
				setThumbErrors((prev) => {
					if (prev.has(attachmentId)) return prev;
					const next = new Set(prev);
					next.add(attachmentId);
					return next;
				});
			};
			const openConfirm = (targets) => {
				if (writeBlocked || targets.length === 0) return;
				setCleanError(null);
				setAckUnreadable(false);
				setPending({ items: [...targets] });
			};
			const closeModal = () => {
				if (!cleaning) setPending(null);
			};
			const closeLightbox = () => {
				setLightbox(null);
			};
			const confirmClean = async () => {
				if (pending === null || cleaning) return;
				if (unreadableSessions.length > 0 && !ackUnreadable) return;
				setCleaning(true);
				setCleanError(null);
				setLastTargets(pending.items);
				try {
					const body = {
						attachmentIds: pending.items.map((item) => item.attachmentId),
						graceMinutes
					};
					if (unreadableSessions.length > 0 && ackUnreadable) body.allowUnreadableSessions = true;
					const next = await cleanAttachments(body);
					if (!mountedRef.current) return;
					setResult(next);
					setPending(null);
					setAckUnreadable(false);
					setSelectedIds(/* @__PURE__ */ new Set());
					if (next.errors.length === 0) notifyRef.current?.(translate("attachments.notifyDone", {
						count: next.deletedIds.length,
						bytes: formatBytes(next.freedBytes)
					}), true);
					onTasksActivityRef.current?.();
					load(graceMinutes);
				} catch (error) {
					if (!mountedRef.current) return;
					setCleanError(error);
				} finally {
					if (mountedRef.current) setCleaning(false);
				}
			};
			const retryFailedCleanup = () => {
				if (result === null) return;
				const failedIds = new Set(result.errors.map((err) => err.attachmentId));
				const failedFromScan = items.filter((item) => failedIds.has(item.attachmentId));
				const targets = failedFromScan.length > 0 ? failedFromScan : lastTargets.filter((item) => failedIds.has(item.attachmentId));
				if (targets.length > 0) openConfirm(targets);
				else load(graceMinutes);
			};
			const unsupportedReason = scan?.unsupportedReason ?? (loadError !== null && localUnsupported ? errorMessage(loadError, translate) : null) ?? translate("attachments.unsupported.defaultReason");
			return (0, react_jsx_runtime.jsxs)("section", {
				className: "dsm-section",
				"aria-labelledby": headingId,
				children: [
					(0, react_jsx_runtime.jsx)(SectionHeader, {
						title: translate("attachments.title"),
						titleId: headingId,
						description: translate("attachments.description"),
						actions: (0, react_jsx_runtime.jsx)(Button, {
							variant: "secondary",
							size: "sm",
							icon: (0, react_jsx_runtime.jsx)(IconRefresh, {}),
							loading,
							onClick: () => {
								load(graceMinutes, { force: true });
							},
							children: translate("attachments.refresh")
						})
					}),
					(0, react_jsx_runtime.jsx)("div", {
						className: "dsm-toolbar",
						children: (0, react_jsx_runtime.jsxs)("div", {
							className: "dsm-toolbar-left",
							role: "group",
							"aria-label": translate("attachments.grace.label"),
							children: [(0, react_jsx_runtime.jsx)("span", {
								className: "dsm-att-grace",
								children: translate("attachments.grace.label")
							}), GRACE_OPTIONS.map((minutes) => (0, react_jsx_runtime.jsx)(FilterChip, {
								active: graceMinutes === minutes,
								disabled: loading || cleaning || scanningBackground,
								onClick: () => {
									setGraceMinutes(minutes);
								},
								children: translate(`attachments.grace.${minutes}`)
							}, minutes))]
						})
					}),
					localUnsupported ? (0, react_jsx_runtime.jsx)(Banner, {
						variant: "warn",
						title: translate("attachments.unsupported"),
						description: unsupportedReason
					}) : null,
					!localUnsupported && loadError !== null ? (0, react_jsx_runtime.jsx)(Banner, {
						variant: "error",
						title: translate("attachments.loadError", { message: errorMessage(loadError, translate) }),
						actions: (0, react_jsx_runtime.jsx)(Button, {
							variant: "secondary",
							size: "sm",
							onClick: () => {
								load(graceMinutes);
							},
							children: translate("panel.retryScan")
						})
					}) : null,
					!localUnsupported && scanningBackground ? (0, react_jsx_runtime.jsx)(Banner, {
						variant: "info",
						title: translate("attachments.scanningBackground")
					}) : null,
					cleanError !== null && pending === null ? (0, react_jsx_runtime.jsx)(Banner, {
						variant: "error",
						title: translate("attachments.cleanError", { message: errorMessage(cleanError, translate) }),
						actions: (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [lastTargets.length > 0 ? (0, react_jsx_runtime.jsx)(Button, {
							variant: "secondary",
							size: "sm",
							onClick: () => {
								openConfirm(lastTargets);
							},
							children: translate("panel.retry")
						}) : null, (0, react_jsx_runtime.jsx)(Button, {
							variant: "ghost",
							size: "sm",
							onClick: () => {
								setCleanError(null);
							},
							children: translate("panel.dismiss")
						})] })
					}) : null,
					result !== null ? (0, react_jsx_runtime.jsxs)(Banner, {
						variant: result.errors.length > 0 ? "error" : result.skipped.length > 0 ? "warn" : "success",
						title: translate("attachments.result.title"),
						description: translate("attachments.result.summary", {
							deleted: result.deletedIds.length,
							files: result.deletedFiles,
							bytes: formatBytes(result.freedBytes)
						}),
						actions: (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [result.errors.length > 0 ? (0, react_jsx_runtime.jsx)(Button, {
							variant: "secondary",
							size: "sm",
							onClick: retryFailedCleanup,
							children: translate("panel.retryFailed")
						}) : null, (0, react_jsx_runtime.jsx)(Button, {
							variant: "ghost",
							size: "sm",
							onClick: () => {
								setResult(null);
							},
							children: translate("panel.dismiss")
						})] }),
						children: [result.skipped.length > 0 ? (0, react_jsx_runtime.jsxs)("div", {
							className: "dsm-delete-section",
							children: [(0, react_jsx_runtime.jsx)("span", {
								className: "dsm-delete-section-title",
								children: translate("attachments.result.skipped")
							}), (0, react_jsx_runtime.jsx)("ul", {
								className: "dsm-outcome-list",
								children: result.skipped.map((entry, index) => (0, react_jsx_runtime.jsxs)("li", {
									className: "dsm-outcome-row",
									children: [
										(0, react_jsx_runtime.jsx)("span", {
											className: "dsm-outcome-id",
											title: entry.attachmentId,
											children: shortAttachmentId(entry.attachmentId)
										}),
										(0, react_jsx_runtime.jsx)(Badge, {
											variant: "warn",
											children: translate(`attachments.skip.${entry.reason}`)
										}),
										(0, react_jsx_runtime.jsx)("span", {
											className: "dsm-outcome-message",
											children: entry.message
										})
									]
								}, `${entry.attachmentId}-${index}`))
							})]
						}) : null, result.errors.length > 0 ? (0, react_jsx_runtime.jsxs)("div", {
							className: "dsm-delete-section",
							children: [(0, react_jsx_runtime.jsx)("span", {
								className: "dsm-delete-section-title",
								children: translate("attachments.result.errors")
							}), (0, react_jsx_runtime.jsx)("ul", {
								className: "dsm-outcome-list",
								children: result.errors.map((entry, index) => (0, react_jsx_runtime.jsxs)("li", {
									className: "dsm-outcome-row",
									children: [
										(0, react_jsx_runtime.jsx)("span", {
											className: "dsm-outcome-id",
											title: entry.attachmentId,
											children: shortAttachmentId(entry.attachmentId)
										}),
										(0, react_jsx_runtime.jsx)("span", {
											className: "dsm-outcome-message",
											children: entry.message
										}),
										entry.path !== null ? (0, react_jsx_runtime.jsx)("span", {
											className: "dsm-outcome-path",
											title: entry.path,
											children: entry.path
										}) : null
									]
								}, `${entry.attachmentId}-${index}`))
							})]
						}) : null]
					}) : null,
					loading && scan === null && loadError === null ? (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0, react_jsx_runtime.jsx)(SkeletonMetrics, {
						columns: 4,
						ariaLabel: translate("attachments.loadingAria")
					}), (0, react_jsx_runtime.jsx)(SkeletonList, {
						rows: 5,
						variant: "attachments",
						ariaLabel: translate("attachments.loadingAria")
					})] }) : null,
					scan !== null && !localUnsupported ? (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
						(0, react_jsx_runtime.jsx)(MetricsStrip, {
							columns: 4,
							items: [
								{
									label: translate("attachments.metric.total"),
									value: scan.totalObjects
								},
								{
									label: translate("attachments.metric.unreferenced"),
									value: scan.unreferencedCount
								},
								{
									label: translate("attachments.metric.reclaimable"),
									value: formatBytes(scan.unreferencedBytes),
									tone: scan.unreferencedBytes > 0 ? "warn" : "default"
								},
								{
									label: translate("attachments.metric.protected"),
									value: scan.protectedRecentCount
								}
							]
						}),
						(0, react_jsx_runtime.jsxs)("div", {
							className: "dsm-search-summary",
							children: [
								(0, react_jsx_runtime.jsx)("span", { children: translate("attachments.meta.sessions", { count: scan.scannedSessions }) }),
								(0, react_jsx_runtime.jsx)("span", {
									"aria-hidden": "true",
									children: "·"
								}),
								(0, react_jsx_runtime.jsx)("span", { children: translate("attachments.meta.referenced", { count: scan.referencedCount }) }),
								(0, react_jsx_runtime.jsx)("span", {
									"aria-hidden": "true",
									children: "·"
								}),
								(0, react_jsx_runtime.jsx)("span", {
									className: "dsm-num",
									children: translate("attachments.meta.duration", { ms: scan.durationMs })
								}),
								(0, react_jsx_runtime.jsx)("span", {
									"aria-hidden": "true",
									children: "·"
								}),
								(0, react_jsx_runtime.jsx)("span", {
									className: "dsm-num",
									children: translate("attachments.scan.cachedAt", { time: formatTimestamp(scan.scannedAt) })
								})
							]
						}),
						scan.runningSessionCount > 0 ? (0, react_jsx_runtime.jsx)(Banner, {
							variant: "warn",
							title: translate("attachments.runningWarning", { count: scan.runningSessionCount }),
							description: translate("attachments.runningWarningBody")
						}) : null,
						unreadableSessions.length > 0 ? (0, react_jsx_runtime.jsx)(Banner, {
							variant: "warn",
							title: translate("attachments.unreadableWarning", { count: unreadableSessions.length }),
							description: translate("attachments.unreadableWarningBody"),
							children: (0, react_jsx_runtime.jsx)("ul", {
								className: "dsm-outcome-list",
								children: unreadableSessions.map((warning, index) => (0, react_jsx_runtime.jsxs)("li", {
									className: "dsm-outcome-row",
									children: [
										(0, react_jsx_runtime.jsx)("span", {
											className: "dsm-outcome-id",
											title: warning.sessionId,
											children: shortId(warning.sessionId)
										}),
										(0, react_jsx_runtime.jsx)("span", {
											className: "dsm-outcome-message",
											children: warning.message
										}),
										warning.path !== null ? (0, react_jsx_runtime.jsx)("span", {
											className: "dsm-outcome-path",
											title: warning.path,
											children: warning.path
										}) : null
									]
								}, `${warning.sessionId}-${index}`))
							})
						}) : null,
						(0, react_jsx_runtime.jsxs)("div", {
							className: "dsm-toolbar",
							children: [(0, react_jsx_runtime.jsx)("div", {
								className: "dsm-toolbar-left",
								role: "group",
								"aria-label": translate("attachments.filter.label"),
								children: KIND_FILTERS.map((option) => (0, react_jsx_runtime.jsx)(FilterChip, {
									active: kindFilter === option.value,
									onClick: () => {
										setKindFilter(option.value);
									},
									children: translate(option.labelKey)
								}, option.value))
							}), (0, react_jsx_runtime.jsxs)("div", {
								className: "dsm-toolbar-right",
								children: [(0, react_jsx_runtime.jsx)(SortSelect, {
									value: sortOrder,
									options: sortOptions,
									ariaLabel: translate("panel.sort.ariaLabel"),
									onChange: (value) => setSortOrder(value)
								}), (0, react_jsx_runtime.jsx)(SearchInput, {
									size: "md",
									value: filter,
									placeholder: translate("attachments.search.placeholder"),
									"aria-label": translate("attachments.search.label"),
									clearLabel: translate("search.form.clear"),
									onChange: (event) => {
										setFilter(event.target.value);
									},
									onClear: () => {
										setFilter("");
									}
								})]
							})]
						}),
						(0, react_jsx_runtime.jsx)(BatchBar, {
							selectedCount: selectedItems.length,
							totalSelectable: visibleItems.length,
							summaryText: translate("selection.selectedCount", {
								selected: selectedItems.length,
								total: visibleItems.length
							}),
							invertLabel: translate("selection.invertSelection"),
							selectAllLabel: translate("attachments.selectAll"),
							regionLabel: translate("selection.batchRegion"),
							onToggleAll: toggleAllVisible,
							onInvert: handleInvertSelection,
							disabled: writeBlocked,
							actions: (0, react_jsx_runtime.jsx)(Button, {
								variant: "danger-outline",
								size: "sm",
								disabled: writeBlocked || selectedItems.length === 0,
								onClick: () => {
									openConfirm(selectedItems);
								},
								children: translate("attachments.cleanSelected", { count: selectedItems.length })
							})
						}),
						items.length === 0 ? (0, react_jsx_runtime.jsx)(EmptyState, {
							icon: (0, react_jsx_runtime.jsx)(IconArchive, {}),
							title: translate("attachments.emptyTitle"),
							description: translate("attachments.empty")
						}) : visibleItems.length === 0 ? (0, react_jsx_runtime.jsx)(EmptyState, {
							icon: (0, react_jsx_runtime.jsx)(IconSearch, {}),
							title: translate("attachments.emptyFilteredTitle"),
							description: translate("attachments.emptyFiltered"),
							action: hasActiveFilter ? (0, react_jsx_runtime.jsx)(Button, {
								variant: "secondary",
								size: "sm",
								onClick: () => {
									setFilter("");
									setKindFilter("all");
								},
								children: translate("panel.resetFilters")
							}) : void 0
						}) : (0, react_jsx_runtime.jsxs)(ListShell, { children: [(0, react_jsx_runtime.jsxs)(ListHeader, {
							variant: "attachments",
							children: [
								(0, react_jsx_runtime.jsx)("span", {}),
								(0, react_jsx_runtime.jsx)("span", { children: translate("list.col.attachment") }),
								(0, react_jsx_runtime.jsx)("span", {
									className: "dsm-col-ver",
									children: translate("list.col.type")
								}),
								(0, react_jsx_runtime.jsx)("span", {
									className: "dsm-col-right",
									children: translate("list.col.size")
								}),
								(0, react_jsx_runtime.jsx)("span", {
									className: "dsm-col-right",
									children: translate("list.col.action")
								})
							]
						}), (0, react_jsx_runtime.jsx)(VirtualList, {
							items: visibleItems,
							estimateSize: 56,
							getItemKey: (item) => item.attachmentId,
							ariaLabel: translate("attachments.title"),
							renderItem: (item) => {
								const selected = selectedIds.has(item.attachmentId);
								const title = attachmentTitle(item);
								const showPreview = item.kind === "image" && item.previewable && !thumbErrors.has(item.attachmentId);
								return (0, react_jsx_runtime.jsxs)(ListRow, {
									variant: "attachments",
									selected,
									disabled: writeBlocked,
									onToggle: () => {
										toggleItem(item.attachmentId);
									},
									children: [
										(0, react_jsx_runtime.jsx)(Checkbox, {
											checked: selected,
											disabled: writeBlocked,
											stopPropagation: true,
											ariaLabel: translate("attachments.selectItem", { name: title }),
											onChange: () => {
												toggleItem(item.attachmentId);
											}
										}),
										(0, react_jsx_runtime.jsxs)("div", {
											className: "dsm-att-row-main",
											children: [showPreview ? (0, react_jsx_runtime.jsx)("button", {
												type: "button",
												className: "dsm-att-thumb",
												"aria-label": translate("attachments.preview.open", { name: title }),
												onClick: (event) => {
													event.stopPropagation();
													setLightbox(item);
												},
												children: (0, react_jsx_runtime.jsx)("img", {
													className: "dsm-att-thumb-img",
													src: attachmentPreviewUrl(item.attachmentId),
													alt: translate("attachments.thumbAlt", { name: title }),
													loading: "lazy",
													onError: () => {
														markThumbError(item.attachmentId);
													}
												})
											}) : (0, react_jsx_runtime.jsx)("span", {
												className: "dsm-att-thumb",
												"aria-hidden": "true",
												children: item.kind === "image" ? translate("attachments.kind.imageShort") : translate("attachments.kind.fileShort")
											}), (0, react_jsx_runtime.jsxs)("div", {
												className: "dsm-row-main",
												children: [(0, react_jsx_runtime.jsxs)("div", {
													className: "dsm-row-title-line",
													children: [(0, react_jsx_runtime.jsx)("span", {
														className: "dsm-row-title",
														title,
														children: title
													}), (0, react_jsx_runtime.jsx)("span", {
														className: "dsm-row-id dsm-mono",
														title: item.attachmentId,
														children: shortAttachmentId(item.attachmentId)
													})]
												}), (0, react_jsx_runtime.jsxs)("div", {
													className: "dsm-row-hint",
													children: [
														(0, react_jsx_runtime.jsx)("span", {
															title: translate("attachments.modifiedAtTitle"),
															children: formatTimestamp(item.modifiedAt)
														}),
														(0, react_jsx_runtime.jsx)("span", {
															"aria-hidden": "true",
															children: " · "
														}),
														(0, react_jsx_runtime.jsx)("span", {
															className: "dsm-mono",
															title: item.path,
															children: basenameOf(item.path)
														})
													]
												})]
											})]
										}),
										(0, react_jsx_runtime.jsx)("span", {
											className: "dsm-row-version",
											children: (0, react_jsx_runtime.jsx)(Badge, {
												variant: item.kind === "image" ? "info" : "neutral",
												children: translate(`attachments.kind.${item.kind}`)
											})
										}),
										(0, react_jsx_runtime.jsx)("span", {
											className: "dsm-row-size",
											children: formatBytes(item.sizeBytes)
										}),
										(0, react_jsx_runtime.jsx)("span", {
											className: "dsm-col-right",
											children: (0, react_jsx_runtime.jsx)(Button, {
												variant: "danger-outline",
												size: "sm",
												disabled: writeBlocked,
												"aria-label": translate("attachments.cleanOneLabel", { name: title }),
												onClick: (event) => {
													event.stopPropagation();
													openConfirm([item]);
												},
												children: translate("attachments.cleanOne")
											})
										})
									]
								});
							}
						})] }),
						protectedCount > 0 ? (0, react_jsx_runtime.jsxs)("div", {
							className: "dsm-att-protected",
							children: [
								(0, react_jsx_runtime.jsxs)("div", {
									className: "dsm-att-protected-head",
									children: [(0, react_jsx_runtime.jsx)("span", {
										className: "dsm-att-protected-summary",
										children: translate("attachments.protected.summary", { count: protectedCount })
									}), (0, react_jsx_runtime.jsx)(Button, {
										variant: "ghost",
										size: "sm",
										icon: protectedExpanded ? (0, react_jsx_runtime.jsx)(IconChevronUp, {}) : (0, react_jsx_runtime.jsx)(IconChevronDown, {}),
										"aria-expanded": protectedExpanded,
										"aria-controls": protectedExpanded ? protectedListId : void 0,
										"aria-label": protectedExpanded ? translate("attachments.protected.toggleHide") : translate("attachments.protected.toggleShow"),
										onClick: () => {
											setProtectedExpanded((value) => !value);
										},
										children: translate("attachments.protected.toggle", { count: protectedCount })
									})]
								}),
								(0, react_jsx_runtime.jsxs)("span", {
									className: "dsm-att-protected-note",
									children: [
										translate("attachments.protected.heading"),
										" ",
										translate("attachments.protected.note")
									]
								}),
								protectedExpanded && protectedItems.length > 0 ? (0, react_jsx_runtime.jsx)("ul", {
									className: "dsm-att-protected-list",
									id: protectedListId,
									children: protectedItems.map((item) => {
										const name = attachmentTitle(item);
										return (0, react_jsx_runtime.jsxs)("li", {
											className: "dsm-att-protected-item",
											children: [
												(0, react_jsx_runtime.jsx)(Badge, {
													variant: item.kind === "image" ? "info" : "neutral",
													children: translate(`attachments.kind.${item.kind}`)
												}),
												(0, react_jsx_runtime.jsx)("span", {
													className: "dsm-att-protected-name",
													title: name,
													children: name
												}),
												(0, react_jsx_runtime.jsx)("span", {
													className: "dsm-row-id dsm-mono",
													title: item.attachmentId,
													children: shortAttachmentId(item.attachmentId)
												}),
												(0, react_jsx_runtime.jsx)("span", {
													className: "dsm-row-size",
													children: formatBytes(item.sizeBytes)
												}),
												(0, react_jsx_runtime.jsx)("span", {
													className: "dsm-row-time",
													children: formatTimestamp(item.modifiedAt)
												})
											]
										}, item.attachmentId);
									})
								}) : null
							]
						}) : null
					] }) : null,
					(0, react_jsx_runtime.jsxs)(ConfirmDialog, {
						level: "L2",
						open: pending !== null,
						title: translate("attachments.confirm.title"),
						description: translate("attachments.confirm.body", {
							count: pendingItems.length,
							bytes: formatBytes(pendingBytes)
						}),
						cancelLabel: translate("attachments.modal.cancelLabel"),
						confirmLabel: translate("attachments.modal.confirmLabel", { count: pendingItems.length }),
						closeLabel: translate("attachments.confirm.close"),
						busy: cleaning,
						confirmDisabled: unreadableSessions.length > 0 && !ackUnreadable,
						onCancel: closeModal,
						onConfirm: () => {
							confirmClean();
						},
						children: [
							(0, react_jsx_runtime.jsx)("div", {
								className: "dsm-cascade-box",
								children: (0, react_jsx_runtime.jsxs)("ul", {
									className: "dsm-cascade-list",
									children: [
										(0, react_jsx_runtime.jsxs)("li", {
											className: "dsm-cascade-item",
											children: [(0, react_jsx_runtime.jsx)("span", {
												className: "dsm-cascade-title",
												children: translate("attachments.confirm.facts.count")
											}), (0, react_jsx_runtime.jsx)("span", {
												className: "dsm-cascade-meta",
												children: pendingItems.length
											})]
										}),
										(0, react_jsx_runtime.jsxs)("li", {
											className: "dsm-cascade-item",
											children: [(0, react_jsx_runtime.jsx)("span", {
												className: "dsm-cascade-title",
												children: translate("attachments.metric.reclaimable")
											}), (0, react_jsx_runtime.jsx)("span", {
												className: "dsm-cascade-meta",
												children: formatBytes(pendingBytes)
											})]
										}),
										(0, react_jsx_runtime.jsxs)("li", {
											className: "dsm-cascade-item",
											children: [(0, react_jsx_runtime.jsx)("span", {
												className: "dsm-cascade-title",
												children: translate("attachments.confirm.facts.images")
											}), (0, react_jsx_runtime.jsx)("span", {
												className: "dsm-cascade-meta",
												children: pendingImages
											})]
										}),
										(0, react_jsx_runtime.jsxs)("li", {
											className: "dsm-cascade-item",
											children: [(0, react_jsx_runtime.jsx)("span", {
												className: "dsm-cascade-title",
												children: translate("attachments.confirm.facts.files")
											}), (0, react_jsx_runtime.jsx)("span", {
												className: "dsm-cascade-meta",
												children: pendingFiles
											})]
										})
									]
								})
							}),
							(0, react_jsx_runtime.jsx)("p", {
								className: "dsm-inline-warning",
								children: translate("attachments.confirm.irreversible")
							}),
							unreadableSessions.length > 0 ? (0, react_jsx_runtime.jsxs)("div", {
								className: "dsm-att-unreadable-box",
								role: "alert",
								children: [
									(0, react_jsx_runtime.jsx)("span", {
										className: "dsm-att-unreadable-title",
										children: translate("attachments.confirm.unreadableTitle", { count: unreadableSessions.length })
									}),
									(0, react_jsx_runtime.jsx)("ul", {
										className: "dsm-outcome-list",
										children: unreadableSessions.map((warning, index) => (0, react_jsx_runtime.jsxs)("li", {
											className: "dsm-outcome-row",
											children: [
												(0, react_jsx_runtime.jsx)("span", {
													className: "dsm-outcome-id",
													title: warning.sessionId,
													children: shortId(warning.sessionId)
												}),
												(0, react_jsx_runtime.jsx)("span", {
													className: "dsm-outcome-message",
													children: warning.message
												}),
												warning.path !== null ? (0, react_jsx_runtime.jsx)("span", {
													className: "dsm-outcome-path",
													title: warning.path,
													children: warning.path
												}) : null
											]
										}, `${warning.sessionId}-${index}`))
									}),
									(0, react_jsx_runtime.jsxs)("label", {
										className: "dsm-att-ack",
										htmlFor: ackCheckboxId,
										children: [(0, react_jsx_runtime.jsx)(Checkbox, {
											id: ackCheckboxId,
											checked: ackUnreadable,
											onChange: setAckUnreadable,
											ariaLabel: translate("attachments.confirm.unreadableAck", { count: unreadableSessions.length })
										}), (0, react_jsx_runtime.jsx)("span", { children: translate("attachments.confirm.unreadableAck", { count: unreadableSessions.length }) })]
									})
								]
							}) : null,
							cleanError !== null ? (0, react_jsx_runtime.jsx)(Banner, {
								variant: "error",
								title: translate("attachments.cleanError", { message: errorMessage(cleanError, translate) })
							}) : null
						]
					}),
					(0, react_jsx_runtime.jsx)(Modal, {
						open: lightbox !== null,
						onClose: closeLightbox,
						variant: "lightbox",
						zIndex: Z_INDEX.LIGHTBOX,
						title: translate("attachments.lightbox.title"),
						closeLabel: translate("attachments.lightbox.closeLabel"),
						children: lightbox !== null ? (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0, react_jsx_runtime.jsx)("div", {
							className: "dsm-lightbox-body",
							children: (0, react_jsx_runtime.jsx)("img", {
								className: "dsm-lightbox-img",
								src: attachmentPreviewUrl(lightbox.attachmentId),
								alt: translate("attachments.thumbAlt", { name: attachmentTitle(lightbox) })
							})
						}), (0, react_jsx_runtime.jsx)("div", {
							className: "dsm-cascade-box",
							children: (0, react_jsx_runtime.jsxs)("ul", {
								className: "dsm-cascade-list",
								children: [
									(0, react_jsx_runtime.jsxs)("li", {
										className: "dsm-cascade-item",
										children: [(0, react_jsx_runtime.jsx)("span", {
											className: "dsm-cascade-title",
											children: translate("attachments.lightbox.id")
										}), (0, react_jsx_runtime.jsx)("span", {
											className: "dsm-cascade-meta dsm-lightbox-id",
											children: lightbox.attachmentId
										})]
									}),
									(0, react_jsx_runtime.jsxs)("li", {
										className: "dsm-cascade-item",
										children: [(0, react_jsx_runtime.jsx)("span", {
											className: "dsm-cascade-title",
											children: translate("attachments.lightbox.mime")
										}), (0, react_jsx_runtime.jsx)("span", {
											className: "dsm-cascade-meta",
											children: lightbox.mediaType ?? "—"
										})]
									}),
									(0, react_jsx_runtime.jsxs)("li", {
										className: "dsm-cascade-item",
										children: [(0, react_jsx_runtime.jsx)("span", {
											className: "dsm-cascade-title",
											children: translate("attachments.lightbox.dimensions")
										}), (0, react_jsx_runtime.jsx)("span", {
											className: "dsm-cascade-meta",
											children: lightbox.width !== null && lightbox.height !== null ? `${lightbox.width} × ${lightbox.height}` : "—"
										})]
									}),
									(0, react_jsx_runtime.jsxs)("li", {
										className: "dsm-cascade-item",
										children: [(0, react_jsx_runtime.jsx)("span", {
											className: "dsm-cascade-title",
											children: translate("attachments.lightbox.size")
										}), (0, react_jsx_runtime.jsx)("span", {
											className: "dsm-cascade-meta",
											children: formatBytes(lightbox.sizeBytes)
										})]
									}),
									(0, react_jsx_runtime.jsxs)("li", {
										className: "dsm-cascade-item",
										children: [(0, react_jsx_runtime.jsx)("span", {
											className: "dsm-cascade-title",
											children: translate("attachments.lightbox.modified")
										}), (0, react_jsx_runtime.jsx)("span", {
											className: "dsm-cascade-meta",
											children: formatTimestamp(lightbox.modifiedAt)
										})]
									})
								]
							})
						})] }) : null
					})
				]
			});
		}
		// lib/types/client/panel/OldGenerationsSection.js
		function currentVersionOf(sessions) {
			let max = 0;
			for (const session of sessions) if (session.currentVersion > max) max = session.currentVersion;
			return max > 0 ? max : 4;
		}
		/**
		* Legacy generation cleanup section: lists sessions carrying `v0`-`v3`
		* files sorted by reclaimable bytes descending, expands `13/32` file details
		* in a drawer, and confirms L2 deletion via {@link ConfirmDialog}.
		*/
		function OldGenerationsSection({ t, refreshToken = 0, writeDisabled = false, notify, onReclaimableChange, onTasksActivity, activeScanTask = null }) {
			const translate = t ?? toTranslator(void 0);
			const headingId = (0, react.useId)();
			const [scan, setScan] = (0, react.useState)(null);
			const [loading, setLoading] = (0, react.useState)(true);
			const [backgroundScanning, setBackgroundScanning] = (0, react.useState)(false);
			const [loadError, setLoadError] = (0, react.useState)(null);
			const [scopeFilter, setScopeFilter] = (0, react.useState)("all");
			const [sortOrder, setSortOrder] = (0, react.useState)("size-desc");
			const [selectedIds, setSelectedIds] = (0, react.useState)(() => /* @__PURE__ */ new Set());
			const [expandedIds, setExpandedIds] = (0, react.useState)(() => /* @__PURE__ */ new Set());
			const [pending, setPending] = (0, react.useState)(null);
			const [cleaning, setCleaning] = (0, react.useState)(false);
			const [cleanError, setCleanError] = (0, react.useState)(null);
			const [lastRequestedIds, setLastRequestedIds] = (0, react.useState)(void 0);
			const [result, setResult] = (0, react.useState)(null);
			const mountedRef = (0, react.useRef)(true);
			const scanStartedRef = (0, react.useRef)(false);
			const activeScanTaskRef = (0, react.useRef)(activeScanTask);
			activeScanTaskRef.current = activeScanTask;
			const notifyRef = (0, react.useRef)(notify);
			const onReclaimableChangeRef = (0, react.useRef)(onReclaimableChange);
			const translateRef = (0, react.useRef)(translate);
			const onTasksActivityRef = (0, react.useRef)(onTasksActivity);
			(0, react.useEffect)(() => {
				mountedRef.current = true;
				return () => {
					mountedRef.current = false;
				};
			}, []);
			(0, react.useEffect)(() => {
				notifyRef.current = notify;
			}, [notify]);
			(0, react.useEffect)(() => {
				onReclaimableChangeRef.current = onReclaimableChange;
			}, [onReclaimableChange]);
			(0, react.useEffect)(() => {
				translateRef.current = translate;
			}, [translate]);
			(0, react.useEffect)(() => {
				onTasksActivityRef.current = onTasksActivity;
			}, [onTasksActivity]);
			const applyScanResult = (0, react.useCallback)((next) => {
				setScan(next);
				setSelectedIds((prev) => new Set([...prev].filter((id) => next.sessions.some((session) => session.sessionId === id))));
				setExpandedIds((prev) => new Set([...prev].filter((id) => next.sessions.some((session) => session.sessionId === id))));
			}, []);
			const load = (0, react.useCallback)(async (isCancelled = () => false, options) => {
				if (isCancelled() || !mountedRef.current) return;
				setLoading(true);
				setLoadError(null);
				const isCurrent = () => !isCancelled() && mountedRef.current;
				try {
					if (options?.force === true) try {
						await startOldGenerationsScan({ force: true });
						if (!isCurrent()) return;
						scanStartedRef.current = true;
						setBackgroundScanning(true);
						setLoading(false);
						onTasksActivityRef.current?.();
						return;
					} catch {
						const next = await scanOldGenerations();
						if (!isCurrent()) return;
						applyScanResult(next);
						scanStartedRef.current = false;
						setBackgroundScanning(false);
						setLoading(false);
						return;
					}
					let cached;
					try {
						cached = await getCachedOldGenerationsScan();
					} catch {
						cached = await scanOldGenerations();
					}
					if (!isCurrent()) return;
					if (cached !== null) {
						applyScanResult(cached);
						scanStartedRef.current = false;
						setBackgroundScanning(false);
						setLoading(false);
						return;
					}
					if (scanStartedRef.current) {
						setBackgroundScanning(activeScanTaskRef.current !== null);
						setLoading(false);
						return;
					}
					try {
						await startOldGenerationsScan();
						if (!isCurrent()) return;
						scanStartedRef.current = true;
						setBackgroundScanning(true);
						setLoading(false);
						onTasksActivityRef.current?.();
					} catch {
						const next = await scanOldGenerations();
						if (!isCurrent()) return;
						applyScanResult(next);
						scanStartedRef.current = false;
						setBackgroundScanning(false);
						setLoading(false);
					}
				} catch (error) {
					if (!isCurrent()) return;
					setLoadError(error);
					setLoading(false);
				}
			}, [applyScanResult]);
			(0, react.useEffect)(() => {
				let cancelled = false;
				load(() => cancelled);
				return () => {
					cancelled = true;
				};
			}, [load, refreshToken]);
			const sortedSessions = (0, react.useMemo)(() => {
				return sortItems(scan?.sessions ?? [], (a, b) => {
					switch (sortOrder) {
						case "size-asc": return a.totalBytes - b.totalBytes;
						case "files-desc": return b.fileCount - a.fileCount;
						case "files-asc": return a.fileCount - b.fileCount;
						case "title-asc": return compareText(a.title || a.sessionId, b.title || b.sessionId);
						case "title-desc": return compareText(b.title || b.sessionId, a.title || a.sessionId);
						default: return b.totalBytes - a.totalBytes;
					}
				});
			}, [scan?.sessions, sortOrder]);
			const sortOptions = (0, react.useMemo)(() => [
				{
					value: "size-desc",
					label: translate("panel.sort.sizeDesc")
				},
				{
					value: "size-asc",
					label: translate("panel.sort.sizeAsc")
				},
				{
					value: "files-desc",
					label: translate("panel.sort.filesDesc")
				},
				{
					value: "files-asc",
					label: translate("panel.sort.filesAsc")
				},
				{
					value: "title-asc",
					label: translate("panel.sort.titleAsc")
				},
				{
					value: "title-desc",
					label: translate("panel.sort.titleDesc")
				}
			], [translate]);
			const activeCount = (0, react.useMemo)(() => sortedSessions.filter((session) => !session.archived).length, [sortedSessions]);
			const archivedCount = sortedSessions.length - activeCount;
			const visibleSessions = (0, react.useMemo)(() => {
				if (scopeFilter === "active") return sortedSessions.filter((session) => !session.archived);
				if (scopeFilter === "archived") return sortedSessions.filter((session) => session.archived);
				return sortedSessions;
			}, [sortedSessions, scopeFilter]);
			(0, react.useEffect)(() => {
				const visibleSet = new Set(visibleSessions.map((s) => s.sessionId));
				setSelectedIds((prev) => {
					let changed = false;
					const next = /* @__PURE__ */ new Set();
					for (const id of prev) if (visibleSet.has(id)) next.add(id);
					else changed = true;
					return changed ? next : prev;
				});
			}, [visibleSessions]);
			const selectedSessions = (0, react.useMemo)(() => visibleSessions.filter((session) => selectedIds.has(session.sessionId)), [visibleSessions, selectedIds]);
			const selectedFiles = selectedSessions.reduce((sum, session) => sum + session.fileCount, 0);
			const selectedBytes = selectedSessions.reduce((sum, session) => sum + session.totalBytes, 0);
			const localUnsupported = scan?.backend === "unsupported" || loadError instanceof SessionManagerApiError && loadError.code === "unsupported_backend";
			const scanningBackground = backgroundScanning || activeScanTask !== void 0 && activeScanTask !== null;
			const writeBlocked = writeDisabled || localUnsupported || cleaning;
			const totalFiles = scan?.totalFiles ?? 0;
			const totalBytes = scan?.totalBytes ?? 0;
			(0, react.useEffect)(() => {
				onReclaimableChangeRef.current?.(totalBytes);
			}, [totalBytes]);
			const toggleSession = (sessionId) => {
				setSelectedIds((prev) => {
					const next = new Set(prev);
					if (next.has(sessionId)) next.delete(sessionId);
					else next.add(sessionId);
					return next;
				});
			};
			const toggleExpanded = (sessionId) => {
				setExpandedIds((prev) => {
					const next = new Set(prev);
					if (next.has(sessionId)) next.delete(sessionId);
					else next.add(sessionId);
					return next;
				});
			};
			const toggleAllVisible = () => {
				if (writeBlocked) return;
				const allSelected = visibleSessions.length > 0 && visibleSessions.every((session) => selectedIds.has(session.sessionId));
				setSelectedIds((prev) => {
					const next = new Set(prev);
					if (allSelected) for (const session of visibleSessions) next.delete(session.sessionId);
					else for (const session of visibleSessions) next.add(session.sessionId);
					return next;
				});
			};
			const handleInvertSelection = () => {
				if (writeBlocked) return;
				setSelectedIds((prev) => invertSelection(prev, visibleSessions.map((session) => session.sessionId)));
			};
			const openSelectedConfirm = () => {
				if (selectedSessions.length === 0) return;
				setCleanError(null);
				setPending({
					kind: "selected",
					sessionIds: selectedSessions.map((session) => session.sessionId),
					sessions: selectedSessions,
					files: selectedFiles,
					bytes: selectedBytes,
					currentVersion: currentVersionOf(selectedSessions)
				});
			};
			const openAllConfirm = () => {
				if (sortedSessions.length === 0) return;
				setCleanError(null);
				setPending({
					kind: "all",
					sessions: sortedSessions,
					files: totalFiles,
					bytes: totalBytes,
					currentVersion: currentVersionOf(sortedSessions)
				});
			};
			const closeModal = () => {
				if (!cleaning) setPending(null);
			};
			const runClean = async (sessionIds) => {
				if (cleaning) return;
				setCleaning(true);
				setCleanError(null);
				setLastRequestedIds(sessionIds);
				try {
					const next = await cleanOldGenerations(sessionIds);
					if (!mountedRef.current) return;
					setSelectedIds(/* @__PURE__ */ new Set());
					setPending(null);
					if (next.errors.length === 0 && next.skipped.length === 0) {
						setResult(null);
						notifyRef.current?.(translateRef.current("oldGen.notifyDone", {
							files: next.deletedFiles,
							bytes: formatBytes(next.freedBytes)
						}), true);
					} else {
						setResult(next);
						if (next.errors.length === 0) notifyRef.current?.(translateRef.current("oldGen.notifyDone", {
							files: next.deletedFiles,
							bytes: formatBytes(next.freedBytes)
						}), true);
					}
					load();
					onTasksActivityRef.current?.();
				} catch (error) {
					if (!mountedRef.current) return;
					setPending(null);
					setCleanError(error);
				} finally {
					if (mountedRef.current) setCleaning(false);
				}
			};
			const confirmClean = async () => {
				if (pending === null || cleaning) return;
				const sessionIds = pending.kind === "selected" ? pending.sessionIds : void 0;
				await runClean(sessionIds);
			};
			const metricItems = scan ? [
				{
					label: translate("metrics.affectedSessions"),
					value: sortedSessions.length
				},
				{
					label: translate("metrics.legacyFiles"),
					value: totalFiles
				},
				{
					label: translate("metrics.reclaimable"),
					value: formatBytes(totalBytes),
					tone: totalBytes > 0 ? "warn" : "default"
				}
			] : [];
			const failedSessionIds = (0, react.useMemo)(() => Array.from(new Set((result?.errors ?? []).map((item) => item.sessionId))), [result?.errors]);
			return (0, react_jsx_runtime.jsxs)("section", {
				className: "dsm-section",
				"aria-labelledby": headingId,
				children: [
					(0, react_jsx_runtime.jsx)(SectionHeader, {
						title: translate("oldGen.title"),
						titleId: headingId,
						description: translate("oldGen.description"),
						actions: (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0, react_jsx_runtime.jsx)(Button, {
							variant: "secondary",
							size: "sm",
							icon: (0, react_jsx_runtime.jsx)(IconRefresh, {}),
							onClick: () => {
								load(() => false, { force: true });
							},
							disabled: loading,
							children: loading ? translate("panel.loading") : translate("oldGen.refresh")
						}), sortedSessions.length > 0 ? (0, react_jsx_runtime.jsx)(Button, {
							variant: "danger-outline",
							size: "sm",
							onClick: openAllConfirm,
							disabled: writeBlocked,
							children: translate("oldGen.cleanAll", { count: sortedSessions.length })
						}) : null] })
					}),
					loadError && !localUnsupported ? (0, react_jsx_runtime.jsx)(Banner, {
						variant: "error",
						title: translate("oldGen.loadError", { message: errorMessage(loadError, translate) }),
						actions: (0, react_jsx_runtime.jsx)(Button, {
							variant: "secondary",
							size: "sm",
							icon: (0, react_jsx_runtime.jsx)(IconRefresh, {}),
							onClick: () => {
								load();
							},
							children: translate("panel.retry")
						})
					}) : null,
					!localUnsupported && scanningBackground ? (0, react_jsx_runtime.jsx)(Banner, {
						variant: "info",
						title: translate("oldGen.scanningBackground")
					}) : null,
					cleanError ? (0, react_jsx_runtime.jsx)(Banner, {
						variant: "error",
						title: translate("oldGen.cleanError", { message: errorMessage(cleanError, translate) }),
						actions: (0, react_jsx_runtime.jsx)(Button, {
							variant: "secondary",
							size: "sm",
							icon: (0, react_jsx_runtime.jsx)(IconRefresh, {}),
							onClick: () => {
								runClean(lastRequestedIds);
							},
							disabled: writeBlocked,
							children: translate("panel.retry")
						})
					}) : null,
					result !== null ? (0, react_jsx_runtime.jsxs)(Banner, {
						variant: result.errors.length > 0 ? "error" : "warn",
						title: translate("oldGen.result.title"),
						description: translate("oldGen.result.summary", {
							files: result.deletedFiles,
							bytes: formatBytes(result.freedBytes)
						}),
						actions: (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [failedSessionIds.length > 0 ? (0, react_jsx_runtime.jsx)(Button, {
							variant: "secondary",
							size: "sm",
							icon: (0, react_jsx_runtime.jsx)(IconRefresh, {}),
							onClick: () => {
								runClean(failedSessionIds);
							},
							disabled: writeBlocked,
							children: translate("panel.retryFailed")
						}) : null, (0, react_jsx_runtime.jsx)(Button, {
							variant: "ghost",
							size: "sm",
							onClick: () => {
								setResult(null);
							},
							children: translate("panel.dismiss")
						})] }),
						children: [result.skipped.length > 0 ? (0, react_jsx_runtime.jsxs)("div", {
							className: "dsm-delete-section",
							children: [(0, react_jsx_runtime.jsx)("span", {
								className: "dsm-delete-section-title",
								children: translate("oldGen.result.skipped")
							}), (0, react_jsx_runtime.jsx)("ul", {
								className: "dsm-outcome-list",
								children: result.skipped.map((skip, index) => (0, react_jsx_runtime.jsxs)("li", {
									className: "dsm-outcome-row",
									children: [
										(0, react_jsx_runtime.jsx)("span", {
											className: "dsm-outcome-id",
											title: skip.sessionId,
											children: shortId(skip.sessionId)
										}),
										(0, react_jsx_runtime.jsx)(Badge, {
											variant: "warn",
											children: translate(`oldGen.result.skip.${skip.reason}`)
										}),
										(0, react_jsx_runtime.jsx)("span", {
											className: "dsm-outcome-message",
											children: skip.message
										}),
										skip.path !== null ? (0, react_jsx_runtime.jsx)("span", {
											className: "dsm-outcome-path",
											title: skip.path,
											children: skip.path
										}) : null
									]
								}, `${skip.sessionId}-${index}`))
							})]
						}) : null, result.errors.length > 0 ? (0, react_jsx_runtime.jsxs)("div", {
							className: "dsm-delete-section",
							children: [(0, react_jsx_runtime.jsx)("span", {
								className: "dsm-delete-section-title",
								children: translate("oldGen.result.errors")
							}), (0, react_jsx_runtime.jsx)("ul", {
								className: "dsm-outcome-list",
								children: result.errors.map((failure, index) => (0, react_jsx_runtime.jsxs)("li", {
									className: "dsm-outcome-row",
									children: [
										(0, react_jsx_runtime.jsx)("span", {
											className: "dsm-outcome-id",
											title: failure.sessionId,
											children: shortId(failure.sessionId)
										}),
										(0, react_jsx_runtime.jsx)("span", {
											className: "dsm-outcome-message",
											children: failure.message
										}),
										failure.path !== null ? (0, react_jsx_runtime.jsx)("span", {
											className: "dsm-outcome-path",
											title: failure.path,
											children: failure.path
										}) : null
									]
								}, `${failure.sessionId}-${index}`))
							})]
						}) : null]
					}) : null,
					scan !== null ? (0, react_jsx_runtime.jsx)(MetricsStrip, {
						items: metricItems,
						columns: 3
					}) : loading ? (0, react_jsx_runtime.jsx)(SkeletonMetrics, {
						columns: 3,
						ariaLabel: translate("oldGen.loadingAria")
					}) : null,
					scan !== null ? (0, react_jsx_runtime.jsx)("div", {
						className: "dsm-search-summary",
						children: (0, react_jsx_runtime.jsx)("span", {
							className: "dsm-num",
							children: translate("oldGen.scan.cachedAt", { time: formatTimestamp(scan.scannedAt) })
						})
					}) : null,
					scan === null ? loading ? (0, react_jsx_runtime.jsx)(SkeletonList, {
						rows: 3,
						variant: "oldgen",
						ariaLabel: translate("oldGen.loadingAria")
					}) : null : sortedSessions.length === 0 ? (0, react_jsx_runtime.jsx)(EmptyState, {
						icon: (0, react_jsx_runtime.jsx)(IconCheckCircle, { size: 20 }),
						title: translate("oldGen.emptyTitle"),
						description: translate("oldGen.empty")
					}) : (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
						(0, react_jsx_runtime.jsxs)("div", {
							className: "dsm-toolbar",
							children: [(0, react_jsx_runtime.jsxs)("div", {
								className: "dsm-toolbar-left",
								role: "group",
								"aria-label": translate("oldGen.title"),
								children: [
									(0, react_jsx_runtime.jsxs)(FilterChip, {
										active: scopeFilter === "all",
										onClick: () => setScopeFilter("all"),
										children: [
											translate("filter.all"),
											" ",
											(0, react_jsx_runtime.jsx)("span", {
												className: "dsm-num",
												children: sortedSessions.length
											})
										]
									}),
									(0, react_jsx_runtime.jsxs)(FilterChip, {
										active: scopeFilter === "active",
										onClick: () => setScopeFilter("active"),
										children: [
											translate("filter.activeOnly"),
											" ",
											(0, react_jsx_runtime.jsx)("span", {
												className: "dsm-num",
												children: activeCount
											})
										]
									}),
									(0, react_jsx_runtime.jsxs)(FilterChip, {
										active: scopeFilter === "archived",
										onClick: () => setScopeFilter("archived"),
										children: [
											translate("filter.archivedOnly"),
											" ",
											(0, react_jsx_runtime.jsx)("span", {
												className: "dsm-num",
												children: archivedCount
											})
										]
									})
								]
							}), (0, react_jsx_runtime.jsx)("div", {
								className: "dsm-toolbar-right",
								children: (0, react_jsx_runtime.jsx)(SortSelect, {
									value: sortOrder,
									options: sortOptions,
									ariaLabel: translate("panel.sort.ariaLabel"),
									onChange: (value) => setSortOrder(value)
								})
							})]
						}),
						(0, react_jsx_runtime.jsx)(BatchBar, {
							selectedCount: selectedSessions.length,
							totalSelectable: visibleSessions.length,
							summaryText: translate("selection.selectedCount", {
								selected: selectedSessions.length,
								total: visibleSessions.length
							}),
							invertLabel: translate("selection.invertSelection"),
							selectAllLabel: translate("selection.selectAllOldGen"),
							regionLabel: translate("selection.batchRegion"),
							onToggleAll: toggleAllVisible,
							onInvert: handleInvertSelection,
							disabled: writeBlocked,
							actions: (0, react_jsx_runtime.jsx)(Button, {
								variant: "danger-outline",
								size: "sm",
								onClick: openSelectedConfirm,
								disabled: writeBlocked || selectedSessions.length === 0,
								children: translate("oldGen.cleanSelected", { count: selectedSessions.length })
							})
						}),
						visibleSessions.length === 0 ? (0, react_jsx_runtime.jsx)(EmptyState, {
							icon: (0, react_jsx_runtime.jsx)(IconSearch, { size: 20 }),
							title: translate("oldGen.emptyHiddenTitle"),
							description: scopeFilter === "active" && archivedCount > 0 ? translate("oldGen.emptyArchivedHidden") : translate("archive.emptyFiltered"),
							action: (0, react_jsx_runtime.jsx)(Button, {
								variant: "secondary",
								size: "sm",
								onClick: () => setScopeFilter("all"),
								children: translate("panel.resetFilters")
							})
						}) : (0, react_jsx_runtime.jsxs)(ListShell, { children: [(0, react_jsx_runtime.jsxs)(ListHeader, {
							variant: "oldgen",
							children: [
								(0, react_jsx_runtime.jsx)("span", {}),
								(0, react_jsx_runtime.jsx)("span", { children: translate("list.col.session") }),
								(0, react_jsx_runtime.jsx)("span", {
									className: "dsm-col-right dsm-col-time",
									children: translate("list.col.files")
								}),
								(0, react_jsx_runtime.jsx)("span", {
									className: "dsm-col-right",
									children: translate("list.col.reclaimable")
								}),
								(0, react_jsx_runtime.jsx)("span", {
									className: "dsm-col-right",
									children: translate("list.col.action")
								})
							]
						}), (0, react_jsx_runtime.jsx)(VirtualList, {
							items: visibleSessions,
							estimateSize: 48,
							getItemKey: (session) => session.sessionId,
							renderItem: (session, index) => {
								const label = session.title ?? translate("badge.untitled");
								const expanded = expandedIds.has(session.sessionId);
								const selected = selectedIds.has(session.sessionId);
								const drawerId = `${headingId}-files-${index}`;
								return (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0, react_jsx_runtime.jsxs)(ListRow, {
									variant: "oldgen",
									selected,
									onToggle: () => toggleExpanded(session.sessionId),
									children: [
										(0, react_jsx_runtime.jsx)(Checkbox, {
											checked: selected,
											disabled: writeBlocked,
											stopPropagation: true,
											ariaLabel: translate("selection.selectSession", { id: shortId(session.sessionId) }),
											onChange: () => toggleSession(session.sessionId)
										}),
										(0, react_jsx_runtime.jsx)("div", {
											className: "dsm-row-main",
											children: (0, react_jsx_runtime.jsxs)("div", {
												className: "dsm-row-title-line",
												children: [
													(0, react_jsx_runtime.jsx)("span", {
														className: "dsm-row-title",
														title: label,
														children: label
													}),
													(0, react_jsx_runtime.jsx)(Badge, {
														variant: "neutral",
														className: "dsm-num",
														title: session.currentPath,
														children: translate("oldGen.currentVersion", { version: formatVersion(session.currentVersion) })
													}),
													session.archived ? (0, react_jsx_runtime.jsx)(Badge, {
														variant: "neutral",
														children: translate("badge.archived")
													}) : null
												]
											})
										}),
										(0, react_jsx_runtime.jsx)("span", {
											className: "dsm-row-time dsm-num",
											children: translate("oldGen.fileCount", { count: session.fileCount })
										}),
										(0, react_jsx_runtime.jsx)("span", {
											className: "dsm-row-size",
											children: formatBytes(session.totalBytes)
										}),
										(0, react_jsx_runtime.jsx)("span", {
											className: "dsm-col-right",
											children: (0, react_jsx_runtime.jsxs)(Button, {
												variant: "ghost",
												size: "sm",
												"aria-expanded": expanded,
												"aria-controls": drawerId,
												"aria-label": expanded ? translate("oldGen.hideFiles", { name: label }) : translate("oldGen.showFiles", { name: label }),
												onClick: () => toggleExpanded(session.sessionId),
												children: [expanded ? translate("oldGen.hideShort") : translate("oldGen.showShort"), expanded ? (0, react_jsx_runtime.jsx)(IconChevronUp, { size: 14 }) : (0, react_jsx_runtime.jsx)(IconChevronDown, { size: 14 })]
											})
										})
									]
								}), (0, react_jsx_runtime.jsxs)(ListDrawer, {
									open: expanded,
									id: drawerId,
									footer: (0, react_jsx_runtime.jsx)("span", {
										className: "dsm-mono",
										children: session.currentPath
									}),
									children: [(0, react_jsx_runtime.jsx)("div", {
										className: "dsm-drawer-meta",
										children: (0, react_jsx_runtime.jsxs)("div", {
											className: "dsm-drawer-meta-row",
											children: [(0, react_jsx_runtime.jsx)("span", {
												className: "dsm-drawer-meta-label",
												children: translate("session.idLabel")
											}), (0, react_jsx_runtime.jsx)("span", {
												className: "dsm-drawer-meta-value dsm-mono",
												children: session.sessionId
											})]
										})
									}), (0, react_jsx_runtime.jsx)("ul", {
										className: "dsm-sublist",
										"aria-label": translate("list.col.files"),
										children: session.files.map((file) => (0, react_jsx_runtime.jsxs)(SubRow, {
											variant: "file",
											children: [
												(0, react_jsx_runtime.jsx)("span", {
													className: "dsm-subrow-name dsm-mono",
													title: file.path,
													children: file.name
												}),
												(0, react_jsx_runtime.jsx)(Badge, {
													variant: "outline",
													className: "dsm-num",
													children: translate("oldGen.legacyVersion", { version: formatVersion(file.version) })
												}),
												(0, react_jsx_runtime.jsx)("span", {
													className: "dsm-subrow-size",
													children: formatBytes(file.sizeBytes)
												})
											]
										}, file.path))
									})]
								})] });
							}
						})] })
					] }),
					(0, react_jsx_runtime.jsx)(ConfirmDialog, {
						level: "L2",
						open: pending !== null,
						title: translate("oldGen.confirm.title"),
						description: pending !== null ? translate("oldGen.confirm.body", {
							files: pending.files,
							sessions: pending.sessions.length,
							bytes: formatBytes(pending.bytes)
						}) : void 0,
						closeLabel: translate("panel.closeDialog"),
						cancelLabel: translate("oldGen.modal.cancelLabel"),
						confirmLabel: cleaning ? translate("oldGen.cleaning") : pending !== null ? translate("oldGen.modal.confirmLabel", { files: pending.files }) : "",
						busy: cleaning,
						onCancel: closeModal,
						onConfirm: () => {
							confirmClean();
						},
						children: pending !== null ? (0, react_jsx_runtime.jsx)(Banner, {
							variant: "info",
							title: translate("oldGen.confirm.safety", { version: formatVersion(pending.currentVersion) })
						}) : null
					})
				]
			});
		}
		const SUPPORTED_FIELD_SET = /* @__PURE__ */ new Set([
			"workspace",
			"type",
			"session",
			"title"
		]);
		const FIELD_PREFIX_RE = /^([a-zA-Z][a-zA-Z0-9_-]*):/;
		function isWhitespace(ch) {
			return ch !== void 0 && /\s/u.test(ch);
		}
		function readUntilBoundary(query, start) {
			let index = start;
			while (index < query.length) {
				const ch = query[index];
				if (isWhitespace(ch) || ch === "\"") break;
				index += 1;
			}
			return index;
		}
		function readUntilWhitespace(query, start) {
			let index = start;
			while (index < query.length && !isWhitespace(query[index])) index += 1;
			return index;
		}
		function hasAttachedFieldValue(query, colonEnd) {
			const next = query[colonEnd];
			if (next === void 0 || isWhitespace(next)) return false;
			if (query.slice(colonEnd, colonEnd + 2) === "//") return false;
			if (next === ":" || next === "\\") return false;
			return true;
		}
		function tryParseFieldExpression(query, fieldStart, tokenStart, negated) {
			const match = FIELD_PREFIX_RE.exec(query.slice(fieldStart));
			if (match === null) return null;
			const fieldRaw = match[1] ?? "";
			const colonEnd = fieldStart + fieldRaw.length + 1;
			if (!hasAttachedFieldValue(query, colonEnd)) {
				if (query.slice(colonEnd, colonEnd + 2) === "//") return { nextIndex: readUntilWhitespace(query, colonEnd) };
				return null;
			}
			let end;
			let value;
			if (query[colonEnd] === "\"") {
				const closeIdx = query.indexOf("\"", colonEnd + 1);
				if (closeIdx < 0) return {
					nextIndex: query.length,
					error: { kind: "unclosed_quote" }
				};
				end = closeIdx + 1;
				value = query.slice(colonEnd + 1, closeIdx);
			} else {
				end = readUntilBoundary(query, colonEnd);
				value = query.slice(colonEnd, end);
			}
			const fieldLower = fieldRaw.toLowerCase();
			if (!SUPPORTED_FIELD_SET.has(fieldLower)) return {
				nextIndex: end,
				error: {
					kind: "unknown_field",
					field: fieldRaw
				}
			};
			const raw = query.slice(tokenStart, end);
			return {
				nextIndex: end,
				chip: {
					id: `field:${tokenStart}:${end}:${raw}`,
					kind: "field",
					raw,
					label: raw,
					value,
					start: tokenStart,
					end,
					field: fieldLower,
					...negated ? { negated: true } : {}
				}
			};
		}
		/**
		* Split a search query into removable chips while collecting the first syntax
		* error. Parsing is total: it never throws, and offsets always refer to the
		* original query so chips can be removed precisely.
		*/
		function parseSearchQuery(query) {
			const chips = [];
			let error = null;
			const setFirstError = (nextError) => {
				if (error === null) error = nextError;
			};
			let index = 0;
			const len = query.length;
			while (index < len) {
				if (isWhitespace(query[index])) {
					index += 1;
					continue;
				}
				const start = index;
				const ch = query[index];
				if (ch === "\"") {
					const closeIdx = query.indexOf("\"", index + 1);
					if (closeIdx < 0) {
						setFirstError({ kind: "unclosed_quote" });
						break;
					}
					const end = closeIdx + 1;
					const raw = query.slice(start, end);
					const inner = query.slice(index + 1, closeIdx).trim();
					if (inner.length > 0) chips.push({
						id: `phrase:${start}:${end}:${raw}`,
						kind: "phrase",
						raw,
						label: raw,
						value: inner,
						start,
						end
					});
					index = end;
					continue;
				}
				if (ch === "-" && index + 1 < len && !isWhitespace(query[index + 1])) {
					if (query[index + 1] === "\"") {
						const closeIdx = query.indexOf("\"", index + 2);
						if (closeIdx < 0) {
							setFirstError({ kind: "unclosed_quote" });
							break;
						}
						const end = closeIdx + 1;
						const raw = query.slice(start, end);
						const inner = query.slice(index + 2, closeIdx).trim();
						if (inner.length > 0) chips.push({
							id: `exclude:${start}:${end}:${raw}`,
							kind: "exclude",
							raw,
							label: raw,
							value: inner,
							start,
							end,
							negated: true
						});
						index = end;
						continue;
					}
					const negatedField = tryParseFieldExpression(query, index + 1, start, true);
					if (negatedField !== null) {
						if (negatedField.chip !== void 0) chips.push(negatedField.chip);
						if (negatedField.error !== void 0) setFirstError(negatedField.error);
						index = negatedField.nextIndex;
						continue;
					}
					const end = readUntilBoundary(query, index + 1);
					const term = query.slice(index + 1, end);
					if (term.length > 0 && !/^-+$/u.test(term)) {
						const raw = query.slice(start, end);
						chips.push({
							id: `exclude:${start}:${end}:${raw}`,
							kind: "exclude",
							raw,
							label: raw,
							value: term,
							start,
							end,
							negated: true
						});
					}
					index = end;
					continue;
				}
				const fieldOutcome = tryParseFieldExpression(query, index, start, false);
				if (fieldOutcome !== null) {
					if (fieldOutcome.chip !== void 0) chips.push(fieldOutcome.chip);
					if (fieldOutcome.error !== void 0) setFirstError(fieldOutcome.error);
					index = fieldOutcome.nextIndex;
					continue;
				}
				index = readUntilBoundary(query, index);
			}
			return {
				chips,
				error
			};
		}
		/**
		* Remove one chip span from the query, collapsing the surrounding whitespace.
		* Offsets are clamped defensively so stale chips from an edited query cannot
		* slice outside the string.
		*/
		function removeQueryChip(query, chip) {
			const start = Math.max(0, Math.min(chip.start, query.length));
			const end = Math.max(start, Math.min(chip.end, query.length));
			if (start === end) return query;
			const left = query.slice(0, start).replace(/\s+$/u, "");
			const right = query.slice(end).replace(/^\s+/u, "");
			if (left.length === 0) return right;
			if (right.length === 0) return left;
			return `${left} ${right}`;
		}
		// lib/types/client/panel/workspace-index-actions.js
		/**
		* Remove selected workspace IDs that are no longer present in `workspaces`.
		* Returns the original set instance when nothing changed.
		*/
		function pruneSelectedWorkspaceIds(selected, workspaces) {
			if (selected.size === 0) return selected;
			const available = new Set(workspaces.map((item) => item.workspaceId));
			let changed = false;
			const next = /* @__PURE__ */ new Set();
			for (const id of selected) if (available.has(id)) next.add(id);
			else changed = true;
			return changed ? next : selected;
		}
		/**
		* Partition the selected workspaces into eligible target lists for each batch
		* index operation while preserving list order.
		*/
		function getWorkspaceBatchTargets(workspaces, selectedIds) {
			const selected = workspaces.filter((workspace) => selectedIds.has(workspace.workspaceId));
			return {
				enable: selected.filter((workspace) => !workspace.enabled),
				disable: selected.filter((workspace) => workspace.enabled),
				rebuild: selected.filter((workspace) => workspace.enabled),
				clear: selected,
				cancel: selected.filter((workspace) => workspace.status === "indexing" || workspace.activeTask !== null && workspace.activeTask !== void 0 && workspace.activeTask.cancellable)
			};
		}
		/**
		* Resolve the updated workspace summary from a cancel response, falling back
		* to the row that initiated the request when the host could not re-read it.
		*/
		function resolveCancelledWorkspace(result, fallback) {
			return result.workspace ?? fallback;
		}
		/**
		* Collect fulfilled summaries and per-workspace failures from a settled batch
		* request list.
		*/
		function summarizeWorkspaceBatchResults(targets, results) {
			const summaries = [];
			const failures = [];
			for (let i = 0; i < results.length; i += 1) {
				const result = results[i];
				const target = targets[i];
				if (result === void 0 || target === void 0) continue;
				if (result.status === "fulfilled") summaries.push(result.value);
				else failures.push({
					workspaceId: target.workspaceId,
					error: result.reason
				});
			}
			return {
				summaries,
				failures
			};
		}
		// lib/types/client/panel/SearchSection.js
		const EVENT_RANGES = [
			"messages",
			"all",
			"tools"
		];
		const MATCHES_PER_SESSION_OPTIONS = [
			1,
			3,
			5
		];
		const EVENT_RANGE_TYPES = {
			messages: ["user/message", "assistant/message"],
			all: void 0,
			tools: ["tool/call", "tool/result"]
		};
		const DEFAULT_WORKSPACE_TOOL_POLICY = {
			toolDisabledOverride: false,
			allowCrossWorkspaceRead: true,
			crossWorkspaceEnabled: "inherit",
			currentSessionSearchEnabled: "inherit",
			updatedAt: 0
		};
		const BACKSLASH = String.fromCharCode(92);
		const REGEX_SPECIALS = /* @__PURE__ */ new Set([
			BACKSLASH,
			"^",
			"$",
			".",
			"*",
			"+",
			"?",
			"(",
			")",
			"[",
			"]",
			"{",
			"}",
			"|"
		]);
		function emptyEventPane() {
			return {
				loading: false,
				error: null,
				items: [],
				nextCursor: null,
				total: 0
			};
		}
		function makeUngroupedSummary() {
			return {
				workspaceId: UNGROUPED_WORKSPACE_ID,
				title: "",
				path: null,
				isUngrouped: true,
				enabled: false,
				includeToolResult: false,
				status: "idle",
				totalSessions: 0,
				indexedSessions: 0,
				indexSizeBytes: 0,
				progressCompleted: 0,
				progressTotal: 0,
				lastFailed: 0,
				lastIndexedAt: null,
				lastError: null,
				updatedAt: 0
			};
		}
		function taskPhaseBadgeVariant$1(phase) {
			switch (phase) {
				case "completed": return "success";
				case "failed": return "danger";
				case "cancelled": return "warn";
				case "queued": return "neutral";
				default: return "info";
			}
		}
		function taskPhaseStatus$1(phase) {
			switch (phase) {
				case "completed": return "completed";
				case "cancelled": return "cancelled";
				case "failed": return "failed";
				default: return "running";
			}
		}
		function eventsRangeTypes(range) {
			const types = EVENT_RANGE_TYPES[range];
			return types === void 0 ? void 0 : [...types];
		}
		function escapeRegExp(value) {
			let escaped = "";
			for (const char of value) escaped += REGEX_SPECIALS.has(char) ? BACKSLASH + char : char;
			return escaped;
		}
		/**
		* Case-insensitive highlight of the query tokens inside a plain snippet.
		* Returns React text/mark nodes only — never HTML — so snippets stay inert.
		*/
		function highlightText(text, tokens) {
			const cleaned = tokens.map((token) => token.trim()).filter((token) => token.length > 0);
			if (cleaned.length === 0) return [text];
			const unique = [...new Set(cleaned)].sort((a, b) => b.length - a.length);
			let pattern;
			try {
				pattern = new RegExp(unique.map(escapeRegExp).join("|"), "gi");
			} catch {
				return [text];
			}
			const nodes = [];
			let last = 0;
			for (const match of text.matchAll(pattern)) {
				const index = match.index ?? 0;
				if (index > last) nodes.push(text.slice(last, index));
				nodes.push((0, react_jsx_runtime.jsx)("mark", {
					className: "dsm-search-mark",
					children: match[0]
				}, `${index}-${match[0]}`));
				last = index + match[0].length;
			}
			if (last < text.length) nodes.push(text.slice(last));
			return nodes.length > 0 ? nodes : [text];
		}
		/**
		* Search & Index tab: advanced full-text search with query syntax chips,
		* inline syntax validation, syntax help, keyboard shortcuts (`/` and `Esc`),
		* session & event hit inspection, and L3 per-workspace index management.
		*/
		function SearchSection({ t, refreshToken = 0, focusedWorkspaceId = null, onClearFocus, openHostSession, notify, onIndexSummaryChange, onIndexTasksChanged, onTasksActivity }) {
			const translate = t ?? toTranslator(void 0);
			const searchHeadingId = (0, react.useId)();
			const toolsHeadingId = (0, react.useId)();
			const indexHeadingId = (0, react.useId)();
			const syntaxHelpId = (0, react.useId)();
			const baseId = (0, react.useId)();
			const mountedRef = (0, react.useRef)(true);
			const statusSeqRef = (0, react.useRef)(0);
			const toolPolicySeqRef = (0, react.useRef)(0);
			const toolPolicySavingRef = (0, react.useRef)(false);
			const searchInputRef = (0, react.useRef)(null);
			const onClearFocusRef = (0, react.useRef)(onClearFocus);
			onClearFocusRef.current = onClearFocus;
			const notifyRef = (0, react.useRef)(notify);
			notifyRef.current = notify;
			const onIndexSummaryChangeRef = (0, react.useRef)(onIndexSummaryChange);
			onIndexSummaryChangeRef.current = onIndexSummaryChange;
			const onIndexTasksChangedRef = (0, react.useRef)(onIndexTasksChanged);
			onIndexTasksChangedRef.current = onIndexTasksChanged;
			const onTasksActivityRef = (0, react.useRef)(onTasksActivity);
			onTasksActivityRef.current = onTasksActivity;
			const translateRef = (0, react.useRef)(translate);
			translateRef.current = translate;
			const notifyTasksActivity = (0, react.useCallback)(() => {
				if (onTasksActivityRef.current !== void 0) onTasksActivityRef.current();
				else onIndexTasksChangedRef.current?.();
			}, []);
			const [indexStatus, setIndexStatus] = (0, react.useState)(null);
			const [statusLoading, setStatusLoading] = (0, react.useState)(true);
			const [statusError, setStatusError] = (0, react.useState)(null);
			const [toolPolicy, setToolPolicy] = (0, react.useState)(null);
			const [toolPolicyLoading, setToolPolicyLoading] = (0, react.useState)(true);
			const [toolPolicyError, setToolPolicyError] = (0, react.useState)(null);
			const [toolPolicySaveError, setToolPolicySaveError] = (0, react.useState)(null);
			const [toolPolicySaving, setToolPolicySaving] = (0, react.useState)(false);
			const [query, setQuery] = (0, react.useState)("");
			const [workspaceFilter, setWorkspaceFilter] = (0, react.useState)("");
			const [eventRange, setEventRange] = (0, react.useState)("messages");
			const [matchesPerSession, setMatchesPerSession] = (0, react.useState)(3);
			const [syntaxHelpOpen, setSyntaxHelpOpen] = (0, react.useState)(false);
			const [searching, setSearching] = (0, react.useState)(false);
			const [searchError, setSearchError] = (0, react.useState)(null);
			const [searchResult, setSearchResult] = (0, react.useState)(null);
			const [submittedEventTypes, setSubmittedEventTypes] = (0, react.useState)(void 0);
			const [expanded, setExpanded] = (0, react.useState)(() => /* @__PURE__ */ new Set());
			const [eventPanes, setEventPanes] = (0, react.useState)({});
			const [busyIds, setBusyIds] = (0, react.useState)(() => /* @__PURE__ */ new Set());
			const [selectedWorkspaceIds, setSelectedWorkspaceIds] = (0, react.useState)(() => /* @__PURE__ */ new Set());
			const [batchBusy, setBatchBusy] = (0, react.useState)(false);
			const [compactBusy, setCompactBusy] = (0, react.useState)(false);
			const [actionError, setActionError] = (0, react.useState)(null);
			const [focusedHighlight, setFocusedHighlight] = (0, react.useState)(null);
			const [pendingFocus, setPendingFocus] = (0, react.useState)(null);
			(0, react.useEffect)(() => {
				mountedRef.current = true;
				return () => {
					mountedRef.current = false;
				};
			}, []);
			const loadStatus = (0, react.useCallback)(async () => {
				const seq = statusSeqRef.current + 1;
				statusSeqRef.current = seq;
				try {
					const next = await getSearchIndexStatus();
					if (!mountedRef.current || seq !== statusSeqRef.current) return;
					setIndexStatus(next);
					setStatusError(null);
				} catch (error) {
					if (!mountedRef.current || seq !== statusSeqRef.current) return;
					setStatusError(error);
				} finally {
					if (mountedRef.current && seq === statusSeqRef.current) setStatusLoading(false);
				}
			}, []);
			const loadToolPolicy = (0, react.useCallback)(async () => {
				const seq = toolPolicySeqRef.current + 1;
				toolPolicySeqRef.current = seq;
				try {
					const next = await getSearchToolPolicy();
					if (!mountedRef.current || seq !== toolPolicySeqRef.current) return;
					setToolPolicy(next);
					setToolPolicyError(null);
				} catch (error) {
					if (!mountedRef.current || seq !== toolPolicySeqRef.current) return;
					setToolPolicyError(error);
				} finally {
					if (mountedRef.current && seq === toolPolicySeqRef.current) setToolPolicyLoading(false);
				}
			}, []);
			const runToolPolicyUpdate = (0, react.useCallback)(async (body) => {
				if (toolPolicySavingRef.current) return;
				toolPolicySavingRef.current = true;
				setToolPolicySaving(true);
				setToolPolicySaveError(null);
				try {
					const next = await updateSearchToolPolicy(body);
					if (!mountedRef.current) return;
					setToolPolicy(next);
					setToolPolicyError(null);
				} catch (error) {
					if (!mountedRef.current) return;
					setToolPolicySaveError(error);
				} finally {
					toolPolicySavingRef.current = false;
					if (mountedRef.current) setToolPolicySaving(false);
				}
			}, []);
			(0, react.useEffect)(() => {
				loadStatus();
				loadToolPolicy();
			}, [
				loadStatus,
				loadToolPolicy,
				refreshToken
			]);
			const workspaces = (0, react.useMemo)(() => {
				const raw = indexStatus?.workspaces ?? [];
				const grouped = raw.filter((item) => item.workspaceId !== UNGROUPED_WORKSPACE_ID);
				const ungrouped = raw.find((item) => item.workspaceId === "__ungrouped__") ?? makeUngroupedSummary();
				return [...grouped, ungrouped];
			}, [indexStatus]);
			const enabledWorkspaces = (0, react.useMemo)(() => workspaces.filter((item) => item.enabled), [workspaces]);
			const toolPolicyByWorkspace = (0, react.useMemo)(() => {
				const map = /* @__PURE__ */ new Map();
				if (toolPolicy !== null) for (const entry of toolPolicy.workspaces) map.set(entry.workspaceId, entry);
				return map;
			}, [toolPolicy]);
			(0, react.useEffect)(() => {
				if (indexStatus === null) return;
				setSelectedWorkspaceIds((prev) => pruneSelectedWorkspaceIds(prev, workspaces));
			}, [indexStatus, workspaces]);
			const selectableWorkspaceIds = (0, react.useMemo)(() => workspaces.map((item) => item.workspaceId), [workspaces]);
			const batchTargets = (0, react.useMemo)(() => getWorkspaceBatchTargets(workspaces, selectedWorkspaceIds), [workspaces, selectedWorkspaceIds]);
			const selectedCount = selectedWorkspaceIds.size;
			const totalSelectable = selectableWorkspaceIds.length;
			(0, react.useEffect)(() => {
				if (indexStatus === null) return;
				const indexingWs = indexStatus.workspaces.find((item) => item.status === "indexing");
				const activeTask = indexingWs !== void 0 ? translateRef.current("searchIndex.status.indexing", {
					completed: indexingWs.progressCompleted,
					total: indexingWs.progressTotal
				}) : null;
				onIndexSummaryChangeRef.current?.({
					dbSizeBytes: indexStatus.dbStats.dbSizeBytes,
					reclaimableBytes: indexStatus.dbStats.reclaimableBytes,
					activeTask
				});
			}, [indexStatus]);
			(0, react.useEffect)(() => {
				const onKeyDown = (event) => {
					if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey) return;
					const target = event.target;
					if (target instanceof HTMLElement) {
						const tag = target.tagName;
						if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable) return;
					}
					const input = searchInputRef.current;
					if (input === null || input.disabled) return;
					event.preventDefault();
					input.focus();
				};
				document.addEventListener("keydown", onKeyDown);
				return () => {
					document.removeEventListener("keydown", onKeyDown);
				};
			}, []);
			(0, react.useEffect)(() => {
				if (focusedWorkspaceId === null || focusedWorkspaceId === void 0 || focusedWorkspaceId === "") return;
				setPendingFocus(focusedWorkspaceId);
				setFocusedHighlight(focusedWorkspaceId);
				onClearFocusRef.current?.();
			}, [focusedWorkspaceId]);
			(0, react.useEffect)(() => {
				if (pendingFocus === null || indexStatus === null) return;
				const target = workspaces.find((item) => item.workspaceId === pendingFocus);
				if (target !== void 0 && target.enabled) setWorkspaceFilter(pendingFocus);
				setPendingFocus(null);
			}, [
				pendingFocus,
				indexStatus,
				workspaces
			]);
			(0, react.useEffect)(() => {
				if (workspaceFilter === "" || indexStatus === null) return;
				if (!workspaces.some((item) => item.workspaceId === workspaceFilter && item.enabled)) setWorkspaceFilter("");
			}, [
				workspaceFilter,
				workspaces,
				indexStatus
			]);
			const parsedQuery = (0, react.useMemo)(() => parseSearchQuery(query), [query]);
			const workspaceLabel = (0, react.useCallback)((workspaceId, workspaceTitle) => {
				if (workspaceId === "__ungrouped__") return translateRef.current("search.workspace.ungrouped");
				if (workspaceTitle !== null && workspaceTitle !== "") return workspaceTitle;
				return shortId(workspaceId);
			}, []);
			const activeChips = (0, react.useMemo)(() => {
				const list = [];
				if (workspaceFilter !== "") {
					const ws = workspaces.find((item) => item.workspaceId === workspaceFilter);
					const wsText = workspaceLabel(workspaceFilter, ws?.title ?? null);
					list.push({
						id: `filter:workspace:${workspaceFilter}`,
						label: translate("search.chip.workspace", { value: wsText }),
						onRemove: () => {
							setWorkspaceFilter("");
						}
					});
				}
				if (eventRange !== "messages") list.push({
					id: `filter:range:${eventRange}`,
					label: translate("search.chip.range", { value: translate(`search.form.eventRange.${eventRange}`) }),
					onRemove: () => {
						setEventRange("messages");
					}
				});
				for (const chip of parsedQuery.chips) list.push({
					id: chip.id,
					label: chip.label,
					onRemove: () => {
						setQuery((prev) => removeQueryChip(prev, chip));
					}
				});
				return list;
			}, [
				workspaceFilter,
				workspaces,
				workspaceLabel,
				eventRange,
				parsedQuery.chips,
				translate
			]);
			const runSearch = (0, react.useCallback)(async (options) => {
				const trimmed = query.trim();
				if (trimmed === "" || parsedQuery.error !== null) return;
				const eventTypes = eventsRangeTypes(eventRange);
				const body = {
					query: trimmed,
					matchesPerSession: options?.matchesPerSession ?? matchesPerSession
				};
				if (workspaceFilter !== "") body.workspaceIds = [workspaceFilter];
				if (eventTypes !== void 0) body.eventTypes = eventTypes;
				if (options?.cursor !== void 0) body.cursor = options.cursor;
				setSearching(true);
				setSearchError(null);
				try {
					const result = await searchSessions(body);
					if (!mountedRef.current) return;
					if (options?.append === true) setSearchResult((prev) => prev === null ? result : {
						...result,
						items: [...prev.items, ...result.items]
					});
					else {
						setSearchResult(result);
						setExpanded(/* @__PURE__ */ new Set());
						setEventPanes({});
					}
					setSubmittedEventTypes(eventTypes);
				} catch (error) {
					if (!mountedRef.current) return;
					setSearchError(error);
				} finally {
					if (mountedRef.current) setSearching(false);
				}
			}, [
				query,
				parsedQuery.error,
				eventRange,
				workspaceFilter,
				matchesPerSession
			]);
			const loadEventHits = (0, react.useCallback)(async (sessionId, cursor) => {
				if (searchResult === null) return;
				const body = {
					sessionId,
					query: searchResult.query
				};
				if (submittedEventTypes !== void 0) body.eventTypes = submittedEventTypes;
				if (cursor !== void 0) body.cursor = cursor;
				setEventPanes((prev) => ({
					...prev,
					[sessionId]: {
						...prev[sessionId] ?? emptyEventPane(),
						loading: true,
						error: null
					}
				}));
				try {
					const result = await searchEvents(body);
					if (!mountedRef.current) return;
					setEventPanes((prev) => {
						const existing = prev[sessionId] ?? emptyEventPane();
						return {
							...prev,
							[sessionId]: {
								loading: false,
								error: null,
								items: cursor === void 0 ? result.items : [...existing.items, ...result.items],
								nextCursor: result.nextCursor,
								total: result.totalMatchedEvents
							}
						};
					});
				} catch (error) {
					if (!mountedRef.current) return;
					setEventPanes((prev) => ({
						...prev,
						[sessionId]: {
							...prev[sessionId] ?? emptyEventPane(),
							loading: false,
							error
						}
					}));
				}
			}, [searchResult, submittedEventTypes]);
			const toggleHitExpanded = (sessionId) => {
				if (!expanded.has(sessionId) && eventPanes[sessionId] === void 0) loadEventHits(sessionId);
				setExpanded((prev) => {
					const next = new Set(prev);
					if (next.has(sessionId)) next.delete(sessionId);
					else next.add(sessionId);
					return next;
				});
			};
			const clearSearch = () => {
				setQuery("");
				setSearchResult(null);
				setSearchError(null);
				setExpanded(/* @__PURE__ */ new Set());
				setEventPanes({});
			};
			const handleSearchInputKeyDown = (event) => {
				if (event.key === "Escape") {
					event.preventDefault();
					if (query !== "") clearSearch();
					else searchInputRef.current?.blur();
					return;
				}
				if (event.key === "Backspace" && query === "" && event.currentTarget.selectionStart === 0 && event.currentTarget.selectionEnd === 0 && activeChips.length > 0) {
					const lastChip = activeChips[activeChips.length - 1];
					if (lastChip !== void 0) {
						event.preventDefault();
						lastChip.onRemove();
					}
				}
			};
			const applySummary = (0, react.useCallback)((summary) => {
				setIndexStatus((prev) => {
					if (prev === null) return prev;
					const nextWorkspaces = prev.workspaces.some((item) => item.workspaceId === summary.workspaceId) ? prev.workspaces.map((item) => item.workspaceId === summary.workspaceId ? summary : item) : [...prev.workspaces, summary];
					return {
						...prev,
						workspaces: nextWorkspaces,
						enabledWorkspaceCount: nextWorkspaces.filter((item) => item.enabled).length,
						totalIndexedSessions: nextWorkspaces.reduce((sum, item) => sum + item.indexedSessions, 0)
					};
				});
			}, []);
			const cancelWorkspaceTask = (0, react.useCallback)(async (workspace, taskId) => {
				return resolveCancelledWorkspace(await cancelWorkspaceIndex(taskId !== void 0 ? { taskId } : { workspaceId: workspace.workspaceId }), workspace);
			}, []);
			const runWorkspaceAction = (0, react.useCallback)(async (workspaceId, action, notifyMessage, options) => {
				setActionError(null);
				setBusyIds((prev) => new Set(prev).add(workspaceId));
				try {
					const summary = await action();
					if (!mountedRef.current) return;
					applySummary(summary);
					notifyTasksActivity();
					if (notifyMessage !== void 0) notifyRef.current?.(notifyMessage, true);
					if (options?.refreshStatus === true) loadStatus();
					if (options?.refreshToolPolicy === true) loadToolPolicy();
				} catch (error) {
					if (!mountedRef.current) return;
					setActionError(error);
				} finally {
					if (mountedRef.current) setBusyIds((prev) => {
						const next = new Set(prev);
						next.delete(workspaceId);
						return next;
					});
				}
			}, [
				applySummary,
				loadStatus,
				loadToolPolicy,
				notifyTasksActivity
			]);
			const toggleSelectAllWorkspaces = (0, react.useCallback)(() => {
				setSelectedWorkspaceIds((prev) => {
					if (selectableWorkspaceIds.length > 0 && prev.size >= selectableWorkspaceIds.length) return /* @__PURE__ */ new Set();
					return new Set(selectableWorkspaceIds);
				});
			}, [selectableWorkspaceIds]);
			const invertWorkspaceSelection = (0, react.useCallback)(() => {
				setSelectedWorkspaceIds((prev) => invertSelection(prev, selectableWorkspaceIds));
			}, [selectableWorkspaceIds]);
			const toggleWorkspaceSelected = (0, react.useCallback)((workspaceId, checked) => {
				setSelectedWorkspaceIds((prev) => {
					const next = new Set(prev);
					if (checked) next.add(workspaceId);
					else next.delete(workspaceId);
					return next;
				});
			}, []);
			const runBatchAction = (0, react.useCallback)(async (targets, action) => {
				if (targets.length === 0) return;
				const targetIds = targets.map((item) => item.workspaceId);
				const labelById = new Map(targets.map((item) => [item.workspaceId, workspaceLabel(item.workspaceId, item.title)]));
				setActionError(null);
				setBatchBusy(true);
				setBusyIds((prev) => {
					const next = new Set(prev);
					for (const id of targetIds) next.add(id);
					return next;
				});
				try {
					const settled = await Promise.allSettled(targets.map(async (workspace) => {
						const summary = await action(workspace);
						if (mountedRef.current) applySummary(summary);
						return summary;
					}));
					if (!mountedRef.current) return;
					const { summaries, failures } = summarizeWorkspaceBatchResults(targets, settled);
					const succeeded = summaries.length;
					const failed = failures.length;
					if (failed > 0) {
						const firstFailure = failures[0];
						const combined = failed === 1 && firstFailure !== void 0 ? firstFailure.error : new Error(failures.map(({ workspaceId, error }) => {
							return `${labelById.get(workspaceId) ?? workspaceId}: ${errorMessage(error, translateRef.current)}`;
						}).join("; "));
						setActionError(combined);
					}
					if (failed === 0 && succeeded > 0) notifyRef.current?.(translateRef.current("searchIndex.batch.notifyDone", { count: succeeded }), true);
					else if (succeeded > 0 && failed > 0) notifyRef.current?.(translateRef.current("searchIndex.batch.notifyPartial", {
						succeeded,
						failed
					}), false);
					loadStatus();
					loadToolPolicy();
					notifyTasksActivity();
				} finally {
					if (mountedRef.current) {
						setBatchBusy(false);
						setBusyIds((prev) => {
							const next = new Set(prev);
							for (const id of targetIds) next.delete(id);
							return next;
						});
					}
				}
			}, [
				applySummary,
				loadStatus,
				loadToolPolicy,
				workspaceLabel,
				notifyTasksActivity
			]);
			const handleCompact = (0, react.useCallback)(async () => {
				setActionError(null);
				setCompactBusy(true);
				notifyTasksActivity();
				try {
					await compactSearchIndex();
					if (!mountedRef.current) return;
					notifyRef.current?.(translateRef.current("searchIndex.notifyCompacted"), true);
					notifyTasksActivity();
					loadStatus();
				} catch (error) {
					if (!mountedRef.current) return;
					setActionError(error);
				} finally {
					if (mountedRef.current) setCompactBusy(false);
				}
			}, [loadStatus, notifyTasksActivity]);
			const staleCursor = searchError instanceof SessionManagerApiError && searchError.code === "stale_cursor";
			const searchUnavailable = indexStatus !== null && !indexStatus.available;
			const noEnabledWorkspaces = indexStatus !== null && enabledWorkspaces.length === 0;
			const searchBlocked = searchUnavailable || noEnabledWorkspaces;
			const statusErrorMessage = statusError !== null ? errorMessage(statusError, translate) : "";
			const dbStats = indexStatus?.dbStats ?? null;
			const activeCompactTask = indexStatus?.workerStatus.activeTask?.kind === "db_compact" ? indexStatus.workerStatus.activeTask : indexStatus?.workerStatus.queuedTasks.find((task) => task.kind === "db_compact") ?? null;
			const compacting = compactBusy || activeCompactTask !== null;
			const canCompact = indexStatus !== null && !compacting && (dbStats?.reclaimableBytes ?? 0) > 0;
			const toolsEnabledOptId = `${baseId}-tools-enabled`;
			const onlyIndexedOptId = `${baseId}-tools-only-indexed`;
			const allowCurrentSessionOptId = `${baseId}-tools-allow-current-session`;
			const allowCrossDefaultOptId = `${baseId}-tools-allow-cross-default`;
			const retryToolPolicy = (0, react_jsx_runtime.jsx)(Button, {
				variant: "secondary",
				size: "sm",
				onClick: () => {
					setToolPolicyLoading(true);
					loadToolPolicy();
				},
				children: translate("panel.retry")
			});
			const renderHit = (hit, index) => {
				const isOpen = expanded.has(hit.sessionId);
				const pane = eventPanes[hit.sessionId];
				const hitListId = `${baseId}-hits-${index}`;
				const tokens = searchResult?.queryTokens ?? [];
				const title = hit.title !== null && hit.title !== "" ? hit.title : translate("badge.untitled");
				const topMatches = hit.matches && hit.matches.length > 0 ? hit.matches : [hit.bestMatch];
				const primaryMatch = topMatches[0] ?? hit.bestMatch;
				const showExpandButton = isOpen || hit.matchCount > topMatches.length;
				return (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0, react_jsx_runtime.jsxs)(ListRow, {
					variant: "search",
					onToggle: () => {
						toggleHitExpanded(hit.sessionId);
					},
					children: [(0, react_jsx_runtime.jsxs)("div", {
						className: "dsm-row-main dsm-search-hit",
						children: [(0, react_jsx_runtime.jsxs)("div", {
							className: "dsm-row-title-line",
							children: [
								(0, react_jsx_runtime.jsx)("span", {
									className: "dsm-row-title",
									title,
									children: title
								}),
								hit.liveOverlay === true ? (0, react_jsx_runtime.jsx)(Badge, {
									variant: "warn",
									children: translate("search.badge.liveOverlay")
								}) : null,
								hit.origin !== null ? (0, react_jsx_runtime.jsx)(Badge, {
									variant: "outline",
									children: translate(`badge.origin.${hit.origin}`)
								}) : null,
								(0, react_jsx_runtime.jsx)(Badge, {
									variant: "info",
									children: translate("search.badge.hits", { count: hit.matchCount })
								}),
								topMatches.length === 1 ? (0, react_jsx_runtime.jsx)(Badge, {
									variant: "outline",
									children: translate(`search.badge.match.${primaryMatch.matchField}`)
								}) : null,
								(0, react_jsx_runtime.jsx)(Badge, {
									variant: "neutral",
									children: workspaceLabel(hit.workspaceId, hit.workspaceTitle)
								})
							]
						}), topMatches.length === 1 ? (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0, react_jsx_runtime.jsx)("div", {
							className: "dsm-search-hit-snippet",
							children: highlightText(primaryMatch.snippet, tokens)
						}), (0, react_jsx_runtime.jsxs)("div", {
							className: "dsm-search-hit-meta",
							children: [
								(0, react_jsx_runtime.jsx)("span", { children: primaryMatch.type }),
								(0, react_jsx_runtime.jsx)("span", {
									className: "dsm-num",
									children: formatTimestamp(primaryMatch.time)
								}),
								(0, react_jsx_runtime.jsx)("span", {
									className: "dsm-search-hit-seq",
									children: translate("search.hit.seq", { seq: primaryMatch.seq })
								})
							]
						})] }) : (0, react_jsx_runtime.jsx)("ul", {
							className: "dsm-search-hit-matches",
							children: topMatches.map((match, matchIndex) => (0, react_jsx_runtime.jsxs)("li", {
								className: "dsm-search-hit-match",
								children: [(0, react_jsx_runtime.jsx)("div", {
									className: "dsm-search-hit-snippet",
									children: highlightText(match.snippet, tokens)
								}), (0, react_jsx_runtime.jsxs)("div", {
									className: "dsm-search-hit-meta",
									children: [
										(0, react_jsx_runtime.jsx)(Badge, {
											variant: "outline",
											children: translate(`search.badge.match.${match.matchField}`)
										}),
										(0, react_jsx_runtime.jsx)("span", { children: match.type }),
										(0, react_jsx_runtime.jsx)("span", {
											className: "dsm-num",
											children: formatTimestamp(match.time)
										}),
										(0, react_jsx_runtime.jsx)("span", {
											className: "dsm-search-hit-seq",
											children: translate("search.hit.seq", { seq: match.seq })
										})
									]
								})]
							}, `${match.seq}-${matchIndex}`))
						})]
					}), (0, react_jsx_runtime.jsxs)("div", {
						className: "dsm-search-hit-actions",
						children: [(0, react_jsx_runtime.jsx)(Button, {
							variant: "secondary",
							size: "sm",
							onClick: () => {
								openHostSession?.(hit.sessionId);
							},
							disabled: openHostSession === void 0,
							title: openHostSession === void 0 ? translate("search.openSessionUnavailable") : void 0,
							children: translate("search.openSession")
						}), showExpandButton ? (0, react_jsx_runtime.jsx)(Button, {
							variant: "ghost",
							size: "sm",
							icon: isOpen ? (0, react_jsx_runtime.jsx)(IconChevronUp, {}) : (0, react_jsx_runtime.jsx)(IconChevronDown, {}),
							"aria-expanded": isOpen,
							"aria-controls": isOpen ? hitListId : void 0,
							onClick: () => {
								toggleHitExpanded(hit.sessionId);
							},
							children: isOpen ? translate("search.collapseHits") : translate("search.expandHits", { count: hit.matchCount })
						}) : null]
					})]
				}), (0, react_jsx_runtime.jsxs)(ListDrawer, {
					open: isOpen,
					id: hitListId,
					children: [
						(0, react_jsx_runtime.jsx)("div", {
							className: "dsm-drawer-meta",
							children: (0, react_jsx_runtime.jsxs)("div", {
								className: "dsm-drawer-meta-row",
								children: [(0, react_jsx_runtime.jsx)("span", {
									className: "dsm-drawer-meta-label",
									children: translate("session.idLabel")
								}), (0, react_jsx_runtime.jsx)("span", {
									className: "dsm-drawer-meta-value dsm-mono",
									children: hit.sessionId
								})]
							})
						}),
						pane === void 0 || pane.loading && pane.items.length === 0 ? (0, react_jsx_runtime.jsx)(SkeletonList, {
							rows: 3,
							variant: "secondary",
							ariaLabel: translate("search.events.loading")
						}) : null,
						pane !== void 0 && pane.error !== null ? (0, react_jsx_runtime.jsx)(Banner, {
							variant: "error",
							title: pane.error instanceof SessionManagerApiError && pane.error.code === "workspace_index_disabled" ? translate("error.workspace_index_disabled") : translate("search.events.error", { message: errorMessage(pane.error, translate) }),
							actions: (0, react_jsx_runtime.jsx)(Button, {
								variant: "secondary",
								size: "sm",
								onClick: () => {
									loadEventHits(hit.sessionId);
								},
								children: translate("panel.retry")
							})
						}) : null,
						pane !== void 0 && !pane.loading && pane.error === null && pane.items.length === 0 ? (0, react_jsx_runtime.jsx)(EmptyState, { title: translate("search.events.empty") }) : null,
						pane !== void 0 && pane.items.length > 0 ? (0, react_jsx_runtime.jsx)("ul", {
							className: "dsm-sublist",
							children: pane.items.map((event) => (0, react_jsx_runtime.jsxs)(SubRow, {
								variant: "event",
								children: [
									(0, react_jsx_runtime.jsx)("span", {
										className: "dsm-search-hit-seq",
										children: translate("search.hit.seq", { seq: event.seq })
									}),
									(0, react_jsx_runtime.jsxs)("div", {
										className: "dsm-search-hit",
										children: [(0, react_jsx_runtime.jsxs)("div", {
											className: "dsm-search-hit-meta",
											children: [(0, react_jsx_runtime.jsx)(Badge, {
												variant: "outline",
												children: event.type
											}), (0, react_jsx_runtime.jsx)(Badge, {
												variant: "neutral",
												children: translate(`search.surface.${event.surface}`)
											})]
										}), (0, react_jsx_runtime.jsx)("div", {
											className: "dsm-search-hit-snippet",
											children: highlightText(event.snippet, tokens)
										})]
									}),
									(0, react_jsx_runtime.jsx)("span", {
										className: "dsm-search-hit-time dsm-row-time",
										children: formatTimestamp(event.time)
									})
								]
							}, `${event.sessionId}-${event.seq}`))
						}) : null,
						pane?.nextCursor !== null && pane?.nextCursor !== void 0 ? (0, react_jsx_runtime.jsx)(Button, {
							variant: "secondary",
							size: "sm",
							className: "dsm-search-load-more",
							loading: pane.loading,
							onClick: () => {
								loadEventHits(hit.sessionId, pane.nextCursor ?? void 0);
							},
							children: pane.loading ? translate("search.events.loading") : translate("search.loadMoreEvents")
						}) : null
					]
				})] });
			};
			return (0, react_jsx_runtime.jsxs)("div", {
				className: "dsm-stack",
				children: [
					(0, react_jsx_runtime.jsxs)("section", {
						className: "dsm-section",
						"aria-labelledby": searchHeadingId,
						children: [
							(0, react_jsx_runtime.jsx)(SectionHeader, {
								title: translate("search.title"),
								titleId: searchHeadingId,
								description: translate("search.description")
							}),
							searchUnavailable ? (0, react_jsx_runtime.jsx)(Banner, {
								variant: "error",
								title: translate("search.unavailable.title"),
								description: (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [translate("search.unavailable.body"), indexStatus?.unavailableReason !== null && indexStatus?.unavailableReason !== void 0 && indexStatus.unavailableReason !== "" ? ` (${translate("search.unavailable.reason", { reason: indexStatus.unavailableReason })})` : ""] }),
								actions: (0, react_jsx_runtime.jsx)(Button, {
									variant: "secondary",
									size: "sm",
									onClick: () => {
										setStatusLoading(true);
										loadStatus();
									},
									children: translate("panel.retry")
								})
							}) : noEnabledWorkspaces ? (0, react_jsx_runtime.jsx)(Banner, {
								variant: "info",
								title: translate("search.noWorkspace.title"),
								description: translate("search.noWorkspace.body")
							}) : null,
							(0, react_jsx_runtime.jsxs)("form", {
								className: "dsm-search-form",
								onSubmit: (event) => {
									event.preventDefault();
									runSearch();
								},
								children: [
									(0, react_jsx_runtime.jsxs)("div", {
										className: "dsm-search-query-row",
										children: [
											(0, react_jsx_runtime.jsx)(SearchInput, {
												ref: searchInputRef,
												size: "lg",
												containerClassName: "dsm-search-query-input",
												value: query,
												onChange: (event) => {
													setQuery(event.target.value);
												},
												onClear: clearSearch,
												onKeyDown: handleSearchInputKeyDown,
												placeholder: translate("search.form.placeholder"),
												"aria-label": translate("search.form.label"),
												clearLabel: translate("search.form.clear"),
												disabled: searchBlocked
											}),
											(0, react_jsx_runtime.jsx)(Button, {
												type: "submit",
												variant: "primary",
												size: "md",
												loading: searching,
												disabled: searchBlocked || query.trim() === "" || parsedQuery.error !== null,
												children: searching ? translate("search.form.searching") : translate("search.form.submit")
											}),
											(0, react_jsx_runtime.jsx)(Button, {
												type: "button",
												variant: syntaxHelpOpen ? "secondary" : "ghost",
												size: "md",
												icon: (0, react_jsx_runtime.jsx)(IconInfo, {}),
												"aria-expanded": syntaxHelpOpen,
												"aria-controls": syntaxHelpOpen ? syntaxHelpId : void 0,
												onClick: () => {
													setSyntaxHelpOpen((value) => !value);
												},
												children: translate("search.syntaxHelp.toggle")
											})
										]
									}),
									parsedQuery.error !== null ? (0, react_jsx_runtime.jsxs)("div", {
										className: "dsm-syntax-error",
										role: "alert",
										children: [
											(0, react_jsx_runtime.jsx)(IconWarningTriangle, { size: 14 }),
											(0, react_jsx_runtime.jsx)("span", { children: parsedQuery.error.kind === "unknown_field" ? translate("search.syntaxError.unknownField", { field: parsedQuery.error.field }) : translate("search.syntaxError.unclosedQuote") }),
											(0, react_jsx_runtime.jsx)("button", {
												type: "button",
												className: "dsm-syntax-error-link",
												onClick: () => {
													setSyntaxHelpOpen(true);
												},
												children: translate("search.syntaxError.openHelp")
											})
										]
									}) : null,
									syntaxHelpOpen ? (0, react_jsx_runtime.jsxs)("div", {
										id: syntaxHelpId,
										className: "dsm-syntax-help",
										children: [(0, react_jsx_runtime.jsx)("strong", { children: translate("search.syntaxHelp.title") }), (0, react_jsx_runtime.jsxs)("div", {
											className: "dsm-syntax-help-grid",
											children: [
												(0, react_jsx_runtime.jsxs)("div", {
													className: "dsm-syntax-help-item",
													children: [(0, react_jsx_runtime.jsx)("code", {
														className: "dsm-syntax-code",
														children: "\"exact phrase\""
													}), (0, react_jsx_runtime.jsx)("span", { children: translate("search.syntaxHelp.phrase") })]
												}),
												(0, react_jsx_runtime.jsxs)("div", {
													className: "dsm-syntax-help-item",
													children: [(0, react_jsx_runtime.jsx)("code", {
														className: "dsm-syntax-code",
														children: "AND / OR"
													}), (0, react_jsx_runtime.jsx)("span", { children: translate("search.syntaxHelp.boolean") })]
												}),
												(0, react_jsx_runtime.jsxs)("div", {
													className: "dsm-syntax-help-item",
													children: [(0, react_jsx_runtime.jsx)("code", {
														className: "dsm-syntax-code",
														children: "-term"
													}), (0, react_jsx_runtime.jsx)("span", { children: translate("search.syntaxHelp.exclude") })]
												}),
												(0, react_jsx_runtime.jsxs)("div", {
													className: "dsm-syntax-help-item",
													children: [(0, react_jsx_runtime.jsx)("code", {
														className: "dsm-syntax-code",
														children: "field:value"
													}), (0, react_jsx_runtime.jsx)("span", { children: translate("search.syntaxHelp.field") })]
												})
											]
										})]
									}) : null,
									(0, react_jsx_runtime.jsxs)("div", {
										className: "dsm-search-filters",
										children: [
											(0, react_jsx_runtime.jsxs)("label", {
												className: "dsm-search-field",
												children: [(0, react_jsx_runtime.jsx)("span", { children: translate("search.form.workspace.label") }), (0, react_jsx_runtime.jsxs)("select", {
													className: "dsm-select",
													value: workspaceFilter,
													onChange: (event) => {
														setWorkspaceFilter(event.target.value);
													},
													disabled: searchBlocked,
													children: [(0, react_jsx_runtime.jsx)("option", {
														value: "",
														children: translate("search.form.workspace.all")
													}), enabledWorkspaces.map((ws) => (0, react_jsx_runtime.jsx)("option", {
														value: ws.workspaceId,
														children: workspaceLabel(ws.workspaceId, ws.title)
													}, ws.workspaceId))]
												})]
											}),
											(0, react_jsx_runtime.jsxs)("label", {
												className: "dsm-search-field",
												children: [(0, react_jsx_runtime.jsx)("span", { children: translate("search.form.eventRange.label") }), (0, react_jsx_runtime.jsx)("select", {
													className: "dsm-select",
													value: eventRange,
													onChange: (event) => {
														setEventRange(event.target.value);
													},
													disabled: searchBlocked,
													children: EVENT_RANGES.map((range) => (0, react_jsx_runtime.jsx)("option", {
														value: range,
														children: translate(`search.form.eventRange.${range}`)
													}, range))
												})]
											}),
											(0, react_jsx_runtime.jsxs)("label", {
												className: "dsm-search-field",
												children: [(0, react_jsx_runtime.jsx)("span", { children: translate("search.form.matchesPerSession.label") }), (0, react_jsx_runtime.jsx)("select", {
													className: "dsm-select dsm-search-topn-select",
													value: matchesPerSession,
													onChange: (event) => {
														const next = Number(event.target.value);
														setMatchesPerSession(next);
														if (query.trim() !== "" && parsedQuery.error === null && !searchBlocked) runSearch({ matchesPerSession: next });
													},
													disabled: searchBlocked,
													children: MATCHES_PER_SESSION_OPTIONS.map((count) => (0, react_jsx_runtime.jsx)("option", {
														value: count,
														children: count
													}, count))
												})]
											}),
											(0, react_jsx_runtime.jsx)("span", {
												className: "dsm-row-hint",
												children: translate("search.shortcutHint")
											})
										]
									}),
									activeChips.length > 0 ? (0, react_jsx_runtime.jsx)("div", {
										className: "dsm-search-chips",
										children: activeChips.map((chip) => (0, react_jsx_runtime.jsx)(FilterChip, {
											active: true,
											removeLabel: translate("search.chip.remove", { label: chip.label }),
											onRemove: chip.onRemove,
											children: chip.label
										}, chip.id))
									}) : null
								]
							}),
							staleCursor ? (0, react_jsx_runtime.jsx)(Banner, {
								variant: "warn",
								title: translate("search.staleCursor.title"),
								description: translate("search.staleCursor.body"),
								actions: (0, react_jsx_runtime.jsx)(Button, {
									variant: "secondary",
									size: "sm",
									onClick: () => {
										runSearch();
									},
									children: translate("search.staleCursor.action")
								})
							}) : null,
							searchError !== null && !staleCursor ? (0, react_jsx_runtime.jsx)(Banner, {
								variant: "error",
								title: translate("search.error", { message: errorMessage(searchError, translate) }),
								actions: (0, react_jsx_runtime.jsx)(Button, {
									variant: "secondary",
									size: "sm",
									onClick: () => {
										runSearch();
									},
									children: translate("panel.retry")
								})
							}) : null,
							searching && searchResult === null ? (0, react_jsx_runtime.jsx)(SkeletonList, {
								rows: 5,
								variant: "search",
								ariaLabel: translate("search.loadingAria")
							}) : searchResult === null ? (0, react_jsx_runtime.jsx)(EmptyState, {
								icon: (0, react_jsx_runtime.jsx)(IconSearch, {}),
								title: translate("search.emptyGuideTitle"),
								description: translate("search.hint")
							}) : searchResult.items.length === 0 ? (0, react_jsx_runtime.jsx)(EmptyState, {
								icon: (0, react_jsx_runtime.jsx)(IconSearch, {}),
								title: translate("search.emptyNoHitsTitle"),
								description: translate("search.empty"),
								action: (0, react_jsx_runtime.jsx)(Button, {
									variant: "secondary",
									size: "sm",
									onClick: clearSearch,
									children: translate("search.form.clear")
								})
							}) : (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
								(0, react_jsx_runtime.jsxs)("div", {
									className: "dsm-search-summary",
									role: "status",
									children: [
										(0, react_jsx_runtime.jsx)("span", {
											className: "dsm-num",
											children: translate("search.summary.sessions", { count: searchResult.totalMatchedSessions })
										}),
										(0, react_jsx_runtime.jsx)("span", {
											"aria-hidden": "true",
											children: "·"
										}),
										(0, react_jsx_runtime.jsx)("span", {
											className: "dsm-num",
											children: translate("search.summary.took", { ms: searchResult.tookMs })
										}),
										searchResult.queryTokens.length > 0 ? (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
											(0, react_jsx_runtime.jsx)("span", {
												"aria-hidden": "true",
												children: "·"
											}),
											(0, react_jsx_runtime.jsx)("span", { children: translate("search.summary.tokens") }),
											searchResult.queryTokens.map((token, index) => (0, react_jsx_runtime.jsx)(Badge, {
												variant: "outline",
												children: token
											}, `${token}-${index}`))
										] }) : null
									]
								}),
								(0, react_jsx_runtime.jsx)(ListShell, { children: (0, react_jsx_runtime.jsx)(VirtualList, {
									items: searchResult.items,
									estimateSize: 108,
									getItemKey: (hit, index) => `${hit.sessionId}-${index}`,
									ariaLabel: translate("search.title"),
									renderItem: (hit, index) => renderHit(hit, index)
								}) }),
								searchResult.nextCursor !== null && searchResult.nextCursor !== "" ? (0, react_jsx_runtime.jsx)(Button, {
									variant: "secondary",
									size: "sm",
									className: "dsm-search-load-more",
									loading: searching,
									onClick: () => {
										runSearch({
											cursor: searchResult.nextCursor ?? void 0,
											append: true
										});
									},
									children: searching ? translate("search.form.searching") : translate("search.loadMoreSessions")
								}) : null
							] })
						]
					}),
					(0, react_jsx_runtime.jsxs)("section", {
						className: "dsm-section",
						"aria-labelledby": toolsHeadingId,
						children: [
							(0, react_jsx_runtime.jsx)(SectionHeader, {
								title: translate("search.tools.title"),
								titleId: toolsHeadingId,
								description: translate("search.tools.description"),
								actions: (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
									toolPolicy !== null ? (0, react_jsx_runtime.jsx)(Badge, {
										variant: toolPolicy.externalHostLinked ? "info" : "neutral",
										children: translate(toolPolicy.externalHostLinked ? "search.tools.integration.linked" : "search.tools.integration.standalone")
									}) : null,
									toolPolicySaving ? (0, react_jsx_runtime.jsx)(Badge, {
										variant: "warn",
										children: translate("search.tools.saving")
									}) : null,
									(0, react_jsx_runtime.jsx)(Button, {
										variant: "secondary",
										size: "sm",
										icon: (0, react_jsx_runtime.jsx)(IconRefresh, {}),
										loading: toolPolicyLoading,
										onClick: () => {
											setToolPolicyLoading(true);
											loadToolPolicy();
										},
										children: translate("search.tools.refresh")
									})
								] })
							}),
							toolPolicySaveError !== null ? (0, react_jsx_runtime.jsx)(Banner, {
								variant: "error",
								title: translate("search.tools.saveError", { message: errorMessage(toolPolicySaveError, translate) }),
								actions: (0, react_jsx_runtime.jsx)(Button, {
									variant: "ghost",
									size: "sm",
									onClick: () => {
										setToolPolicySaveError(null);
									},
									children: translate("panel.dismiss")
								})
							}) : null,
							toolPolicyLoading && toolPolicy === null ? (0, react_jsx_runtime.jsx)(SkeletonList, {
								rows: 2,
								variant: "secondary",
								ariaLabel: translate("search.tools.loadingAria")
							}) : toolPolicy === null ? toolPolicyError !== null ? (0, react_jsx_runtime.jsx)(Banner, {
								variant: "info",
								title: translate("search.tools.loadError", { message: errorMessage(toolPolicyError, translate) }),
								description: translate("search.tools.loadErrorHint"),
								actions: retryToolPolicy
							}) : null : (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
								toolPolicyError !== null ? (0, react_jsx_runtime.jsx)(Banner, {
									variant: "warn",
									title: translate("search.tools.loadError", { message: errorMessage(toolPolicyError, translate) }),
									description: translate("search.tools.loadErrorHint"),
									actions: retryToolPolicy
								}) : null,
								(0, react_jsx_runtime.jsxs)("div", {
									className: "dsm-tools-controls",
									children: [
										(0, react_jsx_runtime.jsxs)("div", {
											className: "dsm-tools-control",
											children: [(0, react_jsx_runtime.jsx)(Checkbox, {
												id: toolsEnabledOptId,
												checked: toolPolicy.global.toolsEnabled,
												disabled: toolPolicySaving,
												ariaLabel: translate("search.tools.enabled"),
												onChange: (checked) => {
													runToolPolicyUpdate({ global: { toolsEnabled: checked } });
												}
											}), (0, react_jsx_runtime.jsxs)("div", {
												className: "dsm-tools-control-body",
												children: [(0, react_jsx_runtime.jsxs)("div", {
													className: "dsm-tools-control-head",
													children: [(0, react_jsx_runtime.jsx)("label", {
														className: "dsm-tools-control-title",
														htmlFor: toolsEnabledOptId,
														children: translate("search.tools.enabled")
													}), (0, react_jsx_runtime.jsx)(Badge, {
														variant: toolPolicy.global.toolsEnabled ? "success" : "neutral",
														children: translate(toolPolicy.global.toolsEnabled ? "search.tools.status.enabled" : "search.tools.status.disabled")
													})]
												}), (0, react_jsx_runtime.jsx)("span", {
													className: "dsm-tools-control-desc",
													children: translate("search.tools.enabledHint")
												})]
											})]
										}),
										(0, react_jsx_runtime.jsxs)("div", {
											className: "dsm-tools-control",
											children: [(0, react_jsx_runtime.jsx)(Checkbox, {
												id: onlyIndexedOptId,
												checked: toolPolicy.global.onlyIndexedWorkspaces,
												disabled: toolPolicySaving,
												ariaLabel: translate("search.tools.onlyIndexed"),
												onChange: (checked) => {
													runToolPolicyUpdate({ global: { onlyIndexedWorkspaces: checked } });
												}
											}), (0, react_jsx_runtime.jsxs)("div", {
												className: "dsm-tools-control-body",
												children: [
													(0, react_jsx_runtime.jsx)("div", {
														className: "dsm-tools-control-head",
														children: (0, react_jsx_runtime.jsx)("label", {
															className: "dsm-tools-control-title",
															htmlFor: onlyIndexedOptId,
															children: translate("search.tools.onlyIndexed")
														})
													}),
													(0, react_jsx_runtime.jsx)("span", {
														className: "dsm-tools-control-desc",
														children: translate("search.tools.onlyIndexedHint")
													}),
													!toolPolicy.global.onlyIndexedWorkspaces ? (0, react_jsx_runtime.jsx)("span", {
														className: "dsm-tools-control-hint",
														children: translate("search.tools.onlyIndexedOffHint")
													}) : null
												]
											})]
										}),
										(0, react_jsx_runtime.jsxs)("div", {
											className: "dsm-tools-control",
											children: [(0, react_jsx_runtime.jsx)(Checkbox, {
												id: allowCurrentSessionOptId,
												checked: toolPolicy.global.allowCurrentSessionSearch,
												disabled: toolPolicySaving || !toolPolicy.global.onlyIndexedWorkspaces,
												ariaLabel: translate("search.tools.allowCurrentSession"),
												onChange: (checked) => {
													runToolPolicyUpdate({ global: { allowCurrentSessionSearch: checked } });
												}
											}), (0, react_jsx_runtime.jsxs)("div", {
												className: "dsm-tools-control-body",
												children: [
													(0, react_jsx_runtime.jsx)("div", {
														className: "dsm-tools-control-head",
														children: (0, react_jsx_runtime.jsx)("label", {
															className: "dsm-tools-control-title",
															htmlFor: allowCurrentSessionOptId,
															children: translate("search.tools.allowCurrentSession")
														})
													}),
													(0, react_jsx_runtime.jsx)("span", {
														className: "dsm-tools-control-desc",
														children: translate("search.tools.allowCurrentSessionHint")
													}),
													!toolPolicy.global.onlyIndexedWorkspaces ? (0, react_jsx_runtime.jsx)("span", {
														className: "dsm-tools-control-hint",
														children: translate("search.tools.allowCurrentSessionOffHint")
													}) : null
												]
											})]
										}),
										(0, react_jsx_runtime.jsxs)("div", {
											className: "dsm-tools-control",
											children: [(0, react_jsx_runtime.jsx)(Checkbox, {
												id: allowCrossDefaultOptId,
												checked: toolPolicy.global.allowCrossWorkspaceByDefault,
												disabled: toolPolicySaving,
												ariaLabel: translate("search.tools.allowCrossDefault"),
												onChange: (checked) => {
													runToolPolicyUpdate({ global: { allowCrossWorkspaceByDefault: checked } });
												}
											}), (0, react_jsx_runtime.jsxs)("div", {
												className: "dsm-tools-control-body",
												children: [(0, react_jsx_runtime.jsx)("div", {
													className: "dsm-tools-control-head",
													children: (0, react_jsx_runtime.jsx)("label", {
														className: "dsm-tools-control-title",
														htmlFor: allowCrossDefaultOptId,
														children: translate("search.tools.allowCrossDefault")
													})
												}), (0, react_jsx_runtime.jsx)("span", {
													className: "dsm-tools-control-desc",
													children: translate("search.tools.allowCrossDefaultHint")
												})]
											})]
										})
									]
								}),
								(0, react_jsx_runtime.jsx)("div", {
									className: "dsm-tools-exposure",
									role: "group",
									"aria-label": translate("search.tools.exposureSummary", {
										active: toolPolicy.exposure.activeAgentCount,
										base: toolPolicy.exposure.baseVisibleCount,
										currentSessionOnly: toolPolicy.exposure.currentSessionOnlyCount,
										cross: toolPolicy.exposure.crossWorkspaceVisibleCount,
										hidden: toolPolicy.exposure.hiddenCount
									}),
									children: [
										["search.tools.exposure.activeAgents", toolPolicy.exposure.activeAgentCount],
										["search.tools.exposure.baseVisible", toolPolicy.exposure.baseVisibleCount],
										["search.tools.exposure.currentSessionOnly", toolPolicy.exposure.currentSessionOnlyCount],
										["search.tools.exposure.crossVisible", toolPolicy.exposure.crossWorkspaceVisibleCount],
										["search.tools.exposure.hidden", toolPolicy.exposure.hiddenCount]
									].map(([labelKey, value]) => (0, react_jsx_runtime.jsxs)("div", {
										className: "dsm-tools-exposure-cell",
										children: [(0, react_jsx_runtime.jsx)("span", {
											className: "dsm-tools-exposure-label",
											children: translate(labelKey)
										}), (0, react_jsx_runtime.jsx)("span", {
											className: "dsm-tools-exposure-value dsm-num",
											children: value
										})]
									}, labelKey))
								})
							] })
						]
					}),
					(0, react_jsx_runtime.jsxs)("section", {
						className: "dsm-section",
						"aria-labelledby": indexHeadingId,
						children: [
							(0, react_jsx_runtime.jsx)(SectionHeader, {
								title: translate("searchIndex.title"),
								titleId: indexHeadingId,
								description: translate("searchIndex.description"),
								actions: (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0, react_jsx_runtime.jsx)(Button, {
									variant: "secondary",
									size: "sm",
									disabled: !canCompact,
									loading: compactBusy,
									onClick: () => {
										handleCompact();
									},
									children: compacting ? translate("search.stats.compacting") : translate("search.stats.compact")
								}), (0, react_jsx_runtime.jsx)(Button, {
									variant: "secondary",
									size: "sm",
									icon: (0, react_jsx_runtime.jsx)(IconRefresh, {}),
									loading: statusLoading,
									onClick: () => {
										setStatusLoading(true);
										loadStatus();
									},
									children: translate("searchIndex.refresh")
								})] })
							}),
							statusError !== null ? (0, react_jsx_runtime.jsx)(Banner, {
								variant: "error",
								title: translate("searchIndex.loadError", { message: statusErrorMessage }),
								actions: (0, react_jsx_runtime.jsx)(Button, {
									variant: "secondary",
									size: "sm",
									onClick: () => {
										setStatusLoading(true);
										loadStatus();
									},
									children: translate("panel.retry")
								})
							}) : null,
							actionError !== null ? (0, react_jsx_runtime.jsx)(Banner, {
								variant: "error",
								title: translate("searchIndex.error", { message: errorMessage(actionError, translate) }),
								actions: (0, react_jsx_runtime.jsx)(Button, {
									variant: "ghost",
									size: "sm",
									onClick: () => {
										setActionError(null);
									},
									children: translate("panel.dismiss")
								})
							}) : null,
							statusLoading && indexStatus === null ? (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0, react_jsx_runtime.jsx)(SkeletonMetrics, {
								columns: 4,
								ariaLabel: translate("search.indexLoadingAria")
							}), (0, react_jsx_runtime.jsx)(SkeletonList, {
								rows: 3,
								variant: "search",
								ariaLabel: translate("search.indexLoadingAria")
							})] }) : indexStatus === null ? null : (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
								(0, react_jsx_runtime.jsx)(MetricsStrip, {
									columns: 4,
									items: [
										{
											label: translate("searchIndex.metric.enabledWorkspaces"),
											value: indexStatus.enabledWorkspaceCount
										},
										{
											label: translate("searchIndex.metric.indexedSessions"),
											value: indexStatus.totalIndexedSessions
										},
										{
											label: translate("search.stats.dbSize"),
											value: formatBytes(indexStatus.dbStats.dbSizeBytes),
											hint: `${translate("search.stats.logicalSize")} ${formatBytes(indexStatus.dbStats.logicalIndexBytes)}`
										},
										{
											label: translate("search.stats.reclaimable"),
											value: formatBytes(indexStatus.dbStats.reclaimableBytes),
											tone: indexStatus.dbStats.reclaimableBytes > 0 ? "warn" : "default"
										}
									]
								}),
								(0, react_jsx_runtime.jsx)(BatchBar, {
									selectedCount,
									totalSelectable,
									summaryText: translate("searchIndex.batch.selectedCount", { count: selectedCount }),
									invertLabel: translate("selection.invertSelection"),
									selectAllLabel: translate("searchIndex.selectAllLabel"),
									regionLabel: translate("searchIndex.batchRegion"),
									disabled: batchBusy,
									onToggleAll: toggleSelectAllWorkspaces,
									onInvert: invertWorkspaceSelection,
									actions: (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
										(0, react_jsx_runtime.jsx)(Button, {
											variant: "secondary",
											size: "sm",
											disabled: batchBusy || batchTargets.enable.length === 0,
											onClick: () => {
												runBatchAction(batchTargets.enable, (workspace) => updateWorkspaceIndex({
													workspaceId: workspace.workspaceId,
													enabled: true
												}));
											},
											children: translate("searchIndex.batch.enable")
										}),
										(0, react_jsx_runtime.jsx)(Button, {
											variant: "secondary",
											size: "sm",
											disabled: batchBusy || batchTargets.disable.length === 0,
											onClick: () => {
												runBatchAction(batchTargets.disable, (workspace) => updateWorkspaceIndex({
													workspaceId: workspace.workspaceId,
													enabled: false,
													clearIndex: true
												}));
											},
											children: translate("searchIndex.batch.disable")
										}),
										(0, react_jsx_runtime.jsx)(Button, {
											variant: "secondary",
											size: "sm",
											disabled: batchBusy || batchTargets.rebuild.length === 0,
											onClick: () => {
												runBatchAction(batchTargets.rebuild, (workspace) => rebuildWorkspaceIndex(workspace.workspaceId));
											},
											children: translate("searchIndex.batch.rebuild")
										}),
										(0, react_jsx_runtime.jsx)(Button, {
											variant: "secondary",
											size: "sm",
											disabled: batchBusy || batchTargets.clear.length === 0,
											onClick: () => {
												runBatchAction(batchTargets.clear, (workspace) => clearWorkspaceIndex(workspace.workspaceId));
											},
											children: translate("searchIndex.batch.clear")
										}),
										batchTargets.cancel.length > 0 ? (0, react_jsx_runtime.jsx)(Button, {
											variant: "secondary",
											size: "sm",
											disabled: batchBusy,
											onClick: () => {
												runBatchAction(batchTargets.cancel, (workspace) => cancelWorkspaceTask(workspace, workspace.activeTask?.taskId));
											},
											children: translate("searchIndex.batch.cancel")
										}) : null
									] })
								}),
								(0, react_jsx_runtime.jsx)(ListShell, { children: (0, react_jsx_runtime.jsx)("ul", {
									className: "dsm-list",
									children: workspaces.map((workspace) => {
										const busy = busyIds.has(workspace.workspaceId);
										const isSelected = selectedWorkspaceIds.has(workspace.workspaceId);
										const isIndexing = workspace.status === "indexing";
										const isError = workspace.status === "error";
										const activeTask = workspace.activeTask ?? null;
										const showTask = isIndexing || activeTask !== null;
										const taskProcessed = activeTask?.progressCompleted ?? workspace.progressCompleted;
										const taskTotal = activeTask?.progressTotal ?? workspace.progressTotal;
										const taskCancellable = activeTask?.cancellable ?? true;
										const wsName = workspaceLabel(workspace.workspaceId, workspace.title);
										const statusText = isIndexing ? translate("searchIndex.status.indexing", {
											completed: taskProcessed,
											total: taskTotal
										}) : isError ? translate("searchIndex.status.error") : workspace.enabled ? translate("searchIndex.status.enabled") : translate("searchIndex.status.disabled");
										const badgeVariant = isIndexing ? "info" : isError ? "danger" : workspace.enabled ? "success" : "neutral";
										const dotVariant = isIndexing ? "active" : isError ? "danger" : workspace.enabled ? "success" : void 0;
										const itemClass = ["dsm-search-ws-item", focusedHighlight === workspace.workspaceId ? "dsm-search-ws-focused" : void 0].filter(Boolean).join(" ");
										const includeToolResultOptId = `${baseId}-ws-tool-result-${workspace.workspaceId}`;
										const toolEntry = toolPolicyByWorkspace.get(workspace.workspaceId);
										const wsToolPolicy = toolEntry?.policy ?? DEFAULT_WORKSPACE_TOOL_POLICY;
										const toolDisabledOptId = `${baseId}-ws-tool-disabled-${workspace.workspaceId}`;
										const allowCrossReadOptId = `${baseId}-ws-cross-read-${workspace.workspaceId}`;
										const crossModeOptId = `${baseId}-ws-cross-mode-${workspace.workspaceId}`;
										const currentSessionModeOptId = `${baseId}-ws-current-session-${workspace.workspaceId}`;
										const toolControlsDisabled = busy || batchBusy || toolPolicySaving;
										const wsIndexed = toolEntry?.indexEnabled ?? workspace.enabled;
										const onlyIndexedWorkspaces = toolPolicy?.global.onlyIndexedWorkspaces ?? true;
										const wsFullToolsActive = !wsToolPolicy.toolDisabledOverride && (!onlyIndexedWorkspaces || wsIndexed);
										const currentSessionModeDisabled = toolControlsDisabled || wsToolPolicy.toolDisabledOverride || wsFullToolsActive;
										const currentSessionModeHint = wsToolPolicy.toolDisabledOverride ? translate("search.workspace.currentSessionMode.toolsDisabledHint") : wsFullToolsActive ? translate("search.workspace.currentSessionMode.fullToolsHint") : void 0;
										return (0, react_jsx_runtime.jsx)("li", {
											className: "dsm-list-item",
											children: (0, react_jsx_runtime.jsxs)("div", {
												className: itemClass,
												"data-selected": isSelected ? "true" : void 0,
												children: [
													(0, react_jsx_runtime.jsxs)("div", {
														className: "dsm-search-ws-head",
														children: [(0, react_jsx_runtime.jsxs)("div", {
															className: "dsm-search-ws-head-main",
															children: [
																(0, react_jsx_runtime.jsx)(Checkbox, {
																	checked: isSelected,
																	disabled: busy || batchBusy,
																	ariaLabel: translate("searchIndex.selectWorkspace", { title: wsName }),
																	onChange: (checked) => {
																		toggleWorkspaceSelected(workspace.workspaceId, checked);
																	}
																}),
																(0, react_jsx_runtime.jsx)("span", {
																	className: "dsm-search-ws-name",
																	children: wsName
																}),
																workspace.isUngrouped ? (0, react_jsx_runtime.jsx)("span", {
																	className: "dsm-search-ws-desc",
																	children: translate("search.workspace.ungroupedDescription")
																}) : workspace.path !== null ? (0, react_jsx_runtime.jsx)("span", {
																	className: "dsm-search-ws-path",
																	title: workspace.path,
																	children: workspace.path
																}) : null
															]
														}), (0, react_jsx_runtime.jsxs)("span", {
															className: "dsm-search-ws-badges",
															children: [(0, react_jsx_runtime.jsx)(Badge, {
																variant: badgeVariant,
																dot: dotVariant,
																children: statusText
															}), workspace.needsTokenizerRebuild === true ? (0, react_jsx_runtime.jsx)(Badge, {
																variant: "warn",
																children: translate("searchIndex.badge.needsTokenizerRebuild")
															}) : null]
														})]
													}),
													(0, react_jsx_runtime.jsxs)("div", {
														className: "dsm-search-ws-stats",
														children: [
															(0, react_jsx_runtime.jsx)("span", {
																className: "dsm-num",
																children: translate("searchIndex.stat.sessions", {
																	indexed: workspace.indexedSessions,
																	total: workspace.totalSessions
																})
															}),
															(0, react_jsx_runtime.jsx)("span", {
																"aria-hidden": "true",
																children: "·"
															}),
															(0, react_jsx_runtime.jsx)("span", {
																className: "dsm-num",
																children: translate("searchIndex.stat.logicalSize", { size: formatBytes(workspace.indexSizeBytes) })
															}),
															(0, react_jsx_runtime.jsx)("span", {
																"aria-hidden": "true",
																children: "·"
															}),
															(0, react_jsx_runtime.jsx)("span", {
																className: "dsm-num",
																children: translate("searchIndex.stat.lastIndexed", { time: formatTimestamp(workspace.lastIndexedAt) })
															})
														]
													}),
													showTask ? (0, react_jsx_runtime.jsx)(TaskCard, {
														title: wsName,
														badge: activeTask !== null ? (0, react_jsx_runtime.jsx)(Badge, {
															variant: taskPhaseBadgeVariant$1(activeTask.phase),
															children: translate(`search.tasks.phase.${activeTask.phase}`)
														}) : void 0,
														processed: taskProcessed,
														total: taskTotal,
														progressText: statusText,
														status: activeTask !== null ? taskPhaseStatus$1(activeTask.phase) : "running",
														cancelling: busy,
														cancelLabel: translate("searchIndex.action.cancel"),
														onCancel: taskCancellable ? () => {
															runWorkspaceAction(workspace.workspaceId, () => cancelWorkspaceTask(workspace, activeTask?.taskId), void 0, { refreshStatus: true });
														} : void 0
													}) : null,
													workspace.lastError !== null && workspace.lastError !== "" ? (0, react_jsx_runtime.jsx)("div", {
														className: "dsm-search-ws-error",
														children: translate("searchIndex.lastError", { message: workspace.lastError })
													}) : null,
													(0, react_jsx_runtime.jsxs)("div", {
														className: "dsm-search-ws-controls",
														children: [
															(0, react_jsx_runtime.jsx)(Button, {
																variant: "secondary",
																size: "sm",
																disabled: busy,
																onClick: () => {
																	const disabling = workspace.enabled;
																	runWorkspaceAction(workspace.workspaceId, () => updateWorkspaceIndex(disabling ? {
																		workspaceId: workspace.workspaceId,
																		enabled: false,
																		clearIndex: true
																	} : {
																		workspaceId: workspace.workspaceId,
																		enabled: true
																	}), disabling ? translate("searchIndex.notifyDisabled", { title: wsName }) : translate("searchIndex.notifyUpdated", { workspace: wsName }), disabling ? {
																		refreshStatus: true,
																		refreshToolPolicy: true
																	} : { refreshToolPolicy: true });
																},
																children: workspace.enabled ? translate("searchIndex.action.disable") : translate("searchIndex.action.enable")
															}),
															(0, react_jsx_runtime.jsxs)("div", {
																className: "dsm-search-ws-options",
																children: [(0, react_jsx_runtime.jsxs)("label", {
																	className: "dsm-search-ws-option",
																	htmlFor: includeToolResultOptId,
																	children: [(0, react_jsx_runtime.jsx)(Checkbox, {
																		id: includeToolResultOptId,
																		checked: workspace.includeToolResult,
																		disabled: busy,
																		ariaLabel: translate("search.workspace.includeToolResult"),
																		onChange: (checked) => {
																			runWorkspaceAction(workspace.workspaceId, () => updateWorkspaceIndex({
																				workspaceId: workspace.workspaceId,
																				includeToolResult: checked
																			}), translate("searchIndex.notifyUpdated", { workspace: wsName }));
																		}
																	}), (0, react_jsx_runtime.jsx)("span", { children: translate("search.workspace.includeToolResult") })]
																}), toolPolicy !== null ? (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
																	(0, react_jsx_runtime.jsxs)("label", {
																		className: "dsm-search-ws-option",
																		htmlFor: toolDisabledOptId,
																		title: translate("search.workspace.toolDisabledHint"),
																		children: [(0, react_jsx_runtime.jsx)(Checkbox, {
																			id: toolDisabledOptId,
																			checked: !wsToolPolicy.toolDisabledOverride,
																			disabled: toolControlsDisabled,
																			ariaLabel: translate("search.workspace.toolDisabled"),
																			onChange: (checked) => {
																				runToolPolicyUpdate({ workspace: {
																					workspaceId: workspace.workspaceId,
																					toolDisabledOverride: !checked
																				} });
																			}
																		}), (0, react_jsx_runtime.jsx)("span", { children: translate("search.workspace.toolDisabled") })]
																	}),
																	(0, react_jsx_runtime.jsxs)("label", {
																		className: "dsm-search-ws-option",
																		htmlFor: allowCrossReadOptId,
																		title: translate("search.workspace.allowCrossReadHint"),
																		children: [(0, react_jsx_runtime.jsx)(Checkbox, {
																			id: allowCrossReadOptId,
																			checked: wsToolPolicy.allowCrossWorkspaceRead,
																			disabled: toolControlsDisabled,
																			ariaLabel: translate("search.workspace.allowCrossRead"),
																			onChange: (checked) => {
																				runToolPolicyUpdate({ workspace: {
																					workspaceId: workspace.workspaceId,
																					allowCrossWorkspaceRead: checked
																				} });
																			}
																		}), (0, react_jsx_runtime.jsx)("span", { children: translate("search.workspace.allowCrossRead") })]
																	}),
																	(0, react_jsx_runtime.jsxs)("label", {
																		className: "dsm-search-ws-field",
																		htmlFor: crossModeOptId,
																		children: [(0, react_jsx_runtime.jsx)("span", { children: translate("search.workspace.crossMode.label") }), (0, react_jsx_runtime.jsx)("select", {
																			id: crossModeOptId,
																			className: "dsm-select",
																			value: wsToolPolicy.crossWorkspaceEnabled,
																			disabled: toolControlsDisabled,
																			onChange: (event) => {
																				runToolPolicyUpdate({ workspace: {
																					workspaceId: workspace.workspaceId,
																					crossWorkspaceEnabled: event.target.value
																				} });
																			},
																			children: [
																				"inherit",
																				"enabled",
																				"disabled"
																			].map((mode) => (0, react_jsx_runtime.jsx)("option", {
																				value: mode,
																				children: translate(`search.workspace.crossMode.${mode}`)
																			}, mode))
																		})]
																	}),
																	(0, react_jsx_runtime.jsxs)("label", {
																		className: "dsm-search-ws-field",
																		htmlFor: currentSessionModeOptId,
																		title: currentSessionModeHint,
																		children: [(0, react_jsx_runtime.jsx)("span", { children: translate("search.workspace.currentSessionMode.label") }), (0, react_jsx_runtime.jsx)("select", {
																			id: currentSessionModeOptId,
																			className: "dsm-select",
																			value: wsToolPolicy.currentSessionSearchEnabled,
																			disabled: currentSessionModeDisabled,
																			title: currentSessionModeHint,
																			onChange: (event) => {
																				runToolPolicyUpdate({ workspace: {
																					workspaceId: workspace.workspaceId,
																					currentSessionSearchEnabled: event.target.value
																				} });
																			},
																			children: [
																				"inherit",
																				"enabled",
																				"disabled"
																			].map((mode) => (0, react_jsx_runtime.jsx)("option", {
																				value: mode,
																				children: translate(`search.workspace.currentSessionMode.${mode}`)
																			}, mode))
																		})]
																	})
																] }) : null]
															}),
															(0, react_jsx_runtime.jsxs)("div", {
																className: "dsm-search-ws-actions",
																children: [(0, react_jsx_runtime.jsx)(Button, {
																	variant: "secondary",
																	size: "sm",
																	disabled: busy || !workspace.enabled,
																	onClick: () => {
																		runWorkspaceAction(workspace.workspaceId, () => rebuildWorkspaceIndex(workspace.workspaceId), translate("searchIndex.notifyRebuilt", { workspace: wsName }));
																	},
																	children: translate("searchIndex.action.rebuild")
																}), (0, react_jsx_runtime.jsx)(Button, {
																	variant: "secondary",
																	size: "sm",
																	disabled: busy,
																	onClick: () => {
																		runWorkspaceAction(workspace.workspaceId, () => clearWorkspaceIndex(workspace.workspaceId), translate("searchIndex.notifyCleared", { workspace: wsName }), { refreshStatus: true });
																	},
																	children: translate("searchIndex.action.clear")
																})]
															})
														]
													})
												]
											})
										}, workspace.workspaceId);
									})
								}) })
							] })
						]
					})
				]
			});
		}
		const OUTCOME_ORDER = [
			"upgraded",
			"skipped_in_use",
			"unsupported",
			"corrupt",
			"not_found",
			"already_current",
			"error"
		];
		function isFailedOutcome(outcome) {
			return outcome !== "upgraded" && outcome !== "skipped_in_use" && outcome !== "already_current";
		}
		function snapshotFromSummary(summary) {
			return {
				...summary,
				requestedIds: null,
				results: [],
				cancelRequested: false,
				error: null
			};
		}
		function fileBasename(path) {
			const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
			return slash >= 0 && slash < path.length - 1 ? path.slice(slash + 1) : path;
		}
		function matchesSearch(candidate, query) {
			if (query === "") return true;
			return [
				candidate.title ?? "",
				candidate.sessionId,
				candidate.cwd ?? "",
				candidate.path
			].join("\n").toLowerCase().includes(query);
		}
		function jobStatusBadgeVariant(status) {
			switch (status) {
				case "completed": return "success";
				case "cancelled": return "warn";
				case "failed": return "danger";
				case "running": return "info";
				default: return "neutral";
			}
		}
		function toTaskStatus(status) {
			switch (status) {
				case "completed":
				case "cancelled":
				case "failed": return status;
				default: return "running";
			}
		}
		/**
		* Format-upgrade section: scans `migration-required` sessions, selects and
		* starts L3 upgrade jobs without modal confirmation, polls running jobs, and
		* keeps itemised errors in-place with targeted retry.
		*/
		function UpgradeSection({ t, refreshToken = 0, onStatus, onUpgradeSettled, notify, onSummaryChange, onTasksActivity }) {
			const translate = t ?? toTranslator(void 0);
			const headingId = (0, react.useId)();
			const [status, setStatus] = (0, react.useState)(null);
			const [scan, setScan] = (0, react.useState)(null);
			const [job, setJob] = (0, react.useState)(null);
			const [loading, setLoading] = (0, react.useState)(true);
			const [loadError, setLoadError] = (0, react.useState)(null);
			const [actionError, setActionError] = (0, react.useState)(null);
			const [pollError, setPollError] = (0, react.useState)(null);
			const [scopeFilter, setScopeFilter] = (0, react.useState)("all");
			const [query, setQuery] = (0, react.useState)("");
			const [sortOrder, setSortOrder] = (0, react.useState)("size-desc");
			const [selectedIds, setSelectedIds] = (0, react.useState)(() => /* @__PURE__ */ new Set());
			const [expandedIds, setExpandedIds] = (0, react.useState)(() => /* @__PURE__ */ new Set());
			const [starting, setStarting] = (0, react.useState)(false);
			const [cancelling, setCancelling] = (0, react.useState)(false);
			const mountedRef = (0, react.useRef)(true);
			const onStatusRef = (0, react.useRef)(onStatus);
			const onUpgradeSettledRef = (0, react.useRef)(onUpgradeSettled);
			const notifyRef = (0, react.useRef)(notify);
			const onSummaryChangeRef = (0, react.useRef)(onSummaryChange);
			const onTasksActivityRef = (0, react.useRef)(onTasksActivity);
			const activeJobTrackedRef = (0, react.useRef)(false);
			const jobRef = (0, react.useRef)(null);
			const translateRef = (0, react.useRef)(translate);
			(0, react.useEffect)(() => {
				mountedRef.current = true;
				return () => {
					mountedRef.current = false;
				};
			}, []);
			(0, react.useEffect)(() => {
				onStatusRef.current = onStatus;
			}, [onStatus]);
			(0, react.useEffect)(() => {
				onUpgradeSettledRef.current = onUpgradeSettled;
			}, [onUpgradeSettled]);
			(0, react.useEffect)(() => {
				notifyRef.current = notify;
			}, [notify]);
			(0, react.useEffect)(() => {
				onSummaryChangeRef.current = onSummaryChange;
			}, [onSummaryChange]);
			(0, react.useEffect)(() => {
				onTasksActivityRef.current = onTasksActivity;
			}, [onTasksActivity]);
			(0, react.useEffect)(() => {
				translateRef.current = translate;
			}, [translate]);
			(0, react.useEffect)(() => {
				jobRef.current = job;
			}, [job]);
			const load = (0, react.useCallback)(async (isCancelled = () => false, options) => {
				if (isCancelled() || !mountedRef.current) return;
				setLoading(true);
				setLoadError(null);
				const [statusResult, scanResult] = await Promise.allSettled([getStatus(), scanUpgrade()]);
				if (isCancelled() || !mountedRef.current) return;
				let failure = null;
				let nextStatus = null;
				if (statusResult.status === "fulfilled") {
					nextStatus = statusResult.value;
					setStatus(nextStatus);
					onStatusRef.current?.(nextStatus);
				} else {
					const reason = statusResult.reason;
					if (!(reason instanceof SessionManagerApiError && reason.code === "unsupported_backend")) failure = reason;
				}
				if (scanResult.status === "fulfilled") {
					const nextScan = scanResult.value;
					setScan(nextScan);
					setSelectedIds((prev) => new Set([...prev].filter((id) => nextScan.candidates.some((candidate) => candidate.sessionId === id && !candidate.inUse))));
					setExpandedIds((prev) => new Set([...prev].filter((id) => nextScan.candidates.some((candidate) => candidate.sessionId === id))));
				} else {
					const reason = scanResult.reason;
					if (!(nextStatus?.backend === "unsupported" || reason instanceof SessionManagerApiError && reason.code === "unsupported_backend") && failure === null) failure = reason;
				}
				const summary = nextStatus?.upgradeJob;
				if (summary != null) {
					if (summary.status === "running") activeJobTrackedRef.current = true;
					try {
						const snapshot = await getUpgradeJob();
						if (isCancelled() || !mountedRef.current) return;
						if (snapshot.status === "running") activeJobTrackedRef.current = true;
						setJob(snapshot);
					} catch {
						if (isCancelled() || !mountedRef.current) return;
						setJob((prev) => {
							if (prev !== null && prev.startedAt === summary.startedAt && prev.status === summary.status) return prev;
							return snapshotFromSummary(summary);
						});
					}
				} else if (options?.refreshJob === true && jobRef.current !== null) try {
					const snapshot = await getUpgradeJob();
					if (isCancelled() || !mountedRef.current) return;
					if (snapshot.status === "running") activeJobTrackedRef.current = true;
					setJob(snapshot);
				} catch {}
				else if (statusResult.status === "fulfilled") setJob(null);
				if (isCancelled() || !mountedRef.current) return;
				setLoadError(failure);
				setLoading(false);
			}, []);
			const loadRef = (0, react.useRef)(load);
			(0, react.useEffect)(() => {
				loadRef.current = load;
			}, [load]);
			const lastRefreshTokenRef = (0, react.useRef)(refreshToken);
			(0, react.useEffect)(() => {
				let cancelled = false;
				const refreshJob = lastRefreshTokenRef.current !== refreshToken;
				lastRefreshTokenRef.current = refreshToken;
				load(() => cancelled, refreshJob ? { refreshJob: true } : void 0);
				return () => {
					cancelled = true;
				};
			}, [load, refreshToken]);
			const handleJobTerminal = (0, react.useCallback)((snapshot) => {
				const wasTracked = activeJobTrackedRef.current;
				activeJobTrackedRef.current = false;
				setSelectedIds(/* @__PURE__ */ new Set());
				if (wasTracked && snapshot.status === "completed" && snapshot.failed === 0 && snapshot.error === null) notifyRef.current?.(translateRef.current("upgrade.notifyDone", { upgraded: snapshot.succeeded }), true);
				onUpgradeSettledRef.current?.();
				loadRef.current();
			}, []);
			const jobStatus = job?.status;
			(0, react.useEffect)(() => {
				if (jobStatus !== "running") return;
				activeJobTrackedRef.current = true;
				let cancelled = false;
				let timer;
				const poll = async () => {
					try {
						const next = await getUpgradeJob();
						if (cancelled) return;
						setPollError(null);
						setJob(next);
						if (next.status === "running") {
							timer = setTimeout(() => {
								poll();
							}, 500);
							return;
						}
						handleJobTerminal(next);
					} catch (error) {
						if (cancelled) return;
						setPollError(error);
						timer = setTimeout(() => {
							poll();
						}, 500);
					}
				};
				timer = setTimeout(() => {
					poll();
				}, 500);
				return () => {
					cancelled = true;
					if (timer !== void 0) clearTimeout(timer);
				};
			}, [jobStatus, handleJobTerminal]);
			const start = (0, react.useCallback)(async (sessionIds) => {
				setActionError(null);
				setPollError(null);
				setStarting(true);
				activeJobTrackedRef.current = true;
				try {
					const snapshot = await startUpgrade(sessionIds);
					if (!mountedRef.current) return;
					setJob(snapshot);
					setSelectedIds(/* @__PURE__ */ new Set());
					onTasksActivityRef.current?.();
					if (snapshot.status !== "running") handleJobTerminal(snapshot);
				} catch (error) {
					activeJobTrackedRef.current = false;
					if (mountedRef.current) setActionError(error);
				} finally {
					if (mountedRef.current) setStarting(false);
				}
			}, [handleJobTerminal]);
			const cancel = (0, react.useCallback)(async () => {
				setActionError(null);
				setCancelling(true);
				try {
					const snapshot = await cancelUpgrade();
					if (!mountedRef.current) return;
					setJob(snapshot);
					onTasksActivityRef.current?.();
					if (snapshot.status !== "running") handleJobTerminal(snapshot);
				} catch (error) {
					if (mountedRef.current) setActionError(error);
				} finally {
					if (mountedRef.current) setCancelling(false);
				}
			}, [handleJobTerminal]);
			const backendUnsupported = status?.backend === "unsupported" || scan?.backend === "unsupported";
			const sortedCandidates = (0, react.useMemo)(() => {
				return sortItems(scan?.candidates ?? [], (a, b) => {
					switch (sortOrder) {
						case "size-asc": return a.sizeBytes - b.sizeBytes;
						case "created-desc": return compareNullableNumber(a.createdAt, b.createdAt, "desc");
						case "created-asc": return compareNullableNumber(a.createdAt, b.createdAt, "asc");
						case "title-asc": return compareText(a.title || a.sessionId, b.title || b.sessionId);
						case "title-desc": return compareText(b.title || b.sessionId, a.title || a.sessionId);
						default: return b.sizeBytes - a.sizeBytes;
					}
				});
			}, [scan?.candidates, sortOrder]);
			const sortOptions = (0, react.useMemo)(() => [
				{
					value: "size-desc",
					label: translate("panel.sort.sizeDesc")
				},
				{
					value: "size-asc",
					label: translate("panel.sort.sizeAsc")
				},
				{
					value: "created-desc",
					label: translate("panel.sort.createdDesc")
				},
				{
					value: "created-asc",
					label: translate("panel.sort.createdAsc")
				},
				{
					value: "title-asc",
					label: translate("panel.sort.titleAsc")
				},
				{
					value: "title-desc",
					label: translate("panel.sort.titleDesc")
				}
			], [translate]);
			const activeCount = (0, react.useMemo)(() => sortedCandidates.filter((c) => !c.archived).length, [sortedCandidates]);
			const archivedCount = sortedCandidates.length - activeCount;
			const normalizedQuery = query.trim().toLowerCase();
			const visibleCandidates = (0, react.useMemo)(() => {
				return sortedCandidates.filter((candidate) => {
					if (scopeFilter === "active" && candidate.archived) return false;
					if (scopeFilter === "archived" && !candidate.archived) return false;
					return matchesSearch(candidate, normalizedQuery);
				});
			}, [
				sortedCandidates,
				scopeFilter,
				normalizedQuery
			]);
			const selectableAll = (0, react.useMemo)(() => sortedCandidates.filter((candidate) => !candidate.inUse), [sortedCandidates]);
			const selectableVisible = (0, react.useMemo)(() => visibleCandidates.filter((candidate) => !candidate.inUse), [visibleCandidates]);
			(0, react.useEffect)(() => {
				const visibleSelectableSet = new Set(selectableVisible.map((candidate) => candidate.sessionId));
				setSelectedIds((prev) => {
					let changed = false;
					const next = /* @__PURE__ */ new Set();
					for (const id of prev) if (visibleSelectableSet.has(id)) next.add(id);
					else changed = true;
					return changed ? next : prev;
				});
			}, [selectableVisible]);
			const selectedCount = selectedIds.size;
			const jobRunning = job?.status === "running";
			const actionsDisabled = backendUnsupported || starting || jobRunning;
			const targetVersion = scan?.targetVersion ?? sortedCandidates[0]?.targetVersion;
			const totalCandidateBytes = (0, react.useMemo)(() => sortedCandidates.reduce((sum, item) => sum + item.sizeBytes, 0), [sortedCandidates]);
			const total = job?.total ?? 0;
			const completed = job?.completed ?? 0;
			const percent = total > 0 ? Math.min(100, Math.round(completed / total * 100)) : job?.status === "completed" ? 100 : 0;
			(0, react.useEffect)(() => {
				const runningTask = job?.status === "running" ? translateRef.current("upgrade.taskSummary", {
					completed,
					total
				}) : null;
				onSummaryChangeRef.current?.({
					totalBytes: totalCandidateBytes,
					runningTask
				});
			}, [
				job?.status,
				completed,
				total,
				totalCandidateBytes
			]);
			const failedOutcomes = (0, react.useMemo)(() => (job?.results ?? []).filter((item) => isFailedOutcome(item.outcome)), [job?.results]);
			const failedSessionIds = (0, react.useMemo)(() => Array.from(new Set(failedOutcomes.map((item) => item.sessionId))), [failedOutcomes]);
			const outcomeCounts = (0, react.useMemo)(() => {
				const counts = /* @__PURE__ */ new Map();
				for (const result of job?.results ?? []) counts.set(result.outcome, (counts.get(result.outcome) ?? 0) + 1);
				return OUTCOME_ORDER.flatMap((kind) => {
					const count = counts.get(kind) ?? 0;
					return count > 0 ? [{
						kind,
						count
					}] : [];
				});
			}, [job?.results]);
			const toggleSession = (sessionId) => {
				setSelectedIds((prev) => {
					const next = new Set(prev);
					if (next.has(sessionId)) next.delete(sessionId);
					else next.add(sessionId);
					return next;
				});
			};
			const toggleExpanded = (sessionId) => {
				setExpandedIds((prev) => {
					const next = new Set(prev);
					if (next.has(sessionId)) next.delete(sessionId);
					else next.add(sessionId);
					return next;
				});
			};
			const toggleAllVisible = () => {
				if (actionsDisabled) return;
				const allSelected = selectableVisible.length > 0 && selectableVisible.every((candidate) => selectedIds.has(candidate.sessionId));
				setSelectedIds((prev) => {
					const next = new Set(prev);
					if (allSelected) for (const candidate of selectableVisible) next.delete(candidate.sessionId);
					else for (const candidate of selectableVisible) next.add(candidate.sessionId);
					return next;
				});
			};
			const handleInvertSelection = () => {
				if (actionsDisabled) return;
				setSelectedIds((prev) => invertSelection(prev, selectableVisible.map((candidate) => candidate.sessionId)));
			};
			const metricItems = scan ? [
				{
					label: translate("metrics.totalSessions"),
					value: scan.totalSessions
				},
				{
					label: translate("metrics.currentSessions"),
					value: scan.currentSessions
				},
				{
					label: translate("metrics.upgradeCandidates"),
					value: sortedCandidates.length,
					tone: sortedCandidates.length > 0 ? "warn" : "default"
				},
				{
					label: translate("metrics.inUse"),
					value: scan.inUseCount,
					tone: scan.inUseCount > 0 ? "warn" : "default"
				}
			] : [];
			const hasJobFailures = job !== null && job.status !== "running" && (job.status === "failed" || job.failed > 0 || failedOutcomes.length > 0);
			const showToolbar = scan !== null && sortedCandidates.length > 0;
			return (0, react_jsx_runtime.jsxs)("section", {
				className: "dsm-section",
				"aria-labelledby": headingId,
				children: [
					(0, react_jsx_runtime.jsx)(SectionHeader, {
						title: translate("upgrade.title"),
						titleId: headingId,
						description: targetVersion !== void 0 ? translate("upgrade.description", { target: targetVersion }) : translate("upgrade.descriptionGeneric"),
						actions: (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0, react_jsx_runtime.jsx)(Button, {
							variant: "secondary",
							size: "sm",
							icon: (0, react_jsx_runtime.jsx)(IconRefresh, {}),
							onClick: () => {
								load();
							},
							disabled: loading,
							children: loading ? translate("panel.loading") : translate("upgrade.refresh")
						}), selectableAll.length > 0 ? (0, react_jsx_runtime.jsx)(Button, {
							variant: "primary",
							size: "sm",
							onClick: () => {
								start();
							},
							disabled: actionsDisabled,
							children: starting ? translate("upgrade.starting") : translate("upgrade.upgradeAll", { count: selectableAll.length })
						}) : null] })
					}),
					backendUnsupported ? (0, react_jsx_runtime.jsx)(Banner, {
						variant: "warn",
						title: translate("status.unsupported.title"),
						description: translate("status.unsupported.body", { detail: status?.backendDetail ?? translate("status.unsupported.defaultDetail") })
					}) : null,
					loadError && !backendUnsupported ? (0, react_jsx_runtime.jsx)(Banner, {
						variant: "error",
						title: translate("upgrade.loadError", { message: errorMessage(loadError, translate) }),
						actions: (0, react_jsx_runtime.jsx)(Button, {
							variant: "secondary",
							size: "sm",
							icon: (0, react_jsx_runtime.jsx)(IconRefresh, {}),
							onClick: () => {
								load();
							},
							children: translate("panel.retryScan")
						})
					}) : null,
					actionError ? (0, react_jsx_runtime.jsx)(Banner, {
						variant: "error",
						title: translate("upgrade.actionError", { message: errorMessage(actionError, translate) })
					}) : null,
					pollError ? (0, react_jsx_runtime.jsx)(Banner, {
						variant: "warn",
						title: translate("job.pollError", { message: errorMessage(pollError, translate) })
					}) : null,
					scan !== null ? (0, react_jsx_runtime.jsx)(MetricsStrip, {
						items: metricItems,
						columns: 4
					}) : loading ? (0, react_jsx_runtime.jsx)(SkeletonMetrics, {
						columns: 4,
						ariaLabel: translate("upgrade.loadingAria")
					}) : null,
					job !== null ? (0, react_jsx_runtime.jsx)(TaskCard, {
						title: translate("job.title"),
						badge: (0, react_jsx_runtime.jsxs)(Badge, {
							variant: jobStatusBadgeVariant(job.status),
							children: [translate(`job.status.${job.status}`), job.status === "running" && job.cancelRequested ? ` · ${translate("job.cancelling")}` : ""]
						}),
						processed: completed,
						total,
						progressText: `${translate("job.progress", {
							completed,
							total
						})} (${percent}%)`,
						currentItem: job.status === "running" && job.currentId !== null ? translate("job.current", { id: shortId(job.currentId) }) : translate("job.summary", {
							succeeded: job.succeeded,
							skipped: job.skipped,
							failed: job.failed
						}),
						onCancel: job.status === "running" ? () => {
							cancel();
						} : void 0,
						cancelling: cancelling || job.cancelRequested || backendUnsupported,
						cancelLabel: cancelling || job.cancelRequested ? translate("job.cancellingButton") : translate("job.cancel"),
						status: toTaskStatus(job.status),
						progressAriaLabel: translate("job.title")
					}) : null,
					hasJobFailures && job !== null ? (0, react_jsx_runtime.jsxs)(Banner, {
						variant: "error",
						title: job.error !== null ? translate("job.error", { message: job.error }) : translate("job.summary", {
							succeeded: job.succeeded,
							skipped: job.skipped,
							failed: job.failed
						}),
						actions: failedSessionIds.length > 0 ? (0, react_jsx_runtime.jsx)(Button, {
							variant: "secondary",
							size: "sm",
							icon: (0, react_jsx_runtime.jsx)(IconRefresh, {}),
							onClick: () => {
								start(failedSessionIds);
							},
							disabled: actionsDisabled,
							children: translate("panel.retryFailed")
						}) : void 0,
						children: [outcomeCounts.length > 0 ? (0, react_jsx_runtime.jsx)("div", {
							className: "dsm-outcome-counts",
							children: outcomeCounts.map(({ kind, count }) => (0, react_jsx_runtime.jsxs)(Badge, {
								variant: isFailedOutcome(kind) ? "danger" : "neutral",
								className: "dsm-num",
								children: [
									translate(`outcome.${kind}`),
									": ",
									count
								]
							}, kind))
						}) : null, failedOutcomes.length > 0 ? (0, react_jsx_runtime.jsx)("ul", {
							className: "dsm-outcome-list",
							"aria-label": translate("job.results"),
							children: failedOutcomes.map((item, index) => (0, react_jsx_runtime.jsxs)("li", {
								className: "dsm-outcome-row",
								children: [
									(0, react_jsx_runtime.jsx)("span", {
										className: "dsm-outcome-id",
										title: item.sessionId,
										children: shortId(item.sessionId)
									}),
									(0, react_jsx_runtime.jsx)(Badge, {
										variant: "danger",
										children: translate(`outcome.${item.outcome}`)
									}),
									item.message !== null ? (0, react_jsx_runtime.jsx)("span", {
										className: "dsm-outcome-message",
										children: item.message
									}) : null,
									item.path !== null ? (0, react_jsx_runtime.jsx)("span", {
										className: "dsm-outcome-path",
										title: item.path,
										children: fileBasename(item.path)
									}) : null,
									(0, react_jsx_runtime.jsx)("span", {
										className: "dsm-outcome-message dsm-num",
										children: translate("panel.durationMs", { ms: item.durationMs })
									})
								]
							}, `${item.sessionId}-${index}`))
						}) : null]
					}) : null,
					scan === null ? loading ? (0, react_jsx_runtime.jsx)(SkeletonList, {
						rows: 5,
						variant: "upgrade",
						ariaLabel: translate("upgrade.loadingAria")
					}) : null : sortedCandidates.length === 0 ? (0, react_jsx_runtime.jsx)(EmptyState, {
						icon: (0, react_jsx_runtime.jsx)(IconCheckCircle, { size: 20 }),
						title: translate("upgrade.emptyTitle"),
						description: translate("upgrade.empty")
					}) : (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
						showToolbar ? (0, react_jsx_runtime.jsxs)("div", {
							className: "dsm-toolbar",
							children: [(0, react_jsx_runtime.jsxs)("div", {
								className: "dsm-toolbar-left",
								role: "group",
								"aria-label": translate("tabs.upgrade"),
								children: [
									(0, react_jsx_runtime.jsxs)(FilterChip, {
										active: scopeFilter === "all",
										onClick: () => setScopeFilter("all"),
										children: [
											translate("filter.all"),
											" ",
											(0, react_jsx_runtime.jsx)("span", {
												className: "dsm-num",
												children: sortedCandidates.length
											})
										]
									}),
									(0, react_jsx_runtime.jsxs)(FilterChip, {
										active: scopeFilter === "active",
										onClick: () => setScopeFilter("active"),
										children: [
											translate("filter.activeOnly"),
											" ",
											(0, react_jsx_runtime.jsx)("span", {
												className: "dsm-num",
												children: activeCount
											})
										]
									}),
									(0, react_jsx_runtime.jsxs)(FilterChip, {
										active: scopeFilter === "archived",
										onClick: () => setScopeFilter("archived"),
										children: [
											translate("filter.archivedOnly"),
											" ",
											(0, react_jsx_runtime.jsx)("span", {
												className: "dsm-num",
												children: archivedCount
											})
										]
									})
								]
							}), (0, react_jsx_runtime.jsxs)("div", {
								className: "dsm-toolbar-right",
								children: [(0, react_jsx_runtime.jsx)(SortSelect, {
									value: sortOrder,
									options: sortOptions,
									ariaLabel: translate("panel.sort.ariaLabel"),
									onChange: (value) => setSortOrder(value)
								}), (0, react_jsx_runtime.jsx)(SearchInput, {
									value: query,
									onChange: (event) => setQuery(event.target.value),
									onClear: () => setQuery(""),
									clearLabel: translate("search.form.clear"),
									placeholder: translate("filter.searchPlaceholder"),
									"aria-label": translate("filter.searchPlaceholder")
								})]
							})]
						}) : null,
						(0, react_jsx_runtime.jsx)(BatchBar, {
							selectedCount,
							totalSelectable: selectableVisible.length,
							summaryText: translate("selection.selectedCount", {
								selected: selectedCount,
								total: selectableVisible.length
							}),
							invertLabel: translate("selection.invertSelection"),
							selectAllLabel: translate("selection.selectAllUpgrade"),
							regionLabel: translate("selection.batchRegion"),
							onToggleAll: toggleAllVisible,
							onInvert: handleInvertSelection,
							disabled: actionsDisabled,
							actions: (0, react_jsx_runtime.jsx)(Button, {
								variant: "primary",
								size: "sm",
								onClick: () => {
									start([...selectedIds]);
								},
								disabled: actionsDisabled || selectedCount === 0,
								children: starting ? translate("upgrade.starting") : translate("upgrade.upgradeSelected", { count: selectedCount })
							})
						}),
						visibleCandidates.length === 0 ? (0, react_jsx_runtime.jsx)(EmptyState, {
							icon: (0, react_jsx_runtime.jsx)(IconSearch, { size: 20 }),
							title: translate("upgrade.emptyHiddenTitle"),
							description: scopeFilter === "active" && archivedCount > 0 && normalizedQuery === "" ? translate("upgrade.emptyArchivedHidden") : translate("archive.emptyFiltered"),
							action: (0, react_jsx_runtime.jsx)(Button, {
								variant: "secondary",
								size: "sm",
								onClick: () => {
									setScopeFilter("all");
									setQuery("");
								},
								children: translate("panel.resetFilters")
							})
						}) : (0, react_jsx_runtime.jsxs)(ListShell, { children: [(0, react_jsx_runtime.jsxs)(ListHeader, { children: [
							(0, react_jsx_runtime.jsx)("span", {}),
							(0, react_jsx_runtime.jsx)("span", { children: translate("list.col.session") }),
							(0, react_jsx_runtime.jsx)("span", {
								className: "dsm-col-ver",
								children: translate("list.col.version")
							}),
							(0, react_jsx_runtime.jsx)("span", {
								className: "dsm-col-right",
								children: translate("list.col.size")
							}),
							(0, react_jsx_runtime.jsx)("span", {
								className: "dsm-col-right dsm-col-time",
								children: translate("list.col.time")
							}),
							(0, react_jsx_runtime.jsx)("span", {
								className: "dsm-col-right",
								children: translate("list.col.action")
							})
						] }), (0, react_jsx_runtime.jsx)(VirtualList, {
							items: visibleCandidates,
							estimateSize: 48,
							getItemKey: (candidate) => candidate.sessionId,
							renderItem: (candidate, index) => {
								const label = candidate.title ?? translate("badge.untitled");
								const rowDisabled = actionsDisabled || candidate.inUse;
								const selected = selectedIds.has(candidate.sessionId);
								const expanded = expandedIds.has(candidate.sessionId);
								const drawerId = `${headingId}-details-${index}`;
								const versionLabel = `${formatVersion(candidate.storedVersion)} → ${formatVersion(candidate.targetVersion)}`;
								return (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0, react_jsx_runtime.jsxs)(ListRow, {
									selected,
									onToggle: () => toggleExpanded(candidate.sessionId),
									children: [
										(0, react_jsx_runtime.jsx)(Checkbox, {
											checked: selected,
											disabled: rowDisabled,
											stopPropagation: true,
											ariaLabel: translate("selection.selectSession", { id: shortId(candidate.sessionId) }),
											onChange: () => toggleSession(candidate.sessionId)
										}),
										(0, react_jsx_runtime.jsxs)("div", {
											className: "dsm-row-main",
											children: [(0, react_jsx_runtime.jsxs)("div", {
												className: "dsm-row-title-line",
												children: [
													(0, react_jsx_runtime.jsx)("span", {
														className: "dsm-row-title",
														title: label,
														children: label
													}),
													candidate.inUse ? (0, react_jsx_runtime.jsx)(Badge, {
														variant: "warn",
														dot: "warn",
														children: translate("badge.inUse")
													}) : null,
													candidate.archived ? (0, react_jsx_runtime.jsx)(Badge, {
														variant: "neutral",
														children: translate("badge.archived")
													}) : null,
													candidate.origin !== null ? (0, react_jsx_runtime.jsx)(Badge, {
														variant: "outline",
														children: translate(`badge.origin.${candidate.origin}`)
													}) : null
												]
											}), candidate.inUse ? (0, react_jsx_runtime.jsx)("span", {
												className: "dsm-row-hint",
												children: translate("upgrade.inUseHint")
											}) : null]
										}),
										(0, react_jsx_runtime.jsx)("span", {
											className: "dsm-row-version dsm-col-ver dsm-num",
											children: versionLabel
										}),
										(0, react_jsx_runtime.jsx)("span", {
											className: "dsm-row-size",
											children: formatBytes(candidate.sizeBytes)
										}),
										(0, react_jsx_runtime.jsx)("span", {
											className: "dsm-row-time dsm-col-time",
											children: formatTimestamp(candidate.createdAt)
										}),
										(0, react_jsx_runtime.jsx)("span", {
											className: "dsm-col-right",
											children: (0, react_jsx_runtime.jsxs)(Button, {
												variant: "ghost",
												size: "sm",
												"aria-expanded": expanded,
												"aria-controls": drawerId,
												"aria-label": expanded ? translate("session.hideDetails", { name: label }) : translate("session.showDetails", { name: label }),
												onClick: () => toggleExpanded(candidate.sessionId),
												children: [expanded ? translate("oldGen.hideShort") : translate("oldGen.showShort"), expanded ? (0, react_jsx_runtime.jsx)(IconChevronUp, { size: 14 }) : (0, react_jsx_runtime.jsx)(IconChevronDown, { size: 14 })]
											})
										})
									]
								}), (0, react_jsx_runtime.jsx)(ListDrawer, {
									open: expanded,
									id: drawerId,
									children: (0, react_jsx_runtime.jsxs)("div", {
										className: "dsm-drawer-meta",
										children: [(0, react_jsx_runtime.jsxs)("div", {
											className: "dsm-drawer-meta-row",
											children: [(0, react_jsx_runtime.jsx)("span", {
												className: "dsm-drawer-meta-label",
												children: translate("session.idLabel")
											}), (0, react_jsx_runtime.jsx)("span", {
												className: "dsm-drawer-meta-value dsm-mono",
												children: candidate.sessionId
											})]
										}), (0, react_jsx_runtime.jsxs)("div", {
											className: "dsm-drawer-meta-row",
											children: [(0, react_jsx_runtime.jsx)("span", {
												className: "dsm-drawer-meta-label",
												children: translate("oldGen.filePath")
											}), (0, react_jsx_runtime.jsx)("span", {
												className: "dsm-drawer-meta-value dsm-mono",
												children: candidate.path
											})]
										})]
									})
								})] });
							}
						})] })
					] })
				]
			});
		}
		// lib/types/client/panel/SessionManagerPage.js
		const TAB_KEYS = [
			"upgrade",
			"oldGenerations",
			"archive",
			"attachments",
			"search"
		];
		const TASKS_POLL_INTERVAL_MS = 750;
		const TASKS_ERROR_BACKOFF_MS = 3e3;
		const DOMAIN_TAB = {
			searchIndex: "search",
			upgrade: "upgrade",
			attachments: "attachments",
			oldGenerations: "oldGenerations",
			archiveDelete: "archive",
			rollback: null
		};
		function localizedOr(translate, key, fallback) {
			const value = translate(key);
			return value === key ? fallback : value;
		}
		function tasksNeedPolling(status) {
			if (status === null) return false;
			return status.activeTasks.length > 0 || status.queuedTasks.length > 0 || status.alerts.length > 0;
		}
		function taskPhaseBadgeVariant(phase) {
			switch (phase) {
				case "completed": return "success";
				case "failed": return "danger";
				case "cancelled":
				case "cancelling": return "warn";
				case "queued": return "neutral";
				default: return "info";
			}
		}
		function taskPhaseDot(phase) {
			switch (phase) {
				case "completed": return "success";
				case "failed": return "danger";
				case "cancelled":
				case "cancelling": return "warn";
				case "running": return "active";
				default: return;
			}
		}
		function taskPhaseStatus(phase) {
			switch (phase) {
				case "completed": return "completed";
				case "cancelled": return "cancelled";
				case "failed": return "failed";
				default: return "running";
			}
		}
		function taskTitleOf(task, translate) {
			const fallback = task.title !== "" ? task.title : task.kind;
			return localizedOr(translate, `tasks.kind.${task.kind}`, fallback);
		}
		function taskProgressOf(task, translate) {
			if (task.phase === "queued") return "";
			if (task.indeterminate === true || task.total <= 0) return translate("tasks.summary.indeterminate");
			return `${task.completed}/${task.total}`;
		}
		function taskHeadlineOf(task, translate) {
			const title = taskTitleOf(task, translate);
			const progress = taskProgressOf(task, translate);
			return progress === "" ? title : `${title} (${progress})`;
		}
		/** Stateless presentation shell; the store-backed and local wrappers supply tab state. */
		function SessionManagerPageView({ t, useDocumentPortal, refreshHostSessions, navigationStore, openHostSession, notify, embedded = false, activeTab, focusedWorkspaceId, setTab, setFocusedWorkspace }) {
			const translate = (0, react.useMemo)(() => toTranslator(t), [t]);
			const [upgradeToken, setUpgradeToken] = (0, react.useState)(0);
			const [oldGenToken, setOldGenToken] = (0, react.useState)(0);
			const [archiveToken, setArchiveToken] = (0, react.useState)(0);
			const [attachmentsToken, setAttachmentsToken] = (0, react.useState)(0);
			const [searchToken, setSearchToken] = (0, react.useState)(0);
			const [tasksRefreshToken, setTasksRefreshToken] = (0, react.useState)(0);
			const [status, setStatus] = (0, react.useState)(null);
			const [upgradeSummary, setUpgradeSummaryState] = (0, react.useState)({
				totalBytes: 0,
				runningTask: null
			});
			const [oldGenReclaimableBytes, setOldGenReclaimableBytes] = (0, react.useState)(0);
			const [archiveSummary, setArchiveSummaryState] = (0, react.useState)({
				totalBytes: 0,
				reclaimableBytes: 0
			});
			const [attachmentReclaimableBytes, setAttachmentReclaimableBytes] = (0, react.useState)(0);
			const [searchSummary, setSearchSummaryState] = (0, react.useState)({
				dbSizeBytes: 0,
				reclaimableBytes: 0,
				activeTask: null
			});
			const [tasksStatus, setTasksStatus] = (0, react.useState)(null);
			const [failedTaskNotices, setFailedTaskNotices] = (0, react.useState)([]);
			const [headerTasksExpanded, setHeaderTasksExpanded] = (0, react.useState)(false);
			const [hidden, setHidden] = (0, react.useState)(() => typeof document !== "undefined" ? document.hidden : false);
			const [cancellingTaskId, setCancellingTaskId] = (0, react.useState)(null);
			const [retryingWorker, setRetryingWorker] = (0, react.useState)(false);
			const [taskActionError, setTaskActionError] = (0, react.useState)(null);
			const mountedRef = (0, react.useRef)(true);
			const tasksStatusRef = (0, react.useRef)(null);
			const previousPendingRef = (0, react.useRef)(/* @__PURE__ */ new Map());
			const seenRecentTaskIdsRef = (0, react.useRef)(/* @__PURE__ */ new Set());
			const dismissedFailedTaskIdsRef = (0, react.useRef)(/* @__PURE__ */ new Set());
			const failedTaskNoticesRef = (0, react.useRef)([]);
			const initializedTasksRef = (0, react.useRef)(false);
			const setUpgradeSummary = (0, react.useCallback)((next) => {
				setUpgradeSummaryState((prev) => prev.totalBytes === next.totalBytes && prev.runningTask === next.runningTask ? prev : next);
			}, []);
			const setArchiveSummary = (0, react.useCallback)((next) => {
				setArchiveSummaryState((prev) => prev.totalBytes === next.totalBytes && prev.reclaimableBytes === next.reclaimableBytes ? prev : next);
			}, []);
			const setSearchSummary = (0, react.useCallback)((next) => {
				setSearchSummaryState((prev) => prev.dbSizeBytes === next.dbSizeBytes && prev.reclaimableBytes === next.reclaimableBytes && prev.activeTask === next.activeTask ? prev : next);
			}, []);
			const baseId = (0, react.useId)();
			const bumpDomains = (0, react.useCallback)((domains) => {
				for (const domain of domains) switch (domain) {
					case "searchIndex":
						setSearchToken((value) => value + 1);
						break;
					case "upgrade":
						setUpgradeToken((value) => value + 1);
						setOldGenToken((value) => value + 1);
						break;
					case "attachments":
						setAttachmentsToken((value) => value + 1);
						break;
					case "oldGenerations":
						setOldGenToken((value) => value + 1);
						break;
					case "archiveDelete":
						setArchiveToken((value) => value + 1);
						setAttachmentsToken((value) => value + 1);
						setOldGenToken((value) => value + 1);
				}
			}, []);
			const applyTasksStatus = (0, react.useCallback)((next) => {
				if (!mountedRef.current) return;
				const prevPending = previousPendingRef.current;
				const nextPending = /* @__PURE__ */ new Map();
				for (const task of next.activeTasks) nextPending.set(task.taskId, task.domain);
				for (const task of next.queuedTasks) nextPending.set(task.taskId, task.domain);
				const convergedDomains = /* @__PURE__ */ new Set();
				for (const [taskId, domain] of prevPending) if (!nextPending.has(taskId)) convergedDomains.add(domain);
				previousPendingRef.current = nextPending;
				const seenRecent = seenRecentTaskIdsRef.current;
				const newlySeenRecent = [];
				for (const task of next.recentTasks) if (!seenRecent.has(task.taskId)) {
					newlySeenRecent.push(task);
					seenRecent.add(task.taskId);
				}
				if (initializedTasksRef.current) for (const task of newlySeenRecent) convergedDomains.add(task.domain);
				else initializedTasksRef.current = true;
				if (convergedDomains.size > 0) bumpDomains(convergedDomains);
				const newlyFailed = newlySeenRecent.filter((task) => task.phase === "failed" && !dismissedFailedTaskIdsRef.current.has(task.taskId));
				if (newlyFailed.length > 0 || failedTaskNoticesRef.current.length > 0) {
					const recentById = new Map(next.recentTasks.map((task) => [task.taskId, task]));
					const merged = /* @__PURE__ */ new Map();
					for (const notice of failedTaskNoticesRef.current) if (!dismissedFailedTaskIdsRef.current.has(notice.taskId)) merged.set(notice.taskId, notice);
					for (const task of newlyFailed) merged.set(task.taskId, task);
					for (const taskId of merged.keys()) {
						const latest = recentById.get(taskId);
						if (latest !== void 0 && latest.phase === "failed") merged.set(taskId, latest);
					}
					const nextNotices = [...merged.values()].filter((task) => recentById.has(task.taskId));
					const previousNotices = failedTaskNoticesRef.current;
					if (!(previousNotices.length === nextNotices.length && previousNotices.every((task, index) => {
						const other = nextNotices[index];
						return other !== void 0 && other.taskId === task.taskId && other.error === task.error && other.updatedAt === task.updatedAt;
					}))) {
						failedTaskNoticesRef.current = nextNotices;
						setFailedTaskNotices(nextNotices);
					}
				}
				tasksStatusRef.current = next;
				setTasksStatus(next);
			}, [bumpDomains]);
			const refreshAll = (0, react.useCallback)(() => {
				setUpgradeToken((value) => value + 1);
				setOldGenToken((value) => value + 1);
				setArchiveToken((value) => value + 1);
				setAttachmentsToken((value) => value + 1);
				setSearchToken((value) => value + 1);
				setTasksRefreshToken((value) => value + 1);
				setTaskActionError(null);
			}, []);
			const handleTasksActivity = (0, react.useCallback)(() => {
				setTasksRefreshToken((value) => value + 1);
			}, []);
			(0, react.useEffect)(() => {
				mountedRef.current = true;
				return () => {
					mountedRef.current = false;
				};
			}, []);
			(0, react.useEffect)(() => {
				const handleVisibilityChange = () => {
					const nextHidden = document.hidden;
					setHidden(nextHidden);
					if (!nextHidden) setTasksRefreshToken((value) => value + 1);
				};
				document.addEventListener("visibilitychange", handleVisibilityChange);
				return () => {
					document.removeEventListener("visibilitychange", handleVisibilityChange);
				};
			}, []);
			(0, react.useEffect)(() => {
				if (hidden) return;
				let disposed = false;
				let timer = null;
				const schedule = (delay) => {
					if (disposed) return;
					timer = setTimeout(() => {
						tick();
					}, delay);
				};
				const tick = async () => {
					if (disposed) return;
					let next;
					try {
						next = await getTasks();
					} catch {
						if (disposed) return;
						if (tasksNeedPolling(tasksStatusRef.current)) schedule(TASKS_ERROR_BACKOFF_MS);
						return;
					}
					if (disposed || !mountedRef.current) return;
					applyTasksStatus(next);
					if (tasksNeedPolling(next)) schedule(TASKS_POLL_INTERVAL_MS);
				};
				tick();
				return () => {
					disposed = true;
					if (timer !== null) clearTimeout(timer);
				};
			}, [
				hidden,
				tasksRefreshToken,
				applyTasksStatus
			]);
			const handleCancelHeaderTask = (0, react.useCallback)(async (taskId) => {
				setTaskActionError(null);
				setCancellingTaskId(taskId);
				try {
					await cancelTask(taskId);
					if (!mountedRef.current) return;
					setTasksRefreshToken((value) => value + 1);
				} catch (error) {
					if (!mountedRef.current) return;
					setTaskActionError(error);
				} finally {
					if (mountedRef.current) setCancellingTaskId(null);
				}
			}, []);
			const handleRetryWorker = (0, react.useCallback)(async () => {
				setTaskActionError(null);
				setRetryingWorker(true);
				try {
					const next = await retryTasksWorker();
					if (!mountedRef.current) return;
					applyTasksStatus(next);
					setTasksRefreshToken((value) => value + 1);
				} catch (error) {
					if (!mountedRef.current) return;
					setTaskActionError(error);
				} finally {
					if (mountedRef.current) setRetryingWorker(false);
				}
			}, [applyTasksStatus]);
			const dismissFailedTask = (0, react.useCallback)((taskId) => {
				dismissedFailedTaskIdsRef.current.add(taskId);
				setFailedTaskNotices((prev) => {
					const next = prev.filter((task) => task.taskId !== taskId);
					failedTaskNoticesRef.current = next;
					return next;
				});
			}, []);
			const clearFocusedWorkspace = (0, react.useCallback)(() => {
				setFocusedWorkspace(null);
			}, [setFocusedWorkspace]);
			const navigation = (0, react.useSyncExternalStore)((0, react.useCallback)((listener) => navigationStore?.subscribe(listener) ?? (() => {}), [navigationStore]), (0, react.useCallback)(() => navigationStore?.getSnapshot() ?? null, [navigationStore]));
			(0, react.useEffect)(() => {
				if (navigation === null) return;
				setTab(navigation.tab);
				setFocusedWorkspace(navigation.workspaceId ?? null);
				navigationStore?.clear();
			}, [
				navigation,
				navigationStore,
				setTab,
				setFocusedWorkspace
			]);
			const safeActiveTab = TAB_KEYS.includes(activeTab) ? activeTab : "upgrade";
			(0, react.useEffect)(() => {
				if (safeActiveTab === "upgrade" || status !== null) return;
				let cancelled = false;
				getStatus().then((nextStatus) => {
					if (!cancelled) setStatus(nextStatus);
				}).catch(() => {});
				return () => {
					cancelled = true;
				};
			}, [safeActiveTab, status]);
			const handleUpgradeSettled = (0, react.useCallback)(() => {
				setOldGenToken((value) => value + 1);
			}, []);
			const tabs = (0, react.useMemo)(() => TAB_KEYS.map((tab) => ({
				id: tab,
				label: translate(`tabs.${tab}`)
			})), [translate]);
			const allHeaderTasks = (0, react.useMemo)(() => tasksStatus === null ? [] : [...tasksStatus.activeTasks, ...tasksStatus.queuedTasks], [tasksStatus]);
			const headerAlerts = tasksStatus?.alerts ?? [];
			const primaryHeaderTask = allHeaderTasks[0] ?? null;
			const remainingHeaderTasks = allHeaderTasks.slice(1);
			const activeAttachmentScanTask = (0, react.useMemo)(() => allHeaderTasks.find((task) => task.domain === "attachments" && task.kind === "attachments_scan") ?? null, [allHeaderTasks]);
			const activeOldGenScanTask = (0, react.useMemo)(() => allHeaderTasks.find((task) => task.domain === "oldGenerations" && task.kind === "oldgen_scan") ?? null, [allHeaderTasks]);
			const searchDbStats = tasksStatus?.searchDbStats ?? null;
			const totalFootprintBytes = upgradeSummary.totalBytes + oldGenReclaimableBytes + archiveSummary.totalBytes + attachmentReclaimableBytes + (searchDbStats?.dbSizeBytes ?? searchSummary.dbSizeBytes);
			const totalReclaimableBytes = oldGenReclaimableBytes + archiveSummary.reclaimableBytes + attachmentReclaimableBytes + (searchDbStats?.reclaimableBytes ?? searchSummary.reclaimableBytes);
			const runningTaskLabel = (0, react.useMemo)(() => {
				if (tasksStatus !== null) {
					if (primaryHeaderTask === null) return null;
					const headline = taskHeadlineOf(primaryHeaderTask, translate);
					if (allHeaderTasks.length === 1) return headline;
					return translate("tasks.summary.running", {
						count: allHeaderTasks.length,
						task: headline
					});
				}
				return upgradeSummary.runningTask ?? searchSummary.activeTask;
			}, [
				tasksStatus,
				primaryHeaderTask,
				allHeaderTasks,
				translate,
				upgradeSummary.runningTask,
				searchSummary.activeTask
			]);
			const showHeaderTasks = headerAlerts.length > 0 || primaryHeaderTask !== null || failedTaskNotices.length > 0 || taskActionError !== null;
			const renderHeaderTaskCard = (task) => {
				const title = taskTitleOf(task, translate);
				const domainLabel = localizedOr(translate, `tasks.domain.${task.domain}`, task.domain);
				const phaseLabel = localizedOr(translate, `tasks.phase.${task.phase}`, task.phase);
				const stageRaw = task.stage ?? "";
				const stageLabel = stageRaw !== "" ? localizedOr(translate, `tasks.stage.${stageRaw}`, stageRaw) : phaseLabel;
				const scope = task.scopeLabel ?? "";
				const detailParts = [stageLabel];
				if (scope !== "" && scope !== stageLabel) detailParts.push(scope);
				const indeterminate = task.indeterminate === true || task.phase === "running" && task.total <= 0;
				const progressText = task.phase === "queued" ? phaseLabel : indeterminate ? translate("tasks.summary.indeterminate") : void 0;
				const tab = DOMAIN_TAB[task.domain];
				const showJump = tab !== null && tab !== safeActiveTab;
				const terminal = task.phase === "completed" || task.phase === "cancelled" || task.phase === "failed";
				const cancelling = cancellingTaskId === task.taskId || task.phase === "cancelling";
				return (0, react_jsx_runtime.jsx)(TaskCard, {
					className: "dsm-task-card--compact",
					title,
					badge: (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0, react_jsx_runtime.jsx)(Badge, {
						variant: "outline",
						className: "dsm-task-domain",
						children: domainLabel
					}), (0, react_jsx_runtime.jsx)(Badge, {
						variant: taskPhaseBadgeVariant(task.phase),
						dot: taskPhaseDot(task.phase),
						children: phaseLabel
					})] }),
					processed: task.completed,
					total: task.total,
					indeterminate,
					progressText,
					currentItem: detailParts.join(" · "),
					status: taskPhaseStatus(task.phase),
					onCancel: task.cancellable && !terminal ? () => {
						handleCancelHeaderTask(task.taskId);
					} : void 0,
					cancelling,
					cancelLabel: translate("search.tasks.cancel"),
					actions: showJump && tab !== null ? (0, react_jsx_runtime.jsx)(Button, {
						variant: "ghost",
						size: "sm",
						className: "dsm-task-jump",
						onClick: () => {
							setTab(tab);
						},
						children: translate("tasks.jumpToTab")
					}) : void 0,
					progressAriaLabel: title,
					regionAriaLabel: title
				}, task.taskId);
			};
			return (0, react_jsx_runtime.jsx)(PortalProvider, {
				useDocumentPortal,
				children: (0, react_jsx_runtime.jsx)("main", {
					className: embedded ? "dsm-page dsm-page--embedded" : "dsm-page",
					"data-dsm-settings-root": embedded ? "" : void 0,
					children: (0, react_jsx_runtime.jsx)("div", {
						className: "dsm-scroll",
						children: (0, react_jsx_runtime.jsxs)("div", {
							className: "dsm-container",
							children: [
								(0, react_jsx_runtime.jsxs)("header", {
									className: embedded ? "dsm-page-head dsm-page-head--embedded" : "dsm-page-head",
									children: [(0, react_jsx_runtime.jsxs)("div", {
										className: "dsm-page-heading",
										children: [!embedded ? (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0, react_jsx_runtime.jsx)("h1", {
											className: "dsm-page-title",
											children: translate("panel.title")
										}), (0, react_jsx_runtime.jsx)("p", {
											className: "dsm-page-subtitle",
											children: translate("panel.subtitle")
										})] }) : null, (0, react_jsx_runtime.jsxs)("div", {
											className: "dsm-global-summary dsm-num",
											children: [
												(0, react_jsx_runtime.jsx)("span", {
													className: "dsm-summary-item",
													children: translate("panel.summary.totalSize", { bytes: formatBytes(totalFootprintBytes) })
												}),
												(0, react_jsx_runtime.jsx)("span", {
													className: "dsm-summary-sep",
													"aria-hidden": "true",
													children: "·"
												}),
												(0, react_jsx_runtime.jsx)("span", {
													className: "dsm-summary-item",
													children: translate("panel.summary.reclaimable", { bytes: formatBytes(totalReclaimableBytes) })
												}),
												(0, react_jsx_runtime.jsx)("span", {
													className: "dsm-summary-sep",
													"aria-hidden": "true",
													children: "·"
												}),
												(0, react_jsx_runtime.jsx)("span", {
													className: "dsm-summary-item",
													children: runningTaskLabel !== null ? translate("panel.summary.runningTask", { task: runningTaskLabel }) : translate("panel.summary.idleTask")
												})
											]
										})]
									}), (0, react_jsx_runtime.jsxs)("div", {
										className: "dsm-page-actions",
										children: [status !== null ? (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0, react_jsx_runtime.jsxs)(Badge, {
											variant: status.backend === "jsonl" ? "neutral" : "warn",
											title: translate("status.backend"),
											children: [
												translate("status.backend"),
												":",
												" ",
												status.backend === "jsonl" ? translate("status.backend.jsonl") : translate("status.backend.unsupported")
											]
										}), (0, react_jsx_runtime.jsx)(Badge, {
											variant: "outline",
											className: "dsm-num",
											children: translate("panel.version", { version: status.version })
										})] }) : null, (0, react_jsx_runtime.jsx)(Button, {
											variant: "secondary",
											size: "sm",
											icon: (0, react_jsx_runtime.jsx)(IconRefresh, {}),
											onClick: refreshAll,
											children: translate("panel.refresh")
										})]
									})]
								}),
								showHeaderTasks ? (0, react_jsx_runtime.jsxs)("div", {
									className: "dsm-page-tasks",
									children: [
										headerAlerts.map((alert) => (0, react_jsx_runtime.jsx)(Banner, {
											variant: alert.severity === "error" ? "error" : "warn",
											title: translate(`tasks.alert.${alert.severity}`),
											description: alert.message,
											actions: alert.retryable === true ? (0, react_jsx_runtime.jsx)(Button, {
												variant: "secondary",
												size: "sm",
												icon: (0, react_jsx_runtime.jsx)(IconRefresh, {}),
												loading: retryingWorker,
												onClick: () => {
													handleRetryWorker();
												},
												children: translate("tasks.retry")
											}) : void 0
										}, alert.id)),
										failedTaskNotices.map((task) => {
											const taskTitle = taskTitleOf(task, translate);
											const tab = DOMAIN_TAB[task.domain];
											const errorText = task.error !== void 0 && task.error !== null && task.error !== "" ? task.error : translate("tasks.failed.unknownError");
											return (0, react_jsx_runtime.jsx)(Banner, {
												variant: "error",
												title: translate("tasks.failed.title", { task: taskTitle }),
												description: errorText,
												actions: (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [tab !== null && tab !== safeActiveTab ? (0, react_jsx_runtime.jsx)(Button, {
													variant: "secondary",
													size: "sm",
													className: "dsm-task-jump",
													onClick: () => {
														setTab(tab);
													},
													children: translate("tasks.jumpToTab")
												}) : null, (0, react_jsx_runtime.jsx)(Button, {
													variant: "ghost",
													size: "sm",
													className: "dsm-task-dismiss",
													onClick: () => {
														dismissFailedTask(task.taskId);
													},
													children: translate("tasks.dismiss")
												})] })
											}, `failed-${task.taskId}`);
										}),
										primaryHeaderTask !== null ? renderHeaderTaskCard(primaryHeaderTask) : null,
										remainingHeaderTasks.length > 0 ? (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0, react_jsx_runtime.jsxs)("button", {
											type: "button",
											className: "dsm-task-fold",
											"aria-expanded": headerTasksExpanded,
											onClick: () => {
												setHeaderTasksExpanded((value) => !value);
											},
											children: [(0, react_jsx_runtime.jsx)("span", { children: headerTasksExpanded ? translate("tasks.fold.less", { count: remainingHeaderTasks.length }) : translate("tasks.fold.more", { count: remainingHeaderTasks.length }) }), headerTasksExpanded ? (0, react_jsx_runtime.jsx)(IconChevronUp, { size: 14 }) : (0, react_jsx_runtime.jsx)(IconChevronDown, { size: 14 })]
										}), headerTasksExpanded ? (0, react_jsx_runtime.jsx)("div", {
											className: "dsm-task-fold-list",
											children: remainingHeaderTasks.map((task) => renderHeaderTaskCard(task))
										}) : null] }) : null,
										taskActionError !== null ? (0, react_jsx_runtime.jsx)(Banner, {
											variant: "error",
											title: translate("tasks.actionError", { message: errorMessage(taskActionError, translate) })
										}) : null
									]
								}) : null,
								status?.backend === "unsupported" ? (0, react_jsx_runtime.jsx)(Banner, {
									variant: "warn",
									title: translate("status.unsupported.title"),
									description: translate("status.unsupported.writeDisabled")
								}) : null,
								(0, react_jsx_runtime.jsx)(Tabs, {
									tabs,
									activeTab: safeActiveTab,
									onChange: setTab,
									ariaLabel: translate("tabs.label"),
									baseId
								}),
								(0, react_jsx_runtime.jsxs)("div", {
									role: "tabpanel",
									id: `${baseId}-panel-${safeActiveTab}`,
									"aria-labelledby": `${baseId}-tab-${safeActiveTab}`,
									children: [
										safeActiveTab === "upgrade" ? (0, react_jsx_runtime.jsx)("div", {
											className: "dsm-stack",
											children: (0, react_jsx_runtime.jsx)(UpgradeSection, {
												t: translate,
												refreshToken: upgradeToken,
												onStatus: setStatus,
												onUpgradeSettled: handleUpgradeSettled,
												notify,
												onSummaryChange: setUpgradeSummary,
												onTasksActivity: handleTasksActivity
											})
										}) : null,
										safeActiveTab === "oldGenerations" ? (0, react_jsx_runtime.jsx)("div", {
											className: "dsm-stack",
											children: (0, react_jsx_runtime.jsx)(OldGenerationsSection, {
												t: translate,
												refreshToken: oldGenToken,
												writeDisabled: status?.backend === "unsupported",
												notify,
												onReclaimableChange: setOldGenReclaimableBytes,
												onTasksActivity: handleTasksActivity,
												activeScanTask: activeOldGenScanTask
											})
										}) : null,
										safeActiveTab === "archive" ? (0, react_jsx_runtime.jsx)("div", {
											className: "dsm-stack",
											children: (0, react_jsx_runtime.jsx)(ArchiveDeleteSection, {
												t: translate,
												refreshToken: archiveToken,
												writeDisabled: status?.backend === "unsupported",
												refreshHostSessions,
												notify,
												onSummaryChange: setArchiveSummary,
												onTasksActivity: handleTasksActivity
											})
										}) : null,
										safeActiveTab === "attachments" ? (0, react_jsx_runtime.jsx)("div", {
											className: "dsm-stack",
											children: (0, react_jsx_runtime.jsx)(AttachmentsSection, {
												t: translate,
												refreshToken: attachmentsToken,
												notify,
												onReclaimableChange: setAttachmentReclaimableBytes,
												onTasksActivity: handleTasksActivity,
												activeScanTask: activeAttachmentScanTask
											})
										}) : null,
										safeActiveTab === "search" ? (0, react_jsx_runtime.jsx)("div", {
											className: "dsm-stack",
											children: (0, react_jsx_runtime.jsx)(SearchSection, {
												t: translate,
												refreshToken: searchToken,
												focusedWorkspaceId,
												onClearFocus: clearFocusedWorkspace,
												openHostSession,
												notify,
												onIndexSummaryChange: setSearchSummary,
												onTasksActivity: handleTasksActivity
											})
										}) : null
									]
								})
							]
						})
					})
				})
			});
		}
		/** Adapter that reads tab state from the host-injected store. */
		function StoreBackedSessionManagerPage({ useStore, actions, ...rest }) {
			const activeTab = useStore((state) => state.tab);
			const focusedWorkspaceId = useStore((state) => state.focusedWorkspaceId);
			return (0, react_jsx_runtime.jsx)(SessionManagerPageView, {
				...rest,
				activeTab,
				focusedWorkspaceId,
				setTab: actions.setTab,
				setFocusedWorkspace: actions.setFocusedWorkspace
			});
		}
		/** Standalone fallback used when no host store is injected (tests, previews). */
		function LocalBackedSessionManagerPage(props) {
			const [state, setState] = (0, react.useState)({
				tab: "upgrade",
				focusedWorkspaceId: null
			});
			const setTab = (0, react.useCallback)((tab) => {
				setState((prev) => ({
					...prev,
					tab
				}));
			}, []);
			const setFocusedWorkspace = (0, react.useCallback)((workspaceId) => {
				setState((prev) => ({
					...prev,
					focusedWorkspaceId: workspaceId
				}));
			}, []);
			return (0, react_jsx_runtime.jsx)(SessionManagerPageView, {
				...props,
				activeTab: state.tab,
				focusedWorkspaceId: state.focusedWorkspaceId,
				setTab,
				setFocusedWorkspace
			});
		}
		/**
		* Unified Session Manager page rendered inside the `plugins.bundle.config` slot.
		*
		* Uses the slot-bound store (`dsh.session-manager.tab.v1`) when provided by
		* the host renderer and falls back to local component state in standalone tests.
		*/
		function SessionManagerPage(props) {
			if (props.useStore !== void 0 && props.actions !== void 0) return (0, react_jsx_runtime.jsx)(StoreBackedSessionManagerPage, {
				...props,
				useStore: props.useStore,
				actions: props.actions
			});
			return (0, react_jsx_runtime.jsx)(LocalBackedSessionManagerPage, { ...props });
		}
		// lib/types/client/panel/SessionToolPanelSection.js
		const CROSS_MODES = [
			"inherit",
			"enabled",
			"disabled"
		];
		/**
		* Standalone session-panel section for the per-session cross-workspace search
		* override. Returns `null` while loading, on failure, and whenever the host
		* reports `externalHostLinked: true` so an external plugin owns the only
		* entry (the host panel hides a section whose body renders nothing).
		*/
		function SessionToolPanelSection({ sessionId, t }) {
			const translate = toTranslator(t);
			const selectId = (0, react.useId)();
			const mountedRef = (0, react.useRef)(true);
			const requestSeqRef = (0, react.useRef)(0);
			const savingRef = (0, react.useRef)(false);
			const [policy, setPolicy] = (0, react.useState)(null);
			const [saving, setSaving] = (0, react.useState)(false);
			const [saveError, setSaveError] = (0, react.useState)(null);
			(0, react.useEffect)(() => {
				mountedRef.current = true;
				return () => {
					mountedRef.current = false;
				};
			}, []);
			(0, react.useEffect)(() => {
				const seq = requestSeqRef.current + 1;
				requestSeqRef.current = seq;
				setPolicy(null);
				setSaveError(null);
				if (sessionId === "") return;
				(async () => {
					try {
						const next = await getSessionToolPolicy(sessionId);
						if (!mountedRef.current || seq !== requestSeqRef.current) return;
						setPolicy(next);
					} catch {
						if (!mountedRef.current || seq !== requestSeqRef.current) return;
						setPolicy(null);
					}
				})();
			}, [sessionId]);
			const saveMode = (0, react.useCallback)(async (mode) => {
				if (savingRef.current) return;
				savingRef.current = true;
				setSaving(true);
				setSaveError(null);
				try {
					const next = await updateSessionToolPolicy({
						sessionId,
						crossWorkspaceMode: mode
					});
					if (!mountedRef.current) return;
					setPolicy(next);
				} catch (error) {
					if (!mountedRef.current) return;
					setSaveError(error);
				} finally {
					savingRef.current = false;
					if (mountedRef.current) setSaving(false);
				}
			}, [sessionId]);
			if (policy === null || policy.sessionId !== sessionId || policy.externalHostLinked) return null;
			const { effective } = policy;
			const onlyCurrentSession = !effective.baseToolsVisible && effective.currentSessionOnlyMode;
			let summaryKey = "search.sessionPanel.effective.baseOnly";
			if (onlyCurrentSession) summaryKey = "search.sessionPanel.effective.currentSessionOnly";
			else if (!effective.baseToolsVisible) summaryKey = "search.sessionPanel.effective.hidden";
			else if (effective.crossWorkspaceToolVisible) summaryKey = "search.sessionPanel.effective.crossEnabled";
			return (0, react_jsx_runtime.jsxs)("div", {
				className: "dsm-session-tool",
				role: "group",
				"aria-label": translate("search.sessionPanel.title"),
				children: [
					(0, react_jsx_runtime.jsxs)("div", {
						className: "dsm-session-tool-row",
						children: [(0, react_jsx_runtime.jsx)("label", {
							className: "dsm-session-tool-label",
							htmlFor: selectId,
							children: translate("search.sessionPanel.crossMode.label")
						}), (0, react_jsx_runtime.jsx)("select", {
							id: selectId,
							className: "dsm-select dsm-session-tool-select",
							value: policy.session.crossWorkspaceMode,
							disabled: saving || onlyCurrentSession,
							title: onlyCurrentSession ? translate("search.sessionPanel.crossMode.unavailable") : void 0,
							onChange: (event) => {
								saveMode(event.target.value);
							},
							children: CROSS_MODES.map((mode) => (0, react_jsx_runtime.jsx)("option", {
								value: mode,
								children: translate(`search.sessionPanel.crossMode.${mode}`)
							}, mode))
						})]
					}),
					(0, react_jsx_runtime.jsx)("p", {
						className: "dsm-session-tool-summary",
						children: translate(summaryKey)
					}),
					!effective.workspaceSearchIndexed && effective.baseToolsVisible ? (0, react_jsx_runtime.jsx)("p", {
						className: "dsm-session-tool-summary",
						children: translate("search.sessionPanel.effective.notIndexed")
					}) : null,
					saveError !== null ? (0, react_jsx_runtime.jsx)(Banner, {
						variant: "error",
						title: translate("search.sessionPanel.saveError", { message: errorMessage(saveError, translate) })
					}) : null
				]
			});
		}
		// lib/types/client/panel/navigation-store.js
		/**
		* Lightweight navigation bus shared between the client plugin entry and the
		* Session Manager page.
		*
		* A workspace context-menu action asks the page to jump to the `search` tab and
		* focus one workspace. The page consumes the pending request and clears it so
		* the same request is not applied again on later renders.
		*/
		/**
		* Create one plugin-scoped navigation store.
		*
		* A factory rather than a module singleton keeps navigation state isolated per
		* plugin instance and per test.
		*/
		function createNavigationStore() {
			let snapshot = null;
			const listeners = /* @__PURE__ */ new Set();
			const emit = () => {
				for (const listener of [...listeners]) listener();
			};
			return {
				getSnapshot: () => snapshot,
				subscribe(listener) {
					listeners.add(listener);
					return () => {
						listeners.delete(listener);
					};
				},
				requestNavigation(request) {
					snapshot = request.workspaceId === void 0 ? { tab: request.tab } : {
						tab: request.tab,
						workspaceId: request.workspaceId
					};
					emit();
				},
				clear() {
					if (snapshot === null) return;
					snapshot = null;
					emit();
				}
			};
		}
		// lib/types/client/panel/ui-store.js
		/**
		* Create the persisted page store. The selected tab survives reloads under
		* `dsh.session-manager.tab.v1`; the focused workspace is intentionally not
		* persisted because it is a one-shot navigation handoff.
		*/
		function createSessionManagerUiStore() {
			return (0, _deepseek_ai_dsh_client_store.defineStore)({
				persist: "dsh.session-manager.tab.v1",
				init: () => ({
					tab: "upgrade",
					focusedWorkspaceId: null
				}),
				actions: {
					setTab: (draft, tab) => {
						draft.tab = tab;
					},
					setFocusedWorkspace: (draft, workspaceId) => {
						draft.focusedWorkspaceId = workspaceId;
					}
				}
			});
		}
		const CSS = [
			`
[hidden] {
  display: none !important;
}

.dsm-page,
.dsm-page *,
.dsm-page *::before,
.dsm-page *::after,
.dsm-modal-root,
.dsm-modal-root *,
.dsm-modal-root *::before,
.dsm-modal-root *::after {
  box-sizing: border-box;
}

.dsm-num {
  font-variant-numeric: tabular-nums;
}

.dsm-mono {
  font-family: var(--ds-font-family-code);
}

.dsm-sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  border: 0;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}

.dsm-page {
  --dsm-page-inset: clamp(24px, 4vw, 48px);
  --dsm-page-top-inset: calc(28px + var(--dsh-frame-top-clearance, 0px));
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-family: var(--dsw-font-family, inherit);
  font-size: 14px;
  font-weight: 400;
  line-height: 20px;
}

.dsm-scroll {
  flex: 1;
  min-height: 0;
  overflow-x: hidden;
  overflow-y: auto;
  scrollbar-gutter: stable;
  padding: var(--dsm-page-top-inset) var(--dsm-page-inset) 48px;
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}

.dsm-container {
  display: flex;
  flex-direction: column;
  gap: 24px;
  width: 100%;
  max-width: 960px;
  margin: 0 auto;
  min-width: 0;
}

.dsm-page-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px 16px;
}

.dsm-page-heading {
  flex: 1 1 320px;
  min-width: 0;
}

.dsm-page-title {
  margin: 0;
  font-size: 20px;
  font-weight: 500;
  line-height: 28px;
  color: var(--dsw-alias-label-primary);
}

.dsm-page-subtitle {
  margin: 4px 0 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-global-summary {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 12px;
  margin-top: 8px;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-tertiary);
}

.dsm-summary-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.dsm-summary-item strong {
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
  font-variant-numeric: tabular-nums;
}

.dsm-summary-sep {
  color: var(--dsw-alias-border-l4);
  user-select: none;
}

.dsm-page-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
}

.dsm-page-tasks {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}

.dsm-stack {
  display: flex;
  flex-direction: column;
  gap: 32px;
  min-width: 0;
}

.dsm-section {
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-width: 0;
}

.dsm-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
}

.dsm-toolbar-left {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.dsm-toolbar-right {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.dsm-page--embedded {
  --dsm-page-inset: 0px;
  --dsm-page-top-inset: 0px;
  height: auto;
  overflow: visible;
  background: transparent;
}

.dsm-page--embedded .dsm-scroll {
  overflow: visible;
  padding: 0;
  scrollbar-gutter: auto;
}

.dsm-page--embedded .dsm-container {
  max-width: none;
  gap: 20px;
}

.dsm-page-head--embedded {
  align-items: center;
}

.dsm-page-head--embedded .dsm-global-summary {
  margin-top: 0;
}


@media (max-width: 767px) {
  .dsm-page {
    --dsm-page-inset: 20px;
    --dsm-page-top-inset: calc(20px + var(--dsh-frame-top-clearance, 0px));
  }
}
`,
			tabsStyles,
			buttonStyles,
			iconButtonStyles,
			badgeStyles,
			checkboxStyles,
			filterChipStyles,
			sectionHeaderStyles,
			metricsStripStyles,
			progressBarStyles,
			searchInputStyles,
			sortSelectStyles,
			batchBarStyles,
			listRowStyles,
			bannerStyles,
			emptyStateStyles,
			skeletonStyles,
			modalStyles,
			confirmDialogStyles,
			`
/* ---------- Shared select control (28px height, hairline border) ---------- */
.dsm-select {
  height: 28px;
  max-width: 260px;
  padding: 0 8px;
  border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 12px;
  line-height: 18px;
  cursor: pointer;
}

.dsm-select:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}

.dsm-select:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

/* ---------- Upgrade job outcomes ---------- */
.dsm-outcome-counts {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.dsm-outcome-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: clamp(160px, 28vh, 280px);
  margin: 8px 0 0;
  padding: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
  list-style: none;
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}

.dsm-outcome-row {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px 12px;
  padding: 6px 8px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-1);
  font-size: 12px;
  line-height: 18px;
}

.dsm-outcome-id {
  font-family: var(--ds-font-family-code);
  color: var(--dsw-alias-label-secondary);
}

.dsm-outcome-message {
  color: var(--dsw-alias-label-secondary);
  overflow-wrap: anywhere;
}

.dsm-outcome-path {
  font-family: var(--ds-font-family-code);
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  overflow-wrap: anywhere;
}

/* ---------- Archive cleanup & L1 cascade/blockers ---------- */
.dsm-result-domains {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.dsm-blocker-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 16px;
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 28%, transparent);
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-interactive-bg-hover-danger);
}

.dsm-blocker-header {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}

.dsm-blocker-title {
  font-size: 13px;
  font-weight: 500;
  line-height: 20px;
  color: var(--dsw-alias-state-error-primary);
}

.dsm-blocker-body {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-blocker-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: clamp(120px, 22vh, 200px);
  margin: 0;
  padding: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  list-style: none;
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}

.dsm-blocker-item {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 8px;
  padding: 6px 8px;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-1);
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-blocker-session {
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}

.dsm-blocker-detail {
  flex: 1 1 100%;
  overflow-wrap: anywhere;
}

.dsm-delete-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.dsm-delete-section-title {
  margin: 0;
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}

.dsm-delete-section-body {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-rewind-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.dsm-rewind-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
}

.dsm-rewind-card[data-decided='false'] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 45%, transparent);
}

.dsm-rewind-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.dsm-rewind-title {
  flex: 1 1 140px;
  min-width: 0;
  overflow: hidden;
  font-size: 13px;
  font-weight: 500;
  line-height: 20px;
  color: var(--dsw-alias-label-primary);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dsm-rewind-options {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}

.dsm-radio-option {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 12px;
  border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-2);
  cursor: pointer;
  transition: border-color var(--ds-transition-duration-fast) var(--ds-ease-in-out),
    background-color var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}

@media (hover: hover) {
  .dsm-radio-option:hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}

.dsm-radio-option[data-checked='true'] {
  border-color: var(--dsw-alias-state-business-primary);
  background: var(--dsw-alias-bg-multi-select);
}

.dsm-radio-option input {
  margin: 4px 0 0;
  accent-color: var(--dsw-alias-button-primary-fill);
  cursor: pointer;
}

.dsm-radio-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.dsm-radio-label {
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
  color: var(--dsw-alias-label-primary);
}

.dsm-radio-hint {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  overflow-wrap: anywhere;
}

.dsm-inline-warning {
  padding: 6px 8px;
  border-radius: var(--dsw-radius-sm);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent);
  color: color-mix(in srgb, var(--dsw-alias-state-warn-label) 45%, var(--dsw-alias-label-primary));
  font-size: 12px;
  line-height: 18px;
}

.dsm-schedule-group {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.dsm-schedule-group-title {
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-schedule-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.dsm-schedule-card {
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
}

.dsm-schedule-card[data-required='true'][data-checked='false'] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 45%, transparent);
}

.dsm-schedule-card[data-checked='true'] {
  border-color: var(--dsw-alias-state-business-primary);
  background: var(--dsw-alias-bg-multi-select);
}

.dsm-schedule-label {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 12px;
  cursor: pointer;
}

.dsm-schedule-main {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.dsm-schedule-title {
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}

.dsm-schedule-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
}

/* ---------- Attachment cleanup ---------- */
.dsm-att-grace {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-att-thumb {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  padding: 0;
  overflow: hidden;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  font-family: inherit;
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
}

.dsm-att-thumb--sm {
  width: 32px;
  height: 32px;
  border-radius: var(--dsw-radius-sm);
}

button.dsm-att-thumb {
  cursor: pointer;
}

@media (hover: hover) {
  button.dsm-att-thumb:hover {
    border-color: var(--dsw-alias-state-business-primary);
  }
}

button.dsm-att-thumb:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}

.dsm-att-thumb-img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.dsm-att-row-main {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}

.dsm-att-protected {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 16px;
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary) 28%, transparent);
  border-radius: var(--dsw-radius-lg);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 8%, transparent);
}

.dsm-att-protected-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.dsm-att-protected-summary {
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: color-mix(in srgb, var(--dsw-alias-state-warn-label) 45%, var(--dsw-alias-label-primary));
}

.dsm-att-protected-note {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-att-protected-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0;
  padding: 8px 0 0;
  border-top: 0.5px solid var(--dsw-alias-border-l3);
  list-style: none;
}

.dsm-att-protected-item {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 32px;
  min-width: 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-att-protected-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  color: var(--dsw-alias-label-primary);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dsm-att-ack {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 12px;
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 26%, transparent);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-interactive-bg-hover-danger);
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  line-height: 18px;
  cursor: pointer;
}

.dsm-att-unreadable-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px 16px;
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 26%, transparent);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-interactive-bg-hover-danger);
}

.dsm-att-unreadable-title {
  font-size: 12px;
  line-height: 18px;
  font-weight: 500;
  color: var(--dsw-alias-state-error-primary);
}

/* ---------- Search & index ---------- */
.dsm-search-form {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.dsm-search-query-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.dsm-search-query-input {
  flex: 1 1 320px;
  width: auto;
}

.dsm-search-filters {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
}

.dsm-search-field {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-search-topn-select {
  min-width: 64px;
}

.dsm-search-chips {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.dsm-syntax-help {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 16px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-layer-1);
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-syntax-help-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px 16px;
}

.dsm-syntax-help-item {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}

.dsm-syntax-code {
  font-family: var(--ds-font-family-code);
  font-size: 12px;
  line-height: 18px;
  padding: 0 4px;
  border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  white-space: nowrap;
}

.dsm-syntax-error {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-state-error-primary);
}

.dsm-syntax-error-link {
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-state-business-primary);
  font: inherit;
  font-weight: 500;
  cursor: pointer;
  text-decoration: underline;
}

.dsm-syntax-error-link:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}

.dsm-search-summary {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-search-mark {
  padding: 0 2px;
  border-radius: var(--dsw-radius-xs);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 28%, transparent);
  color: inherit;
}

.dsm-search-hit {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.dsm-search-hit-snippet {
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.dsm-search-hit-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px 12px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}

.dsm-search-hit-matches {
  display: flex;
  flex-direction: column;
  margin: 0;
  padding: 0;
  list-style: none;
}

.dsm-search-hit-match {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  padding: 6px 0;
}

.dsm-search-hit-match:first-child {
  padding-top: 2px;
}

.dsm-search-hit-match:last-child {
  padding-bottom: 0;
}

.dsm-search-hit-match + .dsm-search-hit-match {
  border-top: 0.5px solid var(--dsw-alias-border-l3);
}

.dsm-search-hit-match .dsm-search-hit-meta {
  gap: 2px 8px;
}

.dsm-search-hit-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.dsm-search-hit-seq {
  font-family: var(--ds-font-family-code);
  font-size: 12px;
  line-height: 18px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary);
}

.dsm-search-hit-time {
  font-size: 12px;
  line-height: 18px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-tertiary);
  text-align: right;
  white-space: nowrap;
}

.dsm-search-ws-item {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
}

.dsm-search-ws-item[data-selected='true'],
.dsm-search-ws-item.dsm-search-ws-focused {
  background: var(--dsw-alias-bg-multi-select);
}

.dsm-search-ws-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 8px;
  min-width: 0;
}

.dsm-search-ws-head-main {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  min-width: 0;
  flex: 1;
}

.dsm-search-ws-name {
  font-size: 14px;
  font-weight: 500;
  line-height: 20px;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}

.dsm-search-ws-path {
  min-width: 0;
  overflow: hidden;
  font-family: var(--ds-font-family-code);
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dsm-search-ws-desc {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}

.dsm-search-ws-badges {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  margin-left: auto;
}

.dsm-search-ws-stats {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px 8px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-search-ws-error {
  padding: 6px 8px;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-interactive-bg-hover-danger);
  color: var(--dsw-alias-state-error-primary);
  font-size: 12px;
  line-height: 18px;
  overflow-wrap: anywhere;
}

.dsm-search-ws-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 8px;
}

.dsm-search-ws-options {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 12px;
}

.dsm-search-ws-option {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}

.dsm-search-ws-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-left: auto;
}

.dsm-search-load-more {
  align-self: flex-start;
}

/* ---------- Model search tools management ---------- */
.dsm-tools-controls {
  display: flex;
  flex-direction: column;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-layer-1);
  overflow: hidden;
}

.dsm-tools-control {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 12px 16px;
}

.dsm-tools-control + .dsm-tools-control {
  border-top: 0.5px solid var(--dsw-alias-border-l3);
}

.dsm-tools-control-body {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1 1 auto;
}

.dsm-tools-control-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 8px;
}

.dsm-tools-control-title {
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
}

.dsm-tools-control-desc {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-tools-control-hint {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}

.dsm-tools-exposure {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-layer-1);
  overflow: hidden;
}

.dsm-tools-exposure-cell {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  padding: 8px 12px;
}

.dsm-tools-exposure-cell + .dsm-tools-exposure-cell {
  border-left: 0.5px solid var(--dsw-alias-border-l3);
}

.dsm-tools-exposure-label {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}

.dsm-tools-exposure-value {
  font-size: 14px;
  font-weight: 500;
  line-height: 20px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary);
}

.dsm-search-ws-field {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-search-ws-field .dsm-select {
  max-width: 140px;
}

/* ---------- Header background task center ---------- */
.dsm-task-card--compact {
  gap: 8px;
  padding: 8px 12px;
}

.dsm-task-domain {
  flex: none;
  font-variant-numeric: tabular-nums;
}

.dsm-task-jump {
  flex: none;
}

.dsm-task-dismiss {
  flex: none;
  color: var(--dsw-alias-label-tertiary);
}

.dsm-task-fold {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  min-height: 28px;
  padding: 4px 12px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary);
  font-family: inherit;
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
  text-align: left;
  cursor: pointer;
  transition: background-color var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}

.dsm-task-fold span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.dsm-task-fold svg {
  flex: none;
}

@media (hover: hover) {
  .dsm-task-fold:hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}

.dsm-task-fold:focus-visible {
  outline: var(--dsw-focus-ring-width) solid
    var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}

.dsm-task-fold-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

/* ---------- Standalone session panel tool section ---------- */
.dsm-session-tool {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.dsm-session-tool-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.dsm-session-tool-label {
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-session-tool-select {
  max-width: 180px;
}

.dsm-session-tool-summary {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}

@media (max-width: 767px) {
  .dsm-rewind-options,
  .dsm-syntax-help-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  .dsm-search-query-row {
    flex-direction: column;
    align-items: stretch;
  }
  .dsm-tools-exposure {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .dsm-tools-exposure-cell + .dsm-tools-exposure-cell {
    border-left: 0;
  }
  .dsm-tools-exposure-cell:nth-child(even) {
    border-left: 0.5px solid var(--dsw-alias-border-l3);
  }
  .dsm-tools-exposure-cell:nth-child(n + 3) {
    border-top: 0.5px solid var(--dsw-alias-border-l3);
  }
}

@media (prefers-reduced-motion: reduce) {
  .dsm-radio-option {
    transition: none;
  }
}
`,
			rollbackActionStyles,
			rollbackModalStyles
		].join("\n");
		// lib/types/client/index.js
		/**
		* Client half entry (`dsh-session-manager/client`).
		*
		* Contributes the unified Session Manager page to the Plugin Manager detail
		* page (`plugins.bundle.config`), the archive-delete and rollback overlays to
		* `shell.overlay`, the session-panel search tool section, the user-message
		* rollback action, the archived-session and workspace context-menu entries,
		* its bilingual dictionaries, and the scoped stylesheet. Everything is installed
		* through `ctx.effect` (or the injected child fiber), so plugin unload removes
		* the style element, slot entries, menu contribution, and dictionaries cleanly.
		*/
		function SessionManagerBundleConfig({ view: _view, ...props }) {
			return (0, react.createElement)(SessionManagerPage, {
				...props,
				embedded: true
			});
		}
		const name = "session-manager-client";
		const inject = ["slots", "locale"];
		function asObservableSource(value) {
			if (typeof value !== "object" || value === null) return void 0;
			const candidate = value;
			if (typeof candidate.getSnapshot !== "function" || typeof candidate.subscribe !== "function") return;
			return candidate;
		}
		function asHostSessions(value) {
			if (typeof value !== "object" || value === null) return void 0;
			const candidate = value;
			if (typeof candidate.refresh !== "function") return void 0;
			return candidate;
		}
		function asHostContextMenus(value) {
			if (typeof value !== "object" || value === null) return void 0;
			const candidate = value;
			if (typeof candidate.notify !== "function") return void 0;
			return candidate;
		}
		function readContextService(ctx, name) {
			try {
				const holder = ctx;
				if (typeof holder.get !== "function") return void 0;
				return holder.get(name);
			} catch {
				return;
			}
		}
		/**
		* Build a best-effort toast notifier backed by `contextMenus.notify`.
		*
		* Failures and missing services degrade silently so plugin panels and overlays
		* can call `notify` safely in minimal host or test environments.
		*/
		function createHostNotifier(ctx) {
			let injected;
			const ctxInject = ctx.inject;
			if (typeof ctxInject === "function") try {
				ctxInject.call(ctx, ["contextMenus"], (menuCtx) => {
					try {
						const service = asHostContextMenus(readContextService(menuCtx, "contextMenus")) ?? asHostContextMenus(menuCtx.contextMenus);
						injected = service;
						const cleanup = () => {
							if (injected === service) injected = void 0;
						};
						if (typeof menuCtx.effect === "function") menuCtx.effect(() => cleanup, "session-manager: contextMenus notify");
					} catch {}
				});
			} catch {}
			return (text, success = true) => {
				try {
					(asHostContextMenus(readContextService(ctx, "contextMenus")) ?? asHostContextMenus(ctx.contextMenus) ?? injected)?.notify?.(text, success);
				} catch {}
			};
		}
		/**
		* Build a best-effort refresher for the host session list.
		*
		* The service is read from the context on every call (so late provisioning or
		* replacement is honored) and is also observed through `ctx.inject` when the
		* runtime supports dependency injection. Failures never escape.
		*/
		function createHostSessionRefresher(ctx) {
			let injected;
			const ctxInject = ctx.inject;
			if (typeof ctxInject === "function") try {
				ctxInject.call(ctx, ["sessions"], (sessionCtx) => {
					try {
						const service = asHostSessions(readContextService(sessionCtx, "sessions")) ?? asHostSessions(sessionCtx.sessions);
						injected = service;
						const cleanup = () => {
							if (injected === service) injected = void 0;
						};
						if (typeof sessionCtx.effect === "function") sessionCtx.effect(() => cleanup, "session-manager: host sessions");
					} catch {}
				});
			} catch {}
			return async () => {
				try {
					const sessions = asHostSessions(readContextService(ctx, "sessions")) ?? injected;
					if (sessions === void 0) return;
					await sessions.refresh?.();
				} catch {}
			};
		}
		const SESSION_PANEL_SECTION_SLOT = "conversation.session.panel.section";
		const SESSION_PANEL_TOOL_SECTION_ID = "session-manager.search-tools";
		function asDynamicSlots(value) {
			if (typeof value !== "object" || value === null) return void 0;
			const candidate = value;
			if (typeof candidate.inject !== "function" || typeof candidate.register !== "function") return;
			return candidate;
		}
		function asHostUiWorkspace(value) {
			if (typeof value !== "object" || value === null) return void 0;
			const candidate = value;
			if (typeof candidate.openSession !== "function") return void 0;
			return candidate;
		}
		function asHostPluginNavigation(value) {
			if (typeof value !== "object" || value === null) return void 0;
			const candidate = value;
			if (typeof candidate.openBundle !== "function") return void 0;
			return candidate;
		}
		function readInjectedService(ctx, name, key) {
			try {
				const fromChild = readContextService(ctx, name);
				if (fromChild !== void 0) return fromChild;
				return ctx[key];
			} catch {
				return;
			}
		}
		/**
		* Build a best-effort host session opener.
		*
		* The uiWorkspace service is read from the context on every call (so late
		* provisioning or replacement is honored) and observed through ctx.inject when
		* supported. Missing services and thrown errors degrade silently.
		*/
		function createHostSessionOpener(ctx) {
			let injected;
			const ctxInject = ctx.inject;
			if (typeof ctxInject === "function") try {
				ctxInject.call(ctx, ["uiWorkspace"], (workspaceCtx) => {
					try {
						const service = asHostUiWorkspace(readInjectedService(workspaceCtx, "uiWorkspace", "uiWorkspace")) ?? asHostUiWorkspace(workspaceCtx.uiWorkspace);
						injected = service;
						const cleanup = () => {
							if (injected === service) injected = void 0;
						};
						if (typeof workspaceCtx.effect === "function") workspaceCtx.effect(() => cleanup, "session-manager: ui workspace");
					} catch {}
				});
			} catch {}
			return (sessionId) => {
				try {
					(asHostUiWorkspace(readContextService(ctx, "uiWorkspace")) ?? asHostUiWorkspace(ctx.uiWorkspace) ?? injected)?.openSession?.(sessionId);
				} catch {}
			};
		}
		/**
		* Build a best-effort plugin settings page opener through `pluginNavigation`.
		*/
		function createPluginBundleOpener(ctx) {
			let injected;
			const ctxInject = ctx.inject;
			if (typeof ctxInject === "function") try {
				ctxInject.call(ctx, ["pluginNavigation"], (navCtx) => {
					try {
						const service = asHostPluginNavigation(readInjectedService(navCtx, "pluginNavigation", "pluginNavigation")) ?? asHostPluginNavigation(navCtx.pluginNavigation);
						injected = service;
						const cleanup = () => {
							if (injected === service) injected = void 0;
						};
						if (typeof navCtx.effect === "function") navCtx.effect(() => cleanup, "session-manager: plugin navigation");
					} catch {}
				});
			} catch {}
			return (packageName) => {
				try {
					(asHostPluginNavigation(readContextService(ctx, "pluginNavigation")) ?? asHostPluginNavigation(ctx.pluginNavigation) ?? injected)?.openBundle?.(packageName);
				} catch {}
			};
		}
		/**
		* Install dictionaries, styles, and all slot/menu contributions for this
		* plugin's fiber lifetime.
		* @param ctx - browser plugin context with `slots` and `locale` injected.
		*/
		function apply(ctx) {
			ctx.effect(() => ctx.locale.register(NS, {
				zh,
				en
			}), "session-manager: dictionaries");
			ctx.effect(() => {
				const style = document.createElement("style");
				style.dataset.plugin = PLUGIN_ID;
				style.textContent = CSS;
				document.head.appendChild(style);
				return () => {
					style.remove();
				};
			}, "session-manager: styles");
			const t = ctx.locale.bind(NS);
			const uiStore = createSessionManagerUiStore();
			const deleteStore = createArchiveDeleteDialogStore();
			const rollbackStore = createRollbackStore();
			const refreshHostSessions = createHostSessionRefresher(ctx);
			const navigationStore = createNavigationStore();
			const openHostSession = createHostSessionOpener(ctx);
			const openPluginBundle = createPluginBundleOpener(ctx);
			const notify = createHostNotifier(ctx);
			ctx.effect(() => ctx.slots.inject("plugins.bundle.config", () => ctx.slots.register({
				name: "plugins.bundle.config",
				key: PLUGIN_ID,
				locale: NS,
				store: uiStore,
				inject: () => ({
					refreshHostSessions,
					navigationStore,
					openHostSession,
					notify
				})
			}, SessionManagerBundleConfig)), "session-manager: plugin settings page");
			const dynamicSlots = asDynamicSlots(ctx.slots);
			if (dynamicSlots !== void 0) ctx.effect(() => dynamicSlots.inject(SESSION_PANEL_SECTION_SLOT, () => dynamicSlots.register({
				name: SESSION_PANEL_SECTION_SLOT,
				id: SESSION_PANEL_TOOL_SECTION_ID,
				order: 120,
				locale: NS,
				label: () => t("search.sessionPanel.title")
			}, SessionToolPanelSection)), "session-manager: session tool panel section");
			if (dynamicSlots !== void 0) ctx.effect(() => dynamicSlots.inject("conversation.chat.user-actions", () => dynamicSlots.register({
				name: "conversation.chat.user-actions",
				id: "session-manager.rollback-action",
				order: 20,
				locale: NS,
				inject: () => ({ rollbackStore })
			}, UserMessageRollbackAction)), "session-manager: rollback action");
			ctx.effect(() => ctx.slots.inject("shell.overlay", () => ctx.slots.register({
				name: "shell.overlay",
				id: "session-manager.delete-dialog",
				locale: NS,
				inject: () => ({
					deleteStore,
					refreshHostSessions,
					notify
				})
			}, ArchiveDeleteOverlay)), "session-manager: delete dialog overlay");
			ctx.effect(() => ctx.slots.inject("shell.overlay", () => ctx.slots.register({
				name: "shell.overlay",
				id: "session-manager.rollback-dialog",
				locale: NS,
				inject: () => ({ rollbackStore })
			}, RollbackOverlay)), "session-manager: rollback dialog overlay");
			const installMenu = (menuCtx) => {
				const registerMenus = () => {
					const disposeSession = menuCtx.contextMenus.register({
						id: "sessionManager.deleteArchived",
						target: "session",
						order: 700,
						observe: () => {
							const sources = [menuCtx.workspaces.list];
							const localeSource = asObservableSource(menuCtx.locale);
							if (localeSource !== void 0) sources.push(localeSource);
							return sources;
						},
						resolve: ({ sessionId, displayTitle }) => {
							let archived = false;
							try {
								archived = menuCtx.workspaces.list.getSnapshot().archivedSessionIds.includes(sessionId);
							} catch {
								archived = false;
							}
							if (!archived) return [];
							return [{
								id: "unarchiveArchived",
								label: t("contextMenu.unarchiveArchived"),
								separatorBefore: true,
								afterContent: true,
								run: async () => {
									try {
										const result = await unarchiveArchived({ sessionIds: [sessionId] });
										if (result.errors.length > 0) {
											const detail = result.errors.map((item) => item.message).join("; ");
											try {
												menuCtx.contextMenus.notify(t("archive.unarchiveFailed", { error: detail }), false);
											} catch {}
										} else if (result.unarchivedSessionIds.length > 0) {
											try {
												menuCtx.contextMenus.notify(t("archive.notifyUnarchived", { count: result.unarchivedSessionIds.length }), true);
											} catch {}
											await refreshHostSessions();
										} else if (result.skippedSessionIds.length > 0) try {
											menuCtx.contextMenus.notify(t("archive.notifyUnarchivedSkipped", { skipped: result.skippedSessionIds.length }), true);
										} catch {}
									} catch (error) {
										try {
											menuCtx.contextMenus.notify(t("archive.unarchiveFailed", { error: errorMessage(error, toTranslator(t)) }), false);
										} catch {}
									}
								}
							}, {
								id: "deleteArchived",
								label: t("contextMenu.deleteArchived"),
								danger: true,
								separatorBefore: false,
								afterContent: true,
								failureLabel: t("contextMenu.failed"),
								run: () => {
									deleteStore.open({
										sessionIds: [sessionId],
										titleHint: displayTitle,
										onCompleted: (result) => {
											try {
												menuCtx.contextMenus.notify(t("contextMenu.deleted", {
													count: result.deletedSessions.length,
													bytes: formatBytes(result.freedBytes)
												}), true);
											} catch {}
										}
									});
								}
							}];
						}
					});
					const disposeWorkspace = menuCtx.contextMenus.register({
						id: "sessionManager.workspaceSearch",
						target: "workspace",
						order: 280,
						resolve: ({ workspaceId }) => [{
							id: "workspaceSearch",
							label: t("contextMenu.workspaceSearch"),
							separatorBefore: true,
							run: () => {
								navigationStore.requestNavigation({
									tab: "search",
									workspaceId
								});
								openPluginBundle(PLUGIN_ID);
							}
						}]
					});
					return () => {
						disposeSession();
						disposeWorkspace();
					};
				};
				if (typeof menuCtx.effect === "function") {
					try {
						menuCtx.effect(registerMenus, "session-manager: context menus");
					} catch {}
					return;
				}
				try {
					registerMenus();
				} catch {}
			};
			const ctxInject = ctx.inject;
			if (typeof ctxInject === "function") try {
				ctxInject.call(ctx, ["contextMenus", "workspaces"], (menuCtx) => {
					installMenu(menuCtx);
				});
			} catch {}
		}
		exports.NS = NS;
		exports.apply = apply;
		exports.inject = inject;
		exports.name = name;
		return module.exports;
	}
});

//# sourceMappingURL=client.js.map