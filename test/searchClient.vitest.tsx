// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useEffect, useSyncExternalStore, type ReactNode } from 'react'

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
  UNGROUPED_WORKSPACE_ID,
  type AdvancedSearchEventsResult,
  type AdvancedSearchSessionsResult,
  type AdvancedSearchSessionHit,
  type GetSessionToolPolicyResult,
  type IndexTaskSnapshot,
  type IndexWorkerStatus,
  type OldGenerationScanResult,
  type PluginTaskAlert,
  type PluginTaskSnapshot,
  type PluginTasksStatusResult,
  type SearchDbStats,
  type SearchIndexStatusResult,
  type SearchToolPolicyStatusResult,
  type SearchToolWorkspacePolicy,
  type SessionManagerStatus,
  type UpgradeScanResult,
  type WorkspaceIndexSummary,
} from '../src/types.ts'
import {
  cancelWorkspaceIndex,
  cancelTask,
  clearWorkspaceIndex,
  compactSearchIndex,
  getSearchIndexStatus,
  getSearchToolPolicy,
  getTasks,
  getSessionToolPolicy,
  rebuildWorkspaceIndex,
  retryTasksWorker,
  searchEvents,
  searchSessions,
  SessionManagerApiError,
  updateSearchToolPolicy,
  updateSessionToolPolicy,
  updateWorkspaceIndex,
} from '../src/client/api.ts'
import { errorMessage } from '../src/client/errors.ts'
import { createTranslator } from '../src/client/locale/index.ts'
import { en } from '../src/client/locale/en.ts'
import { zh } from '../src/client/locale/zh.ts'
import { CSS } from '../src/client/styles.ts'
import { formatBytes } from '../src/client/format.ts'
import { SearchSection } from '../src/client/panel/SearchSection.tsx'
import {
  SessionManagerPage,
  type SessionManagerPageProps,
} from '../src/client/panel/SessionManagerPage.tsx'
import {
  createSessionManagerUiStore,
  type SessionManagerUiState,
} from '../src/client/panel/ui-store.ts'
import {
  SessionToolPanelSection,
  type SessionToolPanelSectionProps,
} from '../src/client/panel/SessionToolPanelSection.tsx'
import {
  parseSearchQuery,
  removeQueryChip,
} from '../src/client/panel/search-query-parser.ts'
import {
  getWorkspaceBatchTargets,
  pruneSelectedWorkspaceIds,
  resolveCancelledWorkspace,
  summarizeWorkspaceBatchResults,
} from '../src/client/panel/workspace-index-actions.ts'
import {
  createNavigationStore,
  type NavigationStore,
} from '../src/client/panel/navigation-store.ts'
import * as SessionManagerClient from '../src/client/index.ts'

const enT = createTranslator(en)
const PageTestPortal = ({ children }: { children?: ReactNode }) => (
  <>{children}</>
)
const usePageTestPortal = () => PageTestPortal

function pageTestProps(): SessionManagerPageProps {
  const instance = createSessionManagerUiStore().create()
  return {
    useStore: <Selected,>(
      selector: (state: SessionManagerUiState) => Selected,
    ) =>
      useSyncExternalStore(instance.subscribe, () =>
        selector(instance.getSnapshot()),
      ),
    actions: instance.actions,
    t: enT,
    useDocumentPortal: usePageTestPortal,
    refreshHostSessions: async () => {},
    navigationStore: createNavigationStore(),
    openHostSession: () => {},
    notify: () => {},
  }
}
const TOOL_SESSION_ID =
  'sess-tool-1' as SessionToolPanelSectionProps['sessionId']
const zhT = createTranslator(zh)

function makeWorkspace(
  overrides: Partial<WorkspaceIndexSummary> = {},
): WorkspaceIndexSummary {
  return {
    workspaceId: 'ws-alpha',
    title: 'Alpha',
    path: '/work/alpha',
    isUngrouped: false,
    enabled: true,
    includeToolResult: false,
    status: 'idle',
    totalSessions: 5,
    indexedSessions: 5,
    indexSizeBytes: 4096,
    progressCompleted: 0,
    progressTotal: 0,
    lastFailed: 0,
    lastIndexedAt: 1_700_000_000_000,
    lastError: null,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  }
}

function makeDbStats(overrides: Partial<SearchDbStats> = {}): SearchDbStats {
  return {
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
    ...overrides,
  }
}

function makeTask(
  overrides: Partial<IndexTaskSnapshot> = {},
): IndexTaskSnapshot {
  const now = 1_700_000_000_000
  return {
    taskId: 'task-1',
    kind: 'workspace_rebuild',
    phase: 'indexing',
    workspaceId: 'ws-alpha',
    workspaceTitle: 'Alpha',
    sessionId: null,
    progressCompleted: 3,
    progressTotal: 10,
    failedCount: 0,
    cancellable: true,
    reason: null,
    error: null,
    createdAt: now,
    startedAt: now,
    updatedAt: now,
    finishedAt: null,
    ...overrides,
  }
}

function makeWorkerStatus(
  overrides: Partial<IndexWorkerStatus> = {},
): IndexWorkerStatus {
  return {
    workerState: 'ready',
    restartCount: 0,
    activeTask: null,
    queuedTasks: [],
    recentTasks: [],
    dbStats: makeDbStats(),
    lastError: null,
    ...overrides,
  }
}

function makePluginTask(
  overrides: Partial<PluginTaskSnapshot> = {},
): PluginTaskSnapshot {
  const now = 1_700_000_000_000
  return {
    taskId: 'ptask-1',
    domain: 'searchIndex',
    kind: 'search_rebuild',
    phase: 'running',
    title: 'Rebuild index',
    stage: 'indexing',
    scopeLabel: 'Alpha',
    workspaceId: 'ws-alpha',
    completed: 3,
    total: 10,
    indeterminate: false,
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

function makePluginAlert(
  overrides: Partial<PluginTaskAlert> = {},
): PluginTaskAlert {
  return {
    id: 'alert-1',
    domain: 'searchIndex',
    severity: 'error',
    message: 'sqlite busy',
    retryable: true,
    createdAt: 1_700_000_000_000,
    ...overrides,
  }
}

function makeTasksStatus(
  overrides: Partial<PluginTasksStatusResult> = {},
): PluginTasksStatusResult {
  return {
    activeTasks: [],
    queuedTasks: [],
    recentTasks: [],
    alerts: [],
    searchDbStats: makeDbStats(),
    updatedAt: 1_700_000_000_000,
    ...overrides,
  }
}

function makeStatus(
  overrides: Partial<SearchIndexStatusResult> = {},
): SearchIndexStatusResult {
  return {
    available: true,
    unavailableReason: null,
    dbPath: '/state/session-manager/search.db',
    dbSizeBytes: 2048,
    dbStats: makeDbStats(),
    workerStatus: makeWorkerStatus(),
    enabledWorkspaceCount: 1,
    totalIndexedSessions: 5,
    workspaces: [
      makeWorkspace(),
      makeWorkspace({
        workspaceId: 'ws-beta',
        title: 'Beta',
        path: '/work/beta',
        enabled: false,
        totalSessions: 3,
        indexedSessions: 0,
        indexSizeBytes: 0,
        lastIndexedAt: null,
      }),
    ],
    ...overrides,
  }
}

function makeWorkspaceToolPolicy(
  overrides: Partial<SearchToolWorkspacePolicy> = {},
): SearchToolWorkspacePolicy {
  return {
    toolDisabledOverride: false,
    allowCrossWorkspaceRead: true,
    crossWorkspaceEnabled: 'inherit',
    currentSessionSearchEnabled: 'inherit',
    updatedAt: 1_700_000_000_000,
    ...overrides,
  }
}

function makeToolPolicy(
  overrides: Partial<SearchToolPolicyStatusResult> = {},
): SearchToolPolicyStatusResult {
  return {
    global: {
      toolsEnabled: false,
      onlyIndexedWorkspaces: true,
      allowCrossWorkspaceByDefault: false,
      allowCurrentSessionSearch: true,
      updatedAt: 1_700_000_000_000,
    },
    workspaces: [
      {
        workspaceId: 'ws-alpha',
        workspaceTitle: 'Alpha',
        indexEnabled: true,
        policy: makeWorkspaceToolPolicy(),
      },
      {
        workspaceId: 'ws-beta',
        workspaceTitle: 'Beta',
        indexEnabled: false,
        policy: makeWorkspaceToolPolicy(),
      },
    ],
    externalHostLinked: false,
    exposure: {
      activeAgentCount: 4,
      baseVisibleCount: 2,
      currentSessionOnlyCount: 1,
      crossWorkspaceVisibleCount: 1,
      hiddenCount: 2,
    },
    ...overrides,
  }
}

function makeSessionToolPolicy(
  overrides: Partial<GetSessionToolPolicyResult> = {},
): GetSessionToolPolicyResult {
  return {
    sessionId: 'sess-tool-1',
    workspaceId: 'ws-alpha',
    session: { crossWorkspaceMode: 'inherit', updatedAt: 1_700_000_000_000 },
    effective: {
      baseToolsVisible: true,
      workspaceSearchIndexed: true,
      crossWorkspaceToolVisible: true,
      currentSessionSearchVisible: true,
      currentSessionOnlyMode: false,
      readableCrossWorkspaceIds: ['ws-beta'],
    },
    externalHostLinked: false,
    ...overrides,
  }
}

function makeSessionHit(
  overrides: Partial<AdvancedSearchSessionHit> = {},
): AdvancedSearchSessionHit {
  const sessionId = overrides.sessionId ?? 'sess-search-1'
  const bestMatch: AdvancedSearchSessionHit['bestMatch'] = {
    sessionId,
    seq: 12,
    type: 'assistant/message',
    time: 1_700_000_000_000,
    surface: 'current',
    snippet: '这是 中文 搜索 的最佳命中摘要',
    matchField: 'both',
    ...(overrides.bestMatch ?? {}),
  }
  return {
    sessionId,
    title: '中文 搜索 会话',
    workspaceId: 'ws-alpha',
    workspaceTitle: 'Alpha',
    cwd: '/work/alpha',
    origin: 'subagent',
    parentSessionId: null,
    live: false,
    persisted: true,
    createdAt: 1_700_000_000_000,
    matchCount: 3,
    ...overrides,
    bestMatch,
    matches: overrides.matches ?? [bestMatch],
  }
}

function makeSessionsResult(
  overrides: Partial<AdvancedSearchSessionsResult> = {},
): AdvancedSearchSessionsResult {
  return {
    query: '中文 搜索',
    queryTokens: ['中文', '搜索'],
    items: [],
    nextCursor: null,
    totalMatchedSessions: 0,
    enabledWorkspaceCount: 1,
    tookMs: 12,
    ...overrides,
  }
}

function makeEventsResult(
  overrides: Partial<AdvancedSearchEventsResult> = {},
): AdvancedSearchEventsResult {
  return {
    sessionId: 'sess-search-1',
    title: '中文 搜索 会话',
    query: '中文 搜索',
    queryTokens: ['中文', '搜索'],
    items: [],
    nextCursor: null,
    totalMatchedEvents: 0,
    tookMs: 1,
    ...overrides,
  }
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
    workspaceSearch: true,
  },
  upgradeJob: null,
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

type Route = (init?: RequestInit) => Response | Promise<Response>

interface FetchCall {
  pathname: string
  init: RequestInit | undefined
  url: string
}

function installFetch(routes: Partial<Record<string, Route>>): FetchCall[] {
  const calls: FetchCall[] = []
  const fetchMock = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url
      const pathname = new URL(url, 'http://localhost').pathname
      calls.push({ pathname, init, url })
      const handler = routes[pathname]
      if (handler === undefined)
        throw new Error('Unexpected fetch URL: ' + pathname)
      return handler(init)
    },
  )
  vi.stubGlobal('fetch', fetchMock)
  return calls
}

function bodyOf(call: FetchCall | undefined): unknown {
  return JSON.parse(String(call?.init?.body ?? '{}'))
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve()
  })
}

function workspaceRow(name: string): HTMLElement {
  const rows = Array.from(
    document.querySelectorAll<HTMLElement>('.dsm-search-ws-item'),
  )
  const row = rows.find((item) => item.textContent?.includes(name))
  if (row === undefined) throw new Error('workspace row not found: ' + name)
  return row
}

function workspaceBatchSelectAllCheckbox(): HTMLInputElement {
  const bar = workspaceBatchBar()
  if (bar === null) throw new Error('workspace batch bar not found')
  return within(bar).getByRole('checkbox', {
    name: 'Select all workspaces',
  }) as HTMLInputElement
}

function workspaceSelectCheckbox(name: string): HTMLInputElement {
  return within(workspaceRow(name)).getByRole('checkbox', {
    name: `Select workspace "${name}"`,
  }) as HTMLInputElement
}

function workspaceBatchBar(): HTMLElement | null {
  return screen.queryByRole('region', {
    name: 'Workspace index batch actions',
  })
}

const activeContexts: Context[] = []

function createMemoryStorage(): Storage {
  const data = new Map<string, string>()
  return {
    get length() {
      return data.size
    },
    clear: () => {
      data.clear()
    },
    getItem: (key: string) => data.get(key) ?? null,
    key: (index: number) => Array.from(data.keys())[index] ?? null,
    removeItem: (key: string) => {
      data.delete(key)
    },
    setItem: (key: string, value: string) => {
      data.set(key, value)
    },
  }
}

