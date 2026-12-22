# In-place Rollback

In-place rollback truncates a session's JSONL log back to a chosen ordinary
user message and removes the turns after it. The session keeps its id, header
identity, and file location; the log is rewritten atomically under the
persistence write lease. This document covers the rollback boundary model, the
whole-tree stop gate, the atomic v4 writer, cascade cleanup, search index
synchronization, and the client draft-restoration flow.

Related documents: [Architecture](./architecture.md) for task hub scheduling,
locking, and the HTTP error model; [Upgrade and cleanup](./upgrade-and-cleanup.md)
for shared tree helpers, archive deletion, and storage cleanup;
[Search and tools](./search-and-tools.md) for the search index hooks;
[UI specification](./ui-spec.md) for dialog presentation rules.

## Rollback model

A rollback is identified by `sessionId` and `cutSeq`, the sequence number of an
ordinary user-authored `user/message` event. The target session must be:

- stored on the JSONL backend (`UnsupportedBackendError` otherwise);
- present in persistence (`SessionNotFoundError`, HTTP 404);
- an ordinary root session: sessions with `origin` `subagent` or `side` are
  rejected with `RollbackUnsupportedSessionError`
  (`rollback_unsupported_session`, 400), and archived sessions must be
  restored before rolling back;
- not currently rolling back: a per-session in-progress set rejects overlaps
  with `RollbackInProgressError` (`rollback_in_progress`, 409).

Pre-v4 sessions are supported: the executor opens the session for write, which
lets the persistence backend migrate it to v4 under the exclusive write lease
before the physical rewrite. Inspection reports `requiresUpgradeToV4` so the
confirmation dialog can warn.

Two endpoints drive the feature:

| Endpoint | Purpose |
| --- | --- |
| `POST /api/session-manager/rollback/inspect` | Read-only pre-flight: resolve the boundary, classify subsessions, collect schedules and blockers, compute `planHash` |
| `POST /api/session-manager/rollback/execute` | Re-inspect, verify the plan, rewrite the log, delete post-boundary children, sync the search index |

Both accept `{ sessionId, cutSeq, messageId? }`. Execute additionally accepts
`expectedPlanHash` and `expectedEventCount` as drift guards. If the rollback
service is not mounted, both routes return `not_implemented` (HTTP 501).

## Target boundary resolution

`resolveRollbackBoundary()` (`src/server/rollback/boundary.ts`) is pure and
shared by inspection and the post-lock physical verification, so both compute
the exact same truncation point.

Validation:

- `cutSeq` must be a non-negative safe integer less than the event count;
- the event at `cutSeq` must be a `user/message` whose `data.source.kind` is
  `user`; otherwise `RollbackInvalidCutError` (`rollback_invalid_cut`, 400);
- when `messageId` is supplied it must equal the target event's `data.id`;
- mid-turn steering messages are rejected: a user message after `step/start`
  with `step > 1`, or a message queued in a `next-step`
  `agent/inbox/spliced` event before the cut, throws `rollback_invalid_cut`.

Inherited prefix support:

- A seeded session (`header.isSeeded === true`) locates its inherited boundary
  from the last `session/end-seed` event with `data.inherited === true`, or
  from the persistence `inheritedEventCount` hint. A seeded session with no
  marker and no hint is rejected with `RollbackInheritedPrefixError`
  (`rollback_inherited_prefix`, 400).
- When `cutSeq` is inside the inherited prefix (`cutSeq < inheritedEventCount`),
  `rewritesInheritedPrefix` is true. The rewrite must preserve the seeded
  invariant: unless this is a first-user-message reset, a new
  `session/end-seed { inherited: true }` marker is appended at
  `truncateBeforeSeq` (`appendsInheritedMarker`).

Truncation point (`truncateBeforeSeq`; events with `seq < truncateBeforeSeq`
are kept):

- The boundary normally anchors on the target turn's `turn/start`; if no
  `turn/start` precedes the message, it anchors on `cutSeq` itself.
- If the target message was inserted by a single-message `next-turn`
  `agent/inbox/spliced` event after the previous `turn/end` and outside the
  inherited prefix, truncation happens at that splice event.
