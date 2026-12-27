// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useEffect, type ReactNode } from 'react'

// dsh-client-locale/src/client/index.ts statically imports LanguageRow.tsx and
// settings-store.ts for its apply() entry, which pull in packages not installed
// in this plugin workspace. LocaleRuntime itself does not call them.
vi.mock('@deepseek-ai/dsh-client-ui-primitives/client', () => ({
  IconChevronDownOutlineRegular: () => null,
  Menu: () => null,
}))

import { Context } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { apply as applyRenderer } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {
  HostObservable,
  PropsRenderSlots,
  StandardSourceBinding,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import {
  API_ENDPOINTS,
  PLUGIN_ID,
  type AttachmentScanResult,
  type ArchivedSessionsListResult,
  type OldGenerationCleanResult,
  type OldGenerationScanResult,
  type OldGenerationSessionItem,
  type PluginTaskSnapshot,
  type SearchIndexStatusResult,
  type SessionManagerStatus,
  type UpgradeCandidate,
  type UpgradeJobSnapshot,
  type UpgradeJobSummary,
  type UpgradeScanResult,
} from '../src/types.ts'
import * as SessionManagerClient from '../src/client/index.ts'
import {
  cleanOldGenerations,
  getStatus,
  SessionManagerApiError,
} from '../src/client/api.ts'
import {
  formatBytes,
  formatTimestamp,
  formatVersion,
  shortId,
} from '../src/client/format.ts'
import { AttachmentsSection } from '../src/client/panel/AttachmentsSection.tsx'
import { OldGenerationsSection } from '../src/client/panel/OldGenerationsSection.tsx'
import { SessionToolPanelSection } from '../src/client/panel/SessionToolPanelSection.tsx'
import { RollbackOverlay } from '../src/client/actions/RollbackOverlay.tsx'
import { UserMessageRollbackAction } from '../src/client/actions/UserMessageRollbackAction.tsx'
import { createTranslator } from '../src/client/locale/index.ts'
import { en } from '../src/client/locale/en.ts'

const enT = createTranslator(en)

const baseStatus: SessionManagerStatus = {
  pluginId: PLUGIN_ID,
  version: '0.1.0',
  backend: 'jsonl',
  backendDetail: null,
  capabilities: {
    upgrade: true,
    oldGenerationsCleanup: true,
    archiveDelete: false,
    attachmentCleanup: true,
    rollback: false,
    workspaceSearch: false,
  },
  upgradeJob: null,
}

interface LooseSlotEntry {
  options: { id?: string; order?: number; label?: unknown }
  component?: unknown
  locale?: string
}

interface LooseSlots {
  register(options: unknown, component: unknown): () => void
  entries(key: string): readonly LooseSlotEntry[]
}

function looseSlotsOf(ctx: Context): LooseSlots {
  return ctx.slots as unknown as LooseSlots
}

const candidates: UpgradeCandidate[] = [
  {
    sessionId: 'sess-active-1',
    title: 'Active chat',
    cwd: '/workspace/active',
    origin: null,
    parentSessionId: null,
    archived: false,
    inUse: false,
    storedVersion: 3,
    targetVersion: 4,
    formatStatus: 'migration-required',
    path: '/sessions/sess-active-1/session.v3.jsonl.zstd',
    sizeBytes: 2048,
    createdAt: 1_700_000_000_000,
  },
  {
    sessionId: 'sess-archived-2',
    title: 'Archived chat',
    cwd: '/workspace/archive',
    origin: 'subagent',
    parentSessionId: 'sess-active-1',
    archived: true,
    inUse: false,
    storedVersion: 0,
    targetVersion: 4,
    formatStatus: 'migration-required',
    path: '/sessions/sess-archived-2/session.jsonl',
    sizeBytes: 1024,
    createdAt: 1_700_000_100_000,
  },
  {
    sessionId: 'sess-inuse-3',
    title: null,
    cwd: null,
    origin: 'side',
    parentSessionId: null,
    archived: false,
    inUse: true,
    storedVersion: 2,
    targetVersion: 4,
    formatStatus: 'migration-required',
    path: '/sessions/sess-inuse-3/session.v2.jsonl.zstd',
    sizeBytes: 4096,
    createdAt: null,
  },
]

const upgradeScan: UpgradeScanResult = {
  backend: 'jsonl',
  candidates,
  totalSessions: 10,
  currentSessions: 7,
  inUseCount: 1,
  targetVersion: 4,
  scannedAt: 1_700_000_200_000,
}

const oldGenSessions: OldGenerationSessionItem[] = [
  {
    sessionId: 'sess-legacy-1',
    title: 'Legacy chat A',
    cwd: '/workspace/legacy-a',
    archived: false,
    currentVersion: 4,
    currentPath: '/sessions/sess-legacy-1/session.v4.jsonl.zstd',
    files: [
      {
        name: 'session.v3.jsonl.zstd',
        path: '/sessions/sess-legacy-1/session.v3.jsonl.zstd',
        version: 3,
        sizeBytes: 2048,
      },
      {
        name: 'session.jsonl',
        path: '/sessions/sess-legacy-1/session.jsonl',
        version: 0,
        sizeBytes: 512,
      },
    ],
    fileCount: 2,
    totalBytes: 2560,
  },
  {
    sessionId: 'sess-legacy-2',
    title: 'Legacy chat B',
    cwd: '/workspace/legacy-b',
    archived: true,
    currentVersion: 4,
    currentPath: '/sessions/sess-legacy-2/session.v4.jsonl.zstd',
    files: [
      {
        name: 'session.v3.jsonl.zstd',
        path: '/sessions/sess-legacy-2/session.v3.jsonl.zstd',
        version: 3,
        sizeBytes: 1024,
      },
    ],
    fileCount: 1,
    totalBytes: 1024,
  },
]

const oldGenScan: OldGenerationScanResult = {
  backend: 'jsonl',
  sessions: oldGenSessions,
  totalFiles: 3,
  totalBytes: 3584,
  scannedAt: 1_700_000_200_000,
}

const attachmentScan: AttachmentScanResult = {
  supported: true,
  unsupportedReason: null,
  rootPath: '/data/attachments',
  gracePeriodMinutes: 60,
  totalObjects: 2,
  totalBytes: 2048,
  referencedCount: 2,
  unreferenced: [],
  protectedRecent: [],
  unreferencedCount: 0,
  unreferencedBytes: 0,
  protectedRecentCount: 0,
  protectedRecentBytes: 0,
  scannedSessions: 3,
  runningSessionCount: 0,
  unreadableSessions: [],
  durationMs: 12,
  scannedAt: 1_700_000_200_000,
}

function makeTaskSnapshot(
  overrides: Partial<PluginTaskSnapshot> = {},
): PluginTaskSnapshot {
  const now = 1_700_000_000_000
  return {
    taskId: 'ptask-scan',
    domain: 'attachments',
    kind: 'attachments_scan',
    phase: 'running',
    title: 'Scan unreferenced attachments',
    stage: 'enumerating',
    scopeLabel: null,
    workspaceId: null,
    completed: 0,
    total: 0,
    indeterminate: true,
    failedCount: 0,
    cancellable: true,
    error: null,
    createdAt: now,
    startedAt: now,
    updatedAt: now,
    finishedAt: null,
    ...overrides,
  }
}

const archivedList: ArchivedSessionsListResult = {
  backend: 'jsonl',
  sessions: [
    {
      sessionId: 'arch-alpha-0001',
      title: 'Archived chat A',
      cwd: '/workspace/a',
      origin: null,
      parentSessionId: null,
      workspaceId: 'ws-alpha',
      workspaceTitle: 'Alpha',
      formatStatus: 'current',
      path: '/sessions/arch-alpha-0001/session.v4.jsonl.zstd',
      sizeBytes: 2048,
      createdAt: 1_700_000_000_000,
      live: false,
      running: false,
      missingOnDisk: false,
      descendants: { subagentCount: 1, sideCount: 0, rewindCount: 0 },
    },
  ],
  totalArchived: 1,
  totalBytes: 2048,
  totalCascadeDescendants: 1,
  liveCount: 0,
  scannedAt: 1_700_000_200_000,
}

const searchStatus: SearchIndexStatusResult = {
  available: true,
  unavailableReason: null,
  dbPath: '/state/session-manager/search.db',
  dbSizeBytes: 2048,
  dbStats: {
    dbPath: '/state/session-manager/search.db',
    dbSizeBytes: 2048,
    logicalIndexBytes: 1024,
    reclaimableBytes: 512,
    pageCount: 2,
    freelistPages: 1,
    pageSize: 1024,
    schemaVersion: '1',
    tokenizerVersion: '1',
    lastOptimizeAt: null,
    lastVacuumAt: null,
  },
  workerStatus: {
    workerState: 'ready',
    restartCount: 0,
    activeTask: null,
    queuedTasks: [],
    recentTasks: [],
    dbStats: {
      dbPath: '/state/session-manager/search.db',
      dbSizeBytes: 2048,
      logicalIndexBytes: 1024,
      reclaimableBytes: 512,
      pageCount: 2,
      freelistPages: 1,
      pageSize: 1024,
      schemaVersion: '1',
      tokenizerVersion: '1',
      lastOptimizeAt: null,
      lastVacuumAt: null,
    },
    lastError: null,
  },
  enabledWorkspaceCount: 0,
  totalIndexedSessions: 0,
  workspaces: [],
}

function installMemoryStorage(): void {
  const data = new Map<string, string>()
  const storage: Storage = {
    get length() {
      return data.size
    },
    clear() {
      data.clear()
    },
    getItem(key) {
      return data.get(key) ?? null
    },
    key(index) {
      return [...data.keys()][index] ?? null
    },
    removeItem(key) {
      data.delete(key)
    },
    setItem(key, value) {
      data.set(key, String(value))
    },
  }
  vi.stubGlobal('localStorage', storage)
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

type Route = (init?: RequestInit) => Response | Promise<Response>

function installFetch(routes: Partial<Record<string, Route>>) {
  const fetchMock = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const raw =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url
      const pathname = new URL(raw, 'http://localhost').pathname
      const handler = routes[pathname]
      if (handler === undefined)
        throw new Error(`Unexpected fetch URL: ${pathname}`)
      return handler(init)
    },
  )
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function summaryOf(snapshot: UpgradeJobSnapshot): UpgradeJobSummary {
  return {
    status: snapshot.status,
    total: snapshot.total,
    completed: snapshot.completed,
    succeeded: snapshot.succeeded,
    skipped: snapshot.skipped,
    failed: snapshot.failed,
    currentId: snapshot.currentId,
    startedAt: snapshot.startedAt,
    finishedAt: snapshot.finishedAt,
  }
}

function TestDocumentPortal({
  children,
  onKeyDown,
}: {
  children?: ReactNode
  onKeyDown?: (event: KeyboardEvent) => void
}) {
  useEffect(() => {
    if (onKeyDown === undefined) return
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [onKeyDown])
  return <>{children}</>
}

async function setupPluginHost(
  options: {
    beforePlugin?: (ctx: Context) => void
  } = {},
) {
  const ctx = new Context()
  applyRenderer(ctx)
  const locale = new LocaleRuntime(ctx)
  locale.setLocale('en')
  ctx.provide('locale', locale)
  ctx.slots.installLocale(locale)
  const absentBinding: StandardSourceBinding = {
    key: undefined,
    hooks: {},
    keyedHooks: {},
    props: {},
  }
  const absentScopeSource: HostObservable<StandardSourceBinding> = {
    getSnapshot: () => absentBinding,
    subscribe: () => () => {},
  }
  ctx.effect(() =>
    ctx.slots.provideRoot({
      props: {
        useDocumentPortal: () => TestDocumentPortal,
        useDocumentViewport: () => ({ width: 1024, height: 768 }),
      },
    }),
  )
  ctx.slots.installScope('session', {
    current: absentScopeSource,
    bindingSource: () => absentScopeSource,
    renderArea: (_binding, areaProps) => areaProps.children,
  })

  function TestRoot({
    renderSlot,
  }: PropsRenderSlots<'plugins.bundle.config' | 'shell.overlay'>) {
    return (
      <div data-testid="test-root">
        {renderSlot(
          'plugins.bundle.config',
          { view: 'page' },
          { entryKey: PLUGIN_ID },
        )}
        {renderSlot('shell.overlay', {})}
      </div>
    )
  }

  const looseSlots = looseSlotsOf(ctx)
  looseSlots.register(
    {
      name: 'root',
      children: {
        'plugins.bundle.config': { kind: 'keyed', scope: 'root' },
        'shell.overlay': { kind: 'list', scope: 'root' },
        'conversation.view': { kind: 'list', scope: 'root' },
        'conversation.session.panel.section': {
          kind: 'list',
          scope: 'session',
        },
        'conversation.chat.user-actions': {
          kind: 'list',
          scope: 'session',
        },
      },
    },
    TestRoot,
  )
  ctx.provide('contextMenus', {
    register: () => () => {},
    notify: () => {},
  })
  ctx.provide('workspaces', {
    list: {
      getSnapshot: () => ({
        items: [],
        archivedSessionIds: [],
        pinnedSessionIds: [],
        state: 'idle',
        phase: 'ready',
        error: null,
      }),
      subscribe: () => () => {},
    },
  })
  ctx.provide('sessions', { refresh: async () => {} })
  ctx.provide('uiWorkspace', { openSession: () => {} })
  ctx.provide('pluginNavigation', {
    openBundle: () => {},
    openItem: () => {},
    openList: () => {},
    openSection: () => {},
  })
  options.beforePlugin?.(ctx)
  const fiber = ctx.plugin(SessionManagerClient)
  await fiber.inertia
  return { ctx, locale, fiber }
}

describe('SessionManagerClient plugin', () => {
  const activeContexts: Context[] = []

  beforeEach(() => {
    vi.restoreAllMocks()
    installMemoryStorage()
    localStorage.clear()
  })

  afterEach(async () => {
    cleanup()
    localStorage.clear()
    vi.unstubAllGlobals()
    while (activeContexts.length > 0) {
      const ctx = activeContexts.pop()
      await ctx?.fiber.dispose()
    }
  })

  it('registers en/zh dictionaries, injects styles, and contributes plugins.bundle.config without main or sidebar slots', async () => {
    const { ctx, locale, fiber } = await setupPluginHost()
    activeContexts.push(ctx)

    expect(fiber.uid).not.toBeNull()

    const translate = locale.bind(SessionManagerClient.NS)
    expect(translate('panel.title')).toBe('Session Manager')
    expect(translate('tabs.upgrade')).toBe('Format Upgrade')
    expect(translate('tabs.oldGenerations')).toBe('Legacy Cleanup')
    expect(translate('upgrade.upgradeSelected', { count: 2 })).toBe(
      'Upgrade selected (2)',
    )
    locale.setLocale('zh')
    expect(translate('panel.title')).toBe('会话管家')
    expect(translate('tabs.upgrade')).toBe('格式升级')
    expect(translate('tabs.oldGenerations')).toBe('旧代清理')
    expect(translate('upgrade.upgradeSelected', { count: 2 })).toBe(
      '升级所选（2）',
    )
    locale.setLocale('en')

    const styleEl = document.head.querySelector(
      'style[data-plugin="' + PLUGIN_ID + '"]',
    )
    expect(styleEl).not.toBeNull()
    const css = styleEl?.textContent ?? ''
    expect(css).toMatch(/\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/)
    for (const selector of [
      '.dsm-page',
      '.dsm-page--embedded',
      '.dsm-page-head--embedded',
      '.dsm-tabs',
      '.dsm-batch-bar',
      '.dsm-list-shell',
      '.dsm-modal-root',
      '.dsm-irreversible-strip',
    ]) {
      expect(css).toContain(selector)
    }
    expect(css).toContain('@media (hover: hover)')
    expect(css).toContain('@media (pointer: coarse)')
    expect(css).toContain('--dsw-focus-ring-width')
    expect(css).toContain('--dsh-scrollbar-thumb')
    expect(css).toMatch(/@media\s*\(max-width:\s*767px\)/)
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    expect(css).not.toMatch(/rgba?\(/)
    expect(css).not.toContain('1px solid')
    expect(css).not.toContain('.dsm-placeholder')
    expect(css).not.toContain('.dsm-tab-badge')
    expect(css).not.toContain('[data-detail-document]')

    const bundleConfigEntries = ctx.slots.entries('plugins.bundle.config')
    expect(bundleConfigEntries).toHaveLength(1)
    expect(bundleConfigEntries[0]?.options.key).toBe(PLUGIN_ID)
    expect(bundleConfigEntries[0]?.locale).toBe(SessionManagerClient.NS)
    const bundleConfigStore = bundleConfigEntries[0]?.store as unknown as
      { create?: unknown } | undefined
    expect(bundleConfigStore).toBeDefined()
    expect(typeof bundleConfigStore?.create).toBe('function')
    expect(looseSlotsOf(ctx).entries('main')).toHaveLength(0)
    expect(looseSlotsOf(ctx).entries('sidebar.panellist')).toHaveLength(0)

    const overlayEntries = ctx.slots.entries('shell.overlay')
    expect(overlayEntries).toHaveLength(2)
    expect(overlayEntries.map((entry) => entry.options.id)).toEqual([
      'session-manager.delete-dialog',
      'session-manager.rollback-dialog',
    ])
    expect(overlayEntries[0]?.locale).toBe(SessionManagerClient.NS)
    expect(overlayEntries[1]?.locale).toBe(SessionManagerClient.NS)
    expect(overlayEntries[1]?.component).toBe(RollbackOverlay)

    const userActionEntries = looseSlotsOf(ctx).entries(
      'conversation.chat.user-actions',
    )
    expect(userActionEntries).toHaveLength(1)
    expect(userActionEntries[0]?.options.id).toBe(
      'session-manager.rollback-action',
    )
    expect(userActionEntries[0]?.options.order).toBe(20)
    expect(userActionEntries[0]?.locale).toBe(SessionManagerClient.NS)
    expect(userActionEntries[0]?.component).toBe(UserMessageRollbackAction)

    const sectionEntries = looseSlotsOf(ctx).entries(
      'conversation.session.panel.section',
    )
    expect(sectionEntries).toHaveLength(1)
    expect(sectionEntries[0]?.options.id).toBe('session-manager.search-tools')
    expect(sectionEntries[0]?.options.order).toBe(120)
    expect(sectionEntries[0]?.locale).toBe(SessionManagerClient.NS)
    expect(sectionEntries[0]?.component).toBe(SessionToolPanelSection)
    const sectionLabel = sectionEntries[0]?.options.label
    expect(typeof sectionLabel).toBe('function')
    expect((sectionLabel as () => string)()).toBe('Model session search')
    locale.setLocale('zh')
    expect((sectionLabel as () => string)()).toBe('模型会话搜索')
    locale.setLocale('en')
  })

  it('removes styles, slot entries, and dictionaries when disposed', async () => {
    const { ctx, locale, fiber } = await setupPluginHost()
    activeContexts.push(ctx)

    expect(
      document.head.querySelector('style[data-plugin="' + PLUGIN_ID + '"]'),
    ).not.toBeNull()
    expect(ctx.slots.entries('plugins.bundle.config')).toHaveLength(1)
    expect(ctx.slots.entries('shell.overlay')).toHaveLength(2)
    expect(
      looseSlotsOf(ctx).entries('conversation.session.panel.section'),
    ).toHaveLength(1)
    expect(
      looseSlotsOf(ctx).entries('conversation.chat.user-actions'),
    ).toHaveLength(1)

    await fiber.dispose()

    expect(
      document.head.querySelector('style[data-plugin="' + PLUGIN_ID + '"]'),
    ).toBeNull()
    expect(ctx.slots.entries('plugins.bundle.config')).toHaveLength(0)
    expect(ctx.slots.entries('shell.overlay')).toHaveLength(0)
    expect(
      looseSlotsOf(ctx).entries('conversation.session.panel.section'),
    ).toHaveLength(0)
    expect(
      looseSlotsOf(ctx).entries('conversation.chat.user-actions'),
    ).toHaveLength(0)
    expect(locale.bind(SessionManagerClient.NS)('panel.title')).toBe(
      'panel.title',
    )
  })

  it('always registers the session panel section regardless of other conversation.view entries', async () => {
    const { ctx } = await setupPluginHost({
      beforePlugin: (hostCtx) => {
        const looseSlots = looseSlotsOf(hostCtx)
        looseSlots.register(
          {
            name: 'conversation.view',
            id: 'external-plugin-view',
            label: 'External View',
          },
          () => null,
        )
      },
    })
    activeContexts.push(ctx)
    expect(
      looseSlotsOf(ctx).entries('conversation.session.panel.section'),
    ).toHaveLength(1)
  })

  it('persists the active tab through the plugins.bundle.config slot store across a fresh mount', async () => {
    installFetch({
      [API_ENDPOINTS.getStatus]: () =>
        jsonResponse({ ok: true, data: baseStatus }),
      [API_ENDPOINTS.scanUpgrade]: () =>
        jsonResponse({ ok: true, data: upgradeScan }),
      [API_ENDPOINTS.scanOldGenerations]: () =>
        jsonResponse({ ok: true, data: oldGenScan }),
      [API_ENDPOINTS.listArchived]: () =>
        jsonResponse({ ok: true, data: archivedList }),
    })
    const first = await setupPluginHost()
    activeContexts.push(first.ctx)
    const view = render(first.ctx.slots.renderSlot('root', {}))
    await screen.findByText('Active chat')
    expect(
      screen
        .getByRole('tab', { name: 'Format Upgrade' })
        .getAttribute('aria-selected'),
    ).toBe('true')

    fireEvent.click(screen.getByRole('tab', { name: 'Archive Cleanup' }))
    await screen.findByText('Archived chat A')
    expect(
      JSON.parse(localStorage.getItem('dsh.session-manager.tab.v1') ?? 'null'),
    ).toEqual({ tab: 'archive', focusedWorkspaceId: null })

    view.unmount()
    await first.ctx.fiber.dispose()

    const second = await setupPluginHost()
    activeContexts.push(second.ctx)
    render(second.ctx.slots.renderSlot('root', {}))
    await screen.findByText('Archived chat A')
    expect(
      screen
        .getByRole('tab', { name: 'Archive Cleanup' })
        .getAttribute('aria-selected'),
    ).toBe('true')

    fireEvent.click(screen.getByRole('tab', { name: 'Legacy Cleanup' }))
    await screen.findByText('Legacy chat A')
    expect(
      JSON.parse(localStorage.getItem('dsh.session-manager.tab.v1') ?? 'null'),
    ).toEqual({ tab: 'oldGenerations', focusedWorkspaceId: null })
  })

  it('renders upgrade candidates sorted by size with archived/in-use badges and the old-generation summary', async () => {
    const fetchMock = installFetch({
      [API_ENDPOINTS.getStatus]: () =>
        jsonResponse({ ok: true, data: baseStatus }),
      [API_ENDPOINTS.scanUpgrade]: () =>
        jsonResponse({ ok: true, data: upgradeScan }),
      [API_ENDPOINTS.scanOldGenerations]: () =>
        jsonResponse({ ok: true, data: oldGenScan }),
    })
    const { ctx } = await setupPluginHost()
    activeContexts.push(ctx)
    render(ctx.slots.renderSlot('root', {}))

    await screen.findByText('Active chat')

    expect(
      document.querySelector(
        'main.dsm-page.dsm-page--embedded[data-dsm-settings-root]',
      ),
    ).not.toBeNull()
    expect(
      screen.queryByRole('heading', { name: 'Session Manager' }),
    ).toBeNull()
    const sections = Array.from(
      document.querySelectorAll('section.dsm-section'),
    )
    expect(sections).toHaveLength(1)
    expect(
      within(sections[0] as HTMLElement).getByRole('heading', {
        name: 'Format upgrade',
      }),
    ).toBeTruthy()

    const metricLabels = Array.from(
      document.querySelectorAll('.dsm-metric-label'),
    ).map((element) => element.textContent)
    expect(metricLabels).toEqual([
      'Stored sessions',
      'Already current',
      'Need upgrade',
      'In use',
    ])
    const metricValues = Array.from(
      document.querySelectorAll('.dsm-metric-value'),
    ).map((element) => element.textContent)
    expect(metricValues).toEqual(['10', '7', '3', '1'])

    const upgradeRows = Array.from(
      sections[0]?.querySelectorAll('.dsm-list-row') ?? [],
    )
    expect(upgradeRows).toHaveLength(3)
    expect(
      upgradeRows.map(
        (row) => row.querySelector('.dsm-row-title')?.textContent,
      ),
    ).toEqual(['Untitled session', 'Active chat', 'Archived chat'])

    const inUseCheckbox = within(upgradeRows[0] as HTMLElement).getByLabelText(
      'Select session ' + shortId('sess-inuse-3'),
    ) as HTMLInputElement
    expect(inUseCheckbox.disabled).toBe(true)
    expect(
      within(upgradeRows[0] as HTMLElement).getByText(
        'This session is currently in use and will be skipped by the upgrade.',
      ),
    ).toBeTruthy()
    const activeCheckbox = within(upgradeRows[1] as HTMLElement).getByLabelText(
      'Select session ' + shortId('sess-active-1'),
    ) as HTMLInputElement
    expect(activeCheckbox.disabled).toBe(false)

    expect(screen.getAllByText('Archived').length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText('In use').length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText('Subagent')).toHaveLength(1)
    expect(screen.getAllByText('Side')).toHaveLength(1)
    expect(screen.getByText('v3 → v4')).toBeTruthy()
    expect(screen.getByText('v0 → v4')).toBeTruthy()
    expect(screen.getByText('v2 → v4')).toBeTruthy()
    expect(screen.queryByText('Migration required')).toBeNull()
    expect(
      screen.queryByText('/sessions/sess-active-1/session.v3.jsonl.zstd'),
    ).toBeNull()
    expect(screen.queryByText(shortId('sess-active-1'))).toBeNull()
    expect(screen.queryByText('sess-active-1')).toBeNull()
    const showUpgradeDetails = screen.getByRole('button', {
      name: 'Show details for Active chat',
    })
    expect(showUpgradeDetails.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(showUpgradeDetails)
    expect(
      screen
        .getByRole('button', { name: 'Hide details for Active chat' })
        .getAttribute('aria-expanded'),
    ).toBe('true')
    expect(screen.getByText('sess-active-1')).toBeTruthy()
    expect(
      screen.getByText('/sessions/sess-active-1/session.v3.jsonl.zstd'),
    ).toBeTruthy()
    fireEvent.click(
      screen.getByRole('button', { name: 'Hide details for Active chat' }),
    )
    expect(screen.queryByText('sess-active-1')).toBeNull()
    expect(screen.getByText('2 KB').closest('.dsm-row-size')).not.toBeNull()

    fireEvent.click(screen.getByRole('tab', { name: 'Legacy Cleanup' }))
    await screen.findByText('Legacy chat A')

    const oldGenSections = Array.from(
      document.querySelectorAll('section.dsm-section'),
    )
    expect(oldGenSections).toHaveLength(1)
    expect(
      within(oldGenSections[0] as HTMLElement).getByRole('heading', {
        name: 'Old generation cleanup',
      }),
    ).toBeTruthy()
    expect(
      Array.from(document.querySelectorAll('.dsm-metric-label')).map(
        (element) => element.textContent,
      ),
    ).toEqual(['Affected sessions', 'Legacy files', 'Reclaimable space'])
    expect(
      Array.from(document.querySelectorAll('.dsm-metric-value')).map(
        (element) => element.textContent,
      ),
    ).toEqual(['2', '3', '3.5 KB'])

    const oldGenRows = Array.from(
      oldGenSections[0]?.querySelectorAll('.dsm-list-row') ?? [],
    )
    expect(oldGenRows).toHaveLength(2)
    expect(
      oldGenRows.map((row) => row.querySelector('.dsm-row-title')?.textContent),
    ).toEqual(['Legacy chat A', 'Legacy chat B'])
    expect(
      within(oldGenRows[0] as HTMLElement).getByText('2 legacy file(s)'),
    ).toBeTruthy()
    expect(screen.getAllByText('Current v4')).toHaveLength(2)
    expect(screen.getAllByText('Current v4')[0]?.getAttribute('title')).toBe(
      '/sessions/sess-legacy-1/session.v4.jsonl.zstd',
    )
    expect(oldGenRows[0]?.querySelector('.dsm-drawer')).toBeNull()
    expect(screen.queryByText(shortId('sess-legacy-1'))).toBeNull()
    expect(screen.queryByText('sess-legacy-1')).toBeNull()

    const showLegacy = screen.getByRole('button', {
      name: 'Show legacy files for Legacy chat A',
    })
    expect(showLegacy.textContent).toContain('Show')
    expect(showLegacy.textContent).not.toContain('Legacy chat A')

    const statusCall = fetchMock.mock.calls.find(([input]) =>
      String(input).endsWith(API_ENDPOINTS.getStatus),
    )
    expect(statusCall?.[1]).toMatchObject({
      method: 'GET',
      credentials: 'same-origin',
    })
    expect(statusCall?.[1]?.headers).toMatchObject({
      Accept: 'application/json',
    })
  })

  it('sorts upgrade candidates by size, creation time, and title, keeping null creation times last', async () => {
    installFetch({
      [API_ENDPOINTS.getStatus]: () =>
        jsonResponse({ ok: true, data: baseStatus }),
      [API_ENDPOINTS.scanUpgrade]: () =>
        jsonResponse({ ok: true, data: upgradeScan }),
      [API_ENDPOINTS.scanOldGenerations]: () =>
        jsonResponse({ ok: true, data: oldGenScan }),
    })
    const { ctx } = await setupPluginHost()
    activeContexts.push(ctx)
    render(ctx.slots.renderSlot('root', {}))

    await screen.findByText('Active chat')
    const sortSelect = () =>
      screen.getByRole('combobox', { name: 'Sort list' }) as HTMLSelectElement
    const titles = () =>
      Array.from(document.querySelectorAll('.dsm-list-row .dsm-row-title')).map(
        (element) => element.textContent,
      )

    expect(sortSelect().value).toBe('size-desc')
    expect(titles()).toEqual([
      'Untitled session',
      'Active chat',
      'Archived chat',
    ])

    const cases: readonly [string, readonly string[]][] = [
      ['size-asc', ['Archived chat', 'Active chat', 'Untitled session']],
      ['created-desc', ['Archived chat', 'Active chat', 'Untitled session']],
      ['created-asc', ['Active chat', 'Archived chat', 'Untitled session']],
      ['title-asc', ['Active chat', 'Archived chat', 'Untitled session']],
      ['title-desc', ['Untitled session', 'Archived chat', 'Active chat']],
      ['size-desc', ['Untitled session', 'Active chat', 'Archived chat']],
    ]
    for (const [value, expected] of cases) {
      fireEvent.change(sortSelect(), { target: { value } })
      expect(sortSelect().value).toBe(value)
      expect(titles()).toEqual(expected)
    }
  })

  it('inverts the upgrade selection over selectable visible candidates only', async () => {
    installFetch({
      [API_ENDPOINTS.getStatus]: () =>
        jsonResponse({ ok: true, data: baseStatus }),
      [API_ENDPOINTS.scanUpgrade]: () =>
        jsonResponse({ ok: true, data: upgradeScan }),
      [API_ENDPOINTS.scanOldGenerations]: () =>
        jsonResponse({ ok: true, data: oldGenScan }),
    })
    const { ctx } = await setupPluginHost()
    activeContexts.push(ctx)
    render(ctx.slots.renderSlot('root', {}))

    await screen.findByText('Active chat')
    const checkbox = (id: string) =>
      screen.getByLabelText('Select session ' + shortId(id)) as HTMLInputElement
    expect(checkbox('sess-inuse-3').disabled).toBe(true)

    fireEvent.click(checkbox('sess-active-1'))
    expect(screen.getByText('1 of 2 selected')).toBeTruthy()
    expect(checkbox('sess-active-1').checked).toBe(true)
    expect(checkbox('sess-archived-2').checked).toBe(false)
    expect(
      screen.getByRole('button', { name: 'Upgrade selected (1)' }),
    ).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Invert selection' }))
    expect(screen.getByText('1 of 2 selected')).toBeTruthy()
    expect(checkbox('sess-active-1').checked).toBe(false)
    expect(checkbox('sess-archived-2').checked).toBe(true)
    expect(checkbox('sess-inuse-3').checked).toBe(false)
    expect(checkbox('sess-inuse-3').disabled).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Invert selection' }))
    expect(screen.getByText('1 of 2 selected')).toBeTruthy()
    expect(checkbox('sess-active-1').checked).toBe(true)
    expect(checkbox('sess-archived-2').checked).toBe(false)
    expect(checkbox('sess-inuse-3').checked).toBe(false)
  })

  it('renders an em-dash version transition when the stored version is unknown', async () => {
    const unknownCandidate: UpgradeCandidate = {
      sessionId: 'sess-unknown-9',
      title: 'Unknown format chat',
      cwd: '/workspace/unknown',
      origin: null,
      parentSessionId: null,
      archived: false,
      inUse: false,
      storedVersion: null,
      targetVersion: 4,
      formatStatus: 'migration-required',
      path: '/sessions/sess-unknown-9/session.jsonl',
      sizeBytes: 512,
      createdAt: null,
    }
    installFetch({
      [API_ENDPOINTS.getStatus]: () =>
        jsonResponse({ ok: true, data: baseStatus }),
      [API_ENDPOINTS.scanUpgrade]: () =>
        jsonResponse({
          ok: true,
          data: {
            ...upgradeScan,
            candidates: [unknownCandidate],
            totalSessions: 1,
            currentSessions: 0,
            inUseCount: 0,
          },
        }),
      [API_ENDPOINTS.scanOldGenerations]: () =>
        jsonResponse({ ok: true, data: oldGenScan }),
    })
    const { ctx } = await setupPluginHost()
    activeContexts.push(ctx)
    render(ctx.slots.renderSlot('root', {}))

    await screen.findByText('Unknown format chat')
    expect(screen.getByText('— → v4')).toBeTruthy()
    expect(screen.getByText('512 B').closest('.dsm-row-size')).not.toBeNull()
    expect(screen.queryByText('Migration required')).toBeNull()
    expect(screen.queryByText('v → v4')).toBeNull()
    expect(
      screen.queryByText('/sessions/sess-unknown-9/session.jsonl'),
    ).toBeNull()
  })

  it('runs the selected upgrade, polls progress until completion, itemizes outcomes, and rescans both sections', async () => {
    let upgradeScanCalls = 0
    let oldGenScanCalls = 0
    let jobCalls = 0
    let runBody: unknown = null
    let currentSummary: UpgradeJobSummary | null = null

    const completedJob: UpgradeJobSnapshot = {
      status: 'completed',
      total: 2,
      completed: 2,
      succeeded: 1,
      skipped: 1,
      failed: 0,
      currentId: null,
      startedAt: 1_700_000_300_000,
      finishedAt: 1_700_000_302_500,
      requestedIds: ['sess-active-1'],
      cancelRequested: false,
      error: null,
      results: [
        {
          sessionId: 'sess-active-1',
          outcome: 'upgraded',
          message: null,
          path: '/sessions/sess-active-1/session.v3.jsonl.zstd',
          startedAt: 1_700_000_300_000,
          finishedAt: 1_700_000_300_100,
          durationMs: 100,
        },
        {
          sessionId: 'sess-archived-2',
          outcome: 'skipped_in_use',
          message: 'Session is open in another window',
          path: '/sessions/sess-archived-2/session.jsonl',
          startedAt: 1_700_000_300_100,
          finishedAt: 1_700_000_300_200,
          durationMs: 100,
        },
        {
          sessionId: 'sess-corrupt-9',
          outcome: 'corrupt',
          message: 'Unexpected token in header',
          path: '/sessions/sess-corrupt-9/session.v1.jsonl',
          startedAt: 1_700_000_300_200,
          finishedAt: 1_700_000_300_250,
          durationMs: 50,
        },
        {
          sessionId: 'sess-old-7',
          outcome: 'unsupported',
          message: 'Unknown event type',
          path: '/sessions/sess-old-7/session.jsonl',
          startedAt: 1_700_000_300_250,
          finishedAt: 1_700_000_300_300,
          durationMs: 50,
        },
      ],
    }
    const runningJob1: UpgradeJobSnapshot = {
      ...completedJob,
      status: 'running',
      completed: 0,
      succeeded: 0,
      skipped: 0,
      failed: 0,
      currentId: 'sess-active-1',
      finishedAt: null,
      results: [],
    }
    const runningJob2: UpgradeJobSnapshot = {
      ...completedJob,
      status: 'running',
      completed: 1,
      succeeded: 1,
      skipped: 0,
      failed: 0,
      currentId: 'sess-archived-2',
      finishedAt: null,
      results: completedJob.results.slice(0, 1),
    }

    const fetchMock = installFetch({
      [API_ENDPOINTS.getStatus]: () =>
        jsonResponse({
          ok: true,
          data: { ...baseStatus, upgradeJob: currentSummary },
        }),
      [API_ENDPOINTS.scanUpgrade]: () => {
        upgradeScanCalls += 1
        return jsonResponse({
          ok: true,
          data:
            upgradeScanCalls === 1
              ? upgradeScan
              : {
                  ...upgradeScan,
                  candidates: [],
                  totalSessions: 10,
                  currentSessions: 10,
                  inUseCount: 0,
                },
        })
      },
      [API_ENDPOINTS.scanOldGenerations]: () => {
        oldGenScanCalls += 1
        return jsonResponse({ ok: true, data: oldGenScan })
      },
      [API_ENDPOINTS.startUpgrade]: (init) => {
        runBody = JSON.parse(String(init?.body ?? '{}'))
        currentSummary = summaryOf(runningJob1)
        return jsonResponse({ ok: true, data: runningJob1 })
      },
      [API_ENDPOINTS.getUpgradeJob]: () => {
        jobCalls += 1
        const snapshot = jobCalls === 1 ? runningJob2 : completedJob
        currentSummary = summaryOf(snapshot)
        return jsonResponse({ ok: true, data: snapshot })
      },
    })
    const { ctx } = await setupPluginHost()
    activeContexts.push(ctx)
    render(ctx.slots.renderSlot('root', {}))

    await screen.findByText('Active chat')
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(
      screen.getByLabelText('Select session ' + shortId('sess-active-1')),
    )
    expect(screen.getByText('1 of 2 selected')).toBeTruthy()
    const upgradeSelected = screen.getByRole('button', {
      name: 'Upgrade selected (1)',
    })
    expect((upgradeSelected as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(upgradeSelected)

    await waitFor(() => {
      expect(runBody).toEqual({ sessionIds: ['sess-active-1'] })
    })
    const progress = await screen.findByRole('progressbar')
    expect(progress.getAttribute('aria-valuemax')).toBe('2')
    expect(
      screen.getByRole('region', { name: 'Upgrade progress' }),
    ).toBeTruthy()
    await screen.findByText(/^Upgrading /)
    expect(screen.queryByRole('dialog')).toBeNull()

    await screen.findByText('Completed', {}, { timeout: 5000 })

    const failureBanner = screen.getByRole('alert')
    expect(within(failureBanner).getByText('Upgraded: 1')).toBeTruthy()
    expect(within(failureBanner).getByText('Skipped (in use): 1')).toBeTruthy()
    expect(within(failureBanner).getByText('Corrupt: 1')).toBeTruthy()
    expect(within(failureBanner).getByText('Unsupported: 1')).toBeTruthy()
    expect(
      within(failureBanner).getByText('Unexpected token in header'),
    ).toBeTruthy()
    expect(within(failureBanner).getByText('Unknown event type')).toBeTruthy()
    const corruptPath = within(failureBanner).getByText('session.v1.jsonl')
    expect(corruptPath.getAttribute('title')).toBe(
      '/sessions/sess-corrupt-9/session.v1.jsonl',
    )
    expect(failureBanner.querySelector('.dsm-outcome-list')).not.toBeNull()
    expect(
      within(failureBanner).getByRole('button', { name: 'Retry failed items' }),
    ).toBeTruthy()

    await waitFor(() => {
      expect(upgradeScanCalls).toBeGreaterThanOrEqual(2)
    })
    expect(oldGenScanCalls).toBe(0)
    fireEvent.click(screen.getByRole('tab', { name: 'Legacy Cleanup' }))
    await screen.findByText('Legacy chat A')
    expect(oldGenScanCalls).toBe(1)

    const startCall = fetchMock.mock.calls.find(([input]) =>
      String(input).endsWith(API_ENDPOINTS.startUpgrade),
    )
    expect(startCall?.[1]).toMatchObject({
      method: 'POST',
      credentials: 'same-origin',
    })
    expect(startCall?.[1]?.headers).toMatchObject({
      Accept: 'application/json',
      'Content-Type': 'application/json',
    })
  })

  it('starts an upgrade for all candidates, cancels it, and reports the cancelled state', async () => {
    let jobCalls = 0
    let runBody: unknown = null
    let cancelBody: unknown = null
    let currentSummary: UpgradeJobSummary | null = null
    const runningJob: UpgradeJobSnapshot = {
      status: 'running',
      total: 3,
      completed: 0,
      succeeded: 0,
      skipped: 0,
      failed: 0,
      currentId: 'sess-active-1',
      startedAt: 1_700_000_400_000,
      finishedAt: null,
      requestedIds: null,
      cancelRequested: false,
      error: null,
      results: [],
    }
    const cancelRequestedJob: UpgradeJobSnapshot = {
      ...runningJob,
      cancelRequested: true,
    }
    const cancelledJob: UpgradeJobSnapshot = {
      ...runningJob,
      status: 'cancelled',
      completed: 1,
      succeeded: 1,
      finishedAt: 1_700_000_400_500,
      cancelRequested: true,
      results: [
        {
          sessionId: 'sess-active-1',
          outcome: 'upgraded',
          message: null,
          path: '/sessions/sess-active-1/session.v3.jsonl.zstd',
          startedAt: 1_700_000_400_000,
          finishedAt: 1_700_000_400_500,
          durationMs: 500,
        },
      ],
    }
    const fetchMock = installFetch({
      [API_ENDPOINTS.getStatus]: () =>
        jsonResponse({
          ok: true,
          data: { ...baseStatus, upgradeJob: currentSummary },
        }),
      [API_ENDPOINTS.scanUpgrade]: () =>
        jsonResponse({ ok: true, data: upgradeScan }),
      [API_ENDPOINTS.scanOldGenerations]: () =>
        jsonResponse({ ok: true, data: oldGenScan }),
      [API_ENDPOINTS.startUpgrade]: (init) => {
        runBody = JSON.parse(String(init?.body ?? '{}'))
        currentSummary = summaryOf(runningJob)
        return jsonResponse({ ok: true, data: runningJob })
      },
      [API_ENDPOINTS.cancelUpgrade]: (init) => {
        cancelBody = JSON.parse(String(init?.body ?? '{}'))
        currentSummary = summaryOf(cancelRequestedJob)
        return jsonResponse({ ok: true, data: cancelRequestedJob })
      },
      [API_ENDPOINTS.getUpgradeJob]: () => {
        jobCalls += 1
        const snapshot = jobCalls === 1 ? cancelRequestedJob : cancelledJob
        currentSummary = summaryOf(snapshot)
        return jsonResponse({ ok: true, data: snapshot })
      },
    })
    const { ctx } = await setupPluginHost()
    activeContexts.push(ctx)
    render(ctx.slots.renderSlot('root', {}))

    await screen.findByText('Active chat')
    fireEvent.click(screen.getByRole('button', { name: 'Upgrade all (2)' }))
    await waitFor(() => {
      expect(runBody).toEqual({})
    })
    const cancelButton = await screen.findByRole('button', {
      name: 'Cancel upgrade',
    })
    fireEvent.click(cancelButton)
    await waitFor(() => {
      expect(cancelBody).toEqual({})
    })
    await screen.findByText(/Cancellation requested…/)
    await screen.findByText('Cancelled', {}, { timeout: 5000 })
    expect(screen.getByText('1 upgraded · 0 skipped · 0 failed')).toBeTruthy()

    const cancelCall = fetchMock.mock.calls.find(([input]) =>
      String(input).endsWith(API_ENDPOINTS.cancelUpgrade),
    )
    expect(cancelCall?.[1]).toMatchObject({
      method: 'POST',
      credentials: 'same-origin',
    })
    expect(cancelCall?.[1]?.headers).toMatchObject({
      Accept: 'application/json',
      'Content-Type': 'application/json',
    })
  })

  it('expands a session from its blank row area while keeping checkbox and expand button isolated', async () => {
    installFetch({
      [API_ENDPOINTS.getStatus]: () =>
        jsonResponse({ ok: true, data: baseStatus }),
      [API_ENDPOINTS.scanUpgrade]: () =>
        jsonResponse({ ok: true, data: upgradeScan }),
      [API_ENDPOINTS.scanOldGenerations]: () =>
        jsonResponse({ ok: true, data: oldGenScan }),
    })
    const { ctx } = await setupPluginHost()
    activeContexts.push(ctx)
    render(ctx.slots.renderSlot('root', {}))

    await screen.findByText('Active chat')
    fireEvent.click(screen.getByRole('tab', { name: 'Legacy Cleanup' }))
    await screen.findByText('Legacy chat A')
    const showFiles = () =>
      screen.getByRole('button', {
        name: 'Show legacy files for Legacy chat A',
      })
    const hideFiles = () =>
      screen.getByRole('button', {
        name: 'Hide legacy files for Legacy chat A',
      })
    const row = () =>
      screen.getByText('Legacy chat A').closest('.dsm-list-row') as HTMLElement

    expect(row().classList.contains('dsm-list-row--oldgen')).toBe(true)
    expect(showFiles().getAttribute('aria-expanded')).toBe('false')
    expect(document.querySelector('.dsm-drawer')).toBeNull()

    // Clicking the row's blank / non-interactive area toggles the drawer.
    expect(screen.queryByText('sess-legacy-1')).toBeNull()
    fireEvent.click(row())
    expect(hideFiles().getAttribute('aria-expanded')).toBe('true')
    expect(document.querySelectorAll('.dsm-drawer')).toHaveLength(1)
    expect(screen.getByText('sess-legacy-1')).toBeTruthy()
    fireEvent.click(row())
    expect(showFiles().getAttribute('aria-expanded')).toBe('false')
    expect(document.querySelector('.dsm-drawer')).toBeNull()
    expect(screen.queryByText('sess-legacy-1')).toBeNull()

    // Clicking the checkbox only changes selection, never expansion.
    const checkbox = within(row()).getByLabelText(
      'Select session ' + shortId('sess-legacy-1'),
    ) as HTMLInputElement
    expect(checkbox.checked).toBe(false)
    fireEvent.click(checkbox)
    expect(checkbox.checked).toBe(true)
    expect(row().getAttribute('data-selected')).toBe('true')
    expect(showFiles().getAttribute('aria-expanded')).toBe('false')
    expect(document.querySelector('.dsm-drawer')).toBeNull()

    // The expand button still toggles exactly once per click.
    fireEvent.click(showFiles())
    expect(hideFiles().getAttribute('aria-expanded')).toBe('true')
    expect(document.querySelectorAll('.dsm-drawer')).toHaveLength(1)
    fireEvent.click(hideFiles())
    expect(showFiles().getAttribute('aria-expanded')).toBe('false')
    expect(document.querySelector('.dsm-drawer')).toBeNull()

    // Clicking inside the expanded drawer does not collapse it.
    fireEvent.click(showFiles())
    const drawer = document.querySelector('.dsm-drawer')
    expect(drawer).not.toBeNull()
    fireEvent.click(drawer as Element)
    expect(document.querySelector('.dsm-drawer')).not.toBeNull()
    fireEvent.click(
      within(drawer as HTMLElement).getByText('session.v3.jsonl.zstd'),
    )
    expect(hideFiles().getAttribute('aria-expanded')).toBe('true')
    expect(document.querySelector('.dsm-drawer')).not.toBeNull()
  })

  it('confirms old-generation cleanup with an accessible modal, executes it, shows the result, and refreshes', async () => {
    let scanCalls = 0
    let cleanBody: unknown = null
    const cleanResult: OldGenerationCleanResult = {
      deletedFiles: 2,
      freedBytes: 2560,
      skipped: [
        {
          sessionId: 'sess-legacy-2',
          path: '/sessions/sess-legacy-2/session.v3.jsonl.zstd',
          reason: 'in_use',
          message: 'Session is currently in use',
        },
      ],
      errors: [
        {
          sessionId: 'sess-legacy-1',
          path: '/sessions/sess-legacy-1/session.jsonl',
          message: 'EACCES: permission denied',
        },
      ],
      cleanedSessionIds: ['sess-legacy-1'],
    }
    const fetchMock = installFetch({
      [API_ENDPOINTS.getStatus]: () =>
        jsonResponse({ ok: true, data: baseStatus }),
      [API_ENDPOINTS.scanUpgrade]: () =>
        jsonResponse({
          ok: true,
          data: {
            ...upgradeScan,
            candidates: [],
            totalSessions: 0,
            currentSessions: 0,
            inUseCount: 0,
          },
        }),
      [API_ENDPOINTS.scanOldGenerations]: () => {
        scanCalls += 1
        return jsonResponse({
          ok: true,
          data:
            scanCalls === 1
              ? oldGenScan
              : { ...oldGenScan, sessions: [], totalFiles: 0, totalBytes: 0 },
        })
      },
      [API_ENDPOINTS.cleanOldGenerations]: (init) => {
        cleanBody = JSON.parse(String(init?.body ?? '{}'))
        return jsonResponse({ ok: true, data: cleanResult })
      },
    })
    const { ctx } = await setupPluginHost()
    activeContexts.push(ctx)
    render(ctx.slots.renderSlot('root', {}))

    await screen.findByText('Format upgrade')
    fireEvent.click(screen.getByRole('tab', { name: 'Legacy Cleanup' }))
    await screen.findByText('Legacy chat A')
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Show legacy files for Legacy chat A',
      }),
    )
    const hideLegacy = screen.getByRole('button', {
      name: 'Hide legacy files for Legacy chat A',
    })
    expect(hideLegacy.getAttribute('aria-expanded')).toBe('true')
    expect(hideLegacy.textContent).toContain('Hide')
    expect(hideLegacy.textContent).not.toContain('Legacy chat A')
    expect(screen.getByText('session.v3.jsonl.zstd')).toBeTruthy()
    expect(screen.getByText('session.jsonl')).toBeTruthy()
    expect(screen.getByText('Legacy v3')).toBeTruthy()
    expect(screen.getByText('Legacy v0')).toBeTruthy()
    expect(screen.getByText('2 KB')).toBeTruthy()
    expect(screen.getByText('512 B')).toBeTruthy()
    expect(
      screen.getByText('session.v3.jsonl.zstd').getAttribute('title'),
    ).toBe('/sessions/sess-legacy-1/session.v3.jsonl.zstd')
    expect(document.querySelector('.dsm-drawer-foot')?.textContent).toBe(
      '/sessions/sess-legacy-1/session.v4.jsonl.zstd',
    )

    const legacyRow = screen
      .getByText('Legacy chat A')
      .closest('.dsm-list-row') as HTMLElement
    fireEvent.click(
      within(legacyRow).getByLabelText(
        'Select session ' + shortId('sess-legacy-1'),
      ),
    )
    const cleanSelected = screen.getByRole('button', {
      name: 'Clean selected (1)',
    })
    expect((cleanSelected as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(cleanSelected)

    const dialog = await screen.findByRole('dialog')
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(
      within(dialog).getByText('Delete legacy generation files?'),
    ).toBeTruthy()
    expect(
      within(dialog).getByText(
        'This permanently deletes 2 legacy file(s) from 1 session(s) and frees 2.5 KB.',
      ),
    ).toBeTruthy()
    expect(
      within(dialog).getByText(
        'Only legacy generation files are deleted. Current v4 files and session.lock are never touched.',
      ),
    ).toBeTruthy()
    expect(dialog.querySelector('.dsm-irreversible-strip')).toBeNull()
    const confirmCleanup = within(dialog).getByRole('button', {
      name: 'Clean 2 legacy file(s)',
    }) as HTMLButtonElement
    expect(confirmCleanup.disabled).toBe(false)

    // Escape closes the dialog without issuing the destructive request.
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull()
    })
    expect(cleanBody).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Clean selected (1)' }))
    const dialogAgain = await screen.findByRole('dialog')
    fireEvent.click(
      within(dialogAgain).getByRole('button', {
        name: 'Clean 2 legacy file(s)',
      }),
    )

    await waitFor(() => {
      expect(cleanBody).toEqual({ sessionIds: ['sess-legacy-1'] })
    })
    const resultBanner = await screen.findByRole('alert')
    expect(within(resultBanner).getByText('Cleanup complete')).toBeTruthy()
    expect(
      within(resultBanner).getByText('Deleted 2 file(s) and freed 2.5 KB.'),
    ).toBeTruthy()
    expect(within(resultBanner).getByText('Skipped sessions')).toBeTruthy()
    expect(within(resultBanner).getByText('In use')).toBeTruthy()
    expect(
      within(resultBanner).getByText('Session is currently in use'),
    ).toBeTruthy()
    expect(within(resultBanner).getByText('File errors')).toBeTruthy()
    expect(
      within(resultBanner).getByText('EACCES: permission denied'),
    ).toBeTruthy()
    // Skipped and error lists render inside the bounded result banner.
    expect(resultBanner.querySelectorAll('.dsm-outcome-list')).toHaveLength(2)

    await waitFor(() => {
      expect(scanCalls).toBeGreaterThanOrEqual(2)
    })
    await screen.findByText('No legacy generation files were found.')

    const cleanCall = fetchMock.mock.calls.find(([input]) =>
      String(input).endsWith(API_ENDPOINTS.cleanOldGenerations),
    )
    expect(cleanCall?.[1]).toMatchObject({
      method: 'POST',
      credentials: 'same-origin',
    })
    expect(cleanCall?.[1]?.headers).toMatchObject({
      Accept: 'application/json',
      'Content-Type': 'application/json',
    })
  })

  it('sorts old-generation sessions by size, legacy file count, and title', async () => {
    const sortSessions: OldGenerationSessionItem[] = [
      {
        sessionId: 'sess-sort-beta',
        title: 'Beta chat',
        cwd: '/workspace/beta',
        archived: false,
        currentVersion: 4,
        currentPath: '/sessions/sess-sort-beta/session.v4.jsonl.zstd',
        files: [],
        fileCount: 1,
        totalBytes: 3000,
      },
      {
        sessionId: 'sess-sort-alpha',
        title: 'Alpha chat',
        cwd: '/workspace/alpha',
        archived: false,
        currentVersion: 4,
        currentPath: '/sessions/sess-sort-alpha/session.v4.jsonl.zstd',
        files: [],
        fileCount: 3,
        totalBytes: 1000,
      },
      {
        sessionId: 'sess-sort-gamma',
        title: 'Gamma chat',
        cwd: '/workspace/gamma',
        archived: true,
        currentVersion: 4,
        currentPath: '/sessions/sess-sort-gamma/session.v4.jsonl.zstd',
        files: [],
        fileCount: 2,
        totalBytes: 2000,
      },
    ]
    const sortScan: OldGenerationScanResult = {
      backend: 'jsonl',
      sessions: sortSessions,
      totalFiles: 6,
      totalBytes: 6000,
      scannedAt: 1_700_000_200_000,
    }
    installFetch({
      [API_ENDPOINTS.getStatus]: () =>
        jsonResponse({ ok: true, data: baseStatus }),
      [API_ENDPOINTS.scanUpgrade]: () =>
        jsonResponse({ ok: true, data: upgradeScan }),
      [API_ENDPOINTS.scanOldGenerations]: () =>
        jsonResponse({ ok: true, data: sortScan }),
    })
    const { ctx } = await setupPluginHost()
    activeContexts.push(ctx)
    render(ctx.slots.renderSlot('root', {}))

    await screen.findByText('Active chat')
    fireEvent.click(screen.getByRole('tab', { name: 'Legacy Cleanup' }))
    await screen.findByText('Beta chat')
    const sortSelect = () =>
      screen.getByRole('combobox', { name: 'Sort list' }) as HTMLSelectElement
    const titles = () =>
      Array.from(
        document.querySelectorAll('.dsm-list-row--oldgen .dsm-row-title'),
      ).map((element) => element.textContent)

    expect(sortSelect().value).toBe('size-desc')
    expect(titles()).toEqual(['Beta chat', 'Gamma chat', 'Alpha chat'])

    const cases: readonly [string, readonly string[]][] = [
      ['size-asc', ['Alpha chat', 'Gamma chat', 'Beta chat']],
      ['files-desc', ['Alpha chat', 'Gamma chat', 'Beta chat']],
      ['files-asc', ['Beta chat', 'Gamma chat', 'Alpha chat']],
      ['title-asc', ['Alpha chat', 'Beta chat', 'Gamma chat']],
      ['title-desc', ['Gamma chat', 'Beta chat', 'Alpha chat']],
      ['size-desc', ['Beta chat', 'Gamma chat', 'Alpha chat']],
    ]
    for (const [value, expected] of cases) {
      fireEvent.change(sortSelect(), { target: { value } })
      expect(sortSelect().value).toBe(value)
      expect(titles()).toEqual(expected)
    }
  })

  it('inverts the old-generation selection and keeps the selected clean count in sync', async () => {
    installFetch({
      [API_ENDPOINTS.getStatus]: () =>
        jsonResponse({ ok: true, data: baseStatus }),
      [API_ENDPOINTS.scanUpgrade]: () =>
        jsonResponse({ ok: true, data: upgradeScan }),
      [API_ENDPOINTS.scanOldGenerations]: () =>
        jsonResponse({ ok: true, data: oldGenScan }),
    })
    const { ctx } = await setupPluginHost()
    activeContexts.push(ctx)
    render(ctx.slots.renderSlot('root', {}))

    await screen.findByText('Active chat')
    fireEvent.click(screen.getByRole('tab', { name: 'Legacy Cleanup' }))
    await screen.findByText('Legacy chat A')
    const checkbox = (title: string) => {
      const row = screen
        .getByText(title)
        .closest('.dsm-list-row') as HTMLElement
      return within(row).getByRole('checkbox') as HTMLInputElement
    }

    fireEvent.click(checkbox('Legacy chat A'))
    expect(screen.getByText('1 of 2 selected')).toBeTruthy()
    expect(
      screen.getByRole('button', { name: 'Clean selected (1)' }),
    ).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Invert selection' }))
    expect(screen.getByText('1 of 2 selected')).toBeTruthy()
    expect(checkbox('Legacy chat A').checked).toBe(false)
    expect(checkbox('Legacy chat B').checked).toBe(true)
    expect(
      screen.getByRole('button', { name: 'Clean selected (1)' }),
    ).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Invert selection' }))
    expect(screen.getByText('1 of 2 selected')).toBeTruthy()
    expect(checkbox('Legacy chat A').checked).toBe(true)
    expect(checkbox('Legacy chat B').checked).toBe(false)
  })

  it('shows the unsupported backend banner and disables write actions', async () => {
    const unsupportedStatus: SessionManagerStatus = {
      ...baseStatus,
      backend: 'unsupported',
      backendDetail: 'SQLite persistence',
      capabilities: {
        ...baseStatus.capabilities,
        upgrade: false,
        oldGenerationsCleanup: false,
      },
    }
    installFetch({
      [API_ENDPOINTS.getStatus]: () =>
        jsonResponse({ ok: true, data: unsupportedStatus }),
      [API_ENDPOINTS.scanUpgrade]: () =>
        jsonResponse({
          ok: true,
          data: { ...upgradeScan, backend: 'unsupported' },
        }),
      [API_ENDPOINTS.scanOldGenerations]: () =>
        jsonResponse({
          ok: true,
          data: { ...oldGenScan, backend: 'unsupported' },
        }),
    })
    const { ctx } = await setupPluginHost()
    activeContexts.push(ctx)
    render(ctx.slots.renderSlot('root', {}))

    await screen.findAllByText('Unsupported storage backend')
    expect(screen.getByText(/Current backend: SQLite persistence/)).toBeTruthy()
    expect(
      screen.getByText('Write actions are disabled for this backend.'),
    ).toBeTruthy()

    const upgradeAll = screen.getByRole('button', {
      name: /Upgrade all/,
    }) as HTMLButtonElement
    expect(upgradeAll.disabled).toBe(true)
    expect(
      (
        screen.getByLabelText(
          'Select session ' + shortId('sess-active-1'),
        ) as HTMLInputElement
      ).disabled,
    ).toBe(true)
    expect(screen.queryByText(/Failed to load upgrade candidates/)).toBeNull()

    fireEvent.click(screen.getByRole('tab', { name: 'Legacy Cleanup' }))
    await screen.findByText('Legacy chat A')
    const cleanAll = screen.getByRole('button', {
      name: /Clean all/,
    }) as HTMLButtonElement
    expect(cleanAll.disabled).toBe(true)
    const legacyRowUnsupported = screen
      .getByText('Legacy chat A')
      .closest('.dsm-list-row') as HTMLElement
    expect(
      (
        within(legacyRowUnsupported).getByLabelText(
          'Select session ' + shortId('sess-legacy-1'),
        ) as HTMLInputElement
      ).disabled,
    ).toBe(true)

    expect(
      screen.queryByText(/Failed to load legacy generation files/),
    ).toBeNull()
  })

  it('switches tabs between active sections and the search tab and follows locale changes', async () => {
    installFetch({
      [API_ENDPOINTS.getStatus]: () =>
        jsonResponse({ ok: true, data: baseStatus }),
      [API_ENDPOINTS.scanUpgrade]: () =>
        jsonResponse({ ok: true, data: upgradeScan }),
      [API_ENDPOINTS.scanOldGenerations]: () =>
        jsonResponse({ ok: true, data: oldGenScan }),
      [API_ENDPOINTS.listArchived]: () =>
        jsonResponse({ ok: true, data: archivedList }),
      [API_ENDPOINTS.getSearchIndexStatus]: () =>
        jsonResponse({ ok: true, data: searchStatus }),
    })
    const { ctx, locale } = await setupPluginHost()
    activeContexts.push(ctx)
    render(ctx.slots.renderSlot('root', {}))

    await screen.findByText('Active chat')
    fireEvent.click(screen.getByRole('tab', { name: /Search & Index/ }))
    await screen.findByText('Advanced Session Search')
    expect(screen.getByText('Workspace Index Management')).toBeTruthy()
    const archiveTab = screen.getByRole('tab', { name: /Archive Cleanup/ })
    expect(archiveTab.textContent).not.toContain('Coming soon')
    fireEvent.click(archiveTab)
    await screen.findByText('Archived chat A')
    expect(screen.getByText('Archive cleanup')).toBeTruthy()
    expect(screen.queryByText(/Coming soon/i)).toBeNull()
    expect(screen.getByText('Subagent ×1')).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: /Format Upgrade/ }))
    await screen.findByText('Active chat')

    act(() => {
      locale.setLocale('zh')
    })
    await screen.findByRole('tab', { name: '格式升级' })
    expect(screen.queryByRole('heading', { name: '会话管家' })).toBeNull()
    expect(screen.getByRole('tab', { name: '格式升级' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: '旧代清理' })).toBeTruthy()
    expect(screen.queryByText(/目标格式/)).toBeNull()
    for (const metric of document.querySelectorAll('.dsm-metric-cell')) {
      expect(metric.querySelector('.dsm-metric-hint')).toBeNull()
      expect(metric.textContent).not.toMatch(/目标格式/)
    }
    fireEvent.click(screen.getByRole('tab', { name: '旧代清理' }))
    await screen.findByText('旧代文件清理')
    const zhExpand = screen.getByRole('button', {
      name: '展开 Legacy chat A 的旧代文件',
    })
    expect(zhExpand.textContent).toContain('展开')
    expect(zhExpand.textContent).not.toContain('Legacy chat A')
  })

  it('renders cached attachment scans immediately without starting a task', async () => {
    const startBodies: unknown[] = []
    installFetch({
      [API_ENDPOINTS.scanAttachments]: () =>
        jsonResponse({ ok: true, data: attachmentScan }),
      [API_ENDPOINTS.startAttachmentsScan]: (init) => {
        startBodies.push(JSON.parse(String(init?.body ?? '{}')))
        return jsonResponse({
          ok: true,
          data: { task: makeTaskSnapshot(), reused: false },
        })
      },
    })
    render(<AttachmentsSection t={enT} />)
    await screen.findByText('No unreferenced attachments found')
    expect(screen.getByText(/^Last scanned /)).toBeTruthy()
    expect(startBodies).toHaveLength(0)
  })

  it('starts attachment background scans on cache miss and forces manual rescans', async () => {
    const onTasksActivity = vi.fn()
    const startBodies: unknown[] = []
    installFetch({
      [API_ENDPOINTS.scanAttachments]: () =>
        jsonResponse({ ok: true, data: null }),
      [API_ENDPOINTS.startAttachmentsScan]: (init) => {
        startBodies.push(JSON.parse(String(init?.body ?? '{}')))
        return jsonResponse({
          ok: true,
          data: { task: makeTaskSnapshot(), reused: false },
        })
      },
    })
    render(<AttachmentsSection t={enT} onTasksActivity={onTasksActivity} />)
    await screen.findByText('Scanning attachments in the background…')
    expect(startBodies).toEqual([{ graceMinutes: 60 }])
    expect(onTasksActivity).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Rescan attachments' }))
    await waitFor(() => {
      expect(startBodies).toHaveLength(2)
    })
    expect(startBodies[1]).toEqual({ graceMinutes: 60, force: true })
    expect(onTasksActivity).toHaveBeenCalledTimes(2)
  })

  it('renders cached old-generation scans and forces background rescans', async () => {
    const onTasksActivity = vi.fn()
    const startBodies: unknown[] = []
    installFetch({
      [API_ENDPOINTS.scanOldGenerations]: () =>
        jsonResponse({ ok: true, data: oldGenScan }),
      [API_ENDPOINTS.startOldGenerationsScan]: (init) => {
        startBodies.push(JSON.parse(String(init?.body ?? '{}')))
        return jsonResponse({
          ok: true,
          data: {
            task: makeTaskSnapshot({
              domain: 'oldGenerations',
              kind: 'oldgen_scan',
              title: 'Scan legacy files',
            }),
            reused: false,
          },
        })
      },
    })
    render(<OldGenerationsSection t={enT} onTasksActivity={onTasksActivity} />)
    await screen.findByText('Legacy chat A')
    expect(screen.getByText(/^Last scanned /)).toBeTruthy()
    expect(startBodies).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: 'Rescan legacy files' }))
    await waitFor(() => {
      expect(startBodies).toHaveLength(1)
    })
    expect(startBodies[0]).toEqual({ force: true })
    expect(onTasksActivity).toHaveBeenCalledTimes(1)
    await screen.findByText('Scanning legacy files in the background…')
  })

  it('starts a background old-generation scan on a cache miss', async () => {
    const startBodies: unknown[] = []
    installFetch({
      [API_ENDPOINTS.scanOldGenerations]: () =>
        jsonResponse({ ok: true, data: null }),
      [API_ENDPOINTS.startOldGenerationsScan]: (init) => {
        startBodies.push(JSON.parse(String(init?.body ?? '{}')))
        return jsonResponse({
          ok: true,
          data: {
            task: makeTaskSnapshot({
              domain: 'oldGenerations',
              kind: 'oldgen_scan',
              title: 'Scan legacy files',
            }),
            reused: false,
          },
        })
      },
    })
    render(<OldGenerationsSection t={enT} />)
    await screen.findByText('Scanning legacy files in the background…')
    expect(startBodies).toEqual([{}])
  })

  it('falls back to direct old-generation scans when the background endpoint is unavailable', async () => {
    let scanCalls = 0
    installFetch({
      [API_ENDPOINTS.scanOldGenerations]: () => {
        scanCalls += 1
        return jsonResponse({
          ok: true,
          data: scanCalls === 1 ? null : oldGenScan,
        })
      },
    })
    render(<OldGenerationsSection t={enT} />)
    await screen.findByText('Legacy chat A')
    expect(scanCalls).toBe(2)
  })
})

