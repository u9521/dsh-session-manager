import { useCallback, useEffect, useSyncExternalStore } from 'react'
import {
  toTranslator,
  type SessionManagerTranslate,
  type Translator,
} from '../locale/index.ts'
import { IconRollback } from '../ui/Icons.tsx'
import type { RollbackDialogStore } from './rollback-store.ts'

/** Structural selector hook matching the host's standard session props. */
type SelectorHook<Snapshot> = <Selected>(
  selector: (snapshot: Snapshot) => Selected,
  equal?: (left: Selected, right: Selected) => boolean,
) => Selected

/** Structural chat snapshot fields this action reads (no host value imports). */
interface ChatSnapshotLike {
  readonly legacy?: {
    readonly nodes?: readonly unknown[]
  } | null
  readonly nodes?: unknown
}

/** Structural session snapshot fields this action reads. */
interface SessionSnapshotLike {
  readonly running?: boolean
  readonly pendingSubmissions?: readonly unknown[]
  readonly subagent?: unknown
  readonly removed?: boolean
}

interface SessionSummaryLike {
  readonly origin?: string | null
}

interface SessionsSnapshotLike {
  readonly byId?: Readonly<Record<string, SessionSummaryLike | undefined>>
}

interface WorkspacesSnapshotLike {
  readonly archivedSessionIds?: readonly string[]
}

/** Props delivered by the `conversation.chat.user-actions` slot plus plugin injection. */
export interface UserMessageRollbackActionProps {
  /** Durable identity of the user message whose action row renders this button. */
  messageId: string
  /** Session that owns the conversation. */
  sessionId: string
  /** Host Chat snapshot selector hook. */
  useChat?: SelectorHook<ChatSnapshotLike>
  /** Host Session lifecycle snapshot selector hook. */
  useSession?: SelectorHook<SessionSnapshotLike>
  /** Host Session catalog selector hook (origin). */
  useSessions?: SelectorHook<SessionsSnapshotLike>
  /** Host Workspace catalog selector hook (archive set). */
  useWorkspaces?: SelectorHook<WorkspacesSnapshotLike>
  /** Plugin-scoped rollback dialog store and shared capability cache. */
  rollbackStore: RollbackDialogStore
  /** Optional override used by tests to force support on or off. */
  isSessionSupported?: boolean | ((sessionId: string) => boolean)
  /** Namespace-bound translate seat injected by the slot renderer. */
  t?: SessionManagerTranslate | Translator
}

const EMPTY_CHAT_SNAPSHOT: ChatSnapshotLike = {}
const EMPTY_SESSION_SNAPSHOT: SessionSnapshotLike = {
  running: false,
  pendingSubmissions: [],
}
const EMPTY_SESSIONS_SNAPSHOT: SessionsSnapshotLike = { byId: {} }
const EMPTY_WORKSPACES_SNAPSHOT: WorkspacesSnapshotLike = {
  archivedSessionIds: [],
}

function fallbackSelectorHook<Snapshot>(
  snapshot: Snapshot,
): SelectorHook<Snapshot> {
  return <Selected,>(selector: (value: Snapshot) => Selected): Selected =>
    selector(snapshot)
}

const defaultUseChat = fallbackSelectorHook(EMPTY_CHAT_SNAPSHOT)
const defaultUseSession = fallbackSelectorHook(EMPTY_SESSION_SNAPSHOT)
const defaultUseSessions = fallbackSelectorHook(EMPTY_SESSIONS_SNAPSHOT)
const defaultUseWorkspaces = fallbackSelectorHook(EMPTY_WORKSPACES_SNAPSHOT)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function collectNodes(source: unknown): unknown[] {
  if (source === undefined || source === null) return []
  if (Array.isArray(source)) return [...source]
  if (source instanceof Map) return [...source.values()]
  if (typeof source === 'object') {
    const candidate = source as { values?: unknown }
    if (typeof candidate.values === 'function') {
      try {
        const values = (candidate.values as () => Iterable<unknown>)()
        return [...values]
      } catch {
        // Some collection-like snapshots throw from `values`; treat them as empty.
        return []
      }
    }
  }
  return []
}

function nodeMessageSeq(node: unknown, messageId: string): number | undefined {
  if (!isRecord(node)) return undefined
  if (node.kind !== 'user') return undefined
  const data = isRecord(node.data) ? node.data : undefined
  const nodeMessageId =
    typeof node.messageId === 'string'
      ? node.messageId
      : typeof data?.messageId === 'string'
        ? data.messageId
        : undefined
  if (nodeMessageId !== messageId) return undefined
  return (
    readNumber(data?.seq) ?? readNumber(node.seq) ?? readNumber(node.anchorSeq)
  )
}