- If the message is still queued for the next turn, truncation anchors on the
  turn and an `agent/inbox/spliced` event with `outcome: 'canceled'` and
  `removedCount: 1` is appended (`appendsCancelSplice`). If an inherited marker
  is also appended, the marker comes first so the cancel splice remains an own
  event of the session.
- Rolling back the first user message when no prior user message and no prior
  `turn/start` exist sets `isFirstUserMessageReset: true`,
  `truncateBeforeSeq: 0`, and `newIsSeeded: false`: the log becomes empty and
  the session is no longer seeded.

Derived metadata:

- `removedEvents = events.length - truncateBeforeSeq`;
- `removedTurns` counts removed `turn/start` events (at least 1);
- `removedMessages` counts removed user/assistant messages;
- `recalledText` joins the target message's text blocks with newlines;
- `messagePreview` collapses whitespace and truncates to 160 characters;
- `hasNonTextAttachments` is true when the target contains non-text content
  blocks.

`computeConfirmationLevel()` returns `L2` for a single-turn rollback
(`removedTurns === 1`) with no deleted subagent or side sessions, and `L1`
otherwise. `L1` requires the stronger confirmation countdown in the dialog.

## Inspection pre-flight

`RollbackService.inspect()` performs no disk or live-state mutation. It:

1. Detects the backend and locates the target snapshot; rejects missing,
   archived, subagent/side, and non-JSONL targets.
2. Reads raw header and events from the live session when resident, otherwise
   opens the artifact for read. It also captures the persistence
   `inheritedEventCount` hint.
3. Resolves the boundary as described above.
4. Builds the reverse parent tree from stored headers' `parentSession` field,
   measures directory sizes of reachable descendants, and classifies them.
5. Collects active schedule notices bound to the session (informational, not
   blocking).
6. Runs the whole-tree stop gate over the root, deleted subagents, preserved
   subagents, and deleted side sessions.
7. Computes a session revision and a SHA-256 `planHash` over the session id,
   revision, cut, truncation point, inherited-prefix flags, `newIsSeeded`,
   first-message reset, cancel-splice flag, and the sorted deleted subagent and
   side session ids.

### Subsession classification

`classifyRollbackSubsessions()` partitions descendants of the rolled-back root
using the root log plus the reverse tree:

- Only root events after the inherited prefix (`seq >= inheritedEventCount`)
  contribute. A `subagent/catalog` event names a subagent child; a
  `plugin:client-ui-sidechat/forked` event whose `sourceId` is the root names a
  side session.
- A direct subagent child is deleted when it is catalogued after
  `truncateBeforeSeq`, or when it is not catalogued before the cut and its
  `createdAt` is at or after the cut event's time. Otherwise it is preserved.
- A direct side session is deleted under the same rule using its fork event.
- Descendants of a deleted child are collected recursively into the same
  deleted group.
- Rewind/fork and other derived children are preserved independently
  (`preservedDerivedSessions`) and never cascade-deleted by rollback.
- Preserved subagents are reported in `preservedSubagents`; their own logs are
  not rolled back.

`RollbackInspectResult` includes boundary fields (`cutSeq`,
`truncateBeforeSeq`, `isFirstUserMessageReset`, `rewritesInheritedPrefix`,
`appendsInheritedMarker`, `appendsCancelSplice`), message preview and recall
fields, counts (`removedTurns`, `removedMessages`, `removedEvents`),
`requiresUpgradeToV4`, `confirmationLevel`, the four subsession groups,
`activeSchedules`, `blockers`, `canExecute`, and `planHash`.

## Full-tree stop gate

`checkStopGate()` (`src/server/core/stop-gate.ts`) is shared by rollback and
archive deletion. Rollback runs it over the root session and every inspected
subagent/side session (deleted and preserved), with the target root supplied as
a fallback source for subagent catalogs. Schedule activity is ignored here
because active schedules are reported as notices, not blockers.

Every running piece of work in the tree must stop before truncation because:

- the root log is about to be rewritten and its length reduced; a concurrent
  turn could append events after the truncation point or race the atomic
  rename;
- the persistence layer's exclusive write lease is per session, so sibling
  agents/subagents holding live handles must be released first;
