import type { DeleteExecuteResult } from '../../types.ts'

/** Payload supplied when opening the shared archive-delete dialog. */
export interface ArchiveDeleteDialogPayload {
  sessionIds: readonly string[]
  titleHint?: string
  onCompleted?: (result: DeleteExecuteResult) => void
}

/** Immutable dialog state; `null` means closed. */
export interface ArchiveDeleteDialogState {
  readonly open: true
  readonly sessionIds: readonly string[]
  readonly titleHint?: string
  readonly onCompleted?: (result: DeleteExecuteResult) => void
}

/** Lightweight subscription store consumed with `useSyncExternalStore`. */
export interface ArchiveDeleteDialogStore {
  getSnapshot(): ArchiveDeleteDialogState | null
  subscribe(listener: () => void): () => void
  open(payload: ArchiveDeleteDialogPayload): void
  close(): void
}

/**
 * Create one plugin-scoped archive-delete dialog store.
 *
 * A factory (rather than a module singleton) keeps dialog state isolated per
 * plugin instance and per test.
 */
export function createArchiveDeleteDialogStore(): ArchiveDeleteDialogStore {
  let state: ArchiveDeleteDialogState | null = null
  const listeners = new Set<() => void>()

  const emit = (): void => {
    for (const listener of [...listeners]) listener()
  }

  return {
    getSnapshot: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    open(payload) {
      state = {
        open: true,
        sessionIds: [...payload.sessionIds],
        ...(payload.titleHint === undefined
          ? {}
          : { titleHint: payload.titleHint }),
        ...(payload.onCompleted === undefined
          ? {}
          : { onCompleted: payload.onCompleted }),
      }
      emit()
    },
    close() {
      if (state === null) return
      state = null
      emit()
    },
  }
}
