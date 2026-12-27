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
import type {
  ContextMenuTargetMap,
  ContextMenus,
  MenuContribution,
} from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type { IWorkspaces } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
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
  type ArchivedSessionItem,
  type ArchivedSessionsListResult,
  type DeleteCascadeItem,
  type DeleteExecuteRequest,
  type DeleteExecuteResult,
  type DeleteInspectRequest,
  type DeleteInspectResult,
  type DeleteInspectSummary,
  type DeleteRewindBlocker,
  type DeleteScheduleBlocker,
  type DeleteTargetItem,
  type OldGenerationScanResult,
  type SessionManagerStatus,
  type UnarchiveSessionsRequest,
  type UpgradeScanResult,
} from '../src/types.ts'
import * as SessionManagerClient from '../src/client/index.ts'
import {
  executeDelete,
  inspectDelete,
  listArchived,
} from '../src/client/api.ts'
import { createArchiveDeleteDialogStore } from '../src/client/actions/delete-store.ts'
import { DeleteConfirmModal } from '../src/client/actions/DeleteConfirmModal.tsx'
import { ArchiveDeleteSection } from '../src/client/panel/ArchiveDeleteSection.tsx'
import { en } from '../src/client/locale/en.ts'
import { zh } from '../src/client/locale/zh.ts'
import { createTranslator } from '../src/client/locale/index.ts'
import { CSS } from '../src/client/styles.ts'
import { formatTimestamp, shortId } from '../src/client/format.ts'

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

const enT = createTranslator(en)
const zhT = createTranslator(zh)

const baseStatus: SessionManagerStatus = {
  pluginId: PLUGIN_ID,
  version: '0.1.0',
  backend: 'jsonl',
  backendDetail: null,
  capabilities: {
    upgrade: true,
    oldGenerationsCleanup: true,
    archiveDelete: true,
    attachmentCleanup: true,
    rollback: false,
    workspaceSearch: false,
  },
  upgradeJob: null,
}

const emptyUpgradeScan: UpgradeScanResult = {
  backend: 'jsonl',
  candidates: [],
  totalSessions: 0,
  currentSessions: 0,
  inUseCount: 0,
  targetVersion: 4,
  scannedAt: 1_700_000_000_000,
}

const emptyOldGenScan: OldGenerationScanResult = {
  backend: 'jsonl',
  sessions: [],
  totalFiles: 0,
  totalBytes: 0,
  scannedAt: 1_700_000_000_000,
}

function makeArchivedSession(
  overrides: Partial<ArchivedSessionItem> = {},
): ArchivedSessionItem {
  return {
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
    descendants: { subagentCount: 0, sideCount: 0, rewindCount: 0 },
    ...overrides,
  }
}

const archivedSessions: ArchivedSessionItem[] = [
  makeArchivedSession({
    sessionId: 'arch-alpha-0001',
    title: 'Archived chat A',
    cwd: '/workspace/a',
    workspaceId: 'ws-alpha',
    workspaceTitle: 'Alpha',
    sizeBytes: 2048,
    live: true,
    descendants: { subagentCount: 2, sideCount: 1, rewindCount: 1 },
  }),
  makeArchivedSession({
    sessionId: 'arch-beta-0002',
    title: 'Archived chat B',
    cwd: '/workspace/b',
    workspaceId: 'ws-beta',
    workspaceTitle: 'Beta',
    sizeBytes: 1024,
    running: true,
    missingOnDisk: true,
    descendants: { subagentCount: 0, sideCount: 0, rewindCount: 0 },
  }),
  makeArchivedSession({
    sessionId: 'arch-gamma-0003',
    title: null,
    cwd: null,
    workspaceId: null,
    workspaceTitle: null,
    sizeBytes: 512,
    createdAt: null,
    descendants: { subagentCount: 0, sideCount: 0, rewindCount: 0 },
  }),
]

function makeArchivedList(
  overrides: Partial<ArchivedSessionsListResult> = {},
): ArchivedSessionsListResult {
  const sessions = overrides.sessions ?? archivedSessions
  return {
    backend: 'jsonl',
    sessions,
    totalArchived: sessions.length,
    totalBytes: sessions.reduce((sum, session) => sum + session.sizeBytes, 0),
    totalCascadeDescendants: sessions.reduce(
      (sum, session) =>
        sum +
        session.descendants.subagentCount +
        session.descendants.sideCount +
        session.descendants.rewindCount,
      0,
    ),
    liveCount: sessions.filter((session) => session.live || session.running)
      .length,
    scannedAt: 1_700_000_200_000,
    ...overrides,
  }
}

function makeTarget(
  overrides: Partial<DeleteTargetItem> = {},
): DeleteTargetItem {
  return {
    sessionId: 'arch-alpha-0001',
    title: 'Archived chat A',
    cwd: '/workspace/a',
    origin: null,
    workspaceId: 'ws-alpha',
    workspaceTitle: 'Alpha',
    path: '/sessions/arch-alpha-0001/session.v4.jsonl.zstd',
    sizeBytes: 2048,
    createdAt: 1_700_000_000_000,
    live: false,
    missingOnDisk: false,
    ...overrides,
  }
}

function makeCascade(
  overrides: Partial<DeleteCascadeItem> = {},
): DeleteCascadeItem {
  return {
    sessionId: 'cascade-sub-1',
    title: 'Subagent child',
    origin: 'subagent',
    parentSessionId: 'arch-alpha-0001',
    rootSessionId: 'arch-alpha-0001',
    depth: 1,
    path: '/sessions/cascade-sub-1/session.v4.jsonl.zstd',
    sizeBytes: 1024,
    createdAt: 1_700_000_001_000,
    live: false,
    ...overrides,
  }
}

function makeRewind(
  overrides: Partial<DeleteRewindBlocker> = {},
): DeleteRewindBlocker {
  return {
    sessionId: 'rewind-a',
    title: 'Rewind branch A',
    cwd: '/workspace/a',
    parentSessionId: 'arch-alpha-0001',
    rootSessionId: 'arch-alpha-0001',
    depth: 1,
    path: '/sessions/rewind-a/session.v4.jsonl.zstd',
    sizeBytes: 1024,
    createdAt: 1_700_000_002_000,
    archived: true,
    live: false,
    cascadeCount: 1,
    cascadeBytes: 1024,
    selectedForDelete: false,
    ...overrides,
  }
}

function makeSchedule(
  overrides: Partial<DeleteScheduleBlocker> = {},
): DeleteScheduleBlocker {
  return {
    id: 'sched-required',
    title: 'Required task',
    status: 'active',
    relation: 'direct',
    targetKind: 'session',
    targetSessionId: 'arch-alpha-0001',
    matchedSessionIds: ['arch-alpha-0001'],
    required: true,
    scheduledAt: null,
    ...overrides,
  }
}

function makeInspect(
  partial: Partial<DeleteInspectResult> = {},
): DeleteInspectResult {
  const targets = partial.targets ?? []
  const cascade = partial.cascade ?? []
  const rewindBlockers = partial.rewindBlockers ?? []
  const scheduleBlockers = partial.scheduleBlockers ?? []
  const activeBlockers = partial.activeBlockers ?? []
  const idleLiveSessions = partial.idleLiveSessions ?? []
  const selectedRewinds = rewindBlockers.filter(
    (rewind) => rewind.selectedForDelete,
  )
  const totalBytes =
    targets.reduce((sum, target) => sum + target.sizeBytes, 0) +
    cascade.reduce((sum, item) => sum + item.sizeBytes, 0) +
    selectedRewinds.reduce(
      (sum, rewind) => sum + rewind.sizeBytes + rewind.cascadeBytes,
      0,
    )
  const summary: DeleteInspectSummary = {
    targetCount: targets.length,
    cascadeSubagentCount: cascade.filter((item) => item.origin === 'subagent')
      .length,
    cascadeSideCount: cascade.filter((item) => item.origin === 'side').length,
    includedRewindCount: selectedRewinds.length,
    totalDeleteCount: targets.length + cascade.length + selectedRewinds.length,
    totalBytes,
    canExecute: activeBlockers.length === 0,
    hasRewindBlockers: rewindBlockers.length > 0,
    requiredScheduleCount: scheduleBlockers.filter((task) => task.required)
      .length,
    optionalScheduleCount: scheduleBlockers.filter((task) => !task.required)
      .length,
    ...partial.summary,
  }
  return {
    backend: 'jsonl',
    targets,
    cascade,
    rewindBlockers,
    scheduleBlockers,
    activeBlockers,
    idleLiveSessions,
    inspectedAt: 1_700_000_300_000,
    ...partial,
    summary,
  }
}

function makeExecuteResult(
  overrides: Partial<DeleteExecuteResult> = {},
): DeleteExecuteResult {
  return {
    deletedSessions: [],
    keptRewindIds: [],
    releasedLiveIds: [],
    deletedScheduleIds: [],
    cleanedDomains: {},
    freedBytes: 0,
    errors: [],
    ...overrides,
  }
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
      if (handler === undefined) {
        throw new Error(`Unexpected fetch URL: ${pathname}`)
      }
      return handler(init)
    },
  )
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function targetOf(
  sessionId: string,
  displayTitle: string,
): ContextMenuTargetMap['session'] {
  return {
    sessionId: sessionId as ContextMenuTargetMap['session']['sessionId'],
    displayTitle,
  }
}

type HostMenuContribution =
  MenuContribution<'session'> | MenuContribution<'workspace'>

const noopRefresh = async (): Promise<void> => {}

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

