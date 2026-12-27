/**
 * Client half entry (`dsh-session-manager/client`).
 *
 * Contributes the unified Session Manager page to the Plugin Manager detail
 * page (`plugins.bundle.config`), the archive-delete and rollback overlays to
 * `shell.overlay`, the session-panel search tool section, the user-message
 * rollback action, the archived-session and workspace context-menu entries,
 * its bilingual dictionaries, and the scoped stylesheet. Contributions run in
 * fiber-owned `ctx.effect`, `ctx.slots.inject`, and `ctx.inject` scopes, so
 * plugin unload (or host service teardown) removes them cleanly.
 */
import { createElement } from 'react'
import type { Context } from '@deepseek-ai/cordis'
// Side-effect type imports: they bring in the cordis Context augmentation for
// the typed `slots` registry, `locale` service, `shell.overlay` layout contract,
// Plugin Manager config slot and `pluginNavigation` service, Chat user-action
// and session-panel slot contracts, standard slot selector/portal hooks, and
// the context-menu, workspace, and session services. They never emit runtime
// imports into the client bundle.
import type {} from '@deepseek-ai/dsh-client-modules/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-session-panel/client'
import type {} from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type { PluginConfigViewProps } from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { PLUGIN_ID } from '../types.ts'
import { unarchiveArchived } from './api.ts'
import { errorMessage } from './errors.ts'
import { formatBytes } from './format.ts'
import { NS, toTranslator } from './locale/index.ts'
import { en } from './locale/en.ts'
import { zh } from './locale/zh.ts'
import { ArchiveDeleteOverlay } from './actions/ArchiveDeleteOverlay.tsx'
import { createArchiveDeleteDialogStore } from './actions/delete-store.ts'
import { RollbackOverlay } from './actions/RollbackOverlay.tsx'
import { UserMessageRollbackAction } from './actions/UserMessageRollbackAction.tsx'
import { createRollbackStore } from './actions/rollback-store.ts'
import {
  SessionManagerPage,
  type SessionManagerPageProps,
} from './panel/SessionManagerPage.tsx'
import { SessionToolPanelSection } from './panel/SessionToolPanelSection.tsx'
import { createNavigationStore } from './panel/navigation-store.ts'
import { createSessionManagerUiStore } from './panel/ui-store.ts'
import { CSS } from './styles.ts'

export { NS }

function SessionManagerBundleConfig({
  view: _view,
  form: _form,
  ...props
}: SessionManagerPageProps & PluginConfigViewProps) {
  return createElement(SessionManagerPage, { ...props, embedded: true })
}

export const name = 'session-manager-client'
export const inject = ['slots', 'locale'] as const

const SESSION_PANEL_SECTION_SLOT = 'conversation.session.panel.section'
const SESSION_PANEL_TOOL_SECTION_ID = 'session-manager.search-tools'

/**
 * Install dictionaries, styles, and all slot/menu contributions for this
 * plugin's fiber lifetime. Optional host capabilities activate through
 * `ctx.inject` once their services are provided and dispose with their child
 * fiber; slot registrations use `ctx.slots.inject` so undeclared slots activate
 * as soon as their owner declares them.
 * @param ctx - browser plugin context with `slots` and `locale` injected.
 */
export function apply(ctx: Context): void {
  ctx.effect(
    () => ctx.locale.register(NS, { zh, en }),
    'session-manager: dictionaries',
  )

  ctx.effect(() => {
    const style = document.createElement('style')
    style.dataset.plugin = PLUGIN_ID
    style.textContent = CSS
    document.head.appendChild(style)
    return () => {
      style.remove()
    }
  }, 'session-manager: styles')

  const t = ctx.locale.bind(NS)
  const translate = toTranslator(t)
  const uiStore = createSessionManagerUiStore()
  const deleteStore = createArchiveDeleteDialogStore()
  const rollbackStore = createRollbackStore()
  const navigationStore = createNavigationStore()

  ctx.inject(['sessions', 'contextMenus', 'uiWorkspace'], (hostCtx) => {
    // Host `dsh-session` also merges `Context.sessions: SessionStore` into the
    // shared Cordis Context interface; on the client runtime `'sessions'` is ISessions.
    const sessions = hostCtx.sessions as unknown as ISessions
    const refreshHostSessions = async (): Promise<void> => {
      await sessions.refresh().catch(() => {})
    }
    const openHostSession = (sessionId: string): void => {
      hostCtx.uiWorkspace.openSession(sessionId as SessionId)
    }
    const notify = (text: string, success?: boolean): void => {
      hostCtx.contextMenus.notify(text, success)
    }

    hostCtx.slots.inject('plugins.bundle.config', () =>
      hostCtx.slots.register(
        {
          name: 'plugins.bundle.config',
          key: PLUGIN_ID,
          locale: NS,
          store: uiStore,
          inject: () => ({
            refreshHostSessions,
            navigationStore,
            openHostSession,
            notify,
          }),
        },
        SessionManagerBundleConfig,
      ),
    )

    hostCtx.slots.inject('shell.overlay', () =>
      hostCtx.slots.register(
        {
          name: 'shell.overlay',
          id: 'session-manager.delete-dialog',
          locale: NS,
          inject: () => ({ deleteStore, refreshHostSessions, notify }),
        },
        ArchiveDeleteOverlay,
      ),
    )

    hostCtx.slots.inject('shell.overlay', () =>
      hostCtx.slots.register(
        {
          name: 'shell.overlay',
          id: 'session-manager.rollback-dialog',
          locale: NS,
          inject: () => ({ rollbackStore }),
        },
        RollbackOverlay,
      ),
    )
  })

  ctx.slots.inject(SESSION_PANEL_SECTION_SLOT, () =>
    ctx.slots.register(
      {
        name: SESSION_PANEL_SECTION_SLOT,
        id: SESSION_PANEL_TOOL_SECTION_ID,
        order: 120,
        locale: NS,
        label: () => translate('search.sessionPanel.title'),
      },
      SessionToolPanelSection,
    ),
  )

  ctx.slots.inject('conversation.chat.user-actions', () =>
    ctx.slots.register(
      {
        name: 'conversation.chat.user-actions',
        id: 'session-manager.rollback-action',
        order: 20,
        locale: NS,
        inject: () => ({ rollbackStore }),
      },
      UserMessageRollbackAction,
    ),
  )

  ctx.inject(
    ['contextMenus', 'workspaces', 'pluginNavigation', 'sessions'],
    (menuCtx) => {
      const sessions = menuCtx.sessions as unknown as ISessions
      installMenu(
        menuCtx,
        sessions,
        { deleteStore, navigationStore },
        translate,
      )
    },
  )
}

