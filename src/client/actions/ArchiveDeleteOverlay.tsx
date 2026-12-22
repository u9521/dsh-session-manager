import { useCallback, useSyncExternalStore } from 'react'
import type { ArchiveDeleteDialogStore } from '../actions/delete-store.ts'
import { formatBytes } from '../format.ts'
import { toTranslator, type SessionManagerTranslate } from '../locale/index.ts'
import {
  PortalProvider,
  type DocumentPortalFactory,
} from '../ui/PortalContext.tsx'
import { DeleteConfirmModal } from './DeleteConfirmModal.tsx'

export interface ArchiveDeleteOverlayProps {
  /** Plugin-scoped dialog store opened by the session context menu. */
  deleteStore: ArchiveDeleteDialogStore
  /** Namespace-bound translate seat injected by the `shell.overlay` slot. */
  t?: SessionManagerTranslate
  /** Host document portal factory injected by the slot renderer. */
  useDocumentPortal?: DocumentPortalFactory
  /** Best-effort host session list refresh passed to the dialog. */
  refreshHostSessions?: () => Promise<void>
  /** Best-effort host notification helper. */
  notify?: (text: string, success?: boolean) => void
}

/**
 * `shell.overlay` host for the shared archive-delete confirmation dialog.
 *
 * Wraps the shared {@link DeleteConfirmModal} in {@link PortalProvider} so the
 * underlying {@link Modal} mounts via `useDocumentPortal()` with
 * `pointer-events: auto` and top inset clearance.
 */
export function ArchiveDeleteOverlay({
  deleteStore,
  t,
  useDocumentPortal,
  refreshHostSessions,
  notify,
}: ArchiveDeleteOverlayProps) {
  const subscribe = useCallback(
    (listener: () => void) => deleteStore.subscribe(listener),
    [deleteStore],
  )
  const getSnapshot = useCallback(
    () => deleteStore.getSnapshot(),
    [deleteStore],
  )
  const state = useSyncExternalStore(subscribe, getSnapshot)
  if (state === null) return null
  const translate = toTranslator(t)
  return (
    <PortalProvider useDocumentPortal={useDocumentPortal}>
      <DeleteConfirmModal
        sessionIds={state.sessionIds}
        titleHint={state.titleHint}
        t={translate}
        useDocumentPortal={useDocumentPortal}
        onClose={() => {
          deleteStore.close()
        }}
        onDeleted={(result) => {
          if (state.onCompleted !== undefined) {
            state.onCompleted(result)
            return
          }
          if (result.errors.length === 0) {
            notify?.(
              translate('contextMenu.deleted', {
                count: result.deletedSessions.length,
                bytes: formatBytes(result.freedBytes),
              }),
              true,
            )
          }
        }}
        refreshHostSessions={refreshHostSessions}
      />
    </PortalProvider>
  )
}