- removed events may be referenced by background jobs, terminals, or other
  session activity;
- a live session that cannot be disposed through the tracker is an untracked
  hard blocker, not something the plugin may force-close.

Blockers use the shared `StopGateBlocker` vocabulary:

| Kind | Detection |
| --- | --- |
| `agent_running` | `agents.get(sessionId)` has `status === 'running'` |
| `job_running` | `jobs.list(sessionId)` contains a job owned by the session with status `running` or `stopping` |
| `terminal_running` | `terminalController.list(sessionId)` contains a terminal whose `state` is `running` |
| `session_activity` | The host's `workspace/session-activity` waterfall reports activity (turn, job, or other kinds); job items already reported by `job_running` are not duplicated, and `turn` is skipped when `agent_running` already covers it |
| `untracked_live_session` | The session is live in memory (resident session or agent) but no dispose capability is tracked for it |

Idle live sessions whose dispose capability is tracked are not blockers; they
are returned in `idleLiveSessions` so the caller can release them before
mutation. The stop gate also accepts a list of roots whose subagent catalogs
should be consulted as a fallback when the reverse parent tree cannot see a
child.

### Agent dispose tracker

`AgentDisposeTracker` (`src/server/core/agent-tracker.ts`) wraps the agent
registry's `create`, `resume`, and `createFromData` methods on the underlying
service object. Every returned handle with an `agent.id` and a `dispose`
function is recorded by id; an `agent/disposed` event removes it. The wrapper
preserves the call receiver and restores the original descriptors when the
plugin unloads.

`releaseIdleSessions(ctx, orderedLeafToRootIds)` releases idle live sessions:

1. Deduplicates ids and, for each live non-subagent root that is about to be
   disposed, calls `subagents.drainDescendants([agent])` so a live subagent
   tree closes through the host's normal path. `UNAUTHORIZED` from a root
   without an activation owner is ignored; other drain failures propagate.
2. Disposes tracked handles in leaf-to-root order and removes them from the
   tracker.
3. If a session is still live but has no tracked dispose capability, throws an
   explicit error asking the operator to restart `dsh web` once to release the
   resident handle.

## Atomic v4 JSONL / Zstd writer

`src/server/rollback/v4-jsonl-writer.ts` reads and rewrites v4 session logs
while preserving exact raw event lines.

### Reading

`readV4Jsonl(filePath)` reads the file, detects Zstd from the `.zstd` suffix or
the Zstandard magic bytes, and decompresses every complete frame. The stream
must contain no torn trailing frame and at least one frame. The decompressed
text is split into a header line plus event lines. The header must parse as a
JSON object with `type: 'session'`. Each event line must parse as a JSON object
with a non-empty string `type` and an integer `seq` that is contiguous from 0.

Zstandard framing matches the persistence backend:

- frame 1: checksummed header line (`headerLine + "\n"`);
- frame 2: checksummed events body (`eventLines.join("\n") + "\n"`) only when
  at least one event exists; a zero-event log has exactly one frame.

Uncompressed `.jsonl` mode writes plain UTF-8 lines. `rewriteHeaderLineIsSeeded`
updates only `isSeeded` in the header JSON, preserving every other field
(`version`, `id`, `createdAt`, `cwd`, `parentSession`, `origin`,
`delegationDepth`, `agentPreset`, and so on).

### Atomic rewrite

`atomicRewriteV4Jsonl(filePath, headerLine, eventLines, { isZstd })` performs:

1. Input validation: the header line and every event line must be single lines
   without CR/LF, and must parse as valid header/event records with contiguous
   sequence numbers.
2. Encoding selection: use the explicit `isZstd` option when provided,
   otherwise detect from the existing file.
3. Build the payload: one or two checksummed Zstandard frames, or plain JSONL
   text.
4. Write to a hidden sibling temp file `.rollback-<uuid>.tmp` opened with `wx`
   and mode `0600`; write the payload, `fsync` the temp file, and close it.
5. Read the temp file back from disk and verify it: complete frames, expected
   frame count (1 for zero events, 2 otherwise), header line equality, event
   count and contiguous sequence numbers, and the seeded invariant — a header
   with `isSeeded: true` must contain an inherited `session/end-seed` event,
   and a header with `isSeeded !== true` must not contain one.