async function setupMenuHost(archivedSessionIds: string[]) {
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

  const contributions: HostMenuContribution[] = []
  const unregister = vi.fn()
  const notify = vi.fn()
  const contextMenus = {
    active: { getSnapshot: () => null, subscribe: () => () => {} },
    opener: { getSnapshot: () => null, subscribe: () => () => {} },
    registeredKinds: { getSnapshot: () => [], subscribe: () => () => {} },
    register: (contribution: HostMenuContribution) => {
      contributions.push(contribution)
      return unregister
    },
    open: vi.fn(),
    resolve: vi.fn(),
    close: vi.fn(),
    notify,
  } as unknown as ContextMenus
  const archived = [...archivedSessionIds]
  const workspacesList = {
    getSnapshot: () => ({
      items: [],
      archivedSessionIds: archived,
      pinnedSessionIds: [],
      state: 'idle' as const,
      phase: 'ready' as const,
      error: null,
    }),
    subscribe: () => () => {},
  }
  const workspaces = { list: workspacesList } as unknown as IWorkspaces
  const refresh = vi.fn(async () => {})
  const sessions = { refresh } as unknown as ISessions
  ctx.provide('contextMenus', contextMenus)
  ctx.provide('workspaces', workspaces)
  ctx.provide('sessions', sessions)
  ctx.provide('uiWorkspace', { openSession: vi.fn() })
  ctx.provide('pluginNavigation', {
    openBundle: vi.fn(),
    openItem: vi.fn(),
    openList: vi.fn(),
    openSection: vi.fn(),
  })

  function TestRoot({
    renderSlot,
  }: PropsRenderSlots<'plugins.bundle.config' | 'shell.overlay'>) {
    return (
      <div data-testid="menu-root">
        {renderSlot(
          'plugins.bundle.config',
          { view: 'page' },
          { entryKey: PLUGIN_ID },
        )}
        {renderSlot('shell.overlay', {})}
      </div>
    )
  }

  ctx.slots.register(
    {
      name: 'root',
      children: {
        'plugins.bundle.config': { kind: 'keyed', scope: 'root' },
        'shell.overlay': { kind: 'list', scope: 'root' },
      },
    },
    TestRoot,
  )
  const fiber = ctx.plugin(SessionManagerClient)
  await fiber.inertia
  return {
    ctx,
    locale,
    fiber,
    contributions,
    unregister,
    notify,
    workspacesList,
    refresh,
  }
}