/**
 * Locate the durable user message node by id across both snapshot projections:
 * the compatibility `legacy.nodes` slice and the live `nodes` store values.
 */
function findUserMessageSeq(
  snapshot: ChatSnapshotLike,
  messageId: string,
): number | undefined {
  for (const node of collectNodes(snapshot.legacy?.nodes)) {
    const seq = nodeMessageSeq(node, messageId)
    if (seq !== undefined) return seq
  }
  for (const node of collectNodes(snapshot.nodes)) {
    const seq = nodeMessageSeq(node, messageId)
    if (seq !== undefined) return seq
  }
  return undefined
}

/**
 * Compact rollback icon button rendered in one user message's action row.
 *
 * Visibility mirrors the host rules: hidden when the backend capability is
 * off, for subagent/side/archived sessions, or when the message has no durable
 * seq. Messages in an inherited prefix remain rollbackable in place; only a
 * running session renders a disabled button with an explanatory tooltip.
 */
export function UserMessageRollbackAction({
  messageId,
  sessionId,
  useChat,
  useSession,
  useSessions,
  useWorkspaces,
  rollbackStore,
  isSessionSupported,
  t,
}: UserMessageRollbackActionProps) {
  const translate: Translator =
    t === undefined
      ? toTranslator(undefined)
      : (key, params) => t(key as never, params)

  const chatHook = useChat ?? defaultUseChat
  const sessionHook = useSession ?? defaultUseSession
  const sessionsHook = useSessions ?? defaultUseSessions
  const workspacesHook = useWorkspaces ?? defaultUseWorkspaces

  const messageSeq = chatHook((snapshot) =>
    findUserMessageSeq(snapshot, messageId),
  )
  const running = sessionHook(
    (snapshot) =>
      snapshot?.running === true ||
      (snapshot?.pendingSubmissions?.length ?? 0) > 0,
  )
  const isSubagentSession = sessionHook(
    (snapshot) => snapshot?.subagent != null,
  )
  const origin = sessionsHook(
    (snapshot) => snapshot?.byId?.[sessionId]?.origin ?? null,
  )
  const archived = workspacesHook(
    (snapshot) => snapshot?.archivedSessionIds?.includes(sessionId) === true,
  )

  const supportedOverride =
    typeof isSessionSupported === 'function'
      ? isSessionSupported(sessionId)
      : isSessionSupported

  const subscribe = useCallback(
    (listener: () => void) => {
      // Older test doubles may omit the subscription API; fall back to a no-op.
      if (typeof rollbackStore.subscribe === 'function') {
        return rollbackStore.subscribe(listener)
      }
      return () => {}
    },
    [rollbackStore],
  )
  const getCapability = useCallback(
    () =>
      typeof rollbackStore.getCapability === 'function'
        ? rollbackStore.getCapability()
        : 'available',
    [rollbackStore],
  )
  const capability = useSyncExternalStore(subscribe, getCapability)

  useEffect(() => {
    if (supportedOverride === true) return
    // Probe capability once per store; the cached result is shared by every
    // message row so the host receives a single status request.
    if (typeof rollbackStore.ensureCapability === 'function') {
      void rollbackStore.ensureCapability()
    }
  }, [rollbackStore, supportedOverride])

  if (typeof messageId !== 'string' || messageId === '') return null
  if (typeof sessionId !== 'string' || sessionId === '') return null
  if (supportedOverride === false) return null
  if (supportedOverride !== true && capability !== 'available') return null
  if (
    origin === 'subagent' ||
    origin === 'side' ||
    isSubagentSession ||
    archived
  )
    return null
  if (messageSeq === undefined) return null

  const disabledReason = running ? 'running' : null
  const tooltip =
    disabledReason === 'running'
      ? translate('rollback.action.disabled.running')
      : translate('rollback.action.tooltip')
  const label = translate('rollback.action.label')

  return (
    <button
      type="button"
      className="dsm-rollback-action"
      aria-label={label}
      title={tooltip}
      disabled={disabledReason !== null}
      aria-disabled={disabledReason !== null || undefined}
      data-unavailable={disabledReason !== null || undefined}
      data-rollback-disabled={disabledReason ?? undefined}
      onClick={(event) => {
        event.preventDefault()
        event.stopPropagation()
        if (disabledReason !== null) return
        rollbackStore.open({ sessionId, cutSeq: messageSeq, messageId })
      }}
    >
      <IconRollback />
    </button>
  )
}

export const rollbackActionStyles = `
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
`
