# Upgrade and Cleanup

This document covers the maintenance operations owned by the host plugin:

- [Format upgrade](#format-upgrade) — migrating v0–v3 JSONL session artifacts
  to format version 4.
- [Legacy generation cleanup](#legacy-generation-cleanup) — removing superseded
  generation files beside an active v4 session.
- [Archived session cleanup](#archived-session-cleanup) — listing archived
  sessions, pre-flight inspection, permanent deletion, and unarchive.
- [Unreferenced attachment cleanup](#unreferenced-attachment-cleanup) — finding
  and safely removing content-addressed objects no session references.

For how these tasks are scheduled, locked, cancelled, and reported, see
[Architecture](./architecture.md). For rollback, see
[In-place rollback](./rollback.md). For search index behavior referenced by
deletion and unarchive, see [Search and tools](./search-and-tools.md).

All write operations in this document require the JSONL persistence backend.
`detectBackend()` classifies the backend from `sessionPersistence.list()`: a
`jsonl` location kind is supported, any other location kind is unsupported,
and a snapshot with an `eventCount` but no location (the SQLite backend) is
unsupported. An empty store is treated as JSONL so a fresh installation is
usable. Unsupported backends reject operations with `UnsupportedBackendError`
(`unsupported_backend`, HTTP 400).

## Format upgrade

### Version and filename model

`CURRENT_FORMAT_VERSION` is `4` (`src/shared/format.ts`); tests assert it equals
the host's `SESSION_FORMAT_VERSION`. Physical artifacts use canonical
generation filenames inside one session directory:

- generation 0: `session.jsonl` or `session.jsonl.zstd`;
- generation N > 0: `session.vN.jsonl` or `session.vN.jsonl.zstd`, with a
  lowercase, non-zero-padded decimal N.

`inferCompressionFromLogPath(path)` returns `'zstd'` for `.jsonl.zstd`, `'none'`
for `.jsonl`, and `undefined` otherwise. `parseGenerationFilename(name,
compression)` accepts only canonical names for the selected encoding and
rejects temporary files, `session.lock`, leading-zero versions, an explicit
`session.v0.jsonl`, and files of the opposite compression.

A candidate's `storedVersion` is parsed from the canonical artifact basename,
never from `header.version`: the persistence backend already translates headers
to the current logical version, so the filename is the only reliable witness
of what is physically stored. The migration target is always
`CURRENT_FORMAT_VERSION` (4).

### Detection and scan

`UpgradeService.scanUpgrade(signal)` calls `sessionPersistence.list()`, detects
the backend, and reads the archived id set from `workspaceRegistry`.
`snapshot.formatStatus` drives classification:

- `current` snapshots increment `currentSessions` and are not candidates;
- only `migration-required` snapshots with a `jsonl` location become
  candidates.

Each `UpgradeCandidate` reports `sessionId`, `title`, `cwd`, `origin`,
`parentSessionId`, `archived`, `inUse`, `storedVersion`, `targetVersion`,
`formatStatus: 'migration-required'`, the absolute canonical `path`, its
`sizeBytes`, and `createdAt`. `inUse` is true when the session is live/resident
in the host or has an agent whose status is `running`. Titles are read without
file I/O: live sessions consult the title service and in-memory title
projection; cold sessions read the persisted projection cache (accepting lower
format versions). Archived sessions are included.

`UpgradeScanResult` returns the ordered candidates plus `totalSessions`,
`currentSessions`, `inUseCount`, `targetVersion`, and `scannedAt`.

### Child-first serial ordering

`sortUpgradeOrder()` orders candidates so every child is upgraded before its
`parentSession`, because migrating a parent may read its children. Lineage
comes from each candidate's `parentSessionId`. The ordering is deterministic:
ties are resolved by `createdAt` ascending, then `id` ascending. Self-parents
and unknown parents are ignored, cycles are broken safely, and every distinct
item appears exactly once. The same helper orders an explicitly requested
`sessionIds` subset at job start, so callers cannot accidentally upgrade a
parent before a child.

### Job lifecycle and busy checks

`startUpgrade({ sessionIds })` accepts an optional id list; omitted or empty
means every `migration-required` candidate discovered at job start. Requested
ids are deduplicated. A second start while one is starting or while the current
job is `running` rejects with `JobAlreadyRunningError` (`job_already_running`,
HTTP 409). A non-JSONL backend rejects with `UnsupportedBackendError` (400).

The job runs asynchronously with concurrency 1. When a task hub is present it
is submitted as domain `upgrade`, kind `upgrade_run`, title `Upgrade session
format`, cancellable, holding a `fs:sessions` write lock; progress is mirrored
into the task snapshot (`stage: 'upgrading'`, current session as `scopeLabel`,
completed/total/failed counts). Without a hub the service runs the same loop
directly.

Busy/in-use handling is lease-based rather than destructive:

- the scan marks `inUse` for UI visibility;
- the service never rewrites session files itself; it asks the persistence
  backend to migrate a session by opening it for write and immediately closing
  it, which publishes the current generation under the backend's exclusive
  write lease;
- a session already owned by another holder raises `SessionAlreadyOwnedError`,
  which is reported as `skipped_in_use` without aborting the job;
- each item is `stat`-ed before migration and again after closing the handle to
  verify that the artifact is now `formatStatus === 'current'`.

Per-item outcomes (`UpgradeOutcomeKind`):

| Outcome | Meaning | Counted as |
| --- | --- | --- |
| `upgraded` | Post-migration `stat` reports `current` | succeeded |
| `skipped_in_use` | Write lease unavailable (`SessionAlreadyOwnedError`) | skipped |
| `already_current` | Session was already current or no longer requires migration | skipped |
| `unsupported` | Persistence location kind is not JSONL, or the backend rejects the format | failed |
| `corrupt` | Persistence corruption was detected | failed |
| `not_found` | Session disappeared before or after migration | failed |
| `error` | Any other failure, including post-migration format mismatch | failed |

`UpgradeItemOutcome` records `sessionId`, `outcome`, `message`, `path`,
`startedAt`, `finishedAt`, and `durationMs`. Results are appended in completion
order; `completed` equals the result count.

Failure categories come from `classifyUpgradeError()` (`src/shared/format.ts`),
which checks both `instanceof` against host-provided persistence error classes
and the stable `.name` fallback (a second package copy must not defeat
classification):

| Classified kind | Source error | Retryable |
| --- | --- | --- |
| `skipped_in_use` | `SessionAlreadyOwnedError` | no |
| `unsupported` | `SessionFormatUnsupportedError` | no |
| `corrupt` | `SessionPersistenceCorruptionError` | no |
| `not_found` | `SessionPersistenceNotFoundError` | no |
| `aborted` | `AbortError` | no |
| `error` | `JsonlGenerationSourceChangedError` | yes, retried once |
| `error` | Anything else | no |

The service retries a single open attempt only when the classified failure is
retryable (a concurrent source-generation change).

### Cancellation and disposal

`cancelUpgrade()` aborts the active controller, asks the task hub to cancel the
active task (ignoring `TaskNotFoundError`), and waits for the active start and
run promises to settle. It returns the current snapshot. While a job is
running, the item loop checks both the service signal and the task signal before
each item and breaks on abort. If the job is aborted before all items finish,
the final status is `cancelled`; otherwise it is `completed`. A top-level
failure sets `failed` and records `error`. `cancelRequested` stays true once
cancellation was requested. `dispose()` aborts and drains any active job and
prevents new starts.

`UpgradeJobSnapshot` extends the summary (`status`, `total`, `completed`,
`succeeded`, `skipped`, `failed`, `currentId`, `startedAt`, `finishedAt`) with
`requestedIds` (`null` means every candidate at start time), `results`,
`cancelRequested`, and `error`. Status values are `idle`, `running`,
`completed`, `cancelled`, and `failed`. When at least one session was upgraded,
the completion hook invalidates the old-generation scan cache so the next scan
reflects the new current artifacts.

## Legacy generation cleanup

### Detection

`OldGenerationService.scanOldGenerations()` lists sessions and inspects only
snapshots that are `formatStatus === 'current'` with a JSONL location whose
parsed current version equals `CURRENT_FORMAT_VERSION` (4). For each such
session it reads the session directory and reports canonical files that are
strictly older than the current generation (`version < 4` and `version <
currentVersion`). Files are sorted by version, then name. A session with no
such files is omitted. The scan reports `backend`, `sessions`, `totalFiles`,
`totalBytes`, `scannedAt`, and an optional `fromCache` flag.

Each `OldGenerationSessionItem` carries `sessionId`, `title`, `cwd`, `archived`,
`currentVersion`, `currentPath`, `files` (`name`, `path`, `version`,
`sizeBytes`), `fileCount`, and `totalBytes`.

### Atomic safety guarantees

Cleanup is deliberately narrow. It never touches:

- the current v4 artifact (the canonical path reported by `stat`);
- `session.lock`;
- temporary files or any filename that is not a canonical generation name for
  the same compression;
- files with a version greater than or equal to the current version or to 4;
- files outside the session directory, non-regular files, or symlinks.

Before any unlink, the target session is re-`stat`-ed to prove its canonical
artifact is still current v4, the directory is re-read, and every candidate is
re-validated (direct child of the session directory, not the current path, not
`session.lock`, canonical name, version below 4 and below the current version,
`lstat` reports a regular file). Sessions that are live in memory or have a
running agent are skipped as `in_use` before any file is inspected. Cleanup
runs under a `fs:sessions` write lock, serializing it against upgrade, deletion,
rollback, and scans.

### Scan and clean operations

`POST /old-generations/scan/start` schedules a deduplicated background scan
(`oldgen:scan`, `fs:sessions` read lock) and returns the task snapshot plus
`reused`; passing `force: true` invalidates the cached scan first. `GET /old-generations/scan` scans inline; with `cached=1` or
`cached=true` it returns the cached result when present and otherwise scans;
with `cached=only` it returns `data: null` on a cache miss. The cache is
invalidated after a clean, after a successful upgrade job, and when sessions
are deleted.

`POST /old-generations/clean` accepts an optional `sessionIds` list; omitted or
empty cleans every session that currently has legacy files. With a task hub it
runs as domain `oldGenerations`, kind `oldgen_clean`, holding a `fs:sessions`
write lock, with progress `listing` → `deleting` and per-session `scopeLabel`.
The request signal is forwarded to task cancellation.

`OldGenerationCleanResult` contains `deletedFiles`, `freedBytes`, `skipped`,
`errors`, and `cleanedSessionIds`. Skip reasons:

| Reason | Condition |
| --- | --- |
| `in_use` | Session is live or has a running agent |
| `not_current` | Session is not current-format JSONL, has an unrecognized encoding, or its current artifact is not v4 |
| `not_found` | `stat` reports no stored session |
| `corrupt` | `stat` fails with a persistence corruption error |
| `nothing_to_clean` | No legacy generation files remain |

Per-file unlink failures are collected in `errors`; `ENOENT` races are ignored.
A session is added to `cleanedSessionIds` when at least one of its legacy files
was removed.

## Archived session cleanup

### Listing archived sessions

`ArchiveDeleteService.listArchived()` reads the archived id set from
`workspaceRegistry.archivedSessionIds` and lists persisted snapshots. The
session tree is built strictly from each header's `parentSession` field
(see `src/shared/tree.ts`); fork-inherited `subagent/catalog` events are never
used for lineage, because they name the source session's children. Descendant
summaries count `subagent` and `side` children recursively, count `rewind`
children without entering them, and ignore ordinary forks. Each
`ArchivedSessionItem` reports identity, workspace, `formatStatus`, artifact
path, directory size, `live`, `running`, `missingOnDisk`, and descendant
counts. Items are sorted by `createdAt` descending (missing timestamps last),
then by id. The result aggregates `totalArchived`, `totalBytes`,
`totalCascadeDescendants`, `liveCount`, and `scannedAt`. On a non-JSONL backend
it returns an empty result with `backend: 'unsupported'`.

### Deletion inspection

`inspectDelete({ sessionIds, deleteRewindIds })` is read-only and throws before
any planning when a requested id is not archived: a stored session yields
`SessionNotArchivedError` (`session_not_archived`, 400); an unknown id yields
`SessionNotFoundError` (`session_not_found`, 404). It requires the JSONL
backend.

`planArchiveDeletion()` computes the complete deletion set:

- deduplicated targets;
- `subagent` and `side` descendants cascade recursively and are added to the
  deletion set;
- `rewind` children and ordinary forks (any other child with a `parentSession`)
  become rewind blockers requiring an explicit keep/delete decision. Each
  blocker reports its `cascadeCount` and `cascadeBytes` (subagent/side
  descendants that would cascade if the blocker is deleted);
- blockers listed in `deleteRewindIds` are selected for deletion, added to the
  set, and traversed recursively so nested blockers surface; unselected
  blockers leave their entire subtree untouched;
- a node that is itself a target is skipped during another target's traversal,
  so selecting a parent and child together never double-counts or misclassifies
  it.

Schedule blockers are discovered from the host schedule catalog (falling back
to paginated `list`). A task is `direct` when its `session`/`new_once` target
session is in the deletion set, otherwise `involved` when any
`involvedSessionIds` entry is. `required` is true for `direct` tasks whose
status is `active` or `paused`; ended or involved-only tasks are optional
notices.

The shared stop gate (`checkStopGate`) is run over the whole deletion set with
the agent dispose tracker, `ignoreScheduleActivity: true` (schedules have their
own confirmation flow), and target roots passed as subagent-catalog fallback
roots. It returns hard `activeBlockers` and `idleLiveSessions` that may be
released automatically. See [In-place rollback](./rollback.md#full-tree-stop-gate)
for the blocker vocabulary and tracker behavior.

`DeleteInspectResult` returns `targets`, `cascade`, `rewindBlockers`,
`scheduleBlockers`, `activeBlockers`, `idleLiveSessions`, and a `summary` with
counts, total bytes, `canExecute` (no hard blockers), `hasRewindBlockers`,
required/optional schedule counts, and `inspectedAt`.

### Executing deletion

`executeDelete({ sessionIds, rewindDecisions, deleteScheduleIds })` enforces:

- single-flight execution: a concurrent request throws `DeleteInProgressError`
  (`delete_in_progress`, 409);
- every rewind blocker must have a `keep` or `delete` decision; otherwise
  `ConfirmationRequiredError` (`confirmation_required`, 409) with
  `missingRewindIds`;
- `deleteScheduleIds` must cover every required schedule blocker; otherwise
  `confirmation_required` (409) with `missingScheduleIds`; ids that are not
  allowed blockers are ignored;
- any hard blocker rejects with `SessionActiveError` (`session_active`, 409)
  carrying the blocker list.

It then submits domain `archiveDelete`, kind `archive_delete`, title `Delete
archived sessions`, cancellable, holding `fs:sessions` write and
`fs:attachments` read locks. Sessions are ordered leaf-to-root. Before removing
files, tracked idle live sessions are released through
`AgentDisposeTracker.releaseIdleSessions()`; an untracked live session is a hard
error.

Per session, the executor:

1. re-`stat`s the session; a session already missing on disk proceeds with
   metadata cleanup only (`missingOnDisk: true`);
2. requires a JSONL location, measures the session directory, acquires the
   exclusive write lease (`open(id, 'write')`), removes the session directory
   recursively, and closes the handle; if the lease cannot be acquired, no files
   or metadata are removed and an error is recorded;
3. detaches the session from every workspace;
4. drops the archive reference (`unarchiveSession`);
5. cleans associated storage-domain rows for the projection cache, per-session
   settings, and auto-resume;
6. records a `DeletedSessionOutcome` with role `target`, `cascade`, or `rewind`,
   `freedBytes`, and `missingOnDisk`.

Failures are collected per session and do not stop the remaining work unless
the request is aborted. After the loop, confirmed schedule tasks are deleted via
`schedule.edit({ id, action: 'delete' })`; unavailable services or failed edits
are recorded as errors. Finally, when at least one session was deleted, the
workspace search controller's `removeSessions(deletedIds)` is called best-effort
and the plugin's `onSessionsDeleted` hook runs (invalidating attachment and
old-generation scan caches and deleting per-session search tool policies).

`DeleteExecuteResult` contains `deletedSessions`, `keptRewindIds`,
`releasedLiveIds`, `deletedScheduleIds`, `cleanedDomains`, `freedBytes`, and
`errors`. Kept rewind subtrees are never modified.

### Unarchive flow

`unarchiveSessions({ sessionIds })` requires a non-empty id list and a
`workspaceRegistry` that exposes `unarchiveSession`; otherwise it throws
`UnsupportedBackendError`. For each id: ids that are not currently archived are
reported in `skippedSessionIds`; archived ids are unarchived through the
registry and reported in `unarchivedSessionIds`; per-id failures are collected
in `errors` with a classified code and message. After at least one success, the
search controller's `refreshSessions?.(unarchivedSessionIds)` is called
best-effort so search index membership follows the restored state. The result
also returns the registry's current `archivedSessionIds`.

### Search index and cache synchronization

| Operation | Search index effect | Cache effect |
| --- | --- | --- |
| Permanent deletion | `removeSessions(deletedIds)` best-effort; per-session tool policies deleted via the plugin hook | Attachment and old-generation scan caches invalidated |
| Unarchive | `refreshSessions(unarchivedIds)` best-effort | None |
| Rollback | `reindexSession(sessionId, { priority: 'high', reason: 'rollback' })` and `removeSessions(deletedChildIds)` | Per-session tool policies deleted for deleted children |
| Upgrade completion | None | Old-generation scan cache invalidated when at least one session was upgraded |

## Unreferenced attachment cleanup

### Store layout and attachment ids

Attachment cleanup manages the local content-addressed attachment store
exposed by the host `attachments` service (`root`). The root is resolved from
`ctx.attachments.root` (or an explicit override for tests/custom deployments);
when unavailable, the service reports `supported: false` and rejects cleanup
and preview with `UnsupportedBackendError`.

Objects are addressed by `sha256:<64 lowercase hex characters>` and stored as:

- `objects/<2>/<hash>` — image objects (`kind: 'image'`);
- `file-objects/<2>/<hash>` — file objects (`kind: 'file'`);
- `files/<2>/<hash>/<name>` — file name aliases linked to a file object.

Enumerating the store reads only real directories (no symlinks), validates
two-character shard names and 64-character lowercase hashes, and collects each
object's canonical size and newest modification time across its object file and
aliases. Attachment ids are validated with the exact pattern
`/^sha256:([0-9a-f]{64})$/`.

### Reference scanning

`AttachmentReferenceScanner` computes a conservative superset of referenced
ids. References are collected only from structured `attachmentId` properties
whose value matches the id pattern, never from arbitrary text. Sources:

- every live session's events (`readEvents()`);
- every persisted snapshot's session log files (`session*.jsonl` and
  `session*.jsonl.zstd`, including legacy generations in the session
  directory);
- non-JSONL snapshots opened for read;
- disk-fallback discovery under the session root and any extra roots;
- the projection cache's `inbox` rows.

Zstd logs are decompressed before scanning. For a damaged JSONL line that
fails `JSON.parse`, a conservative regex extracts literal `attachmentId`
strings so a partially corrupt log cannot cause a live reference to be missed.
Per-file results are cached by `mtimeMs` and `size`, and files are scanned with
bounded concurrency (4). Sessions whose logs cannot be read are returned in
`unreadableSessions` rather than silently ignored. The projection cache is
supplementary: an unavailable cache does not fail the scan.

### Scan and grace period

`scanAttachments({ graceMinutes, signal })` enumerates stored objects and scans
references, then classifies each object:

- referenced ids are counted in `referencedCount`;
- unreferenced objects are split by the grace cutoff
  `cutoff = startedAt - graceMinutes * 60_000`. An object whose newest
  modification time is newer than the cutoff is placed in `protectedRecent`;
  older objects are placed in `unreferenced`.

`graceMinutes` defaults to `DEFAULT_GRACE_MINUTES = 60`. Non-negative finite
numbers are accepted and clamped to `MAX_GRACE_MINUTES = 43200` (30 days);
negative or non-finite values throw `invalid_request` (400).

`AttachmentScanResult` reports `supported`, `unsupportedReason`, `rootPath`,
`gracePeriodMinutes`, `totalObjects`, `totalBytes`, `referencedCount`,
`unreferenced`/`protectedRecent` lists with counts and bytes, `scannedSessions`,
`runningSessionCount`, `unreadableSessions`, `durationMs`, `scannedAt`, and an
optional `fromCache`. Each `UnreferencedAttachmentItem` includes the id, kind,
size, modification time, `inGracePeriod`, probed image metadata (`mediaType`,
`width`, `height`), alias `fileNames`, host `path`, and `previewable`.

Background scans (`POST /attachments/scan/start`) are deduplicated under
`attachments:scan` and hold `fs:attachments` and `fs:sessions` read locks. Inline
scans (`GET /attachments/scan`) support `cached=1`/`cached=true` (prefer cache)
and `cached=only` (return `data: null` on miss); the cache is keyed by the
normalized grace period and invalidated after cleanup, after session deletion,
and when `force: true` is passed to the background scan.

### Image sniffing and preview safety

Image metadata is probed from at most the first 64 KiB of a file without
decoding pixels (`src/server/attachments/image-probe.ts`). Recognized formats
are PNG, GIF (87a/89a), WebP (VP8, VP8L, VP8X), and JPEG; dimensions are read
from the container header when available, otherwise null. Unknown bytes yield
all-null metadata and `previewable: false`.

`GET /attachments/preview?id=...` serves an image only after all of these
checks pass:

1. a local attachment root exists (otherwise `unsupported_backend`, 400);
2. the id matches `sha256:<64 lowercase hex>` exactly (otherwise
   `invalid_request`, 400); this also prevents path traversal;
3. the resolved path is `objects/<2>/<hash>` under the root, and `lstat` shows
   a regular file that is not a symbolic link (otherwise
   `attachment_not_found`, 404);
4. the stored bytes are read and probed again with the image sniffer; if no
   image type is detected the request fails with `attachment_not_found` (404).

The response uses the probed media type (never a client- or filename-supplied
type) and sets `x-content-type-options: nosniff` and `cache-control: private,
max-age=300`. Non-image or missing objects are never served.

### Cleanup with two-pass verification

`cleanAttachments({ attachmentIds, graceMinutes, allowUnreadableSessions })`
accepts an explicit non-empty id list. A single-flight guard rejects overlapping
cleanup with `AttachmentCleanupInProgressError`
(`attachment_cleanup_in_progress`, 409). With a task hub it runs as domain
`attachments`, kind `attachments_clean`, holding `fs:attachments` write and
`fs:sessions` read locks.

Cleanup is verified in two passes before any unlink:

1. **Fresh reference rescan.** The scanner runs again at cleanup time (not
   trusting the earlier scan). If any running agents exist, the operation is
   rejected with `SessionActiveError` (409). If any session log is unreadable,
   cleanup rejects with `UnreadableSessionsError` (`unreadable_sessions`, 409)
   unless the caller passed `allowUnreadableSessions: true`. Selected ids that
   are referenced again are skipped as `referenced`.
2. **Per-object disk verification.** For each selected id the service validates
   the id pattern, re-enumerates the canonical object and alias files, reports
   `not_found` when nothing exists, computes the newest modification time, and
   skips objects modified within the grace window (`in_grace_period`). Only then
   does it unlink the files (setting mode `0600` best-effort first, ignoring
   `ENOENT` races) and remove now-empty shard/object directories.

`AttachmentCleanResult` contains `deletedIds`, `deletedFiles`, `freedBytes`,
`skipped`, and `errors`. `deletedIds` only includes ids whose files were all
removed without error; `freedBytes` counts each canonical inode once even when
hardlinked aliases are also removed. Skip reasons are `not_found`, `referenced`,
`in_grace_period`, and `invalid_id`.

See [UI specification](./ui-spec.md) for how the Session Manager page presents
scan results, grace-period controls, previews, and confirmation flows.
