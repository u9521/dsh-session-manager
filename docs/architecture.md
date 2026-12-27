# Architecture

`dsh-session-manager` is a DeepSeek Harness (DSH) plugin bundle that owns
session maintenance and workspace search for the JSONL persistence backend. It
ships three runtime entries from one package: a host plugin, a workspace search
query engine sub-plugin, and a browser client plugin. This document describes
how those entries are wired, how the build isolates them, how background work
is scheduled, and what the authenticated HTTP API exposes.

For the feature-level design of each area, see:

- [Upgrade and cleanup](./upgrade-and-cleanup.md) — format migration, legacy
  generation cleanup, archived session deletion/unarchive, and unreferenced
  attachment cleanup.
- [In-place rollback](./rollback.md) — truncating a session back to a user
  message, the stop gate, atomic v4 rewriting, and client draft restoration.
- [Search and tools](./search-and-tools.md) — workspace search indexing,
  query language, model-side search tools, and search tool policies.
- [UI specification](./ui-spec.md) — Session Manager page, dialogs, and client
  interaction rules.

## System overview

### Entry points

| Entry | Package export | Built artifact | Cordis name | Responsibility |
| --- | --- | --- | --- | --- |
| Host plugin | `dsh-session-manager` | `lib/index.js` | `session-manager` | Services, background tasks, `/api/session-manager/*` routes, model-side search tools |
| Query engine | `dsh-session-manager/query` | `lib/query.js` (+ `lib/query-worker.js`) | `session-manager-query` | Provides `ctx.sessionQuery` backed by SQLite FTS5 in a worker thread |
| Client plugin | `dsh-session-manager/client` | `lib/client.js` | `session-manager-client` | Embedded plugin settings configuration view, dialogs, context-menu actions, bilingual dictionaries |

The shared wire contract lives in `src/types.ts`. It has no imports so it can
be bundled into the browser client and consumed by host code without pulling
either runtime into the other. It defines `PLUGIN_ID` (`dsh-session-manager`),
`API_BASE` (`/api/session-manager`), the path and method tables for every
endpoint, request/response payloads, and the stable API error codes.

### Host entry (`dsh-session-manager`)

`src/index.ts` exports `name = 'session-manager'`, `inject`, `apply(ctx)`, and
the public server surface (shared helpers, error classes, services, route
registration). Required services are:

```ts
export const inject = [
  'connection',
  'sessionPersistence',
  'sessions',
  'sessionProjections',
]
```

Optional services (`workspaceRegistry`, `agents`, `jobs`, `subagents`,
`terminalController`, `sessionTitle`, `storageDomain`, `schedule`,
`attachments`, `sessionQuery`) are resolved lazily through `ctx.get(...)` with a
property-access fallback, so the host still loads in minimal or partially
initialized contexts.

`apply(ctx)` wires the following graph:

1. A `PluginTaskHub` is created and the search index provider is registered
   through `createSearchTaskProvider(ctx)`.
2. `OldGenerationService` and `UpgradeService` are created. When an upgrade job
   succeeds on at least one session, `UpgradeService` calls
   `oldGenerations.invalidateScanCache()`.
3. `AgentDisposeTracker.install(ctx)` wraps the agent registry's factory
   methods so idle live sessions can later be disposed cleanly.
4. `SessionSearchToolsManager` is created and started. The manager is published
   as the Cordis service `ctx.sessionSearchTools` (via `ctx.provide` when
   available, otherwise direct property assignment).
5. `AttachmentCleanupService`, `ArchiveDeleteService`, and `RollbackService` are
   constructed. `ArchiveDeleteService` and `RollbackService` share an
   `onSessionsDeleted` hook that invalidates the attachment and old-generation
   scan caches and deletes per-session search tool policies.
6. `registerRoutes(ctx, ...)` mounts the `/api/session-manager/*` routes on the
   host's authenticated `connection.fetch` channel.
7. Effects dispose the upgrade service, task hub, and search tools when the
   plugin unloads; route disposers are owned by a single effect inside
   `registerRoutes`.

#### External host contract

Sibling plugins integrate through the optional Cordis service
`ctx.sessionSearchTools` (typed as `SessionSearchToolsService`):

- `getGlobalPolicy()`, `getWorkspacePolicy(workspaceId)`,
  `getSessionPolicy(sessionId)`,