beforeEach(() => {
  vi.restoreAllMocks()
  // jsdom in this setup does not expose Storage; install a minimal one so the
  // persisted tab store behaves like the browser and can be reset per test.
  vi.stubGlobal('localStorage', createMemoryStorage())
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

describe('search client contract', () => {
  it('keeps en and zh dictionaries symmetric and covers the new search error codes', () => {
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
    for (const key of [
      'error.search_engine_unavailable',
      'error.invalid_query',
      'error.stale_cursor',
      'error.workspace_not_found',
      'error.workspace_index_disabled',
      'error.task_not_found',
      'error.worker_degraded',
    ] as const) {
      expect(en[key]).toBeTruthy()
      expect(zh[key]).toBeTruthy()
    }
    expect(enT('error.search_engine_unavailable')).toContain('search index')
    expect(enT('error.stale_cursor')).toContain('cursor')
    expect(zhT('error.workspace_not_found')).toContain('工作区')
    for (const code of [
      'workspace_index_disabled',
      'task_not_found',
      'worker_degraded',
    ] as const) {
      const error = new SessionManagerApiError('raw host message', {
        code,
        status: 409,
      })
      expect(errorMessage(error, enT)).toBe(enT(`error.${code}`))
      expect(errorMessage(error, zhT)).toBe(zhT(`error.${code}`))
    }
    expect(enT('contextMenu.workspaceSearch')).toBe(
      'Search sessions in this workspace',
    )
    expect(zhT('contextMenu.workspaceSearch')).toContain('工作区')
  })

  it('styles the search marks and the focused workspace row', () => {
    expect(CSS).toContain('.dsm-search-mark')
    expect(CSS).toContain('.dsm-search-ws-focused')
    expect(CSS).toContain('.dsm-search-summary')
    expect(CSS).toContain('.dsm-search-ws-item')
    expect(CSS).toContain('.dsm-subrow--event')
    expect(CSS).toContain('.dsm-search-chips')
    expect(CSS).toContain('.dsm-syntax-help')
    expect(CSS).toContain('.dsm-syntax-error')
    expect(CSS).not.toContain('.dsm-search-ws-row')
    expect(CSS).not.toContain('.dsm-search-ws-status')
    expect(CSS).not.toContain('.dsm-search-ws-toolbar')
    expect(CSS).not.toContain('.dsm-search-token')
  })

  it('wraps all phase-3 search endpoints and unified task hub endpoints', async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        jsonResponse({ ok: true, data: {} }),
    )
    vi.stubGlobal('fetch', fetchMock)

    await getSearchIndexStatus()
    await getTasks()
    await cancelTask('task-1')
    await retryTasksWorker()
    await updateWorkspaceIndex({ workspaceId: 'ws-alpha', enabled: true })
    await rebuildWorkspaceIndex('ws-alpha')
    await clearWorkspaceIndex('ws-alpha')
    await cancelWorkspaceIndex({ workspaceId: 'ws-alpha' })
    await compactSearchIndex({ forceFullVacuum: true })
    await searchSessions({
      query: '中文 搜索',
      workspaceIds: ['ws-alpha'],
      eventTypes: ['user/message'],
      matchesPerSession: 5,
    })
    await searchEvents({
      sessionId: 'sess-1',
      query: '中文',
      eventTypes: ['tool/call'],
      cursor: 'c1',
    })

    const calls = fetchMock.mock.calls
    expect(calls).toHaveLength(11)
    expect(calls[0]?.[0]).toBe(API_ENDPOINTS.getSearchIndexStatus)
    expect(calls[0]?.[1]).toMatchObject({
      method: 'GET',
      credentials: 'same-origin',
    })
    expect(calls[1]?.[0]).toBe(API_ENDPOINTS.getTasks)
    expect(calls[1]?.[1]).toMatchObject({ method: 'GET' })
    expect(calls[2]?.[0]).toBe(API_ENDPOINTS.cancelTask)
    expect(calls[2]?.[1]).toMatchObject({ method: 'POST' })
    expect(JSON.parse(String(calls[2]?.[1]?.body))).toEqual({
      taskId: 'task-1',
    })
    expect(calls[3]?.[0]).toBe(API_ENDPOINTS.retryTasksWorker)
    expect(calls[3]?.[1]).toMatchObject({ method: 'POST' })
    expect(JSON.parse(String(calls[3]?.[1]?.body))).toEqual({})
    expect(calls[4]?.[0]).toBe(API_ENDPOINTS.updateWorkspaceIndex)
    expect(calls[4]?.[1]).toMatchObject({ method: 'POST' })
    expect(JSON.parse(String(calls[4]?.[1]?.body))).toEqual({
      workspaceId: 'ws-alpha',
      enabled: true,
    })
    for (const index of [4, 5, 6, 7, 8]) {
      expect(calls[index]?.[1]).toMatchObject({ method: 'POST' })
    }
    expect(JSON.parse(String(calls[5]?.[1]?.body))).toEqual({
      workspaceId: 'ws-alpha',
    })
    expect(JSON.parse(String(calls[6]?.[1]?.body))).toEqual({
      workspaceId: 'ws-alpha',
    })
    expect(JSON.parse(String(calls[7]?.[1]?.body))).toEqual({
      workspaceId: 'ws-alpha',
    })
    expect(JSON.parse(String(calls[8]?.[1]?.body))).toEqual({
      forceFullVacuum: true,
    })
    expect(calls[5]?.[0]).toBe(API_ENDPOINTS.rebuildWorkspaceIndex)
    expect(calls[6]?.[0]).toBe(API_ENDPOINTS.clearWorkspaceIndex)
    expect(calls[7]?.[0]).toBe(API_ENDPOINTS.cancelWorkspaceIndex)
    expect(calls[8]?.[0]).toBe(API_ENDPOINTS.compactSearchIndex)
    expect(calls[9]?.[0]).toBe(API_ENDPOINTS.searchSessions)
    expect(JSON.parse(String(calls[9]?.[1]?.body))).toEqual({
      query: '中文 搜索',
      workspaceIds: ['ws-alpha'],
      eventTypes: ['user/message'],
      matchesPerSession: 5,
    })
    expect(calls[10]?.[0]).toBe(API_ENDPOINTS.searchEvents)
    expect(JSON.parse(String(calls[10]?.[1]?.body))).toEqual({
      sessionId: 'sess-1',
      query: '中文',
      eventTypes: ['tool/call'],
      cursor: 'c1',
    })
  })

  it('publishes, stores, and clears navigation requests with stable snapshots', () => {
    const store = createNavigationStore()
    const listener = vi.fn()
    const unsubscribe = store.subscribe(listener)
    expect(store.getSnapshot()).toBeNull()

    store.requestNavigation({ tab: 'search', workspaceId: 'ws-alpha' })
    const first = store.getSnapshot()
    expect(first).toMatchObject({ tab: 'search', workspaceId: 'ws-alpha' })
    expect(store.getSnapshot()).toBe(first)
    expect(listener).toHaveBeenCalledTimes(1)

    store.requestNavigation({ tab: 'search' })
    expect(store.getSnapshot()?.workspaceId).toBeUndefined()

    store.clear()
    expect(store.getSnapshot()).toBeNull()
    const calls = listener.mock.calls.length
    store.clear()
    expect(listener.mock.calls.length).toBe(calls)

    unsubscribe()
    store.requestNavigation({ tab: 'archive' })
    expect(listener.mock.calls.length).toBe(calls)
  })
})

describe('SearchSection status banners', () => {
  it('warns when the search backend is not available', async () => {
    installFetch({
      [API_ENDPOINTS.getSearchIndexStatus]: () =>
        jsonResponse({
          ok: true,
          data: makeStatus({
            available: false,
            unavailableReason: 'query backend missing',
            enabledWorkspaceCount: 0,
            workspaces: [],
          }),
        }),
    })
    render(<SearchSection t={enT} />)
    await screen.findByText('Search backend is not active')
    expect(screen.getByText(/dsh-session-manager\/query/)).toBeTruthy()
    expect(screen.getByText(/query backend missing/)).toBeTruthy()
  })

  it('guides the user to enable a workspace when none is enabled', async () => {
    installFetch({
      [API_ENDPOINTS.getSearchIndexStatus]: () =>
        jsonResponse({
          ok: true,
          data: makeStatus({ enabledWorkspaceCount: 0, workspaces: [] }),
        }),
    })
    render(<SearchSection t={enT} />)
    await screen.findByText('No workspace index is enabled')
    expect(screen.getByText('Workspace Index Management')).toBeTruthy()
  })
})

