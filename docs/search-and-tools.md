# Search and Tools

`dsh-session-manager` provides a workspace-scoped full-text session index, the
query pipeline that serves it, and a set of read-only model tools over session
history. The host plugin owns tool registration, policy resolution, and the
HTTP routes; the `dsh-session-manager/query` sub-plugin owns the SQLite FTS5
engine and its single-writer worker thread.

Related documents:

- [Architecture](./architecture.md) — entry points, build isolation, background
  task hub, and the HTTP API surface.
- [UI specification](./ui-spec.md) — Search & Index tab, Workspace Index
  Management, and the session tool panel.
- [Upgrade and cleanup](./upgrade-and-cleanup.md) and
  [In-place rollback](./rollback.md) — maintenance operations that interact
  with the index through removal and reindex hooks.

## 1. Workspace Search Engine (`WorkspaceSessionQueryEngine`)

### Source map and mounting

| File | Responsibility |
| --- | --- |
| `src/query.ts` | Subpath entry `dsh-session-manager/query`; exports the engine, tag helpers, tokenizer/database/worker/config symbols |
| `src/server/query/engine.ts` | `WorkspaceSessionQueryEngine`: scheduling, live overlay, two-stage retrieval, cursors, config, status API |
| `src/server/query/db.ts` | Schema v1 SQLite database, contentless FTS5 table, writes, candidate queries, compaction, stats |
| `src/server/query/extractor.ts` | Session denoising, tool-call deduplication, four-bucket extraction with byte budgets |
| `src/server/query/tokenizer-core.ts` | CJK-aware tokenizer, safe query parser, bucket-scoped MATCH builder, in-memory matcher, snippets |
| `src/server/query/tokenizer.ts` | Public tokenizer facade that wraps parser errors in `SessionQueryError` |
| `src/server/query/cursor.ts` | Filter limits, request fingerprints, opaque generation-bound cursor encoding/decoding |
| `src/server/query/config-store.ts` | Per-workspace index config persistence (`session_manager_search` v1 + SQLite fallback) |
| `src/server/query/worker.ts` | Isolated `worker_threads` single writer with priority queues |
| `src/server/query/worker-client.ts` | Main-thread RPC client, timeouts, restart backoff, degraded state |
| `src/server/query/worker-protocol.ts` | Request/response/event types and priority classification |

`src/query.ts` exports `name = 'session-manager-query'` and default-exports
`WorkspaceSessionQueryEngine`. The class extends the host `SessionQueryEngine`
Cordis service (`ctx.sessionQuery`), declares
`static inject = ['sessions', 'sessionProjections']`, and implements
`WorkspaceSearchController` and `RollbackIndexHooks`.

`cordis.patch.yml` disables the built-in `session-query-sqlite` provider and
inserts two plugins: `session-manager-query` (`dsh-session-manager/query`) with
`path: dshPath('state', 'session-manager', 'search.db')`, followed by the host
plugin `session-manager`. The host never imports the query engine at runtime;
it discovers the mounted controller through the symbol tag
`WORKSPACE_SEARCH_ENGINE_TAG` (`Symbol.for('dsh-session-manager.workspace-search-engine')`)
using `getWorkspaceSearchController(ctx)`. When the engine is absent or another
provider owns `ctx.sessionQuery`, index-management routes fail with
`search_engine_unavailable` (HTTP 503), while `GET /search/index/status`
returns `available: false` with a human-readable reason.

Optional host services used by the engine (`sessionPersistence`,
`workspaceRegistry`, `storageDomain`, `sessionTitle`) are resolved lazily with
`ctx.get(...)` plus a direct-property fallback, and are also watched through
`ctx.inject(...)` so late provisioning or replacement is honored.

### Per-workspace opt-in

Indexing is opt-in per workspace. The default config returned by
`defaultWorkspaceIndexConfig()` is:

```ts
{ enabled: false, includeToolResult: false, updatedAt: 0 }
```

`WorkspaceIndexConfigStore` persists this record with two backends:

1. **Primary:** the `@deepseek-ai/dsh-storage-domain` domain
   `session_manager_search`, version 1, `invalidRecords: 'backup-and-skip'`,
   with a `workspaces` table keyed by workspace id and validated by
   `{ enabled: boolean, includeToolResult: boolean, updatedAt: number }`.
2. **Fallback:** the `workspace_index_config_fallback` table inside the search
   SQLite database. It is accessed only through worker RPC
   (`listFallbackWorkspaceConfigs`, `upsertFallbackWorkspaceConfig`,
   `deleteFallbackWorkspaceConfig`), so the main thread never opens
   `DatabaseSync`.

When `storageDomain` attaches (at startup or later), the store merges domain
entries with fallback rows, keeping the newer `updatedAt` for each workspace
and writing fallback-only or newer rows back into the domain. If opening the
domain fails, the store continues with the fallback table; if neither backend
is available it still works in memory. Cross-process changes are detected with
`PRAGMA data_version`; `syncIfExternalChange()` reloads configuration and
clears caches when the database was changed by another process.

Workspace configuration transitions:

- **Enable** (`enabled: true` from disabled): queues a `workspace_incremental`
  task (`reason: 'enabled'`).
- **Change `includeToolResult` while enabled:** queues a `workspace_rebuild`
  task (`reason: 'include-tool-result-changed'`) because indexed rows must be
  rewritten with or without the `tool_result_tokens` bucket.
- **Disable** (`enabled: false`): cancels the workspace's active and queued
  tasks, clears dirty-session state for the workspace, and — unless
  `clearIndex: false` is explicitly requested — enqueues a non-cancellable
  `workspace_clear` task (`reason: 'disable-clear'`).
- **Manual rebuild:** requires an enabled workspace (otherwise
  `workspace_index_disabled`), clears the LRU cache, and queues
  `workspace_rebuild` (`reason: 'manual-rebuild'`).
- **Manual clear:** cancels workspace work, clears dirty state, enqueues
  `workspace_clear` (`reason: 'manual-clear'`), and emits an index-state
  change.
- **Cancel:** aborts the active task for the workspace (and sends `cancelTask`
  to the worker) and marks queued workspace tasks cancelled.

Sessions that are not attached to any registered workspace are assigned to the
pseudo-workspace `__ungrouped__` (`UNGROUPED_WORKSPACE_ID`). It can be enabled
and managed like a real workspace and is reported separately in status and UI.

### Archived sessions are excluded

Archived session ids come from `workspaceRegistry.archivedSessionIds`.
Archived sessions are never indexed:

- `session/created` and `session/event` handlers ignore archived sessions;
- workspace backfill targets only sessions whose `archived` flag is false;
- `workspace/session-archived` clears dirty state, invalidates the LRU entry,
  and removes the session's index rows;
