import { useCallback, useEffect, useSyncExternalStore } from 'react'
import type {
  PropsLocale,
  PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  ChatConversationViewNode,
  ChatSnapshot,
} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-context-menu/client'
import { toTranslator } from '../locale/index.ts'
import { IconRollback } from '../ui/Icons.tsx'
import type { RollbackDialogStore } from './rollback-store.ts'

export type UserMessageRollbackActionProps =
  PropsRuntime<'conversation.chat.user-actions'> &
    PropsLocale<'sessionManager'> & {
      /** Plugin-scoped rollback dialog store and shared capability cache. */
      rollbackStore: RollbackDialogStore
      /** Optional override used by tests to force support on or off. */
      isSessionSupported?: boolean | ((sessionId: string) => boolean)
    }

/**
 * `ConversationViewNode` base fields read by this action. They are declared on
 * the base interface from `@deepseek-ai/dsh-client-ui-conversation`, which is
 * not linked at the workspace root; `ChatConversationViewNode` extends it.
 */
interface ChatNodeBaseFields {
  readonly kind: string
  readonly data: {
    readonly messageId?: unknown
    readonly seq?: unknown
  }
}

/** Locate the durable user message `seq` in the live 0.4 `ChatNodeStore` values. */
function findUserMessageSeq(
  snapshot: ChatSnapshot,
  messageId: string,
): number | undefined {
  for (const node of snapshot.nodes.values()) {
    const { kind, data } = node as ChatConversationViewNode & ChatNodeBaseFields
    if (kind !== 'user' || data.messageId !== messageId) continue
    if (typeof data.seq === 'number' && Number.isFinite(data.seq)) {
      return data.seq
    }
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
  const translate = toTranslator(t)

  const messageSeq = useChat((snapshot) =>
    findUserMessageSeq(snapshot, messageId),
  )
  const running = useSession(
    (snapshot) => snapshot.running || snapshot.pendingSubmissions.length > 0,
  )
  const isSubagentSession = useSession((snapshot) => snapshot.subagent != null)
  const origin = useSessions(
    (snapshot) => snapshot.byId[sessionId]?.origin ?? null,
  )
  const archived = useWorkspaces((snapshot) =>
    snapshot.archivedSessionIds.includes(sessionId),
  )

  const supportedOverride =
    typeof isSessionSupported === 'function'
      ? isSessionSupported(sessionId)
      : isSessionSupported

  const subscribe = useCallback(
    (listener: () => void) => rollbackStore.subscribe(listener),
    [rollbackStore],
  )
  const capability = useSyncExternalStore(
    subscribe,
    rollbackStore.getCapability,
  )

  useEffect(() => {
    if (supportedOverride === true) return
    // Probe capability once per store; the cached result is shared by every
    // message row so the host receives a single status request.
    void rollbackStore.ensureCapability()
  }, [rollbackStore, supportedOverride])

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