- `setSessionPolicy(sessionId, patch)`, `resolveEffective(sessionId,
  `workspaceId)`,
- `deleteSessionPolicies(sessionIds)`, `onPolicyChanged(listener)`,
- `registerExternalPanelHost(id)` and `hasExternalPanelHost()`.

An external plugin that owns the per-session search policy UI registers a host
id with `registerExternalPanelHost(id)`; the returned function unregisters it.
Policy status payloads report `externalHostLinked: true` while at least one
such host is registered. See [Search and tools](./search-and-tools.md) for the
policy model and tool exposure rules.

#### Service discovery for the query engine

The host does not import the query engine. It discovers it by reading
`ctx.sessionQuery` and checking for a symbol tag:

```ts
export const WORKSPACE_SEARCH_ENGINE_TAG = Symbol.for(
  'dsh-session-manager.workspace-search-engine',
)
```

`getWorkspaceSearchController(ctx)` returns the engine only when the object
carries `[WORKSPACE_SEARCH_ENGINE_TAG] === true`. This keeps the main host
artifact free of a runtime dependency on `@deepseek-ai/dsh-session-query` and
lets the plugin load even when the query sub-plugin is absent or another
provider occupies `ctx.sessionQuery`.

### Query engine sub-entry (`dsh-session-manager/query`)

`src/query.ts` exports `name = 'session-manager-query'`, the
`WorkspaceSessionQueryEngine` class (also the default export), the engine tag,
and supporting query/tokenizer/database/worker/config symbols. The engine:

- extends the host `SessionQueryEngine` Cordis service and declares
  `static inject = ['sessions', 'sessionProjections']`;
- implements `WorkspaceSearchController` and `RollbackIndexHooks`;
- owns a schema v1 SQLite database using `node:sqlite` with contentless FTS5
  tables (`contentless_delete=1` and a custom tokenizer), default journal mode
  `wal`;
- runs all SQLite reads and writes in a single `worker_threads` worker through
  `QueryWorkerClient`;
- exposes the controller methods used by the host routes: index status,
  workspace config/rebuild/clear/cancel, task cancel, compaction, worker retry,
  advanced session/event search, session removal, refresh, and reindex hooks.

The engine config schema includes `path` (default `:memory:`, overridden by the
bundle to the host state path), `journalMode`, search limits, batching, LRU
and realpath cache sizes, debounce/checkpoint timings, and worker tuning. The
bundle wiring below supplies the durable database path.

See [Search and tools](./search-and-tools.md) for indexing, tokenization, query
syntax, pagination, and model-side tool behavior.

### Client entry (`dsh-session-manager/client`)

`src/client/index.ts` exports `name = 'session-manager-client'` and
`inject = ['slots', 'locale']` (as a const tuple). `apply(ctx)` installs
contributions through fiber-owned `ctx.effect`, `ctx.slots.inject`, and
`ctx.inject` child scopes so plugin unload removes them (and host service
changes re-activate dependent contributions cleanly):

- the unified Session Manager configuration view into the
  `plugins.bundle.config` slot, keyed by `dsh-session-manager` (the package
  name);
- the archive-delete and rollback confirmation hosts into `shell.overlay`;
- the per-session search tool override into
  `conversation.session.panel.section` (`scope: 'session'`);
- the user-message rollback button into
  `conversation.chat.user-actions` (`scope: 'session'`);
- archived-session and workspace context-menu actions;
- English and Chinese locale dictionaries;
- scoped styles injected as a plugin effect.

The client registers no `main` slot and no `sidebar.panellist` entry, and
there is no `SessionManagerIcon.tsx`: the plugin occupies no sidebar space and
is opened from **Plugins → Installed → Session Manager**. Its workspace
context-menu action requests the `search` tab for the chosen workspace and
jumps to the plugin settings page through the typed `pluginNavigation` service
(`pluginNavigation.openBundle('dsh-session-manager')`). Menu contributions are
mounted in a standard `ctx.inject(['contextMenus', 'workspaces',
'pluginNavigation', 'sessions'], ...)` scope, consistent with
`@deepseek-ai/dsh-client-ui-plugin-manager` being listed in `dsh.client.inject`;
the plugin's top-level fiber itself only requires `slots` and `locale`.

The `plugins.bundle.config` contribution is wrapped by
`SessionManagerBundleConfig`, which renders `SessionManagerPage` with
`embedded: true`. Embedded mode hides the duplicate page title and subtitle,
disables the page's own scroll container so the host Plugin Manager page is
the only scroller, and leaves the plugin settings page's one-line description
to the `meta.detail` mechanism described under packaging below.

`package.json` declares the browser dependencies under `dsh.client.inject`:
`@deepseek-ai/dsh-client-modules`, `@deepseek-ai/dsh-client-locale`,
`@deepseek-ai/dsh-client-ui-slots`, `@deepseek-ai/dsh-client-ui-renderer`,
`@deepseek-ai/dsh-client-ui-layout` (providing the `shell.overlay` slot used by
confirmation dialogs), `@deepseek-ai/dsh-client-ui-plugin-manager`,
`@deepseek-ai/dsh-client-ui-context-menu`,
`@deepseek-ai/dsh-client-ui-workspace`,
`@deepseek-ai/dsh-api-workspace-controller`, and
`@deepseek-ai/dsh-api-session-controller`. `@deepseek-ai/dsh-client-ui-sidebar`
is no longer listed because the client registers no sidebar entry.

The client calls the host through `src/client/api.ts` using the shared path and
method tables from `src/types.ts`. Page layout, tabs, dialogs, and copy rules
are documented in [UI specification](./ui-spec.md).

### Bundle wiring (`cordis.patch.yml`)

`package.json` declares `dsh.bundle.patch: ./cordis.patch.yml`. The patch:

```yaml
- id: session-query-sqlite
  disabled: true