- `workspace/session-unarchiving` queues a normal-priority `session_reindex`
  (`reason: 'unarchive'`);
- archive deletion and rollback call `removeSessions()` / `refreshSessions()`
  hooks;
- event search rejects archived sessions as not found, and model tools deny
  archived targets with `session_archived`.

Backfill deletion is conservative. When corpus enumeration is complete
(workspace registry and persistence listing both succeeded), rows for sessions
that no longer belong to the target workspace set are deleted. When enumeration
is incomplete, only rows for explicitly archived sessions are removed, so a
transient listing failure cannot wipe the index.

### Schema v1 and contentless FTS5

`SEARCH_SCHEMA_VERSION = '1'`; `TOKENIZER_VERSION = 'zh-v1-unicode61'`;
`FTS_TOKENIZER_NAME = 'unicode61'` (custom tokenizer). The database uses `node:sqlite`
`DatabaseSync` with `STRICT` tables and single-quoted SQL literals.

Opening a database (`openSearchDatabase`) sets `busy_timeout = 5000` and
`synchronous = NORMAL`; a new or rebuilt database also sets
`auto_vacuum = INCREMENTAL`, and file-backed databases apply the configured
journal mode. If an existing database has a legacy layout (for
example `indexed_docs`), is missing a required v1 table, or records a different
`schema_version`, it drops all tables, runs `VACUUM`, recreates the v1 schema,
and reports `rebuilt: true` with the reclaimed byte count. Startup then queues
incremental syncs for enabled workspaces.

Tables:

- `search_meta` — `schema_version`, `tokenizer_version`,
  `deleted_since_optimize`, `last_optimize_at`, `last_vacuum_at`.
- `workspace_generation` — `workspace_id` primary key, monotonic `generation`,
  `updated_at`.
- `workspace_index_config_fallback` — `workspace_id`, `enabled`,
  `include_tool_result`, `updated_at`.
- `indexed_sessions` — one metadata row per session:
  `fts_rowid INTEGER PRIMARY KEY AUTOINCREMENT`, `session_id UNIQUE`,
  `workspace_id`, `cwd`, `title`, `origin`, `parent_session`, `created_at`,
  `is_seeded`, `delegation_depth`, `agent_preset`, `version`, `revision`,
  `live`, `persisted`, `last_indexed_seq`, `event_count`,
  `tool_result_indexed`, `indexed_bytes_estimate`, `tokenizer_version`,
  `session_generation`, `indexed_at`. Indexes cover `workspace_id`,
  `(workspace_id, created_at DESC)`, and a partial index on `parent_session`.
- `indexed_session_fts` — contentless FTS5 virtual table with columns
  `title_tokens`, `message_tokens`, `tool_call_tokens`, `tool_result_tokens`,
  `content=''`, `contentless_delete=1`, and
  `tokenize='unicode61 remove_diacritics 2'`.

**One row per session.** `indexed_sessions.fts_rowid` is the FTS5 `rowid`;
rewriting a session deletes and re-inserts both rows in one `BEGIN IMMEDIATE`
transaction, increments `session_generation` (starting at 1), and increments
`workspace_generation` for every affected workspace. Because the FTS table is
contentless, raw text is never stored there: candidate recall uses only the
tokenized columns, and snippets are rebuilt from source events in stage 2.

Querying FTS5 uses weighted BM25:

```sql
bm25(indexed_session_fts, 5.0, 2.0, 1.5, 1.0)
```

matching `(title_tokens, message_tokens, tool_call_tokens, tool_result_tokens)`,
ordered by BM25 ascending, then `created_at DESC`, then `session_id ASC`.
`MAX_SQL_IN_CHUNK = 500` bounds `IN (...)` lists and `MAX_CANDIDATE_LIMIT = 500`
bounds candidate recall.

### Extraction, denoising, and tokenization

`extractSessionBuckets` converts a session's events into four text buckets:

| Bucket | FTS column | Sources | Budget and rules |
| --- | --- | --- | --- |
| Title | `title_tokens` | Session title | Denoised, truncated to 1 KiB (`TITLE_BUCKET_MAX_BYTES`) |
| Messages | `message_tokens` | `user/message`, `assistant/message`, `compaction/summary`, `todo/write`, `turn/end` | Entry cap 16 KiB; bucket cap 256 KiB; compaction checkpoint summaries first, then newest turns backwards, then a partial head of the next earlier turn |
| Tool calls | `tool_call_tokens` | `tool/call` events and `tool-call` content blocks | Name plus bounded args (2 KiB per call); deduplicated by `callId`, or by `turn + lowercase name + 16-hex SHA-256 signature` when `callId` is absent; bucket cap 64 KiB; newest first, name preserved before truncated args |
| Tool results | `tool_result_tokens` | `tool/result` events (only when `includeToolResult` is true) | Error metadata plus body; entry cap 4 KiB (head 3 KiB + tail 1 KiB), bucket cap 128 KiB; error results first, newest first |

Denoising (`denoiseText`) removes control characters, replaces base64 data
URIs (at least 64 base64 characters), drops opaque non-whitespace blobs of 256
characters or more, collapses whitespace, and reports dropped characters.
`tool/result` text is built from error name/code/message plus body text; an
error is recognized from explicit error flags or an error-hint pattern.

Tokenization (`tokenizeForIndex`) runs `Intl.Segmenter('zh', { granularity: 'word' })`
over denoised text, lowercases each word-like segment, and writes a
space-delimited token stream for the custom FTS5 tokenizer. It also appends
expansions: two-character Han bigrams for Han-only tokens of three or more
characters and for Han runs of three or more characters, plus sub-words for
ASCII identifiers containing `_` or `-`. This keeps Chinese word and phrase
recall high while still matching identifiers and code symbols.

### Space reclamation and compaction

| Constant | Value | Meaning |
| --- | --- | --- |
| `AUTO_OPTIMIZE_DELETED_THRESHOLD` | 50 | Deleted/rewritten rows before an automatic low-priority compact is queued |
| `FULL_VACUUM_FRAGMENTATION_RATIO` | 0.3 | Reclaimable/database-size ratio that qualifies for a full `VACUUM` |
| `FULL_VACUUM_MIN_RECLAIMABLE_BYTES` | 8 MiB | Minimum reclaimable bytes for an automatic full `VACUUM` |
| `DEFAULT_INCREMENTAL_VACUUM_PAGES` | 512 | Pages freed by a non-forced compact |

