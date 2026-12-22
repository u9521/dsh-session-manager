import { useCallback, useSyncExternalStore } from 'react'
import type { RollbackDialogStore } from './rollback-store.ts'
import {
  toTranslator,
  type SessionManagerTranslate,
  type Translator,
} from '../locale/index.ts'
import {
  PortalProvider,
  type DocumentPortalFactory,
} from '../ui/PortalContext.tsx'
import { RollbackConfirmModal } from './RollbackConfirmModal.tsx'

export interface RollbackOverlayProps {
  /** Plugin-scoped dialog store opened by user-message rollback buttons. */
  rollbackStore: RollbackDialogStore
  /** Namespace-bound translate seat injected by the `shell.overlay` slot. */
  t?: SessionManagerTranslate | Translator
  /** Host document portal factory injected by the slot renderer. */
  useDocumentPortal?: DocumentPortalFactory
}

/**
 * `shell.overlay` host for the rollback confirmation dialog.
 *
 * Wraps {@link RollbackConfirmModal} in {@link PortalProvider} so the
 * underlying {@link Modal} mounts via `useDocumentPortal()` with
 * `pointer-events: auto` and top inset clearance.
 */
export function RollbackOverlay({
  rollbackStore,
  t,
  useDocumentPortal,
}: RollbackOverlayProps) {
  const subscribe = useCallback(
    (listener: () => void) => rollbackStore.subscribe(listener),
    [rollbackStore],
  )
  const getSnapshot = useCallback(
    () => rollbackStore.getSnapshot(),
    [rollbackStore],
  )
  const state = useSyncExternalStore(subscribe, getSnapshot)
  if (state === null) return null
  const translate: Translator =
    t === undefined
      ? toTranslator(undefined)
      : (key, params) => t(key as never, params)
  return (
    <PortalProvider useDocumentPortal={useDocumentPortal}>
      <RollbackConfirmModal
        key={`${state.sessionId}:${state.cutSeq}:${state.messageId ?? ''}`}
        sessionId={state.sessionId}
        cutSeq={state.cutSeq}
        messageId={state.messageId}
        t={translate}
        useDocumentPortal={useDocumentPortal}
        onClose={() => {
          rollbackStore.close()
        }}
      />
    </PortalProvider>
  )
}
