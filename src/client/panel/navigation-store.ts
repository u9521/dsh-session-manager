/**
 * Lightweight navigation bus shared between the client plugin entry and the
 * Session Manager page.
 *
 * A workspace context-menu action asks the page to jump to the `search` tab and
 * focus one workspace. The page consumes the pending request and clears it so
 * the same request is not applied again on later renders.
 */

export type SessionManagerTab =
  'upgrade' | 'oldGenerations' | 'archive' | 'attachments' | 'search'

/** Payload accepted by {@link NavigationStore.requestNavigation}. */
export interface SessionManagerNavigationRequest {
  readonly tab: SessionManagerTab
  /** Workspace to focus inside the search tab, when supplied by a workspace menu. */
  readonly workspaceId?: string
}

/** Immutable snapshot read by `useSyncExternalStore`. */
export interface SessionManagerNavigationSnapshot {
  readonly tab: SessionManagerTab
  readonly workspaceId?: string
}

/** Lightweight publish/subscribe store consumed with `useSyncExternalStore`. */
export interface NavigationStore {
  getSnapshot(): SessionManagerNavigationSnapshot | null
  subscribe(listener: () => void): () => void
  requestNavigation(request: SessionManagerNavigationRequest): void
  clear(): void
}

/**
 * Create one plugin-scoped navigation store.
 *
 * A factory rather than a module singleton keeps navigation state isolated per
 * plugin instance and per test.
 */
export function createNavigationStore(): NavigationStore {
  let snapshot: SessionManagerNavigationSnapshot | null = null
  const listeners = new Set<() => void>()

  const emit = (): void => {
    for (const listener of [...listeners]) listener()
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    requestNavigation(request) {
      snapshot =
        request.workspaceId === undefined
          ? { tab: request.tab }
          : { tab: request.tab, workspaceId: request.workspaceId }
      emit()
    },
    clear() {
      if (snapshot === null) return
      snapshot = null
      emit()
    },
  }
}

/** Shared module singleton for callers that do not need instance isolation. */
export const navigationStore: NavigationStore = createNavigationStore()

/** Convenience wrappers over the shared {@link navigationStore} singleton. */
export function requestNavigation(
  request: SessionManagerNavigationRequest,
): void {
  navigationStore.requestNavigation(request)
}

export function getSnapshot(): SessionManagerNavigationSnapshot | null {
  return navigationStore.getSnapshot()
}

export function subscribe(listener: () => void): () => void {
  return navigationStore.subscribe(listener)
}

export function clear(): void {
  navigationStore.clear()
}
