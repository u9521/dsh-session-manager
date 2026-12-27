import { parentPort } from "node:worker_threads";
import { mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
const FTS_TOKENIZER_NAME = "unicode61";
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
// lib/types/server/query/worker-protocol.js
/**
* High-priority requests jump ahead of queued batch work (`writeSessionsBatch`,
* `clearWorkspace`, `compact`) so search latency stays low during backfills.
*/
function isHighPriorityRequest(request) {
	switch (request.type) {
		case "init":
		case "queryCandidates":
		case "deleteSessions":
		case "getDbStats":
		case "getDataVersion":
		case "getWorkspaceGenerations":
		case "listIndexedSessionsForWorkspace":
		case "getIndexedSession":
		case "getWorkspaceSummaryStats":
		case "getFallbackWorkspaceConfig":
		case "listFallbackWorkspaceConfigs":
		case "upsertFallbackWorkspaceConfig":
		case "deleteFallbackWorkspaceConfig": return true;
		case "writeSessionsBatch":
		case "clearWorkspace":
		case "compact": return false;
		case "cancelTask":
		case "shutdown": return true;
	}
}
// lib/types/server/query/worker.js
/**
* Isolated `worker_threads` single-writer entry point for Schema v1 SQLite
* + contentless FTS5 indexing and prioritized candidate retrieval.
*
* Zero `@deepseek-ai/*` runtime or type imports.
*/
if (parentPort === null) throw new Error("query worker must be spawned via node:worker_threads");
const port = parentPort;
let searchDb = null;
let draining = false;
let shuttingDown = false;
const highQueue = [];
const batchQueue = [];
const cancelledTaskIds = /* @__PURE__ */ new Set();
function sendResponse(response) {
	const msg = {
		kind: "response",
		response
	};
	port.postMessage(msg);
}
function sendEvent(event) {
	const msg = {
		kind: "event",
		event
	};
	port.postMessage(msg);
}
function errorCodeOf(error) {
	if (error && typeof error === "object" && "code" in error) {
		const code = error.code;
		if (typeof code === "string" && code.length > 0) return code;
	}
	return "WORKER_ERROR";
}
function errorMessageOf(error) {
	if (error instanceof Error) return error.message;
	return String(error);
}
function requireDb() {
	if (searchDb === null) {
		const err = /* @__PURE__ */ new Error("Search database has not been initialized in worker.");
		err.code = "DB_NOT_INITIALIZED";
		throw err;
	}
	return searchDb;
}
function failCancelled(id, taskId) {
	sendResponse({
		id,
		ok: false,
		code: "TASK_CANCELLED",
		message: `Task ${taskId} was cancelled.`
	});
}
function rejectQueue(queue, code, message) {
	while (queue.length > 0) sendResponse({
		id: queue.shift().id,
		ok: false,
		code,
		message
	});
}
function executeRequest(request) {
	try {
		switch (request.type) {
			case "init": {
				if (searchDb !== null) {
					searchDb.close();
					searchDb = null;
				}
				const opened = openSearchDatabase(request.dbPath, {
					journalMode: request.journalMode,
					tokenizerVersion: request.tokenizerVersion
				});
				searchDb = opened.db;
				const dbStats = searchDb.getDbStats();
				sendEvent({
					type: "ready",
					schemaVersion: "1",
					rebuilt: opened.rebuilt,
					reclaimedBytesOnRebuild: opened.reclaimedBytesOnRebuild
				});
				sendEvent({
					type: "dbStatsChanged",
					dbStats
				});
				sendResponse({
					id: request.id,
					ok: true,
					data: {
						schemaVersion: "1",
						rebuilt: opened.rebuilt,
						reclaimedBytesOnRebuild: opened.reclaimedBytesOnRebuild,
						dbStats
					}
				});
				return;
			}
			case "queryCandidates": {
				const hits = requireDb().queryCandidates({
					ftsMatch: request.ftsMatch,
					columns: request.columns,
					workspaceIds: request.workspaceIds,
					origins: request.origins,
					limit: request.limit
				});
				sendResponse({
					id: request.id,
					ok: true,
					data: hits
				});
				return;
			}
			case "writeSessionsBatch": {
				if (request.taskId && cancelledTaskIds.has(request.taskId)) {
					failCancelled(request.id, request.taskId);
					return;
				}
				const result = requireDb().writeSessionsBatch(request.workspaceId, request.sessions, request.includeToolResult);
				if (request.taskId) sendEvent({
					type: "progress",
					taskId: request.taskId,
					phase: "indexing",
					completed: result.writtenCount,
					total: request.sessions.length,
					failed: 0
				});
				sendResponse({
					id: request.id,
					ok: true,
					data: result
				});
				return;
			}
			case "deleteSessions": {
				if (request.taskId && cancelledTaskIds.has(request.taskId)) {
					failCancelled(request.id, request.taskId);
					return;
				}
				const result = requireDb().deleteSessions(request.sessionIds);
				sendResponse({
					id: request.id,
					ok: true,
					data: result
				});
				return;
			}
			case "clearWorkspace": {
				if (cancelledTaskIds.has(request.taskId)) {
					failCancelled(request.id, request.taskId);
					return;
				}
				const db = requireDb();
				sendEvent({
					type: "progress",
					taskId: request.taskId,
					phase: "indexing",
					completed: 0,
					total: 1,
					failed: 0
				});
				const result = db.clearWorkspace(request.workspaceId);
				sendEvent({
					type: "progress",
					taskId: request.taskId,
					phase: "completed",
					completed: 1,
					total: 1,
					failed: 0
				});
				sendEvent({
					type: "dbStatsChanged",
					dbStats: db.getDbStats()
				});
				sendResponse({
					id: request.id,
					ok: true,
					data: result
				});
				return;
			}
			case "compact": {
				if (cancelledTaskIds.has(request.taskId)) {
					failCancelled(request.id, request.taskId);
					return;
				}
				const db = requireDb();
				sendEvent({
					type: "progress",
					taskId: request.taskId,
					phase: "compacting",
					completed: 0,
					total: 1,
					failed: 0
				});
				const result = db.compact({
					forceFullVacuum: request.forceFullVacuum,
					incrementalPages: request.incrementalPages ?? (request.forceFullVacuum ? 0 : 512)
				});
				sendEvent({
					type: "progress",
					taskId: request.taskId,
					phase: "completed",
					completed: 1,
					total: 1,
					failed: 0
				});
				sendEvent({
					type: "dbStatsChanged",
					dbStats: result.after
				});
				sendResponse({
					id: request.id,
					ok: true,
					data: result
				});
				return;
			}
			case "getDbStats": {
				const db = requireDb();
				sendResponse({
					id: request.id,
					ok: true,
					data: db.getDbStats()
				});
				return;
			}
			case "getDataVersion": {
				const db = requireDb();
				sendResponse({
					id: request.id,
					ok: true,
					data: db.getDataVersion()
				});
				return;
			}
			case "getWorkspaceGenerations": {
				const db = requireDb();
				sendResponse({
					id: request.id,
					ok: true,
					data: db.getWorkspaceGenerations(request.workspaceIds)
				});
				return;
			}
			case "listIndexedSessionsForWorkspace": {
				const db = requireDb();
				sendResponse({
					id: request.id,
					ok: true,
					data: db.listIndexedSessionsForWorkspace(request.workspaceId)
				});
				return;
			}
			case "getIndexedSession": {
				const db = requireDb();
				sendResponse({
					id: request.id,
					ok: true,
					data: db.getIndexedSession(request.sessionId)
				});
				return;
			}
			case "getWorkspaceSummaryStats": {
				const db = requireDb();
				sendResponse({
					id: request.id,
					ok: true,
					data: db.getWorkspaceSummaryStats()
				});
				return;
			}
			case "getFallbackWorkspaceConfig": {
				const db = requireDb();
				sendResponse({
					id: request.id,
					ok: true,
					data: db.getFallbackWorkspaceConfig(request.workspaceId)
				});
				return;
			}
			case "listFallbackWorkspaceConfigs": {
				const db = requireDb();
				sendResponse({
					id: request.id,
					ok: true,
					data: db.listFallbackWorkspaceConfigs()
				});
				return;
			}
			case "upsertFallbackWorkspaceConfig":
				requireDb().upsertFallbackWorkspaceConfig(request.config);
				sendResponse({
					id: request.id,
					ok: true,
					data: { updated: true }
				});
				return;
			case "deleteFallbackWorkspaceConfig": {
				const deleted = requireDb().deleteFallbackWorkspaceConfig(request.workspaceId);
				sendResponse({
					id: request.id,
					ok: true,
					data: { deleted }
				});
				return;
			}
			case "cancelTask":
			case "shutdown": return;
		}
	} catch (error) {
		const code = errorCodeOf(error);
		const message = errorMessageOf(error);
		sendEvent({
			type: "log",
			level: "error",
			message: `${request.type}: ${message}`
		});
		sendResponse({
			id: request.id,
			ok: false,
			code,
			message
		});
	}
}
function scheduleDrain() {
	if (draining || shuttingDown) return;
	if (highQueue.length === 0 && batchQueue.length === 0) return;
	draining = true;
	setImmediate(() => {
		draining = false;
		if (shuttingDown) return;
		const next = highQueue.shift() ?? batchQueue.shift();
		if (next !== void 0) executeRequest(next);
		if (highQueue.length > 0 || batchQueue.length > 0) scheduleDrain();
	});
}
function handleShutdown(id) {
	shuttingDown = true;
	rejectQueue(highQueue, "WORKER_SHUTDOWN", "Worker is shutting down.");
	rejectQueue(batchQueue, "WORKER_SHUTDOWN", "Worker is shutting down.");
	try {
		if (searchDb !== null) {
			searchDb.close();
			searchDb = null;
		}
	} catch (error) {
		sendEvent({
			type: "log",
			level: "warn",
			message: `close failed: ${errorMessageOf(error)}`
		});
	}
	sendResponse({
		id,
		ok: true,
		data: { closed: true }
	});
	port.close();
}
port.on("message", (message) => {
	if (shuttingDown) {
		sendResponse({
			id: message.id,
			ok: false,
			code: "WORKER_SHUTDOWN",
			message: "Worker is shutting down."
		});
		return;
	}
	if (message.type === "cancelTask") {
		cancelledTaskIds.add(message.taskId);
		if (cancelledTaskIds.size > 1024) {
			const first = cancelledTaskIds.values().next().value;
			if (first !== void 0) cancelledTaskIds.delete(first);
		}
		for (let i = batchQueue.length - 1; i >= 0; i -= 1) {
			const queued = batchQueue[i];
			if ("taskId" in queued && queued.taskId === message.taskId) {
				batchQueue.splice(i, 1);
				failCancelled(queued.id, message.taskId);
			}
		}
		sendResponse({
			id: message.id,
			ok: true,
			data: { cancelled: true }
		});
		return;
	}
	if (message.type === "shutdown") {
		handleShutdown(message.id);
		return;
	}
	if (isHighPriorityRequest(message)) highQueue.push(message);
	else batchQueue.push(message);
	scheduleDrain();
});
export {};