function installMenu(
  menuCtx: Context,
  sessions: ISessions,
  deps: {
    deleteStore: ReturnType<typeof createArchiveDeleteDialogStore>
    navigationStore: ReturnType<typeof createNavigationStore>
  },
  translate: ReturnType<typeof toTranslator>,
): void {
  const { deleteStore, navigationStore } = deps
  menuCtx.effect(() => {
    const disposeSession = menuCtx.contextMenus.register({
      id: 'sessionManager.deleteArchived',
      target: 'session',
      order: 700,
      observe: () => [menuCtx.workspaces.list, menuCtx.locale],
      resolve: ({ sessionId, displayTitle }) => {
        const archived = menuCtx.workspaces.list
          .getSnapshot()
          .archivedSessionIds.includes(sessionId)
        if (!archived) return []
        return [
          {
            id: 'unarchiveArchived',
            label: translate('contextMenu.unarchiveArchived'),
            separatorBefore: true,
            afterContent: true,
            run: async () => {
              try {
                const result = await unarchiveArchived({
                  sessionIds: [sessionId],
                })
                if (result.errors.length > 0) {
                  const detail = result.errors
                    .map((item) => item.message)
                    .join('; ')
                  menuCtx.contextMenus.notify(
                    translate('archive.unarchiveFailed', { error: detail }),
                    false,
                  )
                } else if (result.unarchivedSessionIds.length > 0) {
                  menuCtx.contextMenus.notify(
                    translate('archive.notifyUnarchived', {
                      count: result.unarchivedSessionIds.length,
                    }),
                    true,
                  )
                  await sessions.refresh().catch(() => {})
                } else if (result.skippedSessionIds.length > 0) {
                  menuCtx.contextMenus.notify(
                    translate('archive.notifyUnarchivedSkipped', {
                      skipped: result.skippedSessionIds.length,
                    }),
                    true,
                  )
                }
              } catch (error) {
                menuCtx.contextMenus.notify(
                  translate('archive.unarchiveFailed', {
                    error: errorMessage(error, translate),
                  }),
                  false,
                )
              }
            },
          },
          {
            id: 'deleteArchived',
            label: translate('contextMenu.deleteArchived'),
            danger: true,
            separatorBefore: false,
            afterContent: true,
            failureLabel: translate('contextMenu.failed'),
            run: () => {
              deleteStore.open({
                sessionIds: [sessionId],
                titleHint: displayTitle,
                onCompleted: (result) => {
                  menuCtx.contextMenus.notify(
                    translate('contextMenu.deleted', {
                      count: result.deletedSessions.length,
                      bytes: formatBytes(result.freedBytes),
                    }),
                    true,
                  )
                },
              })
            },
          },
        ]
      },
    })
    const disposeWorkspace = menuCtx.contextMenus.register({
      id: 'sessionManager.workspaceSearch',
      target: 'workspace',
      order: 280,
      resolve: ({ workspaceId }) => [
        {
          id: 'workspaceSearch',
          label: translate('contextMenu.workspaceSearch'),
          separatorBefore: true,
          run: () => {
            navigationStore.requestNavigation({ tab: 'search', workspaceId })
            menuCtx.pluginNavigation.openBundle(PLUGIN_ID)
          },
        },
      ],
    })
    return () => {
      disposeSession()
      disposeWorkspace()
    }
  }, 'session-manager: context menus')
}