describe('SearchSection advanced search flow', () => {
  it('searches, highlights, expands event hits, opens a session, and pages results', async () => {
    const hit1 = makeSessionHit()
    const hit2 = makeSessionHit({
      sessionId: 'abcdef1234567890',
      title: null,
      workspaceId: UNGROUPED_WORKSPACE_ID,
      workspaceTitle: null,
      origin: null,
      matchCount: 1,
      bestMatch: {
        sessionId: 'abcdef1234567890',
        seq: 4,
        type: 'user/message',
        time: 1_700_000_010_000,
        surface: 'current',
        snippet: '只有正文 中文 命中',
        matchField: 'body',
      },
    })
    const hit3 = makeSessionHit({
      sessionId: 'sess-search-3',
      title: '第三页会话',
      matchCount: 1,
    })
    const page1 = makeSessionsResult({
      items: [hit1, hit2],
      nextCursor: 'next-session',
      totalMatchedSessions: 3,
    })
    const page2 = makeSessionsResult({
      items: [hit3],
      nextCursor: null,
      totalMatchedSessions: 3,
    })

    const sessionBodies: unknown[] = []
    const eventBodies: unknown[] = []
    const calls = installFetch({
      [API_ENDPOINTS.getSearchIndexStatus]: () =>
        jsonResponse({ ok: true, data: makeStatus() }),
      [API_ENDPOINTS.searchSessions]: (init) => {
        sessionBodies.push(JSON.parse(String(init?.body ?? '{}')))
        return jsonResponse({
          ok: true,
          data: sessionBodies.length === 1 ? page1 : page2,
        })
      },
      [API_ENDPOINTS.searchEvents]: (init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          cursor?: string
        }
        eventBodies.push(body)
        if (body.cursor === 'evt-next') {
          return jsonResponse({
            ok: true,
            data: makeEventsResult({
              items: [
                {
                  sessionId: 'sess-search-1',
                  seq: 20,
                  type: 'tool/call',
                  time: 1_700_000_020_000,
                  surface: 'current',
                  snippet: '后续 中文 搜索 命中',
                  matchField: 'body',
                },
              ],
              nextCursor: null,
              totalMatchedEvents: 3,
            }),
          })
        }
        return jsonResponse({
          ok: true,
          data: makeEventsResult({
            items: [
              {
                sessionId: 'sess-search-1',
                seq: 12,
                type: 'assistant/message',
                time: 1_700_000_000_000,
                surface: 'current',
                snippet: '第一条 中文 搜索 事件',
                matchField: 'both',
              },
              {
                sessionId: 'sess-search-1',
                seq: 15,
                type: 'user/message',
                time: 1_700_000_010_000,
                surface: 'shadowed',
                snippet: '第二条 中文 搜索 事件',
                matchField: 'body',
              },
            ],
            nextCursor: 'evt-next',
            totalMatchedEvents: 3,
          }),
        })
      },
    })

    const onOpen = vi.fn()
    render(<SearchSection t={enT} openHostSession={onOpen} />)
    await screen.findByText('Advanced Session Search')
    await screen.findByText('Enabled workspaces')

    const searchbox = screen.getByRole('searchbox', {
      name: 'Search indexed sessions',
    })
    fireEvent.change(searchbox, { target: { value: '  中文 搜索  ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))

    await screen.findByText('中文 搜索 会话')
    expect(sessionBodies[0]).toEqual({
      query: '中文 搜索',
      eventTypes: ['user/message', 'assistant/message'],
      matchesPerSession: 3,
    })
    expect(screen.getByText('3 matching session(s)')).toBeTruthy()
    expect(screen.getByText('12 ms')).toBeTruthy()
    expect(
      Array.from(
        document.querySelectorAll('.dsm-search-summary .dsm-badge'),
      ).map((node) => node.textContent),
    ).toEqual(['中文', '搜索'])
    expect(
      document.querySelectorAll('mark.dsm-search-mark').length,
    ).toBeGreaterThan(0)
    expect(
      document.querySelectorAll('mark.dsm-search-mark')[0]?.textContent,
    ).toBe('中文')
    expect(screen.getByText('3 hit(s)')).toBeTruthy()
    expect(screen.getByText('Title and body match')).toBeTruthy()
    expect(screen.getByText('Subagent')).toBeTruthy()
    expect(screen.getByText('Untitled session')).toBeTruthy()
    expect(screen.queryByText('abcdef12')).toBeNull()
    expect(screen.queryByText('abcdef1234567890')).toBeNull()
    expect(screen.queryByText('sess-search-1')).toBeNull()
    expect(
      Array.from(document.querySelectorAll('.dsm-search-hit-snippet')).some(
        (node) => node.textContent === '只有正文 中文 命中',
      ),
    ).toBe(true)

    const openButtons = screen.getAllByRole('button', { name: 'Open session' })
    fireEvent.click(openButtons[0] as HTMLButtonElement)
    expect(onOpen).toHaveBeenCalledWith('sess-search-1')

    fireEvent.click(screen.getByRole('button', { name: 'Show all hits (3)' }))
    await waitFor(() => {
      expect(
        Array.from(document.querySelectorAll('.dsm-search-hit-snippet')).some(
          (node) => node.textContent === '第一条 中文 搜索 事件',
        ),
      ).toBe(true)
    })
    expect(screen.getByText('sess-search-1')).toBeTruthy()
    expect(eventBodies[0]).toEqual({
      sessionId: 'sess-search-1',
      query: '中文 搜索',
      eventTypes: ['user/message', 'assistant/message'],
    })
    expect(screen.getAllByText('#12').length).toBeGreaterThan(0)
    expect(screen.getAllByText('assistant/message').length).toBeGreaterThan(0)
    expect(screen.getByText('shadowed')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Load more hits' }))
    await waitFor(() => {
      expect(
        Array.from(document.querySelectorAll('.dsm-search-hit-snippet')).some(
          (node) => node.textContent === '后续 中文 搜索 命中',
        ),
      ).toBe(true)
    })
    expect(eventBodies[1]).toMatchObject({
      sessionId: 'sess-search-1',
      cursor: 'evt-next',
    })

    fireEvent.click(screen.getByRole('button', { name: 'Load more sessions' }))
    await screen.findByText('第三页会话')
    expect(sessionBodies[1]).toMatchObject({ cursor: 'next-session' })
    expect(document.querySelectorAll('.dsm-list-row--search').length).toBe(3)

    expect(
      calls.some((call) => call.pathname === API_ENDPOINTS.searchSessions),
    ).toBe(true)
  })

  it('sends workspace and event-scope filters without archived options', async () => {
    const bodies: unknown[] = []
    installFetch({
      [API_ENDPOINTS.getSearchIndexStatus]: () =>
        jsonResponse({ ok: true, data: makeStatus() }),
      [API_ENDPOINTS.searchSessions]: (init) => {
        bodies.push(JSON.parse(String(init?.body ?? '{}')))
        return jsonResponse({
          ok: true,
          data: makeSessionsResult({ items: [makeSessionHit()] }),
        })
      },
    })
    render(<SearchSection t={enT} />)
    await screen.findByText('Enabled workspaces')

    fireEvent.change(
      screen.getByRole('searchbox', { name: 'Search indexed sessions' }),
      { target: { value: '中文' } },
    )
    fireEvent.change(screen.getByLabelText('Workspace'), {
      target: { value: 'ws-alpha' },
    })
    fireEvent.change(screen.getByLabelText('Event scope'), {
      target: { value: 'tools' },
    })
    expect(
      screen.queryByRole('checkbox', { name: 'Include archived sessions' }),
    ).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    await screen.findByText('中文 搜索 会话')

    expect(bodies[0]).toEqual({
      query: '中文',
      workspaceIds: ['ws-alpha'],
      eventTypes: ['tool/call', 'tool/result'],
      matchesPerSession: 3,
    })
  })

  it('shows a stale-cursor notice with a one-click re-search', async () => {
    let calls = 0
    installFetch({
      [API_ENDPOINTS.getSearchIndexStatus]: () =>
        jsonResponse({ ok: true, data: makeStatus() }),
      [API_ENDPOINTS.searchSessions]: () => {
        calls += 1
        if (calls === 1) {
          return jsonResponse(
            { ok: false, code: 'stale_cursor', error: 'cursor expired' },
            409,
          )
        }
        return jsonResponse({
          ok: true,
          data: makeSessionsResult({ items: [makeSessionHit()] }),
        })
      },
    })
    render(<SearchSection t={enT} />)
    await screen.findByText('Enabled workspaces')
    fireEvent.change(
      screen.getByRole('searchbox', { name: 'Search indexed sessions' }),
      { target: { value: '中文 搜索' } },
    )
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))

    await screen.findByText('Search cursor is stale')
    fireEvent.click(screen.getByRole('button', { name: 'Search again' }))
    await screen.findByText('中文 搜索 会话')
    expect(calls).toBe(2)
  })

  it('clears the query and results with the clear button', async () => {
    installFetch({
      [API_ENDPOINTS.getSearchIndexStatus]: () =>
        jsonResponse({ ok: true, data: makeStatus() }),
      [API_ENDPOINTS.searchSessions]: () =>
        jsonResponse({
          ok: true,
          data: makeSessionsResult({ items: [makeSessionHit()] }),
        }),
    })
    render(<SearchSection t={enT} />)
    await screen.findByText('Enabled workspaces')
    fireEvent.change(
      screen.getByRole('searchbox', { name: 'Search indexed sessions' }),
      { target: { value: '中文 搜索' } },
    )
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    await screen.findByText('中文 搜索 会话')
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    expect(screen.queryByText('中文 搜索 会话')).toBeNull()
    expect(
      (
        screen.getByRole('searchbox', {
          name: 'Search indexed sessions',
        }) as HTMLInputElement
      ).value,
    ).toBe('')
  })

  it('defaults matchesPerSession to 3 and re-searches when the Top N changes', async () => {
    const bodies: unknown[] = []
    installFetch({
      [API_ENDPOINTS.getSearchIndexStatus]: () =>
        jsonResponse({ ok: true, data: makeStatus() }),
      [API_ENDPOINTS.searchSessions]: (init) => {
        bodies.push(JSON.parse(String(init?.body ?? '{}')))
        return jsonResponse({
          ok: true,
          data: makeSessionsResult({ items: [makeSessionHit()] }),
        })
      },
    })
    render(<SearchSection t={enT} />)
    await screen.findByText('Enabled workspaces')
    const topN = screen.getByLabelText(
      'Matches per session',
    ) as HTMLSelectElement
    expect(topN.value).toBe('3')
    fireEvent.change(
      screen.getByRole('searchbox', { name: 'Search indexed sessions' }),
      { target: { value: '中文 搜索' } },
    )
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    await screen.findByText('中文 搜索 会话')
    expect(bodies).toHaveLength(1)
    expect(bodies[0]).toEqual({
      query: '中文 搜索',
      eventTypes: ['user/message', 'assistant/message'],
      matchesPerSession: 3,
    })

    fireEvent.change(topN, { target: { value: '1' } })
    await waitFor(() => expect(bodies).toHaveLength(2))
    expect(bodies[1]).toMatchObject({ matchesPerSession: 1 })

    fireEvent.change(topN, { target: { value: '5' } })
    await waitFor(() => expect(bodies).toHaveLength(3))
    expect(bodies[2]).toMatchObject({ matchesPerSession: 5 })
    expect(topN.value).toBe('5')

    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    fireEvent.change(topN, { target: { value: '3' } })
    await flush()
    expect(bodies).toHaveLength(3)
  })

  it('renders multiple top matches per session and hides expand when all hits are shown', async () => {
    const matchA = {
      sessionId: 'sess-multi',
      seq: 12,
      type: 'assistant/message',
      time: 1_700_000_000_000,
      surface: 'current' as const,
      snippet: '第一条 中文 搜索 命中',
      matchField: 'both' as const,
    }
    const matchB = {
      sessionId: 'sess-multi',
      seq: 15,
      type: 'user/message',
      time: 1_700_000_010_000,
      surface: 'shadowed' as const,
      snippet: '第二条 中文 搜索 命中',
      matchField: 'body' as const,
    }
    const hitComplete = makeSessionHit({
      sessionId: 'sess-multi',
      title: '两条命中会话',
      matchCount: 2,
      bestMatch: matchA,
      matches: [matchA, matchB],
    })
    const hitMore = makeSessionHit({
      sessionId: 'sess-more',
      title: '多条命中会话',
      matchCount: 4,
      bestMatch: { ...matchA, sessionId: 'sess-more' },
      matches: [
        { ...matchA, sessionId: 'sess-more' },
        { ...matchB, sessionId: 'sess-more' },
      ],
    })
    const hitFallback = makeSessionHit({
      sessionId: 'sess-fallback',
      title: '回退命中会话',
      matchCount: 1,
      matches: [],
    })
    installFetch({
      [API_ENDPOINTS.getSearchIndexStatus]: () =>
        jsonResponse({ ok: true, data: makeStatus() }),
      [API_ENDPOINTS.searchSessions]: () =>
        jsonResponse({
          ok: true,
          data: makeSessionsResult({
            items: [hitComplete, hitMore, hitFallback],
            totalMatchedSessions: 3,
          }),
        }),
    })
    render(<SearchSection t={enT} />)
    await screen.findByText('Enabled workspaces')
    fireEvent.change(
      screen.getByRole('searchbox', { name: 'Search indexed sessions' }),
      { target: { value: '中文 搜索' } },
    )
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    await screen.findByText('两条命中会话')

    const snippets = Array.from(
      document.querySelectorAll('.dsm-search-hit-snippet'),
    ).map((node) => node.textContent)
    expect(
      snippets.filter((text) => text === '第一条 中文 搜索 命中'),
    ).toHaveLength(2)
    expect(
      snippets.filter((text) => text === '第二条 中文 搜索 命中'),
    ).toHaveLength(2)

    const completeRow = screen
      .getByText('两条命中会话')
      .closest('.dsm-list-row') as HTMLElement
    const moreRow = screen
      .getByText('多条命中会话')
      .closest('.dsm-list-row') as HTMLElement
    const fallbackRow = screen
      .getByText('回退命中会话')
      .closest('.dsm-list-row') as HTMLElement

    expect(within(completeRow).getByText('Title and body match')).toBeTruthy()
    expect(within(completeRow).getByText('Body match')).toBeTruthy()
    expect(within(completeRow).getByText('#12')).toBeTruthy()
    expect(within(completeRow).getByText('#15')).toBeTruthy()
    expect(within(moreRow).getByText('Title and body match')).toBeTruthy()
    expect(within(moreRow).getByText('Body match')).toBeTruthy()
    expect(within(moreRow).getByText('#12')).toBeTruthy()
    expect(within(moreRow).getByText('#15')).toBeTruthy()
    expect(
      within(completeRow).queryByRole('button', { name: /Show all hits/ }),
    ).toBeNull()
    expect(
      within(moreRow).getByRole('button', { name: 'Show all hits (4)' }),
    ).toBeTruthy()
    expect(
      Array.from(fallbackRow.querySelectorAll('.dsm-search-hit-snippet')).map(
        (node) => node.textContent,
      ),
    ).toEqual(['这是 中文 搜索 的最佳命中摘要'])
    expect(
      within(fallbackRow).queryByRole('button', { name: /Show all hits/ }),
    ).toBeNull()
  })
})

describe('search query parser', () => {
  it('parses supported field prefixes into typed chips', () => {
    const result = parseSearchQuery(
      'workspace:ws-alpha type:message session:sess-1 title:"hello world"',
    )
    expect(result.error).toBeNull()
    expect(
      result.chips.map((chip) => ({
        field: chip.field,
        value: chip.value,
        raw: chip.raw,
        kind: chip.kind,
      })),
    ).toEqual([
      {
        field: 'workspace',
        value: 'ws-alpha',
        raw: 'workspace:ws-alpha',
        kind: 'field',
      },
      { field: 'type', value: 'message', raw: 'type:message', kind: 'field' },
      {
        field: 'session',
        value: 'sess-1',
        raw: 'session:sess-1',
        kind: 'field',
      },
      {
        field: 'title',
        value: 'hello world',
        raw: 'title:"hello world"',
        kind: 'field',
      },
    ])
  })

  it('parses quoted phrases and -term exclusions', () => {
    const result = parseSearchQuery(
      '"exact phrase" plain -excluded -"quoted out"',
    )
    expect(result.error).toBeNull()
    expect(
      result.chips.map((chip) => ({
        kind: chip.kind,
        value: chip.value,
        raw: chip.raw,
        negated: chip.negated ?? false,
      })),
    ).toEqual([
      {
        kind: 'phrase',
        value: 'exact phrase',
        raw: '"exact phrase"',
        negated: false,
      },
      {
        kind: 'exclude',
        value: 'excluded',
        raw: '-excluded',
        negated: true,
      },
      {
        kind: 'exclude',
        value: 'quoted out',
        raw: '-"quoted out"',
        negated: true,
      },
    ])
  })

  it('does not treat http:// URLs as field prefixes', () => {
    const result = parseSearchQuery(
      'http://example.com/a https://example.com/b file:///tmp/x',
    )
    expect(result.error).toBeNull()
    expect(result.chips).toEqual([])
  })

  it('reports unknown fields and unclosed quotes as syntax errors', () => {
    const unknown = parseSearchQuery('title:ok foo:bar')
    expect(unknown.chips.map((chip) => chip.field)).toEqual(['title'])
    expect(unknown.error).toEqual({ kind: 'unknown_field', field: 'foo' })

    const archived = parseSearchQuery('archived:true')
    expect(archived.chips).toEqual([])
    expect(archived.error).toEqual({ kind: 'unknown_field', field: 'archived' })

    expect(parseSearchQuery('"unterminated').error).toEqual({
      kind: 'unclosed_quote',
    })
    const quotedField = parseSearchQuery('title:"unterminated')
    expect(quotedField.error).toEqual({ kind: 'unclosed_quote' })
    expect(quotedField.chips).toEqual([])
  })

  it('removeQueryChip drops the chip span and collapses surrounding whitespace', () => {
    const query = 'alpha title:beta  gamma'
    const parsed = parseSearchQuery(query)
    expect(parsed.chips).toHaveLength(1)
    expect(removeQueryChip(query, parsed.chips[0]!)).toBe('alpha gamma')

    const only = parseSearchQuery('title:beta')
    expect(removeQueryChip('title:beta', only.chips[0]!)).toBe('')

    const trailing = parseSearchQuery('alpha title:beta')
    expect(removeQueryChip('alpha title:beta', trailing.chips[0]!)).toBe(
      'alpha',
    )

    const phrase = parseSearchQuery('say "hello world" now')
    expect(removeQueryChip('say "hello world" now', phrase.chips[0]!)).toBe(
      'say now',
    )
  })
})

describe('SearchSection condition chips', () => {
  it('renders removable FilterChips for workspace and event range filters', async () => {
    installFetch({
      [API_ENDPOINTS.getSearchIndexStatus]: () =>
        jsonResponse({ ok: true, data: makeStatus() }),
    })
    render(<SearchSection t={enT} />)
    await screen.findByText('Enabled workspaces')

    fireEvent.change(screen.getByLabelText('Workspace'), {
      target: { value: 'ws-alpha' },
    })
    expect(screen.getByText('Workspace: Alpha')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Event scope'), {
      target: { value: 'tools' },
    })
    expect(screen.getByText('Range: Tool calls')).toBeTruthy()
    expect(
      document.querySelectorAll('.dsm-filter-chip--removable'),
    ).toHaveLength(2)

    fireEvent.click(
      screen.getByRole('button', { name: 'Remove filter Workspace: Alpha' }),
    )
    expect(
      (screen.getByLabelText('Workspace') as HTMLSelectElement).value,
    ).toBe('')
    expect(screen.queryByText('Workspace: Alpha')).toBeNull()

    fireEvent.click(
      screen.getByRole('button', { name: 'Remove filter Range: Tool calls' }),
    )
    expect(
      (screen.getByLabelText('Event scope') as HTMLSelectElement).value,
    ).toBe('messages')
    expect(screen.queryByText('Range: Tool calls')).toBeNull()
    expect(
      document.querySelectorAll('.dsm-filter-chip--removable'),
    ).toHaveLength(0)
  })

  it('renders parsed query conditions as removable FilterChips and removes them with ×', async () => {
    installFetch({
      [API_ENDPOINTS.getSearchIndexStatus]: () =>
        jsonResponse({ ok: true, data: makeStatus() }),
    })
    render(<SearchSection t={enT} />)
    await screen.findByText('Enabled workspaces')

    const searchbox = screen.getByRole('searchbox', {
      name: 'Search indexed sessions',
    }) as HTMLInputElement
    fireEvent.change(searchbox, {
      target: { value: 'workspace:ws-alpha title:"hello world" -draft' },
    })
    expect(screen.getByText('workspace:ws-alpha')).toBeTruthy()
    expect(screen.getByText('title:"hello world"')).toBeTruthy()
    expect(screen.getByText('-draft')).toBeTruthy()

    fireEvent.click(
      screen.getByRole('button', {
        name: 'Remove filter title:"hello world"',
      }),
    )
    expect(searchbox.value).toBe('workspace:ws-alpha -draft')

    fireEvent.click(
      screen.getByRole('button', { name: 'Remove filter workspace:ws-alpha' }),
    )
    expect(searchbox.value).toBe('-draft')

    fireEvent.click(
      screen.getByRole('button', { name: 'Remove filter -draft' }),
    )
    expect(searchbox.value).toBe('')
  })

  it('removes the last condition with Backspace when the query input is empty', async () => {
    installFetch({
      [API_ENDPOINTS.getSearchIndexStatus]: () =>
        jsonResponse({ ok: true, data: makeStatus() }),
    })
    render(<SearchSection t={enT} />)
    await screen.findByText('Enabled workspaces')

    fireEvent.change(screen.getByLabelText('Workspace'), {
      target: { value: 'ws-alpha' },
    })
    fireEvent.change(screen.getByLabelText('Event scope'), {
      target: { value: 'tools' },
    })
    expect(screen.getByText('Range: Tool calls')).toBeTruthy()
    expect(screen.getByText('Workspace: Alpha')).toBeTruthy()

    const searchbox = screen.getByRole('searchbox', {
      name: 'Search indexed sessions',
    }) as HTMLInputElement
    searchbox.focus()
    searchbox.setSelectionRange(0, 0)
    fireEvent.keyDown(searchbox, { key: 'Backspace' })
    expect(screen.queryByText('Range: Tool calls')).toBeNull()
    fireEvent.keyDown(searchbox, { key: 'Backspace' })
    expect(screen.queryByText('Workspace: Alpha')).toBeNull()
  })
})

