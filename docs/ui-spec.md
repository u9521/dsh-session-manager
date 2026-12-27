# UI Specification

This document is the design and interaction baseline for the Session Manager
client (`src/client/**`). It describes the visual system, danger-level
confirmation patterns, shared UI primitives, extension points, page structure,
and the bilingual copy contract. The implementation is the source of truth;
this specification is kept aligned with it.

Related documents:

- [Architecture](./architecture.md) — entry points, build isolation, task hub,
  and HTTP API.
- [Search and tools](./search-and-tools.md) — workspace search engine, query
  pipeline, model tools, and tool policy.
- [Upgrade and cleanup](./upgrade-and-cleanup.md) — format upgrade, legacy
  generation cleanup, archive deletion/unarchive, and attachment cleanup.
- [In-place rollback](./rollback.md) — rollback semantics, stop gate, and
  atomic rewriting.

## 1. Design principles and styling constraints

### 1.1 Visual and interaction principles

| Dimension | Basis | Constraints |
| --- | --- | --- |
| Visual tone | Host plugin management page + Linear | Host semantic CSS tokens only; secondary information recedes; no nested boxed cards; `0.5px` hairline borders; semantic color only for state; 16px monochrome `currentColor` icons |
| Lists and batch interaction | IBM Carbon | Column-aligned row lists (not fully bordered tables); a fixed `BatchBar` above the list when rows are selected; tri-state select-all checkbox; default sort by size descending |
| Dialogs, feedback, and copy | Vercel Geist | Verb-object titles, explicit cause and next step, determinate progress bars, cancellable long tasks, empty states that explain why and what to do next, and specific action verbs instead of generic confirm/cancel labels |
| Zero external UI libraries | DSH plugin rules | No third-party component library and no value imports from host UI packages; all primitives live in `src/client/ui/` |

### 1.2 Host CSS tokens and theme support

Styles must never contain literal colors (`#hex`, `rgb(`, `rgba(`, `hsl(`).
Only host tokens (`--dsw-*`, `--ds-*`, `--dsh-*`), `transparent`,
`currentColor`, and `color-mix(in srgb, var(--dsw-*) X%, transparent)` are
allowed. This keeps the plugin consistent with the host's light and dark
themes without theme-specific code.

| Category | Host token | Role |
| --- | --- | --- |
| Surfaces | `--dsw-alias-bg-base` | Page canvas and list container background |
| Surfaces | `--dsw-alias-bg-layer-1` | Metric strip, task cards, empty states, list headers, drawers, inputs |
| Surfaces | `--dsw-alias-bg-layer-2` | Modal dialog body, `BatchBar`, static `FilterChip` background |
| Surfaces | `--dsw-alias-bg-layer-3` | Active `Tabs` indicator |
| Surfaces | `--dsw-alias-bg-module-platform` | `Tabs` track, progress track, `neutral` badge background |
| Surfaces | `--dsw-alias-bg-multi-select` | Selected list-row background (always paired with a checkbox) |
| Surfaces | `--dsw-alias-bg-skeleton` | Skeleton pulse fill |
| Surfaces | `--dsw-alias-bg-mask-1` | Modal backdrop |
| Text | `--dsw-alias-label-primary` | Titles, row titles, key values |
| Text | `--dsw-alias-label-secondary` | Subtitles, body copy, secondary and ghost button text |
| Text | `--dsw-alias-label-tertiary` | Column headers, hints, timestamps, empty-state descriptions, paths |
| Text | `--dsw-alias-label-primary-foreground` | Text on primary buttons and solid L1 danger buttons |
| Borders | `--dsw-alias-border-l3` | Standard hairline: list shell, row dividers, metric strip, banners |
| Borders | `--dsw-alias-border-l4` | Interactive hairline: secondary buttons, inputs, checkboxes, `BatchBar`, outline badges |
| State | `--dsw-alias-state-business-primary` | Progress fill, active dot, info icon, default focus ring |
| State | `--dsw-alias-state-error-primary` | Solid danger buttons (L1/L2 confirmations), `danger-outline` action buttons, error icon, irreversible strip |
| State | `--dsw-alias-state-warn-primary` | Warning dot and warning banner icon |
| State | `--dsw-alias-state-warn-label` | Warning badge text, mixed with `--dsw-alias-label-primary` for contrast |
| State | `--dsw-alias-state-success-primary` | Success banner icon and completed dots |
| Interaction | `--dsw-alias-button-primary-fill` / `-hover` | Primary button background |
| Interaction | `--dsw-alias-button-ghost-active-fill` / `-border` | Active `FilterChip` background and border |
| Interaction | `--dsw-alias-interactive-bg-hover` / `-active` | Row, secondary/ghost button, and icon-button hover/press |
| Interaction | `--dsw-alias-interactive-bg-hover-danger` | Error banner and irreversible strip background |
| Toast | `--dsw-alias-toast-bg` / `-label` / `-action` | Host toast styling; toasts are rendered by the host |

Geometry, motion, and layering tokens:

| Category | Host token | Usage |
| --- | --- | --- |
| Radius | `--dsw-radius-xs` / `sm` / `md` / `lg` / `panel` | Checkbox / small button / medium button and input / containers and banners / modal dialog |
| Fonts | `--dsw-font-family`, `--ds-font-family-code` | Body text inherits the host sans stack; session ids, filenames, and paths use the code stack |
| Motion | `--ds-ease-in-out`, `--ds-transition-duration`, `-fast` | Standard easing; modal enter and short control transitions |
| Focus ring | `--dsw-focus-ring-width`, `--dsw-focus-ring-color` | `outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary))` |
| Elevation | `--dsw-elevation-prominent`, `--dsw-mask-blur` | Modal dialog elevation and backdrop blur |
| Scrollbars | `--dsh-scrollbar-thumb`, `--dsh-scrollbar-thumb-hover` | Local scroll containers rebind to `--dsw-alias-scrollbar-bg-l2` and `-hover-l2` |

