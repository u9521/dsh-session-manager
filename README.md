# dsh-session-manager

**Session Manager for DeepSeek Harness**

**English** | [简体中文](./README.zh.md)

`dsh-session-manager` is a plugin for DeepSeek Harness (DSH) that gives you one place to maintain local session storage and make past sessions searchable. It upgrades older session logs to the current format, reclaims disk space safely, rolls conversations back in place, and provides an opt-in workspace search index with read-only model search tools — backed by a bilingual Web UI, a unified background task center, and safe-by-default controls.

Repository: [u9521/dsh-session-manager](https://github.com/u9521/dsh-session-manager) · Package: `dsh-session-manager` · License: [MIT](./LICENSE)

## Feature overview

### 1. Session format upgrade

- Migrates stored JSONL sessions from older formats (v0–v3) to v4 in place.
- Processes child/subagent sessions before their parents; skips sessions currently in use; runs as a cancellable background job with live progress.
- Classifies per-session outcomes (upgraded, skipped in use, unsupported, corrupt, not found, already current, error) so failures are easy to diagnose.

### 2. Legacy generation cleanup

- Removes obsolete generation files left beside a session after it was upgraded.
- Deletes only canonical older-generation files; never touches the current v4 artifact or `session.lock`, and skips running, live, or non-current sessions.

### 3. Archived session management

- Inspects the impact of a permanent delete before it happens: cascading subagent/side descendants, rewind branches (each explicitly kept or deleted), bound schedule tasks, and running work through the stop gate.
- Permanently deletes archived sessions leaf-to-root under an exclusive lease, cleans confirmed schedule tasks and storage domains, releases live handles, and supports unarchiving sessions.
- Available from the Archive Cleanup tab and from the context menu of an archived session (**Unarchive session** / **Delete archived session permanently**).

### 4. Unreferenced attachment cleanup

- Scans the local content-addressed attachment store for images and files not referenced by any session.
- Protects recent objects with a grace period: 60 minutes by default, configurable up to 30 days.
- Shows image thumbnails and a full preview, revalidates selections at cleanup time, warns about unreadable session logs, and blocks cleanup while sessions are running.

### 5. In-place session rollback

- Rolls a conversation back to any user message by truncating the session log in place, then restores that message's text to the input box as a draft.
- Supports inherited prefixes in forked history, enforces a whole-tree stop gate (running work is never force-killed), rewrites v4 JSONL/Zstd atomically, upgrades older logs first, and cascade-deletes post-cut subagent/side sessions.
- Keeps earlier subagents and independent fork/rewind sessions; shows the exact removal scope and blockers before confirmation.

### 6. Workspace search index and model search tools

- Opt-in per workspace: enable, disable, rebuild, clear, or compact the full-text index from the Search & Index tab. Archived sessions are excluded from indexing and search.
- Schema v1 SQLite FTS5 index managed by a single writer in `worker_threads`, with Chinese word segmentation, title weighting, and optional tool-result indexing. Queries support AND, OR, `"exact phrases"`, `-exclude`, CJK text, code identifiers, and `field:value` filters.
- Six read-only model tools: `session_search`, `session_event_search`, `session_trace`, `session_event_trace`, `session_event_read`, and `cross_workspace_session_search`.
- Tools are off by default and governed by a three-layer policy (global → workspace → session). Cross-workspace search is disabled by default, and unindexed workspaces fall back to current-session history only.

### 7. Unified background task center

- Every long-running operation (format upgrade, legacy cleanup, attachment scan/clean, archive deletion, rollback, index tasks) runs through one task hub with shared/exclusive resource locks (`fs:sessions`, `fs:attachments`, `db:search`), FIFO fairness, live progress, and cancellation.
- Tracks task stages and outcomes, lets you jump to the owning tab or retry, and detects and retries degraded search workers.

## Requirements

- **DeepSeek Harness** `^0.3.0-rc.1`
- **Node.js** `^24.22.3 || >=26.13.1`
- **pnpm** — required both for building from source and because `dsh plugin --profile web add` forwards to pnpm internally. Enable it with `corepack enable`, or install it with `npm install -g pnpm` (see [pnpm installation](https://pnpm.io/installation)). The repository pins its pnpm version via `packageManager` in `package.json`.
- The JSONL persistence backend for format upgrade, legacy generation cleanup, archive deletion, and rollback

---

## Quick Install (Recommended / One-Line)

Install directly from the GitHub `dist` branch (pre-built by CI, no manual clone or compilation required):

```sh
dsh plugin --profile web add github:u9521/dsh-session-manager#dist
```

Verify that `dsh-session-manager` appears in the installed plugin list:

```sh
dsh plugin --profile web list
```

Then **restart web** (`dsh web`) and **hard-refresh** your browser (`Ctrl+Shift+R` / `Cmd+Shift+R`).

### Activation wiring

`dsh-session-manager` is a DSH bundle: `package.json` declares `dsh.bundle.patch` pointing at `cordis.patch.yml`. On activation, `cordis.patch.yml` performs the wiring automatically:

- disables the default `session-query-sqlite` plugin;
- inserts `session-manager-query` (`dsh-session-manager/query`), the workspace-scoped SQLite FTS5 query backend, with its index at `dshPath('state', 'session-manager', 'search.db')`;
- mounts `session-manager` (`dsh-session-manager`), which provides the HTTP routes, the `sessionSearchTools` service, and the Web UI contributions declared under `dsh.client`.

In short, the bundle replaces the default `session-query-sqlite` backend with `dsh-session-manager/query` and mounts the Session Manager host plugin.

---

## Update

### Remote install (`#dist`)

Pull the latest `dist` release with the plugin manager:

```sh
# update in place
dsh plugin --profile web update dsh-session-manager

# or re-add the dist branch
dsh plugin --profile web add github:u9521/dsh-session-manager#dist
```

Then **restart web** (`dsh web`) and **hard-refresh** your browser (`Ctrl+Shift+R` / `Cmd+Shift+R`).

### Local source install

When installed from a local checkout, the plugin is linked into the profile. Upgrading local sources only requires **pulling the latest commit and rebuilding** — no need to re-run `dsh plugin add`:

```sh
cd ~/.dsh/plugins/dsh-session-manager
git pull
pnpm run build
```

*(If dependencies changed, run `pnpm install` before building.)*

Then **restart web** (`dsh web`) and **hard-refresh** your browser (`Ctrl+Shift+R` / `Cmd+Shift+R`).

---

## Local Development & Manual Build

### Prerequisites

- **pnpm** — enable it with `corepack enable`, or install it with `npm install -g pnpm` (see [pnpm installation](https://pnpm.io/installation)). `dsh plugin --profile web add` forwards to pnpm internally, so it must be available either way.
- **Node.js** `^24.22.3 || >=26.13.1`, matching the DSH requirement.

### 1. Clone

Clone the repository into the recommended location:

```sh
git clone https://github.com/u9521/dsh-session-manager.git ~/.dsh/plugins/dsh-session-manager
cd ~/.dsh/plugins/dsh-session-manager
```

### 2. Build

The build output (`lib/`) is not committed to the source branch — build it yourself for local development:

```sh
pnpm install
pnpm run build
```

`pnpm run build` emits the host, query, query-worker, and client bundles into `lib/`. Verify the build with:

```sh
pnpm run test
```

### 3. Local Install

```sh
dsh plugin --profile web add ~/.dsh/plugins/dsh-session-manager
```

Alternatively, in the DSH Web UI open **Plugins → Add plugin** and choose the checkout directory (local directory installation links the checkout instead of copying it). The bundle loads the built `lib/` output, so rebuild after source changes.

Then **restart web** (`dsh web`) and **hard-refresh** your browser (`Ctrl+Shift+R` / `Cmd+Shift+R`).

---

## Quick start

Open Session Manager from these entry points:

- **Plugins page**: go to **Plugins → Installed → Session Manager**. Session Manager opens as an embedded configuration view in its plugin settings page, so the plugin no longer occupies sidebar space; the page shows the short one-line description declared by `meta.detail` (`docs/DETAIL.md` / `docs/DETAIL.zh.md`) instead of the full README.
- **Workspace context menu**: choose **Search sessions in this workspace** to jump directly to the plugin settings page and focus the Search & Index tab for that workspace.
- **Session context menu**: archived sessions expose **Unarchive session** and **Delete archived session permanently**.
- **Message actions**: each user message has a **Roll back** button that opens the rollback preview; it is disabled while the session is running.
- **Session panel**: the **Model session search** section edits per-session tool overrides unless an external plugin has taken over the panel host.

The configuration view has five tabs — Format Upgrade, Legacy Cleanup, Search & Index, Archive Cleanup, and Attachment Cleanup — plus a shared background task strip.

### Safe defaults

- **Workspace search indexing is off by default.** Enable it per workspace under Search & Index → Workspace Index Management. Nothing is indexed until you opt a workspace in.
- **Model search tools are off by default.** The global switch must be turned on, and exposure then resolves through the three-layer policy (global → workspace → session). Cross-workspace search is off by default; unindexed workspaces only expose current-session history tools when allowed.
- **Archived sessions are excluded from indexing and search** by default; they can be inspected, unarchived, or permanently deleted explicitly.
- **Attachment cleanup protects recent objects for 60 minutes by default** (configurable up to 30 days). Cleanup is blocked while sessions are running, and unreadable session logs require explicit acknowledgement.
- **Destructive actions require confirmation.** Rollback never force-kills running work, and rolling back conversation context does not revert local workspace file edits.

## Integration for external plugins

Session Manager stays loosely coupled with other DSH plugins:

- **`ctx.sessionSearchTools`** — an optional Cordis service provided by the host half. External plugins can read and update global, workspace, and session tool policies, resolve the effective policy, listen for policy changes, and clean up session policies. It is resolved through Cordis, so integrating plugins do not need to import this package directly.
- **`registerExternalPanelHost(id)`** — any external plugin can take over the per-session search-tool controls by calling `ctx.sessionSearchTools.registerExternalPanelHost(id)`. It returns an idempotent unregister function. While at least one host is registered, Session Manager hides its own standalone per-session panel slot and reports the linked state to clients, so external plugins can own that UI without duplicate panels.

See [docs/search-and-tools.md](./docs/search-and-tools.md) for the full service contract, policy resolution rules, and integration flow.

## Development and verification

```bash
pnpm run build        # Build the host, query, query-worker, and client bundles into lib/
pnpm run lint         # ESLint, type-check (build check), test type-check, and formatting check
pnpm run test         # Run both Node and client test suites
pnpm run test:node    # Node test runner (test/**/*.test.ts)
pnpm run test:client  # Vitest client tests
pnpm run check        # Type-check only; emits and bundles nothing
pnpm run fmt          # Format sources, configs, and locales with Prettier
```

## Design documents

The design is split by module (documents are in English):

- [Architecture](./docs/architecture.md) — package layout, host/client halves, shared services, task hub, and data flow.
- [Upgrade and cleanup](./docs/upgrade-and-cleanup.md) — session format upgrade and cleanup pipelines: legacy generations, archived sessions, and unreferenced attachments.
- [Rollback](./docs/rollback.md) — in-place session rollback: boundaries, safety gates, atomic writes, and draft restore.
- [Search and tools](./docs/search-and-tools.md) — workspace search index, FTS5 worker, model tools, policy governance, and external plugin integration.
- [UI spec](./docs/ui-spec.md) — Web UI layout, components, and interaction specification.

---

## Uninstall

Whether installed from the `dist` branch or linked from local sources, uninstall with:

```sh
dsh plugin --profile web remove dsh-session-manager
```

Restart web and hard-refresh your browser afterwards. If local sources are no longer needed, delete the cloned directory:

```sh
rm -rf ~/.dsh/plugins/dsh-session-manager
```

---

## License

[MIT](./LICENSE)