describe('SearchSection query syntax help and keyboard shortcuts', () => {
  it('keeps the syntax help collapsed by default and toggles it', async () => {
    installFetch({
      [API_ENDPOINTS.getSearchIndexStatus]: () =>
        jsonResponse({ ok: true, data: makeStatus() }),
    })
    render(<SearchSection t={enT} />)
    await screen.findByText('Enabled workspaces')

    const toggle = screen.getByRole('button', { name: 'Syntax help' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText('Query syntax guide')).toBeNull()

    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('Query syntax guide')).toBeTruthy()
    expect(
      screen.getByText('"exact phrase" — match words in order'),
    ).toBeTruthy()
    expect(
      screen.getByText('AND / OR — combine or alternate terms'),
    ).toBeTruthy()
    expect(screen.getByText('-term — exclude matching results')).toBeTruthy()
    expect(
      screen.getByText(/field:value — supported fields: workspace:/),
    ).toBeTruthy()

    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText('Query syntax guide')).toBeNull()
  })

  it('shows inline syntax errors under the query input and links to the syntax help', async () => {
    installFetch({
      [API_ENDPOINTS.getSearchIndexStatus]: () =>
        jsonResponse({ ok: true, data: makeStatus() }),
    })
    render(<SearchSection t={enT} />)
    await screen.findByText('Enabled workspaces')

    const searchbox = screen.getByRole('searchbox', {
      name: 'Search indexed sessions',
    }) as HTMLInputElement
    fireEvent.change(searchbox, { target: { value: 'foo:bar' } })
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain(
      'Unknown field "foo:". Check the syntax help for supported fields.',
    )
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(
      (screen.getByRole('button', { name: 'Search' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true)

    fireEvent.click(
      within(alert).getByRole('button', { name: 'View syntax help' }),
    )
    expect(screen.getByText('Query syntax guide')).toBeTruthy()
    expect(
      screen
        .getByRole('button', { name: 'Syntax help' })
        .getAttribute('aria-expanded'),
    ).toBe('true')
    expect(screen.queryByRole('dialog')).toBeNull()

    fireEvent.change(searchbox, { target: { value: '"unterminated' } })
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Unclosed quotation mark in query. Close the quote or check the syntax help.',
    )
  })

  it('focuses the search input with / when focus is not in a text input', async () => {
    installFetch({
      [API_ENDPOINTS.getSearchIndexStatus]: () =>
        jsonResponse({ ok: true, data: makeStatus() }),
    })
    render(<SearchSection t={enT} />)
    await screen.findByText('Enabled workspaces')

    const searchbox = screen.getByRole('searchbox', {
      name: 'Search indexed sessions',
    }) as HTMLInputElement
    expect(document.activeElement).not.toBe(searchbox)

    fireEvent.keyDown(document.body, { key: '/' })
    expect(document.activeElement).toBe(searchbox)

    const other = document.createElement('input')
    document.body.appendChild(other)
    other.focus()
    fireEvent.keyDown(other, { key: '/' })
    expect(document.activeElement).toBe(other)
    other.remove()
  })

  it('clears a non-empty query with Escape and blurs on an empty Escape', async () => {
    installFetch({
      [API_ENDPOINTS.getSearchIndexStatus]: () =>
        jsonResponse({ ok: true, data: makeStatus() }),
    })
    render(<SearchSection t={enT} />)
    await screen.findByText('Enabled workspaces')

    const searchbox = screen.getByRole('searchbox', {
      name: 'Search indexed sessions',
    }) as HTMLInputElement
    searchbox.focus()
    fireEvent.change(searchbox, { target: { value: '中文 搜索' } })
    expect(searchbox.value).toBe('中文 搜索')

    fireEvent.keyDown(searchbox, { key: 'Escape' })
    expect(searchbox.value).toBe('')
    expect(document.activeElement).toBe(searchbox)

    fireEvent.keyDown(searchbox, { key: 'Escape' })
    expect(document.activeElement).not.toBe(searchbox)
  })
})

describe('workspace index batch helpers', () => {
  it('prunes selected workspace ids that disappeared and keeps unchanged sets', () => {
    const empty = new Set<string>()
    expect(pruneSelectedWorkspaceIds(empty, [])).toBe(empty)

    const workspaces = [
      makeWorkspace({ workspaceId: 'ws-alpha' }),
      makeWorkspace({ workspaceId: 'ws-beta' }),
    ]
    const unchanged = new Set(['ws-alpha'])
    expect(pruneSelectedWorkspaceIds(unchanged, workspaces)).toBe(unchanged)

    const stale = new Set(['ws-alpha', 'ws-gone', 'ws-beta'])
    const pruned = pruneSelectedWorkspaceIds(stale, workspaces)
    expect(pruned).not.toBe(stale)
    expect(Array.from(pruned)).toEqual(['ws-alpha', 'ws-beta'])

    const allStale = new Set(['ws-gone'])
    const cleared = pruneSelectedWorkspaceIds(allStale, workspaces)
    expect(cleared).not.toBe(allStale)
    expect(cleared.size).toBe(0)
  })

  it('partitions selected workspaces into ordered batch targets', () => {
    const alpha = makeWorkspace({
      workspaceId: 'ws-alpha',
      enabled: true,
      status: 'idle',
    })
    const beta = makeWorkspace({
      workspaceId: 'ws-beta',
      enabled: false,
      status: 'idle',
    })
    const gamma = makeWorkspace({
      workspaceId: 'ws-gamma',
      enabled: true,
      status: 'indexing',
    })
    const delta = makeWorkspace({
      workspaceId: 'ws-delta',
      enabled: false,
      status: 'indexing',
    })
    const workspaces = [alpha, beta, gamma, delta]

    expect(getWorkspaceBatchTargets(workspaces, new Set())).toEqual({
      enable: [],
      disable: [],
      rebuild: [],
      clear: [],
      cancel: [],
    })

    const targets = getWorkspaceBatchTargets(
      workspaces,
      new Set(['ws-delta', 'ws-gamma', 'ws-beta', 'ws-missing']),
    )
    expect(targets.enable.map((item) => item.workspaceId)).toEqual([
      'ws-beta',
      'ws-delta',
    ])
    expect(targets.disable.map((item) => item.workspaceId)).toEqual([
      'ws-gamma',
    ])
    expect(targets.rebuild.map((item) => item.workspaceId)).toEqual([
      'ws-gamma',
    ])
    expect(targets.clear.map((item) => item.workspaceId)).toEqual([
      'ws-beta',
      'ws-gamma',
      'ws-delta',
    ])
    expect(targets.cancel.map((item) => item.workspaceId)).toEqual([
      'ws-gamma',
      'ws-delta',
    ])
  })

  it('summarizes fulfilled and failed batch results with workspace ids', () => {
    const alpha = makeWorkspace({ workspaceId: 'ws-alpha' })
    const beta = makeWorkspace({ workspaceId: 'ws-beta' })
    const gamma = makeWorkspace({ workspaceId: 'ws-gamma' })
    const error = new Error('boom')
    const results: PromiseSettledResult<WorkspaceIndexSummary>[] = [
      { status: 'fulfilled', value: alpha },
      { status: 'rejected', reason: error },
      { status: 'fulfilled', value: gamma },
    ]

    expect(
      summarizeWorkspaceBatchResults([alpha, beta, gamma], results),
    ).toEqual({
      summaries: [alpha, gamma],
      failures: [{ workspaceId: 'ws-beta', error }],
    })
  })

  it('ignores missing or extra settled entries when summarizing', () => {
    const alpha = makeWorkspace({ workspaceId: 'ws-alpha' })
    const beta = makeWorkspace({ workspaceId: 'ws-beta' })
    const longer: PromiseSettledResult<WorkspaceIndexSummary>[] = [
      { status: 'fulfilled', value: alpha },
      { status: 'fulfilled', value: beta },
    ]
    expect(summarizeWorkspaceBatchResults([alpha], longer)).toEqual({
      summaries: [alpha],
      failures: [],
    })

    const reason = new Error('nope')
    expect(
      summarizeWorkspaceBatchResults(
        [alpha, beta],
        [{ status: 'rejected', reason }],
      ),
    ).toEqual({
      summaries: [],
      failures: [{ workspaceId: 'ws-alpha', error: reason }],
    })
  })

  it('resolves the cancelled workspace summary from the v1 cancel result', () => {
    const fallback = makeWorkspace({ workspaceId: 'ws-alpha' })
    const updated = makeWorkspace({
      workspaceId: 'ws-alpha',
      status: 'idle',
      activeTask: null,
    })
    expect(
      resolveCancelledWorkspace(
        { cancelled: true, task: null, workspace: updated },
        fallback,
      ),
    ).toBe(updated)
    expect(
      resolveCancelledWorkspace(
        { cancelled: false, task: null, workspace: null },
        fallback,
      ),
    ).toBe(fallback)
  })
})

describe('SearchSection workspace index management', () => {
  it('renders equal-height metrics and all workspaces plus the ungrouped bucket', async () => {
    installFetch({
      [API_ENDPOINTS.getSearchIndexStatus]: () =>
        jsonResponse({ ok: true, data: makeStatus() }),
    })
    render(<SearchSection t={enT} />)
    await screen.findByText('Enabled workspaces')

    expect(
      document.querySelectorAll('.dsm-metrics-strip .dsm-metric-cell'),
    ).toHaveLength(4)
    expect(screen.getByText('Indexed sessions')).toBeTruthy()
    expect(screen.getByText('Index storage')).toBeTruthy()
    expect(screen.getByText('Logical index estimate 1 KB')).toBeTruthy()
    expect(screen.getByText('Reclaimable space')).toBeTruthy()
    expect(screen.getByText('2 KB')).toBeTruthy()

    const rows = document.querySelectorAll('.dsm-search-ws-item')
    expect(rows).toHaveLength(3)
    expect(screen.getByText('Ungrouped sessions')).toBeTruthy()
    expect(
      screen.getByText(
        'Sessions that are not attached to any registered workspace',
      ),
    ).toBeTruthy()
    expect(workspaceRow('Alpha').textContent).toContain('/work/alpha')
    expect(workspaceRow('Alpha').textContent).toContain('5/5 sessions')
    expect(workspaceRow('Alpha').textContent).toContain('Logical size 4 KB')
    expect(within(workspaceRow('Alpha')).getByText('Enabled')).toBeTruthy()
    expect(within(workspaceRow('Beta')).getByText('Disabled')).toBeTruthy()
    expect(
      (
        within(workspaceRow('Beta')).getByRole('button', {
          name: 'Enable indexing',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(false)
  })

  it('renders each workspace index size using formatBytes', async () => {
    installFetch({
      [API_ENDPOINTS.getSearchIndexStatus]: () =>
        jsonResponse({
          ok: true,
          data: makeStatus({
            workspaces: [
              makeWorkspace({
                workspaceId: 'ws-alpha',
                title: 'Alpha',
                indexSizeBytes: 4096,
              }),
              makeWorkspace({
                workspaceId: 'ws-beta',
                title: 'Beta',
                enabled: false,
                indexedSessions: 0,
                indexSizeBytes: 0,
              }),
              makeWorkspace({
                workspaceId: UNGROUPED_WORKSPACE_ID,
                title: '',
                path: null,
                isUngrouped: true,
                enabled: false,
                indexSizeBytes: 1536,
              }),
            ],
          }),
        }),
    })
    render(<SearchSection t={enT} />)
    await screen.findByText('Enabled workspaces')

    expect(
      within(workspaceRow('Alpha')).getByText(
        `Logical size ${formatBytes(4096)}`,
      ),
    ).toBeTruthy()
    expect(
      within(workspaceRow('Beta')).getByText(`Logical size ${formatBytes(0)}`),
    ).toBeTruthy()
    expect(
      within(workspaceRow('Ungrouped sessions')).getByText(
        `Logical size ${formatBytes(1536)}`,
      ),
    ).toBeTruthy()
  })

  it('focuses a workspace, highlights its row, and preselects it in the workspace filter', async () => {
    installFetch({
      [API_ENDPOINTS.getSearchIndexStatus]: () =>
        jsonResponse({ ok: true, data: makeStatus() }),
    })
    const onClearFocus = vi.fn()
    render(
      <SearchSection
        t={enT}
        focusedWorkspaceId="ws-alpha"
        onClearFocus={onClearFocus}
      />,
    )
    await screen.findByText('Enabled workspaces')
    await waitFor(() => {
      expect(
        (screen.getByLabelText('Workspace') as HTMLSelectElement).value,
      ).toBe('ws-alpha')
    })
    expect(document.querySelectorAll('.dsm-search-ws-focused')).toHaveLength(1)
    expect(onClearFocus).toHaveBeenCalled()
  })

  it('toggles, rebuilds, clears, and cancels workspace index actions', async () => {
    let current = makeStatus()
    const calls = installFetch({
      [API_ENDPOINTS.getSearchIndexStatus]: () =>
        jsonResponse({ ok: true, data: current }),
      [API_ENDPOINTS.updateWorkspaceIndex]: (init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          workspaceId: string
          enabled?: boolean
          includeToolResult?: boolean
        }
        const target = current.workspaces.find(
          (item) => item.workspaceId === body.workspaceId,
        )
        if (target === undefined) throw new Error('missing workspace')
        const next = { ...target, ...body }
        current = {
          ...current,
          workspaces: current.workspaces.map((item) =>
            item.workspaceId === body.workspaceId ? next : item,
          ),
        }
        return jsonResponse({ ok: true, data: next })
      },
      [API_ENDPOINTS.rebuildWorkspaceIndex]: (init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          workspaceId: string
        }
        const target = current.workspaces.find(
          (item) => item.workspaceId === body.workspaceId,
        )
        const next = {
          ...(target ?? makeWorkspace()),
          status: 'indexing' as const,
          progressCompleted: 0,
          progressTotal: 3,
        }
        current = {
          ...current,
          workspaces: current.workspaces.map((item) =>
            item.workspaceId === body.workspaceId ? next : item,
          ),
        }
        return jsonResponse({ ok: true, data: next })
      },
      [API_ENDPOINTS.cancelWorkspaceIndex]: (init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          workspaceId: string
        }
        const target = current.workspaces.find(
          (item) => item.workspaceId === body.workspaceId,
        )
        const next = { ...(target ?? makeWorkspace()), status: 'idle' as const }
        current = {
          ...current,
          workspaces: current.workspaces.map((item) =>
            item.workspaceId === body.workspaceId ? next : item,
          ),
        }
        return jsonResponse({
          ok: true,
          data: { cancelled: true, task: null, workspace: next },
        })
      },
      [API_ENDPOINTS.clearWorkspaceIndex]: (init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          workspaceId: string
        }
        const target = current.workspaces.find(
          (item) => item.workspaceId === body.workspaceId,
        )
        const next = {
          ...(target ?? makeWorkspace()),
          indexedSessions: 0,
        }
        current = {
          ...current,
          workspaces: current.workspaces.map((item) =>
            item.workspaceId === body.workspaceId ? next : item,
          ),
        }
        return jsonResponse({ ok: true, data: next })
      },
    })

    render(<SearchSection t={enT} />)
    await screen.findByText('Enabled workspaces')

    const betaRow = workspaceRow('Beta')
    fireEvent.click(
      within(betaRow).getByRole('button', { name: 'Enable indexing' }),
    )
    await waitFor(() => {
      expect(
        calls.some(
          (call) =>
            call.pathname === API_ENDPOINTS.updateWorkspaceIndex &&
            JSON.stringify(bodyOf(call)) ===
              JSON.stringify({ workspaceId: 'ws-beta', enabled: true }),
        ),
      ).toBe(true)
    })
    await waitFor(() => {
      expect(
        within(workspaceRow('Beta')).getByRole('button', {
          name: 'Disable indexing',
        }),
      ).toBeTruthy()
    })

    const alphaRow = workspaceRow('Alpha')
    fireEvent.click(
      within(alphaRow).getByRole('checkbox', { name: 'Index tool results' }),
    )
    await waitFor(() => {
      expect(
        calls.some(
          (call) =>
            call.pathname === API_ENDPOINTS.updateWorkspaceIndex &&
            JSON.stringify(bodyOf(call)) ===
              JSON.stringify({
                workspaceId: 'ws-alpha',
                includeToolResult: true,
              }),
        ),
      ).toBe(true)
    })

    fireEvent.click(
      within(workspaceRow('Alpha')).getByRole('button', {
        name: 'Rebuild index',
      }),
    )
    await waitFor(() => {
      expect(screen.getAllByText('Indexing 0/3').length).toBeGreaterThan(0)
    })
    expect(
      calls.some(
        (call) => call.pathname === API_ENDPOINTS.rebuildWorkspaceIndex,
      ),
    ).toBe(true)
    expect(screen.getByRole('progressbar')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => {
      expect(
        calls.some(
          (call) => call.pathname === API_ENDPOINTS.cancelWorkspaceIndex,
        ),
      ).toBe(true)
    })
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
    })

    fireEvent.click(
      within(workspaceRow('Alpha')).getByRole('button', {
        name: 'Clear index',
      }),
    )
    await waitFor(() => {
      expect(
        calls.some(
          (call) => call.pathname === API_ENDPOINTS.clearWorkspaceIndex,
        ),
      ).toBe(true)
    })
  })

  it('disables and clears an enabled workspace and still clears a disabled one', async () => {
    let current = makeStatus()
    let statusCalls = 0
    const calls = installFetch({
      [API_ENDPOINTS.getSearchIndexStatus]: () => {
        statusCalls += 1
        return jsonResponse({ ok: true, data: current })
      },
      [API_ENDPOINTS.updateWorkspaceIndex]: (init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          workspaceId: string
          enabled?: boolean
          clearIndex?: boolean
        }
        const target = current.workspaces.find(
          (item) => item.workspaceId === body.workspaceId,
        )
        if (target === undefined) throw new Error('missing workspace')
        const next = {
          ...target,
          ...(body.enabled === undefined ? {} : { enabled: body.enabled }),
          ...(body.clearIndex === true
            ? { indexedSessions: 0, indexSizeBytes: 0 }
            : {}),
        }
        current = {
          ...current,
          workspaces: current.workspaces.map((item) =>
            item.workspaceId === body.workspaceId ? next : item,
          ),
        }
        return jsonResponse({ ok: true, data: next })
      },
      [API_ENDPOINTS.clearWorkspaceIndex]: (init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          workspaceId: string
        }
        const target = current.workspaces.find(
          (item) => item.workspaceId === body.workspaceId,
        )
        if (target === undefined) throw new Error('missing workspace')
        const next = {
          ...target,
          indexedSessions: 0,
          indexSizeBytes: 0,
        }
        current = {
          ...current,
          workspaces: current.workspaces.map((item) =>
            item.workspaceId === body.workspaceId ? next : item,
          ),
        }
        return jsonResponse({ ok: true, data: next })
      },
    })
    const notify = vi.fn()
    render(<SearchSection t={enT} notify={notify} />)
    await screen.findByText('Enabled workspaces')
    expect(statusCalls).toBe(1)

    fireEvent.click(
      within(workspaceRow('Alpha')).getByRole('button', {
        name: 'Disable indexing',
      }),
    )
    await waitFor(() => {
      expect(
        calls.some(
          (call) => call.pathname === API_ENDPOINTS.updateWorkspaceIndex,
        ),
      ).toBe(true)
    })
    expect(
      bodyOf(
        calls.find(
          (call) => call.pathname === API_ENDPOINTS.updateWorkspaceIndex,
        ),
      ),
    ).toEqual({ workspaceId: 'ws-alpha', enabled: false, clearIndex: true })
    await waitFor(() => {
      expect(notify).toHaveBeenCalledWith(
        'Indexing disabled and cleared for Alpha.',
        true,
      )
    })
    await waitFor(() => {
      expect(statusCalls).toBeGreaterThanOrEqual(2)
    })
    expect(within(workspaceRow('Alpha')).getByText('Disabled')).toBeTruthy()
    expect(
      within(workspaceRow('Alpha')).getByText('Logical size 0 B'),
    ).toBeTruthy()

    const betaClear = within(workspaceRow('Beta')).getByRole('button', {
      name: 'Clear index',
    }) as HTMLButtonElement
    expect(betaClear.disabled).toBe(false)
    const clearCallsBefore = calls.filter(
      (call) => call.pathname === API_ENDPOINTS.clearWorkspaceIndex,
    ).length
    fireEvent.click(betaClear)
    await waitFor(() => {
      expect(
        calls.filter(
          (call) => call.pathname === API_ENDPOINTS.clearWorkspaceIndex,
        ),
      ).toHaveLength(clearCallsBefore + 1)
    })
    const clearCall = calls.filter(
      (call) => call.pathname === API_ENDPOINTS.clearWorkspaceIndex,
    )[clearCallsBefore]
    expect(bodyOf(clearCall)).toEqual({ workspaceId: 'ws-beta' })
    await waitFor(() => {
      expect(notify).toHaveBeenCalledWith('Cleared index for Beta', true)
    })
    await waitFor(() => {
      expect(statusCalls).toBeGreaterThanOrEqual(3)
    })
  })

  it('reloads full index status when the parent refresh token changes', async () => {
    let statusCalls = 0
    installFetch({
      [API_ENDPOINTS.getSearchIndexStatus]: () => {
        statusCalls += 1
        return jsonResponse({ ok: true, data: makeStatus() })
      },
    })
    const { rerender } = render(<SearchSection t={enT} refreshToken={0} />)
    await screen.findByText('Enabled workspaces')
    expect(statusCalls).toBe(1)

    rerender(<SearchSection t={enT} refreshToken={1} />)
    await waitFor(() => {
      expect(statusCalls).toBe(2)
    })
  })
})