`compact()` always runs FTS5 `optimize` and resets `deleted_since_optimize`.
It performs a full `VACUUM` when `forceFullVacuum` is true or when the database
is at least 30% reclaimable and at least 8 MiB can be reclaimed; otherwise it
runs `PRAGMA incremental_vacuum(incrementalPages)`. File-backed WAL databases
then run `PRAGMA wal_checkpoint(TRUNCATE)`. The result reports `mode`
(`vacuum` or `incremental`), before/after stats, and `reclaimedBytes`.
`clearWorkspace` issues FTS5 `delete-all` when the workspace clear leaves no
indexed sessions.

### Status and statistics

`getIndexStatus()` returns `SearchIndexStatusResult`: engine availability,
database path, size and `SearchDbStats` (file sizes, page count, freelist,
logical index bytes, reclaimable bytes, schema/tokenizer versions, last
optimize/vacuum timestamps, deleted-since-optimize), worker status, enabled
workspace count, total indexed sessions, and per-workspace summaries.
`getWorkerStatus()` reports worker state, restart count, active task, queued
tasks, the ten most recent tasks, database stats, and last error.

## 2. Single-Writer Worker Architecture

All SQLite reads and writes run inside one `node:worker_threads` worker
(`src/server/query/worker.ts`, built as `lib/query-worker.js`). The main thread
only talks to `QueryWorkerClient`; it never opens a `DatabaseSync` handle. The
worker has zero `@deepseek-ai/*` imports and exchanges structured-clone
messages defined in `src/server/query/worker-protocol.ts`.

### Request protocol

Every request carries a numeric `id`; responses are either
`{ id, ok: true, data }` or `{ id, ok: false, code, message }`. Unsolicited
events are `ready` (schema version, rebuild flag, reclaimed bytes), `progress`
(task id, phase, completed/total/failed), `dbStatsChanged`, and `log`
(`info` / `warn` / `error`). Outbound messages wrap both kinds as
`{ kind: 'response', response }` or `{ kind: 'event', event }`.

The complete `WorkerRequest` union is:

| Operation | Fields | Purpose | Queue |
| --- | --- | --- | --- |
| `init` | `dbPath`, `journalMode`, `tokenizerVersion` | Open/reopen the database, run schema checks and clean rebuild if needed, emit `ready` + stats | High |
| `queryCandidates` | `ftsMatch`, `columns`, `workspaceIds`, `origins`, `limit` | Stage-1 FTS5 candidate recall with weighted BM25 | High |
| `writeSessionsBatch` | `taskId?`, `workspaceId`, `sessions`, `includeToolResult` | Extract, tokenize, and upsert one or more sessions in a transaction | Batch |
| `deleteSessions` | `taskId?`, `sessionIds` | Delete rows and FTS entries for sessions | High |
| `clearWorkspace` | `taskId`, `workspaceId` | Delete all rows for a workspace and bump its generation | Batch |
| `compact` | `taskId`, `forceFullVacuum`, `incrementalPages?` | Run FTS5 `optimize`, incremental vacuum or full `VACUUM`, and WAL checkpoint | Batch |
| `getDbStats` | — | Read database statistics | High |
| `getDataVersion` | — | Read `PRAGMA data_version` for cross-process change detection | High |
| `getWorkspaceGenerations` | `workspaceIds?` | Return `workspace_id -> generation` map | High |
| `listIndexedSessionsForWorkspace` | `workspaceId` | List indexed session rows for a workspace | High |
| `getIndexedSession` | `sessionId` | Read one indexed session row | High |
| `getWorkspaceSummaryStats` | — | Aggregate per-workspace counts, bytes, tokenizer rebuild flag, last indexed time, generation | High |
| `getFallbackWorkspaceConfig` | `workspaceId` | Read one fallback index config row | High |
| `listFallbackWorkspaceConfigs` | — | List all fallback index config rows | High |
| `upsertFallbackWorkspaceConfig` | `config` | Persist one fallback index config row | High |
| `deleteFallbackWorkspaceConfig` | `workspaceId` | Delete one fallback index config row | High |
| `cancelTask` | `taskId` | Record cancellation and immediately fail queued batch requests for the task | Control |
| `shutdown` | — | Reject queued work, close the database, respond, and close the port | Control |

`isHighPriorityRequest()` classifies requests: `init`, `queryCandidates`,
`deleteSessions`, all read/stats/config RPCs, `cancelTask`, and `shutdown` are
high priority; `writeSessionsBatch`, `clearWorkspace`, and `compact` are batch
work. The worker drains high-priority requests ahead of batch work so search
latency stays low during backfills. `cancelTask` removes matching queued batch
requests immediately (they reject with `TASK_CANCELLED`), and the cancelled id
set is bounded to 1024 entries. `shutdown` rejects queued requests with
`WORKER_SHUTDOWN`, closes SQLite, and replies `{ closed: true }`.

### Client lifecycle, degraded mode, and retry

`QueryWorkerClient` provides request/response correlation, per-request timeouts
(default 30 s), graceful shutdown (3 s before `terminate()`), event
subscriptions, and restart supervision. Worker states are `starting`, `ready`,
`restarting`, `degraded`, and `stopped`.

On an unexpected worker exit, pending RPCs reject with `WORKER_CRASHED` and
the client schedules a restart using the backoff schedule
`1000, 2000, 5000, 15000, 30000` ms. After five consecutive failures
(`consecutiveFailures >= restartDelaysMs.length`) the client stops restarting
and enters `degraded`, recording the last error. While degraded, RPCs reject
with `WORKER_DEGRADED`; while no worker is running, RPCs reject with
`WORKER_UNAVAILABLE`; per-request timeouts reject with `WORKER_TIMEOUT`;
requests after `close()` reject with `WORKER_STOPPED`; `postMessage` failures
reject with `WORKER_POST_FAILED`.

Recovery flow:

1. The engine surfaces `workerState` and `lastError` in status and task-hub
   alerts. Indexed operations throw `WorkerDegradedError` (`worker_degraded`,
   HTTP 503) while degraded; status reads fall back to cached or empty stats.
2. The UI's unified task center displays the alert with a **Retry** button,
   which calls `POST /api/session-manager/tasks/retry-worker`.
3. The search task provider delegates to `controller.retryWorker()`, which
   calls `QueryWorkerClient.retryRestart()`.
4. `retryRestart()` clears the failure counter, terminates a stale worker if
   present, starts a new worker, re-initializes the database, and returns fresh
   stats. The engine resets its state and schedules a post-rebuild sync for
   enabled workspaces.

`resolveDefaultWorkerUrl()` looks for `./query-worker.js`, `./worker.js`, and
`./worker.ts` relative to the engine module and falls back to
`./query-worker.js`; `workerUrl` overrides this for bundled hosts and tests.

### Engine task queue