Contrast rule: on the host dark theme the error color is a bright red and white
text on it does not reach WCAG AA. Solid L1 danger buttons therefore use
`--dsw-alias-label-primary-foreground` (white in light theme, near-black in
dark theme), never `--dsw-alias-label-on-color`.

### 1.3 Typography, spacing, and control sizes

Font sizes are a closed set: `12px`, `13px`, `14px`, `16px`, and `20px`; font
weights are `400` and `500`.

| Level | Size / line height / weight | Typical elements |
| --- | --- | --- |
| Page title | `20px / 28px / 500` | Page header `h1` |
| Section and dialog title | `16px / 24px / 500` | Section `h2`, metric values, modal titles |
| Main content | `14px / 20px` (dialog descriptions `14px / 22px`) | Row titles, empty-state titles, modal descriptions |
| Secondary content | `13px / 20px` | Page subtitle, global summary, `Tabs`, `Button--md`, inputs, `Banner`, secondary rows |
| Supporting labels | `12px / 18px` | `Badge`, `FilterChip`, `Button--sm`, column headers, timestamps, hints, irreversible strip |

All counts, version labels, byte sizes, durations, percentages, and countdowns
use `font-variant-numeric: tabular-nums` (`.dsm-num`). Main list rows use
`14px / 20px` text with a minimum row height of `40px`; secondary rows (legacy
file details, search event hits) use `13px / 20px` with a minimum height of
`32px`.

Layout spacing primarily uses `0, 2, 4, 6, 8, 12, 16, 20, 24, 32, 40, 48` px;
component-internal exceptions are `1px` vertical padding on `Badge` and `10px`
padding in rollback preview fields. Adjacent gaps have a single owner (usually
the parent `gap`) and do not stack margins. Control heights: `24px` (`FilterChip`), `28px` (`Button--sm`,
`IconButton`, small inputs, selects), `32px` (`Button--md`, `Tabs`, default
inputs, table headers, secondary rows), and `40px` (main list rows,
`BatchBar`, large inputs).

### 1.4 Layout and responsiveness

| Property | Value |
| --- | --- |
| Content max width | `max-width: 960px`, centered (standalone); `max-width: none` when embedded |
| Horizontal inset | `clamp(24px, 4vw, 48px)`; `20px` below `768px` (standalone); `0` when embedded |
| Top inset | `calc(28px + var(--dsh-frame-top-clearance, 0px))`; `20px` plus clearance below `768px` (standalone); `0` when embedded |
| Vertical rhythm | Container `gap: 24px` (`20px` when embedded); sections `gap: 32px`; section internals `gap: 16px` |
| Page header | Title (`20/28/500`), subtitle (`13/20`), one-line global summary (`Total footprint`, `Reclaimable`, running task or idle), backend badge, version badge, `Refresh` button; embedded mode hides the title and subtitle |
| Tabs | Five tabs in rendered order: `upgrade`, `oldGenerations`, `archive`, `attachments`, `search` |
| Breakpoint | Single `@media (max-width: 767px)` breakpoint |
| Embedded mode | Mounted in `plugins.bundle.config` inside the host Plugin Manager settings tab: the outer page owns scrolling (no second scrollbar), the view drops its own max-width, insets, and background, the duplicate title and subtitle are hidden, and `meta.detail` (`README.md` / `README.zh.md`) is rendered in the host's separate details tab |

Below `768px`: the metric strip folds into a 2×2 grid; list rows drop version
and time columns (archive rows keep their 104px action column); the search query row
stacks vertically; syntax-help and rewind grids become one column; the tool
exposure summary becomes two columns; search inputs go full width. Under
`@media (pointer: coarse)` inputs keep a `16px` font size to prevent mobile
zoom. Under `prefers-reduced-motion: reduce`, animations and transitions are
disabled.

### 1.5 Engineering and host-boundary constraints

- **No direct host runtime imports.** The browser bundle may use the shell's
  frozen platform modules (`react`, `react/jsx-runtime`, `react-dom`,
  `react-dom/client`, `@deepseek-ai/cordis`, `zod`,
  `@tanstack/react-virtual`, `@deepseek-ai/dsh-client-store`) and any
  `dsh.client.external` entries. Any other `@deepseek-ai/*` import must be
  type-only. The `dsh-client-bundle-purity` build plugin fails the build on a
  cross-plugin value import; cross-plugin collaboration goes through Cordis
  services on `ctx`.
- **No host primitive value imports.** Components and icons are implemented in
  `src/client/ui/`; the client does not import UI components or icons from host
  primitive packages at runtime.
- **Portals.** Dialogs mount through the host document portal supplied by
  `useDocumentPortal()` (via `PortalProvider`); direct `createPortal` calls to
  `document.body` are not used. `Modal` falls back to in-place rendering when
  no portal is supplied.
- **Single stylesheet.** Component style strings are aggregated in
  `src/client/ui/styles.ts` and injected once as
  `<style data-plugin="dsh-session-manager">` inside `ctx.effect`, with
  removal on plugin unload. Classes use the `dsm-` prefix; the host's
  experimental style isolation flag is not enabled.
- **Hover and focus.** All `:hover` rules are wrapped in
  `@media (hover: hover)`. Focus rings follow `--dsw-focus-ring-width` and
  `--dsw-focus-ring-color`. Local scroll containers rebind only
  `--dsh-scrollbar-thumb*`.
- **Hidden attribute.** A global `[hidden] { display: none !important; }` rule
  ensures author `display` values cannot override the hidden attribute.
- **Virtual lists.** `VirtualList` switches to `@tanstack/react-virtual` above
  `VIRTUAL_LIST_THRESHOLD = 200` items and keeps the same markup contract for
  shorter lists.

## 2. Danger level hierarchy (L1–L3)

Destructive or potentially disruptive operations are classified into three
levels. Levels are assigned by the calling feature, not by the button color
alone.

### 2.1 L1 — high-risk, irreversible, cascade or destructive rewrite

**Criteria:** irreversible and either affects multiple targets or rewrites
data in place with cascade impact.