describe('SearchSection workspace index batch operations', () => {
  function batchRegion(): HTMLElement {
    const region = workspaceBatchBar()
    if (region === null) throw new Error('batch bar not rendered')
    return region
  }

  it('selects workspaces via row checkboxes and BatchBar tri-state select-all/invert', async () => {
    installFetch({
      [API_ENDPOINTS.getSearchIndexStatus]: () =>
        jsonResponse({ ok: true, data: makeStatus() }),
    })
    render(<SearchSection t={enT} />)
    await screen.findByText('Enabled workspaces')

    expect(workspaceBatchBar()).toBeNull()
    expect(document.querySelector('.dsm-search-ws-toolbar')).toBeNull()
    expect(
      screen.queryByRole('checkbox', { name: 'Select all workspaces' }),
    ).toBeNull()

    fireEvent.click(workspaceSelectCheckbox('Alpha'))
    expect(workspaceRow('Alpha').getAttribute('data-selected')).toBe('true')
    expect(workspaceRow('Beta').getAttribute('data-selected')).toBeNull()
    expect(workspaceBatchSelectAllCheckbox().checked).toBe(false)
    expect(workspaceBatchSelectAllCheckbox().indeterminate).toBe(true)
    expect(workspaceBatchSelectAllCheckbox().getAttribute('aria-checked')).toBe(
      'mixed',
    )

    expect(
      within(batchRegion()).getByText('1 workspace(s) selected'),
    ).toBeTruthy()
    fireEvent.click(
      within(batchRegion()).getByRole('button', { name: 'Invert selection' }),
    )

    expect(workspaceRow('Alpha').getAttribute('data-selected')).toBeNull()
    expect(workspaceRow('Beta').getAttribute('data-selected')).toBe('true')
    expect(
      workspaceRow('Ungrouped sessions').getAttribute('data-selected'),
    ).toBe('true')
    expect(
      within(batchRegion()).getByText('2 workspace(s) selected'),
    ).toBeTruthy()
    expect(workspaceBatchSelectAllCheckbox().checked).toBe(false)
    expect(workspaceBatchSelectAllCheckbox().indeterminate).toBe(true)
    expect(workspaceBatchSelectAllCheckbox().getAttribute('aria-checked')).toBe(
      'mixed',
    )

    fireEvent.click(workspaceBatchSelectAllCheckbox())
    expect(workspaceBatchSelectAllCheckbox().checked).toBe(true)
    expect(workspaceBatchSelectAllCheckbox().indeterminate).toBe(false)
    expect(
      workspaceBatchSelectAllCheckbox().getAttribute('aria-checked'),
    ).toBeNull()
    expect(
      within(batchRegion()).getByText('3 workspace(s) selected'),
    ).toBeTruthy()

    fireEvent.click(workspaceBatchSelectAllCheckbox())
    expect(workspaceBatchBar()).toBeNull()
    expect(workspaceRow('Alpha').getAttribute('data-selected')).toBeNull()
  })

  it('runs batch enable, rebuild, cancel, disable-and-clear, and clear requests', async () => {
    let current = makeStatus()
    const calls = installFetch({
      [API_ENDPOINTS.getSearchIndexStatus]: () =>
        jsonResponse({ ok: true, data: current }),
      [API_ENDPOINTS.updateWorkspaceIndex]: (init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          workspaceId: string
          enabled?: boolean
          includeToolResult?: boolean
          clearIndex?: boolean
        }
        const target = current.workspaces.find(
          (item) => item.workspaceId === body.workspaceId,
        )
        if (target === undefined) throw new Error('missing workspace')
        const next = {
          ...target,
          ...(body.enabled === undefined ? {} : { enabled: body.enabled }),
          ...(body.includeToolResult === undefined
            ? {}
            : { includeToolResult: body.includeToolResult }),
          ...(body.clearIndex === true
            ? { indexedSessions: 0, indexSizeBytes: 0 }
            : {}),
        }
        current = {
          ...current,
          workspaces: current.workspaces.map((item) =>
            item.workspaceId === body.workspaceId ? next : item,
          ),
        }
        return jsonResponse({ ok: true, data: next })
      },
      [API_ENDPOINTS.rebuildWorkspaceIndex]: (init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          workspaceId: string
        }
        const target = current.workspaces.find(
          (item) => item.workspaceId === body.workspaceId,
        )
        if (target === undefined) throw new Error('missing workspace')
        const next = {
          ...target,
          status: 'indexing' as const,
          progressCompleted: 0,
          progressTotal: 3,
        }
        current = {
          ...current,
          workspaces: current.workspaces.map((item) =>
            item.workspaceId === body.workspaceId ? next : item,
          ),
        }
        return jsonResponse({ ok: true, data: next })
      },
      [API_ENDPOINTS.cancelWorkspaceIndex]: (init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          workspaceId: string
        }
        const target = current.workspaces.find(
          (item) => item.workspaceId === body.workspaceId,
        )
        if (target === undefined) throw new Error('missing workspace')
        const next = { ...target, status: 'idle' as const }
        current = {
          ...current,
          workspaces: current.workspaces.map((item) =>
            item.workspaceId === body.workspaceId ? next : item,
          ),
        }
        return jsonResponse({
          ok: true,
          data: { cancelled: true, task: null, workspace: next },
        })
      },
      [API_ENDPOINTS.clearWorkspaceIndex]: (init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          workspaceId: string
        }
        const target = current.workspaces.find(
          (item) => item.workspaceId === body.workspaceId,
        )
        if (target === undefined) throw new Error('missing workspace')
        const next = {
          ...target,
          indexedSessions: 0,
          indexSizeBytes: 0,
        }
        current = {
          ...current,
          workspaces: current.workspaces.map((item) =>
            item.workspaceId === body.workspaceId ? next : item,
          ),
        }
        return jsonResponse({ ok: true, data: next })
      },
    })
    const notify = vi.fn()
    render(<SearchSection t={enT} notify={notify} />)
    await screen.findByText('Enabled workspaces')

    fireEvent.click(workspaceSelectCheckbox('Alpha'))
    fireEvent.click(workspaceSelectCheckbox('Beta'))
    expect(
      within(batchRegion()).getByText('2 workspace(s) selected'),
    ).toBeTruthy()

    fireEvent.click(
      within(batchRegion()).getByRole('button', { name: 'Enable indexing' }),
    )
    await waitFor(() => {
      expect(
        calls.filter(
          (call) => call.pathname === API_ENDPOINTS.updateWorkspaceIndex,
        ),
      ).toHaveLength(1)
    })
    expect(
      bodyOf(
        calls.find(
          (call) => call.pathname === API_ENDPOINTS.updateWorkspaceIndex,
        ),
      ),
    ).toEqual({ workspaceId: 'ws-beta', enabled: true })
    await waitFor(() => {
      expect(notify).toHaveBeenCalledWith('Updated 1 workspace(s).', true)
      expect(
        (
          within(batchRegion()).getByRole('button', {
            name: 'Rebuild',
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false)
    })

    notify.mockClear()
    fireEvent.click(
      within(batchRegion()).getByRole('button', { name: 'Rebuild' }),
    )
    await waitFor(() => {
      expect(
        calls.filter(
          (call) => call.pathname === API_ENDPOINTS.rebuildWorkspaceIndex,
        ),
      ).toHaveLength(2)
    })
    expect(
      calls
        .filter((call) => call.pathname === API_ENDPOINTS.rebuildWorkspaceIndex)
        .map(bodyOf),
    ).toEqual([{ workspaceId: 'ws-alpha' }, { workspaceId: 'ws-beta' }])
    await waitFor(() => {
      expect(notify).toHaveBeenCalledWith('Updated 2 workspace(s).', true)
      expect(
        (
          within(batchRegion()).getByRole('button', {
            name: 'Cancel indexing',
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false)
    })

    notify.mockClear()
    fireEvent.click(
      within(batchRegion()).getByRole('button', { name: 'Cancel indexing' }),
    )
    await waitFor(() => {
      expect(
        calls.filter(
          (call) => call.pathname === API_ENDPOINTS.cancelWorkspaceIndex,
        ),
      ).toHaveLength(2)
    })
    expect(
      calls
        .filter((call) => call.pathname === API_ENDPOINTS.cancelWorkspaceIndex)
        .map(bodyOf),
    ).toEqual([{ workspaceId: 'ws-alpha' }, { workspaceId: 'ws-beta' }])
    await waitFor(() => {
      expect(
        within(batchRegion()).queryByRole('button', {
          name: 'Cancel indexing',
        }),
      ).toBeNull()
      expect(notify).toHaveBeenCalledWith('Updated 2 workspace(s).', true)
    })

    notify.mockClear()
    fireEvent.click(
      within(batchRegion()).getByRole('button', { name: 'Disable & clear' }),
    )
    await waitFor(() => {
      expect(
        calls.filter(
          (call) => call.pathname === API_ENDPOINTS.updateWorkspaceIndex,
        ),
      ).toHaveLength(3)
    })
    expect(
      calls
        .filter((call) => call.pathname === API_ENDPOINTS.updateWorkspaceIndex)
        .slice(1)
        .map(bodyOf),
    ).toEqual([
      { workspaceId: 'ws-alpha', enabled: false, clearIndex: true },
      { workspaceId: 'ws-beta', enabled: false, clearIndex: true },
    ])
    await waitFor(() => {
      expect(notify).toHaveBeenCalledWith('Updated 2 workspace(s).', true)
      expect(
        (
          within(batchRegion()).getByRole('button', {
            name: 'Disable & clear',
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(true)
    })
    expect(within(workspaceRow('Alpha')).getByText('Disabled')).toBeTruthy()
    expect(within(workspaceRow('Beta')).getByText('Disabled')).toBeTruthy()

    notify.mockClear()
    fireEvent.click(
      within(batchRegion()).getByRole('button', { name: 'Clear index' }),
    )
    await waitFor(() => {
      expect(
        calls.filter(
          (call) => call.pathname === API_ENDPOINTS.clearWorkspaceIndex,
        ),
      ).toHaveLength(2)
    })
    expect(
      calls
        .filter((call) => call.pathname === API_ENDPOINTS.clearWorkspaceIndex)
        .map(bodyOf),
    ).toEqual([{ workspaceId: 'ws-alpha' }, { workspaceId: 'ws-beta' }])
    await waitFor(() => {
      expect(notify).toHaveBeenCalledWith('Updated 2 workspace(s).', true)
    })
  })

  it('offers batch cancel only when an indexing workspace is selected', async () => {
    const current = makeStatus({
      workspaces: [
        makeWorkspace({
          workspaceId: 'ws-alpha',
          title: 'Alpha',
          enabled: true,
          status: 'idle',
        }),
        makeWorkspace({
          workspaceId: 'ws-gamma',
          title: 'Gamma',
          enabled: true,
          status: 'indexing',
          progressCompleted: 1,
          progressTotal: 4,
        }),
        makeWorkspace({
          workspaceId: 'ws-beta',
          title: 'Beta',
          enabled: false,
          status: 'idle',
        }),
      ],
    })
    const calls = installFetch({
      [API_ENDPOINTS.getSearchIndexStatus]: () =>
        jsonResponse({ ok: true, data: current }),
      [API_ENDPOINTS.cancelWorkspaceIndex]: (init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          workspaceId: string
        }
        const target = current.workspaces.find(
          (item) => item.workspaceId === body.workspaceId,
        )
        if (target === undefined) throw new Error('missing workspace')
        const next = { ...target, status: 'idle' as const }
        return jsonResponse({
          ok: true,
          data: { cancelled: true, task: null, workspace: next },
        })
      },
    })
    const notify = vi.fn()
    render(<SearchSection t={enT} notify={notify} />)
    await screen.findByText('Enabled workspaces')

    fireEvent.click(workspaceSelectCheckbox('Alpha'))
    expect(
      within(batchRegion()).queryByRole('button', { name: 'Cancel indexing' }),
    ).toBeNull()

    fireEvent.click(workspaceSelectCheckbox('Gamma'))
    expect(
      within(batchRegion()).getByRole('button', { name: 'Cancel indexing' }),
    ).toBeTruthy()
    fireEvent.click(
      within(batchRegion()).getByRole('button', { name: 'Cancel indexing' }),
    )
    await waitFor(() => {
      expect(
        calls.some(
          (call) => call.pathname === API_ENDPOINTS.cancelWorkspaceIndex,
        ),
      ).toBe(true)
    })
    expect(
      bodyOf(
        calls.find(
          (call) => call.pathname === API_ENDPOINTS.cancelWorkspaceIndex,
        ),
      ),
    ).toEqual({ workspaceId: 'ws-gamma' })
    await waitFor(() => {
      expect(notify).toHaveBeenCalledWith('Updated 1 workspace(s).', true)
    })
  })

  it('aggregates partial batch failures and sends a partial notification', async () => {
    let current = makeStatus({
      workspaces: [
        makeWorkspace({ workspaceId: 'ws-alpha', title: 'Alpha' }),
        makeWorkspace({ workspaceId: 'ws-beta', title: 'Beta' }),
        makeWorkspace({ workspaceId: 'ws-gamma', title: 'Gamma' }),
      ],
    })
    const calls = installFetch({
      [API_ENDPOINTS.getSearchIndexStatus]: () =>
        jsonResponse({ ok: true, data: current }),
      [API_ENDPOINTS.clearWorkspaceIndex]: (init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          workspaceId: string
        }
        if (body.workspaceId !== 'ws-alpha') {
          return jsonResponse(
            { ok: false, code: 'internal_error', error: 'disk full' },
            500,
          )
        }
        const target = current.workspaces.find(
          (item) => item.workspaceId === body.workspaceId,
        )
        if (target === undefined) throw new Error('missing workspace')
        const next = {
          ...target,
          indexedSessions: 0,
          indexSizeBytes: 0,
        }
        current = {
          ...current,
          workspaces: current.workspaces.map((item) =>
            item.workspaceId === body.workspaceId ? next : item,
          ),
        }
        return jsonResponse({ ok: true, data: next })
      },
    })
    const notify = vi.fn()
    render(<SearchSection t={enT} notify={notify} />)
    await screen.findByText('Enabled workspaces')

    fireEvent.click(workspaceSelectCheckbox('Alpha'))
    fireEvent.click(workspaceSelectCheckbox('Beta'))
    fireEvent.click(workspaceSelectCheckbox('Gamma'))
    fireEvent.click(
      within(batchRegion()).getByRole('button', { name: 'Clear index' }),
    )

    await waitFor(() => {
      expect(notify).toHaveBeenCalledWith(
        'Updated 1 workspace(s); 2 failed.',
        false,
      )
    })
    expect(notify).toHaveBeenCalledTimes(1)
    expect(
      calls.filter(
        (call) => call.pathname === API_ENDPOINTS.clearWorkspaceIndex,
      ),
    ).toHaveLength(3)
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain(
      'Index action failed: Beta: The host reported an internal error.; Gamma: The host reported an internal error.',
    )
    expect(
      within(workspaceRow('Alpha')).getByText('Logical size 0 B'),
    ).toBeTruthy()
    expect(
      within(workspaceRow('Beta')).getByText('Logical size 4 KB'),
    ).toBeTruthy()
  })
})

describe('SearchSection v1 index maintenance and results', () => {
  it('calls compactSearchIndex from the section header and refreshes header tasks', async () => {
    let statusCalls = 0
    const calls = installFetch({
      [API_ENDPOINTS.getSearchIndexStatus]: () => {
        statusCalls += 1
        return jsonResponse({ ok: true, data: makeStatus() })
      },
      [API_ENDPOINTS.compactSearchIndex]: () =>
        jsonResponse({
          ok: true,
          data: makeTask({
            taskId: 'compact-1',
            kind: 'db_compact',
            phase: 'completed',
            workspaceId: null,
            workspaceTitle: null,
            progressCompleted: 1,
            progressTotal: 1,
          }),
        }),
    })
    const notify = vi.fn()
    const onIndexTasksChanged = vi.fn()
    render(
      <SearchSection
        t={enT}
        notify={notify}
        onIndexTasksChanged={onIndexTasksChanged}
      />,
    )
    await screen.findByText('Enabled workspaces')

    const compactButton = screen.getByRole('button', {
      name: 'Compact',
    }) as HTMLButtonElement
    expect(compactButton.disabled).toBe(false)
    fireEvent.click(compactButton)

    await waitFor(() => {
      expect(
        calls.some(
          (call) => call.pathname === API_ENDPOINTS.compactSearchIndex,
        ),
      ).toBe(true)
    })
    expect(
      bodyOf(
        calls.find(
          (call) => call.pathname === API_ENDPOINTS.compactSearchIndex,
        ),
      ),
    ).toEqual({})
    await waitFor(() => {
      expect(notify).toHaveBeenCalledWith('Started index compaction', true)
      expect(onIndexTasksChanged).toHaveBeenCalled()
      expect(statusCalls).toBeGreaterThanOrEqual(2)
    })
  })

  it('disables compaction when reclaimable bytes are zero or a compact task is active', async () => {
    installFetch({
      [API_ENDPOINTS.getSearchIndexStatus]: () =>
        jsonResponse({
          ok: true,
          data: makeStatus({
            dbStats: makeDbStats({ reclaimableBytes: 0 }),
          }),
        }),
    })
    const first = render(<SearchSection t={enT} />)
    await screen.findByText('Enabled workspaces')
    expect(
      (screen.getByRole('button', { name: 'Compact' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true)
    first.unmount()

    installFetch({
      [API_ENDPOINTS.getSearchIndexStatus]: () =>
        jsonResponse({
          ok: true,
          data: makeStatus({
            workerStatus: makeWorkerStatus({
              activeTask: makeTask({
                taskId: 'compact-active',
                kind: 'db_compact',
                phase: 'compacting',
                workspaceId: null,
                workspaceTitle: null,
              }),
            }),
          }),
        }),
    })
    render(<SearchSection t={enT} />)
    await screen.findByText('Enabled workspaces')
    expect(
      (
        screen.getByRole('button', {
          name: 'Compacting…',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true)
  })

  it('marks live overlay hits and shows workspace_index_disabled in the event pane banner', async () => {
    installFetch({
      [API_ENDPOINTS.getSearchIndexStatus]: () =>
        jsonResponse({ ok: true, data: makeStatus() }),
      [API_ENDPOINTS.searchSessions]: () =>
        jsonResponse({
          ok: true,
          data: makeSessionsResult({
            items: [makeSessionHit({ liveOverlay: true })],
            totalMatchedSessions: 1,
          }),
        }),
      [API_ENDPOINTS.searchEvents]: () =>
        jsonResponse(
          {
            ok: false,
            code: 'workspace_index_disabled',
            error: 'workspace index disabled',
          },
          409,
        ),
    })
    render(<SearchSection t={enT} />)
    await screen.findByText('Enabled workspaces')
    fireEvent.change(
      screen.getByRole('searchbox', { name: 'Search indexed sessions' }),
      { target: { value: '中文 搜索' } },
    )
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    await screen.findByText('中文 搜索 会话')
    expect(screen.getByText('Live (not persisted)')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Show all hits (3)' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain(enT('error.workspace_index_disabled'))
  })

  it('renders workspace activeTask progress and tokenizer rebuild badge, cancelling by taskId', async () => {
    const active = makeTask({
      taskId: 'ws-task-1',
      phase: 'scanning',
      progressCompleted: 1,
      progressTotal: 2,
    })
    const workspace = makeWorkspace({
      status: 'indexing',
      activeTask: active,
      needsTokenizerRebuild: true,
    })
    const calls = installFetch({
      [API_ENDPOINTS.getSearchIndexStatus]: () =>
        jsonResponse({
          ok: true,
          data: makeStatus({ workspaces: [workspace] }),
        }),
      [API_ENDPOINTS.cancelWorkspaceIndex]: () => {
        const next = {
          ...workspace,
          status: 'idle' as const,
          activeTask: null,
        }
        return jsonResponse({
          ok: true,
          data: { cancelled: true, task: null, workspace: next },
        })
      },
    })
    render(<SearchSection t={enT} />)
    await screen.findByText('Enabled workspaces')

    const row = workspaceRow('Alpha')
    expect(within(row).getByText('Tokenizer rebuild needed')).toBeTruthy()
    expect(within(row).getByText('Scanning')).toBeTruthy()
    expect(within(row).getAllByText('Indexing 1/2').length).toBeGreaterThan(0)
    fireEvent.click(within(row).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => {
      expect(
        calls.some(
          (call) => call.pathname === API_ENDPOINTS.cancelWorkspaceIndex,
        ),
      ).toBe(true)
    })
    expect(
      bodyOf(
        calls.find(
          (call) => call.pathname === API_ENDPOINTS.cancelWorkspaceIndex,
        ),
      ),
    ).toEqual({ taskId: 'ws-task-1' })
  })
})

describe('SessionManagerPage unified background task center', () => {
  const pageRoutes = {
    [API_ENDPOINTS.getStatus]: () =>
      jsonResponse({ ok: true, data: baseStatus }),
    [API_ENDPOINTS.scanUpgrade]: () =>
      jsonResponse({ ok: true, data: emptyUpgradeScan }),
    [API_ENDPOINTS.scanOldGenerations]: () =>
      jsonResponse({ ok: true, data: emptyOldGenScan }),
  }

  it('aggregates reclaimable bytes and active tasks into the header summary', async () => {
    const active = makePluginTask({
      taskId: 'task-active',
      completed: 3,
      total: 10,
      scopeLabel: 'Alpha',
    })
    const queued = makePluginTask({
      taskId: 'task-queued',
      kind: 'search_incremental',
      phase: 'queued',
      stage: 'queued',
      scopeLabel: 'Beta',
      completed: 0,
      total: 0,
      indeterminate: false,
    })
    installFetch({
      ...pageRoutes,
      [API_ENDPOINTS.getTasks]: () =>
        jsonResponse({
          ok: true,
          data: makeTasksStatus({
            activeTasks: [active],
            queuedTasks: [queued],
            searchDbStats: makeDbStats({
              dbSizeBytes: 2048,
              reclaimableBytes: 512,
            }),
          }),
        }),
    })
    render(<SessionManagerPage {...pageTestProps()} t={enT} />)

    await screen.findByText('Total footprint 2 KB')
    expect(screen.getByText('Reclaimable 512 B')).toBeTruthy()
    expect(
      screen.getByText('Running: 2 active (Rebuild index (3/10))'),
    ).toBeTruthy()
    const region = screen.getByRole('region', { name: 'Rebuild index' })
    expect(within(region).getByText('Search index')).toBeTruthy()
    expect(within(region).getByText('Running')).toBeTruthy()
    expect(within(region).getByText('3 / 10 (30%)')).toBeTruthy()
    expect(within(region).getByText('Indexing · Alpha')).toBeTruthy()
    expect(
      within(region).getByRole('button', { name: 'Cancel task' }),
    ).toBeTruthy()
    expect(
      within(region).getByRole('button', { name: 'View tab' }),
    ).toBeTruthy()
    expect(screen.queryByText('Update index')).toBeNull()
    const fold = screen.getByRole('button', {
      name: /1 more task\(s\) running or queued/,
    })
    expect(fold.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(fold)
    expect(screen.getByText('Update index')).toBeTruthy()
    expect(fold.getAttribute('aria-expanded')).toBe('true')
  })

  it('expands extra tasks in place and cancels an extra task independently', async () => {
    const primary = makePluginTask({ taskId: 'task-primary' })
    const scan = makePluginTask({
      taskId: 'task-scan',
      domain: 'attachments',
      kind: 'attachments_scan',
      title: 'Scan unreferenced attachments',
      stage: 'enumerating',
      scopeLabel: null,
      completed: 0,
      total: 0,
      indeterminate: true,
    })
    const queued = makePluginTask({
      taskId: 'task-oldgen',
      domain: 'oldGenerations',
      kind: 'oldgen_scan',
      title: 'Scan legacy files',
      phase: 'queued',
      stage: 'queued',
      scopeLabel: null,
      completed: 0,
      total: 0,
      indeterminate: false,
    })
    const cancelBodies: unknown[] = []
    const calls = installFetch({
      ...pageRoutes,
      [API_ENDPOINTS.getTasks]: () =>
        jsonResponse({
          ok: true,
          data: makeTasksStatus({
            activeTasks: [primary, scan],
            queuedTasks: [queued],
          }),
        }),
      [API_ENDPOINTS.cancelTask]: (init) => {
        cancelBodies.push(JSON.parse(String(init?.body ?? '{}')))
        return jsonResponse({
          ok: true,
          data: {
            cancelled: true,
            task: { ...scan, phase: 'cancelled' },
          },
        })
      },
    })
    render(<SessionManagerPage {...pageTestProps()} t={enT} />)
    await screen.findByRole('region', { name: 'Rebuild index' })
    expect(screen.queryByText('Scan unreferenced attachments')).toBeNull()
    const fold = screen.getByRole('button', {
      name: /2 more task\(s\) running or queued/,
    })
    fireEvent.click(fold)
    expect(screen.getByText('Scan unreferenced attachments')).toBeTruthy()
    expect(screen.getByText('Scan legacy files')).toBeTruthy()
    expect(fold.getAttribute('aria-expanded')).toBe('true')
    const scanRegion = screen.getByRole('region', {
      name: 'Scan unreferenced attachments',
    })
    expect(within(scanRegion).getByText('In progress…')).toBeTruthy()
    expect(
      within(scanRegion).getByRole('progressbar').getAttribute('aria-valuenow'),
    ).toBeNull()
    fireEvent.click(
      within(scanRegion).getByRole('button', { name: 'Cancel task' }),
    )
    await waitFor(() => {
      expect(cancelBodies).toHaveLength(1)
    })
    expect(cancelBodies[0]).toEqual({ taskId: 'task-scan' })
    expect(
      calls.some((call) => call.pathname === API_ENDPOINTS.cancelTask),
    ).toBe(true)
  })

  it('cancels an active header task by taskId and removes the task card once idle', async () => {
    let tasksCalls = 0
    const calls = installFetch({
      ...pageRoutes,
      [API_ENDPOINTS.getTasks]: () => {
        tasksCalls += 1
        return jsonResponse({
          ok: true,
          data:
            tasksCalls === 1
              ? makeTasksStatus({
                  activeTasks: [makePluginTask({ taskId: 'task-active' })],
                })
              : makeTasksStatus(),
        })
      },
      [API_ENDPOINTS.cancelTask]: () =>
        jsonResponse({
          ok: true,
          data: {
            cancelled: true,
            task: makePluginTask({
              taskId: 'task-active',
              phase: 'cancelled',
            }),
          },
        }),
    })
    render(<SessionManagerPage {...pageTestProps()} t={enT} />)
    await screen.findByRole('region', { name: 'Rebuild index' })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel task' }))
    await waitFor(() => {
      expect(
        calls.some((call) => call.pathname === API_ENDPOINTS.cancelTask),
      ).toBe(true)
    })
    expect(
      bodyOf(calls.find((call) => call.pathname === API_ENDPOINTS.cancelTask)),
    ).toEqual({ taskId: 'task-active' })
    await waitFor(() => {
      expect(screen.queryByRole('region', { name: 'Rebuild index' })).toBeNull()
    })
  })

  it('renders task hub alerts and retries the worker on demand', async () => {
    let tasksCalls = 0
    let retryCalls = 0
    const calls = installFetch({
      ...pageRoutes,
      [API_ENDPOINTS.getTasks]: () => {
        tasksCalls += 1
        return jsonResponse({
          ok: true,
          data:
            tasksCalls === 1
              ? makeTasksStatus({ alerts: [makePluginAlert()] })
              : makeTasksStatus(),
        })
      },
      [API_ENDPOINTS.retryTasksWorker]: () => {
        retryCalls += 1
        return jsonResponse({ ok: true, data: makeTasksStatus() })
      },
    })
    render(<SessionManagerPage {...pageTestProps()} t={enT} />)
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Background task error')
    expect(alert.textContent).toContain('sqlite busy')
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    await waitFor(() => {
      expect(retryCalls).toBe(1)
    })
    expect(
      calls.some((call) => call.pathname === API_ENDPOINTS.retryTasksWorker),
    ).toBe(true)
    await waitFor(() => {
      expect(screen.queryByRole('alert')).toBeNull()
    })
  })

  it('shows a dismissible banner for newly failed recent tasks with a cross-tab jump', async () => {
    const failed = makePluginTask({
      taskId: 'task-failed',
      domain: 'attachments',
      kind: 'attachments_scan',
      phase: 'failed',
      title: 'Scan unreferenced attachments',
      error: 'disk full',
      finishedAt: 1_700_000_010_000,
      updatedAt: 1_700_000_010_000,
    })
    installFetch({
      ...pageRoutes,
      [API_ENDPOINTS.getTasks]: () =>
        jsonResponse({
          ok: true,
          data: makeTasksStatus({ recentTasks: [failed] }),
        }),
    })
    render(<SessionManagerPage {...pageTestProps()} t={enT} />)
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain(
      'Background task failed: Scan unreferenced attachments',
    )
    expect(alert.textContent).toContain('disk full')
    expect(within(alert).getByRole('button', { name: 'View tab' })).toBeTruthy()
    fireEvent.click(within(alert).getByRole('button', { name: 'Dismiss' }))
    await waitFor(() => {
      expect(screen.queryByRole('alert')).toBeNull()
    })
  })

  it('jumps to the task tab from a header task card', async () => {
    const calls = installFetch({
      ...pageRoutes,
      [API_ENDPOINTS.getTasks]: () =>
        jsonResponse({
          ok: true,
          data: makeTasksStatus({ activeTasks: [makePluginTask()] }),
        }),
      [API_ENDPOINTS.getSearchIndexStatus]: () =>
        jsonResponse({ ok: true, data: makeStatus() }),
      [API_ENDPOINTS.getSearchToolPolicy]: () =>
        jsonResponse({ ok: true, data: makeToolPolicy() }),
    })
    render(<SessionManagerPage {...pageTestProps()} t={enT} />)
    const region = await screen.findByRole('region', { name: 'Rebuild index' })
    fireEvent.click(within(region).getByRole('button', { name: 'View tab' }))
    await screen.findByText('Advanced Session Search')
    expect(
      screen
        .getByRole('tab', { name: /Search & Index/ })
        .getAttribute('aria-selected'),
    ).toBe('true')
    await waitFor(() => {
      expect(
        calls.some(
          (call) => call.pathname === API_ENDPOINTS.getSearchIndexStatus,
        ),
      ).toBe(true)
    })
  })

  it('does not schedule polling timers while the task hub is idle', async () => {
    vi.useFakeTimers()
    let tasksCalls = 0
    installFetch({
      ...pageRoutes,
      [API_ENDPOINTS.getTasks]: () => {
        tasksCalls += 1
        return jsonResponse({ ok: true, data: makeTasksStatus() })
      },
    })
    render(<SessionManagerPage {...pageTestProps()} t={enT} />)
    await flush()
    expect(tasksCalls).toBe(1)
    expect(document.querySelector('.dsm-page-tasks')).toBeNull()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(tasksCalls).toBe(1)
  })

  it('backs off to 3s polling after a task status fetch error', async () => {
    vi.useFakeTimers()
    let tasksCalls = 0
    installFetch({
      ...pageRoutes,
      [API_ENDPOINTS.getTasks]: () => {
        tasksCalls += 1
        if (tasksCalls === 2) {
          return jsonResponse(
            { ok: false, code: 'internal_error', error: 'boom' },
            500,
          )
        }
        return jsonResponse({
          ok: true,
          data:
            tasksCalls === 1
              ? makeTasksStatus({ activeTasks: [makePluginTask()] })
              : makeTasksStatus(),
        })
      },
    })
    render(<SessionManagerPage {...pageTestProps()} t={enT} />)
    await flush()
    expect(tasksCalls).toBe(1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(750)
    })
    expect(tasksCalls).toBe(2)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2999)
    })
    expect(tasksCalls).toBe(2)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(tasksCalls).toBe(3)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000)
    })
    expect(tasksCalls).toBe(3)
  })

  it('polls active tasks at 750ms, pauses while hidden, and refreshes SearchSection once done', async () => {
    vi.useFakeTimers()
    let tasksCalls = 0
    let statusCalls = 0
    let hidden = false
    const hiddenSpy = vi
      .spyOn(document, 'hidden', 'get')
      .mockImplementation(() => hidden)
    try {
      installFetch({
        ...pageRoutes,
        [API_ENDPOINTS.getTasks]: () => {
          tasksCalls += 1
          const data =
            tasksCalls === 1
              ? makeTasksStatus({
                  activeTasks: [
                    makePluginTask({
                      taskId: 'task-1',
                      completed: 3,
                      total: 10,
                    }),
                  ],
                })
              : tasksCalls === 2
                ? makeTasksStatus({
                    activeTasks: [
                      makePluginTask({
                        taskId: 'task-1',
                        completed: 6,
                        total: 10,
                      }),
                    ],
                  })
                : makeTasksStatus()
          return jsonResponse({ ok: true, data })
        },
        [API_ENDPOINTS.getSearchIndexStatus]: () => {
          statusCalls += 1
          return jsonResponse({ ok: true, data: makeStatus() })
        },
        [API_ENDPOINTS.getSearchToolPolicy]: () =>
          jsonResponse({ ok: true, data: makeToolPolicy() }),
      })
      const store = createNavigationStore()
      render(
        <SessionManagerPage
          {...pageTestProps()}
          t={enT}
          navigationStore={store}
        />,
      )
      act(() => {
        store.requestNavigation({ tab: 'search' })
      })
      await flush()
      expect(tasksCalls).toBe(1)
      expect(statusCalls).toBe(1)
      expect(screen.getByText('3 / 10 (30%)')).toBeTruthy()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(750)
      })
      expect(tasksCalls).toBe(2)
      expect(screen.getByText('6 / 10 (60%)')).toBeTruthy()

      hidden = true
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
      })
      expect(tasksCalls).toBe(2)

      hidden = false
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await flush()
      expect(tasksCalls).toBe(3)
      expect(screen.queryByRole('region', { name: 'Rebuild index' })).toBeNull()
      expect(statusCalls).toBe(2)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
      })
      expect(tasksCalls).toBe(3)
      expect(statusCalls).toBe(2)
    } finally {
      hiddenSpy.mockRestore()
    }
  })

  it('refreshes old-generation data when an upgrade task converges', async () => {
    vi.useFakeTimers()
    let tasksCalls = 0
    let oldGenCalls = 0
    installFetch({
      ...pageRoutes,
      [API_ENDPOINTS.scanOldGenerations]: () => {
        oldGenCalls += 1
        return jsonResponse({ ok: true, data: emptyOldGenScan })
      },
      [API_ENDPOINTS.getTasks]: () => {
        tasksCalls += 1
        return jsonResponse({
          ok: true,
          data:
            tasksCalls === 1
              ? makeTasksStatus({
                  activeTasks: [
                    makePluginTask({
                      taskId: 'task-upgrade',
                      domain: 'upgrade',
                      kind: 'upgrade_run',
                      title: 'Format upgrade',
                      stage: 'running',
                      scopeLabel: null,
                    }),
                  ],
                })
              : makeTasksStatus(),
        })
      },
    })
    const store = createNavigationStore()
    render(
      <SessionManagerPage
        {...pageTestProps()}
        t={enT}
        navigationStore={store}
      />,
    )
    act(() => {
      store.requestNavigation({ tab: 'oldGenerations' })
    })
    await flush()
    expect(oldGenCalls).toBe(1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(750)
    })
    await flush()
    expect(tasksCalls).toBe(2)
    expect(oldGenCalls).toBe(2)
  })

  it('refreshes archive data when an archive-delete task converges', async () => {
    vi.useFakeTimers()
    let tasksCalls = 0
    let archiveCalls = 0
    installFetch({
      ...pageRoutes,
      [API_ENDPOINTS.listArchived]: () => {
        archiveCalls += 1
        return jsonResponse({
          ok: true,
          data: {
            backend: 'jsonl',
            sessions: [],
            totalArchived: 0,
            totalBytes: 0,
            totalCascadeDescendants: 0,
            liveCount: 0,
            scannedAt: 1_700_000_000_000,
          },
        })
      },
      [API_ENDPOINTS.getTasks]: () => {
        tasksCalls += 1
        return jsonResponse({
          ok: true,
          data:
            tasksCalls === 1
              ? makeTasksStatus({
                  activeTasks: [
                    makePluginTask({
                      taskId: 'task-archive',
                      domain: 'archiveDelete',
                      kind: 'archive_delete',
                      title: 'Delete archived sessions',
                      stage: 'deleting',
                      scopeLabel: null,
                    }),
                  ],
                })
              : makeTasksStatus(),
        })
      },
    })
    const store = createNavigationStore()
    render(
      <SessionManagerPage
        {...pageTestProps()}
        t={enT}
        navigationStore={store}
      />,
    )
    act(() => {
      store.requestNavigation({ tab: 'archive' })
    })
    await flush()
    expect(archiveCalls).toBe(1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(750)
    })
    await flush()
    expect(archiveCalls).toBe(2)
  })
})