Inside the engine, index work is serialized through its own task queue with
`high`, `normal`, and `low` priority. High-priority tasks (title changes,
disposed sessions, rollback reindex, manual reindex) jump ahead of normal
tasks; low-priority tasks (long-turn checkpoints, automatic compaction) run
after them. Only one task is active at a time; finished tasks are recorded in a
recent list capped at 10 and exposed through `getWorkerStatus()`. Cancellation
aborts the active task's `AbortController`, forwards `cancelTask` to the
worker, and marks queued tasks cancelled. `waitForIdle(workspaceId?)` resolves
when active, queued, and background work is finished.

## 3. Query and Freshness Pipeline

### Live Overlay for active turns

Search results must reflect recent events before a session is flushed to
SQLite. The engine tracks dirty sessions in a map with
`firstDirtySeq`, `lastSeq`, `firstDirtyAt`, `lastEventAt`, `titleChanged`,
`turnEndTimer`, `checkpointInFlight`, and an optional `disposedSnapshot`.

Event-driven freshness rules:

- `session/event`: ignored in O(1) when no workspace is enabled, when the
  session's workspace is disabled, or when the session is archived. Otherwise
  it updates dirty state. A `session/title` event triggers an immediate
  high-priority `session_reindex` (`reason: 'title'`). A `turn/end` event
  schedules a debounced normal-priority reindex after `turnEndDebounceMs`.
- `session/disposed`: captures the session's header, events, title, and
  workspace into a `disposedSnapshot` and queues a high-priority reindex
  (`reason: 'disposed'`).
- `session/created`: records the session's workspace hint for enabled,
  non-archived workspaces.
- `workspace/session-archived`: clears dirty state, invalidates the LRU entry,
  and removes index rows.
- `workspace/session-unarchiving`: queues a normal-priority reindex.
- `domain/changed` for the `workspace` domain clears canonical path and
  workspace hints and schedules a debounced workspace sync after
  `workspaceDebounceMs`.
- A timer every `checkpointIntervalMs` scans dirty sessions; any session whose
  oldest unflushed event is older than `longTurnCheckpointMs` is reindexed at
  low priority (`reason: 'checkpoint'`).

During search, the Live Overlay is evaluated in parallel with stage-1 FTS5
recall. Every dirty session in the target workspaces (excluding archived
ids) is loaded from its live session, disposed snapshot, or persisted log and
matched in memory against the exact query. Sessions evaluated by the Live
Overlay are marked in an `evaluatedIds` set so their stale FTS candidates are
skipped, and their hits carry `liveOverlay: true`. A Live Overlay hit receives
a small ranking tie-breaker (`+0.01`).

### LRU cache

`SessionEventLruCache` stores parsed event-search documents keyed by
`sessionId + '\0' + revision`, bounded by `lruMaxSessions` (default 32) and
`lruMaxBytes` (default 16 MiB). `get()` re-inserts an entry to mark it most
recently used; `set()` estimates entry bytes (`128 + title bytes + 64 per doc
+ text bytes`), skips entries larger than `lruMaxBytes`, disables caching when
`lruMaxSessions <= 0`, and evicts least-recently-used entries until both limits
hold. The revision in the key prevents stale documents after a session changes;
`invalidateSession()` drops every revision for a session on dispose, rollback,
archive, or removal, and `clear()` runs on workspace rebuild and external data
version changes. Cold persisted reads populate the cache; the Live Overlay and
disposed snapshots bypass it.

### Dirty-session debounced flush

Turn-end reindexing is coalesced by `turnEndDebounceMs` (default 2.5 s): every
new `turn/end` resets the timer, so bursty tool activity produces one reindex.
Title changes and disposal are immediate high-priority tasks. Long turns that
do not emit `turn/end` are flushed by the periodic checkpoint after
`longTurnCheckpointMs` (default 60 s). `clearDirtyIfCleanSeq()` removes dirty
state only when the indexed `lastIndexedSeq` has caught up with `lastSeq`.

### Generation-bound cursors

Pagination uses opaque base64url cursors carrying version 1 of the payload:

```ts
interface CursorPayload {
  version: 1
  instance: string        // per-engine random UUID
  scope: 'sessions' | 'events' | 'advanced-sessions' | 'advanced-events'
  fingerprint: string     // canonical request fingerprint
  generations: Record<string, number>
  offset: number
}
```

- Session searches bind the cursor to `workspace_generation` values for the
  target workspaces; event searches bind it to `session_generation` for the
  target session under key `session:<id>`.
- The fingerprint covers the FTS expression, filters, limit, and (for
  advanced session search) `matchesPerSession` and request filters. Filters
  are canonicalized (sorted values, normalized bounds) before hashing.
- Decoding rejects malformed payloads, a different engine instance, scope, or
  fingerprint with `SESSION_QUERY_INVALID_CURSOR`, and rejects changed
  generations with `SESSION_QUERY_STALE_CURSOR` (HTTP 409 `stale_cursor`).
- `workspace_generation` is incremented on every write/delete/clear affecting
  a workspace; `session_generation` is incremented on every rewrite of a
  session row.
- Filter array limits: `workspaceIds` 100, `eventTypes` 32, `surfaces` 3,
  `origins` 16, `sessionIds` 500. Page limits default to 20 and are capped at
  100 (`defaultLimit` / `maxLimit`).

### Two-stage retrieval

**Stage 1 — candidate recall (worker):**

1. Choose FTS bucket columns from the requested event types: message events
   (`user/message`, `assistant/message`, `compaction/summary`,
   `session/title`) search `title_tokens` + `message_tokens`; tool events
   (`tool/call`, `tool/result`) search `tool_call_tokens` +
   `tool_result_tokens`; any other combination searches all four columns.
2. Build a column-scoped FTS5 MATCH expression. Stage 1 intentionally omits
   `NOT` exclusions (`includeExcludes: false`) so an unrelated event containing
   an excluded term cannot hide a session that has another valid match.
3. Call `queryCandidates` with workspace ids, origin filter, and a candidate
   limit of `min(500, max((offset + limit + 1) * 5, 120))`.
4. If exact stage-2 filtering leaves too few results while the candidate
   window is full, expand once to `MAX_CANDIDATE_LIMIT` (500).

**Stage 2 — exact matching and snippets (main thread):**

1. Merge Live Overlay hits with FTS candidates; skip sessions already
   evaluated by the overlay, archived sessions, and sessions outside the
   target workspaces.
2. Apply session filters (`id`, `cwd`, `created-at`, `parent`, `availability`)
   and origin filters (`subagent`, `side`, `rewind`, `root`).
3. Load the session's event documents: live memory, disposed snapshot, or
   cold persisted log (with the LRU cache keyed by revision).
4. Match each document in memory with the same tokenization semantics as
   indexing, apply event metadata filters (`seq`, `time`, `type`, `surface`),
   reject documents containing any excluded clause, and evaluate `OR` branches
   as any-branch-all-clauses.
