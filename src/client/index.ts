/**
 * Client half entry (`dsh-session-manager/client`).
 *
 * Contributes the unified Session Manager page to the Plugin Manager detail
 * page (`plugins.bundle.config`), the archive-delete and rollback overlays to
 * `shell.overlay`, the session-panel search tool section, the user-message
 * rollback action, the archived-session and workspace context-menu entries,
 * its bilingual dictionaries, and the scoped stylesheet. Everything is installed
 * through `ctx.effect` (or the injected child fiber), so plugin unload removes
 * the style element, slot entries, menu contribution, and dictionaries cleanly.
 */
import { createElement } from 'react'
import type { Context } from '@deepseek-ai/cordis'
// Side-effect type imports: they bring in the cordis Context augmentation for
// the typed `slots` registry, the `locale` service, the `shell.overlay`
// layout contract, the Plugin Manager slot and navigation contracts, the
// context-menu capability, and the
// workspace/session controllers. They are type-only, so they never reach the
// client bundle.
import type {} from '@deepseek-ai/dsh-client-modules/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from './plugin-manager-types.ts'
import type {} from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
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
  ...props
}: SessionManagerPageProps & { readonly view?: 'summary' | 'page' }) {
  return createElement(SessionManagerPage, { ...props, embedded: true })
}

export const name = 'session-manager-client'
export const inject = ['slots', 'locale']

/** Structural observable source accepted by the context-menu `observe` contract. */
interface ObservableSource<T = unknown> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

/** Minimal face of the host session controller used for post-delete refresh. */
interface HostSessionsService {
  refresh?: () => Promise<void>
}

/** Minimal face of the host context-menus service used for toast notifications. */
interface HostContextMenusService {
  notify?: (text: string, success?: boolean) => void
}

function asObservableSource(value: unknown): ObservableSource | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as { getSnapshot?: unknown; subscribe?: unknown }
  if (
    typeof candidate.getSnapshot !== 'function' ||
    typeof candidate.subscribe !== 'function'
  ) {
    return undefined
  }
  return candidate as unknown as ObservableSource
}

function asHostSessions(value: unknown): HostSessionsService | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as { refresh?: unknown }
  if (typeof candidate.refresh !== 'function') return undefined
  return candidate as HostSessionsService
}

function asHostContextMenus(
  value: unknown,
): HostContextMenusService | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as { notify?: unknown }
  if (typeof candidate.notify !== 'function') return undefined
  return candidate as HostContextMenusService
}

function readContextService(ctx: Context, name: string): unknown {
  try {
    const holder = ctx as unknown as { get?: (key: string) => unknown }
    if (typeof holder.get !== 'function') return undefined
    return holder.get(name)
  } catch {
    return undefined
  }
}

/**
 * Build a best-effort toast notifier backed by `contextMenus.notify`.
 *
 * Failures and missing services degrade silently so plugin panels and overlays
 * can call `notify` safely in minimal host or test environments.
 */
function createHostNotifier(
  ctx: Context,
): (text: string, success?: boolean) => void {
  let injected: HostContextMenusService | undefined

  const ctxInject = (ctx as unknown as { inject?: unknown }).inject
  if (typeof ctxInject === 'function') {
    try {
      ;(
        ctxInject as (
          deps: readonly string[],
          callback: (child: Context) => void,
        ) => unknown
      ).call(ctx, ['contextMenus'], (menuCtx) => {
        try {
          const service =
            asHostContextMenus(readContextService(menuCtx, 'contextMenus')) ??
            asHostContextMenus(
              (menuCtx as unknown as { contextMenus?: unknown }).contextMenus,
            )
          injected = service
          const cleanup = (): void => {
            if (injected === service) injected = undefined
          }
          const effect = (menuCtx as unknown as { effect?: unknown }).effect
          if (typeof effect === 'function') {
            menuCtx.effect(
              () => cleanup,
              'session-manager: contextMenus notify',
            )
          }
        } catch {
          // Minimal mock contexts may not expose an effect scope.
        }
      })
    } catch {
      // Minimal mock contexts may not implement dependency injection.
    }
  }

  return (text: string, success = true): void => {
    try {
      const service =
        asHostContextMenus(readContextService(ctx, 'contextMenus')) ??
        asHostContextMenus(
          (ctx as unknown as { contextMenus?: unknown }).contextMenus,
        ) ??
        injected
      service?.notify?.(text, success)
    } catch {
      // Notification is best-effort UI feedback.
    }
  }
}