describe('SessionManagerPage search integration', () => {
  it('lazily mounts SearchSection and consumes navigation requests', async () => {
    const calls = installFetch({
      [API_ENDPOINTS.getStatus]: () =>
        jsonResponse({ ok: true, data: baseStatus }),
      [API_ENDPOINTS.scanUpgrade]: () =>
        jsonResponse({ ok: true, data: emptyUpgradeScan }),
      [API_ENDPOINTS.scanOldGenerations]: () =>
        jsonResponse({ ok: true, data: emptyOldGenScan }),
      [API_ENDPOINTS.getTasks]: () =>
        jsonResponse({ ok: true, data: makeTasksStatus() }),
      [API_ENDPOINTS.getSearchIndexStatus]: () =>
        jsonResponse({ ok: true, data: makeStatus() }),
    })
    const store = createNavigationStore()
    const open = vi.fn()
    render(
      <SessionManagerPage
        {...pageTestProps()}
        t={enT}
        navigationStore={store}
        openHostSession={open}
      />,
    )
    await screen.findByText('Format upgrade')
    expect(calls.some((call) => call.pathname === API_ENDPOINTS.getTasks)).toBe(
      true,
    )
    expect(
      calls.some(
        (call) => call.pathname === API_ENDPOINTS.getSearchIndexStatus,
      ),
    ).toBe(false)

    act(() => {
      store.requestNavigation({ tab: 'search', workspaceId: 'ws-alpha' })
    })
    await screen.findByText('Advanced Session Search')
    expect(
      screen
        .getByRole('tab', { name: /Search & Index/ })
        .getAttribute('aria-selected'),
    ).toBe('true')
    expect(
      calls.some(
        (call) => call.pathname === API_ENDPOINTS.getSearchIndexStatus,
      ),
    ).toBe(true)
    expect(store.getSnapshot()).toBeNull()

    await waitFor(() => {
      expect(
        (screen.getByLabelText('Workspace') as HTMLSelectElement).value,
      ).toBe('ws-alpha')
    })
    expect(document.querySelectorAll('.dsm-search-ws-focused')).toHaveLength(1)

    const before = calls.filter(
      (call) => call.pathname === API_ENDPOINTS.getSearchIndexStatus,
    ).length
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => {
      expect(
        calls.filter(
          (call) => call.pathname === API_ENDPOINTS.getSearchIndexStatus,
        ).length,
      ).toBeGreaterThan(before)
    })
  })
})