5. Build a bounded raw-text snippet with `buildSnippet` (default 240 chars,
   never tokenized text) and record `matchField` as `title`, `body`, or
   `both`. Snippets are windowed around the first matching display term and
   include a `[title] — ` prefix when the match is title-only and space
   allows.
6. Rank matches: original events always precede compaction summaries; within
   each tier, score (both/title/body plus term hits), then time descending,
   then seq descending. Keep up to `matchesPerSession` matches (1–10, default
   1 for direct search requests, default 3 for model tools).
7. Rank sessions by best-match score plus a BM25 boost (`min(10, -bm25Score) *
   0.1`), then best-match time descending, then session id.
8. Slice by cursor offset and return `hasMore` plus the next cursor when
   applicable.

Event search for one session (`searchEvents` / advanced event search) skips
FTS5 and runs stage-2 matching directly over that session's documents, which
also makes compaction shadowed and log-only surfaces searchable. Session
candidates are returned as `SessionSearchHit` for the host `SessionQueryEngine`
interface and as richer `AdvancedSearchSessionHit` objects for plugin HTTP and
tool callers, including `matchCount`, `bestMatch`, and up to
`matchesPerSession` `matches`.

### Query operators

`parseSearchQueryCore` compiles the query into a safe FTS5 expression and an
equivalent in-memory matcher:

| Syntax | Meaning |
| --- | --- |
| space-separated terms | All terms must match (`AND`) |
| `"exact phrase"` | Tokens must appear in order; unclosed quotes are ignored safely |
| `-term`, `-"phrase"` | Exclude any document containing the term or phrase (`NOT` in FTS5; rejected in memory) |
| `OR` (uppercase, standalone word) | Starts an alternative branch: any branch whose clauses all match satisfies the query |
| Single Han character | Compiled as a prefix clause and matched by prefix or substring |
| Multi-word Han text | Segmented with `Intl.Segmenter('zh')` plus two-character bigram expansions |
| ASCII identifiers with `_` or `-` | Split into sub-word expansions while preserving the full token |
| Mixed case | Matching is case-insensitive |

Limits and validation: queries must be non-empty, at most 1000 characters,
and must not contain NUL; control characters are replaced with spaces. A query
with only exclusions is rejected (`Search query must contain at least one
positive searchable term`). `displayTerms` deduplicates the visible terms used
for snippets, UI highlighting, and the query-token badges.

The Search & Index page also recognizes field-style chips (`workspace:`,
`type:`, `session:`, `title:`) in its client-side parser for removable filter
chips and inline syntax errors. The structured filters sent to the engine are
`workspaceIds` and `eventTypes`; the raw query string is still submitted to
the engine as free text.

### Compaction awareness

Compaction summaries are detected from `compaction/summary` events, replacement
`surfaceOp`, `isCompactionCheckpoint`, or compaction source metadata, and from
the `<compacted-summary>` marker. Ranking always places original events ahead
of compaction summaries. Tool parameter descriptions and the dynamic system
prompt section both encourage searching current-session history without
restricting surfaces when pre-compaction details are needed.

## 4. Query Engine Configuration Reference

`WorkspaceSessionQueryEngine.Config` is a `schemastery` object schema over
`WorkspaceQueryEngineConfig` (which extends the host `SessionQueryConfig`).
`resolveEngineConfig()` applies the defaults below and validates `maxLimit`,
`defaultLimit`, `snippetChars`, and `batchSize` at construction.

| Option | Type / schema range | Default | Tuning guidance |
| --- | --- | --- | --- |
| `path` | `string` | `':memory:'` | Use a durable file path in production (the bundle supplies the host state path); `:memory:` is for tests or ephemeral indexes |
| `journalMode` | `'wal' \| 'delete' \| 'truncate' \| 'persist'` | `'wal'` | WAL is best for concurrent reads and recovery; choose another mode only when the filesystem cannot support WAL. Memory databases ignore journal mode |
| `defaultLimit` | integer, `1..SQLITE_MAX_PAGE_LIMIT` | `min(20, maxLimit)` | Default page size when a request omits `limit`; must not exceed `maxLimit` |
| `maxLimit` | integer, `1..SQLITE_MAX_PAGE_LIMIT` | `100` | Upper bound for page sizes; lower it to cap response size, raise it for power search |
| `snippetChars` | integer, `>= 1` | `240` | Maximum snippet length; larger values cost more output and stage-2 work |
| `turnEndDebounceMs` | integer, `>= 0` | `2500` | Debounce after `turn/end`; raise to coalesce long tool bursts, lower for fresher post-turn results |
| `longTurnCheckpointMs` | integer, `>= 100` | `60000` | Age of dirty state before a low-priority checkpoint; lower it to make long running turns searchable sooner |
| `checkpointIntervalMs` | integer, `>= 50` | `15000` | How often the checkpoint timer scans dirty sessions; shorter intervals add idle scan work |
| `workspaceDebounceMs` | integer, `>= 0` | `300` | Debounce for workspace/domain change syncs; lower for snappier ownership updates |
| `batchSize` | integer, `>= 1` | `4` | Maximum sessions per worker write batch; larger batches reduce RPC overhead but lengthen transactions |
| `batchMaxBytes` | integer, `>= 1024` | `2097152` (2 MiB) | Maximum estimated bytes per write batch; lower it for memory-constrained hosts |
| `lruMaxSessions` | integer, `>= 0` | `32` | Session-document cache entry cap; `0` disables caching |
| `lruMaxBytes` | integer, `>= 0` | `16777216` (16 MiB) | Session-document cache byte cap; entries larger than this are skipped rather than evicting the cache |
| `realpathCacheTtlMs` | integer, `>= 100` | `60000` | TTL for canonical filesystem path caching used in workspace ownership |
| `realpathCacheMaxEntries` | integer, `>= 1` | `512` | Maximum canonical path cache entries; oldest entries are evicted first |
| `readWindowMax` | integer, `>= 0` | `50` (`SESSION_QUERY_READ_WINDOW_MAX`) | Inherited host session-query read-window cap for event windows |
| `persistedReadConcurrency` | integer, `>= 1` | `4` (`SESSION_QUERY_DEFAULT_PERSISTED_INSPECT_CONCURRENCY`) | Inherited concurrency for reading cold persisted sessions; raise for faster cold searches on fast storage |
| `preparedSessionCacheSize` | integer, `>= 1` | `5` (`SESSION_QUERY_DEFAULT_PREPARED_SESSION_CACHE_SIZE`) | Inherited prepared-session observation cache size |
| `workerUrl` | `URL \| string` (not in the schema) | resolved from `./query-worker.js`, `./worker.js`, `./worker.ts` | Override the worker entry for bundled hosts or tests; `WorkspaceQueryEngineConfig` accepts it, `static Config` does not declare it |