**Examples:** batch archive deletion (more than one session); single archive
deletion with cascade subagents, side sessions, rewind branches, or linked
schedule tasks; rollback that removes more than one turn or deletes subagent or
side sessions.

**Pattern (`ConfirmDialog` with `level="L1"`):**

- Verb-object title with a warning-triangle icon.
- Scope summary and cascade inventory rendered inside the dialog (for archive
  deletion: cascade list, rewind keep/delete decisions, required and optional
  schedule task checkboxes, blockers; for rollback: message preview, removal
  stats, affected subagents/side sessions, preserved sessions, active
  schedules).
- Bottom irreversible strip (`role="note"`) stating that the action cannot be
  undone.
- **Countdown:** five seconds by default (`countdownSeconds={5}`). The confirm
  button is disabled and `aria-disabled="true"` while the countdown runs, shows
  the remaining seconds, and renders a bottom progress bar. The countdown
  resets when the dialog opens, when the user re-inspects/re-checks, or when the
  scope changes (for example a rewind decision or schedule checkbox changes).
  When it reaches zero, a one-time `aria-live="polite"` announcement reports
  that confirmation is ready.
- **Explicit confirmation:** L1 does not rely on the countdown alone. Required
  decisions must be made (a keep/delete choice for every rewind branch; every
  required schedule task must be checked), blockers must be resolved, and
  rollback re-validates the inspected plan hash. The destructive action stays
  disabled until both the countdown and all explicit requirements are satisfied.
  The current dialogs do not ask the user to type a free-text confirmation
  phrase.
- Default initial focus is on the cancel/keep button. Closing is blocked while
  execution is in flight. The confirm button uses the solid danger variant with
  `--dsw-alias-label-primary-foreground`.

### 2.2 L2 — standard modal confirmation

**Criteria:** irreversible but scope-bounded with no external cascade.

**Examples:** single archived session deletion with no cascade or dependencies;
legacy generation cleanup; unreferenced attachment cleanup; single-turn
rollback with no deleted subagents or side sessions.

**Pattern (`ConfirmDialog` with `level="L2"`):**

- Standard modal confirmation with a verb-object title, exact counts and byte
  facts, and a safety-boundary statement (for example which files are never
  touched, or that no subagents/schedules are affected).
- Cancel and specific-verb danger buttons; no countdown.
- Attachment cleanup adds an explicit acknowledgment checkbox when unreadable
  sessions were encountered; the confirm action is disabled until it is checked.
- Rollback in L2 still renders the irreversible strip inside the dialog body.

### 2.3 L3 — inline or lightweight action

**Criteria:** idempotent or repeatable and does not destroy existing data.

**Examples:** format upgrade (migrates to the current v4 JSONL format while
retaining legacy generations); unarchive (removes only the archive marker);
workspace index enable/disable/rebuild/clear/cancel/compact and all batch index
actions; model tool policy toggles and per-session cross-workspace override.

**Pattern:** no confirmation modal. The action runs immediately with a
determinate progress card where long-running, and reports success through the
host toast (`ctx.contextMenus.notify`) with a past-tense message. Partial
failures keep an in-place error `Banner` and send a partial-failure toast. Index
disable requests carry `clearIndex: true` so disabling also clears indexed data.

### 2.4 Danger-level assignment by operation

| Operation | Level | Confirmation pattern |
| --- | --- | --- |
| Format upgrade (to v4) | L3 | Direct action with progress card and per-session outcomes |
| Legacy generation cleanup | L2 | Standard modal with file/session counts, bytes freed, and safety boundary |
| Archive delete — batch | L1 | Cascade inventory, countdown, explicit confirmations, irreversible strip |
| Archive delete — single, no cascade/deps | L2 | Standard modal with facts and safety boundary |
| Archive delete — single, with cascade/deps | L1 | Cascade inventory, countdown, explicit confirmations, irreversible strip |
| Unarchive (single or batch) | L3 | Direct action with toast feedback and host session-list refresh |
| Unreferenced attachment cleanup | L2 | Standard modal with counts, bytes, irreversible text, and unreadable-session acknowledgment |
| In-place rollback — single clean turn | L2 | Standard modal with preview, stats, irreversible strip, and plan-hash check |
| In-place rollback — multiple turns or cascaded deletion | L1 | Cascade inventory, countdown, irreversible strip, plan-hash check |
| Workspace index enable/disable/rebuild/clear/cancel/compact | L3 | Direct action with progress card, toast, and in-place error banner |
| Workspace index batch actions | L3 | Direct action; partial failures summarized in a banner and partial-failure toast |
| Model search tool policy changes | L3 | Immediate save with saving badge and save-error banner |
| Per-session cross-workspace override | L3 | Immediate save; error banner on failure |

### 2.5 Format version and attachment grace period

- Format upgrade migrates older JSONL sessions in place to **v4**. The UI shows
  the target version from the scan (`storedVersion -> targetVersion`, for
  example `v3 -> v4`) and describes the migration in terms of the target
  version. Rollback of an older-format session shows a notice that the session
  is upgraded to v4 automatically before truncation.
- Attachment cleanup uses a **60-minute default grace period**
  (`DEFAULT_GRACE_MINUTES = 60` on both client and server; server maximum
  43,200 minutes). The grace-period chips are `0` (no grace period), `15`
  minutes, `60` (1 hour, default), `1440` (24 hours), and `10080` (7 days).
  Attachments modified within the grace window are listed in a separate
  protected section, are read-only, and are skipped during cleanup; shortening
  the grace period and rescanning makes them eligible.

## 3. UI primitive inventory (`src/client/ui/`)

All shared primitives are implemented locally with the `dsm-` class prefix.
Toast rendering is intentionally delegated to the host
`ctx.contextMenus.notify`; the client has no local toast component module.

### 3.1 Primitives