/**
 * Build a best-effort refresher for the host session list.
 *
 * The service is read from the context on every call (so late provisioning or
 * replacement is honored) and is also observed through `ctx.inject` when the
 * runtime supports dependency injection. Failures never escape.
 */
function createHostSessionRefresher(ctx: Context): () => Promise<void> {
  let injected: HostSessionsService | undefined

  const ctxInject = (ctx as unknown as { inject?: unknown }).inject
  if (typeof ctxInject === 'function') {
    try {
      ;(
        ctxInject as (
          deps: readonly string[],
          callback: (child: Context) => void,
        ) => unknown
      ).call(ctx, ['sessions'], (sessionCtx) => {
        try {
          const service =
            asHostSessions(readContextService(sessionCtx, 'sessions')) ??
            asHostSessions(
              (sessionCtx as unknown as { sessions?: unknown }).sessions,
            )
          injected = service
          const cleanup = (): void => {
            if (injected === service) injected = undefined
          }
          const effect = (sessionCtx as unknown as { effect?: unknown }).effect
          if (typeof effect === 'function') {
            sessionCtx.effect(() => cleanup, 'session-manager: host sessions')
          }
        } catch {
          // Minimal mock contexts may not expose an effect scope.
        }
      })
    } catch {
      // Minimal mock contexts may not implement dependency injection.
    }
  }

  return async (): Promise<void> => {
    try {
      const sessions =
        asHostSessions(readContextService(ctx, 'sessions')) ?? injected
      if (sessions === undefined) return
      await sessions.refresh?.()
    } catch {
      // Host refresh is best-effort; deletion already succeeded.
    }
  }
}

/** Minimal face of the host workspace navigation service used to open a session. */
interface HostUiWorkspaceService {
  openSession?: (sessionId: string) => void
}

/** Minimal face of the host Plugin Manager navigation service. */
interface HostPluginNavigationService {
  openBundle?: (packageName: string) => void
}

const SESSION_PANEL_SECTION_SLOT = 'conversation.session.panel.section'
const SESSION_PANEL_TOOL_SECTION_ID = 'session-manager.search-tools'

/** Structural face of the slot registry for slots declared by other plugins. */
interface DynamicSlotsService {
  inject(key: string, callback: () => (() => void) | undefined): () => void
  register(options: Record<string, unknown>, component: unknown): () => void
}

function asDynamicSlots(value: unknown): DynamicSlotsService | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as {
    inject?: unknown
    register?: unknown
  }
  if (
    typeof candidate.inject !== 'function' ||
    typeof candidate.register !== 'function'
  ) {
    return undefined
  }
  return candidate as unknown as DynamicSlotsService
}

function asHostUiWorkspace(value: unknown): HostUiWorkspaceService | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as { openSession?: unknown }
  if (typeof candidate.openSession !== 'function') return undefined
  return candidate as HostUiWorkspaceService
}

function asHostPluginNavigation(
  value: unknown,
): HostPluginNavigationService | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as { openBundle?: unknown }
  if (typeof candidate.openBundle !== 'function') return undefined
  return candidate as HostPluginNavigationService
}

function readInjectedService(
  ctx: Context,
  name: string,
  key: 'uiWorkspace' | 'pluginNavigation',
): unknown {
  try {
    const fromChild = readContextService(ctx, name)
    if (fromChild !== undefined) return fromChild
    return (ctx as unknown as Record<string, unknown>)[key]
  } catch {
    return undefined
  }
}

/**
 * Build a best-effort host session opener.
 *
 * The uiWorkspace service is read from the context on every call (so late
 * provisioning or replacement is honored) and observed through ctx.inject when
 * supported. Missing services and thrown errors degrade silently.
 */
function createHostSessionOpener(ctx: Context): (sessionId: string) => void {
  let injected: HostUiWorkspaceService | undefined

  const ctxInject = (ctx as unknown as { inject?: unknown }).inject
  if (typeof ctxInject === 'function') {
    try {
      ;(
        ctxInject as (
          deps: readonly string[],
          callback: (child: Context) => void,
        ) => unknown
      ).call(ctx, ['uiWorkspace'], (workspaceCtx) => {
        try {
          const service =
            asHostUiWorkspace(
              readInjectedService(workspaceCtx, 'uiWorkspace', 'uiWorkspace'),
            ) ??
            asHostUiWorkspace(
              (workspaceCtx as unknown as { uiWorkspace?: unknown })
                .uiWorkspace,
            )
          injected = service
          const cleanup = (): void => {
            if (injected === service) injected = undefined
          }
          const effect = (workspaceCtx as unknown as { effect?: unknown })
            .effect
          if (typeof effect === 'function') {
            workspaceCtx.effect(() => cleanup, 'session-manager: ui workspace')
          }
        } catch {
          // Minimal mock contexts may not expose an effect scope.
        }
      })
    } catch {
      // Minimal mock contexts may not implement dependency injection.
    }
  }

  return (sessionId: string): void => {
    try {
      const service =
        asHostUiWorkspace(readContextService(ctx, 'uiWorkspace')) ??
        asHostUiWorkspace(
          (ctx as unknown as { uiWorkspace?: unknown }).uiWorkspace,
        ) ??
        injected
      service?.openSession?.(sessionId)
    } catch {
      // Host navigation is best-effort.
    }
  }
}