Constants exported by `src/server/query/engine.ts`: `DEFAULT_SEARCH_LIMIT = 20`,
`MAX_SEARCH_LIMIT = 100`, `DEFAULT_TURN_END_DEBOUNCE_MS = 2500`,
`DEFAULT_LONG_TURN_CHECKPOINT_MS = 60000`,
`DEFAULT_CHECKPOINT_INTERVAL_MS = 15000`,
`DEFAULT_WORKSPACE_DEBOUNCE_MS = 300`, `DEFAULT_BATCH_SIZE = 4`,
`DEFAULT_BATCH_MAX_BYTES = 2 MiB`, `DEFAULT_LRU_MAX_SESSIONS = 32`,
`DEFAULT_LRU_MAX_BYTES = 16 MiB`, `DEFAULT_REALPATH_TTL_MS = 60000`,
`DEFAULT_REALPATH_MAX_ENTRIES = 512`, and `MAX_RECENT_TASKS = 10`.

## 5. Model Search Tools

`SessionSearchToolsManager` (`src/server/tools/search-tools.ts`) registers six
read-only tools with `host: 'independent'`, `isConcurrencySafe: () => true`,
a text output schema, and a generic present-call card (`kind: 'search'` or
`'read'`). Tool parameter schemas are constant regardless of policy so the
model's prompt/KV cache is not invalidated when visibility changes.

| Tool | Parameters and defaults | Behavior |
| --- | --- | --- |
| `session_search` | `query` (required), `limit` 1–20 (default 10), `matches_per_session` 1–10 (default 3), `cursor`, `event_types`, `surfaces` | Searches other prior sessions in the caller's indexed workspace via `searchSessionsAdvanced` with `workspaceIds: [callerWorkspaceId]`, then filters out the caller's own session. Returns matching sessions with snippets, cursors, and a 24 KiB output cap. Returns structured hints for `tools_disabled`, `workspace_not_indexed`, or `search_engine_unavailable` |
| `session_event_search` | `session_id` (omit for current session), `query` (required), `event_types`, `surfaces`, `seq_from`, `seq_to`, `limit` 1–20 (default 10), `cursor` | Searches events in one session. For the current session, scans the full in-memory log strictly before the current turn (including shadowed/log-only events) and works even when workspace indexing is disabled, subject to tool visibility. For another session, requires an authorized workspace with indexing enabled and calls the advanced event-search API. Compaction summaries are down-ranked |
| `session_trace` | `session_id` (omit for current), `direction`: `ancestors` / `descendants` / `both` (default `both`), `max_depth` 1–5 (default 5) | Traces session lineage through `ctx.sessionQuery.traceSession`. Output is capped at 50 nodes. Ancestors and descendants outside authorized workspaces are replaced with boundary markers; archived targets are rejected |
| `session_event_trace` | `session_id` (omit for current), `seq` (required, non-negative integer) | Traces event replacement and derivation lineage through `ctx.sessionQuery.traceEvent`: replaced-by, replacement chain, replaced event seqs, source event seqs, and derived event seqs |
| `session_event_read` | `session_id` (omit for current), `seq` (required, non-negative integer), `before` 0–20 (default 0), `after` 0–20 (default 0) | Reads one unabridged event plus optional neighboring event summaries through `ctx.sessionQuery.readEvent`. Output is capped at 16 KiB. For the current session, events at or after the current turn start are excluded from both the target check and the neighbor window |
| `cross_workspace_session_search` | `query` (required), `workspace_ids` (optional, max 32), `limit` 1–20 (default 10), `matches_per_session` 1–10 (default 3), `cursor`, `event_types`, `surfaces` | Searches other indexed workspaces that authorize cross-workspace reading. Requires `crossWorkspaceToolVisible`. Unauthorized, unknown, unindexed, or current-workspace ids are skipped with reasons in the output; results include workspace id and title. Output cap is 24 KiB |

Additional tool output limits: `MAX_TOOL_LIMIT = 20`,
`MAX_TOOL_SEARCH_OUTPUT_BYTES = 24 * 1024`, `MAX_EVENT_READ_WINDOW = 20`,
`MAX_EVENT_READ_BYTES = 16 * 1024`, `MAX_TRACE_DEPTH = 5`, and
`MAX_TRACE_NODES = 50`. `formatSessionSearchOutput` and
`formatEventSearchOutput` produce plain-text results with `Next cursor:` lines;
session search truncates at 24 KiB with a suffix explaining how to narrow the
request. `WORKSPACE_NOT_INDEXED_HINT` and `CURRENT_SESSION_ONLY_HINT` are
returned as JSON `{ ok: false, reason, hint }` payloads for policy denials.

### Dynamic visibility via `ScopedAgentToolRegistry`

`ScopedAgentToolRegistry` (`src/server/tools/agent-registry.ts`) stores all
registered tools globally and a per-Agent visibility set in a `WeakMap`. The
manager passes the registry to `ctx.tools.include(registry)` without importing
`@deepseek-ai/dsh-tools`; the host only consumes `get` / `getAll`. Unscoped
queries return every tool (for host validation); scoped queries return only the
visible subset. `onMissingScope` lets the manager self-heal a missing binding
(HMR reload, startup race, or an unlisted subagent) by refreshing that agent.

`refreshAgent(agent)` computes the effective policy for the agent's session and
workspace and installs one of three sets:

| Mode | Tools exposed |
| --- | --- |
| Full workspace tools (`baseToolsVisible`) | `session_search`, `session_event_search`, `session_trace`, `session_event_trace`, `session_event_read`, plus `cross_workspace_session_search` when `crossWorkspaceToolVisible` |
| Current-session-only (`currentSessionOnlyMode`) | `session_event_search`, `session_event_trace`, `session_event_read` |
| Hidden | none |

Visibility is refreshed on: policy changes (global, workspace, session,
deletion, host), `agent/created` and `agent/disposed`, session events
`agent-preset/selected` and `compaction/end`, workspace index state changes
(via `onIndexStateChanged`), late attachment of `tools`, `agents`,
`storageDomain`, or `sessionQuery` services, and on-demand `onMissingScope`.
The dynamic prompt section attaches when `systemPrompt` becomes available. `getExposureSnapshot()` counts active agents, base-visible
agents, current-session-only agents, cross-workspace-visible agents, and hidden
agents. If `ctx.tools.include(registry)` throws, the manager logs a warning
and disables the prompt section so the model is never told about tools it
cannot call.

### System prompt section injection

`SessionSearchToolsManager` registers a dynamic `systemPrompt` section:

```ts
{
  name: 'session-manager:search-tools',
  order: 2310,
  interpolate: false,
  text: (assembleCtx) => buildPromptText(assembleCtx),
}
```

