import { defineStore } from '@deepseek-ai/dsh-client-store'
import type { SessionManagerTab } from './navigation-store.ts'

export interface SessionManagerUiState {
  tab: SessionManagerTab
  /** Transient workspace jump target; cleared once the Search tab consumes it. */
  focusedWorkspaceId: string | null
}

/**
 * Create the persisted page store. The selected tab survives reloads under
 * `dsh.session-manager.tab.v1`; the focused workspace is intentionally not
 * persisted because it is a one-shot navigation handoff.
 */
export function createSessionManagerUiStore() {
  return defineStore({
    persist: 'dsh.session-manager.tab.v1',
    init: (): SessionManagerUiState => ({
      tab: 'upgrade',
      focusedWorkspaceId: null,
    }),
    actions: {
      setTab: (draft, tab: SessionManagerTab) => {
        draft.tab = tab
      },
      setFocusedWorkspace: (draft, workspaceId: string | null) => {
        draft.focusedWorkspaceId = workspaceId
      },
    },
  })
}