/**
 * Build a best-effort plugin settings page opener through `pluginNavigation`.
 */
function createPluginBundleOpener(ctx: Context): (packageName: string) => void {
  let injected: HostPluginNavigationService | undefined

  const ctxInject = (ctx as unknown as { inject?: unknown }).inject
  if (typeof ctxInject === 'function') {
    try {
      ;(
        ctxInject as (
          deps: readonly string[],
          callback: (child: Context) => void,
        ) => unknown
      ).call(ctx, ['pluginNavigation'], (navCtx) => {
        try {
          const service =
            asHostPluginNavigation(
              readInjectedService(
                navCtx,
                'pluginNavigation',
                'pluginNavigation',
              ),
            ) ??
            asHostPluginNavigation(
              (navCtx as unknown as { pluginNavigation?: unknown })
                .pluginNavigation,
            )
          injected = service
          const cleanup = (): void => {
            if (injected === service) injected = undefined
          }
          const effect = (navCtx as unknown as { effect?: unknown }).effect
          if (typeof effect === 'function') {
            navCtx.effect(() => cleanup, 'session-manager: plugin navigation')
          }
        } catch {
          // Minimal mock contexts may not expose an effect scope.
        }
      })
    } catch {
      // Minimal mock contexts may not implement dependency injection.
    }
  }

  return (packageName: string): void => {
    try {
      const service =
        asHostPluginNavigation(readContextService(ctx, 'pluginNavigation')) ??
        asHostPluginNavigation(
          (ctx as unknown as { pluginNavigation?: unknown }).pluginNavigation,
        ) ??
        injected
      service?.openBundle?.(packageName)
    } catch {
      // Plugin settings navigation is best-effort.
    }
  }
}