6. Atomically `rename()` the temp file over the original, then best-effort
   `fsync` the parent directory (known unsupported directory-sync errno codes
   are ignored).
7. On any validation, write, sync, verification, or rename error, close and
   remove the temp file and leave the original untouched.

The rename replaces the inode, which invalidates the persistence backend's cold
log memo so the next open reads the new file.

## Execution pipeline

`RollbackService.execute()` runs under a per-session mutex and, when a task hub
is present, as domain `rollback`, kind `rollback_execute`, title `Roll back
session`, cancellable, holding a `fs:sessions` write lock. Progress stages are
`inspecting`, `releasing`, `rewriting`, and `cleaning_subsessions`.

1. **Temporary pre-step guard.** A `agent/pre-step` listener rejects steps for
   the root session and every child about to be deleted while the operation
   runs, preventing a concurrent turn from starting. The listener is removed in
   a `finally` block.
2. **Re-inspect.** The full inspection runs again under the guard. Any blocker
   throws `SessionActiveError` (`session_active`, 409).
3. **Plan verification.** If `expectedPlanHash` is supplied and differs from
   the current plan, or if `expectedEventCount` differs from `removedEvents`,
   execute throws `RollbackPlanStaleError` (`rollback_plan_stale`, 409).
4. **Release live handles.** Deleted children and the root are released through
   `AgentDisposeTracker.releaseIdleSessions()` in leaf-to-root order before the
   disk write lease is taken.
5. **Open for write.** `sessionPersistence.open(sessionId, 'write')` acquires
   the session write lease and upgrades a pre-v4 session to v4 if needed.
