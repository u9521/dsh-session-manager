import { createHash, randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Service } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";
import { SESSION_FORMAT_VERSION, SessionId, SessionSeq } from "@deepseek-ai/dsh-session";
import { SESSION_QUERY_DEFAULT_PERSISTED_INSPECT_CONCURRENCY, SESSION_QUERY_DEFAULT_PREPARED_SESSION_CACHE_SIZE, SESSION_QUERY_READ_WINDOW_MAX, SessionQueryEngine, SessionQueryError, buildSessionEventSearchDocuments, materializeSessionEventResultFilters, materializeSessionResultFilters, readColdSessionLog } from "@deepseek-ai/dsh-session-query";
import { foldSessionTitle } from "@deepseek-ai/dsh-session-title";
import "@deepseek-ai/dsh-session-persistence";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z as z$1 } from "zod";
import { defineDomain, domainTable } from "@deepseek-ai/dsh-storage-domain";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
// lib/types/types.js
const UNGROUPED_WORKSPACE_ID = "__ungrouped__";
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
readOwnVersion();
// lib/types/server/upgrade/metadata.js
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
		const titleService = optionalService$1(ctx, "sessionTitle");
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
// lib/types/server/query/config-store.js
/**
* Durable workspace search-index configuration store (v1).
*
* Primary persistence uses `@deepseek-ai/dsh-storage-domain`
* (`session_manager_search`, version 1). When `ctx.storageDomain` is
* unavailable, it persists through the isolated worker's
* `workspace_index_config_fallback` table so the main thread never touches
* `DatabaseSync`.
*/
const workspaceIndexConfigSchema = z$1.object({
	enabled: z$1.boolean(),
	includeToolResult: z$1.boolean(),
	updatedAt: z$1.number()
});
const SEARCH_CONFIG_DOMAIN_SPEC = defineDomain({
	name: "session_manager_search",
	version: 1,
	invalidRecords: "backup-and-skip",
	tables: { workspaces: domainTable(workspaceIndexConfigSchema) }
});
function defaultWorkspaceIndexConfig() {
	return {
		enabled: false,
		includeToolResult: false,
		updatedAt: 0
	};
}
function normalizeConfig(value) {
	return {
		enabled: Boolean(value.enabled),
		includeToolResult: Boolean(value.includeToolResult),
		updatedAt: Number.isFinite(value.updatedAt) ? value.updatedAt : 0
	};
}
/**
* In-memory workspace index configuration with durable write-through.
*
* The storage domain is authoritative when available; the worker's fallback
* table is used when it is missing or fails to open, and is also mirrored on
* every write. Attaching a domain later merges both sources by newest
* `updatedAt` so toggles made while only the fallback existed are preserved.
*/
var WorkspaceIndexConfigStore = class {
	configs = /* @__PURE__ */ new Map();
	fallback;
	domain;
	storageDomainFacility;
	closed = false;
	/** Bind the fallback backend and optional storage domain, then load state. */
	async open(fallback, storageDomain) {
		this.fallback = fallback;
		this.closed = false;
		await this.attachStorageDomain(storageDomain);
	}
	/**
	* Open (or re-open) the storage domain and merge it with the fallback table.
	* Falls back to the worker table when the domain is unavailable or fails.
	*/
	async attachStorageDomain(storageDomain) {
		if (this.closed) return;
		this.storageDomainFacility = storageDomain;
		if (storageDomain !== void 0 && typeof storageDomain.open === "function") {
			if (this.domain !== void 0) {
				try {
					await this.domain.close();
				} catch {}
				this.domain = void 0;
			}
			try {
				const opened = await storageDomain.open(SEARCH_CONFIG_DOMAIN_SPEC);
				if (this.closed) {
					try {
						await opened.close();
					} catch {}
					return;
				}
				this.domain = opened;
				await this.mergeDomainAndFallback(opened);
				return;
			} catch {}
		}
		await this.loadFromFallback();
	}
	/**
	* When `storageDomain` attaches (initially or late), preserve any entries
	* that exist only in the fallback table (or have a newer `updatedAt`) and
	* write them back into the domain so no toggle is silently lost.
	*/
	async mergeDomainAndFallback(domain) {
		const merged = /* @__PURE__ */ new Map();
		const table = domain.table("workspaces");
		for (const [workspaceId, value] of table.entries()) merged.set(workspaceId, normalizeConfig(value));
		if (this.fallback !== void 0) {
			let fallbackRows = [];
			try {
				fallbackRows = await this.fallback.listFallbackWorkspaceConfigs();
			} catch {
				fallbackRows = [];
			}
			for (const row of fallbackRows) {
				const candidate = normalizeConfig({
					enabled: row.enabled,
					includeToolResult: row.includeToolResult,
					updatedAt: row.updatedAt
				});
				const existing = merged.get(row.workspaceId);
				if (existing === void 0 || candidate.updatedAt > existing.updatedAt) {
					merged.set(row.workspaceId, candidate);
					await table.put(row.workspaceId, candidate);
				}
			}
		}
		if (this.closed) return;
		this.configs.clear();
		for (const [id, cfg] of merged) this.configs.set(id, cfg);
	}
	async loadFromFallback() {
		if (this.fallback === void 0) return;
		const rows = await this.fallback.listFallbackWorkspaceConfigs();
		if (this.closed) return;
		this.configs.clear();
		for (const row of rows) this.configs.set(row.workspaceId, normalizeConfig({
			enabled: row.enabled,
			includeToolResult: row.includeToolResult,
			updatedAt: row.updatedAt
		}));
	}
	/**
	* Reload persisted configuration from the active backend (used after
	* detecting cross-process changes via `PRAGMA data_version`).
	*/
	async reloadFromPersistence() {
		if (this.closed) return;
		if (this.domain !== void 0) {
			await this.mergeDomainAndFallback(this.domain);
			return;
		}
		if (this.storageDomainFacility !== void 0) {
			await this.attachStorageDomain(this.storageDomainFacility);
			return;
		}
		await this.loadFromFallback();
	}
	/** Current config for a workspace, or disabled defaults when unset. */
	get(workspaceId) {
		const existing = this.configs.get(workspaceId);
		return existing === void 0 ? defaultWorkspaceIndexConfig() : { ...existing };
	}
	/** Whether a persisted config entry exists for this workspace. */
	has(workspaceId) {
		return this.configs.has(workspaceId);
	}
	/** Defensive copy of all configured workspaces. */
	entries() {
		return [...this.configs.entries()].map(([id, cfg]) => [id, { ...cfg }]);
	}
	/** Ids of workspaces whose index is enabled. */
	enabledWorkspaceIds() {
		const ids = [];
		for (const [id, cfg] of this.configs) if (cfg.enabled) ids.push(id);
		return ids;
	}
	/** Whether the workspace index is enabled. */
	isEnabled(workspaceId) {
		return this.configs.get(workspaceId)?.enabled === true;
	}
	/** Persist one config to the active backend and update the cache. */
	async set(workspaceId, config) {
		const copy = normalizeConfig(config);
		if (this.domain !== void 0) {
			await this.domain.table("workspaces").put(workspaceId, copy);
			if (this.fallback !== void 0) await this.fallback.upsertFallbackWorkspaceConfig({
				workspaceId,
				enabled: copy.enabled,
				includeToolResult: copy.includeToolResult,
				updatedAt: copy.updatedAt
			}).catch(() => {});
		} else if (this.fallback !== void 0) await this.fallback.upsertFallbackWorkspaceConfig({
			workspaceId,
			enabled: copy.enabled,
			includeToolResult: copy.includeToolResult,
			updatedAt: copy.updatedAt
		});
		this.configs.set(workspaceId, copy);
	}
	/** Remove one workspace config from the active backend and the cache. */
	async delete(workspaceId) {
		if (this.domain !== void 0) {
			await this.domain.table("workspaces").delete(workspaceId);
			if (this.fallback !== void 0) await this.fallback.deleteFallbackWorkspaceConfig(workspaceId).catch(() => {});
		} else if (this.fallback !== void 0) await this.fallback.deleteFallbackWorkspaceConfig(workspaceId);
		this.configs.delete(workspaceId);
	}
	/** Close the storage domain and drop backend references. */
	async close() {
		this.closed = true;
		if (this.domain !== void 0) {
			const domain = this.domain;
			this.domain = void 0;
			try {
				await domain.close();
			} catch {}
		}
		this.fallback = void 0;
		this.storageDomainFacility = void 0;
	}
};
// lib/types/server/query/cursor.js
/**
* Limit normalization, array-length guards, metadata filter helpers, and
* opaque fine-grained generation-bound cursor encoding/decoding (v1).
*/
/** Page-size ceiling kept below SQLite's signed 64-bit limit. */
const SQLITE_MAX_PAGE_LIMIT = Number.MAX_SAFE_INTEGER - 1;
/** Maximum accepted lengths for request filter arrays. */
const FILTER_ARRAY_LIMITS = {
	workspaceIds: 100,
	eventTypes: 32,
	surfaces: 3,
	origins: 16,
	sessionIds: 500
};
/** Reject a filter array longer than its endpoint-specific bound. */
function assertFilterArrayLimit(field, values) {
	if (values === void 0) return;
	const max = FILTER_ARRAY_LIMITS[field];
	if (values.length > max) throw new SessionQueryError(`${field} filter exceeds maximum length of ${max}`, "SESSION_QUERY_INVALID_FILTER");
}
/** Validate `limit` against the configured default and maximum page size. */
function normalizeLimit(limit, defaultLimit, maxLimit) {
	const resolved = limit ?? defaultLimit;
	const effectiveMax = Math.min(maxLimit, SQLITE_MAX_PAGE_LIMIT);
	if (!Number.isSafeInteger(resolved) || resolved < 1 || resolved > effectiveMax) throw new SessionQueryError(`session-search limit must be an integer between 1 and ${effectiveMax}`, "SESSION_QUERY_INVALID_LIMIT");
	return resolved;
}
/** Normalize session filters and enforce the session-id array bound. */
function materializeSessionFilters(filters) {
	if (filters === void 0) return [];
	const materialized = materializeSessionResultFilters(filters);
	for (const filter of materialized) if (filter.kind === "id") assertFilterArrayLimit("sessionIds", filter.values);
	return materialized;
}
/**
* Validate event metadata filters (no text clauses) and enforce event-type and
* surface array bounds before they reach SQL or in-memory matching.
*/
function materializeEventMetadataFilters(filters) {
	if (filters === void 0) return [];
	if (!Array.isArray(filters)) throw new SessionQueryError("session filters must be an array", "SESSION_QUERY_INVALID_FILTER");
	for (const filter of filters) {
		if (filter === null || typeof filter !== "object") throw new SessionQueryError("session event filter must be an object", "SESSION_QUERY_INVALID_FILTER");
		switch (filter.kind) {
			case "seq":
			case "time": break;
			case "type":
				if (Array.isArray(filter.values)) assertFilterArrayLimit("eventTypes", filter.values);
				break;
			case "surface":
				if (Array.isArray(filter.values)) assertFilterArrayLimit("surfaces", filter.values);
				break;
			case "text": throw new SessionQueryError("session-search metadata filters do not accept text clauses", "SESSION_QUERY_INVALID_FILTER");
			default: {
				const kind = filter.kind;
				throw new SessionQueryError(`unknown event filter kind ${typeof kind === "string" ? `"${kind}"` : "(missing)"}`, "SESSION_QUERY_INVALID_FILTER");
			}
		}
	}
	return materializeSessionEventResultFilters(filters);
}
function compareNullable(a, b) {
	if (a === b) return 0;
	if (a === null) return -1;
	if (b === null) return 1;
	return String(a).localeCompare(String(b));
}
function canonicalFilters(filters) {
	return filters.map((filter) => {
		if ("values" in filter) return {
			kind: filter.kind,
			values: [...filter.values].sort(compareNullable)
		};
		return {
			kind: filter.kind,
			from: filter.from ?? null,
			to: filter.to ?? null
		};
	});
}
/** Stable fingerprint of a normalized session-search request. */
function sessionRequestFingerprint(ftsMatch, sessionFilters, eventFilters, limit) {
	return JSON.stringify({
		scope: "sessions",
		ftsMatch,
		sessionFilters: canonicalFilters(sessionFilters),
		eventFilters: canonicalFilters(eventFilters),
		limit
	});
}
/** Stable fingerprint of a normalized per-session event-search request. */
function eventRequestFingerprint(sessionId, ftsMatch, filters, limit) {
	return JSON.stringify({
		scope: "events",
		sessionId,
		ftsMatch,
		filters: canonicalFilters(filters),
		limit
	});
}
/** Stable fingerprint of a normalized advanced session-search request. */
function advancedSessionsRequestFingerprint(input) {
	return JSON.stringify({
		scope: "advanced-sessions",
		ftsMatch: input.ftsMatch,
		workspaceIds: input.workspaceIds === void 0 ? null : [...input.workspaceIds].sort(),
		eventTypes: input.eventTypes === void 0 ? null : [...input.eventTypes].sort(),
		surfaces: input.surfaces === void 0 ? null : [...input.surfaces].sort(),
		origins: input.origins === void 0 ? null : [...input.origins].sort(),
		limit: input.limit,
		matchesPerSession: input.matchesPerSession
	});
}
/** Stable fingerprint of a normalized advanced event-search request. */
function advancedEventsRequestFingerprint(input) {
	return JSON.stringify({
		scope: "advanced-events",
		sessionId: input.sessionId,
		ftsMatch: input.ftsMatch,
		eventTypes: input.eventTypes === void 0 ? null : [...input.eventTypes].sort(),
		surfaces: input.surfaces === void 0 ? null : [...input.surfaces].sort(),
		seqFrom: input.seqFrom,
		seqTo: input.seqTo,
		limit: input.limit
	});
}
/** Return a sorted copy of a generation map with non-finite values coerced to 0. */
function normalizeGenerationsMap(generations) {
	const out = {};
	for (const key of Object.keys(generations).sort()) {
		const value = generations[key];
		out[key] = typeof value === "number" && Number.isFinite(value) ? value : 0;
	}
	return out;
}
function generationsMatch(actual, expected) {
	const actualKeys = Object.keys(actual).sort();
	const expectedKeys = Object.keys(expected).sort();
	if (actualKeys.length !== expectedKeys.length) return false;
	for (let i = 0; i < actualKeys.length; i += 1) {
		const key = actualKeys[i];
		if (key !== expectedKeys[i]) return false;
		if (actual[key] !== expected[key]) return false;
	}
	return true;
}
/** Encode a cursor payload as an opaque base64url token. */
function encodeCursor(payload) {
	const normalized = {
		...payload,
		generations: normalizeGenerationsMap(payload.generations)
	};
	return Buffer.from(JSON.stringify(normalized), "utf8").toString("base64url");
}
/**
* Decode and validate a paging cursor against the current request and index
* generations. Malformed or mismatched cursors fail with
* `SESSION_QUERY_INVALID_CURSOR`; a changed corpus fails with
* `SESSION_QUERY_STALE_CURSOR` so callers restart from offset 0.
*/
function decodeCursor(cursor, instance, scope, fingerprint, expectedGenerations) {
	if (typeof cursor !== "string" || cursor.length === 0) throw invalidCursor(/* @__PURE__ */ new Error("cursor must be a non-empty string"));
	let decoded;
	try {
		decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
	} catch (error) {
		throw invalidCursor(error);
	}
	if (typeof decoded !== "object" || decoded === null || decoded.version !== 1 || decoded.instance !== instance || decoded.scope !== scope || decoded.fingerprint !== fingerprint || typeof decoded.generations !== "object" || decoded.generations === null || Array.isArray(decoded.generations) || decoded.offset === void 0 || !Number.isSafeInteger(decoded.offset) || decoded.offset < 0) throw invalidCursor(/* @__PURE__ */ new Error("cursor does not match normalized request"));
	for (const [k, v] of Object.entries(decoded.generations)) if (typeof k !== "string" || typeof v !== "number" || !Number.isFinite(v)) throw invalidCursor(/* @__PURE__ */ new Error("cursor generations map is malformed"));
	if (!generationsMatch(decoded.generations, normalizeGenerationsMap(expectedGenerations))) throw new SessionQueryError("session-search cursor is stale because the indexed corpus changed", "SESSION_QUERY_STALE_CURSOR");
	return decoded.offset;
}
function invalidCursor(cause) {
	return new SessionQueryError("session-search cursor is invalid", "SESSION_QUERY_INVALID_CURSOR", { cause });
}
// lib/types/server/query/tokenizer-core.js
/**
* Pure CJK-aware tokenization, safe FTS5 query parsing, bucket column query
* construction, in-memory matching, and raw-text snippet generation.
*
* Zero `@deepseek-ai/*` runtime dependencies so this module can run inside
* both the host main thread and the isolated SQLite `worker_threads` worker.
*/
const TOKENIZER_VERSION = "zh-v1-unicode61";
const FTS_TOKENIZER_NAME = "unicode61";
const MAX_SEARCH_QUERY_LENGTH = 1e3;
const DEFAULT_SNIPPET_CHARS = 240;
const ALL_FTS_BUCKET_COLUMNS = [
	"title_tokens",
	"message_tokens",
	"tool_call_tokens",
	"tool_result_tokens"
];
const VALID_BUCKET_COLUMNS$1 = new Set(ALL_FTS_BUCKET_COLUMNS);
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
/**
* Tokenize document text into a space-delimited token stream for FTS5 `unicode61`.
*
* Preserves segmenter words in primary order for phrase accuracy, and appends
* 2-char Han bigrams (for >=3-char Han words/runs) plus split sub-words for
* underscore/hyphenated ASCII identifiers.
*/
function tokenizeForIndex(text) {
	const { primary, expansions } = segmentForIndex(text);
	if (primary.length === 0 && expansions.length === 0) return "";
	return expansions.length === 0 ? primary.join(" ") : `${primary.join(" ")} ${expansions.join(" ")}`;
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
function normalizeBucketColumns(columns) {
	const seen = /* @__PURE__ */ new Set();
	const out = [];
	for (const col of columns) {
		if (!VALID_BUCKET_COLUMNS$1.has(col)) throw new InvalidSearchQueryError(`Unknown FTS bucket column: ${col}`);
		if (!seen.has(col)) {
			seen.add(col);
			out.push(col);
		}
	}
	if (out.length === 0) throw new InvalidSearchQueryError("At least one FTS bucket column is required.");
	return out;
}
/**
* Build a safe column-scoped FTS5 MATCH expression across the requested
* logical bucket columns (`title_tokens`, `message_tokens`, `tool_call_tokens`,
* `tool_result_tokens`).
*
* Each query clause must match at least one of the requested columns (OR across
* columns, AND across clauses).
*/
function buildBucketFtsMatchQuery(parsedQuery, columns, options) {
	const includeExcludes = options?.includeExcludes !== false;
	const normalizedCols = normalizeBucketColumns(columns);
	if (normalizedCols.length === ALL_FTS_BUCKET_COLUMNS.length) {
		if (!includeExcludes && parsedQuery.candidateFtsMatch !== void 0) return parsedQuery.candidateFtsMatch;
		if (!includeExcludes && parsedQuery.orBranches && parsedQuery.orBranches.length > 0) return formatFtsExpression(parsedQuery.orBranches, parsedQuery.excludeClauses ?? [], (expr) => expr, false);
		return parsedQuery.ftsMatch;
	}
	const colFilter = normalizedCols.length === 1 ? normalizedCols[0] : `{${normalizedCols.join(" ")}}`;
	if (parsedQuery.orBranches && parsedQuery.orBranches.length > 0) return formatFtsExpression(parsedQuery.orBranches, parsedQuery.excludeClauses ?? [], (expr) => `${colFilter} : ${expr}`, includeExcludes);
	const exprs = parsedQuery.clauses && parsedQuery.clauses.length > 0 ? parsedQuery.clauses.map((c) => c.ftsExpr) : parsedQuery.ftsMatch.split(" AND ").map((part) => part.trim()).filter(Boolean);
	if (exprs.length === 0) throw new InvalidSearchQueryError("Search query must contain at least one searchable term.");
	return exprs.map((expr) => `${colFilter} : ${expr}`).join(" AND ");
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
* Return true when `text` matches any exclusion clause in `parsedQuery`.
*/
function matchesExcludedClauses(text, parsedQuery) {
	const excludes = parsedQuery.excludeClauses;
	if (!excludes || excludes.length === 0) return false;
	if (typeof text !== "string" || text.length === 0) return false;
	const { primary, expansions } = segmentForIndex(text);
	if (primary.length === 0 && expansions.length === 0) return false;
	const allTokens = new Set(primary);
	for (const exp of expansions) allTokens.add(exp);
	const lowerText = sanitizeInput(text).toLowerCase();
	return excludes.some((clause) => matchClause(clause, primary, allTokens, lowerText));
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
function buildSnippet$1(rawText, title, terms, maxChars = 240) {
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
// lib/types/server/query/extractor.js
/**
* Pure session event denoising, tool-call deduplication, and 4-bucket budget
* extraction for Schema v1.
*
* Zero `@deepseek-ai/*` runtime dependencies so this runs directly inside the
* isolated SQLite `worker_threads` worker.
*/
const TITLE_BUCKET_MAX_BYTES = 1024;
const MESSAGE_ENTRY_MAX_BYTES = 16384;
const MESSAGE_BUCKET_MAX_BYTES = 262144;
const TOOL_CALL_ARGS_MAX_BYTES = 2048;
const TOOL_CALL_BUCKET_MAX_BYTES = 65536;
const TOOL_RESULT_ENTRY_MAX_BYTES = 4096;
const TOOL_RESULT_HEAD_BYTES = 3072;
const TOOL_RESULT_TAIL_BYTES = 1024;
const TOOL_RESULT_BUCKET_MAX_BYTES = 131072;
const DATA_URI_BASE64_RE = /data:[a-z0-9/+.-]+;base64,[A-Za-z0-9+/=]{64,}/giu;
const LONG_OPAQUE_BLOB_RE = /\S{256,}/gu;
const ERROR_HINT_RE = /\b(error|exception|failed|failure|fatal|timeout|timed out|enoent|eacces|eperm|econnrefused|stderr|exit code [1-9]\d*|panic|traceback)\b/iu;
function utf8ByteLength(text) {
	return Buffer.byteLength(text, "utf8");
}
/**
* Truncate a UTF-8 string cleanly at a code-point boundary so its encoded
* byte length does not exceed `maxBytes`.
*/
function truncateUtf8Bytes(text, maxBytes) {
	if (maxBytes <= 0 || text.length === 0) return "";
	if (utf8ByteLength(text) <= maxBytes) return text;
	let used = 0;
	let endIndex = 0;
	for (const ch of text) {
		const bytes = utf8ByteLength(ch);
		if (used + bytes > maxBytes) break;
		used += bytes;
		endIndex += ch.length;
	}
	return text.slice(0, endIndex);
}
/**
* Truncate a UTF-8 string from the end cleanly at a code-point boundary so
* its encoded byte length does not exceed `maxBytes`.
*/
function truncateUtf8TailBytes(text, maxBytes) {
	if (maxBytes <= 0 || text.length === 0) return "";
	if (utf8ByteLength(text) <= maxBytes) return text;
	const chars = Array.from(text);
	let used = 0;
	let start = chars.length;
	for (let i = chars.length - 1; i >= 0; i -= 1) {
		const bytes = utf8ByteLength(chars[i]);
		if (used + bytes > maxBytes) break;
		used += bytes;
		start = i;
	}
	return chars.slice(start).join("");
}
/**
* Remove control characters, base64 data URIs, and long non-whitespace opaque
* blobs (>= 256 chars) from indexable text.
*/
function denoiseText(input) {
	if (typeof input !== "string" || input.length === 0) return {
		text: "",
		droppedChars: 0
	};
	let droppedChars = 0;
	let cleaned = replaceControlChars(input, " ");
	cleaned = cleaned.replace(DATA_URI_BASE64_RE, (match) => {
		droppedChars += match.length;
		return " ";
	});
	cleaned = cleaned.replace(LONG_OPAQUE_BLOB_RE, (match) => {
		if (match.length >= 256) {
			droppedChars += match.length;
			return " ";
		}
		return match;
	});
	cleaned = cleaned.replace(/\s+/gu, " ").trim();
	return {
		text: cleaned,
		droppedChars
	};
}
function stringifyValue(value) {
	if (value === null || value === void 0) return "";
	if (typeof value === "string") return value;
	if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
	try {
		return JSON.stringify(value);
	} catch {
		return "";
	}
}
function hashSignature(input) {
	return createHash("sha256").update(input).digest("hex").slice(0, 16);
}
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function readTurn(event) {
	if (typeof event.turn === "number" && Number.isFinite(event.turn)) return event.turn;
	if (isRecord(event.data) && typeof event.data.turn === "number") return event.data.turn;
	return -1;
}
function readContentBlocks(value) {
	if (!Array.isArray(value)) return [];
	const out = [];
	for (const item of value) {
		if (!isRecord(item) || typeof item.type !== "string") continue;
		out.push({
			type: item.type,
			...typeof item.text === "string" ? { text: item.text } : {},
			...typeof item.id === "string" ? { id: item.id } : {},
			...typeof item.callId === "string" ? { callId: item.callId } : {},
			...typeof item.name === "string" ? { name: item.name } : {},
			..."arguments" in item ? { arguments: item.arguments } : {}
		});
	}
	return out;
}
function getEventContentBlocks(event) {
	if (Array.isArray(event.content)) return event.content;
	if (!isRecord(event.data)) return [];
	if (Array.isArray(event.data.content)) return readContentBlocks(event.data.content);
	if (isRecord(event.data.message) && Array.isArray(event.data.message.content)) return readContentBlocks(event.data.message.content);
	return [];
}
function isCompactionEvent(event) {
	if (event.isCompactionCheckpoint === true) return true;
	if (event.type === "compaction/summary") return true;
	if (isRecord(event.data)) {
		if (event.data.isCompactionCheckpoint === true) return true;
		if (event.data.source === "compaction") return true;
		if (isRecord(event.data.source) && event.data.source.kind === "compaction") return true;
	}
	return false;
}
function joinNonEmpty(parts) {
	return parts.map((p) => p.trim()).filter(Boolean).join(" ");
}
function buildBoundedToolResultText(errorParts, bodyText) {
	const errorHeader = joinNonEmpty(errorParts);
	if (errorHeader.length === 0) {
		if (utf8ByteLength(bodyText) <= 4096) return bodyText;
		return joinNonEmpty([truncateUtf8Bytes(bodyText, TOOL_RESULT_HEAD_BYTES), truncateUtf8TailBytes(bodyText, TOOL_RESULT_TAIL_BYTES)]);
	}
	const boundedErr = truncateUtf8Bytes(errorHeader, TOOL_RESULT_ENTRY_MAX_BYTES);
	const remaining = TOOL_RESULT_ENTRY_MAX_BYTES - utf8ByteLength(boundedErr) - 1;
	if (remaining <= 0 || bodyText.length === 0) return boundedErr;
	if (utf8ByteLength(bodyText) <= remaining) return joinNonEmpty([boundedErr, bodyText]);
	const headBudget = Math.floor(remaining * .75);
	const tailBudget = Math.max(0, remaining - headBudget);
	return joinNonEmpty([
		boundedErr,
		truncateUtf8Bytes(bodyText, headBudget),
		truncateUtf8TailBytes(bodyText, tailBudget)
	]);
}
function formatToolCallEntry(entry) {
	const name = entry.name.trim();
	const args = entry.args.trim();
	if (args.length === 0) return name;
	return joinNonEmpty([name, truncateUtf8Bytes(args, TOOL_CALL_ARGS_MAX_BYTES)]);
}
function packWithBudget(entries, budgetBytes, allowPartialLast) {
	const accepted = [];
	let used = 0;
	for (const raw of entries) {
		const item = raw.trim();
		if (item.length === 0) continue;
		const sep = accepted.length > 0 ? 1 : 0;
		const itemBytes = utf8ByteLength(item);
		if (used + sep + itemBytes <= budgetBytes) {
			accepted.push(item);
			used += sep + itemBytes;
			continue;
		}
		if (allowPartialLast && used + sep < budgetBytes) {
			const partial = truncateUtf8Bytes(item, budgetBytes - used - sep);
			if (partial.length > 0) {
				accepted.push(partial);
				used += sep + utf8ByteLength(partial);
			}
		}
		break;
	}
	return {
		text: accepted.join("\n"),
		usedBytes: used
	};
}
function packMessages(messages) {
	const checkpoints = messages.filter((m) => m.isCheckpoint).sort((a, b) => b.turn - a.turn || b.seq - a.seq);
	const regulars = messages.filter((m) => !m.isCheckpoint).sort((a, b) => b.turn - a.turn || b.seq - a.seq);
	return packWithBudget([...checkpoints, ...regulars].map((m) => m.text), MESSAGE_BUCKET_MAX_BYTES, true).text;
}
function packToolCalls(calls) {
	const sorted = [...calls].sort((a, b) => b.turn - a.turn || b.seq - a.seq);
	const accepted = [];
	let used = 0;
	for (const call of sorted) {
		const full = formatToolCallEntry(call);
		if (full.length === 0) continue;
		const sep = accepted.length > 0 ? 1 : 0;
		const fullBytes = utf8ByteLength(full);
		if (used + sep + fullBytes <= 65536) {
			accepted.push(full);
			used += sep + fullBytes;
			continue;
		}
		const nameOnly = call.name.trim();
		const nameBytes = utf8ByteLength(nameOnly);
		if (nameOnly.length > 0 && used + sep + nameBytes <= 65536) {
			const remaining = TOOL_CALL_BUCKET_MAX_BYTES - used - sep - nameBytes - 1;
			if (remaining > 0 && call.args.length > 0) {
				const combined = joinNonEmpty([nameOnly, truncateUtf8Bytes(call.args, remaining)]);
				accepted.push(combined);
				used += sep + utf8ByteLength(combined);
			} else {
				accepted.push(nameOnly);
				used += sep + nameBytes;
			}
			continue;
		}
		break;
	}
	return accepted.join("\n");
}
function packToolResults(results) {
	const errors = results.filter((r) => r.isError).sort((a, b) => b.turn - a.turn || b.seq - a.seq);
	const normals = results.filter((r) => !r.isError).sort((a, b) => b.turn - a.turn || b.seq - a.seq);
	return packWithBudget([...errors, ...normals].map((r) => r.text), TOOL_RESULT_BUCKET_MAX_BYTES, true).text;
}
function readTurnEndText(data) {
	if (!data || !isRecord(data.reason)) return "";
	const kind = data.reason.kind;
	if (kind === "error") {
		const err = isRecord(data.reason.error) ? data.reason.error : void 0;
		return joinNonEmpty(["error", typeof err?.message === "string" ? err.message : ""]);
	}
	if (kind === "aborted" || kind === "max-tokens" || kind === "interrupted") return kind;
	return "";
}
/**
* Extract, denoise, deduplicate, and budget-clip a session into the 4 logical
* FTS5 buckets defined by Schema v1.
*/
function extractSessionBuckets(input, options = {}) {
	const includeToolResult = options.includeToolResult === true;
	let droppedNoisyChars = 0;
	const denoise = (raw) => {
		const res = denoiseText(raw);
		droppedNoisyChars += res.droppedChars;
		return res.text;
	};
	const title = truncateUtf8Bytes(denoise(input.title), TITLE_BUCKET_MAX_BYTES);
	const messages = [];
	const toolCalls = [];
	const toolCallIndexByKey = /* @__PURE__ */ new Map();
	const toolResults = [];
	let lastIndexedSeq = typeof input.lastIndexedSeq === "number" ? input.lastIndexedSeq : -1;
	let dedupedToolCallCount = 0;
	const recordToolCall = (seq, turn, rawCallId, rawName, rawArgs) => {
		const name = typeof rawName === "string" ? denoise(rawName) : "";
		const argsRaw = stringifyValue(rawArgs);
		const args = denoise(argsRaw);
		if (name.length === 0 && args.length === 0) return;
		const callId = typeof rawCallId === "string" ? rawCallId.trim() : "";
		const key = callId.length > 0 ? `id:${callId}` : `sig:${turn}:${name.toLowerCase()}:${hashSignature(args)}`;
		const existingIdx = toolCallIndexByKey.get(key);
		if (existingIdx !== void 0) {
			dedupedToolCallCount += 1;
			const existing = toolCalls[existingIdx];
			if (existing.args.length === 0 && args.length > 0) existing.args = args;
			if (existing.name.length === 0 && name.length > 0) existing.name = name;
			return;
		}
		toolCallIndexByKey.set(key, toolCalls.length);
		toolCalls.push({
			seq,
			turn,
			name,
			args
		});
	};
	let currentTurn = -1;
	for (const event of input.events) {
		if (typeof event.seq === "number" && event.seq > lastIndexedSeq) lastIndexedSeq = event.seq;
		const explicitTurn = readTurn(event);
		if (explicitTurn >= 0) currentTurn = explicitTurn;
		else if (event.type === "turn/start") currentTurn += 1;
		const turn = explicitTurn >= 0 ? explicitTurn : currentTurn;
		switch (event.type) {
			case "user/message":
			case "assistant/message":
			case "compaction/summary": {
				const isCheckpoint = isCompactionEvent(event);
				const textParts = [];
				if (typeof event.text === "string" && event.text.length > 0) textParts.push(event.text);
				const blocks = getEventContentBlocks(event);
				for (const block of blocks) if (block.type === "text" && typeof block.text === "string") textParts.push(block.text);
				else if (block.type === "tool-call") recordToolCall(event.seq, turn, block.callId ?? block.id, block.name, block.arguments);
				if (event.type === "compaction/summary" && textParts.length === 0 && isRecord(event.data) && typeof event.data.summary === "string") textParts.push(event.data.summary);
				const cleaned = denoise(joinNonEmpty(textParts));
				if (cleaned.length > 0) {
					const bounded = truncateUtf8Bytes(cleaned, MESSAGE_ENTRY_MAX_BYTES);
					messages.push({
						seq: event.seq,
						turn,
						isCheckpoint,
						text: bounded
					});
				}
				break;
			}
			case "tool/call": {
				const data = isRecord(event.data) ? event.data : void 0;
				const callId = event.callId ?? (typeof data?.callId === "string" ? data.callId : typeof data?.id === "string" ? data.id : null);
				const name = event.toolName ?? (typeof data?.name === "string" ? data.name : null);
				const args = event.toolArgs !== void 0 ? event.toolArgs : data?.arguments;
				recordToolCall(event.seq, turn, callId, name, args);
				break;
			}
			case "tool/result": {
				if (!includeToolResult) break;
				const data = isRecord(event.data) ? event.data : void 0;
				const msg = data && isRecord(data.message) ? data.message : void 0;
				const err = data && isRecord(data.error) ? data.error : void 0;
				const errName = event.errorName ?? (typeof err?.name === "string" ? err.name : "");
				const errCode = event.errorCode ?? (typeof err?.code === "string" ? err.code : "");
				const errMessage = event.errorMessage ?? (typeof err?.message === "string" ? err.message : "");
				const textParts = [];
				if (typeof event.text === "string" && event.text.length > 0) textParts.push(event.text);
				for (const block of getEventContentBlocks(event)) if (block.type === "text" && typeof block.text === "string") textParts.push(block.text);
				const bodyText = denoise(joinNonEmpty(textParts));
				const errorParts = [
					denoise(errName),
					denoise(errCode),
					denoise(errMessage)
				].filter(Boolean);
				const bounded = buildBoundedToolResultText(errorParts, bodyText);
				if (bounded.length > 0) {
					const isError = event.isError === true || msg?.isError === true || errorParts.length > 0 || ERROR_HINT_RE.test(bounded);
					toolResults.push({
						seq: event.seq,
						turn,
						isError,
						text: bounded
					});
				}
				break;
			}
			case "todo/write": {
				const data = isRecord(event.data) ? event.data : void 0;
				const parts = [];
				if (typeof event.text === "string" && event.text.length > 0) parts.push(event.text);
				else if (data && Array.isArray(data.todos)) for (const todo of data.todos) {
					if (!isRecord(todo)) continue;
					if (typeof todo.status === "string") parts.push(todo.status);
					if (typeof todo.content === "string") parts.push(todo.content);
				}
				const cleaned = denoise(joinNonEmpty(parts));
				if (cleaned.length > 0) messages.push({
					seq: event.seq,
					turn,
					isCheckpoint: false,
					text: truncateUtf8Bytes(cleaned, MESSAGE_ENTRY_MAX_BYTES)
				});
				break;
			}
			case "turn/end": {
				const cleaned = denoise(typeof event.text === "string" && event.text.length > 0 ? event.text : readTurnEndText(isRecord(event.data) ? event.data : void 0));
				if (cleaned.length > 0) messages.push({
					seq: event.seq,
					turn,
					isCheckpoint: false,
					text: truncateUtf8Bytes(cleaned, MESSAGE_ENTRY_MAX_BYTES)
				});
				break;
			}
		}
	}
	const message = packMessages(messages);
	const toolCall = packToolCalls(toolCalls);
	const toolResult = includeToolResult ? packToolResults(toolResults) : "";
	const eventCount = typeof input.eventCount === "number" && Number.isFinite(input.eventCount) ? input.eventCount : input.events.length;
	return {
		title,
		message,
		toolCall,
		toolResult,
		toolResultIndexed: includeToolResult,
		lastIndexedSeq,
		eventCount,
		dedupedToolCallCount,
		droppedNoisyChars
	};
}
/**
* Estimate the logical index byte footprint of one session row plus its 4
* tokenized FTS5 buckets.
*/
function estimateBucketsIndexBytes(buckets, meta = {}) {
	const titleBytes = utf8ByteLength(meta.titleTokens ?? buckets.title);
	const messageBytes = utf8ByteLength(meta.messageTokens ?? buckets.message);
	const toolCallBytes = utf8ByteLength(meta.toolCallTokens ?? buckets.toolCall);
	const toolResultBytes = utf8ByteLength(meta.toolResultTokens ?? buckets.toolResult);
	const metaBytes = utf8ByteLength(meta.sessionId ?? "") + utf8ByteLength(meta.title ?? buckets.title) + 256;
	return titleBytes + messageBytes + toolCallBytes + toolResultBytes + metaBytes;
}
// lib/types/server/query/db.js
/**
* Schema v1 SQLite + contentless FTS5 storage layer built on `node:sqlite`.
*
* Zero `@deepseek-ai/*` runtime dependencies so this runs directly inside the
* isolated `worker_threads` single-writer worker.
*
* IMPORTANT: SQLite 3.54.1 disables double-quoted string literals (DQS).
* Every SQL string literal in this module MUST use single quotes (`'...'`).
*/
const SEARCH_SCHEMA_VERSION = "1";
const REQUIRED_V1_TABLES = [
	"search_meta",
	"workspace_generation",
	"workspace_index_config_fallback",
	"indexed_sessions",
	"indexed_session_fts"
];
const DROP_ORDER_TABLES = [
	"indexed_docs",
	"indexed_session_fts",
	"indexed_sessions",
	"workspace_generation",
	"workspace_index_config_fallback",
	"search_meta"
];
const VALID_BUCKET_COLUMNS = new Set(ALL_FTS_BUCKET_COLUMNS);
function isMemoryDatabasePath(dbPath) {
	return dbPath === ":memory:" || dbPath.startsWith("file::memory:");
}
function safeStatSize(path) {
	try {
		return statSync(path).size;
	} catch {
		return 0;
	}
}
function getDatabaseFileSizes(dbPath) {
	if (isMemoryDatabasePath(dbPath)) return {
		mainBytes: 0,
		walBytes: 0,
		shmBytes: 0,
		totalBytes: 0
	};
	const mainBytes = safeStatSize(dbPath);
	const walBytes = safeStatSize(`${dbPath}-wal`);
	const shmBytes = safeStatSize(`${dbPath}-shm`);
	return {
		mainBytes,
		walBytes,
		shmBytes,
		totalBytes: mainBytes + walBytes + shmBytes
	};
}
function quoteIdentifier(name) {
	return `"${name.replaceAll("\"", "\"\"")}"`;
}
function listUserTables(raw) {
	return raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((row) => row.name);
}
function readMetaValue(raw, key) {
	const row = raw.prepare("SELECT value FROM search_meta WHERE key = ?").get(key);
	return typeof row?.value === "string" ? row.value : null;
}
function parseNullableTimestamp(value) {
	if (value === null) return null;
	const parsed = Number(value);
	if (!Number.isFinite(parsed) || parsed <= 0) return null;
	return parsed;
}
function parseNonNegativeInt(value) {
	if (value === null) return 0;
	const parsed = Number.parseInt(value, 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}
function needsCleanRebuild(raw, tables) {
	if (tables.length === 0) return false;
	const tableSet = new Set(tables);
	if (tableSet.has("indexed_docs")) return true;
	if (!tableSet.has("search_meta")) return true;
	for (const required of REQUIRED_V1_TABLES) if (!tableSet.has(required)) return true;
	return readMetaValue(raw, "schema_version") !== "1";
}
function dropAllUserTables(raw) {
	for (const table of DROP_ORDER_TABLES) raw.exec(`DROP TABLE IF EXISTS ${quoteIdentifier(table)}`);
	const leftovers = listUserTables(raw);
	for (const table of leftovers) {
		if (table.startsWith("indexed_docs_") || table.startsWith("indexed_session_fts_")) continue;
		raw.exec(`DROP TABLE IF EXISTS ${quoteIdentifier(table)}`);
	}
	const finalLeftovers = listUserTables(raw);
	for (const table of finalLeftovers) raw.exec(`DROP TABLE IF EXISTS ${quoteIdentifier(table)}`);
}
function createV1Schema(raw, tokenizerVersion) {
	raw.exec(`
    CREATE TABLE IF NOT EXISTS search_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) STRICT
  `);
	raw.exec(`
    CREATE TABLE IF NOT EXISTS workspace_generation (
      workspace_id TEXT PRIMARY KEY,
      generation INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    ) STRICT
  `);
	raw.exec(`
    CREATE TABLE IF NOT EXISTS workspace_index_config_fallback (
      workspace_id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 0,
      include_tool_result INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    ) STRICT
  `);
	raw.exec(`
    CREATE TABLE IF NOT EXISTS indexed_sessions (
      fts_rowid INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL UNIQUE,
      workspace_id TEXT NOT NULL,
      cwd TEXT,
      title TEXT NOT NULL DEFAULT '',
      origin TEXT,
      parent_session TEXT,
      created_at INTEGER NOT NULL,
      is_seeded INTEGER NOT NULL DEFAULT 0,
      delegation_depth INTEGER,
      agent_preset TEXT,
      version INTEGER NOT NULL DEFAULT 4,
      revision TEXT NOT NULL,
      live INTEGER NOT NULL DEFAULT 0,
      persisted INTEGER NOT NULL DEFAULT 1,
      last_indexed_seq INTEGER NOT NULL DEFAULT -1,
      event_count INTEGER NOT NULL DEFAULT 0,
      tool_result_indexed INTEGER NOT NULL DEFAULT 0,
      indexed_bytes_estimate INTEGER NOT NULL DEFAULT 0,
      tokenizer_version TEXT NOT NULL,
      session_generation INTEGER NOT NULL DEFAULT 1,
      indexed_at INTEGER NOT NULL
    ) STRICT
  `);
	raw.exec("CREATE INDEX IF NOT EXISTS idx_indexed_sessions_ws ON indexed_sessions(workspace_id)");
	raw.exec("CREATE INDEX IF NOT EXISTS idx_indexed_sessions_ws_created ON indexed_sessions(workspace_id, created_at DESC)");
	raw.exec("CREATE INDEX IF NOT EXISTS idx_indexed_sessions_parent ON indexed_sessions(parent_session) WHERE parent_session IS NOT NULL");
	raw.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS indexed_session_fts USING fts5(
      title_tokens,
      message_tokens,
      tool_call_tokens,
      tool_result_tokens,
      content='',
      contentless_delete=1,
      tokenize='${FTS_TOKENIZER_NAME} remove_diacritics 2'
    )
  `);
	const insertMeta = raw.prepare("INSERT OR IGNORE INTO search_meta (key, value) VALUES (?, ?)");
	insertMeta.run("schema_version", "1");
	insertMeta.run("tokenizer_version", tokenizerVersion);
	insertMeta.run("deleted_since_optimize", "0");
	insertMeta.run("last_optimize_at", "0");
	insertMeta.run("last_vacuum_at", "0");
}
function mapSessionRow(row) {
	return {
		ftsRowid: row.fts_rowid,
		sessionId: row.session_id,
		workspaceId: row.workspace_id,
		cwd: row.cwd,
		title: row.title,
		origin: row.origin,
		parentSession: row.parent_session,
		createdAt: row.created_at,
		isSeeded: row.is_seeded === 1,
		delegationDepth: row.delegation_depth,
		agentPreset: row.agent_preset,
		version: row.version,
		revision: row.revision,
		live: row.live === 1,
		persisted: row.persisted === 1,
		lastIndexedSeq: row.last_indexed_seq,
		eventCount: row.event_count,
		toolResultIndexed: row.tool_result_indexed === 1,
		indexedBytesEstimate: row.indexed_bytes_estimate,
		tokenizerVersion: row.tokenizer_version,
		sessionGeneration: row.session_generation,
		indexedAt: row.indexed_at
	};
}
function scopeMatchExpressionIfNeeded(ftsMatch, columns) {
	if (!columns || columns.length === 0) return ftsMatch;
	const uniqueCols = [];
	const seen = /* @__PURE__ */ new Set();
	for (const col of columns) {
		if (!VALID_BUCKET_COLUMNS.has(col)) throw new Error(`Unknown FTS bucket column: ${col}`);
		if (!seen.has(col)) {
			seen.add(col);
			uniqueCols.push(col);
		}
	}
	if (uniqueCols.length === 0 || uniqueCols.length === ALL_FTS_BUCKET_COLUMNS.length) return ftsMatch;
	if (uniqueCols.some((c) => ftsMatch.includes(`${c} :`) || ftsMatch.includes(`${c}:`)) || ftsMatch.includes("{") && ftsMatch.includes("} :")) return ftsMatch;
	return buildBucketFtsMatchQuery({
		normalizedQuery: ftsMatch,
		ftsMatch,
		displayTerms: []
	}, uniqueCols);
}
function readPragmaNumber(raw, pragmaSql, key) {
	const value = raw.prepare(pragmaSql).get()?.[key];
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
/**
* Single-writer SQLite handle for the v1 search schema.
*
* Mutating methods run inside a `BEGIN IMMEDIATE` transaction, bump affected
* workspace generations (and the per-session generation on rewrite), and keep
* the FTS5 row in lockstep with `indexed_sessions`. Read methods are plain
* queries; the handle is owned by the worker thread and never opened here.
*/
var SearchDatabase = class {
	raw;
	dbPath;
	memory;
	journalMode;
	tokenizerVersion;
	closed = false;
	constructor(raw, dbPath, journalMode, tokenizerVersion) {
		this.raw = raw;
		this.dbPath = dbPath;
		this.memory = isMemoryDatabasePath(dbPath);
		this.journalMode = journalMode;
		this.tokenizerVersion = tokenizerVersion;
	}
	setMeta(key, value) {
		const stmt = this.raw.prepare("INSERT INTO search_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
		stmt.setReadBigInts(true);
		stmt.run(key, value);
	}
	getDeletedSinceOptimize() {
		return parseNonNegativeInt(readMetaValue(this.raw, "deleted_since_optimize"));
	}
	bumpDeletedSinceOptimize(delta) {
		const next = this.getDeletedSinceOptimize() + Math.max(0, delta);
		this.setMeta("deleted_since_optimize", String(next));
		return next;
	}
	bumpWorkspaceGeneration(workspaceId, now) {
		const stmt = this.raw.prepare("INSERT INTO workspace_generation (workspace_id, generation, updated_at) VALUES (?, 1, ?) ON CONFLICT(workspace_id) DO UPDATE SET generation = generation + 1, updated_at = excluded.updated_at RETURNING generation");
		stmt.setReadBigInts(true);
		const row = stmt.get(workspaceId, now);
		return Number(row.generation);
	}
	runInTransaction(fn) {
		this.raw.exec("BEGIN IMMEDIATE");
		try {
			const result = fn();
			this.raw.exec("COMMIT");
			return result;
		} catch (error) {
			try {
				this.raw.exec("ROLLBACK");
			} catch {}
			throw error;
		}
	}
	/** SQLite `PRAGMA data_version`; changes when another connection commits. */
	getDataVersion() {
		return readPragmaNumber(this.raw, "PRAGMA data_version", "data_version");
	}
	getAutoVacuumMode() {
		return readPragmaNumber(this.raw, "PRAGMA auto_vacuum", "auto_vacuum");
	}
	/** Generation counter per workspace, defaulting to 0 for unseen ids. */
	getWorkspaceGenerations(workspaceIds) {
		const result = {};
		if (workspaceIds !== void 0) {
			if (workspaceIds.length === 0) return result;
			for (let i = 0; i < workspaceIds.length; i += 500) {
				const chunk = workspaceIds.slice(i, i + 500);
				const placeholders = chunk.map(() => "?").join(", ");
				const rows = this.raw.prepare(`SELECT workspace_id, generation FROM workspace_generation WHERE workspace_id IN (${placeholders})`).all(...chunk);
				for (const row of rows) result[row.workspace_id] = row.generation;
			}
			for (const id of workspaceIds) if (!(id in result)) result[id] = 0;
			return result;
		}
		const rows = this.raw.prepare("SELECT workspace_id, generation FROM workspace_generation").all();
		for (const row of rows) result[row.workspace_id] = row.generation;
		return result;
	}
	getIndexedSession(sessionId) {
		const row = this.raw.prepare("SELECT * FROM indexed_sessions WHERE session_id = ?").get(sessionId);
		return row ? mapSessionRow(row) : null;
	}
	listIndexedSessionsForWorkspace(workspaceId) {
		return this.raw.prepare("SELECT * FROM indexed_sessions WHERE workspace_id = ? ORDER BY created_at DESC, session_id ASC").all(workspaceId).map(mapSessionRow);
	}
	/**
	* Tokenize and upsert a batch of sessions atomically. CPU work runs before
	* the transaction; inside, each rewritten session deletes its old FTS row,
	* increments its session generation, and bumps every affected workspace
	* generation.
	*/
	writeSessionsBatch(workspaceId, sessions, includeToolResult) {
		if (sessions.length === 0) return {
			writtenCount: 0,
			deletedCount: 0,
			workspaceGenerations: {},
			sessions: [],
			deletedSinceOptimize: this.getDeletedSinceOptimize()
		};
		const prepared = sessions.map((session) => {
			const buckets = extractSessionBuckets(session, { includeToolResult });
			const titleTokens = tokenizeForIndex(buckets.title);
			const messageTokens = tokenizeForIndex(buckets.message);
			const toolCallTokens = tokenizeForIndex(buckets.toolCall);
			const toolResultTokens = includeToolResult ? tokenizeForIndex(buckets.toolResult) : "";
			return {
				session,
				buckets,
				titleTokens,
				messageTokens,
				toolCallTokens,
				toolResultTokens,
				indexedBytesEstimate: estimateBucketsIndexBytes(buckets, {
					titleTokens,
					messageTokens,
					toolCallTokens,
					toolResultTokens,
					sessionId: session.sessionId,
					title: buckets.title
				})
			};
		});
		const now = Date.now();
		return this.runInTransaction(() => {
			const selectExisting = this.raw.prepare("SELECT fts_rowid, workspace_id, session_generation FROM indexed_sessions WHERE session_id = ?");
			const deleteFts = this.raw.prepare("DELETE FROM indexed_session_fts WHERE rowid = ?");
			deleteFts.setReadBigInts(true);
			const deleteSession = this.raw.prepare("DELETE FROM indexed_sessions WHERE fts_rowid = ?");
			deleteSession.setReadBigInts(true);
			const insertSession = this.raw.prepare(`
        INSERT INTO indexed_sessions (
          session_id,
          workspace_id,
          cwd,
          title,
          origin,
          parent_session,
          created_at,
          is_seeded,
          delegation_depth,
          agent_preset,
          version,
          revision,
          live,
          persisted,
          last_indexed_seq,
          event_count,
          tool_result_indexed,
          indexed_bytes_estimate,
          tokenizer_version,
          session_generation,
          indexed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
			const insertFts = this.raw.prepare(`
        INSERT INTO indexed_session_fts (
          rowid,
          title_tokens,
          message_tokens,
          tool_call_tokens,
          tool_result_tokens
        ) VALUES (?, ?, ?, ?, ?)
      `);
			insertFts.setReadBigInts(true);
			const affectedWorkspaces = /* @__PURE__ */ new Set();
			const writtenResults = [];
			let deletedCount = 0;
			for (const item of prepared) {
				const { session, buckets } = item;
				const targetWorkspaceId = session.workspaceId || workspaceId;
				const existing = selectExisting.get(session.sessionId);
				let nextSessionGeneration = 1;
				if (existing) {
					deleteFts.run(existing.fts_rowid);
					deleteSession.run(existing.fts_rowid);
					nextSessionGeneration = existing.session_generation + 1;
					deletedCount += 1;
					affectedWorkspaces.add(existing.workspace_id);
				}
				const insertRes = insertSession.run(session.sessionId, targetWorkspaceId, session.cwd, buckets.title, session.origin, session.parentSession, session.createdAt, session.isSeeded ? 1 : 0, session.delegationDepth, session.agentPreset, session.version, session.revision, session.live ? 1 : 0, session.persisted ? 1 : 0, buckets.lastIndexedSeq, buckets.eventCount, buckets.toolResultIndexed ? 1 : 0, item.indexedBytesEstimate, this.tokenizerVersion, nextSessionGeneration, now);
				const ftsRowid = Number(insertRes.lastInsertRowid);
				insertFts.run(ftsRowid, item.titleTokens, item.messageTokens, item.toolCallTokens, item.toolResultTokens);
				affectedWorkspaces.add(targetWorkspaceId);
				writtenResults.push({
					sessionId: session.sessionId,
					workspaceId: targetWorkspaceId,
					ftsRowid,
					sessionGeneration: nextSessionGeneration,
					lastIndexedSeq: buckets.lastIndexedSeq,
					eventCount: buckets.eventCount,
					indexedBytesEstimate: item.indexedBytesEstimate,
					dedupedToolCallCount: buckets.dedupedToolCallCount,
					droppedNoisyChars: buckets.droppedNoisyChars
				});
			}
			const deletedSinceOptimize = deletedCount > 0 ? this.bumpDeletedSinceOptimize(deletedCount) : this.getDeletedSinceOptimize();
			const workspaceGenerations = {};
			for (const wsId of affectedWorkspaces) workspaceGenerations[wsId] = this.bumpWorkspaceGeneration(wsId, now);
			return {
				writtenCount: writtenResults.length,
				deletedCount,
				workspaceGenerations,
				sessions: writtenResults,
				deletedSinceOptimize
			};
		});
	}
	/**
	* Delete indexed rows for the given session ids atomically and bump the
	* generations of workspaces that lost a row.
	*/
	deleteSessions(sessionIds) {
		const uniqueIds = [...new Set(sessionIds.filter((id) => id.length > 0))];
		if (uniqueIds.length === 0) return {
			deletedIds: [],
			deletedCount: 0,
			workspaceGenerations: {},
			deletedSinceOptimize: this.getDeletedSinceOptimize()
		};
		const now = Date.now();
		return this.runInTransaction(() => {
			const deleteFts = this.raw.prepare("DELETE FROM indexed_session_fts WHERE rowid = ?");
			deleteFts.setReadBigInts(true);
			const deleteSession = this.raw.prepare("DELETE FROM indexed_sessions WHERE fts_rowid = ?");
			deleteSession.setReadBigInts(true);
			const deletedIds = [];
			const affectedWorkspaces = /* @__PURE__ */ new Set();
			for (let i = 0; i < uniqueIds.length; i += 500) {
				const chunk = uniqueIds.slice(i, i + 500);
				const placeholders = chunk.map(() => "?").join(", ");
				const rows = this.raw.prepare(`SELECT fts_rowid, session_id, workspace_id FROM indexed_sessions WHERE session_id IN (${placeholders})`).all(...chunk);
				for (const row of rows) {
					deleteFts.run(row.fts_rowid);
					deleteSession.run(row.fts_rowid);
					deletedIds.push(row.session_id);
					affectedWorkspaces.add(row.workspace_id);
				}
			}
			const deletedSinceOptimize = deletedIds.length > 0 ? this.bumpDeletedSinceOptimize(deletedIds.length) : this.getDeletedSinceOptimize();
			const workspaceGenerations = {};
			for (const wsId of affectedWorkspaces) workspaceGenerations[wsId] = this.bumpWorkspaceGeneration(wsId, now);
			return {
				deletedIds,
				deletedCount: deletedIds.length,
				workspaceGenerations,
				deletedSinceOptimize
			};
		});
	}
	/**
	* Remove every indexed session in a workspace atomically. When the table is
	* emptied, the contentless FTS5 index is reset with `delete-all`.
	*/
	clearWorkspace(workspaceId) {
		const now = Date.now();
		return this.runInTransaction(() => {
			const rows = this.raw.prepare("SELECT fts_rowid FROM indexed_sessions WHERE workspace_id = ?").all(workspaceId);
			const deleteFts = this.raw.prepare("DELETE FROM indexed_session_fts WHERE rowid = ?");
			deleteFts.setReadBigInts(true);
			for (const row of rows) deleteFts.run(row.fts_rowid);
			const deleteWorkspaceSessions = this.raw.prepare("DELETE FROM indexed_sessions WHERE workspace_id = ?");
			deleteWorkspaceSessions.setReadBigInts(true);
			deleteWorkspaceSessions.run(workspaceId);
			const remaining = this.raw.prepare("SELECT COUNT(*) AS cnt FROM indexed_sessions").get();
			let usedDeleteAll = false;
			if (remaining.cnt === 0) {
				this.raw.exec("INSERT INTO indexed_session_fts(indexed_session_fts) VALUES('delete-all')");
				usedDeleteAll = true;
			}
			const deletedSinceOptimize = rows.length > 0 ? this.bumpDeletedSinceOptimize(rows.length) : this.getDeletedSinceOptimize();
			const workspaceGeneration = this.bumpWorkspaceGeneration(workspaceId, now);
			return {
				workspaceId,
				deletedCount: rows.length,
				usedDeleteAll,
				workspaceGeneration,
				deletedSinceOptimize
			};
		});
	}
	/**
	* Recall candidate sessions matching an FTS5 expression, optionally scoped
	* to workspaces/origins and ordered by weighted BM25 then recency.
	*/
	queryCandidates(input) {
		if (input.workspaceIds !== void 0 && input.workspaceIds.length === 0) return [];
		const safeLimit = Math.max(1, Math.min(500, Math.trunc(input.limit)));
		const matchExpr = scopeMatchExpressionIfNeeded(input.ftsMatch, input.columns);
		const whereParts = ["indexed_session_fts MATCH ?"];
		const params = [matchExpr];
		if (input.workspaceIds !== void 0) {
			const placeholders = input.workspaceIds.map(() => "?").join(", ");
			whereParts.push(`s.workspace_id IN (${placeholders})`);
			params.push(...input.workspaceIds);
		}
		if (input.origins !== void 0 && input.origins.length > 0) {
			const includeRoot = input.origins.includes("root");
			const nonRoot = input.origins.filter((o) => o !== "root");
			const originClauses = [];
			if (nonRoot.length > 0) {
				const placeholders = nonRoot.map(() => "?").join(", ");
				originClauses.push(`s.origin IN (${placeholders})`);
				params.push(...nonRoot);
			}
			if (includeRoot) originClauses.push("s.origin IS NULL");
			if (originClauses.length === 0) return [];
			whereParts.push(`(${originClauses.join(" OR ")})`);
		}
		params.push(safeLimit);
		const sql = `
      SELECT
        s.*,
        bm25(indexed_session_fts, 5.0, 2.0, 1.5, 1.0) AS bm25_score
      FROM indexed_session_fts
      JOIN indexed_sessions s ON s.fts_rowid = indexed_session_fts.rowid
      WHERE ${whereParts.join(" AND ")}
      ORDER BY bm25_score ASC, s.created_at DESC, s.session_id ASC
      LIMIT ?
    `;
		return this.raw.prepare(sql).all(...params).map((row) => ({
			...mapSessionRow(row),
			bm25Score: row.bm25_score
		}));
	}
	/**
	* Optimize the FTS5 index and reclaim space with a full VACUUM when
	* fragmentation/reclaimable thresholds are met, else incremental vacuum.
	*/
	compact(options = {}) {
		const before = this.getDbStats();
		const now = Date.now();
		this.raw.exec("INSERT INTO indexed_session_fts(indexed_session_fts) VALUES('optimize')");
		this.setMeta("last_optimize_at", String(now));
		this.setMeta("deleted_since_optimize", "0");
		const mid = this.getDbStats();
		const shouldFullVacuum = options.forceFullVacuum === true || mid.dbSizeBytes > 0 && mid.reclaimableBytes / mid.dbSizeBytes >= .3 && mid.reclaimableBytes >= 8388608;
		let mode = "incremental";
		if (shouldFullVacuum) {
			mode = "vacuum";
			this.raw.exec("VACUUM");
			this.setMeta("last_vacuum_at", String(now));
		} else {
			const pages = Math.max(0, Math.trunc(options.incrementalPages ?? 0));
			this.raw.exec(`PRAGMA incremental_vacuum(${pages})`);
		}
		if (!this.memory && this.journalMode === "wal") this.raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
		const after = this.getDbStats();
		return {
			mode,
			before,
			after,
			reclaimedBytes: Math.max(0, before.dbSizeBytes - after.dbSizeBytes)
		};
	}
	/** Snapshot of file sizes, page/freelist counters, and metadata timestamps. */
	getDbStats() {
		const fileSizes = getDatabaseFileSizes(this.dbPath);
		const pageCount = readPragmaNumber(this.raw, "PRAGMA page_count", "page_count");
		const freelistPages = readPragmaNumber(this.raw, "PRAGMA freelist_count", "freelist_count");
		const pageSize = readPragmaNumber(this.raw, "PRAGMA page_size", "page_size");
		const logicalIndexBytes = this.raw.prepare("SELECT COALESCE(SUM(indexed_bytes_estimate), 0) AS total FROM indexed_sessions").get()?.total ?? 0;
		const reclaimableBytes = freelistPages * pageSize + fileSizes.walBytes;
		return {
			dbPath: this.memory ? null : this.dbPath,
			dbSizeBytes: fileSizes.totalBytes,
			logicalIndexBytes,
			reclaimableBytes,
			pageCount,
			freelistPages,
			pageSize,
			schemaVersion: readMetaValue(this.raw, "schema_version") ?? "1",
			tokenizerVersion: readMetaValue(this.raw, "tokenizer_version") ?? this.tokenizerVersion,
			lastOptimizeAt: parseNullableTimestamp(readMetaValue(this.raw, "last_optimize_at")),
			lastVacuumAt: parseNullableTimestamp(readMetaValue(this.raw, "last_vacuum_at")),
			deletedSinceOptimize: this.getDeletedSinceOptimize()
		};
	}
	getWorkspaceSummaryStats() {
		return this.raw.prepare(`SELECT
          s.workspace_id,
          COUNT(*) AS session_count,
          COALESCE(SUM(s.indexed_bytes_estimate), 0) AS logical_index_bytes,
          SUM(CASE WHEN s.tool_result_indexed = 1 THEN 1 ELSE 0 END) AS tool_result_indexed_count,
          SUM(CASE WHEN s.tokenizer_version != ? THEN 1 ELSE 0 END) AS needs_rebuild_count,
          MAX(s.indexed_at) AS last_indexed_at,
          COALESCE(g.generation, 0) AS generation
        FROM indexed_sessions s
        LEFT JOIN workspace_generation g ON g.workspace_id = s.workspace_id
        GROUP BY s.workspace_id
        ORDER BY s.workspace_id ASC`).all(this.tokenizerVersion).map((row) => ({
			workspaceId: row.workspace_id,
			sessionCount: row.session_count,
			logicalIndexBytes: row.logical_index_bytes,
			toolResultIndexedCount: row.tool_result_indexed_count,
			needsTokenizerRebuildCount: row.needs_rebuild_count,
			lastIndexedAt: row.last_indexed_at,
			generation: row.generation
		}));
	}
	getFallbackWorkspaceConfig(workspaceId) {
		const row = this.raw.prepare("SELECT workspace_id, enabled, include_tool_result, updated_at FROM workspace_index_config_fallback WHERE workspace_id = ?").get(workspaceId);
		if (!row) return null;
		return {
			workspaceId: row.workspace_id,
			enabled: row.enabled === 1,
			includeToolResult: row.include_tool_result === 1,
			updatedAt: row.updated_at
		};
	}
	listFallbackWorkspaceConfigs() {
		return this.raw.prepare("SELECT workspace_id, enabled, include_tool_result, updated_at FROM workspace_index_config_fallback ORDER BY workspace_id ASC").all().map((row) => ({
			workspaceId: row.workspace_id,
			enabled: row.enabled === 1,
			includeToolResult: row.include_tool_result === 1,
			updatedAt: row.updated_at
		}));
	}
	upsertFallbackWorkspaceConfig(input) {
		const stmt = this.raw.prepare(`INSERT INTO workspace_index_config_fallback (
        workspace_id, enabled, include_tool_result, updated_at
      ) VALUES (?, ?, ?, ?)
      ON CONFLICT(workspace_id) DO UPDATE SET
        enabled = excluded.enabled,
        include_tool_result = excluded.include_tool_result,
        updated_at = excluded.updated_at`);
		stmt.setReadBigInts(true);
		stmt.run(input.workspaceId, input.enabled ? 1 : 0, input.includeToolResult ? 1 : 0, input.updatedAt);
	}
	deleteFallbackWorkspaceConfig(workspaceId) {
		const stmt = this.raw.prepare("DELETE FROM workspace_index_config_fallback WHERE workspace_id = ?");
		stmt.setReadBigInts(true);
		const res = stmt.run(workspaceId);
		return Number(res.changes) > 0;
	}
	/** Close the underlying SQLite handle once; repeated calls are no-ops. */
	close() {
		if (this.closed) return;
		this.closed = true;
		this.raw.close();
	}
};
/**
* Open and initialize the Schema v1 search database.
*
* If a legacy schema (e.g. `indexed_docs` or `schema_version !== '1'`) is
* detected on a non-empty database, performs a clean v1 rebuild: drops all old
* tables, switches `auto_vacuum = INCREMENTAL`, executes a full `VACUUM` to
* immediately reclaim freelist pages, and recreates the clean v1 schema.
*/
function openSearchDatabase(dbPath, options = {}) {
	const memory = isMemoryDatabasePath(dbPath);
	const journalMode = options.journalMode ?? "wal";
	const tokenizerVersion = options.tokenizerVersion ?? "zh-v1-unicode61";
	const busyTimeoutMs = Math.max(0, Math.trunc(options.busyTimeoutMs ?? 5e3));
	if (!memory) mkdirSync(dirname(dbPath), {
		recursive: true,
		mode: 448
	});
	const beforeSizes = getDatabaseFileSizes(dbPath);
	const raw = new DatabaseSync(dbPath);
	let rebuilt = false;
	let reclaimedBytesOnRebuild = 0;
	try {
		raw.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
		const existingTables = listUserTables(raw);
		if (existingTables.length === 0) {
			raw.exec("PRAGMA auto_vacuum = INCREMENTAL");
			if (!memory) raw.exec(`PRAGMA journal_mode = ${journalMode.toUpperCase()}`);
			raw.exec("PRAGMA synchronous = NORMAL");
			createV1Schema(raw, tokenizerVersion);
		} else if (needsCleanRebuild(raw, existingTables)) {
			rebuilt = true;
			dropAllUserTables(raw);
			raw.exec("PRAGMA auto_vacuum = INCREMENTAL");
			raw.exec("VACUUM");
			if (!memory) raw.exec(`PRAGMA journal_mode = ${journalMode.toUpperCase()}`);
			raw.exec("PRAGMA synchronous = NORMAL");
			createV1Schema(raw, tokenizerVersion);
			if (!memory && journalMode === "wal") raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
			const afterSizes = getDatabaseFileSizes(dbPath);
			reclaimedBytesOnRebuild = Math.max(0, beforeSizes.totalBytes - afterSizes.totalBytes);
		} else {
			if (!memory) raw.exec(`PRAGMA journal_mode = ${journalMode.toUpperCase()}`);
			raw.exec("PRAGMA synchronous = NORMAL");
			createV1Schema(raw, tokenizerVersion);
		}
		return {
			db: new SearchDatabase(raw, dbPath, journalMode, tokenizerVersion),
			rebuilt,
			reclaimedBytesOnRebuild
		};
	} catch (error) {
		try {
			raw.close();
		} catch {}
		throw error;
	}
}
// lib/types/server/query/tokenizer.js
/**
* CJK-aware tokenization, safe FTS5 query parsing, and raw-text snippet
* generation built on Node's built-in `Intl.Segmenter('zh', { granularity: 'word' })`.
*/
/**
* Validate and compile a user search query into a safe FTS5 MATCH expression.
*/
function parseSearchQuery(rawQuery) {
	try {
		return parseSearchQueryCore(rawQuery);
	} catch (error) {
		if (error instanceof InvalidSearchQueryError) throw new SessionQueryError(error.message, error.code);
		throw error;
	}
}
/**
* Build a bounded plain-text excerpt from raw document text and session title,
* preserving original wording (never returning tokenized text).
*/
function buildSnippet(rawText, title, terms, maxChars = 240) {
	return buildSnippet$1(rawText, title, terms, maxChars);
}
// lib/types/server/query/worker-client.js
/**
* Main-thread RPC client for the isolated SQLite `worker_threads` worker.
*
* Provides request/response correlation, timeouts, event subscriptions, crash
* recovery with exponential backoff (`1s -> 2s -> 5s -> 15s -> 30s`),
* `degraded` state after 5 consecutive failures, manual `retryRestart()`, and
* clean handle-free `close()`.
*/
/** Exponential backoff schedule between consecutive crash restarts. */
const DEFAULT_RESTART_DELAYS_MS = [
	1e3,
	2e3,
	5e3,
	15e3,
	3e4
];
/** RPC failure carrying the worker-side error code. */
var WorkerRpcError = class extends Error {
	code;
	constructor(code, message) {
		super(message);
		this.name = "WorkerRpcError";
		this.code = code;
	}
};
/**
* Resolve the worker entry script for both bundled `lib/query.js`
* (`./query-worker.js`) and direct source execution under `node --test`
* (`./worker.ts`).
*/
function resolveDefaultWorkerUrl() {
	for (const rel of [
		"./query-worker.js",
		"./worker.js",
		"./worker.ts"
	]) {
		const url = new URL(rel, import.meta.url);
		if (existsSync(fileURLToPath(url))) return url;
	}
	return new URL("./query-worker.js", import.meta.url);
}
/**
* Main-thread RPC client for the isolated SQLite worker.
*
* Every request is correlated by id and bounded by a timeout. If the worker
* exits unexpectedly, pending requests reject and the client restarts it with
* the configured backoff; after the backoff schedule is exhausted it enters
* `degraded` and rejects further calls until {@link retryRestart} succeeds.
* {@link close} rejects pending work, asks for a graceful shutdown, and falls
* back to terminating the thread.
*/
var QueryWorkerClient = class {
	workerUrl;
	requestTimeoutMs;
	shutdownTimeoutMs;
	restartDelaysMs;
	onStateChange;
	onReady;
	worker = null;
	nextId = 1;
	pending = /* @__PURE__ */ new Map();
	listeners = /* @__PURE__ */ new Set();
	initParams = null;
	state = "stopped";
	lastError = null;
	restartCount = 0;
	consecutiveFailures = 0;
	restartTimer = null;
	closing = false;
	closePromise = null;
	constructor(options = {}) {
		this.workerUrl = options.workerUrl ?? resolveDefaultWorkerUrl();
		this.requestTimeoutMs = options.requestTimeoutMs ?? 3e4;
		this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? 3e3;
		this.restartDelaysMs = options.restartDelaysMs ?? DEFAULT_RESTART_DELAYS_MS;
		this.onStateChange = options.onStateChange;
		this.onReady = options.onReady;
	}
	get workerState() {
		return this.state;
	}
	get totalRestarts() {
		return this.restartCount;
	}
	get failureCount() {
		return this.consecutiveFailures;
	}
	get currentError() {
		return this.lastError;
	}
	onEvent(listener) {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}
	setState(next, error = null) {
		this.state = next;
		this.lastError = error;
		this.onStateChange?.(next, error);
	}
	clearRestartTimer() {
		if (this.restartTimer !== null) {
			clearTimeout(this.restartTimer);
			this.restartTimer = null;
		}
	}
	emitEvent(event) {
		for (const listener of this.listeners) try {
			listener(event);
		} catch {}
	}
	rejectAllPending(code, message) {
		for (const [id, entry] of this.pending.entries()) {
			if (entry.timer !== null) clearTimeout(entry.timer);
			this.pending.delete(id);
			entry.reject(new WorkerRpcError(code, message));
		}
	}
	spawnWorker() {
		const url = typeof this.workerUrl === "string" ? new URL(this.workerUrl) : this.workerUrl;
		const worker = new Worker(url);
		this.worker = worker;
		worker.on("message", (raw) => {
			if (this.worker !== worker) return;
			if (raw.kind === "event") {
				this.emitEvent(raw.event);
				return;
			}
			const response = raw.response;
			const entry = this.pending.get(response.id);
			if (!entry) return;
			if (entry.timer !== null) clearTimeout(entry.timer);
			this.pending.delete(response.id);
			if (response.ok) entry.resolve(response.data);
			else entry.reject(new WorkerRpcError(response.code, response.message));
		});
		worker.on("error", (error) => {
			if (this.worker !== worker) return;
			this.lastError = error.message;
			this.emitEvent({
				type: "log",
				level: "error",
				message: `worker error: ${error.message}`
			});
		});
		worker.on("exit", (code) => {
			if (this.worker !== worker) return;
			this.worker = null;
			if (this.closing) {
				this.rejectAllPending("WORKER_STOPPED", "Query worker stopped.");
				this.setState("stopped", null);
				return;
			}
			const reason = this.lastError ?? `Query worker exited unexpectedly with code ${code}.`;
			this.rejectAllPending("WORKER_CRASHED", reason);
			this.scheduleRestart(reason);
		});
		return worker;
	}
	scheduleRestart(reason) {
		if (this.closing) return;
		if (this.consecutiveFailures >= this.restartDelaysMs.length) {
			this.setState("degraded", reason);
			this.emitEvent({
				type: "log",
				level: "error",
				message: `worker entered degraded state after ${this.consecutiveFailures} failures: ${reason}`
			});
			return;
		}
		const delayMs = this.restartDelaysMs[this.consecutiveFailures] ?? 3e4;
		this.consecutiveFailures += 1;
		this.restartCount += 1;
		this.setState("restarting", reason);
		this.clearRestartTimer();
		this.restartTimer = setTimeout(() => {
			this.restartTimer = null;
			if (this.closing) return;
			this.startAndInit().catch((err) => {
				const msg = err instanceof Error ? err.message : String(err);
				this.lastError = msg;
				if (this.worker === null && !this.closing) this.scheduleRestart(msg);
			});
		}, delayMs);
		this.restartTimer.unref?.();
	}
	async startAndInit() {
		if (this.initParams === null) throw new WorkerRpcError("DB_NOT_INITIALIZED", "Worker init params missing.");
		if (this.worker === null) {
			this.setState(this.restartCount > 0 ? "restarting" : "starting", this.lastError);
			this.spawnWorker();
		}
		const result = await this.send({
			type: "init",
			dbPath: this.initParams.dbPath,
			journalMode: this.initParams.journalMode,
			tokenizerVersion: this.initParams.tokenizerVersion
		});
		this.consecutiveFailures = 0;
		this.setState("ready", null);
		this.onReady?.(result);
		return result;
	}
	/**
	* Open the worker database and start the worker. Resets backoff state so a
	* reused client starts fresh; init params are retained for crash restarts.
	*/
	async init(params) {
		this.closing = false;
		this.closePromise = null;
		this.clearRestartTimer();
		this.initParams = {
			dbPath: params.dbPath,
			journalMode: params.journalMode ?? "wal",
			tokenizerVersion: params.tokenizerVersion ?? "zh-v1-unicode61"
		};
		this.consecutiveFailures = 0;
		return this.startAndInit();
	}
	/**
	* Manually recover from a `degraded` or stopped state by resetting the
	* consecutive failure counter and restarting the worker.
	*/
	async retryRestart() {
		if (this.initParams === null) throw new WorkerRpcError("DB_NOT_INITIALIZED", "Cannot restart worker before init() has been called.");
		this.clearRestartTimer();
		this.closing = false;
		this.closePromise = null;
		this.consecutiveFailures = 0;
		if (this.worker !== null) {
			const stale = this.worker;
			this.worker = null;
			try {
				await stale.terminate();
			} catch {}
		}
		return this.startAndInit();
	}
	send(payload, timeoutMs = this.requestTimeoutMs) {
		if (this.closing && payload.type !== "shutdown") return Promise.reject(new WorkerRpcError("WORKER_STOPPED", "Query worker is closing."));
		if (this.worker === null) {
			const code = this.state === "degraded" ? "WORKER_DEGRADED" : "WORKER_UNAVAILABLE";
			return Promise.reject(new WorkerRpcError(code, this.lastError ?? `Query worker is ${this.state}.`));
		}
		const id = this.nextId++;
		const request = {
			...payload,
			id
		};
		return new Promise((resolve, reject) => {
			const timer = timeoutMs > 0 ? setTimeout(() => {
				const entry = this.pending.get(id);
				if (!entry) return;
				this.pending.delete(id);
				entry.reject(new WorkerRpcError("WORKER_TIMEOUT", `Worker request ${request.type} timed out after ${timeoutMs}ms.`));
			}, timeoutMs) : null;
			timer?.unref?.();
			this.pending.set(id, {
				resolve,
				reject,
				timer
			});
			try {
				this.worker.postMessage(request);
			} catch (error) {
				if (timer !== null) clearTimeout(timer);
				this.pending.delete(id);
				reject(new WorkerRpcError("WORKER_POST_FAILED", error instanceof Error ? error.message : String(error)));
			}
		});
	}
	queryCandidates(input) {
		return this.send({
			type: "queryCandidates",
			...input
		});
	}
	writeSessionsBatch(input) {
		return this.send({
			type: "writeSessionsBatch",
			...input
		});
	}
	deleteSessions(input) {
		return this.send({
			type: "deleteSessions",
			...input
		});
	}
	clearWorkspace(input) {
		return this.send({
			type: "clearWorkspace",
			...input
		});
	}
	compact(input) {
		return this.send({
			type: "compact",
			...input
		});
	}
	getDbStats() {
		return this.send({ type: "getDbStats" });
	}
	getDataVersion() {
		return this.send({ type: "getDataVersion" });
	}
	getWorkspaceGenerations(workspaceIds) {
		return this.send({
			type: "getWorkspaceGenerations",
			workspaceIds
		});
	}
	listIndexedSessionsForWorkspace(workspaceId) {
		return this.send({
			type: "listIndexedSessionsForWorkspace",
			workspaceId
		});
	}
	getIndexedSession(sessionId) {
		return this.send({
			type: "getIndexedSession",
			sessionId
		});
	}
	getWorkspaceSummaryStats() {
		return this.send({ type: "getWorkspaceSummaryStats" });
	}
	getFallbackWorkspaceConfig(workspaceId) {
		return this.send({
			type: "getFallbackWorkspaceConfig",
			workspaceId
		});
	}
	listFallbackWorkspaceConfigs() {
		return this.send({ type: "listFallbackWorkspaceConfigs" });
	}
	upsertFallbackWorkspaceConfig(config) {
		return this.send({
			type: "upsertFallbackWorkspaceConfig",
			config
		});
	}
	deleteFallbackWorkspaceConfig(workspaceId) {
		return this.send({
			type: "deleteFallbackWorkspaceConfig",
			workspaceId
		});
	}
	cancelTask(taskId) {
		return this.send({
			type: "cancelTask",
			taskId
		});
	}
	/**
	* Stop the worker: reject pending requests, send `shutdown`, and terminate
	* the thread if it does not exit within `shutdownTimeoutMs`.
	*/
	close() {
		if (this.closePromise !== null) return this.closePromise;
		this.closing = true;
		this.clearRestartTimer();
		const worker = this.worker;
		if (worker === null) {
			this.rejectAllPending("WORKER_STOPPED", "Query worker stopped.");
			this.setState("stopped", null);
			this.closePromise = Promise.resolve();
			return this.closePromise;
		}
		this.closePromise = new Promise((resolve) => {
			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				clearTimeout(killTimer);
				if (this.worker === worker) this.worker = null;
				this.rejectAllPending("WORKER_STOPPED", "Query worker stopped.");
				this.setState("stopped", null);
				resolve();
			};
			worker.once("exit", finish);
			const killTimer = setTimeout(() => {
				worker.terminate().finally(finish);
			}, this.shutdownTimeoutMs);
			killTimer.unref?.();
			this.send({ type: "shutdown" }, this.shutdownTimeoutMs).catch(() => {
				worker.terminate().finally(finish);
			});
		});
		return this.closePromise;
	}
};
const DEFAULT_TURN_END_DEBOUNCE_MS = 2500;
const DEFAULT_LONG_TURN_CHECKPOINT_MS = 6e4;
const DEFAULT_CHECKPOINT_INTERVAL_MS = 15e3;
const DEFAULT_BATCH_MAX_BYTES = 2097152;
const DEFAULT_LRU_MAX_BYTES = 16777216;
const DEFAULT_REALPATH_TTL_MS = 6e4;
const MESSAGE_BUCKET_COLUMNS = ["title_tokens", "message_tokens"];
const TOOL_BUCKET_COLUMNS = ["tool_call_tokens", "tool_result_tokens"];
const MESSAGE_EVENT_TYPES = /* @__PURE__ */ new Set([
	"user/message",
	"assistant/message",
	"compaction/summary",
	"session/title"
]);
const TOOL_EVENT_TYPES = /* @__PURE__ */ new Set(["tool/call", "tool/result"]);
function optionalService(ctx, name) {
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
function emptyDbStats(dbPath) {
	return {
		dbPath,
		dbSizeBytes: 0,
		logicalIndexBytes: 0,
		reclaimableBytes: 0,
		pageCount: 0,
		freelistPages: 0,
		pageSize: 0,
		schemaVersion: "1",
		tokenizerVersion: TOKENIZER_VERSION,
		lastOptimizeAt: null,
		lastVacuumAt: null
	};
}
function defaultWorkspaceRuntimeStats() {
	return {
		lastFailed: 0,
		lastIndexedAt: null,
		lastError: null,
		progressCompleted: 0,
		progressTotal: 0
	};
}
function resolveEngineConfig(config = {}) {
	const maxLimit = config.maxLimit ?? 100;
	const resolved = {
		path: config.path ?? ":memory:",
		journalMode: config.journalMode ?? "wal",
		defaultLimit: config.defaultLimit ?? Math.min(20, maxLimit),
		maxLimit,
		snippetChars: config.snippetChars ?? 240,
		turnEndDebounceMs: config.turnEndDebounceMs ?? 2500,
		longTurnCheckpointMs: config.longTurnCheckpointMs ?? 6e4,
		checkpointIntervalMs: config.checkpointIntervalMs ?? 15e3,
		workspaceDebounceMs: config.workspaceDebounceMs ?? 300,
		batchSize: config.batchSize ?? 4,
		batchMaxBytes: config.batchMaxBytes ?? 2097152,
		lruMaxSessions: config.lruMaxSessions ?? 32,
		lruMaxBytes: config.lruMaxBytes ?? 16777216,
		realpathCacheTtlMs: config.realpathCacheTtlMs ?? 6e4,
		realpathCacheMaxEntries: config.realpathCacheMaxEntries ?? 512,
		workerUrl: config.workerUrl,
		readWindowMax: config.readWindowMax ?? SESSION_QUERY_READ_WINDOW_MAX,
		persistedReadConcurrency: config.persistedReadConcurrency ?? SESSION_QUERY_DEFAULT_PERSISTED_INSPECT_CONCURRENCY,
		preparedSessionCacheSize: config.preparedSessionCacheSize ?? SESSION_QUERY_DEFAULT_PREPARED_SESSION_CACHE_SIZE
	};
	if (!Number.isInteger(resolved.maxLimit) || resolved.maxLimit < 1) throw new SessionQueryError("workspace search config: maxLimit must be a positive integer", "SESSION_QUERY_INVALID_CONFIG");
	if (!Number.isInteger(resolved.defaultLimit) || resolved.defaultLimit < 1 || resolved.defaultLimit > resolved.maxLimit) throw new SessionQueryError("workspace search config: defaultLimit must be between 1 and maxLimit", "SESSION_QUERY_INVALID_CONFIG");
	if (!Number.isInteger(resolved.snippetChars) || resolved.snippetChars < 1) throw new SessionQueryError("workspace search config: snippetChars must be a positive integer", "SESSION_QUERY_INVALID_CONFIG");
	if (!Number.isInteger(resolved.batchSize) || resolved.batchSize < 1) throw new SessionQueryError("workspace search config: batchSize must be a positive integer", "SESSION_QUERY_INVALID_CONFIG");
	return resolved;
}
function assertNotAborted(signal) {
	if (signal?.aborted === true) throw new SessionQueryError("session-search aborted", "SESSION_QUERY_ABORTED");
}
function isAbortError(error) {
	if (error instanceof SessionQueryError) return error.code === "SESSION_QUERY_ABORTED";
	if (error instanceof WorkerRpcError) return error.code === "TASK_CANCELLED";
	return typeof error === "object" && error !== null && error.name === "AbortError";
}
function estimateEventDocsBytes(title, docs) {
	let bytes = 128 + Buffer.byteLength(title, "utf8");
	for (const doc of docs) bytes += 64 + Buffer.byteLength(doc.text, "utf8");
	return bytes;
}
/**
* Bounded LRU cache of parsed event-search documents keyed by session id and
* revision. The revision in each key prevents stale documents after a session
* changes; session invalidation still drops every revision for that session.
*/
var SessionEventLruCache = class {
	entries = /* @__PURE__ */ new Map();
	maxSessions;
	maxBytes;
	totalBytes = 0;
	constructor(maxSessions, maxBytes) {
		this.maxSessions = maxSessions;
		this.maxBytes = maxBytes;
	}
	get(sessionId, revision) {
		const key = `${sessionId}\0${revision}`;
		const entry = this.entries.get(key);
		if (entry === void 0) return void 0;
		this.entries.delete(key);
		this.entries.set(key, entry);
		return entry;
	}
	set(sessionId, revision, header, title, docs, compactionSummarySeqs) {
		const key = `${sessionId}\0${revision}`;
		const existing = this.entries.get(key);
		if (existing !== void 0) {
			this.totalBytes -= existing.estimatedBytes;
			this.entries.delete(key);
		}
		const estimatedBytes = estimateEventDocsBytes(title, docs);
		if (estimatedBytes > this.maxBytes || this.maxSessions <= 0) return;
		this.entries.set(key, {
			key,
			sessionId,
			revision,
			header,
			title,
			docs,
			compactionSummarySeqs,
			estimatedBytes
		});
		this.totalBytes += estimatedBytes;
		this.evict();
	}
	invalidateSession(sessionId) {
		for (const [key, entry] of this.entries) if (entry.sessionId === sessionId) {
			this.totalBytes -= entry.estimatedBytes;
			this.entries.delete(key);
		}
	}
	clear() {
		this.entries.clear();
		this.totalBytes = 0;
	}
	evict() {
		while (this.entries.size > this.maxSessions || this.totalBytes > this.maxBytes) {
			const oldestKey = this.entries.keys().next().value;
			if (oldestKey === void 0) break;
			const oldest = this.entries.get(oldestKey);
			this.totalBytes -= oldest.estimatedBytes;
			this.entries.delete(oldestKey);
		}
	}
};
function rowToSessionHeader(row) {
	return {
		version: row.version || SESSION_FORMAT_VERSION,
		id: SessionId(row.sessionId),
		createdAt: row.createdAt,
		...row.cwd === null ? {} : { cwd: row.cwd },
		...row.parentSession === null ? {} : { parentSession: SessionId(row.parentSession) },
		isSeeded: row.isSeeded,
		...row.origin === null ? {} : { origin: row.origin },
		...row.delegationDepth === null ? {} : { delegationDepth: row.delegationDepth },
		...row.agentPreset === null ? {} : { agentPreset: row.agentPreset }
	};
}
function toRawEventInput(event) {
	const data = typeof event.data === "object" && event.data !== null ? event.data : void 0;
	const turn = typeof data?.turn === "number" && Number.isFinite(data.turn) ? data.turn : void 0;
	return {
		seq: Number(event.seq),
		type: String(event.type),
		time: Number(event.time),
		...turn === void 0 ? {} : { turn },
		...data === void 0 ? {} : { data }
	};
}
function estimateRawInputBytes(input) {
	let bytes = 128 + Buffer.byteLength(input.title, "utf8");
	for (const event of input.events) {
		bytes += 48;
		if (event.data !== void 0) try {
			bytes += Buffer.byteLength(JSON.stringify(event.data), "utf8");
		} catch {
			bytes += 256;
		}
	}
	return bytes;
}
function selectTargetColumns(eventTypes) {
	if (eventTypes === void 0 || eventTypes.length === 0) return [...ALL_FTS_BUCKET_COLUMNS];
	if (eventTypes.every((t) => MESSAGE_EVENT_TYPES.has(t))) return [...MESSAGE_BUCKET_COLUMNS];
	if (eventTypes.every((t) => TOOL_EVENT_TYPES.has(t))) return [...TOOL_BUCKET_COLUMNS];
	return [...ALL_FTS_BUCKET_COLUMNS];
}
function extractEventTypesFromFilters(filters) {
	const typeFilters = filters.filter((f) => f.kind === "type");
	if (typeFilters.length === 0) return void 0;
	let current = new Set(typeFilters[0].values.map(String));
	for (let i = 1; i < typeFilters.length; i += 1) {
		const next = new Set(typeFilters[i].values.map(String));
		current = new Set([...current].filter((v) => next.has(v)));
	}
	return [...current];
}
function matchesEventMetadataFilters(doc, filters) {
	for (const filter of filters) switch (filter.kind) {
		case "seq": {
			const seq = Number(doc.seq);
			if (filter.from !== void 0 && seq < filter.from) return false;
			if (filter.to !== void 0 && seq > filter.to) return false;
			break;
		}
		case "time": {
			const time = Number(doc.time);
			if (filter.from !== void 0 && time < filter.from) return false;
			if (filter.to !== void 0 && time > filter.to) return false;
			break;
		}
		case "type":
			if (!filter.values.includes(String(doc.type))) return false;
			break;
		case "surface": if (!filter.values.includes(String(doc.surface))) return false;
	}
	return true;
}
function matchesSessionFilters(header, live, persisted, filters) {
	for (const filter of filters) switch (filter.kind) {
		case "id":
			if (!filter.values.includes(String(header.id))) return false;
			break;
		case "cwd": {
			const cwd = header.cwd ?? null;
			if (!filter.values.includes(cwd)) return false;
			break;
		}
		case "created-at":
			if (filter.from !== void 0 && header.createdAt < filter.from) return false;
			if (filter.to !== void 0 && header.createdAt > filter.to) return false;
			break;
		case "parent": {
			const parent = header.parentSession ? String(header.parentSession) : null;
			if (!filter.values.includes(parent)) return false;
			break;
		}
		case "availability": {
			const wantLive = filter.values.includes("live");
			const wantPersisted = filter.values.includes("persisted");
			if (!(wantLive && live || wantPersisted && persisted)) return false;
			break;
		}
	}
	return true;
}
function matchesOriginFilter(origin, origins) {
	if (origins === void 0 || origins.length === 0) return true;
	if (origin === null) return origins.includes("root");
	return origins.includes(origin);
}
function buildMetadataFiltersFromRequest(eventTypes, surfaces) {
	const filters = [];
	if (eventTypes !== void 0 && eventTypes.length > 0) filters.push({
		kind: "type",
		values: eventTypes
	});
	if (surfaces !== void 0 && surfaces.length > 0) filters.push({
		kind: "surface",
		values: surfaces
	});
	return filters;
}
function compareMatchedEvents(a, b) {
	if (a.isCompactionSummary !== b.isCompactionSummary) return a.isCompactionSummary ? 1 : -1;
	if (a.score !== b.score) return b.score - a.score;
	if (a.time !== b.time) return b.time - a.time;
	return b.seq - a.seq;
}
function compareMatchedSessions(a, b) {
	if (a.rankScore !== b.rankScore) return b.rankScore - a.rankScore;
	if (a.bestMatch.time !== b.bestMatch.time) return b.bestMatch.time - a.bestMatch.time;
	return a.sessionId.localeCompare(b.sessionId);
}
const EMPTY_COMPACTION_SUMMARY_SEQS = /* @__PURE__ */ new Set();
function isPlainRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isCompactionSummaryRawEvent(event) {
	const raw = event;
	if (raw.type === "compaction/summary") return true;
	if (raw.type === "user/message") {
		if (raw.surfaceOp?.op === "replace") return true;
		if (isPlainRecord(raw.data) && isPlainRecord(raw.data.surfaceOp) && raw.data.surfaceOp.op === "replace") return true;
	}
	if (isPlainRecord(raw.data)) {
		if (raw.data.isCompactionCheckpoint === true) return true;
		if (raw.data.source === "compaction") return true;
		if (isPlainRecord(raw.data.source) && raw.data.source.kind === "compaction") return true;
	}
	return false;
}
function collectCompactionSummarySeqs(events) {
	const seqs = /* @__PURE__ */ new Set();
	for (const event of events) if (isCompactionSummaryRawEvent(event)) seqs.add(Number(event.seq));
	return seqs;
}
function isCompactionSummaryDoc(doc, compactionSummarySeqs) {
	if (compactionSummarySeqs?.has(Number(doc.seq)) === true) return true;
	if (String(doc.type) === "compaction/summary") return true;
	if (doc.text.includes("<compacted-summary>")) return true;
	return false;
}
function normalizeMatchesPerSession(value) {
	if (value === void 0 || typeof value !== "number" || Number.isNaN(value)) return 1;
	const normalized = Math.trunc(value);
	if (normalized < 1) return 1;
	if (normalized > 10) return 10;
	return normalized;
}
function cloneTaskSnapshot(task) {
	return { ...task };
}
function cloneDbStats(stats) {
	return { ...stats };
}
/**
* Workspace-scoped search engine that owns index scheduling and merges the
* SQLite FTS5 index with live session state.
*
* Index maintenance is event-driven: session events mark dirty ranges that
* coalesce into debounced `turn/end`, periodic long-turn checkpoint, and
* dispose reindex tasks. Searches use two-stage retrieval (FTS5 candidate
* recall plus a Live Overlay of dirty/live sessions, then exact in-memory
* matching) and bind cursors to per-workspace or per-session generations so
* paging fails closed once the indexed corpus changes.
*/
var WorkspaceSessionQueryEngine = class extends SessionQueryEngine {
	static inject = ["sessions", "sessionProjections"];
	static Config = z.object({
		path: z.string().default(":memory:"),
		journalMode: z.union([
			"wal",
			"delete",
			"truncate",
			"persist"
		]).default("wal"),
		defaultLimit: z.number().step(1).min(1).max(SQLITE_MAX_PAGE_LIMIT),
		maxLimit: z.number().step(1).min(1).max(SQLITE_MAX_PAGE_LIMIT).default(100),
		snippetChars: z.number().step(1).min(1).default(240),
		turnEndDebounceMs: z.number().step(1).min(0).default(DEFAULT_TURN_END_DEBOUNCE_MS),
		longTurnCheckpointMs: z.number().step(1).min(100).default(DEFAULT_LONG_TURN_CHECKPOINT_MS),
		checkpointIntervalMs: z.number().step(1).min(50).default(DEFAULT_CHECKPOINT_INTERVAL_MS),
		workspaceDebounceMs: z.number().step(1).min(0).default(300),
		batchSize: z.number().step(1).min(1).default(4),
		batchMaxBytes: z.number().step(1).min(1024).default(DEFAULT_BATCH_MAX_BYTES),
		lruMaxSessions: z.number().step(1).min(0).default(32),
		lruMaxBytes: z.number().step(1).min(0).default(DEFAULT_LRU_MAX_BYTES),
		realpathCacheTtlMs: z.number().step(1).min(100).default(DEFAULT_REALPATH_TTL_MS),
		realpathCacheMaxEntries: z.number().step(1).min(1).default(512),
		readWindowMax: z.number().step(1).min(0).default(SESSION_QUERY_READ_WINDOW_MAX),
		persistedReadConcurrency: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(SESSION_QUERY_DEFAULT_PERSISTED_INSPECT_CONCURRENCY),
		preparedSessionCacheSize: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(SESSION_QUERY_DEFAULT_PREPARED_SESSION_CACHE_SIZE)
	});
	[WORKSPACE_SEARCH_ENGINE_TAG] = true;
	config;
	instanceId = randomUUID();
	configStore = new WorkspaceIndexConfigStore();
	lruCache;
	realpathCache = /* @__PURE__ */ new Map();
	sessionWorkspaceHint = /* @__PURE__ */ new Map();
	enabledWorkspaceIdsCache = /* @__PURE__ */ new Set();
	dirtySessions = /* @__PURE__ */ new Map();
	workspaceStats = /* @__PURE__ */ new Map();
	optionalFibers = [];
	taskQueue = [];
	recentTasks = [];
	inFlightBackground = /* @__PURE__ */ new Set();
	workerClient;
	workerUnsubscribe;
	workerState = "stopped";
	workerLastError = null;
	workerRestartCount = 0;
	dbStats;
	lastDataVersion = null;
	activeTask = null;
	drainingTasks = false;
	idleWaiters = [];
	autoCompactQueued = false;
	persistenceService;
	workspaceRegistryService;
	storageDomainService;
	checkpointInterval;
	workspaceSyncTimer;
	indexStateListeners = /* @__PURE__ */ new Set();
	closed = false;
	closePromise;
	constructor(ctx, config = {}) {
		super(ctx, config = resolveEngineConfig(config));
		this.config = config;
		this.lruCache = new SessionEventLruCache(this.config.lruMaxSessions, this.config.lruMaxBytes);
		this.dbStats = emptyDbStats(this.config.path);
		this.persistenceService = optionalService(ctx, "sessionPersistence");
		this.workspaceRegistryService = optionalService(ctx, "workspaceRegistry");
		this.storageDomainService = optionalService(ctx, "storageDomain");
		if (typeof ctx.inject === "function") this.optionalFibers.push(ctx.inject(["sessionPersistence"], (childCtx) => {
			const service = childCtx.sessionPersistence;
			this.persistenceService = service;
			childCtx.effect(() => () => {
				if (this.persistenceService === service) this.persistenceService = void 0;
			}, "workspaceQuery.persistence");
		}), ctx.inject(["workspaceRegistry"], (childCtx) => {
			const service = childCtx.workspaceRegistry;
			this.workspaceRegistryService = service;
			this.sessionWorkspaceHint.clear();
			childCtx.effect(() => () => {
				if (this.workspaceRegistryService === service) this.workspaceRegistryService = void 0;
			}, "workspaceQuery.workspaceRegistry");
		}), ctx.inject(["storageDomain"], (childCtx) => {
			const service = childCtx.storageDomain;
			this.storageDomainService = service;
			if (this.workerClient !== void 0 && !this.closed) this.configStore.attachStorageDomain(service).then(() => {
				this.syncEnabledWorkspaceCache();
			}).catch(() => {});
			childCtx.effect(() => () => {
				if (this.storageDomainService === service) this.storageDomainService = void 0;
			}, "workspaceQuery.storageDomain");
		}));
		ctx.effect(() => async () => {
			await this.close();
		}, "workspaceQuery.close");
	}
	async [Service.init]() {
		await super[Service.init]();
		const client = new QueryWorkerClient({
			workerUrl: this.config.workerUrl,
			onStateChange: (state, lastError) => {
				this.workerState = state;
				this.workerLastError = lastError;
				if (this.workerClient !== void 0) this.workerRestartCount = this.workerClient.totalRestarts;
			},
			onReady: (result) => {
				this.dbStats = cloneDbStats(result.dbStats);
				if (this.workerClient !== void 0) this.workerRestartCount = this.workerClient.totalRestarts;
				if (result.rebuilt && !this.closed) this.schedulePostRebuildSync();
			}
		});
		this.workerClient = client;
		this.workerUnsubscribe = client.onEvent((event) => {
			if (event.type === "dbStatsChanged") this.dbStats = cloneDbStats(event.dbStats);
		});
		const initResult = await client.init({
			dbPath: this.config.path,
			journalMode: this.config.journalMode,
			tokenizerVersion: TOKENIZER_VERSION
		});
		this.dbStats = cloneDbStats(initResult.dbStats);
		this.workerState = client.workerState;
		this.workerRestartCount = client.totalRestarts;
		try {
			this.lastDataVersion = await client.getDataVersion();
		} catch {
			this.lastDataVersion = null;
		}
		await this.configStore.open(client, this.getStorageDomain());
		this.syncEnabledWorkspaceCache();
		if (typeof this.ctx.on === "function") {
			this.ctx.on("session/event", (session, event) => {
				this.handleSessionEvent(session, event);
			});
			this.ctx.on("session/created", (session) => {
				this.handleSessionCreated(session);
			});
			this.ctx.on("session/disposed", (session) => {
				this.handleSessionDisposed(session);
			});
			this.ctx.on("workspace/session-archived", (request) => {
				this.handleSessionArchived(String(request.sessionId));
			});
			this.ctx.on("workspace/session-unarchiving", (request) => {
				this.handleSessionUnarchiving(String(request.sessionId));
			});
			this.ctx.on("domain/changed", (change) => {
				if (change.domain === "workspace") {
					this.realpathCache.clear();
					this.sessionWorkspaceHint.clear();
					if (this.enabledWorkspaceIdsCache.size > 0) this.scheduleWorkspaceSync();
				}
			});
		}
		this.checkpointInterval = setInterval(() => {
			this.runLongTurnCheckpointTick();
		}, this.config.checkpointIntervalMs);
		this.checkpointInterval.unref?.();
		if (this.enabledWorkspaceIdsCache.size > 0) this.schedulePostRebuildSync();
	}
	schedulePostRebuildSync() {
		const enabledIds = [...this.enabledWorkspaceIdsCache];
		for (const workspaceId of enabledIds) this.trackBackground(this.enqueueTask({
			kind: "workspace_incremental",
			workspaceId,
			workspaceTitle: this.workspaceTitleFor(workspaceId),
			sessionId: null,
			priority: "normal",
			reason: "startup-sync",
			cancellable: true,
			run: (task) => this.executeWorkspaceBackfill(task, workspaceId, false)
		}).catch(() => {}));
	}
	/**
	* Stop timers, cancel queued work, close the worker, and release optional
	* service fibers. Repeated calls share the same close promise.
	*/
	async close() {
		if (this.closePromise !== void 0) return this.closePromise;
		this.closePromise = this.closeInternal();
		return this.closePromise;
	}
	async closeInternal() {
		this.closed = true;
		if (this.checkpointInterval !== void 0) {
			clearInterval(this.checkpointInterval);
			this.checkpointInterval = void 0;
		}
		this.indexStateListeners.clear();
		if (this.workspaceSyncTimer !== void 0) {
			clearTimeout(this.workspaceSyncTimer);
			this.workspaceSyncTimer = void 0;
		}
		for (const dirty of this.dirtySessions.values()) if (dirty.turnEndTimer !== null) {
			clearTimeout(dirty.turnEndTimer);
			dirty.turnEndTimer = null;
		}
		this.dirtySessions.clear();
		this.lruCache.clear();
		this.realpathCache.clear();
		this.sessionWorkspaceHint.clear();
		if (this.activeTask !== null) {
			this.activeTask.controller.abort();
			this.workerClient?.cancelTask(this.activeTask.snapshot.taskId).catch(() => {});
		}
		while (this.taskQueue.length > 0) {
			const queued = this.taskQueue.shift();
			this.finishTask(queued, "cancelled", null);
		}
		const pending = [...this.inFlightBackground];
		if (this.activeTask !== null) pending.push(new Promise((resolve) => {
			this.idleWaiters.push(resolve);
		}));
		await Promise.allSettled(pending);
		this.workerUnsubscribe?.();
		this.workerUnsubscribe = void 0;
		await this.configStore.close();
		if (this.workerClient !== void 0) {
			const client = this.workerClient;
			this.workerClient = void 0;
			await client.close();
		}
		this.workerState = "stopped";
		for (const fiber of this.optionalFibers) try {
			fiber.dispose();
		} catch {}
		this.optionalFibers.length = 0;
		this.notifyIdleWaiters();
	}
	/** Resolve once no active, queued, or background work remains. */
	async waitForIdle(workspaceId) {
		while (this.hasPendingWork(workspaceId)) await new Promise((resolve) => {
			this.idleWaiters.push(resolve);
		});
	}
	hasPendingWork(workspaceId) {
		if (workspaceId === void 0) return this.activeTask !== null || this.taskQueue.length > 0 || this.inFlightBackground.size > 0;
		if (this.activeTask?.snapshot.workspaceId === workspaceId) return true;
		if (this.taskQueue.some((t) => t.snapshot.workspaceId === workspaceId)) return true;
		return false;
	}
	notifyIdleWaiters() {
		const waiters = this.idleWaiters.splice(0, this.idleWaiters.length);
		for (const resolve of waiters) resolve();
	}
	trackBackground(promise) {
		this.inFlightBackground.add(promise);
		promise.finally(() => {
			this.inFlightBackground.delete(promise);
			if (!this.hasPendingWork()) this.notifyIdleWaiters();
		});
	}
	getPersistence() {
		return this.persistenceService ?? optionalService(this.ctx, "sessionPersistence");
	}
	getWorkspaceRegistry() {
		return this.workspaceRegistryService ?? optionalService(this.ctx, "workspaceRegistry");
	}
	getStorageDomain() {
		return this.storageDomainService ?? optionalService(this.ctx, "storageDomain");
	}
	requireWorker() {
		if (this.workerClient === void 0 || this.closed) throw new SessionQueryError("workspace search engine is not open", "SESSION_QUERY_SEARCH_DISABLED");
		if (this.workerState === "degraded") throw new WorkerDegradedError(this.workerLastError ?? "Search index worker is degraded after repeated failures.");
		return this.workerClient;
	}
	syncEnabledWorkspaceCache() {
		const next = new Set(this.configStore.enabledWorkspaceIds());
		let changed = next.size !== this.enabledWorkspaceIdsCache.size;
		if (!changed) {
			for (const id of next) if (!this.enabledWorkspaceIdsCache.has(id)) {
				changed = true;
				break;
			}
		}
		this.enabledWorkspaceIdsCache.clear();
		for (const id of next) this.enabledWorkspaceIdsCache.add(id);
		if (changed) this.emitIndexStateChanged();
	}
	/** Subscribe to config-driven index state changes; returns an unsubscribe. */
	onIndexStateChanged(listener) {
		this.indexStateListeners.add(listener);
		return () => {
			this.indexStateListeners.delete(listener);
		};
	}
	/** Workspace ids (including the ungrouped bucket) currently enabled. */
	getEnabledWorkspaceIds() {
		return this.configStore.enabledWorkspaceIds();
	}
	emitIndexStateChanged() {
		for (const listener of [...this.indexStateListeners]) try {
			listener();
		} catch {}
	}
	async syncIfExternalChange() {
		const worker = this.workerClient;
		if (worker === void 0 || this.closed || this.workerState === "degraded") return;
		try {
			const currentVersion = await worker.getDataVersion();
			if (this.lastDataVersion === null) {
				this.lastDataVersion = currentVersion;
				return;
			}
			if (currentVersion !== this.lastDataVersion) {
				this.lastDataVersion = currentVersion;
				await this.configStore.reloadFromPersistence();
				this.syncEnabledWorkspaceCache();
				this.realpathCache.clear();
				this.sessionWorkspaceHint.clear();
				this.lruCache.clear();
			}
		} catch {}
	}
	getWorkspaceRuntimeStats(workspaceId) {
		let stats = this.workspaceStats.get(workspaceId);
		if (stats === void 0) {
			stats = defaultWorkspaceRuntimeStats();
			this.workspaceStats.set(workspaceId, stats);
		}
		return stats;
	}
	listRegisteredWorkspacesSafe() {
		const registry = this.getWorkspaceRegistry();
		if (registry === void 0 || typeof registry.list !== "function") return {
			workspaces: [],
			complete: false
		};
		try {
			return {
				workspaces: [...registry.list()],
				complete: true
			};
		} catch {
			return {
				workspaces: [],
				complete: false
			};
		}
	}
	getArchivedIdSet() {
		const registry = this.getWorkspaceRegistry();
		if (registry === void 0) return /* @__PURE__ */ new Set();
		try {
			return new Set((registry.archivedSessionIds ?? []).map(String));
		} catch {
			return /* @__PURE__ */ new Set();
		}
	}
	workspaceTitleFor(workspaceId) {
		if (workspaceId === "__ungrouped__") return null;
		const { workspaces } = this.listRegisteredWorkspacesSafe();
		return workspaces.find((w) => w.id === workspaceId)?.title ?? null;
	}
	assertWorkspaceExists(workspaceId) {
		if (workspaceId === "__ungrouped__") return null;
		const { workspaces } = this.listRegisteredWorkspacesSafe();
		const found = workspaces.find((ws) => ws.id === workspaceId);
		if (found === void 0) throw new WorkspaceNotFoundError(workspaceId);
		return found;
	}
	async resolveCanonicalPath(rawPath) {
		const now = Date.now();
		const cached = this.realpathCache.get(rawPath);
		if (cached !== void 0 && cached.expiresAt > now) {
			this.realpathCache.delete(rawPath);
			this.realpathCache.set(rawPath, cached);
			return cached.value;
		}
		if (cached !== void 0) this.realpathCache.delete(rawPath);
		let resolved;
		try {
			resolved = await realpath(rawPath);
		} catch {
			resolved = resolve(rawPath);
		}
		if (this.realpathCache.size >= this.config.realpathCacheMaxEntries) {
			const oldest = this.realpathCache.keys().next().value;
			if (oldest !== void 0) this.realpathCache.delete(oldest);
		}
		this.realpathCache.set(rawPath, {
			value: resolved,
			expiresAt: now + this.config.realpathCacheTtlMs
		});
		return resolved;
	}
	/**
	* Resolve a session's workspace id using in-memory registry state only
	* (never calls `persistence.list()`).
	*/
	resolveWorkspaceForSessionFast(sessionId, cwd) {
		const hinted = this.sessionWorkspaceHint.get(sessionId);
		if (hinted !== void 0) return hinted;
		const { workspaces } = this.listRegisteredWorkspacesSafe();
		for (const ws of workspaces) if ((ws.sessionIds ?? []).some((id) => String(id) === sessionId)) {
			this.sessionWorkspaceHint.set(sessionId, ws.id);
			return ws.id;
		}
		if (cwd !== void 0 && cwd.length > 0) {
			const normalizedCwd = resolve(cwd);
			for (const ws of workspaces) {
				if (resolve(ws.path) === normalizedCwd) {
					this.sessionWorkspaceHint.set(sessionId, ws.id);
					return ws.id;
				}
				const cachedWsPath = this.realpathCache.get(ws.path);
				if (cachedWsPath !== void 0 && cachedWsPath.expiresAt > Date.now() && cachedWsPath.value === normalizedCwd) {
					this.sessionWorkspaceHint.set(sessionId, ws.id);
					return ws.id;
				}
			}
		}
		return UNGROUPED_WORKSPACE_ID;
	}
	async resolveWorkspaceForHeader(sessionId, cwd) {
		const fast = this.resolveWorkspaceForSessionFast(sessionId, cwd);
		if (fast !== "__ungrouped__") return fast;
		const { workspaces } = this.listRegisteredWorkspacesSafe();
		if (cwd !== void 0 && cwd.length > 0) {
			const cwdCanon = await this.resolveCanonicalPath(cwd);
			for (const ws of workspaces) if (await this.resolveCanonicalPath(ws.path) === cwdCanon) {
				this.sessionWorkspaceHint.set(sessionId, ws.id);
				return ws.id;
			}
		}
		return UNGROUPED_WORKSPACE_ID;
	}
	async collectCorpusOwnership(signal) {
		assertNotAborted(signal);
		const { workspaces, complete: registryComplete } = this.listRegisteredWorkspacesSafe();
		const archivedIds = this.getArchivedIdSet();
		const sessionToWorkspace = /* @__PURE__ */ new Map();
		const pathToWorkspace = /* @__PURE__ */ new Map();
		const canonicalPaths = /* @__PURE__ */ new Map();
		for (const ws of workspaces) {
			for (const sid of ws.sessionIds ?? []) {
				const id = String(sid);
				if (!sessionToWorkspace.has(id)) sessionToWorkspace.set(id, ws.id);
			}
			const canon = await this.resolveCanonicalPath(ws.path);
			canonicalPaths.set(ws.id, canon);
			if (!pathToWorkspace.has(canon)) pathToWorkspace.set(canon, ws.id);
		}
		const sessions = /* @__PURE__ */ new Map();
		const persistence = this.getPersistence();
		let persistenceComplete = false;
		if (persistence !== void 0) try {
			const snapshots = await persistence.list(signal === void 0 ? void 0 : { signal });
			assertNotAborted(signal);
			persistenceComplete = true;
			for (const snapshot of snapshots) {
				const id = String(snapshot.header.id);
				sessions.set(id, {
					id,
					header: snapshot.header,
					snapshot,
					workspaceId: UNGROUPED_WORKSPACE_ID,
					archived: archivedIds.has(id)
				});
			}
		} catch (error) {
			if (isAbortError(error)) throw error;
			persistenceComplete = false;
		}
		for (const liveSession of this.ctx.sessions.list()) {
			const id = String(liveSession.id);
			const existing = sessions.get(id);
			sessions.set(id, {
				id,
				header: liveSession.header,
				liveSession,
				snapshot: existing?.snapshot,
				workspaceId: UNGROUPED_WORKSPACE_ID,
				archived: archivedIds.has(id)
			});
		}
		for (const entry of sessions.values()) {
			const direct = sessionToWorkspace.get(entry.id);
			if (direct !== void 0) {
				entry.workspaceId = direct;
				this.sessionWorkspaceHint.set(entry.id, direct);
				continue;
			}
			if (entry.header.cwd !== void 0 && entry.header.cwd.length > 0) {
				const cwdCanon = await this.resolveCanonicalPath(entry.header.cwd);
				const matched = pathToWorkspace.get(cwdCanon);
				if (matched !== void 0) {
					entry.workspaceId = matched;
					this.sessionWorkspaceHint.set(entry.id, matched);
				}
			}
		}
		return {
			workspaces,
			canonicalPaths,
			archivedIds,
			sessions,
			complete: registryComplete && persistenceComplete
		};
	}
	enqueueTask(input) {
		if (this.closed) return Promise.resolve();
		const now = Date.now();
		const snapshot = {
			taskId: randomUUID(),
			kind: input.kind,
			phase: "queued",
			workspaceId: input.workspaceId,
			workspaceTitle: input.workspaceTitle,
			sessionId: input.sessionId,
			progressCompleted: 0,
			progressTotal: 0,
			failedCount: 0,
			cancellable: input.cancellable,
			reason: input.reason,
			error: null,
			createdAt: now,
			startedAt: null,
			updatedAt: now,
			finishedAt: null
		};
		return new Promise((resolve, reject) => {
			const task = {
				snapshot,
				priority: input.priority,
				controller: new AbortController(),
				run: input.run,
				resolve,
				reject,
				settled: false
			};
			if (input.priority === "high") {
				const idx = this.taskQueue.findIndex((t) => t.priority !== "high");
				if (idx === -1) this.taskQueue.push(task);
				else this.taskQueue.splice(idx, 0, task);
			} else if (input.priority === "normal") {
				const idx = this.taskQueue.findIndex((t) => t.priority === "low");
				if (idx === -1) this.taskQueue.push(task);
				else this.taskQueue.splice(idx, 0, task);
			} else this.taskQueue.push(task);
			this.scheduleTaskDrain();
		});
	}
	scheduleTaskDrain() {
		if (this.drainingTasks || this.closed) return;
		if (this.taskQueue.length === 0) return;
		this.drainingTasks = true;
		queueMicrotask(() => {
			this.drainTasks();
		});
	}
	async drainTasks() {
		try {
			while (!this.closed && this.taskQueue.length > 0) {
				const task = this.taskQueue.shift();
				if (task.settled) continue;
				this.activeTask = task;
				const now = Date.now();
				task.snapshot.startedAt = now;
				task.snapshot.updatedAt = now;
				try {
					if (task.controller.signal.aborted) this.finishTask(task, "cancelled", null);
					else {
						await task.run(task);
						if (!task.settled) this.finishTask(task, "completed", null);
					}
				} catch (error) {
					if (!task.settled) {
						if (isAbortError(error) || task.controller.signal.aborted) this.finishTask(task, "cancelled", null);
						else this.finishTask(task, "failed", errorMessage(error));
					}
				} finally {
					if (this.activeTask === task) this.activeTask = null;
					if (!this.hasPendingWork()) this.notifyIdleWaiters();
				}
			}
		} finally {
			this.drainingTasks = false;
			if (!this.closed && this.taskQueue.length > 0) this.scheduleTaskDrain();
		}
	}
	updateTaskPhase(task, phase, patch) {
		task.snapshot.phase = phase;
		task.snapshot.updatedAt = Date.now();
		if (patch?.progressCompleted !== void 0) task.snapshot.progressCompleted = patch.progressCompleted;
		if (patch?.progressTotal !== void 0) task.snapshot.progressTotal = patch.progressTotal;
		if (patch?.failedCount !== void 0) task.snapshot.failedCount = patch.failedCount;
		if (patch?.reclaimedBytes !== void 0) task.snapshot.reclaimedBytes = patch.reclaimedBytes;
	}
	finishTask(task, phase, error) {
		if (task.settled) return;
		task.settled = true;
		const now = Date.now();
		task.snapshot.phase = phase;
		task.snapshot.error = error;
		task.snapshot.updatedAt = now;
		task.snapshot.finishedAt = now;
		task.snapshot.cancellable = false;
		this.recentTasks.unshift(cloneTaskSnapshot(task.snapshot));
		if (this.recentTasks.length > 10) this.recentTasks.length = 10;
		if (task.snapshot.workspaceId !== null) {
			const wsStats = this.getWorkspaceRuntimeStats(task.snapshot.workspaceId);
			wsStats.progressCompleted = task.snapshot.progressCompleted;
			wsStats.progressTotal = task.snapshot.progressTotal;
			wsStats.lastFailed = task.snapshot.failedCount;
			if (phase === "completed") {
				wsStats.lastIndexedAt = now;
				wsStats.lastError = null;
			} else if (phase === "failed") wsStats.lastError = error;
		}
		if (phase === "failed" && error !== null) task.reject(new Error(error));
		else task.resolve();
	}
	maybeScheduleAutoCompact(deletedSinceOptimize) {
		if (this.closed || this.autoCompactQueued || deletedSinceOptimize < 50) return;
		this.autoCompactQueued = true;
		this.trackBackground(this.enqueueTask({
			kind: "db_compact",
			workspaceId: null,
			workspaceTitle: null,
			sessionId: null,
			priority: "low",
			reason: "auto-optimize",
			cancellable: true,
			run: async (task) => {
				await this.executeCompact(task, false);
			}
		}).catch(() => {}).finally(() => {
			this.autoCompactQueued = false;
		}));
	}
	getOrCreateDirtyState(sessionId, workspaceId, seq) {
		const now = Date.now();
		let state = this.dirtySessions.get(sessionId);
		if (state === void 0) {
			state = {
				sessionId,
				workspaceId,
				firstDirtySeq: seq,
				lastSeq: seq,
				firstDirtyAt: now,
				lastEventAt: now,
				titleChanged: false,
				turnEndTimer: null,
				checkpointInFlight: false
			};
			this.dirtySessions.set(sessionId, state);
		} else {
			state.workspaceId = workspaceId;
			if (seq >= 0 && seq < state.firstDirtySeq) state.firstDirtySeq = seq;
			if (seq > state.lastSeq) state.lastSeq = seq;
			state.lastEventAt = now;
		}
		return state;
	}
	handleSessionCreated(session) {
		if (this.closed || this.enabledWorkspaceIdsCache.size === 0) return;
		const sessionId = String(session.id);
		const workspaceId = this.resolveWorkspaceForSessionFast(sessionId, session.header.cwd);
		if (!this.enabledWorkspaceIdsCache.has(workspaceId) || this.getArchivedIdSet().has(sessionId)) return;
		this.sessionWorkspaceHint.set(sessionId, workspaceId);
	}
	handleSessionEvent(session, event) {
		if (this.closed || this.enabledWorkspaceIdsCache.size === 0) return;
		const sessionId = String(session.id);
		const workspaceId = this.resolveWorkspaceForSessionFast(sessionId, session.header.cwd);
		if (!this.enabledWorkspaceIdsCache.has(workspaceId) || this.getArchivedIdSet().has(sessionId)) return;
		let resolvedEvent = event;
		if (resolvedEvent === void 0) try {
			const events = session.snapshotEvents();
			if (events.length > 0) resolvedEvent = events[events.length - 1];
		} catch {}
		const eventSeq = resolvedEvent !== void 0 ? Number(resolvedEvent.seq) : -1;
		const eventType = resolvedEvent !== void 0 ? String(resolvedEvent.type) : "";
		const dirty = this.getOrCreateDirtyState(sessionId, workspaceId, eventSeq);
		if (eventType === "session/title") {
			dirty.titleChanged = true;
			this.trackBackground(this.reindexSession(sessionId, {
				priority: "high",
				reason: "title"
			}).catch(() => {}));
			return;
		}
		if (eventType === "turn/end") {
			if (dirty.turnEndTimer !== null) clearTimeout(dirty.turnEndTimer);
			dirty.turnEndTimer = setTimeout(() => {
				dirty.turnEndTimer = null;
				if (this.closed) return;
				this.trackBackground(this.enqueueSessionReindex(sessionId, "normal", "turn/end").catch(() => {}));
			}, this.config.turnEndDebounceMs);
			dirty.turnEndTimer.unref?.();
		}
	}
	handleSessionDisposed(session) {
		if (this.closed || this.enabledWorkspaceIdsCache.size === 0) return;
		const sessionId = String(session.id);
		const workspaceId = this.resolveWorkspaceForSessionFast(sessionId, session.header.cwd);
		this.lruCache.invalidateSession(sessionId);
		if (!this.enabledWorkspaceIdsCache.has(workspaceId) || this.getArchivedIdSet().has(sessionId)) {
			this.clearDirtyState(sessionId);
			return;
		}
		let events = [];
		try {
			events = [...session.snapshotEvents()];
		} catch {
			events = [];
		}
		const title = this.resolveTitleSync(session.header, session, events);
		const dirty = this.getOrCreateDirtyState(sessionId, workspaceId, events.length > 0 ? Number(events[0].seq) : -1);
		if (dirty.turnEndTimer !== null) {
			clearTimeout(dirty.turnEndTimer);
			dirty.turnEndTimer = null;
		}
		dirty.disposedSnapshot = {
			header: session.header,
			events,
			title,
			persisted: false,
			workspaceId
		};
		this.trackBackground(this.enqueueSessionReindex(sessionId, "high", "disposed").catch(() => {}));
	}
	handleSessionArchived(sessionId) {
		this.clearDirtyState(sessionId);
		this.lruCache.invalidateSession(sessionId);
		if (this.closed || this.workerClient === void 0) return;
		this.trackBackground(this.removeSessions([sessionId]).catch(() => {}));
	}
	handleSessionUnarchiving(sessionId) {
		if (this.closed || this.enabledWorkspaceIdsCache.size === 0) return;
		this.trackBackground(this.enqueueSessionReindex(sessionId, "normal", "unarchive").catch(() => {}));
	}
	runLongTurnCheckpointTick() {
		if (this.closed || this.enabledWorkspaceIdsCache.size === 0) return;
		const now = Date.now();
		for (const dirty of this.dirtySessions.values()) {
			if (dirty.checkpointInFlight || dirty.disposedSnapshot !== void 0 || !this.enabledWorkspaceIdsCache.has(dirty.workspaceId)) continue;
			if (now - dirty.firstDirtyAt >= this.config.longTurnCheckpointMs) {
				dirty.checkpointInFlight = true;
				dirty.firstDirtyAt = now;
				const sid = dirty.sessionId;
				this.trackBackground(this.enqueueSessionReindex(sid, "low", "checkpoint").catch(() => {}).finally(() => {
					const current = this.dirtySessions.get(sid);
					if (current !== void 0) current.checkpointInFlight = false;
				}));
			}
		}
	}
	clearDirtyState(sessionId) {
		const existing = this.dirtySessions.get(sessionId);
		if (existing !== void 0) {
			if (existing.turnEndTimer !== null) clearTimeout(existing.turnEndTimer);
			this.dirtySessions.delete(sessionId);
		}
	}
	scheduleWorkspaceSync() {
		if (this.closed || this.enabledWorkspaceIdsCache.size === 0) return;
		if (this.workspaceSyncTimer !== void 0) clearTimeout(this.workspaceSyncTimer);
		this.workspaceSyncTimer = setTimeout(() => {
			this.workspaceSyncTimer = void 0;
			if (this.closed || this.enabledWorkspaceIdsCache.size === 0) return;
			this.schedulePostRebuildSync();
		}, this.config.workspaceDebounceMs);
		this.workspaceSyncTimer.unref?.();
	}
	resolveTitleSync(header, liveSession, events) {
		const titleService = optionalService(this.ctx, "sessionTitle");
		if (liveSession !== void 0 && typeof titleService?.get === "function") try {
			const title = titleService.get(liveSession)?.title;
			if (typeof title === "string" && title.trim().length > 0) return title;
		} catch {}
		const folded = foldSessionTitle(events)?.title;
		if (typeof folded === "string" && folded.trim().length > 0) return folded;
		return readSessionTitle(this.ctx, header) ?? "";
	}
	async resolveTitle(sessionId, header, liveSession, events) {
		const titleService = optionalService(this.ctx, "sessionTitle");
		if (titleService !== void 0 && typeof titleService.readTitle === "function") try {
			const result = await titleService.readTitle(SessionId(sessionId));
			if (typeof result === "string" && result.trim().length > 0) return result;
			if (typeof result === "object" && result !== null && typeof result.title === "string" && result.title.trim().length > 0) return result.title;
		} catch {}
		return this.resolveTitleSync(header, liveSession, events);
	}
	quickRevisionFor(entry, config) {
		const flags = `${entry.workspaceId}:${config.includeToolResult ? 1 : 0}:${TOKENIZER_VERSION}`;
		if (entry.liveSession !== void 0) {
			const events = entry.liveSession.snapshotEvents();
			const lastSeq = events.length > 0 ? Number(events[events.length - 1].seq) : -1;
			return `live:${events.length}:${lastSeq}:${flags}:${entry.snapshot?.revision ?? ""}`;
		}
		if (entry.snapshot !== void 0) return `cold:${entry.snapshot.revision}:${flags}`;
		return `mem:${entry.id}:${flags}`;
	}
	async buildRawExtractInput(entry, config, signal, overrideSnapshot) {
		assertNotAborted(signal);
		let header = entry.header;
		let events = [];
		let title;
		let persisted = entry.snapshot !== void 0;
		let live = entry.liveSession !== void 0;
		if (overrideSnapshot !== void 0) {
			header = overrideSnapshot.header;
			events = overrideSnapshot.events;
			title = overrideSnapshot.title;
			persisted = persisted || overrideSnapshot.persisted;
			live = false;
		} else if (entry.liveSession !== void 0) {
			events = entry.liveSession.snapshotEvents();
			title = await this.resolveTitle(entry.id, header, entry.liveSession, events);
		} else if (entry.snapshot !== void 0) {
			const persistence = this.getPersistence();
			if (persistence === void 0) throw new Error("sessionPersistence is unavailable");
			const cold = await readColdSessionLog(persistence, SessionId(entry.id), signal);
			header = cold.header;
			events = cold.events;
			title = await this.resolveTitle(entry.id, header, void 0, events);
		} else title = await this.resolveTitle(entry.id, header, void 0, []);
		const revision = overrideSnapshot !== void 0 ? `disposed:${events.length}:${events.length > 0 ? Number(events[events.length - 1].seq) : -1}:${entry.workspaceId}:${config.includeToolResult ? 1 : 0}:${TOKENIZER_VERSION}` : this.quickRevisionFor(entry, config);
		return {
			sessionId: entry.id,
			workspaceId: entry.workspaceId,
			cwd: header.cwd ?? null,
			title,
			origin: header.origin ?? null,
			parentSession: header.parentSession ? String(header.parentSession) : null,
			createdAt: header.createdAt,
			isSeeded: header.isSeeded,
			delegationDepth: header.delegationDepth ?? null,
			agentPreset: header.agentPreset ?? null,
			version: header.version,
			revision,
			live,
			persisted,
			lastIndexedSeq: events.length > 0 ? Number(events[events.length - 1].seq) : -1,
			eventCount: events.length,
			events: events.map(toRawEventInput)
		};
	}
	async executeWorkspaceBackfill(task, workspaceId, forceRebuild) {
		const worker = this.requireWorker();
		const config = this.configStore.get(workspaceId);
		if (!config.enabled) {
			this.updateTaskPhase(task, "completed", {
				progressCompleted: 0,
				progressTotal: 0
			});
			return;
		}
		await this.syncIfExternalChange();
		this.updateTaskPhase(task, "scanning");
		const corpus = await this.collectCorpusOwnership(task.controller.signal);
		assertNotAborted(task.controller.signal);
		const targetEntries = [];
		for (const entry of corpus.sessions.values()) if (entry.workspaceId === workspaceId && !entry.archived) targetEntries.push(entry);
		const targetIds = new Set(targetEntries.map((e) => e.id));
		const existingRows = await worker.listIndexedSessionsForWorkspace(workspaceId);
		const existingById = /* @__PURE__ */ new Map();
		for (const row of existingRows) existingById.set(row.sessionId, row);
		const toDelete = [];
		if (corpus.complete) {
			for (const row of existingRows) if (!targetIds.has(row.sessionId)) toDelete.push(row.sessionId);
		} else for (const row of existingRows) if (corpus.archivedIds.has(row.sessionId)) toDelete.push(row.sessionId);
		if (toDelete.length > 0) {
			const delRes = await worker.deleteSessions({
				taskId: task.snapshot.taskId,
				sessionIds: toDelete
			});
			this.maybeScheduleAutoCompact(delRes.deletedSinceOptimize);
		}
		const toWrite = [];
		for (const entry of targetEntries) {
			if (forceRebuild) {
				toWrite.push(entry);
				continue;
			}
			const existing = existingById.get(entry.id);
			const rev = this.quickRevisionFor(entry, config);
			if (existing === void 0 || existing.revision !== rev || existing.tokenizerVersion !== "zh-v1-unicode61" || existing.toolResultIndexed !== config.includeToolResult) toWrite.push(entry);
		}
		this.updateTaskPhase(task, "indexing", {
			progressCompleted: 0,
			progressTotal: toWrite.length,
			failedCount: 0
		});
		if (toWrite.length === 0) return;
		let completed = 0;
		let failed = 0;
		let batch = [];
		let batchBytes = 0;
		const flushBatch = async () => {
			if (batch.length === 0) return;
			assertNotAborted(task.controller.signal);
			const sendBatch = batch;
			batch = [];
			batchBytes = 0;
			const res = await worker.writeSessionsBatch({
				taskId: task.snapshot.taskId,
				workspaceId,
				sessions: sendBatch,
				includeToolResult: config.includeToolResult
			});
			for (const written of res.sessions) this.clearDirtyIfCleanSeq(written.sessionId, written.lastIndexedSeq);
			completed += sendBatch.length;
			this.updateTaskPhase(task, "indexing", {
				progressCompleted: completed,
				progressTotal: toWrite.length,
				failedCount: failed
			});
			this.maybeScheduleAutoCompact(res.deletedSinceOptimize);
		};
		for (const entry of toWrite) {
			assertNotAborted(task.controller.signal);
			try {
				const raw = await this.buildRawExtractInput(entry, config, task.controller.signal);
				const size = estimateRawInputBytes(raw);
				if (batch.length > 0 && (batch.length >= this.config.batchSize || batchBytes + size > this.config.batchMaxBytes)) await flushBatch();
				batch.push(raw);
				batchBytes += size;
			} catch (error) {
				if (isAbortError(error)) throw error;
				failed += 1;
				completed += 1;
				this.updateTaskPhase(task, "indexing", {
					progressCompleted: completed,
					progressTotal: toWrite.length,
					failedCount: failed
				});
			}
		}
		await flushBatch();
		this.lastDataVersion = await worker.getDataVersion().catch(() => this.lastDataVersion);
	}
	clearDirtyIfCleanSeq(sessionId, indexedSeq) {
		const dirty = this.dirtySessions.get(sessionId);
		if (dirty === void 0) return;
		if (dirty.disposedSnapshot !== void 0) {
			if (dirty.lastSeq <= indexedSeq) this.clearDirtyState(sessionId);
			return;
		}
		if (dirty.lastSeq <= indexedSeq) this.clearDirtyState(sessionId);
	}
	enqueueSessionReindex(sessionId, priority, reason) {
		const wsId = this.dirtySessions.get(sessionId)?.workspaceId ?? this.sessionWorkspaceHint.get(sessionId) ?? null;
		return this.enqueueTask({
			kind: "session_reindex",
			workspaceId: wsId,
			workspaceTitle: wsId ? this.workspaceTitleFor(wsId) : null,
			sessionId,
			priority,
			reason,
			cancellable: true,
			run: async (task) => {
				await this.executeSingleSessionReindex(task, sessionId, reason);
			}
		});
	}
	async executeSingleSessionReindex(task, sessionId, reason) {
		const worker = this.requireWorker();
		const archivedIds = this.getArchivedIdSet();
		const disposedSnapshot = this.dirtySessions.get(sessionId)?.disposedSnapshot;
		if (archivedIds.has(sessionId)) {
			this.clearDirtyState(sessionId);
			this.lruCache.invalidateSession(sessionId);
			await worker.deleteSessions({
				taskId: task.snapshot.taskId,
				sessionIds: [sessionId]
			});
			return;
		}
		const liveSession = this.ctx.sessions.get(SessionId(sessionId));
		let snapshot;
		const persistence = this.getPersistence();
		if (liveSession === void 0 && disposedSnapshot === void 0 && persistence !== void 0) try {
			snapshot = await persistence.stat(SessionId(sessionId));
		} catch {
			if (typeof persistence.stat !== "function") try {
				snapshot = (await persistence.list()).find((s) => String(s.header.id) === sessionId);
			} catch {}
		}
		const header = disposedSnapshot?.header ?? liveSession?.header ?? snapshot?.header;
		if (header === void 0) {
			this.clearDirtyState(sessionId);
			this.lruCache.invalidateSession(sessionId);
			return;
		}
		const workspaceId = disposedSnapshot?.workspaceId ?? await this.resolveWorkspaceForHeader(sessionId, header.cwd);
		task.snapshot.workspaceId = workspaceId;
		task.snapshot.workspaceTitle = this.workspaceTitleFor(workspaceId);
		const config = this.configStore.get(workspaceId);
		if (!config.enabled) {
			this.clearDirtyState(sessionId);
			return;
		}
		this.updateTaskPhase(task, "indexing", {
			progressCompleted: 0,
			progressTotal: 1
		});
		const entry = {
			id: sessionId,
			header,
			liveSession,
			snapshot,
			workspaceId,
			archived: false
		};
		const raw = await this.buildRawExtractInput(entry, config, task.controller.signal, disposedSnapshot);
		const res = await worker.writeSessionsBatch({
			taskId: task.snapshot.taskId,
			workspaceId,
			sessions: [raw],
			includeToolResult: config.includeToolResult
		});
		if (reason === "rollback" || reason === "disposed") this.lruCache.invalidateSession(sessionId);
		if (disposedSnapshot !== void 0) try {
			const docs = buildSessionEventSearchDocuments(SessionId(sessionId), disposedSnapshot.events);
			this.lruCache.set(sessionId, raw.revision, disposedSnapshot.header, disposedSnapshot.title, docs, collectCompactionSummarySeqs(disposedSnapshot.events));
		} catch {}
		const writtenSeq = res.sessions[0]?.lastIndexedSeq ?? raw.lastIndexedSeq ?? -1;
		if (disposedSnapshot !== void 0) this.clearDirtyState(sessionId);
		else if (reason === "rollback" || reason === "title" || reason === "manual") this.clearDirtyIfCleanSeq(sessionId, writtenSeq);
		else this.clearDirtyIfCleanSeq(sessionId, writtenSeq);
		this.updateTaskPhase(task, "indexing", {
			progressCompleted: 1,
			progressTotal: 1
		});
		this.maybeScheduleAutoCompact(res.deletedSinceOptimize);
		this.lastDataVersion = await worker.getDataVersion().catch(() => this.lastDataVersion);
	}
	async executeCompact(task, forceFullVacuum) {
		const worker = this.requireWorker();
		this.updateTaskPhase(task, "compacting", {
			progressCompleted: 0,
			progressTotal: 1
		});
		const result = await worker.compact({
			taskId: task.snapshot.taskId,
			forceFullVacuum,
			incrementalPages: forceFullVacuum ? 0 : void 0
		});
		this.dbStats = cloneDbStats(result.after);
		this.updateTaskPhase(task, "compacting", {
			progressCompleted: 1,
			progressTotal: 1,
			reclaimedBytes: result.reclaimedBytes
		});
		this.lastDataVersion = await worker.getDataVersion().catch(() => this.lastDataVersion);
	}
	/** Invalidate cached docs and enqueue a high-priority reindex for one session. */
	async reindexSession(sessionId, options) {
		const priority = options?.priority ?? "high";
		const reason = options?.reason ?? "manual";
		if (reason === "rollback") {
			this.clearDirtyState(sessionId);
			this.lruCache.invalidateSession(sessionId);
		} else this.lruCache.invalidateSession(sessionId);
		await this.enqueueSessionReindex(sessionId, priority, reason);
	}
	/** Drop local state and index rows for the given sessions. */
	async removeSessions(sessionIds) {
		const unique = [...new Set(sessionIds.filter((id) => id.length > 0))];
		if (unique.length === 0) return;
		for (const id of unique) {
			this.clearDirtyState(id);
			this.lruCache.invalidateSession(id);
			this.sessionWorkspaceHint.delete(id);
		}
		if (this.closed || this.workerClient === void 0) return;
		const res = await this.workerClient.deleteSessions({ sessionIds: unique });
		this.maybeScheduleAutoCompact(res.deletedSinceOptimize);
		this.lastDataVersion = await this.workerClient.getDataVersion().catch(() => this.lastDataVersion);
	}
	/** Re-resolve workspace membership and reindex (or remove) the given sessions. */
	async refreshSessions(sessionIds) {
		const unique = [...new Set(sessionIds.filter((id) => id.length > 0))];
		if (unique.length === 0 || this.closed) return;
		const archivedIds = this.getArchivedIdSet();
		const toRemove = [];
		for (const id of unique) if (archivedIds.has(id)) toRemove.push(id);
		else {
			this.lruCache.invalidateSession(id);
			await this.enqueueSessionReindex(id, "normal", "unarchive");
		}
		if (toRemove.length > 0) await this.removeSessions(toRemove);
	}
	/** Snapshot of worker health, tasks, and database stats. */
	getWorkerStatus() {
		return {
			workerState: this.workerState,
			restartCount: this.workerClient?.totalRestarts ?? this.workerRestartCount,
			activeTask: this.activeTask !== null ? cloneTaskSnapshot(this.activeTask.snapshot) : null,
			queuedTasks: this.taskQueue.map((t) => cloneTaskSnapshot(t.snapshot)),
			recentTasks: this.recentTasks.map(cloneTaskSnapshot),
			dbStats: cloneDbStats(this.dbStats),
			lastError: this.workerLastError
		};
	}
	/** Abort an active task or cancel a queued one; returns the latest snapshot. */
	async cancelTask(taskId) {
		if (this.activeTask?.snapshot.taskId === taskId) {
			this.activeTask.controller.abort();
			this.workerClient?.cancelTask(taskId).catch(() => {});
			return cloneTaskSnapshot(this.activeTask.snapshot);
		}
		const idx = this.taskQueue.findIndex((t) => t.snapshot.taskId === taskId);
		if (idx !== -1) {
			const [task] = this.taskQueue.splice(idx, 1);
			this.finishTask(task, "cancelled", null);
			return cloneTaskSnapshot(task.snapshot);
		}
		const recent = this.recentTasks.find((t) => t.taskId === taskId);
		if (recent !== void 0) return cloneTaskSnapshot(recent);
		throw new TaskNotFoundError(taskId);
	}
	/** Run FTS optimize plus incremental vacuum (or full VACUUM) as a task. */
	async compactIndex(request) {
		const forceFullVacuum = request?.forceFullVacuum === true;
		let finishedTaskId = "";
		await this.enqueueTask({
			kind: "db_compact",
			workspaceId: null,
			workspaceTitle: null,
			sessionId: null,
			priority: "normal",
			reason: forceFullVacuum ? "manual-vacuum" : "manual-compact",
			cancellable: true,
			run: async (task) => {
				finishedTaskId = task.snapshot.taskId;
				await this.executeCompact(task, forceFullVacuum);
			}
		});
		const found = this.recentTasks.find((t) => t.taskId === finishedTaskId);
		if (found !== void 0) return cloneTaskSnapshot(found);
		throw new TaskNotFoundError(finishedTaskId);
	}
	/** Restart a degraded or stopped worker and resync enabled workspaces. */
	async retryWorker() {
		if (this.workerClient === void 0 || this.closed) throw new SessionQueryError("workspace search engine is not open", "SESSION_QUERY_SEARCH_DISABLED");
		const res = await this.workerClient.retryRestart();
		this.dbStats = cloneDbStats(res.dbStats);
		this.workerState = this.workerClient.workerState;
		this.workerLastError = this.workerClient.currentError;
		this.workerRestartCount = this.workerClient.totalRestarts;
		if (this.enabledWorkspaceIdsCache.size > 0) this.schedulePostRebuildSync();
		return this.getWorkerStatus();
	}
	activeTaskForWorkspace(workspaceId) {
		if (this.activeTask?.snapshot.workspaceId === workspaceId) return cloneTaskSnapshot(this.activeTask.snapshot);
		const queued = this.taskQueue.find((t) => t.snapshot.workspaceId === workspaceId);
		return queued !== void 0 ? cloneTaskSnapshot(queued.snapshot) : null;
	}
	buildWorkspaceSummary(workspaceId, title, path, totalSessions, stat) {
		const config = this.configStore.get(workspaceId);
		const runtime = this.getWorkspaceRuntimeStats(workspaceId);
		const activeTask = this.activeTaskForWorkspace(workspaceId);
		const status = activeTask !== null ? "indexing" : runtime.lastError !== null ? "error" : "idle";
		return {
			workspaceId,
			title,
			path,
			isUngrouped: workspaceId === UNGROUPED_WORKSPACE_ID,
			enabled: config.enabled,
			includeToolResult: config.includeToolResult,
			status,
			totalSessions,
			indexedSessions: stat?.sessionCount ?? 0,
			indexSizeBytes: stat?.logicalIndexBytes ?? 0,
			progressCompleted: activeTask?.progressCompleted ?? runtime.progressCompleted,
			progressTotal: activeTask?.progressTotal ?? runtime.progressTotal,
			lastFailed: activeTask?.failedCount ?? runtime.lastFailed,
			lastIndexedAt: stat?.lastIndexedAt ?? runtime.lastIndexedAt,
			lastError: runtime.lastError,
			updatedAt: config.updatedAt,
			activeTask,
			needsTokenizerRebuild: (stat?.needsTokenizerRebuildCount ?? 0) > 0
		};
	}
	async summarizeSingleWorkspace(workspaceId) {
		const worker = this.workerClient;
		const ws = this.assertWorkspaceExists(workspaceId);
		const stat = (worker !== void 0 && this.workerState !== "degraded" ? await worker.getWorkspaceSummaryStats().catch(() => []) : []).find((s) => s.workspaceId === workspaceId);
		let totalSessions = 0;
		try {
			const corpus = await this.collectCorpusOwnership();
			for (const entry of corpus.sessions.values()) if (entry.workspaceId === workspaceId && !entry.archived) totalSessions += 1;
		} catch {}
		return this.buildWorkspaceSummary(workspaceId, ws?.title ?? "", ws ? await this.resolveCanonicalPath(ws.path) : null, totalSessions, stat);
	}
	/** Aggregate index status across registered workspaces and the ungrouped bucket. */
	async getIndexStatus(signal) {
		assertNotAborted(signal);
		await this.syncIfExternalChange();
		const worker = this.workerClient;
		if (worker !== void 0 && this.workerState !== "degraded") try {
			this.dbStats = await worker.getDbStats();
		} catch {}
		const corpus = await this.collectCorpusOwnership(signal);
		const statsRows = worker !== void 0 && this.workerState !== "degraded" ? await worker.getWorkspaceSummaryStats().catch(() => []) : [];
		const statsByWs = new Map(statsRows.map((row) => [row.workspaceId, row]));
		const countsByWs = /* @__PURE__ */ new Map();
		for (const entry of corpus.sessions.values()) {
			if (entry.archived) continue;
			countsByWs.set(entry.workspaceId, (countsByWs.get(entry.workspaceId) ?? 0) + 1);
		}
		const workspaces = [];
		for (const ws of corpus.workspaces) workspaces.push(this.buildWorkspaceSummary(ws.id, ws.title, corpus.canonicalPaths.get(ws.id) ?? ws.path, countsByWs.get(ws.id) ?? 0, statsByWs.get(ws.id)));
		const ungroupedTotal = countsByWs.get("__ungrouped__") ?? 0;
		const ungroupedStat = statsByWs.get(UNGROUPED_WORKSPACE_ID);
		if (ungroupedTotal > 0 || (ungroupedStat?.sessionCount ?? 0) > 0 || this.configStore.isEnabled("__ungrouped__")) workspaces.push(this.buildWorkspaceSummary(UNGROUPED_WORKSPACE_ID, "", null, ungroupedTotal, ungroupedStat));
		let enabledWorkspaceCount = 0;
		let totalIndexedSessions = 0;
		for (const ws of workspaces) {
			if (ws.enabled) enabledWorkspaceCount += 1;
			totalIndexedSessions += ws.indexedSessions;
		}
		return {
			available: true,
			unavailableReason: null,
			dbPath: this.dbStats.dbPath ?? this.config.path,
			dbSizeBytes: this.dbStats.dbSizeBytes,
			dbStats: cloneDbStats(this.dbStats),
			workerStatus: this.getWorkerStatus(),
			enabledWorkspaceCount,
			totalIndexedSessions,
			workspaces
		};
	}
	/** Persist a workspace's index config, cancelling/clearing or resyncing as needed. */
	async updateWorkspaceConfig(request) {
		this.assertWorkspaceExists(request.workspaceId);
		const worker = this.requireWorker();
		const prev = this.configStore.get(request.workspaceId);
		const next = {
			enabled: request.enabled ?? prev.enabled,
			includeToolResult: request.includeToolResult ?? prev.includeToolResult,
			updatedAt: Date.now()
		};
		await this.configStore.set(request.workspaceId, next);
		this.syncEnabledWorkspaceCache();
		if (!next.enabled) {
			await this.cancelWorkspace(request.workspaceId);
			for (const dirty of [...this.dirtySessions.values()]) if (dirty.workspaceId === request.workspaceId) this.clearDirtyState(dirty.sessionId);
			if (request.clearIndex !== false) await this.enqueueTask({
				kind: "workspace_clear",
				workspaceId: request.workspaceId,
				workspaceTitle: this.workspaceTitleFor(request.workspaceId),
				sessionId: null,
				priority: "normal",
				reason: "disable-clear",
				cancellable: false,
				run: async (task) => {
					this.updateTaskPhase(task, "indexing", {
						progressCompleted: 0,
						progressTotal: 1
					});
					const res = await worker.clearWorkspace({
						taskId: task.snapshot.taskId,
						workspaceId: request.workspaceId
					});
					this.maybeScheduleAutoCompact(res.deletedSinceOptimize);
					this.updateTaskPhase(task, "indexing", {
						progressCompleted: 1,
						progressTotal: 1
					});
				}
			});
		} else if (!prev.enabled || next.includeToolResult !== prev.includeToolResult) {
			const rebuild = next.includeToolResult !== prev.includeToolResult && prev.enabled;
			this.trackBackground(this.enqueueTask({
				kind: rebuild ? "workspace_rebuild" : "workspace_incremental",
				workspaceId: request.workspaceId,
				workspaceTitle: this.workspaceTitleFor(request.workspaceId),
				sessionId: null,
				priority: "normal",
				reason: rebuild ? "include-tool-result-changed" : "enabled",
				cancellable: true,
				run: (task) => this.executeWorkspaceBackfill(task, request.workspaceId, rebuild)
			}).catch(() => {}));
		}
		return this.summarizeSingleWorkspace(request.workspaceId);
	}
	/** Force a full reindex of one enabled workspace after clearing cached docs. */
	async rebuildWorkspace(workspaceId) {
		this.assertWorkspaceExists(workspaceId);
		this.requireWorker();
		if (!this.configStore.isEnabled(workspaceId)) throw new WorkspaceIndexDisabledError(workspaceId);
		this.lruCache.clear();
		this.trackBackground(this.enqueueTask({
			kind: "workspace_rebuild",
			workspaceId,
			workspaceTitle: this.workspaceTitleFor(workspaceId),
			sessionId: null,
			priority: "normal",
			reason: "manual-rebuild",
			cancellable: true,
			run: (task) => this.executeWorkspaceBackfill(task, workspaceId, true)
		}).catch(() => {}));
		return this.summarizeSingleWorkspace(workspaceId);
	}
	/** Cancel workspace work and remove all indexed rows for that workspace. */
	async clearWorkspace(workspaceId) {
		this.assertWorkspaceExists(workspaceId);
		const worker = this.requireWorker();
		await this.cancelWorkspace(workspaceId);
		for (const dirty of [...this.dirtySessions.values()]) if (dirty.workspaceId === workspaceId) this.clearDirtyState(dirty.sessionId);
		await this.enqueueTask({
			kind: "workspace_clear",
			workspaceId,
			workspaceTitle: this.workspaceTitleFor(workspaceId),
			sessionId: null,
			priority: "normal",
			reason: "manual-clear",
			cancellable: false,
			run: async (task) => {
				this.updateTaskPhase(task, "indexing", {
					progressCompleted: 0,
					progressTotal: 1
				});
				const res = await worker.clearWorkspace({
					taskId: task.snapshot.taskId,
					workspaceId
				});
				this.maybeScheduleAutoCompact(res.deletedSinceOptimize);
				this.updateTaskPhase(task, "indexing", {
					progressCompleted: 1,
					progressTotal: 1
				});
			}
		});
		this.emitIndexStateChanged();
		return this.summarizeSingleWorkspace(workspaceId);
	}
	/** Abort the active task and drop queued tasks belonging to one workspace. */
	async cancelWorkspace(workspaceId) {
		this.assertWorkspaceExists(workspaceId);
		if (this.activeTask?.snapshot.workspaceId === workspaceId) {
			this.activeTask.controller.abort();
			this.workerClient?.cancelTask(this.activeTask.snapshot.taskId).catch(() => {});
		}
		for (let i = this.taskQueue.length - 1; i >= 0; i -= 1) if (this.taskQueue[i].snapshot.workspaceId === workspaceId) {
			const [task] = this.taskQueue.splice(i, 1);
			this.finishTask(task, "cancelled", null);
		}
		return this.summarizeSingleWorkspace(workspaceId);
	}
	/**
	* Load searchable event docs from the freshest available source: disposed
	* snapshot, live session memory, or cold persistence (LRU cached by
	* revision). Returns null when the session cannot be read.
	*/
	async loadSessionDocs(sessionId, revisionHint, fallbackHeader, fallbackTitle, signal) {
		assertNotAborted(signal);
		const dirty = this.dirtySessions.get(sessionId);
		if (dirty?.disposedSnapshot !== void 0) {
			const snap = dirty.disposedSnapshot;
			return {
				header: snap.header,
				title: snap.title,
				docs: buildSessionEventSearchDocuments(SessionId(sessionId), snap.events),
				compactionSummarySeqs: collectCompactionSummarySeqs(snap.events),
				live: false,
				persisted: snap.persisted
			};
		}
		const liveSession = this.ctx.sessions.get(SessionId(sessionId));
		if (liveSession !== void 0) {
			const events = liveSession.snapshotEvents();
			const title = this.resolveTitleSync(liveSession.header, liveSession, events) || fallbackTitle || "";
			let persisted = false;
			if (revisionHint?.startsWith("cold:")) persisted = true;
			else if (revisionHint?.startsWith("live:")) {
				const parts = revisionHint.split(":");
				persisted = parts.length > 6 && parts[6].length > 0;
			} else {
				const persistence = this.getPersistence();
				if (persistence !== void 0 && typeof persistence.stat === "function") try {
					persisted = await persistence.stat(SessionId(sessionId)) !== void 0;
				} catch {}
			}
			return {
				header: liveSession.header,
				title,
				docs: buildSessionEventSearchDocuments(SessionId(sessionId), events),
				compactionSummarySeqs: collectCompactionSummarySeqs(events),
				live: true,
				persisted
			};
		}
		const persistence = this.getPersistence();
		if (persistence === void 0) return fallbackHeader !== void 0 ? {
			header: fallbackHeader,
			title: fallbackTitle ?? "",
			docs: [],
			compactionSummarySeqs: EMPTY_COMPACTION_SUMMARY_SEQS,
			live: false,
			persisted: false
		} : null;
		let rev = revisionHint;
		if (rev === void 0 && typeof persistence.stat === "function") try {
			rev = String((await persistence.stat(SessionId(sessionId)))?.revision ?? "");
		} catch {
			rev = void 0;
		}
		if (rev !== void 0 && rev.length > 0) {
			const cached = this.lruCache.get(sessionId, rev);
			if (cached !== void 0) return {
				header: cached.header,
				title: cached.title,
				docs: cached.docs,
				compactionSummarySeqs: cached.compactionSummarySeqs,
				live: false,
				persisted: true
			};
		}
		try {
			const cold = await readColdSessionLog(persistence, SessionId(sessionId), signal);
			const title = await this.resolveTitle(sessionId, cold.header, void 0, cold.events);
			const docs = buildSessionEventSearchDocuments(SessionId(sessionId), cold.events);
			const compactionSummarySeqs = collectCompactionSummarySeqs(cold.events);
			const cacheKeyRev = rev && rev.length > 0 ? rev : `cold:${cold.events.length}:${cold.events.length > 0 ? Number(cold.events[cold.events.length - 1].seq) : -1}`;
			this.lruCache.set(sessionId, cacheKeyRev, cold.header, title, docs, compactionSummarySeqs);
			return {
				header: cold.header,
				title: title || fallbackTitle || "",
				docs,
				compactionSummarySeqs,
				live: false,
				persisted: true
			};
		} catch (error) {
			if (isAbortError(error)) throw error;
			return null;
		}
	}
	/**
	* Apply the parsed query and metadata filters to in-memory docs, producing
	* ranked matches with snippets. Surfaces and exclusions are enforced here,
	* not in FTS5 candidate recall.
	*/
	matchDocsInMemory(sessionId, title, docs, parsed, filters, options) {
		const matches = [];
		const titleMatched = title.length > 0 && matchTextWithParsedQuery(title, parsed);
		const maxSeq = options?.maxSeqExclusive;
		for (const doc of docs) {
			if (maxSeq !== void 0 && Number(doc.seq) >= maxSeq) continue;
			if (!matchesEventMetadataFilters(doc, filters)) continue;
			const bodyExcluded = matchesExcludedClauses(doc.text, parsed);
			const bodyMatched = !bodyExcluded && matchTextWithParsedQuery(doc.text, parsed);
			const effectiveTitleMatched = titleMatched && !bodyExcluded;
			const combinedMatched = !bodyExcluded && !bodyMatched && !effectiveTitleMatched && title.length > 0 ? matchTextWithParsedQuery(`${title}\n${doc.text}`, parsed) : false;
			if (!bodyMatched && !effectiveTitleMatched && !combinedMatched) continue;
			const { snippet, matchField } = buildSnippet(doc.text, title, parsed.displayTerms, this.config.snippetChars);
			const lowerDoc = doc.text.toLowerCase();
			const termHits = parsed.displayTerms.filter((t) => lowerDoc.includes(t.toLowerCase())).length;
			const score = (matchField === "both" ? 10 : matchField === "title" ? 6 : 3) + Math.min(termHits, 5) * .2;
			matches.push({
				sessionId,
				seq: Number(doc.seq),
				type: String(doc.type),
				time: Number(doc.time),
				surface: doc.surface,
				snippet,
				matchField,
				score,
				isCompactionSummary: isCompactionSummaryDoc(doc, options?.compactionSummarySeqs)
			});
		}
		if (matches.length === 0 && titleMatched && maxSeq === void 0) {
			if (matchesEventMetadataFilters({
				sessionId: SessionId(sessionId),
				seq: SessionSeq(0),
				type: "session/title",
				time: 0,
				surface: "log-only",
				text: title
			}, filters)) {
				const { snippet } = buildSnippet("", title, parsed.displayTerms, this.config.snippetChars);
				matches.push({
					sessionId,
					seq: 0,
					type: "session/title",
					time: 0,
					surface: "log-only",
					snippet,
					matchField: "title",
					score: 5,
					isCompactionSummary: false
				});
			}
		}
		matches.sort(compareMatchedEvents);
		return matches;
	}
	/**
	* Evaluate sessions with pending dirty state directly from memory so events
	* not yet written to the index are searchable and fresher revisions shadow
	* stale FTS rows. Only dirty sessions need overlay evaluation.
	*/
	async evaluateLiveOverlaySessions(input) {
		const liveEvaluatedIds = /* @__PURE__ */ new Set();
		const liveHits = [];
		const matchesPerSession = normalizeMatchesPerSession(input.matchesPerSession);
		for (const dirty of this.dirtySessions.values()) {
			assertNotAborted(input.signal);
			if (!input.targetWorkspaceIds.has(dirty.workspaceId)) continue;
			if (input.archivedIds.has(dirty.sessionId)) continue;
			const loaded = await this.loadSessionDocs(dirty.sessionId, void 0, void 0, void 0, input.signal);
			if (loaded === null) continue;
			liveEvaluatedIds.add(dirty.sessionId);
			if (input.sessionFilters !== void 0 && !matchesSessionFilters(loaded.header, loaded.live, loaded.persisted, input.sessionFilters)) continue;
			if (!matchesOriginFilter(loaded.header.origin ?? null, input.origins)) continue;
			const eventMatches = this.matchDocsInMemory(dirty.sessionId, loaded.title, loaded.docs, input.parsed, input.eventFilters, { compactionSummarySeqs: loaded.compactionSummarySeqs });
			if (eventMatches.length === 0) continue;
			const matches = eventMatches.slice(0, matchesPerSession);
			const best = matches[0];
			if (best.type === "session/title" && best.time === 0) best.time = loaded.header.createdAt;
			liveHits.push({
				sessionId: dirty.sessionId,
				workspaceId: dirty.workspaceId,
				header: loaded.header,
				title: loaded.title,
				live: loaded.live,
				persisted: loaded.persisted,
				liveOverlay: true,
				matchCount: eventMatches.length,
				bestMatch: best,
				matches,
				rankScore: best.score + .01
			});
		}
		return {
			liveEvaluatedIds,
			liveHits
		};
	}
	/**
	* Two-stage session search. Stage 1 recalls candidate sessions from FTS5
	* without exclusion clauses and evaluates the Live Overlay in parallel;
	* stage 2 loads exact documents, applies metadata/surface filters, and
	* computes snippets and ranking. The candidate window expands once if
	* stage-2 filtering leaves too few results.
	*/
	async runTwoStageSessionSearch(input) {
		assertNotAborted(input.signal);
		const matchesPerSession = normalizeMatchesPerSession(input.matchesPerSession);
		if (input.targetWorkspaceIds.length === 0) return {
			page: [],
			hasMore: false,
			totalMatched: 0
		};
		const worker = this.requireWorker();
		const targetSet = new Set(input.targetWorkspaceIds);
		const archivedIds = this.getArchivedIdSet();
		const columns = selectTargetColumns(extractEventTypesFromFilters(input.eventFilters));
		const bucketMatch = buildBucketFtsMatchQuery(input.parsed, columns, { includeExcludes: false });
		const originsForSql = input.origins === void 0 || input.origins.length === 0 ? [] : [...input.origins];
		const needed = input.offset + input.limit + 1;
		let candidateLimit = Math.min(500, Math.max(needed * 5, 120));
		const livePromise = this.evaluateLiveOverlaySessions({
			parsed: input.parsed,
			targetWorkspaceIds: targetSet,
			eventFilters: input.eventFilters,
			sessionFilters: input.sessionFilters,
			origins: input.origins,
			archivedIds,
			matchesPerSession,
			signal: input.signal
		});
		let ftsCandidates = [];
		try {
			ftsCandidates = await worker.queryCandidates({
				ftsMatch: bucketMatch,
				columns,
				workspaceIds: input.targetWorkspaceIds,
				origins: originsForSql,
				limit: candidateLimit
			});
		} catch (error) {
			if (isAbortError(error)) throw error;
			throw error;
		}
		const { liveEvaluatedIds, liveHits } = await livePromise;
		const evaluatedIds = new Set(liveEvaluatedIds);
		const merged = [...liveHits];
		const evaluateFtsBatch = async (candidates) => {
			for (const candidate of candidates) {
				assertNotAborted(input.signal);
				if (evaluatedIds.has(candidate.sessionId)) continue;
				evaluatedIds.add(candidate.sessionId);
				if (archivedIds.has(candidate.sessionId)) continue;
				if (!targetSet.has(candidate.workspaceId)) continue;
				const header = rowToSessionHeader(candidate);
				if (input.sessionFilters !== void 0 && !matchesSessionFilters(header, candidate.live, candidate.persisted, input.sessionFilters)) continue;
				if (!matchesOriginFilter(header.origin ?? null, input.origins)) continue;
				const loaded = await this.loadSessionDocs(candidate.sessionId, candidate.revision, header, candidate.title, input.signal);
				if (loaded === null) continue;
				const eventMatches = this.matchDocsInMemory(candidate.sessionId, loaded.title || candidate.title, loaded.docs, input.parsed, input.eventFilters, { compactionSummarySeqs: loaded.compactionSummarySeqs });
				if (eventMatches.length === 0) continue;
				const matches = eventMatches.slice(0, matchesPerSession);
				const best = matches[0];
				if (best.type === "session/title" && best.time === 0) best.time = header.createdAt;
				const bm25Boost = Number.isFinite(candidate.bm25Score) ? Math.max(0, -candidate.bm25Score) : 0;
				merged.push({
					sessionId: candidate.sessionId,
					workspaceId: candidate.workspaceId,
					header: loaded.header,
					title: loaded.title || candidate.title,
					live: loaded.live,
					persisted: loaded.persisted,
					liveOverlay: false,
					matchCount: eventMatches.length,
					bestMatch: best,
					matches,
					rankScore: best.score + Math.min(bm25Boost, 10) * .1
				});
			}
		};
		await evaluateFtsBatch(ftsCandidates);
		while (merged.length < needed && ftsCandidates.length >= candidateLimit && candidateLimit < 500) {
			candidateLimit = 500;
			ftsCandidates = await worker.queryCandidates({
				ftsMatch: bucketMatch,
				columns,
				workspaceIds: input.targetWorkspaceIds,
				origins: originsForSql,
				limit: candidateLimit
			});
			await evaluateFtsBatch(ftsCandidates);
		}
		merged.sort(compareMatchedSessions);
		return {
			page: merged.slice(input.offset, input.offset + input.limit),
			hasMore: merged.length > input.offset + input.limit,
			totalMatched: merged.length
		};
	}
	/** Host-facing session search with generation-bound pagination cursors. */
	async searchSessions(request, exec) {
		assertNotAborted(exec?.signal);
		await this.syncIfExternalChange();
		const parsed = parseSearchQuery(request.query);
		const limit = normalizeLimit(request.limit, this.config.defaultLimit, this.config.maxLimit);
		const sessionFilters = materializeSessionFilters(request.sessionFilters);
		const eventFilters = materializeEventMetadataFilters(request.eventFilters);
		const enabledWorkspaces = this.configStore.enabledWorkspaceIds().sort();
		if (enabledWorkspaces.length === 0) return { items: [] };
		const generations = await this.requireWorker().getWorkspaceGenerations(enabledWorkspaces);
		const fingerprint = sessionRequestFingerprint(parsed.ftsMatch, sessionFilters, eventFilters, limit);
		const offset = request.cursor === void 0 ? 0 : decodeCursor(request.cursor, this.instanceId, "sessions", fingerprint, generations);
		const { page, hasMore } = await this.runTwoStageSessionSearch({
			parsed,
			targetWorkspaceIds: enabledWorkspaces,
			eventFilters,
			sessionFilters,
			limit,
			offset,
			signal: exec?.signal
		});
		const items = page.map((hit) => ({
			header: hit.header,
			live: hit.live,
			persisted: hit.persisted,
			bestMatch: {
				sessionId: SessionId(hit.sessionId),
				seq: SessionSeq(hit.bestMatch.seq),
				type: hit.bestMatch.type,
				time: hit.bestMatch.time,
				surface: hit.bestMatch.surface,
				snippet: hit.bestMatch.snippet
			}
		}));
		const nextCursor = hasMore ? encodeCursor({
			version: 1,
			instance: this.instanceId,
			scope: "sessions",
			fingerprint,
			generations,
			offset: offset + limit
		}) : void 0;
		return nextCursor === void 0 ? { items } : {
			items,
			nextCursor
		};
	}
	/** Host-facing event search within one indexed session. */
	async searchEvents(request, exec) {
		assertNotAborted(exec?.signal);
		await this.syncIfExternalChange();
		const parsed = parseSearchQuery(request.query);
		const limit = normalizeLimit(request.limit, this.config.defaultLimit, this.config.maxLimit);
		const filters = materializeEventMetadataFilters(request.filters);
		const sessionId = String(request.sessionId);
		if (this.getArchivedIdSet().has(sessionId)) throw new SessionQueryError(`session "${sessionId}" not found`, "SESSION_QUERY_SESSION_NOT_FOUND");
		const indexedRow = await this.requireWorker().getIndexedSession(sessionId);
		const liveSession = this.ctx.sessions.get(SessionId(sessionId));
		const workspaceId = indexedRow?.workspaceId ?? (liveSession !== void 0 ? await this.resolveWorkspaceForHeader(sessionId, liveSession.header.cwd) : void 0);
		if (workspaceId === void 0 || !this.configStore.isEnabled(workspaceId)) throw new SessionQueryError(`session "${sessionId}" not found or its workspace search index is disabled`, "SESSION_QUERY_SESSION_NOT_FOUND");
		const loaded = await this.loadSessionDocs(sessionId, indexedRow?.revision, indexedRow ? rowToSessionHeader(indexedRow) : void 0, indexedRow?.title, exec?.signal);
		if (loaded === null) throw new SessionQueryError(`session "${sessionId}" not found`, "SESSION_QUERY_SESSION_NOT_FOUND");
		const generations = { [`session:${sessionId}`]: indexedRow?.sessionGeneration ?? 0 };
		const fingerprint = eventRequestFingerprint(sessionId, parsed.ftsMatch, filters, limit);
		const offset = request.cursor === void 0 ? 0 : decodeCursor(request.cursor, this.instanceId, "events", fingerprint, generations);
		const matches = this.matchDocsInMemory(sessionId, loaded.title, loaded.docs, parsed, filters, { compactionSummarySeqs: loaded.compactionSummarySeqs });
		const page = matches.slice(offset, offset + limit);
		const hasMore = matches.length > offset + limit;
		const items = page.map((m) => ({
			sessionId: SessionId(m.sessionId),
			seq: SessionSeq(m.seq),
			type: m.type,
			time: m.time,
			surface: m.surface,
			snippet: m.snippet
		}));
		const nextCursor = hasMore ? encodeCursor({
			version: 1,
			instance: this.instanceId,
			scope: "events",
			fingerprint,
			generations,
			offset: offset + limit
		}) : void 0;
		return {
			session: loaded.header,
			items,
			...nextCursor === void 0 ? {} : { nextCursor }
		};
	}
	/** Plugin API session search with per-session match expansion and metadata. */
	async searchSessionsAdvanced(request, exec) {
		const startedAt = Date.now();
		assertNotAborted(exec?.signal);
		await this.syncIfExternalChange();
		assertFilterArrayLimit("workspaceIds", request.workspaceIds);
		assertFilterArrayLimit("eventTypes", request.eventTypes);
		assertFilterArrayLimit("surfaces", request.surfaces);
		assertFilterArrayLimit("origins", request.origins);
		const parsed = parseSearchQuery(request.query);
		const limit = normalizeLimit(request.limit, this.config.defaultLimit, this.config.maxLimit);
		const matchesPerSession = normalizeMatchesPerSession(request.matchesPerSession);
		const enabledWorkspaces = this.configStore.enabledWorkspaceIds().sort();
		const targetWorkspaceIds = request.workspaceIds !== void 0 && request.workspaceIds.length > 0 ? request.workspaceIds.filter((id) => this.configStore.isEnabled(id)).sort() : enabledWorkspaces;
		if (enabledWorkspaces.length === 0 || targetWorkspaceIds.length === 0) return {
			query: request.query,
			queryTokens: [...parsed.displayTerms],
			items: [],
			nextCursor: null,
			totalMatchedSessions: 0,
			enabledWorkspaceCount: enabledWorkspaces.length,
			tookMs: Math.max(0, Date.now() - startedAt)
		};
		const generations = await this.requireWorker().getWorkspaceGenerations(targetWorkspaceIds);
		const fingerprint = advancedSessionsRequestFingerprint({
			ftsMatch: parsed.ftsMatch,
			workspaceIds: request.workspaceIds,
			eventTypes: request.eventTypes,
			surfaces: request.surfaces,
			origins: request.origins,
			limit,
			matchesPerSession
		});
		const offset = request.cursor === void 0 ? 0 : decodeCursor(request.cursor, this.instanceId, "advanced-sessions", fingerprint, generations);
		const eventFilters = buildMetadataFiltersFromRequest(request.eventTypes, request.surfaces);
		const { page, hasMore, totalMatched } = await this.runTwoStageSessionSearch({
			parsed,
			targetWorkspaceIds,
			eventFilters,
			origins: request.origins,
			limit,
			offset,
			matchesPerSession,
			signal: exec?.signal
		});
		const { workspaces } = this.listRegisteredWorkspacesSafe();
		const titleByWs = new Map(workspaces.map((w) => [String(w.id), w.title]));
		const items = page.map((hit) => {
			const matches = hit.matches.map((match) => ({
				sessionId: hit.sessionId,
				seq: match.seq,
				type: match.type,
				time: match.time,
				surface: match.surface,
				snippet: match.snippet,
				matchField: match.matchField
			}));
			const bestMatch = matches[0];
			return {
				sessionId: hit.sessionId,
				title: hit.title.length > 0 ? hit.title : null,
				workspaceId: hit.workspaceId,
				workspaceTitle: hit.workspaceId === "__ungrouped__" ? null : titleByWs.get(hit.workspaceId) ?? null,
				cwd: hit.header.cwd ?? null,
				origin: hit.header.origin ?? null,
				parentSessionId: hit.header.parentSession ? String(hit.header.parentSession) : null,
				live: hit.live,
				persisted: hit.persisted,
				createdAt: hit.header.createdAt,
				matchCount: hit.matchCount,
				bestMatch,
				matches,
				...hit.liveOverlay ? { liveOverlay: true } : {}
			};
		});
		const nextCursor = hasMore ? encodeCursor({
			version: 1,
			instance: this.instanceId,
			scope: "advanced-sessions",
			fingerprint,
			generations,
			offset: offset + limit
		}) : null;
		return {
			query: request.query,
			queryTokens: [...parsed.displayTerms],
			items,
			nextCursor,
			totalMatchedSessions: totalMatched,
			enabledWorkspaceCount: enabledWorkspaces.length,
			tookMs: Math.max(0, Date.now() - startedAt)
		};
	}
	/** Plugin API event search with metadata filters and cursor pagination. */
	async searchSessionEventsAdvanced(request, exec) {
		return this.searchSessionEventsInternal(request, {
			skipWorkspaceEnabledCheck: false,
			signal: exec?.signal
		});
	}
	/**
	* Event-search entry used by model-side tools (`session_event_search` on
	* the agent's own session): callers may bypass the workspace-enabled check
	* and clamp results to `seq < maxSeqExclusive`.
	*/
	async searchSessionEventsForTool(request, options) {
		return this.searchSessionEventsInternal(request, {
			skipWorkspaceEnabledCheck: options?.skipWorkspaceEnabledCheck ?? true,
			maxSeqExclusive: options?.maxSeqExclusive,
			signal: options?.signal
		});
	}
	async searchSessionEventsInternal(request, options) {
		const startedAt = Date.now();
		assertNotAborted(options.signal);
		await this.syncIfExternalChange();
		assertFilterArrayLimit("eventTypes", request.eventTypes);
		assertFilterArrayLimit("surfaces", request.surfaces);
		const parsed = parseSearchQuery(request.query);
		const limit = normalizeLimit(request.limit, this.config.defaultLimit, this.config.maxLimit);
		const sessionId = request.sessionId;
		const archivedIds = this.getArchivedIdSet();
		if (!options.skipWorkspaceEnabledCheck && archivedIds.has(sessionId)) throw new SessionQueryError(`session "${sessionId}" not found`, "SESSION_QUERY_SESSION_NOT_FOUND");
		const worker = this.workerClient;
		const indexedRow = worker !== void 0 && this.workerState !== "degraded" ? await worker.getIndexedSession(sessionId).catch(() => null) : null;
		const liveSession = this.ctx.sessions.get(SessionId(sessionId));
		let workspaceId = indexedRow?.workspaceId;
		if (workspaceId === void 0 && liveSession !== void 0) workspaceId = await this.resolveWorkspaceForHeader(sessionId, liveSession.header.cwd);
		else if (workspaceId === void 0 && !options.skipWorkspaceEnabledCheck) {
			const persistence = this.getPersistence();
			if (persistence !== void 0 && typeof persistence.stat === "function") try {
				const stat = await persistence.stat(SessionId(sessionId));
				if (stat !== void 0) workspaceId = await this.resolveWorkspaceForHeader(sessionId, stat.header.cwd);
			} catch {}
		}
		if (!options.skipWorkspaceEnabledCheck) {
			if (workspaceId === void 0) throw new SessionQueryError(`session "${sessionId}" not found`, "SESSION_QUERY_SESSION_NOT_FOUND");
			if (!this.configStore.isEnabled(workspaceId)) throw new WorkspaceIndexDisabledError(workspaceId, sessionId);
		}
		const loaded = await this.loadSessionDocs(sessionId, indexedRow?.revision, indexedRow ? rowToSessionHeader(indexedRow) : void 0, indexedRow?.title, options.signal);
		if (loaded === null) throw new SessionQueryError(`session "${sessionId}" not found`, "SESSION_QUERY_SESSION_NOT_FOUND");
		const generations = { [`session:${sessionId}`]: indexedRow?.sessionGeneration ?? 0 };
		const fingerprint = advancedEventsRequestFingerprint({
			sessionId,
			ftsMatch: parsed.ftsMatch,
			eventTypes: request.eventTypes,
			surfaces: request.surfaces,
			seqFrom: request.seqFrom ?? null,
			seqTo: request.seqTo ?? null,
			limit
		});
		const offset = request.cursor === void 0 ? 0 : decodeCursor(request.cursor, this.instanceId, "advanced-events", fingerprint, generations);
		const filters = buildMetadataFiltersFromRequest(request.eventTypes, request.surfaces);
		if (request.seqFrom !== void 0 || request.seqTo !== void 0) filters.push({
			kind: "seq",
			...request.seqFrom === void 0 ? {} : { from: request.seqFrom },
			...request.seqTo === void 0 ? {} : { to: request.seqTo }
		});
		const matches = this.matchDocsInMemory(sessionId, loaded.title, loaded.docs, parsed, filters, {
			maxSeqExclusive: options.maxSeqExclusive,
			compactionSummarySeqs: loaded.compactionSummarySeqs
		});
		const page = matches.slice(offset, offset + limit);
		const hasMore = matches.length > offset + limit;
		const items = page.map((m) => ({
			sessionId: m.sessionId,
			seq: m.seq,
			type: m.type,
			time: m.time,
			surface: m.surface,
			snippet: m.snippet,
			matchField: m.matchField
		}));
		const nextCursor = hasMore ? encodeCursor({
			version: 1,
			instance: this.instanceId,
			scope: "advanced-events",
			fingerprint,
			generations,
			offset: offset + limit
		}) : null;
		return {
			sessionId,
			title: loaded.title.length > 0 ? loaded.title : null,
			query: request.query,
			queryTokens: [...parsed.displayTerms],
			items,
			nextCursor,
			totalMatchedEvents: matches.length,
			tookMs: Math.max(0, Date.now() - startedAt)
		};
	}
};
// lib/types/query.js
/**
* Subpath host entry (`dsh-session-manager/query`).
*
* Provides the concrete `ctx.sessionQuery` backend (`WorkspaceSessionQueryEngine`)
* with workspace-scoped Schema v1 SQLite contentless FTS5 indexing running in
* an isolated `worker_threads` single writer.
*/
const name = "session-manager-query";
var query_default = WorkspaceSessionQueryEngine;
export { DEFAULT_SNIPPET_CHARS, FTS_TOKENIZER_NAME, QueryWorkerClient, SEARCH_CONFIG_DOMAIN_SPEC, SEARCH_SCHEMA_VERSION, SearchDatabase, TOKENIZER_VERSION, WORKSPACE_SEARCH_ENGINE_TAG, WorkerRpcError, WorkspaceIndexConfigStore, WorkspaceSessionQueryEngine, buildBucketFtsMatchQuery, buildSnippet, query_default as default, defaultWorkspaceIndexConfig, getDatabaseFileSizes, getWorkspaceSearchController, name, openSearchDatabase, parseSearchQuery, tokenizeForIndex };