| Module | Exports and behavior |
| --- | --- |
| `Badge.tsx` | `Badge` with variants `neutral`, `outline`, `info`, `warn`, `danger`, `success`; optional `dot` renders `StateDot` (`active`, `warn`, `success`, `danger`). The dot is `aria-hidden`; meaning always comes from text |
| `Banner.tsx` | `Banner` with variants `info`, `warn`, `error`, `success`; props `title`, `description`, `actions`, `children`, `icon`, `className`. `error` uses `role="alert"`; other variants use `role="status"`. Icon box height matches the first title line |
| `BatchBar.tsx` | Batch toolbar rendered only when `selectedCount > 0`. Shows a tri-state `Checkbox`, selection summary, invert button, and `actions` slot; `role="region"` with `aria-label`; supports `disabled` |
| `Button.tsx` | `forwardRef` button with variants `primary`, `secondary`, `ghost`, `danger`, `danger-outline`; sizes `sm` (28px) and `md` (32px); optional 16px icon; `loading` forces disabled and sets `aria-busy`; `countdownProgress` renders a 2px bottom countdown bar; disabled clicks are blocked |
| `Checkbox.tsx` | Native `<input type="checkbox">` plus visual check/dash layers; `checked`, `indeterminate`, `disabled`, `onChange`, required `ariaLabel`, optional `stopPropagation`. Mirrors `indeterminate` to the DOM and sets `aria-checked="mixed"` |
| `ConfirmDialog.tsx` | Confirmation dialog built on `Modal`; `level: 'L1' \| 'L2'`, `countdownSeconds` (L1 default 5), `countdownLabel`, `countdownResetKey`, `countdownReadyAnnouncement`, `irreversibleText`, `confirmDisabled`, `busy`, `extraFooterActions`, `maxWidth`. L1 adds warning icon, countdown, progress bar, irreversible strip, one-time live announcement, and cancel initial focus |
| `EmptyState.tsx` | Centered zero-state with optional decorative icon, `title` (`h3`), `description`, and `action` slot |
| `FilterChip.tsx` | Toggle chip (`aria-pressed`, `active`, `onClick`, `disabled`). With `onRemove`, renders a removable chip with independently focusable trigger and remove buttons plus `removeLabel` |
| `IconButton.tsx` | `forwardRef` 28×28 square icon button with required `aria-label`, optional `danger` palette |
| `Icons.tsx` | Inline 16px monochrome SVG icons: `IconRefresh`, `IconTrash`, `IconWarningTriangle`, `IconWarning`, `IconInfo`, `IconClose`, `IconCheck`, `IconCheckCircle`, `IconChevronDown`, `IconChevronUp`, `IconSearch`, `IconArchive`, `IconUnarchive`, `IconRollback` |
| `ListRow.tsx` | `ListShell`, `ListHeader` (`aria-hidden`), `ListRow`, `SubRow`, `ListDrawer`, `VirtualList`, and `isInteractiveRowClick`. `ListRow` is a non-button container whose click calls `onToggle` only outside interactive descendants and active text selections; variants `upgrade`, `oldgen`, `archive`, `attachments`, `search`; selection uses `data-selected` and `data-disabled`. `ListDrawer` supports `open`, `keepMounted`, `footer`. `VirtualList` uses a plain `<ul>` at or below 200 items and `@tanstack/react-virtual` with dynamic measurement above 200 |
| `MetricsStrip.tsx` | Grid of metric cells (`label`, `value`, `hint`, `tone`: `default`, `warn`, `danger`, `success`); 4 columns by default, 3 when three items are supplied; numeric values use `tabular-nums` |
| `Modal.tsx` | Single dialog/lightbox implementation. Props include `open`, `onClose`, `title`, `titleIcon`, `closeLabel`, `children`, `footer`, `maxWidth`, `zIndex`, `variant: 'dialog' \| 'lightbox'`, `dismissible`, `initialFocusRef`, `useDocumentPortal`, `onKeyDownCapture`. Traps Tab/Shift+Tab focus, closes on Escape and mask click when dismissible, restores focus to the previously focused element, sets `role="dialog"`, `aria-modal="true"`, and `aria-labelledby` (when a title is provided) |
| `PortalContext.tsx` | `PortalProvider` supplies the host `useDocumentPortal` component to nested modals; `useDocumentPortalComponent()` reads it. Without a host portal, modals render in place |
| `ProgressBar.tsx` | `ProgressBar` (`value`, `total`, `ariaLabel`, `status`, `indeterminate`) clamps values, uses `aria-valuemax >= 1`, and omits `aria-valuenow` when indeterminate or when the total is unknown. `TaskCard` combines state dot, title, badges, progress text, current item, optional cancel button (enabled only while running), and extra actions |
| `SearchInput.tsx` | Search input with leading icon and optional clear button when a value exists; sizes `sm` (28px), `md` (32px), `lg` (40px); `type="search"`; 16px font under coarse pointers |
| `SectionHeader.tsx` | Section heading row with `title`, optional `titleId` for `aria-labelledby`, `description`, and right-aligned `actions` |
| `Skeleton.tsx` | `SkeletonList` mirrors list column layouts for variants `upgrade`, `oldgen`, `archive`, `attachments`, `search`, `secondary`; `SkeletonMetrics` mirrors 3/4-column metric grids; both expose `aria-busy="true"` with a label |
| `SortSelect.tsx` | Native `<select>` wrapper with localizable options and required `ariaLabel` |
| `Tabs.tsx` | Accessible tab list with roving tabindex, `role="tablist"`/`role="tab"`, `aria-selected`, `aria-controls`, and ArrowLeft, ArrowRight, Home, and End keyboard navigation |

`src/client/ui/z-index.ts` centralizes stacking layers; `src/client/ui/styles.ts`
aggregates the component styles into the single injected stylesheet.

### 3.2 z-index layering

| Constant | Value | Used by |
| --- | --- | --- |
| `Z_INDEX.MODAL` | `1000` | Default `Modal` root (L1/L2 confirmations and rollback result/fallback dialogs) |
| `Z_INDEX.LIGHTBOX` | `1100` | Attachment image lightbox (`Modal variant="lightbox"`) |
| `Z_INDEX.TOAST` | `1200` | Reserved for host toast notifications (`ctx.contextMenus.notify`), above modals and lightboxes; the plugin renders no toast container of its own |