- insert:
    - id: session-manager-query
      name: 'dsh-session-manager/query'
      config:
        path: !!js dshPath('state', 'session-manager', 'search.db')
    - id: session-manager
      name: 'dsh-session-manager'
```

Effect:

- The host's built-in `session-query-sqlite` provider is disabled so
  `dsh-session-manager/query` can own `ctx.sessionQuery` without a provider
  conflict.
- `session-manager-query` is mounted with its SQLite database at
  `dshPath('state', 'session-manager', 'search.db')`, resolved by the bundle
  loader in the host state directory.
- `session-manager` is mounted after the query plugin so the search engine is
  available when the host constructs its task hub and routes.

## Build architecture and isolation boundaries

### Pipeline (`scripts/build.mjs`)

`pnpm run build` runs one pipeline:

1. Clear and recreate `lib/`.
2. Run `tsc -p tsconfig.json` to type-check and emit JavaScript plus
   declarations into `lib/types/`.
3. Run `tsdown -c tsdown.config.mjs` to emit `lib/index.js`, `lib/query.js`,
   `lib/query-worker.js`, and `lib/client.js`.
4. Run `verifyHostExternals()` over the host artifacts.

`pnpm run check` (or `node scripts/build.mjs --check`) runs `tsc --noEmit` only:
nothing is emitted, bundled, or deleted, so it is safe in a read-only workspace.

### tsdown targets

| Target | Entry | Output | Format / platform | Externalized | Purpose |
| --- | --- | --- | --- | --- | --- |
| `dsh-session-manager` | `lib/types/index.js` | `lib/index.js` | ESM / node, ES2024 | `@deepseek-ai/*`, `zod` | Host plugin |
| `dsh-session-manager/query` | `lib/types/query.js` | `lib/query.js` | ESM / node, ES2024 | `@deepseek-ai/*`, `zod` | Query engine sub-plugin |
| `dsh-session-manager/query-worker` | `lib/types/server/query/worker.js` | `lib/query-worker.js` | ESM / node, ES2024 | `@deepseek-ai/*`, `zod` | Isolated SQLite worker thread |
| `dsh-session-manager/client` | `lib/types/client/index.js` | `lib/client.js` | CJS closure / browser, ES2024 | Shell platform modules | Browser plugin |

Host targets bundle every non-builtin dependency except DSH packages and
host-provided peers (`zod`), which must remain imports so only one runtime
instance exists in the host process. The client target is different: it emits a
closure factory registered on the shell's module loader:

```js
window.__ModuleLoader__.load({ id: "dsh-session-manager", factory: (require) => {
  var module = { exports: {} }; var exports = module.exports;
  // bundled plugin code
  return module.exports;
} });
```

Platform modules are resolved through the shell's frozen module table and are
never bundled: `react`, `react/jsx-runtime`, `react-dom`, `react-dom/client`,
`@deepseek-ai/cordis`, `zod`, `@tanstack/react-virtual`, and
`@deepseek-ai/dsh-client-store`. The package may request additional table
entries through `dsh.client.external`; `tsdown.config.mjs` merges that list into
the external set.

### Client purity gate

A build-time plugin (`dsh-client-bundle-purity`) inspects every resolved
specifier in the client target. Any `@deepseek-ai/*` value import that is
neither a shell platform module nor listed in `dsh.client.external` fails the
build with an explanatory error. Type-only imports are erased before bundling
and never reach the gate. The rule exists because inlining a cross-plugin
package would create a second module instance whose identity differs from the
one held by the shell, silently breaking `instanceof` and Cordis service
collaboration. Plugins should depend on Cordis services (through `ctx`) for
cross-plugin behavior.

### Host external verification

After bundling, `verifyHostExternals()` reads `lib/index.js`, `lib/query.js`,
and `lib/query-worker.js`:

- `lib/query-worker.js` must contain no `@deepseek-ai/*` import, require, or
  dynamic import of any kind; it is pure Node and talks to the host only over
  the worker message protocol.
- None of the three host artifacts may contain bundled copies of `zod` or any
  `@deepseek-ai/*` package, detected from bundler `node_modules/` region
  banners. A second copy would break `instanceof` checks across the
  plugin/host boundary (for example DSH error classification).

### Packaging and runtime constraints

`package.json` publishes `lib`, `locale`, `icon.svg`, `cordis.patch.yml`,
`README.md`, `README.zh.md`, and `LICENSE`. The pre-built `dist` branch ships
the same full `README.md` and `README.zh.md` in its generated package's
`files` (`lib`, `locale`, `icon.svg`, `cordis.patch.yml`, `README.md`,
`README.zh.md`, and `LICENSE`). `locale/en.json` and `locale/zh.json` declare
`meta.detail` pointing at `README.md` and `README.zh.md`, which DSH's tabbed
Plugin Manager page renders in the details tab separately from the embedded
configuration view.
Exports include `.`, `./query`, `./client`, `./query/locale/*.json`,
`./query/icon`, `./cordis.patch.yml`, `./locale/*.json`, `./icon`, and
`./package.json`. Runtime engines are Node `^24.22.3 || >=26.13.1` and DSH
`^0.4.0-rc.1`; host DSH packages are peer dependencies. The plugin version
reported by `GET /status` is read from the nearest matching `package.json` by
`src/server/version.ts`.

## Unified background task hub

`PluginTaskHub` (`src/server/core/task-hub.ts`) is the single scheduler and
status aggregator for long-running plugin work. It coordinates local tasks
(upgrade, old-generation cleanup, attachment cleanup, archive deletion,
rollback) and external worker-backed tasks (workspace search indexing).

### Task model

Local work is submitted with `submit(options)` and receives a task id of the
form `${domain}:${kind}:${now.toString(36)}-${seq}`. Domains are `searchIndex`,
`upgrade`, `attachments`, `oldGenerations`, `archiveDelete`, and `rollback`.
Kinds are `search_incremental`, `search_rebuild`, `search_session_reindex`,
`search_clear`, `search_compact`, `upgrade_run`, `attachments_scan`,
`attachments_clean`, `oldgen_scan`, `oldgen_clean`, `archive_delete`, and
`rollback_execute`.

Each task exposes a `PluginTaskSnapshot` with `taskId`, `domain`, `kind`,
`phase`, `title`, `stage`, `scopeLabel`, `workspaceId`, `completed`, `total`,
`indeterminate`, `failedCount`, `cancellable`, `error`, optional `summary`,
`createdAt`, `startedAt`, `updatedAt`, and `finishedAt`. The `phase` field is
one of `queued`, `running`, `cancelling`, `completed`, `cancelled`, or `failed`.

Submission options include resource `locks`, a `dedupeKey`, `cancellable`,
`total`/`indeterminate` hints, and lifecycle callbacks (`onSummary`,
`onComplete`, `onCancelBeforeStart`, `onError`). Running tasks receive a
`TaskRunContext` with `taskId`, an `AbortSignal`, and `updateProgress(patch)`,
which merges stage, scope, counts, failure count, and summary fields into the
live snapshot.

### Resource locks and fairness

The hub defines reader/writer locks for `fs:sessions`, `fs:attachments`, and
`db:search`. A submission lists `{ resource, mode }` requirements; duplicate
resources are merged with write taking precedence, and requirements are sorted
by resource name so locks are always acquired in a consistent order (avoiding
deadlocks).

`drainQueue()` scans queued tasks in FIFO order and starts each task whose
locks can be acquired atomically. A waiting task creates a barrier: a queued
writer blocks later readers and writers on that resource, and a queued reader
blocks later writers, so writers cannot starve behind a stream of readers.
Readers may share a resource; writers require exclusive access. Locks are
released as soon as the task settles and the queue is drained again.

Current lock usage:

| Task | Locks |
| --- | --- |
| `upgrade_run` | `fs:sessions` write |
| `oldgen_scan` | `fs:sessions` read |
| `oldgen_clean` | `fs:sessions` write |
| `attachments_scan` | `fs:attachments` read, `fs:sessions` read |
| `attachments_clean` | `fs:attachments` write, `fs:sessions` read |
| `archive_delete` | `fs:sessions` write, `fs:attachments` read |
| `rollback_execute` | `fs:sessions` write |

Search index tasks are not submitted to the hub; they are reported by the
external provider and coordinated by the query engine's own single task queue.

### Deduplication

A submission with a `dedupeKey` returns the existing task snapshot and promise
with `reused: true` while that task is unfinished. The key is removed when the
task completes, fails, or is cancelled, so a later request starts a fresh task.
`oldgen_scan` uses `oldgen:scan` and `attachments_scan` uses
`attachments:scan`.

### Cancellation

`cancelTask(taskId)` handles every lifecycle state:

- running local task: marks the snapshot `cancelling` (if running), aborts its
  `AbortController`, waits for settlement, and reports `cancelled` only when
  the task actually settled in the cancelled state;
- queued local task: removes it from the queue, marks it cancelled, runs
  `onCancelBeforeStart`, records recent history, and rejects its promise;
- finished local task: returns the recent snapshot with `cancelled` reflecting
  its final state;
- external provider task: routes to the provider that owns the id (or tries
  providers without an ownership predicate, ignoring `TaskNotFoundError`);
- unknown id: throws `TaskNotFoundError` (`task_not_found`, HTTP 404).

`dispose()` cancels queued tasks, aborts active tasks, waits for all of them to
settle, and clears providers, dedupe keys, and lock state.

### Status aggregation

`getStatus()` merges local active, queued, and recent snapshots with each
external provider's `getState()`. Active tasks are ordered by domain priority
(`archiveDelete`, `rollback`, `upgrade`, `attachments`, `oldGenerations`,
`searchIndex`), then by kind priority (cleanup before scan for attachments and
old generations), then start time and id. Recent tasks are newest-first by
finish time. Local history is capped at `MAX_RECENT_PLUGIN_TASKS` (12); the
merged recent list is capped at 12 as well. Alerts and the first non-null
`searchDbStats` come from external providers. The result also carries
`updatedAt`.

`retryWorker()` calls `retryWorker()` on every external provider that exposes
it and returns the refreshed status, surfacing the first error when no retry
was attempted.

### Search task adapter

`createSearchTaskProvider(ctx)` (`src/server/core/search-task-adapter.ts`)
adapts the mounted `WorkspaceSearchController` into an `ExternalTaskProvider`:

| Index task kind | Hub task kind |
| --- | --- |
| `workspace_incremental` | `search_incremental` |
| `workspace_rebuild` | `search_rebuild` |
| `session_reindex` | `search_session_reindex` |
| `workspace_clear` | `search_clear` |
| `db_compact` | `search_compact` |

Index task states map as `queued` → `queued`, `scanning`/`indexing`/`compacting`
→ `running`, and terminal states unchanged; a cancel request against the active
task maps `running` → `cancelling`. Titles are human-readable per kind, the
scope label prefers workspace title, then session id, then workspace id, and
`indeterminate` is true while a pending task reports no total. Compact tasks
carry `reclaimedBytes` in `summary`. The provider reads the engine's worker
status and reports active tasks, queued tasks, recent tasks (capped at 10 by the
engine), alerts derived from the worker state, and database stats. `ownsTask` matches the active, queued, or recent
task ids; `cancelTask` delegates to the controller and maps the result;
`retryWorker` delegates to the controller or throws
`SearchEngineUnavailableError` when unavailable.

### Worker degraded state

The query worker is supervised by `QueryWorkerClient` with states `starting`,
`ready`, `restarting`, `degraded`, and `stopped`. On an unexpected worker exit,
pending RPCs reject with `WORKER_CRASHED` and the client schedules restarts
with exponential backoff delays of 1s, 2s, 5s, 15s, and 30s (at most five
restart attempts). When the failure counter reaches the schedule length
(`consecutiveFailures >=` the backoff schedule length), the client stops
restarting and enters `degraded`, recording the last error. RPCs issued while degraded reject with `WORKER_DEGRADED`; RPCs
while no worker is running reject with `WORKER_UNAVAILABLE`; per-request
timeouts default to 30s and graceful shutdown waits 3s before terminating.

The search task adapter turns the engine's degraded state into an error alert
(`search-worker-degraded`, `retryable: true`) and a restarting state into a
warning alert (`search-worker-restarting`, `retryable: false`). Indexed
operations fail with `WorkerDegradedError` (`worker_degraded`, HTTP 503) while
degraded, and status reads fall back to cached/empty statistics. Operators can
recover through `POST /api/session-manager/tasks/retry-worker`, which calls the
provider's `retryWorker()` and ultimately `QueryWorkerClient.retryRestart()`,
resetting the failure counter and restarting the worker. If the engine is not
mounted at all, the search task provider reports an empty state and the search
index management and search routes fail with `search_engine_unavailable`
(HTTP 503); `GET /search/index/status` is the exception and reports
`available: false` in a successful response.

## HTTP API reference

Every route is registered on the host's authenticated `connection.fetch`
channel, never on the raw web server. The carrier applies its Host/Origin fence
and browser authentication before a handler runs. Routes are registered under
`/api/session-manager`; only `GET` and `POST` are admitted, so destructive
operations are expressed as `POST` bodies with explicit selections. Request
bodies are buffered by the carrier and parsed as JSON objects; an empty body is
treated as `{}`. Success responses are `{ ok: true, data }`; failures are
`{ ok: false, code, error, details? }`. JSON responses carry
`content-type: application/json; charset=utf-8` and `cache-control: no-store`.

The path and method tables in `src/types.ts` are the single source of truth for
both halves; the method table is typed as `Record<ApiEndpointKey, ...>` so it
cannot drift from the path table.

| # | Method | Path | Request | Response `data` | Module |
| --- | --- | --- | --- | --- | --- |
| 1 | GET | `/api/session-manager/status` | — | `SessionManagerStatus`: plugin id/version, backend (`jsonl` or `unsupported`), backend detail, capability flags (`upgrade`, `oldGenerationsCleanup`, `archiveDelete`, `attachmentCleanup`, `rollback`, `workspaceSearch`), current/previous upgrade job summary | Architecture |
| 2 | GET | `/api/session-manager/upgrade/scan` | — | `UpgradeScanResult`: ordered migration candidates, total/current/in-use counts, target version | [Upgrade and cleanup](./upgrade-and-cleanup.md) |
| 3 | POST | `/api/session-manager/upgrade/run` | `{ sessionIds?: string[] }` (omit/empty = all candidates) | `UpgradeJobSnapshot` | [Upgrade and cleanup](./upgrade-and-cleanup.md) |
| 4 | GET | `/api/session-manager/upgrade/job` | — | `UpgradeJobSnapshot` (idle snapshot before the first run) | [Upgrade and cleanup](./upgrade-and-cleanup.md) |
| 5 | POST | `/api/session-manager/upgrade/cancel` | `{}` | `UpgradeJobSnapshot` after cancellation settles | [Upgrade and cleanup](./upgrade-and-cleanup.md) |
| 6 | GET | `/api/session-manager/old-generations/scan` | `?cached=1\|true\|only` | `OldGenerationScanResult` (`null` when `cached=only` misses) | [Upgrade and cleanup](./upgrade-and-cleanup.md) |
| 7 | POST | `/api/session-manager/old-generations/scan/start` | `{ force?: boolean }` | `StartBackgroundTaskResult` `{ task, reused }` | [Upgrade and cleanup](./upgrade-and-cleanup.md) |
| 8 | POST | `/api/session-manager/old-generations/clean` | `{ sessionIds?: string[] }` (omit/empty = all with legacy files) | `OldGenerationCleanResult` | [Upgrade and cleanup](./upgrade-and-cleanup.md) |
| 9 | GET | `/api/session-manager/delete/archived` | — | `ArchivedSessionsListResult` | [Upgrade and cleanup](./upgrade-and-cleanup.md) |
| 10 | POST | `/api/session-manager/delete/unarchive` | `{ sessionIds: string[] }` (required, non-empty) | `UnarchiveSessionsResult` | [Upgrade and cleanup](./upgrade-and-cleanup.md) |
| 11 | POST | `/api/session-manager/delete/inspect` | `{ sessionIds: string[], deleteRewindIds?: string[] }` | `DeleteInspectResult` | [Upgrade and cleanup](./upgrade-and-cleanup.md) |
| 12 | POST | `/api/session-manager/delete/execute` | `{ sessionIds: string[], rewindDecisions?: Record<string, 'keep' \| 'delete'>, deleteScheduleIds?: string[] }` | `DeleteExecuteResult` | [Upgrade and cleanup](./upgrade-and-cleanup.md) |
| 13 | POST | `/api/session-manager/rollback/inspect` | `{ sessionId: string, cutSeq: number, messageId?: string }` | `RollbackInspectResult` | [In-place rollback](./rollback.md) |
| 14 | POST | `/api/session-manager/rollback/execute` | `{ sessionId: string, cutSeq: number, messageId?: string, expectedPlanHash?: string, expectedEventCount?: number }` | `RollbackExecuteResult` | [In-place rollback](./rollback.md) |
| 15 | GET | `/api/session-manager/attachments/scan` | `?graceMinutes=<number>&cached=1\|true\|only` | `AttachmentScanResult` (`null` when `cached=only` misses) | [Upgrade and cleanup](./upgrade-and-cleanup.md) |
| 16 | POST | `/api/session-manager/attachments/scan/start` | `{ graceMinutes?: number, force?: boolean }` | `StartBackgroundTaskResult` `{ task, reused }` | [Upgrade and cleanup](./upgrade-and-cleanup.md) |
| 17 | POST | `/api/session-manager/attachments/clean` | `{ attachmentIds: string[], graceMinutes?: number, allowUnreadableSessions?: boolean }` | `AttachmentCleanResult` | [Upgrade and cleanup](./upgrade-and-cleanup.md) |
| 18 | GET | `/api/session-manager/attachments/preview` | `?id=sha256:<64 lowercase hex>` | Raw image bytes with probed `Content-Type`, `x-content-type-options: nosniff`, `cache-control: private, max-age=300` | [Upgrade and cleanup](./upgrade-and-cleanup.md) |
| 19 | GET | `/api/session-manager/search/index/status` | — | `SearchIndexStatusResult` (`available: false` with reason when the engine is unmounted; HTTP 200) | [Search and tools](./search-and-tools.md) |
| 20 | GET | `/api/session-manager/tasks` | — | `PluginTasksStatusResult`: active/queued/recent tasks, alerts, search DB stats, updated time | Architecture |
| 21 | POST | `/api/session-manager/tasks/cancel` | `{ taskId: string }` | `CancelPluginTaskResult` `{ cancelled, task }` | Architecture |
| 22 | POST | `/api/session-manager/tasks/retry-worker` | `{}` | `PluginTasksStatusResult` | Architecture |
| 23 | POST | `/api/session-manager/search/index/workspace` | `{ workspaceId: string, enabled?: boolean, includeToolResult?: boolean, clearIndex?: boolean }` | `WorkspaceIndexSummary` | [Search and tools](./search-and-tools.md) |
| 24 | POST | `/api/session-manager/search/index/rebuild` | `{ workspaceId: string }` | `WorkspaceIndexSummary` | [Search and tools](./search-and-tools.md) |
| 25 | POST | `/api/session-manager/search/index/clear` | `{ workspaceId: string }` | `WorkspaceIndexSummary` | [Search and tools](./search-and-tools.md) |
| 26 | POST | `/api/session-manager/search/index/cancel` | `{ workspaceId?: string, taskId?: string }` (at least one) | `CancelWorkspaceIndexResult` `{ cancelled, task, workspace }` | [Search and tools](./search-and-tools.md) |
| 27 | POST | `/api/session-manager/search/index/compact` | `{ forceFullVacuum?: boolean }` | `IndexTaskSnapshot` | [Search and tools](./search-and-tools.md) |
| 28 | POST | `/api/session-manager/search/sessions` | `{ query: string, workspaceIds?: string[], eventTypes?: string[], surfaces?: Array<'current' \| 'shadowed' \| 'log-only'>, origins?: Array<'subagent' \| 'side' \| 'rewind' \| 'root'>, limit?: number, matchesPerSession?: number, cursor?: string }` | `AdvancedSearchSessionsResult` | [Search and tools](./search-and-tools.md) |
| 29 | POST | `/api/session-manager/search/events` | `{ sessionId: string, query: string, eventTypes?: string[], surfaces?: Array<'current' \| 'shadowed' \| 'log-only'>, seqFrom?: number, seqTo?: number, limit?: number, cursor?: string }` | `AdvancedSearchEventsResult` | [Search and tools](./search-and-tools.md) |
| 30 | GET | `/api/session-manager/search/tools/policy` | — | `SearchToolPolicyStatusResult` | [Search and tools](./search-and-tools.md) |
| 31 | POST | `/api/session-manager/search/tools/policy` | `{ global?: {...}, workspace?: { workspaceId: string, ... } }` (at least one) | `SearchToolPolicyStatusResult` | [Search and tools](./search-and-tools.md) |
| 32 | GET | `/api/session-manager/search/tools/session` | `?sessionId=<id>` | `GetSessionToolPolicyResult` | [Search and tools](./search-and-tools.md) |
| 33 | POST | `/api/session-manager/search/tools/session` | `{ sessionId: string, crossWorkspaceMode: 'inherit' \| 'enabled' \| 'disabled' }` | `GetSessionToolPolicyResult` | [Search and tools](./search-and-tools.md) |

Endpoints 30/31 and 32/33 share paths and are multiplexed by HTTP method;
other routes answer a single method. Notable request bounds enforced by the
route layer: `workspaceIds` at most 100 items, `eventTypes` at most 32,
`surfaces` at most 3 valid values, `origins` at most 16 valid values, and
`matchesPerSession` an integer from 1 to `MAX_MATCHES_PER_SESSION` (10).
`search/index/*` routes require the query engine and return
`search_engine_unavailable` (503) when it is absent; `GET /search/index/status`
instead returns a successful payload with `available: false`.

## Error model and HTTP status mapping

### Response envelope

```ts
interface ApiOk<T> { ok: true; data: T }
interface ApiErr {
  ok: false
  code: ApiErrorCode
  error: string
  details?: Record<string, unknown>
}
type ApiResult<T> = ApiOk<T> | ApiErr
```

`ApiErrorCode` is the union of `API_ERROR_CODES`:

`unsupported_backend`, `job_already_running`, `delete_in_progress`,
`attachment_cleanup_in_progress`, `rollback_in_progress`,
`rollback_unsupported_session`, `rollback_invalid_cut`,
`rollback_inherited_prefix`, `rollback_plan_stale`, `invalid_request`,
`session_not_found`, `session_not_archived`, `session_active`, `conflict`,
`confirmation_required`, `unreadable_sessions`, `attachment_not_found`,
`search_engine_unavailable`, `workspace_index_disabled`, `task_not_found`,
`worker_degraded`, `invalid_query`, `stale_cursor`, `workspace_not_found`,
`not_implemented`, `internal_error`.

`isApiOk`, `isApiErr`, and `isApiErrorCode` are exported guards. Error bodies
include `details` only when the thrown error carries structured context (for
example blocker lists, session ids, or plan hashes).

### Server error classes

Domain rejections derive from `SessionManagerError` (`code`, optional
`details`). `errorResponseFromUnknown` maps each code to a stable HTTP status:

| Error class | Code | HTTP | Typical trigger |
| --- | --- | --- | --- |
| `UnsupportedBackendError` | `unsupported_backend` | 400 | Write operation on a non-JSONL backend or missing local store |
| `JobAlreadyRunningError` | `job_already_running` | 409 | Starting an upgrade while one is starting or running |
| `DeleteInProgressError` | `delete_in_progress` | 409 | Concurrent archive deletion |
| `AttachmentCleanupInProgressError` | `attachment_cleanup_in_progress` | 409 | Concurrent attachment cleanup |
| `RollbackInProgressError` | `rollback_in_progress` | 409 | Concurrent rollback on the same session |
| `RollbackUnsupportedSessionError` | `rollback_unsupported_session` | 400 | Subagent/side/archived session or unsupported target |
| `RollbackInvalidCutError` | `rollback_invalid_cut` | 400 | Cut is not an ordinary user message, id mismatch, or mid-turn steering |
| `RollbackInheritedPrefixError` | `rollback_inherited_prefix` | 400 | Seeded session lacks an inherited marker |
| `RollbackPlanStaleError` | `rollback_plan_stale` | 409 | Session or plan changed after inspection |
| `SessionManagerError('invalid_request')` | `invalid_request` | 400 | Malformed body/field, unsupported method (405 for method mismatch), bad limits |
| `SessionNotFoundError` | `session_not_found` | 404 | Unknown session id |
| `SessionNotArchivedError` | `session_not_archived` | 400 | Permanent deletion target is not archived |
| `SessionActiveError` | `session_active` | 409 | Stop-gate blockers or running agents during delete/cleanup |
| `ConflictError` | `conflict` | 409 | State conflict |
| `ConfirmationRequiredError` | `confirmation_required` | 409 | Missing rewind decisions or required schedule confirmations |
| `UnreadableSessionsError` | `unreadable_sessions` | 409 | Attachment cleanup with unreadable session logs and no override |
| `AttachmentNotFoundError` | `attachment_not_found` | 404 | Missing, non-file, or non-image attachment |
| `SearchEngineUnavailableError` | `search_engine_unavailable` | 503 | Query engine or search tools manager not mounted |
| `WorkspaceIndexDisabledError` | `workspace_index_disabled` | 409 | Indexed operation on a disabled workspace |
| `TaskNotFoundError` | `task_not_found` | 404 | Unknown background task id |
| `WorkerDegradedError` | `worker_degraded` | 503 | Search worker exhausted restart attempts |
| `InvalidQueryError` | `invalid_query` | 400 | Invalid search query |
| `StaleCursorError` | `stale_cursor` | 409 | Pagination cursor invalidated by index changes |
| `WorkspaceNotFoundError` | `workspace_not_found` | 404 | Unknown workspace id |
| — (direct response) | `not_implemented` | 501 | Rollback routes when the rollback service is not mounted |
| — (fallback) | `internal_error` | 500 | Any unclassified failure |

Additional mapping rules in `errorResponseFromUnknown`:

- Errors carrying a string `code` beginning with `SESSION_QUERY_` (from the
  query engine, mapped structurally so the host needs no runtime import) become
  API codes: `SESSION_QUERY_INVALID_QUERY` → `invalid_query` (400);
  `SESSION_QUERY_INVALID_LIMIT`, `SESSION_QUERY_INVALID_FILTER`, and
  `SESSION_QUERY_INVALID_CURSOR` → `invalid_request` (400);
  `SESSION_QUERY_STALE_CURSOR` → `stale_cursor` (409);
  `SESSION_QUERY_SESSION_NOT_FOUND` → `session_not_found` (404);
  `SESSION_QUERY_SEARCH_DISABLED` → `search_engine_unavailable` (503).
- An error classified as `not_found` by `classifyUpgradeError` maps to
  `session_not_found` (404).
- Any other thrown value maps to `internal_error` (500) with the best-effort
  message.
- `defineMethodRoute` returns `invalid_request` with HTTP 405 when a request
  uses a method the path does not declare.
- `parseJsonObjectBody` returns `invalid_request` (400) for unreadable bodies,
  invalid JSON, or non-object JSON; an empty body is accepted as `{}`.

All route handlers are wrapped so thrown errors become JSON error responses;
the route table is disposed as a unit when the plugin fiber unloads.

## Module design documents

| Document | Scope |
| --- | --- |
| [Upgrade and cleanup](./upgrade-and-cleanup.md) | Format upgrade, legacy generation cleanup, archived session deletion and unarchive, unreferenced attachment cleanup |
| [In-place rollback](./rollback.md) | User-message boundary resolution, stop gate, atomic v4 rewriting, cascade cleanup, client draft restoration |
| [Search and tools](./search-and-tools.md) | Workspace search indexing, query language, search API, model-side search tools, policy resolution |
| [UI specification](./ui-spec.md) | Session Manager page structure, dialogs, states, and interaction details |