`buildPromptText` returns an empty string when tools inclusion was attempted
and failed, when no session can be resolved from the assembly context, or when
both full and current-session-only modes are hidden. Otherwise it returns:

- **Current-session-only mode:** instructions to use `session_event_search`
  (strictly before the current turn), `session_event_trace`, and
  `session_event_read` on the current session.
- **Full mode:** instructions for `session_search` (other prior sessions in the
  workspace), `session_event_search` with `session_id` omitted for current
  history, `session_trace`, `session_event_trace`, and `session_event_read`.
- **Compaction awareness:** when the session has a compaction marker
  (`compaction/end`, `compaction/checkpoint`, or a replacement `user/message`
  surface op) or the manager observed a `compaction/end` event, an extra
  paragraph recommends calling `session_event_search` on the current session
  without restricting `surfaces` to recover pre-compaction details.
- **Cross-workspace awareness:** when `crossWorkspaceToolVisible` is true, an
  extra paragraph enables `cross_workspace_session_search` and passing
  authorized cross-workspace session ids to the single-session tools.

The section attaches to the optional `systemPrompt` service and late-injects
when the service appears; it is detached on dispose.

### Self-reference boundary

Model tools must not let a model read or search the currently active turn's
own tool calls and messages. The boundary is enforced as follows:

- `session_search` always filters the caller's own session id out of results.
- `session_event_search` on the current session computes the current turn start
  from `agents.turnBoundaryOf(session)` (`openTurnStartSeq`, then
  `lastStepStartSeq`) or, as a fallback, by scanning backwards for the latest
  `turn/start` or `step/start` that has not been closed by a `turn/end` or
  `step/end`. It passes
  `maxSeqExclusive` so events at or after that seq are never matched; `seq_to`
  is clamped to the current turn as well. The in-memory fallback applies the
  same boundary.
- `session_event_trace` and `session_event_read` reject a current-session `seq`
  at or after the current turn start with `current_turn_restricted`.
  `session_event_read` also filters its neighbor window to events before the
  current turn.
- `session_trace` is allowed because it exposes lineage metadata, not message
  content, and still respects workspace authorization boundaries.
- Cross-workspace search excludes the caller's workspace; passing it in
  `workspace_ids` is skipped with a hint to use `session_search`.
- Other-session calls check `current_session_only` mode, archived status,
  workspace authorization (`isAuthorizedWorkspace`), and workspace index
  enablement before reading.

Denials are returned as JSON strings with stable `reason` codes (`tools_disabled`,
`workspace_not_indexed`, `current_session_only`, `session_archived`,
`workspace_access_denied`, `current_turn_restricted`,
`cross_workspace_disabled`, `search_engine_unavailable`,
`session_query_unavailable`) rather than throwing.

## 6. Three-Tier Policy and Generic External Host Integration

Model search tool visibility is controlled by a three-layer policy store,
`SearchToolPolicyStore` (`src/server/tools/policy-store.ts`), persisted in the
storage-domain domain `session_manager_search_tools`, version 1, with
`invalidRecords: 'backup-and-skip'`. The domain has a `global` record and
`workspaces` and `sessions` tables keyed by workspace id and session id. It is
completely separate from the SQLite index database, so clearing or rebuilding
search indexes never erases tool policies. If `storageDomain` is unavailable,
the store works in memory and hydrates/merges by newer `updatedAt` once the
domain attaches. Session policies are deleted when sessions are permanently
removed.

### Policy fields and safe defaults

Search tools are **disabled by default** for safe rollout:

| Layer | Fields | Defaults |
| --- | --- | --- |
| Global | `toolsEnabled`, `onlyIndexedWorkspaces`, `allowCrossWorkspaceByDefault`, `allowCurrentSessionSearch`, `updatedAt` | `false`, `true`, `false`, `true`, `0` |
| Workspace | `toolDisabledOverride`, `allowCrossWorkspaceRead`, `crossWorkspaceEnabled`, `currentSessionSearchEnabled`, `updatedAt` | `false`, `true`, `'inherit'`, `'inherit'`, `0` |
| Session | `crossWorkspaceMode`, `updatedAt` | `'inherit'`, `0` |

Override fields use the mode union `'inherit' | 'enabled' | 'disabled'`.

### Effective policy resolution

`resolveEffectiveToolPolicy(input)` computes:

- `baseEligible = global.toolsEnabled && !workspace.toolDisabledOverride &&
  (!global.onlyIndexedWorkspaces || workspaceIndexEnabled)`.
- If `baseEligible` is true: `baseToolsVisible = true`,
  `currentSessionSearchVisible = true`, `currentSessionOnlyMode = false`.
  Rule A: when full workspace search is available, current-session search is
  always allowed.
- Otherwise, if `global.toolsEnabled && !workspace.toolDisabledOverride`
  (an unindexed workspace when `onlyIndexedWorkspaces` is true):
  `wsSelfAllowed` resolves `workspace.currentSessionSearchEnabled`
  (`'inherit'` falls back to `global.allowCurrentSessionSearch`; `'enabled'`
  is true; `'disabled'` is false), and both
  `currentSessionSearchVisible` and `currentSessionOnlyMode` equal
  `wsSelfAllowed`.
- `wsCrossDefault` resolves `workspace.crossWorkspaceEnabled` (`'inherit'`
  falls back to `global.allowCrossWorkspaceByDefault`).
- `crossWorkspaceEnabled = baseEligible && (session.crossWorkspaceMode === 'inherit'
  ? wsCrossDefault : session.crossWorkspaceMode === 'enabled')`.
- `readableCrossWorkspaceIds` contains every workspace other than the caller's
  that is both `indexEnabled` and has `allowCrossWorkspaceRead`.

The resulting `EffectiveToolPolicy` is `{ baseToolsVisible,
workspaceSearchIndexed, crossWorkspaceToolVisible,
currentSessionSearchVisible, currentSessionOnlyMode,
readableCrossWorkspaceIds }`.

Policy changes emit `PolicyChangedEvent` with `scope: 'global' | 'workspace' |
'session' | 'delete' | 'host'` and optional `workspaceId`, `sessionId`, or
`sessionIds`. The manager subscribes to the store and refreshes every agent;
HTTP updates and service calls also refresh immediately.

### HTTP endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/session-manager/search/tools/policy` | Policy status: global policy, per-workspace entries, `externalHostLinked`, exposure summary |
| `POST` | `/api/session-manager/search/tools/policy` | Update `global` and/or `workspace` policy (at least one required) |
| `GET` | `/api/session-manager/search/tools/session?sessionId=...` | Session policy, resolved effective policy, `externalHostLinked` |
| `POST` | `/api/session-manager/search/tools/session` | Set `{ sessionId, crossWorkspaceMode }` and return the updated session policy view |