describe('SessionManagerClient workspace context menu', () => {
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

  async function setupMenuHost() {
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

    const contributions: Array<Record<string, unknown>> = []
    const unregister = vi.fn()
    const contextMenus = {
      active: { getSnapshot: () => null, subscribe: () => () => {} },
      opener: { getSnapshot: () => null, subscribe: () => () => {} },
      registeredKinds: { getSnapshot: () => [], subscribe: () => () => {} },
      register: (contribution: Record<string, unknown>) => {
        contributions.push(contribution)
        return unregister
      },
      open: vi.fn(),
      resolve: vi.fn(),
      close: vi.fn(),
      notify: vi.fn(),
    }
    ctx.provide('contextMenus', contextMenus as never)
    const workspacesList = {
      getSnapshot: () => ({
        items: [],
        archivedSessionIds: [],
        pinnedSessionIds: [],
        state: 'idle',
        phase: 'ready',
        error: null,
      }),
      subscribe: () => () => {},
    }
    ctx.provide('workspaces', { list: workspacesList } as never)
    const openSession = vi.fn()
    ctx.provide('uiWorkspace', { openSession } as never)
    ctx.provide('sessions', { refresh: async () => {} })
    const openBundle = vi.fn()
    const pluginNavigation = {
      openBundle,
      openItem: vi.fn(),
      openList: vi.fn(),
      openSection: vi.fn(),
    }
    ctx.provide('pluginNavigation', pluginNavigation as never)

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
    activeContexts.push(ctx)
    return { ctx, fiber, contributions, unregister, openSession, openBundle }
  }

  it('registers a workspace context menu that navigates to the search tab', async () => {
    const { ctx, contributions, unregister, openSession, openBundle } =
      await setupMenuHost()

    expect(contributions).toHaveLength(2)
    const contribution = contributions.find(
      (item) => item.id === 'sessionManager.workspaceSearch',
    )
    expect(contribution).toBeTruthy()
    expect(contribution?.target).toBe('workspace')
    expect(contribution?.order).toBe(280)

    const resolve = contribution?.resolve as (
      target: {
        workspaceId: string
        path: string
        displayTitle: string
      },
      signal: AbortSignal,
    ) => Array<{
      id: string
      label: string
      separatorBefore?: boolean
      run?: () => void
    }>

    const actions = resolve(
      { workspaceId: 'ws-alpha', path: '/work/alpha', displayTitle: 'Alpha' },
      new AbortController().signal,
    )
    expect(actions).toHaveLength(1)
    expect(actions[0]).toMatchObject({
      id: 'workspaceSearch',
      label: 'Search sessions in this workspace',
      separatorBefore: true,
    })

    const bundleConfigEntries = ctx.slots.entries('plugins.bundle.config')
    const inject = bundleConfigEntries[0]?.inject as
      ((...args: never[]) => Record<string, unknown>) | undefined
    const injected = inject?.()
    const navigationStore = injected?.navigationStore as
      NavigationStore | undefined
    const opener = injected?.openHostSession as
      ((sessionId: string) => void) | undefined

    actions[0]?.run?.()
    expect(openBundle).toHaveBeenCalledWith(PLUGIN_ID)
    expect(navigationStore?.getSnapshot()).toMatchObject({
      tab: 'search',
      workspaceId: 'ws-alpha',
    })

    opener?.('sess-search-1')
    expect(openSession).toHaveBeenCalledWith('sess-search-1')

    await ctx.fiber.dispose()
    expect(unregister).toHaveBeenCalledTimes(2)
  })
})

describe('search tool policy client API', () => {
  it('wraps the four model search tool policy endpoints', async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        jsonResponse({ ok: true, data: {} }),
    )
    vi.stubGlobal('fetch', fetchMock)

    await getSearchToolPolicy()
    await updateSearchToolPolicy({
      global: { toolsEnabled: true, allowCurrentSessionSearch: false },
      workspace: {
        workspaceId: 'ws-alpha',
        currentSessionSearchEnabled: 'enabled',
      },
    })
    await getSessionToolPolicy('sess/a b')
    await updateSessionToolPolicy({
      sessionId: 'sess-1',
      crossWorkspaceMode: 'disabled',
    })

    const calls = fetchMock.mock.calls
    expect(calls).toHaveLength(4)
    expect(calls[0]?.[0]).toBe(API_ENDPOINTS.getSearchToolPolicy)
    expect(calls[0]?.[1]).toMatchObject({
      method: 'GET',
      credentials: 'same-origin',
    })
    expect(calls[1]?.[0]).toBe(API_ENDPOINTS.updateSearchToolPolicy)
    expect(calls[1]?.[1]).toMatchObject({ method: 'POST' })
    expect(JSON.parse(String(calls[1]?.[1]?.body))).toEqual({
      global: { toolsEnabled: true, allowCurrentSessionSearch: false },
      workspace: {
        workspaceId: 'ws-alpha',
        currentSessionSearchEnabled: 'enabled',
      },
    })
    expect(calls[2]?.[0]).toBe(
      `${API_ENDPOINTS.getSessionToolPolicy}?sessionId=sess%2Fa%20b`,
    )
    expect(calls[2]?.[1]).toMatchObject({ method: 'GET' })
    expect(calls[3]?.[0]).toBe(API_ENDPOINTS.updateSessionToolPolicy)
    expect(calls[3]?.[1]).toMatchObject({ method: 'POST' })
    expect(JSON.parse(String(calls[3]?.[1]?.body))).toEqual({
      sessionId: 'sess-1',
      crossWorkspaceMode: 'disabled',
    })
  })
})