### 3.3 Focus trap and keyboard accessibility

- **`Modal`:** on open, focus moves to `initialFocusRef` when supplied, else the
  first focusable element, else the dialog itself. A document-level key handler
  (plus a React handler when rendered in place, deduplicated by event identity)
  closes on Escape when dismissible and wraps Tab/Shift+Tab across focusable
  descendants, skipping elements inside `[hidden]` and elements with
  `aria-hidden="true"`. On close or unmount, focus returns to the previously
  focused element.
- **`ConfirmDialog`:** initial focus is the cancel/keep button; while the L1
  countdown or `confirmDisabled`/`busy` is active, the confirm button is disabled
  and ignores Enter/click. The ready announcement is written once into an
  `aria-live="polite"` region.
- **`ListRow`:** the row itself is a non-focusable container. Keyboard and
  assistive-technology selection is provided by the nested `Checkbox` (native
  input with `aria-label`) and by the row's action buttons/icon buttons. Row
  clicks on interactive descendants (inputs, buttons, links, labels, selects,
  textareas, ARIA buttons/checkboxes/links) or during text selection are
  ignored by `isInteractiveRowClick`.
- **`Tabs`:** only the selected tab is in the Tab order; arrow keys, Home, and
  End move selection and focus together.
- **`FilterChip`:** removable chips expose separate focusable trigger and
  remove buttons so each action has its own label.
- **`TaskCard`:** the cancel button is disabled when the task is not running or
  is cancelling; progress exposes `role="progressbar"` with `aria-label`.
- **Search keyboard shortcuts:** `/` focuses the search input outside text
  inputs/selects; Escape clears the query when non-empty or blurs when empty;
  Backspace at the start of an empty query removes the last active filter chip.

## 4. Extension points and views

The client targets DSH `^0.4.0-rc.1`. `src/client/index.ts` installs
contributions through fiber-owned `ctx.effect`, `ctx.slots.inject`, and
`ctx.inject` child scopes so unloading the plugin (or losing an injected host
service) removes styles, slot entries, menus, and dictionaries.
The client registers no `main` slot and no `sidebar.panellist` entry; the
embedded configuration view is contributed through `plugins.bundle.config`
instead.

### 4.1 Slot and overlay contributions

| Slot | Key / id | Order | Component | Purpose |
| --- | --- | --- | --- | --- |
| `plugins.bundle.config` | key `dsh-session-manager` (`PLUGIN_ID`) | — | `SessionManagerBundleConfig` (wraps `SessionManagerPage` with `embedded: true`) | Embedded configuration view on the Session Manager plugin settings page; receives locale namespace `sessionManager`, the persisted UI store, and injected `refreshHostSessions`, `navigationStore`, `openHostSession`, `notify` |
| `shell.overlay` | id `session-manager.delete-dialog` | — | `ArchiveDeleteOverlay` | Hosts the shared archive-delete dialog (`deleteStore`, `refreshHostSessions`, `notify`) |
| `shell.overlay` | id `session-manager.rollback-dialog` | — | `RollbackOverlay` | Hosts the rollback confirmation dialog (`rollbackStore`) |
| `conversation.session.panel.section` | id `session-manager.search-tools` | `120` | `SessionToolPanelSection` | Standalone per-session cross-workspace search override; hidden while an external panel host is linked |
| `conversation.chat.user-actions` | id `session-manager.rollback-action` | `20` | `UserMessageRollbackAction` | In-place rollback button on user messages (`rollbackStore`) |

There is no `SessionManagerIcon.tsx` and no sidebar launcher: the plugin takes
no sidebar space and is opened from **Plugins → Installed → Session Manager**.
The `plugins.bundle.config` entry is keyed by the package name
`dsh-session-manager`, so the host Plugin Manager renders it on that bundle's
settings page. The embedded root renders
`<main class="dsm-page dsm-page--embedded" data-dsm-settings-root>`.

**Embedded layout adaptation.** Inside `plugins.bundle.config` the host Plugin
Manager detail page already owns the scroll container and displays the package
title. The embedded view therefore:

- disables its own full-height scroll container (`.dsm-scroll` becomes
  `overflow: visible` with no padding) so there is no second scrollbar, and
  drops its max-width, page insets, and background so it sits inside the host
  Plugin Manager column;
- hides the duplicate page title (`panel.title`) and subtitle while keeping the
  summary, actions, and task center;
- relies on the host's standard `meta.detail` mechanism (`locale/en.json` and
  `locale/zh.json` point at `README.md` and `README.zh.md`) to show the full
  localized README in the Plugin Manager's separate details tab; no CSS hides
  the host's detail document.

The client also registers its dictionaries with `ctx.locale.register(NS,
{ zh, en })` and injects the aggregated stylesheet with
`style.dataset.plugin = 'dsh-session-manager'`.

### 4.2 Context menus

| Target | Menu id | Order | Items |
| --- | --- | --- | --- |
| `session` | `sessionManager.deleteArchived` | `700` | Shown only for archived sessions. `unarchiveArchived` (separator before, after content) calls the unarchive API, notifies success/failure/skipped counts through `contextMenus.notify`, and refreshes the host session list. `deleteArchived` (danger, `failureLabel`) opens the shared delete dialog for the single session and notifies the deleted count and freed bytes on completion |
| `workspace` | `sessionManager.workspaceSearch` | `280` | `workspaceSearch` (separator before) requests navigation to the `search` tab with `workspaceId`, then opens the Session Manager plugin settings page through the typed `pluginNavigation` service (`pluginNavigation.openBundle('dsh-session-manager')`). Menu contributions mount inside a standard `ctx.inject(['contextMenus', 'workspaces', 'pluginNavigation', 'sessions'], ...)` scope, consistent with `@deepseek-ai/dsh-client-ui-plugin-manager` in `dsh.client.inject` |