describe('client API and formatters', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('sends same-origin JSON headers and unwraps ApiOk envelopes', async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        jsonResponse({ ok: true, data: baseStatus }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const result = await getStatus()
    expect(result).toEqual(baseStatus)
    const firstCall = fetchMock.mock.calls[0]
    const init = firstCall?.[1]
    expect(firstCall?.[0]).toBe(API_ENDPOINTS.getStatus)
    expect(init?.method).toBe('GET')
    expect(init?.credentials).toBe('same-origin')
    expect(init?.headers).toMatchObject({ Accept: 'application/json' })
    expect(init?.body).toBeUndefined()
  })

  it('maps 401 and 403 responses to typed auth errors', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Unauthorized', { status: 401 })),
    )
    await expect(getStatus()).rejects.toMatchObject({
      name: 'SessionManagerApiError',
      code: 'unauthorized',
      status: 401,
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(
          { ok: false, code: 'invalid_request', error: 'nope' },
          403,
        ),
      ),
    )
    await expect(getStatus()).rejects.toMatchObject({
      code: 'forbidden',
      status: 403,
      message: 'nope',
    })
    await expect(getStatus()).rejects.toBeInstanceOf(SessionManagerApiError)
  })

  it('carries ApiErr code, message, and details and POSTs JSON bodies', async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        jsonResponse(
          {
            ok: false,
            code: 'invalid_request',
            error: 'bad ids',
            details: { field: 'sessionIds' },
          },
          400,
        ),
    )
    vi.stubGlobal('fetch', fetchMock)
    await expect(cleanOldGenerations(['sess-legacy-1'])).rejects.toMatchObject({
      code: 'invalid_request',
      status: 400,
      message: 'bad ids',
      details: { field: 'sessionIds' },
    })
    const firstCall = fetchMock.mock.calls[0]
    const init = firstCall?.[1]
    expect(firstCall?.[0]).toBe(API_ENDPOINTS.cleanOldGenerations)
    expect(init?.method).toBe('POST')
    expect(init?.credentials).toBe('same-origin')
    expect(init?.headers).toMatchObject({
      Accept: 'application/json',
      'Content-Type': 'application/json',
    })
    expect(JSON.parse(String(init?.body))).toEqual({
      sessionIds: ['sess-legacy-1'],
    })
  })

  it('formats bytes, timestamps, ids, and versions', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(1024)).toBe('1 KB')
    expect(formatBytes(1536)).toBe('1.5 KB')
    expect(formatBytes(3584)).toBe('3.5 KB')
    expect(formatBytes(1024 * 1024 * 2.5)).toBe('2.5 MB')
    expect(formatBytes(-10)).toBe('0 B')
    expect(formatVersion(4)).toBe('v4')
    expect(formatVersion(null)).toBe('—')
    expect(shortId('abcdefghijkl', 8)).toBe('abcdefgh')
    expect(shortId('short')).toBe('short')
    expect(formatTimestamp(null)).toBe('—')
    expect(formatTimestamp(1_700_000_000_000)).toMatch(
      /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/,
    )
  })
})