describe('SearchSection model search tools management', () => {
  it('renders policy controls, exposure, and updates the four global switches', async () => {
    let currentPolicy = makeToolPolicy()
    const calls = installFetch({
      [API_ENDPOINTS.getSearchIndexStatus]: () =>
        jsonResponse({ ok: true, data: makeStatus() }),
      [API_ENDPOINTS.getSearchToolPolicy]: (init) => {
        if (init?.method === 'POST') {
          const body = JSON.parse(String(init.body ?? '{}')) as {
            global?: Partial<SearchToolPolicyStatusResult['global']>
          }
          if (body.global !== undefined) {
            currentPolicy = {
              ...currentPolicy,
              global: { ...currentPolicy.global, ...body.global },
            }
          }
        }
        return jsonResponse({ ok: true, data: currentPolicy })
      },
    })

    render(<SearchSection t={enT} />)
    const toolsHeading = await screen.findByText('Model Session Search Tools')
    const toolsSection = toolsHeading.closest('section') as HTMLElement
    expect(toolsSection).toBeTruthy()
    expect(
      within(toolsSection).getByText(
        /Changes take effect on the next model request/,
      ),
    ).toBeTruthy()
    await screen.findByText('Active agents')
    expect(within(toolsSection).getByText('Standalone panel mode')).toBeTruthy()
    expect(within(toolsSection).getByText('Disabled')).toBeTruthy()
    expect(
      within(toolsSection).getByRole('group', { name: /Active agents: 4/ }),
    ).toBeTruthy()
    expect(
      within(toolsSection).getByRole('group', {
        name: /current-session only: 1/,
      }),
    ).toBeTruthy()
    expect(within(toolsSection).getByText('Current-session only')).toBeTruthy()
    expect(
      Array.from(
        toolsSection.querySelectorAll('.dsm-tools-exposure-value'),
      ).map((el) => el.textContent),
    ).toEqual(['4', '2', '1', '1', '2'])

    const enabledBox = within(toolsSection).getByRole('checkbox', {
      name: 'Enable model session search tools',
    }) as HTMLInputElement
    expect(enabledBox.checked).toBe(false)
    fireEvent.click(enabledBox)
    await waitFor(() => {
      expect(
        calls.some(
          (call) =>
            call.pathname === API_ENDPOINTS.updateSearchToolPolicy &&
            JSON.stringify(bodyOf(call)) ===
              JSON.stringify({ global: { toolsEnabled: true } }),
        ),
      ).toBe(true)
    })
    await waitFor(() => {
      expect(within(toolsSection).getByText('Enabled')).toBeTruthy()
    })

    const allowCurrentSessionBox = within(toolsSection).getByRole('checkbox', {
      name: 'Allow current-session search in unindexed workspaces',
    }) as HTMLInputElement
    expect(allowCurrentSessionBox.checked).toBe(true)
    expect(allowCurrentSessionBox.disabled).toBe(false)
    fireEvent.click(allowCurrentSessionBox)
    await waitFor(() => {
      expect(
        calls.some(
          (call) =>
            call.pathname === API_ENDPOINTS.updateSearchToolPolicy &&
            JSON.stringify(bodyOf(call)) ===
              JSON.stringify({
                global: { allowCurrentSessionSearch: false },
              }),
        ),
      ).toBe(true)
    })
    await waitFor(() => expect(allowCurrentSessionBox.checked).toBe(false))

    const onlyIndexedBox = within(toolsSection).getByRole('checkbox', {
      name: 'Enable only for indexed workspaces',
    }) as HTMLInputElement
    expect(onlyIndexedBox.checked).toBe(true)
    fireEvent.click(onlyIndexedBox)
    await waitFor(() => {
      expect(
        calls.some(
          (call) =>
            call.pathname === API_ENDPOINTS.updateSearchToolPolicy &&
            JSON.stringify(bodyOf(call)) ===
              JSON.stringify({ global: { onlyIndexedWorkspaces: false } }),
        ),
      ).toBe(true)
    })
    await waitFor(() => {
      expect(
        within(toolsSection).getByText(/without scanning disk/),
      ).toBeTruthy()
    })
    await waitFor(() => {
      expect(allowCurrentSessionBox.disabled).toBe(true)
      expect(
        within(toolsSection).getByText(
          /All workspaces currently have full tool access/,
        ),
      ).toBeTruthy()
      expect(
        (
          within(workspaceRow('Beta')).getByRole('combobox', {
            name: 'Current-session search',
          }) as HTMLSelectElement
        ).disabled,
      ).toBe(true)
    })

    const allowCrossBox = within(toolsSection).getByRole('checkbox', {
      name: 'Allow cross-workspace search by default',
    }) as HTMLInputElement
    expect(allowCrossBox.checked).toBe(false)
    fireEvent.click(allowCrossBox)
    await waitFor(() => {
      expect(
        calls.some(
          (call) =>
            call.pathname === API_ENDPOINTS.updateSearchToolPolicy &&
            JSON.stringify(bodyOf(call)) ===
              JSON.stringify({
                global: { allowCrossWorkspaceByDefault: true },
              }),
        ),
      ).toBe(true)
    })
    await waitFor(() => expect(allowCrossBox.checked).toBe(true))
  })

  it('guards global saves while in flight and shows an inline error on failure', async () => {
    let resolveUpdate: ((response: Response) => void) | undefined
    let failNext = false
    const calls = installFetch({
      [API_ENDPOINTS.getSearchIndexStatus]: () =>
        jsonResponse({ ok: true, data: makeStatus() }),
      [API_ENDPOINTS.getSearchToolPolicy]: (init) => {
        if (init?.method === 'POST') {
          if (failNext) throw new Error('policy offline')
          return new Promise<Response>((resolve) => {
            resolveUpdate = resolve
          })
        }
        return jsonResponse({ ok: true, data: makeToolPolicy() })
      },
    })

    render(<SearchSection t={enT} />)
    await screen.findByText('Active agents')
    const toolsSection = screen
      .getByText('Model Session Search Tools')
      .closest('section') as HTMLElement
    const enabledBox = within(toolsSection).getByRole('checkbox', {
      name: 'Enable model session search tools',
    }) as HTMLInputElement
    fireEvent.click(enabledBox)
    await waitFor(() => {
      expect(within(toolsSection).getByText('Saving…')).toBeTruthy()
    })
    expect(enabledBox.disabled).toBe(true)
    fireEvent.click(enabledBox)
    const postCalls = () =>
      calls.filter(
        (call) =>
          call.pathname === API_ENDPOINTS.updateSearchToolPolicy &&
          call.init?.method === 'POST',
      )
    expect(postCalls()).toHaveLength(1)
    const base = makeToolPolicy()
    resolveUpdate?.(
      jsonResponse({
        ok: true,
        data: {
          ...base,
          global: { ...base.global, toolsEnabled: true },
        },
      }),
    )
    await waitFor(() => expect(enabledBox.disabled).toBe(false))
    expect(enabledBox.checked).toBe(true)

    failNext = true
    fireEvent.click(enabledBox)
    await waitFor(() => {
      expect(
        within(toolsSection).getByText(
          /Failed to save the model search tool policy/,
        ),
      ).toBeTruthy()
    })
    expect(postCalls()).toHaveLength(2)
  })

  it('shows the external panel host badge when an external host is linked', async () => {
    installFetch({
      [API_ENDPOINTS.getSearchIndexStatus]: () =>
        jsonResponse({ ok: true, data: makeStatus() }),
      [API_ENDPOINTS.getSearchToolPolicy]: () =>
        jsonResponse({
          ok: true,
          data: makeToolPolicy({ externalHostLinked: true }),
        }),
    })
    render(<SearchSection t={enT} />)
    await screen.findByText('External panel host linked')
    expect(screen.queryByText('Standalone panel mode')).toBeNull()
  })

  it('keeps search and indexing working when the tool policy request fails', async () => {
    installFetch({
      [API_ENDPOINTS.getSearchIndexStatus]: () =>
        jsonResponse({ ok: true, data: makeStatus() }),
    })
    render(<SearchSection t={enT} />)
    await screen.findByText('Workspace Index Management')
    await screen.findByText(/Could not load the model search tool policy/)
    expect(
      screen.getByText(/Search and workspace indexing still work/),
    ).toBeTruthy()
    expect(screen.getByText('Advanced Session Search')).toBeTruthy()
  })

  it('updates per-workspace tool controls and refreshes policy after index toggle', async () => {
    let currentStatus = makeStatus()
    let currentPolicy = makeToolPolicy()
    let toolPolicyGets = 0
    const calls = installFetch({
      [API_ENDPOINTS.getSearchIndexStatus]: () =>
        jsonResponse({ ok: true, data: currentStatus }),
      [API_ENDPOINTS.updateWorkspaceIndex]: (init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          workspaceId: string
          enabled?: boolean
          clearIndex?: boolean
        }
        const target = currentStatus.workspaces.find(
          (item) => item.workspaceId === body.workspaceId,
        )
        if (target === undefined) throw new Error('missing workspace')
        const next = {
          ...target,
          ...(body.enabled === undefined ? {} : { enabled: body.enabled }),
          ...(body.clearIndex === true
            ? { indexedSessions: 0, indexSizeBytes: 0 }
            : {}),
        }
        currentStatus = {
          ...currentStatus,
          workspaces: currentStatus.workspaces.map((item) =>
            item.workspaceId === body.workspaceId ? next : item,
          ),
        }
        return jsonResponse({ ok: true, data: next })
      },
      [API_ENDPOINTS.getSearchToolPolicy]: (init) => {
        if (init?.method === 'POST') {
          const body = JSON.parse(String(init.body ?? '{}')) as {
            workspace?: {
              workspaceId: string
              toolDisabledOverride?: boolean
              allowCrossWorkspaceRead?: boolean
              crossWorkspaceEnabled?: 'inherit' | 'enabled' | 'disabled'
              currentSessionSearchEnabled?: 'inherit' | 'enabled' | 'disabled'
            }
          }
          if (body.workspace !== undefined) {
            const { workspaceId, ...patch } = body.workspace
            currentPolicy = {
              ...currentPolicy,
              workspaces: currentPolicy.workspaces.map((entry) =>
                entry.workspaceId === workspaceId
                  ? { ...entry, policy: { ...entry.policy, ...patch } }
                  : entry,
              ),
            }
          }
          return jsonResponse({ ok: true, data: currentPolicy })
        }
        toolPolicyGets += 1
        return jsonResponse({ ok: true, data: currentPolicy })
      },
    })

    render(<SearchSection t={enT} />)
    await screen.findByText('Active agents')
    expect(toolPolicyGets).toBe(1)

    const betaCurrentSession = within(workspaceRow('Beta')).getByRole(
      'combobox',
      { name: 'Current-session search' },
    ) as HTMLSelectElement
    expect(betaCurrentSession.disabled).toBe(false)
    expect(betaCurrentSession.value).toBe('inherit')
    fireEvent.change(betaCurrentSession, { target: { value: 'enabled' } })
    await waitFor(() => {
      expect(
        calls.some(
          (call) =>
            call.pathname === API_ENDPOINTS.updateSearchToolPolicy &&
            JSON.stringify(bodyOf(call)) ===
              JSON.stringify({
                workspace: {
                  workspaceId: 'ws-beta',
                  currentSessionSearchEnabled: 'enabled',
                },
              }),
        ),
      ).toBe(true)
    })
    await waitFor(() => {
      expect(
        (
          within(workspaceRow('Beta')).getByRole('combobox', {
            name: 'Current-session search',
          }) as HTMLSelectElement
        ).value,
      ).toBe('enabled')
    })

    const alphaCurrentSession = within(workspaceRow('Alpha')).getByRole(
      'combobox',
      { name: 'Current-session search' },
    ) as HTMLSelectElement
    expect(alphaCurrentSession.disabled).toBe(true)
    expect(alphaCurrentSession.title).toContain('always allowed')

    const toolDisabled = within(workspaceRow('Alpha')).getByRole('checkbox', {
      name: 'Allow model to use search tools',
    }) as HTMLInputElement
    expect(toolDisabled.checked).toBe(true)
    fireEvent.click(toolDisabled)
    await waitFor(() => {
      expect(
        calls.some(
          (call) =>
            call.pathname === API_ENDPOINTS.updateSearchToolPolicy &&
            JSON.stringify(bodyOf(call)) ===
              JSON.stringify({
                workspace: {
                  workspaceId: 'ws-alpha',
                  toolDisabledOverride: true,
                },
              }),
        ),
      ).toBe(true)
    })
    await waitFor(() => {
      expect(
        (
          within(workspaceRow('Alpha')).getByRole('checkbox', {
            name: 'Allow model to use search tools',
          }) as HTMLInputElement
        ).checked,
      ).toBe(false)
    })
    await waitFor(() => {
      const select = within(workspaceRow('Alpha')).getByRole('combobox', {
        name: 'Current-session search',
      }) as HTMLSelectElement
      expect(select.disabled).toBe(true)
      expect(select.title).toContain('disabled for this workspace')
    })

    fireEvent.click(
      within(workspaceRow('Alpha')).getByRole('checkbox', {
        name: 'Allow cross-workspace reads',
      }),
    )
    await waitFor(() => {
      expect(
        calls.some(
          (call) =>
            call.pathname === API_ENDPOINTS.updateSearchToolPolicy &&
            JSON.stringify(bodyOf(call)) ===
              JSON.stringify({
                workspace: {
                  workspaceId: 'ws-alpha',
                  allowCrossWorkspaceRead: false,
                },
              }),
        ),
      ).toBe(true)
    })
    await waitFor(() => {
      expect(
        (
          within(workspaceRow('Alpha')).getByRole('checkbox', {
            name: 'Allow cross-workspace reads',
          }) as HTMLInputElement
        ).checked,
      ).toBe(false)
    })

    const crossMode = within(workspaceRow('Alpha')).getByRole('combobox', {
      name: 'Cross-workspace search',
    }) as HTMLSelectElement
    expect(crossMode.value).toBe('inherit')
    fireEvent.change(crossMode, { target: { value: 'enabled' } })
    await waitFor(() => {
      expect(
        calls.some(
          (call) =>
            call.pathname === API_ENDPOINTS.updateSearchToolPolicy &&
            JSON.stringify(bodyOf(call)) ===
              JSON.stringify({
                workspace: {
                  workspaceId: 'ws-alpha',
                  crossWorkspaceEnabled: 'enabled',
                },
              }),
        ),
      ).toBe(true)
    })
    await waitFor(() => {
      expect(
        (
          within(workspaceRow('Alpha')).getByRole('combobox', {
            name: 'Cross-workspace search',
          }) as HTMLSelectElement
        ).value,
      ).toBe('enabled')
    })

    fireEvent.click(
      within(workspaceRow('Alpha')).getByRole('button', {
        name: 'Disable indexing',
      }),
    )
    await waitFor(() => expect(toolPolicyGets).toBeGreaterThanOrEqual(2))
  })
})

describe('SessionToolPanelSection standalone slot', () => {
  it('renders the standalone override selector, saves changes, and shows the effective summary', async () => {
    let current = makeSessionToolPolicy()
    const calls = installFetch({
      [API_ENDPOINTS.getSessionToolPolicy]: (init) => {
        if (init?.method === 'POST') {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            sessionId: string
            crossWorkspaceMode: 'inherit' | 'enabled' | 'disabled'
          }
          const crossVisible =
            body.crossWorkspaceMode === 'inherit'
              ? current.effective.crossWorkspaceToolVisible
              : body.crossWorkspaceMode === 'enabled'
          current = {
            ...current,
            session: {
              ...current.session,
              crossWorkspaceMode: body.crossWorkspaceMode,
            },
            effective: {
              ...current.effective,
              crossWorkspaceToolVisible: crossVisible,
            },
          }
        }
        return jsonResponse({ ok: true, data: current })
      },
    })

    render(<SessionToolPanelSection sessionId={TOOL_SESSION_ID} t={enT} />)
    const select = (await screen.findByRole('combobox', {
      name: 'Cross-workspace search override',
    })) as HTMLSelectElement
    expect(select.value).toBe('inherit')
    expect(
      screen.getByText('Base tools visible; cross-workspace search is on'),
    ).toBeTruthy()
    expect(calls[0]?.url).toBe(
      `${API_ENDPOINTS.getSessionToolPolicy}?sessionId=sess-tool-1`,
    )

    fireEvent.change(select, { target: { value: 'disabled' } })
    await waitFor(() => {
      expect(
        calls.some(
          (call) =>
            call.pathname === API_ENDPOINTS.updateSessionToolPolicy &&
            JSON.stringify(bodyOf(call)) ===
              JSON.stringify({
                sessionId: 'sess-tool-1',
                crossWorkspaceMode: 'disabled',
              }),
        ),
      ).toBe(true)
    })
    await waitFor(() => expect(select.value).toBe('disabled'))
    await waitFor(() => {
      expect(
        screen.getByText('Base tools visible; cross-workspace search is off'),
      ).toBeTruthy()
    })
  })

  it('returns null when an external panel host owns the entry', async () => {
    const calls = installFetch({
      [API_ENDPOINTS.getSessionToolPolicy]: () =>
        jsonResponse({
          ok: true,
          data: makeSessionToolPolicy({ externalHostLinked: true }),
        }),
    })
    const { container } = render(
      <SessionToolPanelSection sessionId={TOOL_SESSION_ID} t={enT} />,
    )
    await waitFor(() => expect(calls).toHaveLength(1))
    await flush()
    expect(container.querySelector('.dsm-session-tool')).toBeNull()
    expect(screen.queryByRole('combobox')).toBeNull()
  })

  it('shows the hidden summary when base tools are not visible', async () => {
    installFetch({
      [API_ENDPOINTS.getSessionToolPolicy]: () =>
        jsonResponse({
          ok: true,
          data: makeSessionToolPolicy({
            effective: {
              baseToolsVisible: false,
              workspaceSearchIndexed: true,
              crossWorkspaceToolVisible: false,
              currentSessionSearchVisible: false,
              currentSessionOnlyMode: false,
              readableCrossWorkspaceIds: [],
            },
          }),
        }),
    })
    render(<SessionToolPanelSection sessionId={TOOL_SESSION_ID} t={enT} />)
    await screen.findByText(/Base tools hidden/)
  })

  it('shows the current-session-only summary and disables the cross-workspace override', async () => {
    installFetch({
      [API_ENDPOINTS.getSessionToolPolicy]: () =>
        jsonResponse({
          ok: true,
          data: makeSessionToolPolicy({
            effective: {
              baseToolsVisible: false,
              workspaceSearchIndexed: false,
              crossWorkspaceToolVisible: false,
              currentSessionSearchVisible: true,
              currentSessionOnlyMode: true,
              readableCrossWorkspaceIds: [],
            },
          }),
        }),
    })
    render(<SessionToolPanelSection sessionId={TOOL_SESSION_ID} t={enT} />)
    await screen.findByText(/Current-session history search only/)
    expect(screen.queryByText(/Base tools hidden/)).toBeNull()
    const select = screen.getByRole('combobox', {
      name: 'Cross-workspace search override',
    }) as HTMLSelectElement
    expect(select.disabled).toBe(true)
    expect(select.title).toBe(
      'Cross-workspace search cannot be enabled in current-session-only mode',
    )
  })
})