### 4.3 Embedded configuration page and unified header task center

The page (`SessionManagerPage`) is mounted in the `plugins.bundle.config` slot
and consists of a header, a unified task area, the five-tab bar, and the active
tab panel.

**Header:**

- Title (`panel.title`: `Session Manager` / `会话管家`), subtitle, and a global
  summary line showing total footprint bytes, reclaimable bytes, and either the
  running task headline or `No active background tasks`. In the embedded
  plugin settings view the title and subtitle are hidden because the host
  detail page already shows the package title and description, while the
  summary and actions remain.
- Backend badge (`JSONL` or `Unsupported`), plugin version badge, and a
  `Refresh` button that re-fetches every tab and the task status.
- When the backend is unsupported, a warning banner explains that write actions
  are disabled.

**Tabs:** rendered in this order:

1. `upgrade` — Format Upgrade
2. `oldGenerations` — Legacy Cleanup
3. `archive` — Archive Cleanup
4. `attachments` — Attachment Cleanup
5. `search` — Search & Index

The selected tab is persisted with `defineStore` under
`dsh.session-manager.tab.v1` together with `focusedWorkspaceId`. The store is
created inside `apply(ctx)` and passed to the `plugins.bundle.config` slot;
there is no module-level persisted singleton. `focusedWorkspaceId` is a
one-shot navigation handoff: the workspace context-menu action requests the
`search` tab for that workspace and opens the plugin settings page via
`pluginNavigation.openBundle`; the search tab consumes the request, applies the
workspace filter, highlights the row, and clears the parent state.

**Unified header task center:**

- Polls `GET /tasks` adaptively: no timer when there are no active/queued tasks
  and no alerts; 750 ms while work is pending; 3 s backoff after a fetch error;
  pauses while the document is hidden and refreshes when it becomes visible.
- Displays, in order: task-hub alerts as `warn`/`error` banners (retryable alerts
  include a `Retry` button that calls `POST /tasks/retry-worker`), failed-task
  notices with `View tab`/`Dismiss` actions, the primary active/queued
  `TaskCard`, a fold button for remaining tasks with a show/hide count, and a
  task-action error banner.
- Each `TaskCard` shows the localized task kind, domain badge, phase badge
  with state dot, determinate or indeterminate progress, current stage/scope,
  optional cancel action while cancellable and not terminal, and a `View tab`
  button when the task belongs to another tab.
- Domain-to-tab mapping: `upgrade -> upgrade`, `oldGenerations -> oldGenerations`,
  `archiveDelete -> archive`, `attachments -> attachments`,
  `searchIndex -> search`, `rollback -> none`.
- When tasks converge or finish, the page bumps the affected tab's refresh
  token so lists and metrics update automatically.

### 4.4 Tab views

#### Format Upgrade (`upgrade`)

- Metric strip: stored sessions, already current, need upgrade, in use.
- Upgrade job task card with status badge, progress, current session or outcome
  summary, and cancel while running; failed outcomes render an error banner with
  outcome counts, failed rows, and `Retry failed items`.
- Toolbar: scope filter chips (`All`, `Active only`, `Archived only` with
  counts), sort select (size descending default, size ascending, created
  newest/oldest, title A–Z/Z–A), and a filter search input.
- `BatchBar` with `Upgrade selected (N)` primary action; in-use sessions are
  disabled and excluded from selectable totals with an explanatory hint.
- Row list: checkbox, title with `In use`, `Archived`, and origin badges,
  stored-to-target version (`v3 -> v4`), size, creation time, and a
  `Show`/`Hide` details button opening a drawer with session id and path.
- Loading uses metric and list skeletons; empty states distinguish all-current
  from filtered-out candidates with a reset action.

#### Legacy Cleanup (`oldGenerations`)

- Metric strip: affected sessions, legacy files, reclaimable space.
- Toolbar: scope filter chips (`All`, `Active only`, `Archived only`) and sort
  select (size, legacy file count, title; descending default). An info banner
  reports background scanning when a scan task is active.
- `BatchBar` with `Clean selected (N)` and a top-level `Clean all (N)` action.
- Rows show checkbox, title with current version badge, file count, reclaimable
  bytes, and a `Show`/`Hide` action opening a drawer of legacy files (file name,
  version, size, path).
- Cleanup opens an L2 `ConfirmDialog` listing file count, session count, bytes
  freed, and a safety statement that current files and `session.lock` are never
  touched.
- Results show deleted files/bytes, skipped sessions with reasons, and file
  errors; retry-failed actions are available after partial failures.

#### Archive Cleanup (`archive`)

- Metric strip: archived sessions, cascade descendants, reclaimable space,
  resident memory handles.
- Toolbar: sort select (size, created, title) and filter input (title, id,
  workspace, cwd).
- `BatchBar` with `Unarchive selected (N)` (L3) and
  `Permanently delete selected (N)` (L1 when more than one target or cascade).