/**
 * Install dictionaries, styles, and all slot/menu contributions for this
 * plugin's fiber lifetime.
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
  const uiStore = createSessionManagerUiStore()
  const deleteStore = createArchiveDeleteDialogStore()
  const rollbackStore = createRollbackStore()
  const refreshHostSessions = createHostSessionRefresher(ctx)
  const navigationStore = createNavigationStore()
  const openHostSession = createHostSessionOpener(ctx)
  const openPluginBundle = createPluginBundleOpener(ctx)
  const notify = createHostNotifier(ctx)

  ctx.effect(
    () =>
      ctx.slots.inject('plugins.bundle.config', () =>
        ctx.slots.register(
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
      ),
    'session-manager: plugin settings page',
  )

  const dynamicSlots = asDynamicSlots(
    (ctx as unknown as { slots?: unknown }).slots,
  )
  if (dynamicSlots !== undefined) {
    ctx.effect(
      () =>
        dynamicSlots.inject(SESSION_PANEL_SECTION_SLOT, () =>
          dynamicSlots.register(
            {
              name: SESSION_PANEL_SECTION_SLOT,
              id: SESSION_PANEL_TOOL_SECTION_ID,
              order: 120,
              locale: NS,
              label: () => t('search.sessionPanel.title'),
            },
            SessionToolPanelSection,
          ),
        ),
      'session-manager: session tool panel section',
    )
  }

  if (dynamicSlots !== undefined) {
    ctx.effect(
      () =>
        dynamicSlots.inject('conversation.chat.user-actions', () =>
          dynamicSlots.register(
            {
              name: 'conversation.chat.user-actions',
              id: 'session-manager.rollback-action',
              order: 20,
              locale: NS,
              inject: () => ({ rollbackStore }),
            },
            UserMessageRollbackAction,
          ),
        ),
      'session-manager: rollback action',
    )
  }

  ctx.effect(
    () =>
      ctx.slots.inject('shell.overlay', () =>
        ctx.slots.register(
          {
            name: 'shell.overlay',
            id: 'session-manager.delete-dialog',
            locale: NS,
            inject: () => ({ deleteStore, refreshHostSessions, notify }),
          },
          ArchiveDeleteOverlay,
        ),
      ),
    'session-manager: delete dialog overlay',
  )

  ctx.effect(
    () =>
      ctx.slots.inject('shell.overlay', () =>
        ctx.slots.register(
          {
            name: 'shell.overlay',
            id: 'session-manager.rollback-dialog',
            locale: NS,
            inject: () => ({ rollbackStore }),
          },
          RollbackOverlay,
        ),
      ),
    'session-manager: rollback dialog overlay',
  )

  const installMenu = (menuCtx: Context): void => {
    const registerMenus = (): (() => void) => {
      const disposeSession = menuCtx.contextMenus.register({
        id: 'sessionManager.deleteArchived',
        target: 'session',
        order: 700,
        observe: () => {
          const sources: ObservableSource[] = [menuCtx.workspaces.list]
          const localeSource = asObservableSource(
            (menuCtx as unknown as { locale?: unknown }).locale,
          )
          if (localeSource !== undefined) sources.push(localeSource)
          return sources
        },
        resolve: ({ sessionId, displayTitle }) => {
          let archived = false
          try {
            archived = menuCtx.workspaces.list
              .getSnapshot()
              .archivedSessionIds.includes(sessionId)
          } catch {
            archived = false
          }
          if (!archived) return []
          return [
            {
              id: 'unarchiveArchived',
              label: t('contextMenu.unarchiveArchived'),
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
                    try {
                      menuCtx.contextMenus.notify(
                        t('archive.unarchiveFailed', { error: detail }),
                        false,
                      )
                    } catch {
                      // Notification is best-effort UI feedback.
                    }
                  } else if (result.unarchivedSessionIds.length > 0) {
                    try {
                      menuCtx.contextMenus.notify(
                        t('archive.notifyUnarchived', {
                          count: result.unarchivedSessionIds.length,
                        }),
                        true,
                      )
                    } catch {
                      // Notification is best-effort UI feedback.
                    }
                    await refreshHostSessions()
                  } else if (result.skippedSessionIds.length > 0) {
                    try {
                      menuCtx.contextMenus.notify(
                        t('archive.notifyUnarchivedSkipped', {
                          skipped: result.skippedSessionIds.length,
                        }),
                        true,
                      )
                    } catch {
                      // Notification is best-effort UI feedback.
                    }
                  }
                } catch (error) {
                  try {
                    menuCtx.contextMenus.notify(
                      t('archive.unarchiveFailed', {
                        error: errorMessage(error, toTranslator(t)),
                      }),
                      false,
                    )
                  } catch {
                    // Notification is best-effort UI feedback.
                  }
                }
              },
            },
            {
              id: 'deleteArchived',
              label: t('contextMenu.deleteArchived'),
              danger: true,
              separatorBefore: false,
              afterContent: true,
              failureLabel: t('contextMenu.failed'),
              run: () => {
                deleteStore.open({
                  sessionIds: [sessionId],
                  titleHint: displayTitle,
                  onCompleted: (result) => {
                    try {
                      menuCtx.contextMenus.notify(
                        t('contextMenu.deleted', {
                          count: result.deletedSessions.length,
                          bytes: formatBytes(result.freedBytes),
                        }),
                        true,
                      )
                    } catch {
                      // Notification is best-effort UI feedback.
                    }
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
            label: t('contextMenu.workspaceSearch'),
            separatorBefore: true,
            run: () => {
              navigationStore.requestNavigation({ tab: 'search', workspaceId })
              openPluginBundle(PLUGIN_ID)
            },
          },
        ],
      })
      return () => {
        disposeSession()
        disposeWorkspace()
      }
    }
    const effect = (menuCtx as unknown as { effect?: unknown }).effect
    if (typeof effect === 'function') {
      try {
        menuCtx.effect(registerMenus, 'session-manager: context menus')
      } catch {
        // Ignore registration failures on minimal mock contexts.
      }
      return
    }
    try {
      registerMenus()
    } catch {
      // Minimal mock contexts may not expose an effect scope.
    }
  }

  const ctxInject = (ctx as unknown as { inject?: unknown }).inject
  if (typeof ctxInject === 'function') {
    try {
      ;(
        ctxInject as (
          deps: readonly string[],
          callback: (child: Context) => void,
        ) => unknown
      ).call(ctx, ['contextMenus', 'workspaces'], (menuCtx) => {
        installMenu(menuCtx)
      })
    } catch {
      // Minimal mock contexts may not implement dependency injection.
    }
  }
}