6. **Physical verification.** Under the lease, the executor re-reads the current
   artifact with `readV4Jsonl`, re-resolves the boundary against the physical
   events (using the handle's `inheritedEventCount` hint), and re-checks
   `expectedEventCount`. A mismatch throws `rollback_plan_stale`.
7. **Rewrite.** The header line is updated if `isSeeded` changes. For a
   first-user-message reset the event list becomes empty; otherwise it keeps
   raw lines before `truncateBeforeSeq`, appends a new inherited marker when
   required, and appends a cancel splice when required. `atomicRewriteV4Jsonl`
   rewrites the file, then the write handle is closed.
8. **Readback verification.** The executor opens the session for read through
   the persistence layer and checks `header.isSeeded` and, when an inherited
   marker was appended, `inheritedEventCount` against the plan. Mismatches or
   read failures are recorded as non-fatal `warnings`.
9. **Projection cleanup.** Projection-cache and auto-resume rows for the root
   session are removed; per-session settings rows are intentionally preserved.
10. **Blank checkpoint refresh.** For a first-user-message reset, a zero-event
    blank checkpoint is written directly to the projection cache (identity with
    `formatVersion: 4`, `isSeeded: false`, `inheritedEventCount: 0`, and a
    `sessionListMetadata` row whose value is `{ blank: true, lastPromptAt: null
    }`) instead of calling `agents.resume`, which would append a seed event.
11. **Cascade deletion.** Post-boundary subagent and side sessions are deleted
    leaf-to-root (see below).
12. **Search synchronization and hooks.** The root is reindexed, deleted
    children are removed from the index, and the shared session-deleted hook
    runs for actually deleted children.

`RollbackExecuteResult` contains `sessionId`, `cutSeq`, `truncateBeforeSeq`,
`isFirstUserMessageReset`, `upgradedToV4`, `removedEvents`, `removedTurns`,
`remainingEvents`, `recalledText`, `deletedSubagentIds`, `deletedSideSessionIds`,
`warnings`, and an optional `taskId`.

### Failure behavior

| Condition | Error code | HTTP |
| --- | --- | --- |
| Missing session | `session_not_found` | 404 |
| Subagent/side/archived target | `rollback_unsupported_session` | 400 |
| Non-JSONL backend or missing location | `unsupported_backend` | 400 |
| Bad cut, id mismatch, steering message | `rollback_invalid_cut` | 400 |
| Seeded session without inherited marker | `rollback_inherited_prefix` | 400 |
| Overlapping rollback on same session | `rollback_in_progress` | 409 |
| Stop-gate blockers at inspect/execute | `session_active` | 409 |
| Plan or event count drifted | `rollback_plan_stale` | 409 |

Non-fatal problems after the rewrite (readback mismatch, projection cleanup
failure, child deletion failure, search reindex/removal failure, hook failure)
are returned in `warnings`; the log rewrite is already committed, so the client
shows a warnings view and offers a reload.

## Cascade cleanup and search index synchronization

### Deleting post-boundary children

Deleted subagent and side ids are ordered leaf-to-root with the shared tree
helper. For each child:

1. `stat` the session; if present, require a JSONL location, acquire the write
   lease, remove the session directory recursively, and close the handle.
2. Detach the child from every workspace.
3. Clean the child's projection-cache, per-session settings, and auto-resume
   storage rows.

Any failure is appended to `warnings` and does not abort the remaining
cleanup. Children are reported as `deletedSubagentIds` or
`deletedSideSessionIds` only when removal succeeded (or when they were already
missing on disk). Preserved subagents and derived sessions are never touched.

### Search index synchronization

When the workspace search engine is mounted:

- the root session is reindexed with
  `reindexSession(sessionId, { priority: 'high', reason: 'rollback' })`;
- actually deleted child ids are removed with `removeSessions(ids)`.

Both calls are best-effort; failures become warnings. After deletion, the
shared `onSessionsDeleted` hook runs for actually deleted child ids, which
invalidates attachment and old-generation scan caches and removes per-session
search tool policies for those ids.

## Client-side flow

### Entry points and capability probe

`UserMessageRollbackAction` renders a compact rollback button in each user
message action row. It is hidden when:

- the rollback capability is unavailable (`GET /status` reports
  `capabilities.rollback !== true`);
- the session is a subagent or side session, or is archived;
- the message has no durable `seq`.

Messages inside an inherited prefix remain rollbackable in place. While the
session is running (or has pending submissions), the button renders disabled
with an explanatory tooltip.

`rollback-store.ts` owns the dialog state and a single cached capability probe
shared by every message row, so the host receives one status request instead of
one per row. `RollbackOverlay` subscribes to the store and mounts
`RollbackConfirmModal` from the `shell.overlay` slot.

### Confirmation and execution

On open, `RollbackConfirmModal` calls `POST /rollback/inspect` automatically and
renders the preview: recalled message text, removed turn/message/event counts,
confirmation level, inherited-prefix and upgrade notices, deleted/preserved
subsessions, active schedule notices, and hard blockers. Confirmation is
disabled while inspecting, while blockers exist, or while execution is in
flight. A stale-plan response shows a dedicated error banner with a recheck
action; rechecking re-inspects and re-arms the `L1` countdown because the plan
hash or recheck counter changes.

Execute sends `{ sessionId, cutSeq, messageId?, expectedPlanHash }`. A
`rollback_plan_stale` error sets the stale flag and shows the error; the dialog
then requires a fresh inspection. `L1` uses the longer confirmation countdown,
`L2` the lighter one (see [UI specification](./ui-spec.md)).

### Draft restoration and reload

On success, the client places the recalled text back into the session composer
and reloads the page so the host's truncated log is reloaded cleanly.
`draft-restore.ts` performs this synchronously:

1. It writes the localStorage key `dsh.conversation.<sessionId>`, merging into
   any existing value with `draft: { text: recalledText, references: [] }`,
   preserving `view`/`viewRequest` (defaulting them to null).
2. It points `dsh.sessions.current` at the same session unless it already does.
3. Only when both writes succeed does it call `window.location.reload()` on the
   same synchronous call stack.

The write and reload must not await: the reload has to observe the
already-written draft, and it must not race a pending connection reconnect
(which can trip stream protocol checks). If the storage write fails, the page
is not reloaded and the modal switches to a fallback result view showing the
recalled text for manual copying.

If execute returns any `warnings`, the modal does not auto-reload. It writes
the draft when possible and shows a warnings view with a reload button; clicking
the button writes the draft again (when the earlier write succeeded) and
reloads. The same result view is used when draft restoration fails.