describe('archive deletion client', () => {
  const activeContexts: Context[] = []

  beforeEach(() => {
    vi.restoreAllMocks()
    installMemoryStorage()
    localStorage.clear()
  })

  afterEach(async () => {
    cleanup()
    vi.useRealTimers()
    localStorage.clear()
    vi.unstubAllGlobals()
    while (activeContexts.length > 0) {
      const ctx = activeContexts.pop()
      await ctx?.fiber.dispose()
    }
  })

  it('keeps en and zh dictionaries key-for-key symmetric and covers new error codes', () => {
    const enKeys = Object.keys(en).sort()
    const zhKeys = Object.keys(zh).sort()
    expect(zhKeys).toEqual(enKeys)
    for (const key of enKeys) {
      expect(en[key as keyof typeof en]).not.toBe('')
      expect(zh[key as keyof typeof zh]).not.toBe('')
    }
    for (const key of [
      'error.delete_in_progress',
      'error.session_not_archived',
      'error.session_active',
      'error.confirmation_required',
    ] as const) {
      expect(en).toHaveProperty(key)
      expect(zh).toHaveProperty(key)
    }
    expect(zhT('error.session_active')).toContain('正在运行的工作')
    expect(enT('error.confirmation_required')).toContain('confirmations')
  })

  it('styles the overlay dialog with pointer-events auto, a bounded modal body, and dedicated sections', () => {
    expect(CSS).toMatch(/\.dsm-modal-root\s*\{[^}]*pointer-events:\s*auto;/)
    expect(CSS).toMatch(
      /\.dsm-modal-root\s*\{[^}]*padding:\s*max\(24px,\s*var\(--dsh-frame-overlay-top,\s*24px\)\)\s+24px;/,
    )
    expect(CSS).toMatch(/\.dsm-modal-body\s*\{[^}]*overflow-y:\s*auto;/)
    expect(CSS).toMatch(
      /\.dsm-modal-dialog\s*\{[^}]*border-radius:\s*var\(--dsw-radius-panel\);/,
    )
    for (const selector of [
      '.dsm-blocker-box',
      '.dsm-rewind-card',
      '.dsm-radio-option',
      '.dsm-schedule-card',
      '.dsm-cascade-box',
      '.dsm-cascade-list',
      '.dsm-irreversible-strip',
      '.dsm-search-box',
    ]) {
      expect(CSS).toContain(selector)
    }
  })

  it('creates isolated dialog stores with stable snapshots and subscriptions', () => {
    const storeA = createArchiveDeleteDialogStore()
    const storeB = createArchiveDeleteDialogStore()
    const listener = vi.fn()
    const unsubscribe = storeA.subscribe(listener)
    expect(storeA.getSnapshot()).toBeNull()
    const onCompleted = vi.fn()
    storeA.open({ sessionIds: ['a'], titleHint: 'A', onCompleted })
    expect(storeA.getSnapshot()).toEqual({
      open: true,
      sessionIds: ['a'],
      titleHint: 'A',
      onCompleted,
    })
    expect(storeA.getSnapshot()).toBe(storeA.getSnapshot())
    expect(storeB.getSnapshot()).toBeNull()
    expect(listener).toHaveBeenCalledTimes(1)
    storeA.close()
    expect(storeA.getSnapshot()).toBeNull()
    expect(listener).toHaveBeenCalledTimes(2)
    unsubscribe()
    storeA.open({ sessionIds: ['b'] })
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it('listArchived, inspectDelete, and executeDelete use the shared endpoints and typed bodies', async () => {
    const fetchMock = installFetch({
      [API_ENDPOINTS.listArchived]: () =>
        jsonResponse({ ok: true, data: makeArchivedList() }),
      [API_ENDPOINTS.inspectDelete]: () =>
        jsonResponse({
          ok: true,
          data: makeInspect({ targets: [makeTarget()] }),
        }),
      [API_ENDPOINTS.executeDelete]: () =>
        jsonResponse({ ok: true, data: makeExecuteResult() }),
    })
    const listed = await listArchived()
    expect(listed.totalArchived).toBe(3)
    await inspectDelete({
      sessionIds: ['arch-alpha-0001'],
      deleteRewindIds: ['rewind-a'],
    })
    await executeDelete({
      sessionIds: ['arch-alpha-0001'],
      rewindDecisions: { 'rewind-a': 'keep' },
      deleteScheduleIds: ['sched-required'],
    })
    expect(fetchMock).toHaveBeenCalledTimes(3)
    const inspectCall = fetchMock.mock.calls[1]
    expect(inspectCall?.[0]).toBe(API_ENDPOINTS.inspectDelete)
    expect(inspectCall?.[1]).toMatchObject({
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
    })
    expect(JSON.parse(String(inspectCall?.[1]?.body))).toEqual({
      sessionIds: ['arch-alpha-0001'],
      deleteRewindIds: ['rewind-a'],
    })
    const executeCall = fetchMock.mock.calls[2]
    expect(executeCall?.[0]).toBe(API_ENDPOINTS.executeDelete)
    expect(JSON.parse(String(executeCall?.[1]?.body))).toEqual({
      sessionIds: ['arch-alpha-0001'],
      rewindDecisions: { 'rewind-a': 'keep' },
      deleteScheduleIds: ['sched-required'],
    })
  })

  describe('ArchiveDeleteSection', () => {
    it('renders archived sessions, metrics, badges, and filters by title, ID, workspace, and cwd', async () => {
      installFetch({
        [API_ENDPOINTS.listArchived]: () =>
          jsonResponse({ ok: true, data: makeArchivedList() }),
      })
      render(<ArchiveDeleteSection t={enT} refreshHostSessions={noopRefresh} />)
      await screen.findByText('Archived chat A')

      expect(
        screen.getByRole('heading', { name: 'Archive cleanup' }),
      ).toBeTruthy()

      const metrics = Array.from(document.querySelectorAll('.dsm-metric-cell'))
      expect(metrics).toHaveLength(4)
      expect(
        metrics.map(
          (metric) => metric.querySelector('.dsm-metric-label')?.textContent,
        ),
      ).toEqual([
        'Archived sessions',
        'Cascade descendants',
        'Reclaimable space',
        'Resident memory handles',
      ])
      expect(
        metrics.map(
          (metric) => metric.querySelector('.dsm-metric-value')?.textContent,
        ),
      ).toEqual(['3', '4', '3.5 KB', '2'])

      const rows = Array.from(
        document.querySelectorAll('.dsm-list-row--archive'),
      )
      expect(rows).toHaveLength(3)
      const rowA = rows[0] as HTMLElement
      expect(within(rowA).getByText('Archived chat A')).toBeTruthy()
      expect(within(rowA).getByText('Alpha')).toBeTruthy()
      expect(within(rowA).getByText('In memory')).toBeTruthy()
      expect(within(rowA).getByText('Subagent ×2')).toBeTruthy()
      expect(within(rowA).getByText('Side ×1')).toBeTruthy()
      expect(within(rowA).getByText('Rewind ×1')).toBeTruthy()
      expect(within(rowA).getByText('2 KB')).toBeTruthy()
      expect(within(rowA).queryByText(shortId('arch-alpha-0001'))).toBeNull()
      expect(screen.queryByText('arch-alpha-0001')).toBeNull()
      const showDetailsA = within(rowA).getByRole('button', {
        name: 'Show details for Archived chat A',
      })
      expect(showDetailsA.getAttribute('aria-expanded')).toBe('false')
      fireEvent.click(showDetailsA)
      expect(screen.getByText('arch-alpha-0001')).toBeTruthy()
      fireEvent.click(
        within(rowA).getByRole('button', {
          name: 'Hide details for Archived chat A',
        }),
      )
      expect(screen.queryByText('arch-alpha-0001')).toBeNull()
      expect(within(rowA).getByText('/workspace/a')).toBeTruthy()
      expect(
        within(rowA).getByText(formatTimestamp(1_700_000_000_000)),
      ).toBeTruthy()
      const deleteA = within(rowA).getByRole('button', {
        name: 'Delete archived session Archived chat A',
      })
      expect((deleteA as HTMLButtonElement).disabled).toBe(false)

      const rowB = rows[1] as HTMLElement
      expect(within(rowB).getByText('Archived chat B')).toBeTruthy()
      expect(within(rowB).getByText('Running')).toBeTruthy()
      expect(within(rowB).getByText('Missing on disk')).toBeTruthy()
      expect(within(rowB).getByText('Beta')).toBeTruthy()
      expect(within(rowB).getByText('1 KB')).toBeTruthy()

      const rowC = rows[2] as HTMLElement
      expect(within(rowC).getByText('Untitled session')).toBeTruthy()
      expect(rowC.querySelector('.dsm-row-time')?.textContent).toBe('—')
      expect(rowC.querySelector('.dsm-row-hint')).toBeNull()

      const search = screen.getByLabelText(
        'Filter archived sessions',
      ) as HTMLInputElement
      const titles = () =>
        Array.from(
          document.querySelectorAll('.dsm-list-row--archive .dsm-row-title'),
        ).map((element) => element.textContent)
      fireEvent.change(search, { target: { value: 'Beta' } })
      expect(titles()).toEqual(['Archived chat B'])
      fireEvent.change(search, { target: { value: 'arch-gamma' } })
      expect(titles()).toEqual(['Untitled session'])
      fireEvent.change(search, { target: { value: 'Alpha' } })
      expect(titles()).toEqual(['Archived chat A'])
      fireEvent.change(search, { target: { value: '/workspace/b' } })
      expect(titles()).toEqual(['Archived chat B'])
      fireEvent.change(search, { target: { value: 'no-such-session' } })
      expect(
        screen.getByText('No archived sessions match the current filter.'),
      ).toBeTruthy()
      fireEvent.change(search, { target: { value: '' } })
      expect(titles()).toHaveLength(3)
    })

    it('selects all filtered sessions, inverts selection, and deletes selected sessions in batch', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      let listCalls = 0
      const inspectBodies: DeleteInspectRequest[] = []
      const executeBodies: DeleteExecuteRequest[] = []
      const notify = vi.fn()
      installFetch({
        [API_ENDPOINTS.listArchived]: () => {
          listCalls += 1
          const sessions =
            listCalls === 1
              ? archivedSessions
              : archivedSessions.filter(
                  (session) =>
                    session.sessionId !== 'arch-alpha-0001' &&
                    session.sessionId !== 'arch-beta-0002',
                )
          return jsonResponse({
            ok: true,
            data: makeArchivedList({ sessions }),
          })
        },
        [API_ENDPOINTS.inspectDelete]: (init) => {
          const body = JSON.parse(
            String(init?.body ?? '{}'),
          ) as DeleteInspectRequest
          inspectBodies.push(body)
          return jsonResponse({
            ok: true,
            data: makeInspect({
              targets: body.sessionIds.map((sessionId) =>
                makeTarget({ sessionId, title: 'Target ' + sessionId }),
              ),
            }),
          })
        },
        [API_ENDPOINTS.executeDelete]: (init) => {
          const body = JSON.parse(
            String(init?.body ?? '{}'),
          ) as DeleteExecuteRequest
          executeBodies.push(body)
          return jsonResponse({
            ok: true,
            data: makeExecuteResult({
              deletedSessions: body.sessionIds.map((sessionId) => ({
                sessionId,
                title: 'Target ' + sessionId,
                origin: null,
                role: 'target' as const,
                freedBytes: 1024,
                missingOnDisk: false,
              })),
              freedBytes: 2048,
              releasedLiveIds: ['arch-alpha-0001'],
            }),
          })
        },
      })
      render(
        <ArchiveDeleteSection
          t={enT}
          notify={notify}
          refreshHostSessions={noopRefresh}
        />,
      )
      await screen.findByText('Archived chat A')
      expect(document.querySelector('.dsm-batch-bar')).toBeNull()

      const search = screen.getByLabelText(
        'Filter archived sessions',
      ) as HTMLInputElement
      fireEvent.change(search, { target: { value: 'Alpha' } })
      fireEvent.click(screen.getByLabelText('Select session arch-alp'))
      expect(screen.getByText('1 of 1 selected')).toBeTruthy()
      expect(
        screen.getByRole('button', { name: 'Permanently delete selected (1)' }),
      ).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: 'Invert selection' }))
      expect(document.querySelector('.dsm-batch-bar')).toBeNull()

      fireEvent.change(search, { target: { value: '' } })
      fireEvent.click(screen.getByLabelText('Select session arch-alp'))
      expect(screen.getByText('1 of 3 selected')).toBeTruthy()
      const selectAll = screen.getByLabelText(
        'Select all archived sessions',
      ) as HTMLInputElement
      expect(selectAll.indeterminate).toBe(true)
      fireEvent.click(selectAll)
      expect(screen.getByText('3 of 3 selected')).toBeTruthy()
      expect(
        (
          screen.getByLabelText(
            'Select all archived sessions',
          ) as HTMLInputElement
        ).checked,
      ).toBe(true)
      fireEvent.click(screen.getByLabelText('Select all archived sessions'))
      expect(document.querySelector('.dsm-batch-bar')).toBeNull()

      fireEvent.click(screen.getByLabelText('Select session arch-alp'))
      fireEvent.click(screen.getByLabelText('Select session arch-bet'))
      expect(screen.getByText('2 of 3 selected')).toBeTruthy()
      fireEvent.click(
        screen.getByRole('button', { name: 'Permanently delete selected (2)' }),
      )

      const dialog = await screen.findByRole('dialog')
      await waitFor(() => {
        expect(inspectBodies).toEqual([
          { sessionIds: ['arch-alpha-0001', 'arch-beta-0002'] },
        ])
      })
      // Two targets make this a batch delete: L1 with a countdown.
      expect(dialog.querySelector('.dsm-cascade-box')).not.toBeNull()
      expect(dialog.querySelector('.dsm-irreversible-strip')).not.toBeNull()
      expect(within(dialog).getByText('Delete permanently (5)')).toBeTruthy()
      expect(
        (
          within(dialog).getByRole('button', {
            name: 'Delete permanently (5)',
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(true)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
      })
      await waitFor(() => {
        expect(
          (
            within(dialog).getByRole('button', {
              name: 'Delete permanently (2)',
            }) as HTMLButtonElement
          ).disabled,
        ).toBe(false)
      })
      fireEvent.click(
        within(dialog).getByRole('button', { name: 'Delete permanently (2)' }),
      )
      await waitFor(() => {
        expect(executeBodies).toEqual([
          { sessionIds: ['arch-alpha-0001', 'arch-beta-0002'] },
        ])
      })
      await waitFor(() => {
        expect(notify).toHaveBeenCalledWith(
          'Permanently deleted 2 session(s), freed 2 KB',
          true,
        )
      })
      await waitFor(() => {
        expect(listCalls).toBeGreaterThanOrEqual(2)
      })
      await waitFor(() => {
        expect(screen.queryByText('Archived chat A')).toBeNull()
        expect(screen.queryByRole('dialog')).toBeNull()
      })
      vi.useRealTimers()
    })

    it('inverts a partial selection to its complement and hides the BatchBar after inverting all', async () => {
      installFetch({
        [API_ENDPOINTS.listArchived]: () =>
          jsonResponse({ ok: true, data: makeArchivedList() }),
      })
      render(<ArchiveDeleteSection t={enT} refreshHostSessions={noopRefresh} />)
      await screen.findByText('Archived chat A')
      const checkbox = (id: string) =>
        screen.getByLabelText(
          'Select session ' + shortId(id),
        ) as HTMLInputElement

      fireEvent.click(checkbox('arch-alpha-0001'))
      fireEvent.click(checkbox('arch-beta-0002'))
      expect(screen.getByText('2 of 3 selected')).toBeTruthy()

      fireEvent.click(screen.getByRole('button', { name: 'Invert selection' }))
      expect(screen.getByText('1 of 3 selected')).toBeTruthy()
      expect(checkbox('arch-alpha-0001').checked).toBe(false)
      expect(checkbox('arch-beta-0002').checked).toBe(false)
      expect(checkbox('arch-gamma-0003').checked).toBe(true)
      expect(
        screen.getByRole('button', { name: 'Unarchive selected (1)' }),
      ).toBeTruthy()
      expect(
        screen.getByRole('button', {
          name: 'Permanently delete selected (1)',
        }),
      ).toBeTruthy()

      fireEvent.click(screen.getByLabelText('Select all archived sessions'))
      expect(screen.getByText('3 of 3 selected')).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: 'Invert selection' }))
      expect(document.querySelector('.dsm-batch-bar')).toBeNull()
      expect(screen.queryByRole('region', { name: 'Batch actions' })).toBeNull()
    })

    it('sorts archived sessions by size, creation time, and title with null creation times last', async () => {
      const sortSessions: ArchivedSessionItem[] = [
        makeArchivedSession({
          sessionId: 'sess-sort-beta',
          title: 'Beta chat',
          sizeBytes: 3000,
          createdAt: 1_700_000_200_000,
        }),
        makeArchivedSession({
          sessionId: 'sess-sort-alpha',
          title: 'Alpha chat',
          sizeBytes: 1000,
          createdAt: 1_700_000_100_000,
        }),
        makeArchivedSession({
          sessionId: 'sess-sort-gamma',
          title: null,
          sizeBytes: 2000,
          createdAt: null,
        }),
      ]
      installFetch({
        [API_ENDPOINTS.listArchived]: () =>
          jsonResponse({
            ok: true,
            data: makeArchivedList({ sessions: sortSessions }),
          }),
      })
      render(<ArchiveDeleteSection t={enT} refreshHostSessions={noopRefresh} />)
      await screen.findByText('Beta chat')
      const sortSelect = () =>
        screen.getByRole('combobox', { name: 'Sort list' }) as HTMLSelectElement
      const titles = () =>
        Array.from(
          document.querySelectorAll('.dsm-list-row--archive .dsm-row-title'),
        ).map((element) => element.textContent)

      expect(sortSelect().value).toBe('size-desc')
      expect(titles()).toEqual(['Beta chat', 'Untitled session', 'Alpha chat'])
      const cases: readonly [string, readonly string[]][] = [
        ['size-asc', ['Alpha chat', 'Untitled session', 'Beta chat']],
        ['created-desc', ['Beta chat', 'Alpha chat', 'Untitled session']],
        ['created-asc', ['Alpha chat', 'Beta chat', 'Untitled session']],
        ['title-asc', ['Alpha chat', 'Beta chat', 'Untitled session']],
        ['title-desc', ['Untitled session', 'Beta chat', 'Alpha chat']],
        ['size-desc', ['Beta chat', 'Untitled session', 'Alpha chat']],
      ]
      for (const [value, expected] of cases) {
        fireEvent.change(sortSelect(), { target: { value } })
        expect(sortSelect().value).toBe(value)
        expect(titles()).toEqual(expected)
      }
    })

    it('unarchives a single session from the row action and refreshes the list and host sessions', async () => {
      let listCalls = 0
      const unarchiveBodies: UnarchiveSessionsRequest[] = []
      const notify = vi.fn()
      const refreshHostSessions = vi.fn(async () => {})
      const fetchMock = installFetch({
        [API_ENDPOINTS.listArchived]: () => {
          listCalls += 1
          const sessions =
            listCalls === 1
              ? archivedSessions
              : archivedSessions.filter(
                  (session) => session.sessionId !== 'arch-alpha-0001',
                )
          return jsonResponse({
            ok: true,
            data: makeArchivedList({ sessions }),
          })
        },
        [API_ENDPOINTS.unarchiveArchived]: (init) => {
          const body = JSON.parse(
            String(init?.body ?? '{}'),
          ) as UnarchiveSessionsRequest
          unarchiveBodies.push(body)
          return jsonResponse({
            ok: true,
            data: {
              unarchivedSessionIds: body.sessionIds,
              skippedSessionIds: [],
              archivedSessionIds: [],
              errors: [],
            },
          })
        },
      })
      render(
        <ArchiveDeleteSection
          t={enT}
          notify={notify}
          refreshHostSessions={refreshHostSessions}
        />,
      )
      await screen.findByText('Archived chat A')
      fireEvent.click(
        screen.getByRole('button', {
          name: 'Unarchive session Archived chat A',
        }),
      )
      await waitFor(() => {
        expect(unarchiveBodies).toEqual([{ sessionIds: ['arch-alpha-0001'] }])
      })
      await waitFor(() => {
        expect(notify).toHaveBeenCalledWith('Unarchived 1 session(s)', true)
      })
      await waitFor(() => {
        expect(listCalls).toBeGreaterThanOrEqual(2)
      })
      expect(refreshHostSessions).toHaveBeenCalledTimes(1)
      const unarchiveCall = fetchMock.mock.calls.find(([input]) =>
        String(input).endsWith(API_ENDPOINTS.unarchiveArchived),
      )
      expect(unarchiveCall?.[1]).toMatchObject({
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
      })
      await waitFor(() => {
        expect(screen.queryByText('Archived chat A')).toBeNull()
      })
    })

    it('batch-unarchives selected sessions from the BatchBar', async () => {
      let listCalls = 0
      const unarchiveBodies: UnarchiveSessionsRequest[] = []
      const notify = vi.fn()
      const refreshHostSessions = vi.fn(async () => {})
      installFetch({
        [API_ENDPOINTS.listArchived]: () => {
          listCalls += 1
          const sessions =
            listCalls === 1
              ? archivedSessions
              : archivedSessions.filter(
                  (session) =>
                    session.sessionId !== 'arch-alpha-0001' &&
                    session.sessionId !== 'arch-beta-0002',
                )
          return jsonResponse({
            ok: true,
            data: makeArchivedList({ sessions }),
          })
        },
        [API_ENDPOINTS.unarchiveArchived]: (init) => {
          const body = JSON.parse(
            String(init?.body ?? '{}'),
          ) as UnarchiveSessionsRequest
          unarchiveBodies.push(body)
          return jsonResponse({
            ok: true,
            data: {
              unarchivedSessionIds: body.sessionIds,
              skippedSessionIds: [],
              archivedSessionIds: [],
              errors: [],
            },
          })
        },
      })
      render(
        <ArchiveDeleteSection
          t={enT}
          notify={notify}
          refreshHostSessions={refreshHostSessions}
        />,
      )
      await screen.findByText('Archived chat A')
      fireEvent.click(screen.getByLabelText('Select session arch-alp'))
      fireEvent.click(screen.getByLabelText('Select session arch-bet'))
      expect(screen.getByText('2 of 3 selected')).toBeTruthy()
      const unarchiveSelected = screen.getByRole('button', {
        name: 'Unarchive selected (2)',
      }) as HTMLButtonElement
      expect(unarchiveSelected.disabled).toBe(false)
      fireEvent.click(unarchiveSelected)
      await waitFor(() => {
        expect(unarchiveBodies).toEqual([
          { sessionIds: ['arch-alpha-0001', 'arch-beta-0002'] },
        ])
      })
      await waitFor(() => {
        expect(notify).toHaveBeenCalledWith('Unarchived 2 session(s)', true)
      })
      await waitFor(() => {
        expect(listCalls).toBeGreaterThanOrEqual(2)
      })
      expect(refreshHostSessions).toHaveBeenCalledTimes(1)
      await waitFor(() => {
        expect(screen.queryByText('Archived chat A')).toBeNull()
        expect(screen.queryByText('Archived chat B')).toBeNull()
      })
    })

    it('notifies partial unarchive failures and still refreshes the list and host sessions', async () => {
      let listCalls = 0
      const notify = vi.fn()
      const refreshHostSessions = vi.fn(async () => {})
      installFetch({
        [API_ENDPOINTS.listArchived]: () => {
          listCalls += 1
          return jsonResponse({ ok: true, data: makeArchivedList() })
        },
        [API_ENDPOINTS.unarchiveArchived]: () =>
          jsonResponse({
            ok: true,
            data: {
              unarchivedSessionIds: ['arch-alpha-0001'],
              skippedSessionIds: [],
              archivedSessionIds: ['arch-beta-0002'],
              errors: [
                {
                  sessionId: 'arch-beta-0002',
                  code: 'io_error',
                  message: 'EACCES: permission denied',
                },
              ],
            },
          }),
      })
      render(
        <ArchiveDeleteSection
          t={enT}
          notify={notify}
          refreshHostSessions={refreshHostSessions}
        />,
      )
      await screen.findByText('Archived chat A')
      fireEvent.click(
        screen.getByRole('button', {
          name: 'Unarchive session Archived chat A',
        }),
      )
      await waitFor(() => {
        expect(notify).toHaveBeenCalledWith(
          'Unarchived 1 session(s); 1 failed',
          false,
        )
      })
      await waitFor(() => {
        expect(listCalls).toBeGreaterThanOrEqual(2)
      })
      expect(refreshHostSessions).toHaveBeenCalledTimes(1)
    })

    it('notifies when every unarchive target was skipped and skips the host refresh', async () => {
      let listCalls = 0
      const notify = vi.fn()
      const refreshHostSessions = vi.fn(async () => {})
      installFetch({
        [API_ENDPOINTS.listArchived]: () => {
          listCalls += 1
          return jsonResponse({ ok: true, data: makeArchivedList() })
        },
        [API_ENDPOINTS.unarchiveArchived]: () =>
          jsonResponse({
            ok: true,
            data: {
              unarchivedSessionIds: [],
              skippedSessionIds: ['arch-alpha-0001'],
              archivedSessionIds: [],
              errors: [],
            },
          }),
      })
      render(
        <ArchiveDeleteSection
          t={enT}
          notify={notify}
          refreshHostSessions={refreshHostSessions}
        />,
      )
      await screen.findByText('Archived chat A')
      fireEvent.click(
        screen.getByRole('button', {
          name: 'Unarchive session Archived chat A',
        }),
      )
      await waitFor(() => {
        expect(notify).toHaveBeenCalledWith(
          'Skipped 1 session(s) that are no longer archived',
          true,
        )
      })
      await waitFor(() => {
        expect(listCalls).toBeGreaterThanOrEqual(2)
      })
      expect(refreshHostSessions).not.toHaveBeenCalled()
    })

    it('notifies joined unarchive errors when nothing was unarchived', async () => {
      let listCalls = 0
      const notify = vi.fn()
      const refreshHostSessions = vi.fn(async () => {})
      installFetch({
        [API_ENDPOINTS.listArchived]: () => {
          listCalls += 1
          return jsonResponse({ ok: true, data: makeArchivedList() })
        },
        [API_ENDPOINTS.unarchiveArchived]: () =>
          jsonResponse({
            ok: true,
            data: {
              unarchivedSessionIds: [],
              skippedSessionIds: [],
              archivedSessionIds: ['arch-alpha-0001'],
              errors: [
                {
                  sessionId: 'arch-alpha-0001',
                  code: 'io_error',
                  message: 'EACCES: permission denied',
                },
                {
                  sessionId: 'arch-alpha-0001',
                  code: 'io_error',
                  message: 'disk full',
                },
              ],
            },
          }),
      })
      render(
        <ArchiveDeleteSection
          t={enT}
          notify={notify}
          refreshHostSessions={refreshHostSessions}
        />,
      )
      await screen.findByText('Archived chat A')
      fireEvent.click(
        screen.getByRole('button', {
          name: 'Unarchive session Archived chat A',
        }),
      )
      await waitFor(() => {
        expect(notify).toHaveBeenCalledWith(
          'Failed to unarchive session(s): EACCES: permission denied; disk full',
          false,
        )
      })
      await waitFor(() => {
        expect(listCalls).toBeGreaterThanOrEqual(2)
      })
      expect(refreshHostSessions).not.toHaveBeenCalled()
    })

    it('catches unarchive request failures and reports a localized error notification', async () => {
      let listCalls = 0
      const notify = vi.fn()
      const refreshHostSessions = vi.fn(async () => {})
      installFetch({
        [API_ENDPOINTS.listArchived]: () => {
          listCalls += 1
          return jsonResponse({ ok: true, data: makeArchivedList() })
        },
        [API_ENDPOINTS.unarchiveArchived]: () => {
          throw new Error('unarchive exploded')
        },
      })
      render(
        <ArchiveDeleteSection
          t={enT}
          notify={notify}
          refreshHostSessions={refreshHostSessions}
        />,
      )
      await screen.findByText('Archived chat A')
      fireEvent.click(
        screen.getByRole('button', {
          name: 'Unarchive session Archived chat A',
        }),
      )
      await waitFor(() => {
        expect(notify).toHaveBeenCalledWith(
          'Failed to unarchive session(s): Could not reach the DSH host: unarchive exploded',
          false,
        )
      })
      expect(listCalls).toBe(1)
      expect(refreshHostSessions).not.toHaveBeenCalled()
    })

    it('deletes a single session as L2 and shows the full result banner with domains and failures', async () => {
      let listCalls = 0
      const inspectBodies: DeleteInspectRequest[] = []
      const executeBodies: DeleteExecuteRequest[] = []
      const executeResult = makeExecuteResult({
        deletedSessions: [
          {
            sessionId: 'arch-alpha-0001',
            title: 'Archived chat A',
            origin: null,
            role: 'target',
            freedBytes: 2048,
            missingOnDisk: false,
          },
        ],
        keptRewindIds: ['rewind-kept'],
        releasedLiveIds: ['arch-alpha-0001'],
        deletedScheduleIds: ['sched-1'],
        cleanedDomains: { session_projcache: 1, session_auto_resume: 2 },
        freedBytes: 2048,
        errors: [
          {
            sessionId: 'arch-alpha-0001',
            code: 'unlink_failed',
            message: 'EACCES: permission denied',
          },
        ],
      })
      installFetch({
        [API_ENDPOINTS.listArchived]: () => {
          listCalls += 1
          const sessions =
            listCalls === 1
              ? archivedSessions
              : archivedSessions.filter(
                  (session) => session.sessionId !== 'arch-alpha-0001',
                )
          return jsonResponse({
            ok: true,
            data: makeArchivedList({ sessions }),
          })
        },
        [API_ENDPOINTS.inspectDelete]: (init) => {
          const body = JSON.parse(
            String(init?.body ?? '{}'),
          ) as DeleteInspectRequest
          inspectBodies.push(body)
          return jsonResponse({
            ok: true,
            data: makeInspect({
              targets: [makeTarget()],
              idleLiveSessions: [
                {
                  sessionId: 'arch-alpha-0001',
                  title: 'Archived chat A',
                  origin: null,
                },
              ],
            }),
          })
        },
        [API_ENDPOINTS.executeDelete]: (init) => {
          executeBodies.push(
            JSON.parse(String(init?.body ?? '{}')) as DeleteExecuteRequest,
          )
          return jsonResponse({ ok: true, data: executeResult })
        },
      })
      render(<ArchiveDeleteSection t={enT} refreshHostSessions={noopRefresh} />)
      await screen.findByText('Archived chat A')
      fireEvent.click(
        screen.getByRole('button', {
          name: 'Delete archived session Archived chat A',
        }),
      )
      const dialog = await screen.findByRole('dialog')
      await waitFor(() => {
        expect(inspectBodies).toEqual([{ sessionIds: ['arch-alpha-0001'] }])
      })
      // A single target with no cascade is an L2 confirmation: no countdown.
      expect(
        within(dialog).getByText(
          'No subagents, side sessions, rewinds, or schedules are affected. Only this archived session directory will be removed.',
        ),
      ).toBeTruthy()
      expect(dialog.querySelector('.dsm-cascade-box')).toBeNull()
      expect(dialog.querySelector('.dsm-irreversible-strip')).toBeNull()
      expect(within(dialog).queryByText('Delete permanently (5)')).toBeNull()
      expect(
        within(dialog).getByText(
          'Total to delete: 1 · Estimated space freed: 2 KB',
        ),
      ).toBeTruthy()
      const confirmButton = within(dialog).getByRole('button', {
        name: 'Delete session permanently',
      }) as HTMLButtonElement
      expect(confirmButton.disabled).toBe(false)
      fireEvent.click(confirmButton)
      await waitFor(() => {
        expect(executeBodies).toEqual([{ sessionIds: ['arch-alpha-0001'] }])
      })
      const banner = await screen.findByRole('alert')
      expect(within(banner).getByText('Deletion complete')).toBeTruthy()
      expect(
        within(banner).getByText(
          'Deleted 1 session(s), freed 2 KB, released 1 memory handle(s), kept 1 rewind branch(es), deleted 1 schedule task(s).',
        ),
      ).toBeTruthy()
      expect(within(banner).getByText('Cleaned storage domains')).toBeTruthy()
      expect(within(banner).getByText('session_projcache: 1')).toBeTruthy()
      expect(within(banner).getByText('session_auto_resume: 2')).toBeTruthy()
      expect(within(banner).getByText('Failures')).toBeTruthy()
      expect(within(banner).getByText('unlink_failed')).toBeTruthy()
      expect(within(banner).getByText('EACCES: permission denied')).toBeTruthy()
      await waitFor(() => {
        expect(listCalls).toBeGreaterThanOrEqual(2)
        expect(screen.queryByText('Archived chat A')).toBeNull()
        expect(screen.queryByRole('dialog')).toBeNull()
      })
    })

    it('shows the unsupported-backend banner and disables every delete action', async () => {
      installFetch({
        [API_ENDPOINTS.listArchived]: () =>
          jsonResponse({
            ok: true,
            data: makeArchivedList({ backend: 'unsupported' }),
          }),
      })
      render(<ArchiveDeleteSection t={enT} refreshHostSessions={noopRefresh} />)
      await screen.findByText('Archived chat A')
      expect(
        screen.getByText(
          'Archive cleanup only supports the JSONL persistence backend.',
        ),
      ).toBeTruthy()
      expect(
        (
          screen.getByRole('button', {
            name: 'Delete archived session Archived chat A',
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(true)
      expect(
        (screen.getByLabelText('Select session arch-alp') as HTMLInputElement)
          .disabled,
      ).toBe(true)
      expect(document.querySelector('.dsm-batch-bar')).toBeNull()
      expect(screen.queryByLabelText('Select all archived sessions')).toBeNull()
    })
  })

  describe('DeleteConfirmModal', () => {
    it('hard-blocks deletion while running work exists and unlocks after re-inspecting', async () => {
      let inspectCalls = 0
      let inspectBody: unknown = null
      const onClose = vi.fn()
      installFetch({
        [API_ENDPOINTS.inspectDelete]: (init) => {
          inspectCalls += 1
          inspectBody = JSON.parse(String(init?.body ?? '{}'))
          const data =
            inspectCalls === 1
              ? makeInspect({
                  targets: [makeTarget()],
                  activeBlockers: [
                    {
                      sessionId: 'arch-alpha-0001',
                      sessionTitle: 'Archived chat A',
                      kind: 'agent_running',
                      detail: 'Agent is still running step 3',
                    },
                    {
                      sessionId: 'arch-beta-0002',
                      sessionTitle: null,
                      kind: 'terminal_running',
                      detail: 'Terminal tty-1 is running',
                    },
                  ],
                })
              : makeInspect({ targets: [makeTarget()] })
          return jsonResponse({ ok: true, data })
        },
      })
      render(
        <DeleteConfirmModal
          sessionIds={['arch-alpha-0001']}
          t={enT}
          onClose={onClose}
          refreshHostSessions={noopRefresh}
        />,
      )
      const dialog = await screen.findByRole('dialog')
      expect(await within(dialog).findByText('Agent running')).toBeTruthy()
      expect(within(dialog).getByText('Terminal running')).toBeTruthy()
      expect(
        within(dialog).getByText('Agent is still running step 3'),
      ).toBeTruthy()
      expect(within(dialog).getByText('Terminal tty-1 is running')).toBeTruthy()
      expect(within(dialog).getByText('Archived chat A')).toBeTruthy()
      expect(
        within(dialog).getAllByText(shortId('arch-beta-0002')).length,
      ).toBeGreaterThanOrEqual(1)
      expect(
        within(dialog).getByText('Blocked: stop running work before deleting'),
      ).toBeTruthy()
      expect(dialog.querySelector('.dsm-blocker-box')).not.toBeNull()
      expect(
        (
          within(dialog).getByRole('button', {
            name: 'Delete session permanently',
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(true)
      expect(document.activeElement).toBe(
        within(dialog).getByRole('button', { name: 'Keep sessions' }),
      )

      const reinspectButtons = within(dialog).getAllByRole('button', {
        name: 'Re-check dependencies',
      })
      expect(reinspectButtons.length).toBeGreaterThanOrEqual(1)
      fireEvent.click(reinspectButtons[0] as HTMLButtonElement)
      await waitFor(() => {
        expect(inspectCalls).toBe(2)
      })
      await waitFor(() => {
        expect(
          within(dialog).queryByText(
            'Blocked: stop running work before deleting',
          ),
        ).toBeNull()
      })
      await waitFor(() => {
        expect(
          (
            within(dialog).getByRole('button', {
              name: 'Delete session permanently',
            }) as HTMLButtonElement
          ).disabled,
        ).toBe(false)
      })
      expect(inspectBody).toEqual({ sessionIds: ['arch-alpha-0001'] })

      fireEvent.keyDown(document, { key: 'Escape' })
      expect(onClose).toHaveBeenCalledTimes(1)
    })

    it('shows the cascade explanation and L1 safe-boundary facts for subagent and side sessions', async () => {
      installFetch({
        [API_ENDPOINTS.inspectDelete]: () =>
          jsonResponse({
            ok: true,
            data: makeInspect({
              targets: [makeTarget()],
              cascade: [
                makeCascade({
                  sessionId: 'cascade-sub-1',
                  title: 'Subagent child',
                  origin: 'subagent',
                  sizeBytes: 1024,
                }),
                makeCascade({
                  sessionId: 'cascade-side-2',
                  title: 'Side child',
                  origin: 'side',
                  sizeBytes: 512,
                }),
              ],
              idleLiveSessions: [
                {
                  sessionId: 'arch-alpha-0001',
                  title: 'Archived chat A',
                  origin: null,
                },
              ],
            }),
          }),
      })
      render(
        <DeleteConfirmModal
          sessionIds={['arch-alpha-0001']}
          t={enT}
          onClose={vi.fn()}
          refreshHostSessions={noopRefresh}
        />,
      )
      const dialog = await screen.findByRole('dialog')
      await within(dialog).findByText('Cascade deletions')
      expect(
        within(dialog).getByText(
          'Permanently delete 3 archived session(s) and cascade items',
        ),
      ).toBeTruthy()
      expect(
        within(dialog).getByText(
          'Total to delete: 3 · Estimated space freed: 3.5 KB',
        ),
      ).toBeTruthy()
      expect(
        within(dialog).getByText(
          'This will safely release 1 idle session memory handle(s) before deleting disk files.',
        ),
      ).toBeTruthy()
      expect(within(dialog).getByText('Subagent child')).toBeTruthy()
      expect(within(dialog).getByText('Side child')).toBeTruthy()
      expect(within(dialog).getByText('Subagent')).toBeTruthy()
      expect(within(dialog).getByText('Side')).toBeTruthy()
      expect(dialog.querySelectorAll('.dsm-cascade-item')).toHaveLength(3)
      expect(dialog.querySelector('.dsm-cascade-box')).not.toBeNull()
      expect(dialog.querySelector('.dsm-irreversible-strip')).not.toBeNull()
      expect(
        within(dialog).getByText(
          'This operation cannot be undone. Session files and selected dependencies will be permanently removed from disk.',
        ),
      ).toBeTruthy()
      expect(
        within(dialog).getByRole('button', {
          name: /^Delete permanently \(\d+\)$/,
        }),
      ).toBeTruthy()
    })

    it('forces an explicit decision for every rewind branch and re-inspects when toggled while preserving choices and schedule checks', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      const inspectBodies: DeleteInspectRequest[] = []
      const executeBodies: DeleteExecuteRequest[] = []
      const onClose = vi.fn()
      installFetch({
        [API_ENDPOINTS.inspectDelete]: (init) => {
          const body = JSON.parse(
            String(init?.body ?? '{}'),
          ) as DeleteInspectRequest
          inspectBodies.push(body)
          const ids = body.deleteRewindIds ?? []
          const rewindA = makeRewind({
            sessionId: 'rewind-a',
            title: 'Rewind branch A',
            selectedForDelete: ids.includes('rewind-a'),
          })
          const rewindB = makeRewind({
            sessionId: 'rewind-b',
            title: 'Rewind branch B',
            sizeBytes: 512,
            cascadeCount: 0,
            cascadeBytes: 0,
            selectedForDelete: ids.includes('rewind-b'),
          })
          const cascade = ids.includes('rewind-a')
            ? [
                makeCascade({
                  sessionId: 'cascade-rewind-a',
                  title: 'Rewind A child',
                }),
              ]
            : []
          const scheduleBlockers =
            ids.length > 0
              ? [makeSchedule({ id: 'sched-required', title: 'Required task' })]
              : []
          return jsonResponse({
            ok: true,
            data: makeInspect({
              targets: [makeTarget()],
              rewindBlockers: [rewindA, rewindB],
              cascade,
              scheduleBlockers,
            }),
          })
        },
        [API_ENDPOINTS.executeDelete]: (init) => {
          executeBodies.push(
            JSON.parse(String(init?.body ?? '{}')) as DeleteExecuteRequest,
          )
          return jsonResponse({ ok: true, data: makeExecuteResult() })
        },
      })
      render(
        <DeleteConfirmModal
          sessionIds={['arch-alpha-0001']}
          t={enT}
          onClose={onClose}
          refreshHostSessions={noopRefresh}
        />,
      )
      const dialog = await screen.findByRole('dialog')
      await within(dialog).findByText('Rewind branches need a decision')
      expect(dialog.querySelector('.dsm-cascade-box')).not.toBeNull()
      expect(dialog.querySelector('.dsm-irreversible-strip')).not.toBeNull()
      const cardFor = (name: string) =>
        within(dialog)
          .getByText(name)
          .closest('.dsm-rewind-card') as HTMLElement
      const choice = (name: string, label: string) =>
        within(cardFor(name)).getByRole('radio', {
          name: label,
        }) as HTMLInputElement
      const confirmButton = () =>
        within(dialog).getByRole('button', {
          name: /^Delete permanently/,
        }) as HTMLButtonElement

      expect(
        choice('Rewind branch A', 'Keep as independent root').checked,
      ).toBe(false)
      expect(choice('Rewind branch A', 'Delete permanently').checked).toBe(
        false,
      )
      expect(confirmButton().disabled).toBe(true)
      expect(
        within(dialog).getByText(
          'Choose keep or delete for every rewind branch first.',
        ),
      ).toBeTruthy()
      await waitFor(() => {
        expect(inspectBodies).toHaveLength(1)
      })
      expect(inspectBodies[0]).toEqual({ sessionIds: ['arch-alpha-0001'] })

      fireEvent.click(choice('Rewind branch A', 'Delete permanently'))
      await waitFor(() => {
        expect(inspectBodies).toHaveLength(2)
      })
      expect(inspectBodies[1]).toEqual({
        sessionIds: ['arch-alpha-0001'],
        deleteRewindIds: ['rewind-a'],
      })
      await within(dialog).findByText('Rewind A child')
      expect(within(dialog).getByText('Required task')).toBeTruthy()
      expect(confirmButton().disabled).toBe(true)

      const requiredCheckbox = within(dialog).getByLabelText(
        'Confirm deletion of schedule task Required task',
      ) as HTMLInputElement
      fireEvent.click(requiredCheckbox)
      expect(requiredCheckbox.checked).toBe(true)
      expect(confirmButton().disabled).toBe(true)

      fireEvent.click(choice('Rewind branch B', 'Delete permanently'))
      await waitFor(() => {
        expect(inspectBodies).toHaveLength(3)
      })
      expect(inspectBodies[2]).toEqual({
        sessionIds: ['arch-alpha-0001'],
        deleteRewindIds: ['rewind-a', 'rewind-b'],
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
      })
      await waitFor(() => {
        expect(confirmButton().disabled).toBe(false)
      })
      expect(choice('Rewind branch A', 'Delete permanently').checked).toBe(true)
      expect(choice('Rewind branch B', 'Delete permanently').checked).toBe(true)
      expect(
        (
          within(dialog).getByLabelText(
            'Confirm deletion of schedule task Required task',
          ) as HTMLInputElement
        ).checked,
      ).toBe(true)
      expect(
        within(dialog).queryByText(
          'Choose keep or delete for every rewind branch first.',
        ),
      ).toBeNull()

      fireEvent.click(choice('Rewind branch A', 'Keep as independent root'))
      await waitFor(() => {
        expect(inspectBodies).toHaveLength(4)
      })
      expect(inspectBodies[3]).toEqual({
        sessionIds: ['arch-alpha-0001'],
        deleteRewindIds: ['rewind-b'],
      })
      await waitFor(() => {
        expect(within(dialog).queryByText('Rewind A child')).toBeNull()
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
      })
      await waitFor(() => {
        expect(confirmButton().disabled).toBe(false)
      })
      expect(
        choice('Rewind branch A', 'Keep as independent root').checked,
      ).toBe(true)
      expect(choice('Rewind branch B', 'Delete permanently').checked).toBe(true)
      expect(
        (
          within(dialog).getByLabelText(
            'Confirm deletion of schedule task Required task',
          ) as HTMLInputElement
        ).checked,
      ).toBe(true)

      fireEvent.click(confirmButton())
      await waitFor(() => {
        expect(executeBodies).toHaveLength(1)
      })
      expect(executeBodies[0]).toEqual({
        sessionIds: ['arch-alpha-0001'],
        rewindDecisions: { 'rewind-a': 'keep', 'rewind-b': 'delete' },
        deleteScheduleIds: ['sched-required'],
      })
      await waitFor(() => {
        expect(onClose).toHaveBeenCalledTimes(1)
      })
    })

    it('omits deleteRewindIds when the last rewind is switched back to keep', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      const inspectBodies: DeleteInspectRequest[] = []
      installFetch({
        [API_ENDPOINTS.inspectDelete]: (init) => {
          const body = JSON.parse(
            String(init?.body ?? '{}'),
          ) as DeleteInspectRequest
          inspectBodies.push(body)
          const ids = body.deleteRewindIds ?? []
          return jsonResponse({
            ok: true,
            data: makeInspect({
              targets: [makeTarget()],
              rewindBlockers: [
                makeRewind({
                  sessionId: 'rewind-a',
                  title: 'Rewind branch A',
                  selectedForDelete: ids.includes('rewind-a'),
                }),
              ],
            }),
          })
        },
      })
      render(
        <DeleteConfirmModal
          sessionIds={['arch-alpha-0001']}
          t={enT}
          onClose={vi.fn()}
          refreshHostSessions={noopRefresh}
        />,
      )
      const dialog = await screen.findByRole('dialog')
      await within(dialog).findByText('Rewind branches need a decision')
      const card = () =>
        within(dialog)
          .getByText('Rewind branch A')
          .closest('.dsm-rewind-card') as HTMLElement
      fireEvent.click(
        within(card()).getByRole('radio', { name: 'Delete permanently' }),
      )
      await waitFor(() => {
        expect(inspectBodies).toHaveLength(2)
      })
      expect(inspectBodies[1]).toEqual({
        sessionIds: ['arch-alpha-0001'],
        deleteRewindIds: ['rewind-a'],
      })
      fireEvent.click(
        within(card()).getByRole('radio', {
          name: 'Keep as independent root',
        }),
      )
      await waitFor(() => {
        expect(inspectBodies).toHaveLength(3)
      })
      expect(inspectBodies[2]).toEqual({
        sessionIds: ['arch-alpha-0001'],
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
      })
      await waitFor(() => {
        expect(
          (
            within(dialog).getByRole('button', {
              name: /^Delete permanently/,
            }) as HTMLButtonElement
          ).disabled,
        ).toBe(false)
      })
    })

    it('requires every required schedule to be checked, lets optional tasks stay unchecked, and posts the assembled decisions', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      const inspectBodies: DeleteInspectRequest[] = []
      const executeBodies: DeleteExecuteRequest[] = []
      const executeResult = makeExecuteResult({
        deletedSessions: [
          {
            sessionId: 'arch-alpha-0001',
            title: 'Archived chat A',
            origin: null,
            role: 'target',
            freedBytes: 2048,
            missingOnDisk: false,
          },
        ],
        freedBytes: 2048,
      })
      installFetch({
        [API_ENDPOINTS.inspectDelete]: (init) => {
          inspectBodies.push(
            JSON.parse(String(init?.body ?? '{}')) as DeleteInspectRequest,
          )
          return jsonResponse({
            ok: true,
            data: makeInspect({
              targets: [makeTarget()],
              scheduleBlockers: [
                makeSchedule({
                  id: 'sched-required',
                  title: 'Required task',
                  required: true,
                  status: 'active',
                  relation: 'direct',
                }),
                makeSchedule({
                  id: 'sched-optional',
                  title: 'Optional task',
                  required: false,
                  status: 'ended',
                  relation: 'involved',
                }),
              ],
            }),
          })
        },
        [API_ENDPOINTS.executeDelete]: (init) => {
          executeBodies.push(
            JSON.parse(String(init?.body ?? '{}')) as DeleteExecuteRequest,
          )
          return jsonResponse({ ok: true, data: executeResult })
        },
      })
      const order: string[] = []
      const refreshHostSessions = vi.fn(async () => {
        order.push('refresh')
      })
      const onDeleted = vi.fn(() => {
        order.push('deleted')
      })
      const onClose = vi.fn(() => {
        order.push('close')
      })
      render(
        <DeleteConfirmModal
          sessionIds={['arch-alpha-0001']}
          t={enT}
          onClose={onClose}
          onDeleted={onDeleted}
          refreshHostSessions={refreshHostSessions}
        />,
      )
      const dialog = await screen.findByRole('dialog')
      await within(dialog).findByText('Linked schedule tasks')
      expect(within(dialog).getByText('Required task')).toBeTruthy()
      expect(within(dialog).getByText('Optional task')).toBeTruthy()
      expect(within(dialog).getByText('Running')).toBeTruthy()
      expect(within(dialog).getByText('Ended')).toBeTruthy()
      expect(within(dialog).getByText('Direct target')).toBeTruthy()
      expect(within(dialog).getByText('Historically involved')).toBeTruthy()
      expect(within(dialog).getByText('Must confirm')).toBeTruthy()
      expect(within(dialog).getByText('Optional')).toBeTruthy()
      const confirmButton = () =>
        within(dialog).getByRole('button', {
          name: /^Delete permanently/,
        }) as HTMLButtonElement
      expect(confirmButton().disabled).toBe(true)

      const requiredCheckbox = () =>
        within(dialog).getByLabelText(
          'Confirm deletion of schedule task Required task',
        ) as HTMLInputElement
      const optionalCheckbox = () =>
        within(dialog).getByLabelText(
          'Confirm deletion of schedule task Optional task',
        ) as HTMLInputElement
      // Required tasks start checked; optional tasks stay unchecked.
      expect(requiredCheckbox().checked).toBe(true)
      expect(optionalCheckbox().checked).toBe(false)
      expect(
        within(dialog).queryByText(
          'Check every required schedule task before deleting.',
        ),
      ).toBeNull()

      fireEvent.click(requiredCheckbox())
      expect(requiredCheckbox().checked).toBe(false)
      expect(
        within(dialog).getByText(
          'Check every required schedule task before deleting.',
        ),
      ).toBeTruthy()
      expect(confirmButton().disabled).toBe(true)

      fireEvent.click(requiredCheckbox())
      expect(requiredCheckbox().checked).toBe(true)
      expect(
        within(dialog).queryByText(
          'Check every required schedule task before deleting.',
        ),
      ).toBeNull()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
      })
      await waitFor(() => {
        expect(confirmButton().disabled).toBe(false)
      })

      fireEvent.click(optionalCheckbox())
      expect(optionalCheckbox().checked).toBe(true)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
      })
      await waitFor(() => {
        expect(confirmButton().disabled).toBe(false)
      })
      expect(inspectBodies).toEqual([{ sessionIds: ['arch-alpha-0001'] }])

      fireEvent.click(confirmButton())
      await waitFor(() => {
        expect(executeBodies).toHaveLength(1)
      })
      expect(executeBodies[0]).toEqual({
        sessionIds: ['arch-alpha-0001'],
        deleteScheduleIds: ['sched-required', 'sched-optional'],
      })
      await waitFor(() => {
        expect(onClose).toHaveBeenCalledTimes(1)
      })
      expect(onDeleted).toHaveBeenCalledWith(executeResult)
      expect(refreshHostSessions).toHaveBeenCalledTimes(1)
      expect(order).toEqual(['refresh', 'deleted', 'close'])
    })

    it('does not block confirmation for optional-only schedule tasks', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      const executeBodies: DeleteExecuteRequest[] = []
      installFetch({
        [API_ENDPOINTS.inspectDelete]: () =>
          jsonResponse({
            ok: true,
            data: makeInspect({
              targets: [makeTarget()],
              scheduleBlockers: [
                makeSchedule({
                  id: 'sched-optional',
                  title: 'Optional task',
                  required: false,
                  status: 'ended',
                  relation: 'involved',
                }),
              ],
            }),
          }),
        [API_ENDPOINTS.executeDelete]: (init) => {
          executeBodies.push(
            JSON.parse(String(init?.body ?? '{}')) as DeleteExecuteRequest,
          )
          return jsonResponse({ ok: true, data: makeExecuteResult() })
        },
      })
      const onClose = vi.fn()
      render(
        <DeleteConfirmModal
          sessionIds={['arch-alpha-0001']}
          t={enT}
          onClose={onClose}
          refreshHostSessions={noopRefresh}
        />,
      )
      const dialog = await screen.findByRole('dialog')
      await within(dialog).findByText('Linked schedule tasks')
      expect(
        within(dialog).queryByText(
          'Check every required schedule task before deleting.',
        ),
      ).toBeNull()
      const confirm = within(dialog).getByRole('button', {
        name: /^Delete permanently/,
      }) as HTMLButtonElement
      expect(confirm.disabled).toBe(true)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
      })
      await waitFor(() => {
        expect(confirm.disabled).toBe(false)
      })
      fireEvent.click(confirm)
      await waitFor(() => {
        expect(executeBodies).toEqual([
          { sessionIds: ['arch-alpha-0001'], deleteScheduleIds: [] },
        ])
      })
      await waitFor(() => {
        expect(onClose).toHaveBeenCalledTimes(1)
      })
    })

    it('ignores host refresh failures after a successful deletion', async () => {
      installFetch({
        [API_ENDPOINTS.inspectDelete]: () =>
          jsonResponse({
            ok: true,
            data: makeInspect({ targets: [makeTarget()] }),
          }),
        [API_ENDPOINTS.executeDelete]: () =>
          jsonResponse({ ok: true, data: makeExecuteResult() }),
      })
      const refreshHostSessions = vi.fn(async () => {
        throw new Error('host refresh failed')
      })
      const onDeleted = vi.fn()
      const onClose = vi.fn()
      render(
        <DeleteConfirmModal
          sessionIds={['arch-alpha-0001']}
          t={enT}
          onClose={onClose}
          onDeleted={onDeleted}
          refreshHostSessions={refreshHostSessions}
        />,
      )
      const dialog = await screen.findByRole('dialog')
      await waitFor(() => {
        expect(
          (
            within(dialog).getByRole('button', {
              name: 'Delete session permanently',
            }) as HTMLButtonElement
          ).disabled,
        ).toBe(false)
      })
      fireEvent.click(
        within(dialog).getByRole('button', {
          name: 'Delete session permanently',
        }),
      )
      await waitFor(() => {
        expect(onClose).toHaveBeenCalledTimes(1)
      })
      expect(onDeleted).toHaveBeenCalledTimes(1)
      expect(refreshHostSessions).toHaveBeenCalledTimes(1)
    })

    it('shows a localized execute error and allows re-inspecting into a hard blocker', async () => {
      let inspectCalls = 0
      const inspectBodies: DeleteInspectRequest[] = []
      installFetch({
        [API_ENDPOINTS.inspectDelete]: (init) => {
          inspectCalls += 1
          inspectBodies.push(
            JSON.parse(String(init?.body ?? '{}')) as DeleteInspectRequest,
          )
          const data =
            inspectCalls === 1
              ? makeInspect({ targets: [makeTarget()] })
              : makeInspect({
                  targets: [makeTarget()],
                  activeBlockers: [
                    {
                      sessionId: 'arch-alpha-0001',
                      sessionTitle: 'Archived chat A',
                      kind: 'session_activity',
                      detail: 'Session activity is still running',
                    },
                  ],
                })
          return jsonResponse({ ok: true, data })
        },
        [API_ENDPOINTS.executeDelete]: () =>
          jsonResponse(
            {
              ok: false,
              code: 'session_active',
              error: 'Session still has running work',
            },
            409,
          ),
      })
      render(
        <DeleteConfirmModal
          sessionIds={['arch-alpha-0001']}
          t={zhT}
          onClose={vi.fn()}
          refreshHostSessions={noopRefresh}
        />,
      )
      const dialog = await screen.findByRole('dialog')
      await waitFor(() => {
        expect(
          (
            within(dialog).getByRole('button', {
              name: '永久删除会话',
            }) as HTMLButtonElement
          ).disabled,
        ).toBe(false)
      })
      fireEvent.click(
        within(dialog).getByRole('button', { name: '永久删除会话' }),
      )
      await waitFor(() => {
        expect(
          within(dialog).getByText(/一个或多个会话仍有正在运行的工作/),
        ).toBeTruthy()
      })
      expect(screen.getByRole('dialog')).toBeTruthy()
      const reinspectButtons = within(dialog).getAllByRole('button', {
        name: '重新检查',
      })
      expect(reinspectButtons.length).toBeGreaterThanOrEqual(1)
      fireEvent.click(reinspectButtons[0] as HTMLButtonElement)
      await waitFor(() => {
        expect(inspectCalls).toBe(2)
      })
      await within(dialog).findByText('会话活动')
      expect(
        (
          within(dialog).getByRole('button', {
            name: '永久删除会话',
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(true)
      expect(inspectBodies).toEqual([
        { sessionIds: ['arch-alpha-0001'] },
        { sessionIds: ['arch-alpha-0001'] },
      ])
    })

    it('auto-classifies a cascade delete as L1 with a five-second countdown, cancel focus, and a single aria-live announcement', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      let executeCalls = 0
      installFetch({
        [API_ENDPOINTS.inspectDelete]: () =>
          jsonResponse({
            ok: true,
            data: makeInspect({
              targets: [makeTarget()],
              cascade: [makeCascade()],
            }),
          }),
        [API_ENDPOINTS.executeDelete]: () => {
          executeCalls += 1
          return jsonResponse({ ok: true, data: makeExecuteResult() })
        },
      })
      render(
        <DeleteConfirmModal
          sessionIds={['arch-alpha-0001']}
          t={enT}
          onClose={vi.fn()}
          refreshHostSessions={noopRefresh}
        />,
      )
      const dialog = await screen.findByRole('dialog')
      await within(dialog).findByText('Cascade deletions')
      expect(dialog.querySelector('.dsm-cascade-box')).not.toBeNull()
      expect(dialog.querySelector('.dsm-irreversible-strip')).not.toBeNull()

      const confirm = () =>
        within(dialog).getByRole('button', {
          name: /^Delete permanently/,
        }) as HTMLButtonElement
      expect(confirm().textContent).toBe('Delete permanently (5)')
      expect(confirm().disabled).toBe(true)
      expect(confirm().getAttribute('aria-disabled')).toBe('true')
      expect(document.activeElement).toBe(
        within(dialog).getByRole('button', { name: 'Keep sessions' }),
      )

      // Clicking during the countdown does nothing.
      fireEvent.click(confirm())
      expect(executeCalls).toBe(0)

      const live = dialog.querySelector(
        '.dsm-sr-only[aria-live="polite"]',
      ) as HTMLElement
      expect(live.textContent).toBe('')
      let announcements = 0
      let lastText = ''
      const observer = new MutationObserver(() => {
        const text = live.textContent ?? ''
        if (
          text.includes('Countdown finished') &&
          !lastText.includes('Countdown finished')
        ) {
          announcements += 1
        }
        lastText = text
      })
      observer.observe(live, {
        childList: true,
        characterData: true,
        subtree: true,
      })

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000)
      })
      expect(confirm().textContent).toBe('Delete permanently (4)')
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4000)
      })
      expect(confirm().textContent).toBe('Delete permanently (2)')
      expect(confirm().disabled).toBe(false)
      expect(confirm().getAttribute('aria-disabled')).toBeNull()
      expect(live.textContent).toBe(
        'Countdown finished. Permanent deletion can now be confirmed.',
      )
      expect(announcements).toBe(1)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000)
      })
      expect(announcements).toBe(1)
      observer.disconnect()

      fireEvent.click(confirm())
      await waitFor(() => {
        expect(executeCalls).toBe(1)
      })
    })

    it('resets the L1 countdown to 5 when dependencies are re-checked or options change', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      let inspectCalls = 0
      installFetch({
        [API_ENDPOINTS.inspectDelete]: () => {
          inspectCalls += 1
          return jsonResponse({
            ok: true,
            data: makeInspect({
              targets: [makeTarget()],
              scheduleBlockers: [
                makeSchedule({
                  id: 'sched-required',
                  title: 'Required task',
                  required: true,
                }),
              ],
            }),
          })
        },
      })
      render(
        <DeleteConfirmModal
          sessionIds={['arch-alpha-0001']}
          t={enT}
          onClose={vi.fn()}
          refreshHostSessions={noopRefresh}
        />,
      )
      const dialog = await screen.findByRole('dialog')
      await within(dialog).findByText('Linked schedule tasks')
      expect(within(dialog).getByText('Delete permanently (5)')).toBeTruthy()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000)
      })
      expect(within(dialog).getByText('Delete permanently (3)')).toBeTruthy()

      // Changing a schedule option resets the countdown to 5.
      fireEvent.click(
        within(dialog).getByLabelText(
          'Confirm deletion of schedule task Required task',
        ),
      )
      expect(within(dialog).getByText('Delete permanently (5)')).toBeTruthy()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000)
      })
      expect(within(dialog).getByText('Delete permanently (3)')).toBeTruthy()

      // Re-check dependencies resets the countdown to 5 again.
      fireEvent.click(
        within(dialog).getAllByRole('button', {
          name: 'Re-check dependencies',
        })[0] as HTMLButtonElement,
      )
      await waitFor(() => {
        expect(inspectCalls).toBe(2)
      })
      expect(within(dialog).getByText('Delete permanently (5)')).toBeTruthy()
    })
  })

  it('registers the archived-session context menu, opens the overlay dialog, and refreshes sessions after deletion', async () => {
    const inspectBodies: DeleteInspectRequest[] = []
    let executeBody: DeleteExecuteRequest | null = null
    installFetch({
      [API_ENDPOINTS.getStatus]: () =>
        jsonResponse({ ok: true, data: baseStatus }),
      [API_ENDPOINTS.scanUpgrade]: () =>
        jsonResponse({ ok: true, data: emptyUpgradeScan }),
      [API_ENDPOINTS.scanOldGenerations]: () =>
        jsonResponse({ ok: true, data: emptyOldGenScan }),
      [API_ENDPOINTS.listArchived]: () =>
        jsonResponse({ ok: true, data: makeArchivedList() }),
      [API_ENDPOINTS.inspectDelete]: (init) => {
        inspectBodies.push(
          JSON.parse(String(init?.body ?? '{}')) as DeleteInspectRequest,
        )
        return jsonResponse({
          ok: true,
          data: makeInspect({ targets: [makeTarget()] }),
        })
      },
      [API_ENDPOINTS.executeDelete]: (init) => {
        executeBody = JSON.parse(
          String(init?.body ?? '{}'),
        ) as DeleteExecuteRequest
        return jsonResponse({
          ok: true,
          data: makeExecuteResult({
            deletedSessions: [
              {
                sessionId: 'arch-alpha-0001',
                title: 'Archived chat A',
                origin: null,
                role: 'target',
                freedBytes: 1024,
                missingOnDisk: false,
              },
            ],
            freedBytes: 1024,
          }),
        })
      },
    })
    const {
      ctx,
      fiber,
      contributions,
      unregister,
      notify,
      workspacesList,
      refresh,
    } = await setupMenuHost(['arch-alpha-0001'])
    activeContexts.push(ctx)
    await waitFor(() => {
      expect(contributions).toHaveLength(2)
    })
    const contribution = contributions.find(
      (item) => item.id === 'sessionManager.deleteArchived',
    ) as MenuContribution<'session'>
    expect(contribution).toBeTruthy()
    expect(contribution.id).toBe('sessionManager.deleteArchived')
    expect(contribution.target).toBe('session')
    expect(contribution.order).toBe(700)
    const observed =
      contribution.observe?.(targetOf('arch-alpha-0001', 'Archived chat A')) ??
      []
    expect(observed).toContain(workspacesList)

    const unarchivedActions = await contribution.resolve(
      targetOf('other-session', 'Other chat'),
      new AbortController().signal,
    )
    expect(unarchivedActions).toEqual([])
    const actions = await contribution.resolve(
      targetOf('arch-alpha-0001', 'Archived chat A'),
      new AbortController().signal,
    )
    expect(actions).toHaveLength(2)
    const unarchiveAction = actions[0]
    expect(unarchiveAction).toMatchObject({
      id: 'unarchiveArchived',
      label: 'Unarchive session',
      separatorBefore: true,
      afterContent: true,
    })
    expect(unarchiveAction?.danger).not.toBe(true)
    const deleteAction = actions[1]
    expect(deleteAction).toMatchObject({
      id: 'deleteArchived',
      label: 'Delete archived session permanently',
      danger: true,
      separatorBefore: false,
      afterContent: true,
    })

    render(ctx.slots.renderSlot('root', {}))
    await act(async () => {
      await deleteAction?.run?.()
    })
    const dialog = await screen.findByRole('dialog')
    expect(
      within(dialog).getByText('Permanently delete archived session'),
    ).toBeTruthy()
    expect(dialog.closest('[data-slot="shell.overlay"]')).not.toBeNull()
    await waitFor(() => {
      expect(inspectBodies).toEqual([{ sessionIds: ['arch-alpha-0001'] }])
    })
    expect(
      within(dialog).getByText(
        'Total to delete: 1 · Estimated space freed: 2 KB',
      ),
    ).toBeTruthy()
    await waitFor(() => {
      expect(
        (
          within(dialog).getByRole('button', {
            name: 'Delete session permanently',
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false)
    })
    const order: string[] = []
    refresh.mockImplementation(async () => {
      order.push('refresh')
    })
    notify.mockImplementation(() => {
      order.push('notify')
    })
    fireEvent.click(
      within(dialog).getByRole('button', {
        name: 'Delete session permanently',
      }),
    )
    await waitFor(() => {
      expect(executeBody).toEqual({ sessionIds: ['arch-alpha-0001'] })
    })
    await waitFor(() => {
      expect(notify).toHaveBeenCalledWith(
        'Deleted 1 session(s), freed 1 KB.',
        true,
      )
    })
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(order).toEqual(['refresh', 'notify'])
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull()
    })

    await act(async () => {
      await fiber.dispose()
    })
    expect(unregister).toHaveBeenCalledTimes(2)
    expect(ctx.slots.entries('shell.overlay')).toHaveLength(0)
  })

  it('unarchives from the context menu action, notifies, refreshes host sessions, and reports failures safely', async () => {
    const unarchiveBodies: UnarchiveSessionsRequest[] = []
    let fail = false
    const fetchMock = installFetch({
      [API_ENDPOINTS.unarchiveArchived]: (init) => {
        if (fail) throw new Error('unarchive exploded')
        const body = JSON.parse(
          String(init?.body ?? '{}'),
        ) as UnarchiveSessionsRequest
        unarchiveBodies.push(body)
        return jsonResponse({
          ok: true,
          data: {
            unarchivedSessionIds: body.sessionIds,
            skippedSessionIds: [],
            archivedSessionIds: [],
            errors: [],
          },
        })
      },
    })
    const { ctx, contributions, notify, refresh } = await setupMenuHost([
      'arch-alpha-0001',
    ])
    activeContexts.push(ctx)
    await waitFor(() => {
      expect(contributions).toHaveLength(2)
    })
    const contribution = contributions.find(
      (item) => item.id === 'sessionManager.deleteArchived',
    ) as MenuContribution<'session'>
    const actions = await contribution.resolve(
      targetOf('arch-alpha-0001', 'Archived chat A'),
      new AbortController().signal,
    )
    const unarchiveAction = actions.find(
      (action) => action.id === 'unarchiveArchived',
    )
    expect(unarchiveAction).toBeTruthy()

    await act(async () => {
      await unarchiveAction?.run?.()
    })
    expect(unarchiveBodies).toEqual([{ sessionIds: ['arch-alpha-0001'] }])
    expect(notify).toHaveBeenCalledWith('Unarchived 1 session(s)', true)
    expect(refresh).toHaveBeenCalledTimes(1)
    const unarchiveCall = fetchMock.mock.calls.find(([input]) =>
      String(input).endsWith(API_ENDPOINTS.unarchiveArchived),
    )
    expect(unarchiveCall?.[1]).toMatchObject({
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
    })

    fail = true
    notify.mockClear()
    await act(async () => {
      await unarchiveAction?.run?.()
    })
    expect(notify).toHaveBeenCalledWith(
      'Failed to unarchive session(s): Could not reach the DSH host: unarchive exploded',
      false,
    )
    expect(refresh).toHaveBeenCalledTimes(1)
  })
})