`GET /search/tools/policy` also powers the Search & Index page's Model Session
Search Tools section, including per-workspace controls and the exposure
summary. `externalHostLinked` is true while at least one external plugin has
registered as the session panel host.

### Optional Cordis service `ctx.sessionSearchTools`

The host plugin publishes `SessionSearchToolsManager` as the optional Cordis
service `ctx.sessionSearchTools` (via `ctx.provide` when available, otherwise
direct property assignment). The service interface is:

```ts
export interface SessionSearchToolsService {
  getGlobalPolicy(): SearchToolGlobalPolicy
  getWorkspacePolicy(workspaceId: string): SearchToolWorkspacePolicy
  getSessionPolicy(sessionId: string): SearchToolSessionPolicy
  setSessionPolicy(
    sessionId: string,
    patch: Partial<SearchToolSessionPolicy>,
  ): Promise<SearchToolSessionPolicy>
  resolveEffective(sessionId: string, workspaceId: string): EffectiveToolPolicy
  deleteSessionPolicies(sessionIds: readonly string[]): Promise<void>
  onPolicyChanged(listener: (event: PolicyChangedEvent) => void): () => void
  registerExternalPanelHost(id: string): () => void
  hasExternalPanelHost(): boolean
}
```

#### External panel host contract

`registerExternalPanelHost(id: string): () => void` lets any third-party
plugin take ownership of the per-session search policy UI:

- `id` is trimmed; an empty id throws `external panel host id must be a
  non-empty string`.
- The call adds the id to an internal host set and returns an idempotent
  unregister function. Calling the unregister function more than once is safe.
- `hasExternalPanelHost()` returns true while the set is non-empty.
- When the set transitions between empty and non-empty, the manager emits a
  `PolicyChangedEvent` with `scope: 'host'` to every `onPolicyChanged` listener.
  Registering additional host ids while one is already linked does not emit
  another transition event; unregistering a non-final host does not either.
- If the manager has already been disposed, registration returns a no-op
  unregister function.

`onPolicyChanged(listener)` subscribes to both policy-store events and host
state events and returns an unsubscribe function. Listener failures are
isolated. `getPolicyStatus()` and `getSessionToolPolicy()` expose
`externalHostLinked` from `hasExternalPanelHost()`.

#### Hosting session-level search controls

A third-party plugin that wants to render session-level search controls can
follow this contract without depending on this plugin's UI components:

```ts
const service = ctx.sessionSearchTools // optional Cordis service
if (service !== undefined) {
  const releaseHost = service.registerExternalPanelHost('my-session-panel')
  const off = service.onPolicyChanged((event) => {
    if (event.scope === 'host') {
      // React to standalone/external ownership changes.
    }
  })
  ctx.effect(() => () => {
    off()
    releaseHost()
  })
}
```

The external plugin can read the current session's policy with
`getSessionToolPolicy(sessionId)` over HTTP (or `getSessionPolicy` +
`resolveEffective` through the service), render a selector for
`crossWorkspaceMode` (`inherit`, `enabled`, `disabled`), and persist changes
with `POST /api/session-manager/search/tools/session` or
`setSessionPolicy(sessionId, { crossWorkspaceMode })`.

While at least one external host is linked:

- `dsh-session-manager`'s standalone `SessionToolPanelSection` (registered in
  the `conversation.session.panel.section` slot as
  `session-manager.search-tools`) returns `null`. The host hides a section whose
  body renders nothing, so only the external plugin's controls remain visible.
- The Search & Index tab's Model Session Search Tools section shows the
  **External panel host linked** badge; when no external host is registered it
  shows **Standalone panel mode** and the standalone section is available.
- When the last external host unregisters, the manager emits `{ scope: 'host' }`
  and the standalone section can render again.

### Policy resolution examples

| Global `toolsEnabled` | `onlyIndexedWorkspaces` | Workspace state | Session mode | Result |
| --- | --- | --- | --- | --- |
| `false` | any | any | any | No tools exposed; prompt section empty |
| `true` | `true` | workspace unindexed, `toolDisabledOverride: false`, `currentSessionSearchEnabled: 'inherit'`; global `allowCurrentSessionSearch: true` | any | Current-session-only tools (`session_event_*`); cross-workspace unavailable |
| `true` | `true` | workspace unindexed, `currentSessionSearchEnabled: 'disabled'` | any | No tools exposed |
| `true` | `true` | workspace indexed, `toolDisabledOverride: false`, `crossWorkspaceEnabled: 'inherit'`; global `allowCrossWorkspaceByDefault: false` | `'inherit'` | Base five tools; cross-workspace off |
| `true` | `true` | workspace indexed, `toolDisabledOverride: false`, `crossWorkspaceEnabled: 'inherit'`, `allowCrossWorkspaceByDefault: true` | `'disabled'` | Base five tools; cross-workspace off for this session |
| `true` | `true` | workspace indexed, `toolDisabledOverride: false`, `crossWorkspaceEnabled: 'disabled'` | `'inherit'` | Base five tools; cross-workspace off (`wsCrossDefault` is false) |
| `true` | `true` | workspace indexed, `toolDisabledOverride: false`, `crossWorkspaceEnabled: 'disabled'` | `'enabled'` | Base five tools plus cross-workspace tool; a session `'enabled'` override wins over a workspace `'disabled'` value while base tools are eligible |
| `true` | any | `toolDisabledOverride: true` | any | No tools exposed; prompt section empty |

## 7. Limits and operational notes

| Area | Limit |
| --- | --- |
| Query length | 1000 characters; NUL rejected; control characters replaced |
| Search page size | Default 20, maximum 100 (configurable) |
| Matches per session | 1–10 (`MAX_MATCHES_PER_SESSION = 10`); default 1 for direct search, 3 for model tools |
| Filter arrays | `workspaceIds` 100, `eventTypes` 32, `surfaces` 3, `origins` 16, `sessionIds` 500 |
| FTS candidates | At most 500 (`MAX_CANDIDATE_LIMIT`) |
| Tool result count | `limit` 1–20 (default 10) |
| Tool session matches | `matches_per_session` 1–10 (default 3) |
| Tool search output | 24 KiB |
| Event read output | 16 KiB; `before`/`after` 0–20 |
| Trace | Depth 1–5; at most 50 nodes |
| Worker RPC timeout | 30 s; shutdown grace 3 s; five failures before degraded |
| Index task history | 10 most recent tasks |

Search indexing is coordinated by the engine's own task queue and reported to
the unified background task hub through `createSearchTaskProvider(ctx)`. See
[Architecture](./architecture.md) for the task hub, lock ordering, HTTP status
mapping, and error model.