- Rows show checkbox, title with workspace badge and state badges (`Running`,
  `In memory`, `Missing on disk`, subagent/side/rewind counts), cwd, created
  time, size, and row actions: expand, unarchive (L3), and delete (opens the
  shared delete dialog; L1 or L2 is decided by the dialog's inspection).
- The delete dialog inspects the selected sessions before enabling execution:
  loading skeleton, active-work blockers, cascade inventory, rewind keep/delete
  choices, linked schedule tasks (required checkboxes and optional tasks),
  counts and estimated freed bytes, irreversible strip, and the L1 countdown or
  L2 standard confirmation. Execution shows a busy state; errors keep the dialog
  open with a re-inspect action; completion reports deleted sessions, freed
  bytes, released memory handles, kept rewind branches, deleted schedule tasks,
  cleaned storage domains, and failures.
- Unarchive runs immediately (L3) with toast feedback for success, partial
  failure, skipped sessions, or errors.

#### Attachment Cleanup (`attachments`)

- Grace-period chips: `No grace period`, `15 minutes`, `1 hour` (default,
  `60` minutes), `24 hours`, `7 days`.
- Metric strip: total attachments, unreferenced attachments, reclaimable space,
  protected in grace period; metadata line shows scanned sessions, duration,
  and referenced count.
- Warning banners for running sessions (cleanup is blocked) and unreadable
  sessions (their referenced attachments may be misclassified).
- Toolbar: kind filter chips (`All`, `Images`, `Files`), sort select (size,
  modified, title), and filter input (hash, file name, MIME type).
- `BatchBar` with `Clean selected (N)`; rows show checkbox, thumbnail or file
  icon, title/hash/type, size, modified time, and a clean action. Clicking an
  image thumbnail opens the lightbox `Modal` at `Z_INDEX.LIGHTBOX` with id, MIME
  type, dimensions, size, and modified time.
- A separate collapsible protected section lists attachments inside the grace
  window; they are read-only and skipped during cleanup.
- Cleanup opens an L2 `ConfirmDialog` with attachment count, image/file counts,
  bytes, irreversible text, and (when unreadable sessions exist) an
  acknowledgment checkbox that gates the confirm button.

#### Search & Index (`search`)

The tab contains three sections.

**Advanced Session Search:**

- Section header, search form with a large `SearchInput`, primary `Search`
  button, and a `Syntax help` toggle.
- Inline syntax errors (`unknown_field` or `unclosed_quote`) appear below the
  query with a link that opens syntax help.
- Syntax help describes `"exact phrase"`, `AND / OR`, `-term`, and
  `field:value` with supported fields `workspace:`, `type:`, `session:`, and
  `title:`.
- Filters: workspace select (all enabled workspaces or one), event scope
  (`Messages`, `All indexed events`, `Tool calls`), and matches per session
  (`1`, `3`, `5`); changing matches per session re-runs the current search.
- Active filters and parsed query chips render as removable `FilterChip`s.
- Keyboard: `/` focuses the input; Escape clears or blurs; Backspace at the
  start of an empty query removes the last chip.
- Result states: initial guide empty state, searching skeleton, no-hits empty
  state with `Clear`, error banner with retry, stale-cursor warning banner with
  `Search again`, and a result summary showing matching sessions, elapsed ms,
  and query-token badges.
- Hits render in a virtualized list: title, live-overlay badge, origin badge,
  hit count, match-field badge when a single match is shown, workspace badge,
  snippets with highlighted query terms, event type/time/seq metadata, an
  `Open session` action, and a `Show all hits`/`Hide hits` action when more
  matches exist. Expanding a hit loads events from the event-search API into a
  drawer with event type, surface badge, highlighted snippet, time, and a
  `Load more hits` button.

**Model Session Search Tools:**

- Header actions: integration badge (`External panel host linked` vs
  `Standalone panel mode`), `Saving…` badge while a policy update is in
  flight, and `Refresh tool policy`.
- Global controls: `Enable model session search tools` (off by default),
  `Enable only for indexed workspaces`, `Allow current-session search in
  unindexed workspaces` (disabled with an explanatory hint when
  `onlyIndexedWorkspaces` is off), and
  `Allow cross-workspace search by default`.
- Exposure summary: active agents, base tools visible, current-session only,
  cross-workspace visible, hidden.
- Loading skeleton, load-error banner with retry, and save-error banner with
  dismiss. Per-workspace tool controls live on each workspace row in Workspace
  Index Management: allow tools, allow cross-workspace reads, cross-workspace
  mode (`Inherit global` / `Allow` / `Block`), and current-session search mode
  with disabled-state hints when full tools are active or tools are disabled.

**Workspace Index Management:**

- Header actions: `Compact` (enabled when reclaimable bytes are greater than
  zero and no compact task is active) and `Refresh index status`.
- Metric strip: enabled workspaces, indexed sessions, index storage (with
  logical index estimate hint), reclaimable space (warning tone when greater
  than zero).
- `BatchBar` with `Enable indexing`, `Disable & clear`, `Rebuild`,
  `Clear index`, and (when cancellable targets exist) `Cancel indexing`.
- Workspace rows, with the ungrouped pseudo-workspace always last: selection
  checkbox, workspace name, path or ungrouped description, status badge
  (`Enabled` / `Disabled` / `Indexing x/y` / `Error`), tokenizer-rebuild
  warning badge when needed, stats (`indexed/total sessions`, logical size,
  last indexed), an embedded `TaskCard` with cancel while active, last-error
  line, action buttons (`Enable indexing` / `Disable indexing` — disabling
  sends `clearIndex: true`; `Rebuild index`; `Clear index`), the
  `Index tool results` checkbox, and the per-workspace tool policy controls.
- Index actions run directly (L3) with toast feedback; failures render an
  in-place error banner; batch partial failures show both an aggregated banner
  and a partial-failure toast.
- When no workspace index is enabled, an info banner explains that at least one
  workspace must be enabled before searching; when the engine is unavailable, an
  error banner shows the reason and a retry action.

### 4.5 In-place rollback action and confirmation

`UserMessageRollbackAction` renders in the `conversation.chat.user-actions`
slot for each user message:

- Hidden when the plugin rollback capability is unavailable (probed once via
  `GET /status` and cached in the rollback store), for subagent, side, or
  archived sessions, when the session is marked as a subagent, or when the
  message has no durable `seq`.
- Rendered as an icon button (`IconRollback`) with localized label and tooltip.
  A running session (or pending submissions) renders it disabled with an
  explanatory tooltip.
- Clicking opens the rollback dialog store, which is hosted by `RollbackOverlay`
  in `shell.overlay`.

`RollbackConfirmModal` inspects the rollback plan before enabling execution:

- Loading skeleton and inspection error banner with `Re-check`.
- Hard blockers (active work) render a blocker list with kinds and details and
  keep confirmation disabled.
- Message preview, removal stats (turns/messages/events), and notices for first-
  message reset, inherited-prefix rewrite, automatic upgrade to v4, non-text
  attachments, and that local workspace files are not reverted.
- Lists of post-cut subagents and side sessions to delete, earlier subagents
  kept, independent fork/rewind sessions kept, and active schedules bound to the
  session.
- Danger level comes from the inspection (`confirmationLevel`): L2 for a single
  clean turn; L1 otherwise. L1 uses the countdown plus irreversible strip; L2
  shows the irreversible strip in the dialog body.
- Execute sends the inspected `planHash`; a `rollback_plan_stale` error shows a
  plan-stale banner and requires `Re-check`.
- On success, the recalled plain text is written to the conversation draft and
  the page reloads. If browser storage cannot accept the draft, or the host
  returned non-fatal warnings, a non-dismissible result modal shows warnings,
  a read-only recalled-text field, and `Reload page now`. Draft storage keys are
  `dsh.conversation.<sessionId>` (with `draft: { text, references: [] }`) and
  `dsh.sessions.current`.

### 4.6 Standalone and external-host session tool panel

`SessionToolPanelSection` is registered in `conversation.session.panel.section`
with id `session-manager.search-tools` and order `120`.

- It fetches `GET /search/tools/session?sessionId=...` whenever the host passes
  a new `sessionId`, and returns `null` while loading, on fetch failure, when
  the returned session id does not match, and whenever `externalHostLinked` is
  true.
- It renders a labelled select for the session's `crossWorkspaceMode`
  (`Inherit workspace setting`, `Force on`, `Force off`), disabled while saving
  or in current-session-only mode, plus an effective-policy summary line, a
  not-indexed note when applicable, and an error banner on save failure.
- When an external plugin registers with `ctx.sessionSearchTools`
  (`registerExternalPanelHost(id)`), `externalHostLinked` becomes true, this
  section renders nothing, and the host hides the empty section. The Search &
  Index tab's integration badge reflects `External panel host linked`.
  Unregistering the last external host restores the standalone section.
- The server contract and policy resolution are documented in
  [Search and tools](./search-and-tools.md).

### 4.7 In-place rollback overlay and archive-delete overlay

Both overlays subscribe to plugin-scoped stores with `useSyncExternalStore`,
wrap their dialog in `PortalProvider`, and return `null` when closed. The
archive-delete overlay opens `DeleteConfirmModal` with the stored session ids,
optional title hint, completion callback, host session-list refresher, and
notifier. The rollback overlay opens `RollbackConfirmModal` keyed by session id,
cut seq, and message id so a new target remounts the inspection.

## 5. Bilingual i18n contract

- **Dictionaries:** `src/client/locale/en.ts` and `src/client/locale/zh.ts` are
  flat dictionaries whose keys are full dotted paths (for example
  `panel.title`, `tabs.search`, `deleteModal.l1.countdown`). `en.ts` defines the
  `SessionManagerLocaleKey` union and is the single source of truth; `zh.ts` must
  cover every key.
- **Namespace:** `NS = 'sessionManager'`. `src/client/locale/index.ts` augments
  `@deepseek-ai/dsh-client-ui-slots/client`'s `LocaleNamespaceMap` with this
  namespace, exports `SessionManagerTranslate`, and provides `toTranslator()`
  to widen the injected typed `t` seat to `Translator` for dynamic keys.
  `createTranslator(en)` builds a standalone translator from the English
  dictionary for unit tests and standalone rendering (tests pass it explicitly as
  the `t` prop).
- **Interpolation:** `{name}` placeholders are replaced from the parameter
  object. Copy for counts, bytes, durations, and countdowns uses localized
  templates; countdown text is supplied through `countdownLabel`.
- **Localization coverage:** every user-visible string is localized, including
  tab labels, section titles and descriptions, metric labels, column headers,
  badges, banners, empty states, error messages, aria labels, tooltips,
  countdown text, and the `aria-live` readiness announcement. Short attachment
  kind labels use localized keys rather than hardcoded literals.
- **Titles:** the plugin panel title key (`panel.title`) is `Session Manager`
  in English and `会话管家` in Chinese; it is hidden in the embedded plugin
  settings view where the host shows the package metadata title. Tab labels are
  `Format Upgrade`, `Legacy Cleanup`, `Archive Cleanup`, `Attachment Cleanup`,
  and `Search & Index` in English, with corresponding Chinese labels in
  `zh.ts`.
- **Plugin metadata locales:** `locale/en.json` and `locale/zh.json` provide the
  package metadata title and description (`Session Manager` / `会话管家`) and
  declare `meta.detail` pointing at `README.md` and `README.zh.md` for the
  host Plugin Manager's details tab. The query sub-plugin ships
  `locale/query/en.json` and
  `locale/query/zh.json` (`Session Manager Search Engine` /
  `会话管家搜索引擎`).
- **Store and navigation:** the UI store persists only `{ tab,
  focusedWorkspaceId }` under `dsh.session-manager.tab.v1`; navigation is
  carried by a plugin-scoped navigation store consumed with
  `useSyncExternalStore`.

## 6. Error, empty, loading, and feedback behavior

- Every asynchronous section distinguishes `loading` (matching skeleton),
  `empty` (explaining why and offering a reset or retry when useful), `error`
  (in-place `Banner` with cause, next step, and retry), and `ready`.
- Successful mutations notify through the host toast callback
  (`ctx.contextMenus.notify` with a past-tense message and success flag).
  Failures and partial failures stay visible in place as `Banner` components
  instead of disappearing.
- Long-running work (format upgrade, background scans, index rebuild/clear/
  compaction, archive deletion, rollback, attachment cleanup) shows determinate
  progress where the total is known, an indeterminate state when it is not, and
  a cancel action when the task is cancellable.
- The client maps API errors through `SessionManagerApiError` and localized
  `error.<code>` messages; network, auth, and unexpected-response failures are
  mapped separately (`network_error`, `unauthorized`, `forbidden`,
  `http_error`, `invalid_response`).
- Accessibility: decorative icons and state dots are hidden from assistive
  technology; interactive controls use semantic elements or roles with labels;
  live regions announce countdown readiness; focus is trapped in modals and
  restored on close.
