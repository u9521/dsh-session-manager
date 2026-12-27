import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { buildSessionEventSearchDocuments } from '@deepseek-ai/dsh-session-query'
import { WORKSPACE_SEARCH_ENGINE_TAG } from '../src/server/routes.ts'
import { ScopedAgentToolRegistry } from '../src/server/tools/agent-registry.ts'
import {
  SearchToolPolicyStore,
  defaultSearchToolGlobalPolicy,
  defaultSearchToolSessionPolicy,
  defaultSearchToolWorkspacePolicy,
  resolveEffectiveToolPolicy,
  searchToolGlobalPolicySchema,
  searchToolWorkspacePolicySchema,
} from '../src/server/tools/policy-store.ts'
import {
  BASE_TOOL_NAMES,
  CROSS_WORKSPACE_TOOL_NAME,
  CURRENT_SESSION_ONLY_HINT,
  CURRENT_SESSION_TOOL_NAMES,
  DEFAULT_TOOL_MATCHES_PER_SESSION,
  MAX_EVENT_READ_BYTES,
  MAX_TOOL_SEARCH_OUTPUT_BYTES,
  SEARCH_TOOL_PROMPT_SECTION,
  SessionSearchToolsManager,
  WORKSPACE_NOT_INDEXED_HINT,
} from '../src/server/tools/search-tools.ts'
import type {
  AdvancedSearchEventsRequest,
  AdvancedSearchEventsResult,
  AdvancedSearchSessionsRequest,
} from '../src/types.ts'

interface MockEvent {
  seq: number
  type: string
  time: number
  data: unknown
  surfaceOp?:
    | string
    | {
        op: string
        target?: number | number[]
        startSeq?: number
        endSeq?: number
      }
  sourceEventSeqs?: number[]
}

interface MockSession {
  id: string
  header: {
    id: string
    cwd: string
    createdAt: number
    parentSession?: string
    origin?: string
  }
  events: MockEvent[]
  readEvents: () => Promise<MockEvent[]>
}

interface MockAgent {
  session: MockSession
}

function makeSession(
  id: string,
  cwd: string,
  events: MockEvent[] = [],
): MockSession {
  return {
    id,
    header: { id, cwd, createdAt: 1000 },
    events,
    readEvents: async () => events,
  }
}

function toolExec(agent: MockAgent): ToolRunContext {
  return { agent } as unknown as ToolRunContext
}

function createHarness(
  t: TestContext,
  options: {
    workspaces?: Array<{
      id: string
      title: string
      mainDirectory: string
      sessionIds: string[]
    }>
    archivedSessionIds?: string[]
    enabledWorkspaceIds?: string[]
    agents?: MockAgent[]
    sessions?: MockSession[]
    turnBoundaries?: Map<
      string,
      { openTurnStartSeq?: number | null; lastStepStartSeq?: number | null }
    >
    onSearchSessions?: (req: AdvancedSearchSessionsRequest) => unknown
    onSearchSessionEventsForTool?: (
      req: AdvancedSearchEventsRequest,
      options?: {
        skipWorkspaceEnabledCheck?: boolean
        maxSeqExclusive?: number
        signal?: AbortSignal
      },
    ) => unknown
    onSearchSessionEventsAdvanced?: (
      req: AdvancedSearchEventsRequest,
    ) => unknown
    onTraceSession?: (sessionId: string) => unknown
    onTraceEvent?: (input: { sessionId: string; seq: number }) => unknown
    onReadEvent?: (input: {
      sessionId: string
      seq: number
      before?: number
      after?: number
    }) => unknown
    toolsIncludeError?: Error
  } = {},
) {
  const enabledSet = new Set(options.enabledWorkspaceIds ?? [])
  const indexListeners = new Set<() => void>()
  const eventListeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const agentsList: MockAgent[] = [...(options.agents ?? [])]
  const sessionMap = new Map<string, MockSession>()
  for (const s of options.sessions ?? []) sessionMap.set(s.id, s)
  for (const a of agentsList) sessionMap.set(a.session.id, a.session)

  const workspaceMainDirectories = new Map<string, string>()
  const workspaceList = (options.workspaces ?? []).map((workspace) => {
    const environmentId = `env-${workspace.id}`
    workspaceMainDirectories.set(environmentId, workspace.mainDirectory)
    return {
      id: workspace.id,
      title: workspace.title,
      defaultEnvironmentId: environmentId,
      sessionIds: workspace.sessionIds,
    }
  })

  let includedRegistry:
    Pick<ScopedAgentToolRegistry, 'get' | 'getAll'> | undefined
  const warnings: string[] = []
  let promptSection:
    | {
        name: string
        order: number
        text: string | ((ctx: { session?: unknown; scope?: unknown }) => string)
      }
    | undefined
  let searchSessionsCalls = 0
  let lastSearchRequest: AdvancedSearchSessionsRequest | undefined

  const domainTables = new Map<string, Map<string, unknown>>()
  let domainGlobal: unknown = null
  const fakeStorageDomain = {
    get() {
      return undefined
    },
    async open(spec: { name: string; global?: { initial: unknown } }) {
      if (domainGlobal === null && spec.global) {
        domainGlobal = structuredClone(spec.global.initial)
      }
      return {
        name: spec.name,
        global: {
          get: () => structuredClone(domainGlobal),
          set: async (v: unknown) => {
            domainGlobal = structuredClone(v)
          },
        },
        table(tableName: string) {
          if (!domainTables.has(tableName)) {
            domainTables.set(tableName, new Map())
          }
          const map = domainTables.get(tableName)!
          return {
            entries: () => map.entries(),
            has: (k: string) => map.has(k),
            get: (k: string) => map.get(k),
            put: async (k: string, v: unknown) => {
              map.set(k, structuredClone(v))
            },
            delete: async (k: string) => {
              map.delete(k)
            },
          }
        },
        close: async () => {},
      }
    },
  }

  const controller = {
    [WORKSPACE_SEARCH_ENGINE_TAG]: true as const,
    getEnabledWorkspaceIds: () => [...enabledSet],
    onIndexStateChanged: (listener: () => void) => {
      indexListeners.add(listener)
      return () => indexListeners.delete(listener)
    },
    getIndexStatus: async () => ({}),
    getWorkerStatus: () => ({}),
    updateWorkspaceConfig: async () => ({}),
    rebuildWorkspace: async () => ({}),
    clearWorkspace: async () => ({}),
    cancelWorkspace: async () => ({}),
    cancelTask: async () => ({}),
    compactIndex: async () => ({}),
    removeSessions: async () => {},
    waitForIdle: async () => {},
    searchSessionsAdvanced: async (req: AdvancedSearchSessionsRequest) => {
      searchSessionsCalls += 1
      lastSearchRequest = req
      if (options.onSearchSessions) {
        return options.onSearchSessions(req)
      }
      return {
        query: req.query,
        queryTokens: [req.query],
        items: [],
        nextCursor: null,
        totalMatchedSessions: 0,
        enabledWorkspaceCount: enabledSet.size,
        tookMs: 1,
      }
    },
    ...(options.onSearchSessionEventsForTool === undefined
      ? {}
      : {
          searchSessionEventsForTool: async (
            req: AdvancedSearchEventsRequest,
            opts?: {
              skipWorkspaceEnabledCheck?: boolean
              maxSeqExclusive?: number
              signal?: AbortSignal
            },
          ) =>
            options.onSearchSessionEventsForTool!(
              req,
              opts,
            ) as AdvancedSearchEventsResult,
        }),
    searchSessionEventsAdvanced: async (req: AdvancedSearchEventsRequest) => {
      if (options.onSearchSessionEventsAdvanced !== undefined) {
        return options.onSearchSessionEventsAdvanced(
          req,
        ) as AdvancedSearchEventsResult
      }
      return {
        sessionId: req.sessionId,
        title: null,
        query: req.query,
        queryTokens: [req.query],
        items: [
          {
            sessionId: req.sessionId,
            seq: 2,
            type: 'user/message',
            time: 200,
            surface: 'current' as const,
            snippet: `matched ${req.query}`,
            matchField: 'body' as const,
          },
        ],
        nextCursor: null,
        totalMatchedEvents: 1,
        tookMs: 1,
      }
    },
    traceSession: async (sessionId: string) => {
      if (options.onTraceSession) return options.onTraceSession(sessionId)
      return {
        target: { header: { id: sessionId, cwd: '/ws/a', createdAt: 1000 } },
        ancestors: [],
        descendants: [],
        complete: true,
      }
    },
    traceEvent: async (input: { sessionId: string; seq: number }) => {
      if (options.onTraceEvent) return options.onTraceEvent(input)
      return {
        target: {
          seq: input.seq,
          type: 'user/message',
          surface: 'shadowed',
          time: 1000,
        },
        replacedBy: 5,
        replacementChain: [input.seq, 5],
        replacedEventSeqs: [1],
        sourceEventSeqs: [],
        derivedEventSeqs: [6],
      }
    },
    readEvent: async (input: {
      sessionId: string
      seq: number
      before?: number
      after?: number
    }) => {
      if (options.onReadEvent) return options.onReadEvent(input)
      return {
        target: {
          seq: input.seq,
          type: 'user/message',
          time: 1000,
          data: { text: 'target body' },
        },
        events: [
          {
            seq: Math.max(0, input.seq - 1),
            type: 'user/message',
            time: 900,
            data: { text: 'before event' },
          },
          {
            seq: input.seq,
            type: 'user/message',
            time: 1000,
            data: { text: 'target body' },
          },
        ],
      }
    },
  }

  const services: Record<string, unknown> = {
    tools: {
      include(reg: Pick<ScopedAgentToolRegistry, 'get' | 'getAll'>) {
        if (options.toolsIncludeError !== undefined) {
          throw options.toolsIncludeError
        }
        includedRegistry = reg
        return () => {
          includedRegistry = undefined
        }
      },
    },
    systemPrompt: {
      section(def: typeof promptSection) {
        promptSection = def
        return () => {
          promptSection = undefined
        }
      },
    },
    agents: {
      list: () => agentsList,
      turnBoundaryOf: (session: MockSession) =>
        options.turnBoundaries?.get(session.id),
    },
    workspaceRegistry: {
      archivedSessionIds: options.archivedSessionIds ?? [],
      list: () => workspaceList,
      environments: {
        mainDirectory(id: string): string {
          const dir = workspaceMainDirectories.get(String(id))
          if (dir === undefined) {
            throw new Error('unknown environment ' + String(id))
          }
          return dir
        },
      },
    },
    sessions: {
      get: (id: string) => sessionMap.get(id),
    },
    sessionQuery: controller,
    storageDomain: fakeStorageDomain,
  }

  const ctx = {
    get: (name: string) => services[name],
    effect: () => () => {},
    inject: () => ({ dispose: async () => {} }),
    provide: () => () => {},
    on: (event: string, listener: (...args: unknown[]) => void) => {
      if (!eventListeners.has(event)) eventListeners.set(event, new Set())
      eventListeners.get(event)!.add(listener)
      return () => eventListeners.get(event)?.delete(listener)
    },
    logger: {
      warn: (message: string) => {
        warnings.push(message)
      },
    },
  } as unknown as Context

  const manager = new SessionSearchToolsManager(ctx)
  manager.start()
  t.after(async () => {
    await manager.dispose()
  })

  const emit = (event: string, ...args: unknown[]) => {
    for (const listener of [...(eventListeners.get(event) ?? [])]) {
      listener(...args)
    }
  }

  return {
    manager,
    controller,
    domainTables,
    emit,
    addAgent(agent: MockAgent) {
      agentsList.push(agent)
      sessionMap.set(agent.session.id, agent.session)
      emit('agent/created', { agent, source: 'startup' })
    },
    disposeAgent(agent: MockAgent) {
      const idx = agentsList.indexOf(agent)
      if (idx >= 0) agentsList.splice(idx, 1)
      emit('agent/disposed', { agent })
    },
    setWorkspaceIndexed(workspaceId: string, enabled: boolean) {
      if (enabled) enabledSet.add(workspaceId)
      else enabledSet.delete(workspaceId)
      for (const l of [...indexListeners]) l()
    },
    getIncludedRegistry: () => includedRegistry,
    getPromptText(assembleCtx: { session?: unknown; scope?: unknown }) {
      if (!promptSection) return undefined
      return typeof promptSection.text === 'function'
        ? promptSection.text(assembleCtx)
        : promptSection.text
    },
    getPromptSectionName: () => promptSection?.name,
    getSearchSessionsCalls: () => searchSessionsCalls,
    getLastSearchRequest: () => lastSearchRequest,
    getWarnings: () => warnings,
  }
}

test('resolveEffectiveToolPolicy evaluates all three layers and default allowCrossWorkspaceRead=true', () => {
  assert.equal(defaultSearchToolGlobalPolicy().toolsEnabled, false)
  assert.equal(defaultSearchToolGlobalPolicy().onlyIndexedWorkspaces, true)
  assert.equal(defaultSearchToolGlobalPolicy().allowCurrentSessionSearch, true)
  assert.equal(defaultSearchToolWorkspacePolicy().allowCrossWorkspaceRead, true)
  assert.equal(
    defaultSearchToolWorkspacePolicy().currentSessionSearchEnabled,
    'inherit',
  )
  assert.equal(defaultSearchToolSessionPolicy().crossWorkspaceMode, 'inherit')

  // Existing v1 records without the new keys parse safely via zod defaults.
  const parsedGlobal = searchToolGlobalPolicySchema.parse({
    toolsEnabled: true,
    onlyIndexedWorkspaces: true,
    allowCrossWorkspaceByDefault: false,
    updatedAt: 1,
  })
  assert.equal(parsedGlobal.allowCurrentSessionSearch, true)
  const parsedWs = searchToolWorkspacePolicySchema.parse({
    toolDisabledOverride: false,
    allowCrossWorkspaceRead: true,
    crossWorkspaceEnabled: 'inherit',
    updatedAt: 1,
  })
  assert.equal(parsedWs.currentSessionSearchEnabled, 'inherit')

  const base = {
    workspaceId: 'ws-a',
    workspaceIndexEnabled: true,
    global: {
      toolsEnabled: true,
      onlyIndexedWorkspaces: true,
      allowCrossWorkspaceByDefault: false,
      allowCurrentSessionSearch: true,
      updatedAt: 1,
    },
    workspace: defaultSearchToolWorkspacePolicy(),
    session: defaultSearchToolSessionPolicy(),
    allWorkspaces: [
      { id: 'ws-a', indexEnabled: true, allowCrossWorkspaceRead: true },
      { id: 'ws-b', indexEnabled: true, allowCrossWorkspaceRead: true },
      { id: 'ws-c', indexEnabled: true, allowCrossWorkspaceRead: false },
      { id: 'ws-d', indexEnabled: false, allowCrossWorkspaceRead: true },
    ],
  }

  // Default cross-workspace is false, readable list excludes self, disabled-read, and unindexed.
  const r1 = resolveEffectiveToolPolicy(base)
  assert.equal(r1.baseToolsVisible, true)
  assert.equal(r1.currentSessionSearchVisible, true)
  assert.equal(r1.currentSessionOnlyMode, false)
  assert.equal(r1.crossWorkspaceToolVisible, false)
  assert.deepEqual(r1.readableCrossWorkspaceIds, ['ws-b'])

  // Rule A: when workspace cross-session search is enabled, disabling current-session options has NO effect.
  const rRuleA = resolveEffectiveToolPolicy({
    ...base,
    global: { ...base.global, allowCurrentSessionSearch: false },
    workspace: {
      ...defaultSearchToolWorkspacePolicy(),
      currentSessionSearchEnabled: 'disabled',
    },
  })
  assert.equal(rRuleA.baseToolsVisible, true)
  assert.equal(rRuleA.currentSessionSearchVisible, true)
  assert.equal(rRuleA.currentSessionOnlyMode, false)

  // Session override enabled turns on cross-workspace.
  const r2 = resolveEffectiveToolPolicy({
    ...base,
    session: { crossWorkspaceMode: 'enabled', updatedAt: 2 },
  })
  assert.equal(r2.crossWorkspaceToolVisible, true)

  // Global toolsEnabled=false disables everything including current-session search.
  const rGlobalOff = resolveEffectiveToolPolicy({
    ...base,
    global: {
      ...base.global,
      toolsEnabled: false,
      allowCurrentSessionSearch: true,
    },
    workspace: {
      ...defaultSearchToolWorkspacePolicy(),
      currentSessionSearchEnabled: 'enabled',
    },
  })
  assert.equal(rGlobalOff.baseToolsVisible, false)
  assert.equal(rGlobalOff.currentSessionSearchVisible, false)
  assert.equal(rGlobalOff.currentSessionOnlyMode, false)
  assert.equal(rGlobalOff.crossWorkspaceToolVisible, false)

  // Workspace toolDisabledOverride overrides global and session.
  const r3 = resolveEffectiveToolPolicy({
    ...base,
    workspace: {
      ...defaultSearchToolWorkspacePolicy(),
      toolDisabledOverride: true,
      currentSessionSearchEnabled: 'enabled',
    },
    session: { crossWorkspaceMode: 'enabled', updatedAt: 2 },
  })
  assert.equal(r3.baseToolsVisible, false)
  assert.equal(r3.currentSessionSearchVisible, false)
  assert.equal(r3.currentSessionOnlyMode, false)
  assert.equal(r3.crossWorkspaceToolVisible, false)

  // Rule B: unindexed workspace with onlyIndexedWorkspaces=true uses global/workspace current-session policy.
  const r4 = resolveEffectiveToolPolicy({
    ...base,
    workspaceIndexEnabled: false,
  })
  assert.equal(r4.baseToolsVisible, false)
  assert.equal(r4.currentSessionSearchVisible, true)
  assert.equal(r4.currentSessionOnlyMode, true)
  assert.equal(r4.crossWorkspaceToolVisible, false)

  const r4GlobalOff = resolveEffectiveToolPolicy({
    ...base,
    workspaceIndexEnabled: false,
    global: { ...base.global, allowCurrentSessionSearch: false },
  })
  assert.equal(r4GlobalOff.baseToolsVisible, false)
  assert.equal(r4GlobalOff.currentSessionSearchVisible, false)
  assert.equal(r4GlobalOff.currentSessionOnlyMode, false)

  const r4WsEnabled = resolveEffectiveToolPolicy({
    ...base,
    workspaceIndexEnabled: false,
    global: { ...base.global, allowCurrentSessionSearch: false },
    workspace: {
      ...defaultSearchToolWorkspacePolicy(),
      currentSessionSearchEnabled: 'enabled',
    },
  })
  assert.equal(r4WsEnabled.currentSessionSearchVisible, true)
  assert.equal(r4WsEnabled.currentSessionOnlyMode, true)
  assert.equal(r4WsEnabled.crossWorkspaceToolVisible, false)

  const r4WsDisabled = resolveEffectiveToolPolicy({
    ...base,
    workspaceIndexEnabled: false,
    global: { ...base.global, allowCurrentSessionSearch: true },
    workspace: {
      ...defaultSearchToolWorkspacePolicy(),
      currentSessionSearchEnabled: 'disabled',
    },
  })
  assert.equal(r4WsDisabled.currentSessionSearchVisible, false)
  assert.equal(r4WsDisabled.currentSessionOnlyMode, false)

  const r5 = resolveEffectiveToolPolicy({
    ...base,
    workspaceIndexEnabled: false,
    global: { ...base.global, onlyIndexedWorkspaces: false },
  })
  assert.equal(r5.baseToolsVisible, true)
  assert.equal(r5.currentSessionSearchVisible, true)
  assert.equal(r5.currentSessionOnlyMode, false)
  assert.equal(r5.workspaceSearchIndexed, false)
})

test('ScopedAgentToolRegistry exposes all tools unscoped and hides/exposes per agent', () => {
  const reg = new ScopedAgentToolRegistry()
  const dummyTool = (name: string) => ({
    name,
    description: name,
    parameters: { type: 'object' },
    output: {
      schema: { type: 'string' as const },
      render: (_args: unknown, v: unknown) => [
        { type: 'text' as const, text: String(v) },
      ],
    },
    execute: async () => name,
  })
  reg.register(dummyTool('t1'))
  reg.register(dummyTool('t2'))
  const agentA = {}
  const agentB = {}

  assert.deepEqual(
    reg.getAll().map((t) => t.name),
    ['t1', 't2'],
  )
  assert.deepEqual(reg.getAll(agentA), [])
  assert.equal(reg.get('t1', agentA), undefined)

  reg.set(agentA, ['t1'])
  assert.deepEqual(
    reg.getAll(agentA).map((t) => t.name),
    ['t1'],
  )
  assert.equal(reg.get('t2', agentA), undefined)
  assert.deepEqual(reg.getAll(agentB), [])

  assert.throws(() => reg.set(agentA, ['unknown']), /unregistered tool/)
  reg.delete(agentA)
  assert.deepEqual(reg.getAll(agentA), [])
})

test('KV cache stability, dynamic prompt withdrawal, and 6 refresh triggers', async (t: TestContext) => {
  const sessionA = makeSession('sa', '/ws/a')
  const agentA: MockAgent = { session: sessionA }
  const h = createHarness(t, {
    workspaces: [
      { id: 'ws-a', title: 'Alpha', mainDirectory: '', sessionIds: ['sa'] },
      { id: 'ws-b', title: 'Beta', mainDirectory: '', sessionIds: ['sb'] },
    ],
    enabledWorkspaceIds: ['ws-a', 'ws-b'],
    agents: [agentA],
  })

  const reg = h.getIncludedRegistry()!
  assert.ok(reg)
  assert.equal(h.getPromptSectionName(), SEARCH_TOOL_PROMPT_SECTION)

  // Initially disabled: zero tools visible, prompt empty.
  assert.deepEqual(reg.getAll(agentA), [])
  assert.equal(h.getPromptText({ session: sessionA, scope: agentA }), '')

  // Capture unscoped session_search schema before enabling cross-workspace.
  const schemaBefore = JSON.stringify(reg.get('session_search')!.parameters)

  // Trigger 3: global policy change enables base 5 tools.
  await h.manager.updatePolicy({ global: { toolsEnabled: true } })
  assert.deepEqual(
    reg
      .getAll(agentA)
      .map((tool) => tool.name)
      .sort(),
    [...BASE_TOOL_NAMES].sort(),
  )
  const promptBase = h.getPromptText({ session: sessionA, scope: agentA })!
  assert.match(promptBase, /session_search/)
  assert.doesNotMatch(promptBase, /cross_workspace_session_search/)
  assert.doesNotMatch(promptBase, /compaction/i)

  // Trigger 5: cross-plugin setSessionPolicy enables cross_workspace_session_search.
  await h.manager.setSessionPolicy('sa', { crossWorkspaceMode: 'enabled' })
  assert.ok(reg.get(CROSS_WORKSPACE_TOOL_NAME, agentA))
  const schemaAfter = JSON.stringify(reg.get('session_search')!.parameters)
  // KV cache guarantee: session_search schema is byte-for-byte identical.
  assert.equal(schemaAfter, schemaBefore)
  assert.match(
    h.getPromptText({ session: sessionA, scope: agentA })!,
    /cross_workspace_session_search/,
  )

  // Trigger 6: compaction/end appends compaction recall hint.
  h.emit('session/event', sessionA, {
    seq: 10,
    type: 'compaction/end',
    time: 500,
  })
  assert.match(
    h.getPromptText({ session: sessionA, scope: agentA })!,
    /compaction/i,
  )

  // Trigger 4: disabling workspace index switches to current-session-only mode when allowCurrentSessionSearch=true.
  h.setWorkspaceIndexed('ws-a', false)
  assert.deepEqual(
    reg
      .getAll(agentA)
      .map((tool) => tool.name)
      .sort(),
    [...CURRENT_SESSION_TOOL_NAMES].sort(),
  )
  const selfOnlyPrompt = h.getPromptText({ session: sessionA, scope: agentA })!
  assert.match(selfOnlyPrompt, /session_event_search/)
  assert.match(selfOnlyPrompt, /compaction/i)
  assert.doesNotMatch(selfOnlyPrompt, /\bsession_search\b/)
  assert.doesNotMatch(selfOnlyPrompt, /\bsession_trace\b/)
  assert.doesNotMatch(selfOnlyPrompt, /cross_workspace_session_search/)

  // Turning allowCurrentSessionSearch=false hides all tools when workspace is unindexed.
  await h.manager.updatePolicy({ global: { allowCurrentSessionSearch: false } })
  assert.deepEqual(reg.getAll(agentA), [])
  assert.equal(h.getPromptText({ session: sessionA, scope: agentA }), '')
  await h.manager.updatePolicy({ global: { allowCurrentSessionSearch: true } })

  // Re-enable workspace index -> tools return.
  h.setWorkspaceIndexed('ws-a', true)
  assert.equal(reg.getAll(agentA).length, 6)

  // Trigger 1 & 2: agent/created adds visibility; agent/disposed clears it.
  const agentB: MockAgent = { session: makeSession('sb', '/ws/b') }
  h.addAgent(agentB)
  assert.deepEqual(
    reg
      .getAll(agentB)
      .map((tool) => tool.name)
      .sort(),
    [...BASE_TOOL_NAMES].sort(),
  )
  assert.equal(h.manager.getExposureSnapshot().activeAgentCount, 2)
  assert.equal(h.manager.getExposureSnapshot().crossWorkspaceVisibleCount, 1)
  h.disposeAgent(agentB)
  assert.deepEqual(h.manager.registry.getVisibleNames(agentB), [])
  assert.equal(h.manager.getExposureSnapshot().activeAgentCount, 1)
})

test('session_search returns structured hint without disk scan on unindexed workspace', async (t: TestContext) => {
  const sessionA = makeSession('sa', '/ws/a')
  const agentA: MockAgent = { session: sessionA }
  const h = createHarness(t, {
    workspaces: [
      { id: 'ws-a', title: 'Alpha', mainDirectory: '', sessionIds: ['sa'] },
    ],
    enabledWorkspaceIds: [],
    agents: [agentA],
  })
  await h.manager.updatePolicy({
    global: { toolsEnabled: true, onlyIndexedWorkspaces: false },
  })
  const tool = h.manager.registry.get('session_search', agentA)!
  assert.ok(tool)
  const raw = (await tool.execute(
    { query: 'hello' },
    toolExec(agentA),
  )) as string
  const parsed = JSON.parse(raw) as {
    ok: boolean
    reason: string
    workspaceId: string
    hint: string
  }
  assert.equal(parsed.ok, false)
  assert.equal(parsed.reason, 'workspace_not_indexed')
  assert.equal(parsed.workspaceId, 'ws-a')
  assert.equal(parsed.hint, WORKSPACE_NOT_INDEXED_HINT)
  assert.equal(h.getSearchSessionsCalls(), 0)
})

test('self session_event_search includes shadowed + log-only and strictly blocks seq >= currentTurnStartSeq', async (t: TestContext) => {
  const sessionA = makeSession('sa', '/ws/a', [
    {
      seq: 1,
      type: 'user/message',
      time: 100,
      data: { text: 'needle in shadowed turn' },
    },
    {
      seq: 2,
      type: 'tool/call',
      time: 200,
      data: { name: 'needle_tool', input: { arg: 'needle' } },
    },
    {
      seq: 3,
      type: 'user/message',
      time: 300,
      data: { text: 'summary' },
      surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 },
    },
    { seq: 4, type: 'turn/start', time: 400, data: {} },
    {
      seq: 5,
      type: 'user/message',
      time: 500,
      data: { text: 'needle in CURRENT active turn' },
    },
  ])
  const agentA: MockAgent = { session: sessionA }
  const h = createHarness(t, {
    workspaces: [
      { id: 'ws-a', title: 'Alpha', mainDirectory: '', sessionIds: ['sa'] },
    ],
    enabledWorkspaceIds: [],
    agents: [agentA],
  })
  await h.manager.updatePolicy({
    global: { toolsEnabled: true, onlyIndexedWorkspaces: false },
  })
  const eventSearch = h.manager.registry.get('session_event_search', agentA)!
  const out = (await eventSearch.execute(
    { query: 'needle' },
    toolExec(agentA),
  )) as string
  assert.match(out, /seq 1 \| user\/message \| shadowed/)
  assert.match(out, /seq 2 \| tool\/call \| log-only/)
  assert.doesNotMatch(out, /seq 5/)
  assert.doesNotMatch(out, /CURRENT active turn/)

  // Self session_event_trace and session_event_read also block seq >= currentTurnStartSeq (4).
  const traceTool = h.manager.registry.get('session_event_trace', agentA)!
  const blockedTrace = JSON.parse(
    (await traceTool.execute({ seq: 5 }, toolExec(agentA))) as string,
  ) as { ok: boolean; reason: string }
  assert.equal(blockedTrace.ok, false)
  assert.equal(blockedTrace.reason, 'current_turn_restricted')

  const allowedTrace = (await traceTool.execute(
    { seq: 1 },
    toolExec(agentA),
  )) as string
  assert.match(allowedTrace, /Replaced by: 5/)
  assert.match(allowedTrace, /Direct derived events: 6/)

  const readTool = h.manager.registry.get('session_event_read', agentA)!
  const blockedRead = JSON.parse(
    (await readTool.execute({ seq: 4 }, toolExec(agentA))) as string,
  ) as { ok: boolean; reason: string }
  assert.equal(blockedRead.ok, false)
  assert.equal(blockedRead.reason, 'current_turn_restricted')
})

test('session_event_read caps output at 16 KiB and cross_workspace enforces allowCrossWorkspaceRead', async (t: TestContext) => {
  const sessionA = makeSession('sa', '/ws/a')
  const sessionB = makeSession('sb', '/ws/b')
  const sessionC = makeSession('sc', '/ws/c')
  const agentA: MockAgent = { session: sessionA }
  const huge = 'x'.repeat(30 * 1024)
  const h = createHarness(t, {
    workspaces: [
      { id: 'ws-a', title: 'Alpha', mainDirectory: '', sessionIds: ['sa'] },
      { id: 'ws-b', title: 'Beta', mainDirectory: '', sessionIds: ['sb'] },
      { id: 'ws-c', title: 'Secret', mainDirectory: '', sessionIds: ['sc'] },
    ],
    enabledWorkspaceIds: ['ws-a', 'ws-b', 'ws-c'],
    agents: [agentA],
    sessions: [sessionA, sessionB, sessionC],
    onReadEvent: (input) => ({
      target: {
        seq: input.seq,
        type: 'assistant/message',
        time: 1000,
        data: { text: huge },
      },
      events: [],
    }),
    onTraceSession: () => ({
      target: { header: { id: 'sa', cwd: '/ws/a', createdAt: 1000 } },
      ancestors: [{ header: { id: 'sc', cwd: '/ws/c', createdAt: 900 } }],
      descendants: [
        {
          session: { header: { id: 'sb', cwd: '/ws/b', createdAt: 1100 } },
          descendants: [],
        },
        {
          session: { header: { id: 'sc', cwd: '/ws/c', createdAt: 1200 } },
          descendants: [],
        },
      ],
      complete: true,
    }),
    onSearchSessions: (req) => ({
      query: req.query,
      queryTokens: [req.query],
      items: [
        {
          sessionId: 'sb',
          title: 'Beta Hit',
          workspaceId: 'ws-b',
          workspaceTitle: null,
          cwd: '/ws/b',
          origin: null,
          parentSessionId: null,
          live: false,
          persisted: true,
          createdAt: 1000,
          matchCount: 1,
          bestMatch: {
            sessionId: 'sb',
            seq: 1,
            type: 'user/message',
            time: 1000,
            surface: 'current',
            snippet: 'beta match',
            matchField: 'body',
          },
          matches: [
            {
              sessionId: 'sb',
              seq: 1,
              type: 'user/message',
              time: 1000,
              surface: 'current',
              snippet: 'beta match',
              matchField: 'body',
            },
          ],
        },
      ],
      nextCursor: null,
      totalMatchedSessions: 1,
      enabledWorkspaceCount: 3,
      tookMs: 1,
    }),
  })

  await h.manager.updatePolicy({
    global: { toolsEnabled: true, allowCrossWorkspaceByDefault: true },
    workspace: { workspaceId: 'ws-c', allowCrossWorkspaceRead: false },
  })

  // 16 KiB cap on session_event_read.
  const readTool = h.manager.registry.get('session_event_read', agentA)!
  const readOut = (await readTool.execute(
    { seq: 1 },
    toolExec(agentA),
  )) as string
  assert.ok(Buffer.byteLength(readOut, 'utf8') <= MAX_EVENT_READ_BYTES)
  assert.match(readOut, /truncated at 16 KiB limit/)

  // cross_workspace_session_search restricts to readableCrossWorkspaceIds (ws-b only, never ws-c).
  const crossTool = h.manager.registry.get(CROSS_WORKSPACE_TOOL_NAME, agentA)!
  const crossOut = (await crossTool.execute(
    { query: 'beta', workspace_ids: ['ws-b', 'ws-c'], matches_per_session: 5 },
    toolExec(agentA),
  )) as string
  assert.match(crossOut, /workspaceId=ws-b/)
  assert.equal(h.getLastSearchRequest()?.matchesPerSession, 5)
  assert.match(crossOut, /workspaceTitle=Beta/)
  assert.deepEqual(h.getLastSearchRequest()?.workspaceIds, ['ws-b'])

  // Authorized cross-workspace session_event_search succeeds for ws-b and denies ws-c.
  const evTool = h.manager.registry.get('session_event_search', agentA)!
  const okCrossEv = (await evTool.execute(
    { session_id: 'sb', query: 'beta' },
    toolExec(agentA),
  )) as string
  assert.match(okCrossEv, /matched beta/)
  const deniedCrossEv = JSON.parse(
    (await evTool.execute(
      { session_id: 'sc', query: 'secret' },
      toolExec(agentA),
    )) as string,
  ) as { ok: boolean; reason: string }
  assert.equal(deniedCrossEv.ok, false)
  assert.equal(deniedCrossEv.reason, 'workspace_access_denied')

  // session_trace allows ws-b and redacts ws-c.
  const traceTool = h.manager.registry.get('session_trace', agentA)!
  const traceOut = (await traceTool.execute({}, toolExec(agentA))) as string
  assert.match(traceOut, /sb \|/)
  assert.match(traceOut, /\[outside workspace boundary\]/)
  assert.match(traceOut, /\[outside workspace subtree\]/)
})

test('external panel host registration, idempotency, multi-host lifecycle, and deleteSessionPolicies cleanup', async (t: TestContext) => {
  const h = createHarness(t)
  const events: string[] = []
  const unsub = h.manager.onPolicyChanged((event) => {
    if (event.scope === 'host') events.push(event.scope)
  })

  assert.equal(h.manager.hasExternalPanelHost(), false)
  assert.equal(h.manager.getPolicyStatus().externalHostLinked, false)
  assert.throws(() => h.manager.registerExternalPanelHost(''))
  assert.throws(() => h.manager.registerExternalPanelHost('   '))

  // First registration flips state to linked and emits once.
  const offA1 = h.manager.registerExternalPanelHost('ext-host-a')
  assert.equal(h.manager.hasExternalPanelHost(), true)
  assert.equal(h.manager.getPolicyStatus().externalHostLinked, true)
  assert.equal(
    (await h.manager.getSessionToolPolicy('s-1')).externalHostLinked,
    true,
  )
  assert.deepEqual(events, ['host'])

  // Duplicate registration of the same ID does not emit again.
  const offA2 = h.manager.registerExternalPanelHost('ext-host-a')
  assert.equal(h.manager.hasExternalPanelHost(), true)
  assert.deepEqual(events, ['host'])

  // Registering a second host keeps the linked state without another flip event.
  const offB = h.manager.registerExternalPanelHost('ext-host-b')
  assert.equal(h.manager.hasExternalPanelHost(), true)
  assert.deepEqual(events, ['host'])

  // Removing one host while another remains keeps externalHostLinked true.
  offA1()
  offA1()
  offA2()
  assert.equal(h.manager.hasExternalPanelHost(), true)
  assert.equal(h.manager.getPolicyStatus().externalHostLinked, true)
  assert.deepEqual(events, ['host'])

  // Removing the final host restores standalone mode and emits once.
  offB()
  offB()
  assert.equal(h.manager.hasExternalPanelHost(), false)
  assert.equal(h.manager.getPolicyStatus().externalHostLinked, false)
  assert.equal(
    (await h.manager.getSessionToolPolicy('s-1')).externalHostLinked,
    false,
  )
  assert.deepEqual(events, ['host', 'host'])
  unsub()

  await h.manager.setSessionPolicy('del-1', {
    crossWorkspaceMode: 'enabled',
  })
  assert.equal(
    h.manager.getSessionPolicy('del-1').crossWorkspaceMode,
    'enabled',
  )
  await h.manager.deleteSessionPolicies(['del-1'])
  assert.equal(
    h.manager.getSessionPolicy('del-1').crossWorkspaceMode,
    'inherit',
  )

  const standaloneStore = new SearchToolPolicyStore()
  await standaloneStore.setSessionPolicy('s-mem', {
    crossWorkspaceMode: 'disabled',
  })
  await standaloneStore.deleteSessionPolicies(['s-mem'])
  assert.equal(
    standaloneStore.getSessionPolicy('s-mem').crossWorkspaceMode,
    'inherit',
  )
  await standaloneStore.close()
})

test('session_search schema removes include_current_session, exposes matches_per_session, excludes self, renders top N, and caps output bytes', async (t: TestContext) => {
  const sessionA = makeSession('sa', '/ws/a', [
    {
      seq: 2,
      type: 'user/message',
      time: 200,
      data: { text: 'alpha earlier match' },
    },
    {
      seq: 8,
      type: 'user/message',
      time: 800,
      data: { text: 'alpha current turn match' },
    },
  ])
  const agentA: MockAgent = { session: sessionA }
  const longSnippet = 'x'.repeat(3000)
  const makeHit = (seq: number, snippet: string) => ({
    sessionId: 'sb',
    seq,
    type: 'user/message',
    time: seq * 100,
    surface: 'current' as const,
    snippet,
    matchField: 'body' as const,
  })
  let returnHuge = false
  const h = createHarness(t, {
    workspaces: [
      {
        id: 'ws-a',
        title: 'Alpha',
        mainDirectory: '',
        sessionIds: ['sa', 'sb'],
      },
    ],
    enabledWorkspaceIds: ['ws-a'],
    agents: [agentA],
    turnBoundaries: new Map([
      ['sa', { openTurnStartSeq: 6, lastStepStartSeq: 7 }],
    ]),
    onSearchSessions: (req) => ({
      query: req.query,
      queryTokens: [req.query],
      items: returnHuge
        ? Array.from({ length: 10 }, (_, idx) => ({
            sessionId: `s-huge-${idx}`,
            title: `Huge ${idx}`,
            workspaceId: 'ws-a',
            workspaceTitle: 'Alpha',
            cwd: '/ws/a',
            origin: null,
            parentSessionId: null,
            live: false,
            persisted: true,
            createdAt: 1000,
            matchCount: 3,
            bestMatch: makeHit(1, longSnippet),
            matches: [
              makeHit(1, longSnippet),
              makeHit(2, longSnippet),
              makeHit(3, longSnippet),
            ],
          }))
        : [
            {
              sessionId: 'sa',
              title: 'Current Session',
              workspaceId: 'ws-a',
              workspaceTitle: 'Alpha',
              cwd: '/ws/a',
              origin: null,
              parentSessionId: null,
              live: true,
              persisted: false,
              createdAt: 1000,
              matchCount: 2,
              bestMatch: {
                sessionId: 'sa',
                seq: 8,
                type: 'user/message',
                time: 800,
                surface: 'current',
                snippet: 'alpha current turn match',
                matchField: 'body',
              },
              matches: [
                {
                  sessionId: 'sa',
                  seq: 8,
                  type: 'user/message',
                  time: 800,
                  surface: 'current',
                  snippet: 'alpha current turn match',
                  matchField: 'body',
                },
              ],
            },
            {
              sessionId: 'sb',
              title: 'Other Session',
              workspaceId: 'ws-a',
              workspaceTitle: 'Alpha',
              cwd: '/ws/a',
              origin: null,
              parentSessionId: null,
              live: false,
              persisted: true,
              createdAt: 900,
              matchCount: 5,
              bestMatch: makeHit(10, 'alpha first'),
              matches: [
                makeHit(10, 'alpha first'),
                makeHit(7, 'alpha second'),
                makeHit(3, 'alpha third'),
              ],
            },
          ],
      nextCursor: returnHuge ? 'cur-next' : null,
      totalMatchedSessions: returnHuge ? 10 : 2,
      enabledWorkspaceCount: 1,
      tookMs: 1,
    }),
  })
  await h.manager.updatePolicy({ global: { toolsEnabled: true } })
  const searchTool = h.manager.registry.get('session_search', agentA)!
  const props = (
    searchTool.parameters as {
      properties: Record<string, { description?: string }>
    }
  ).properties
  assert.equal('include_current_session' in props, false)
  assert.equal('matches_per_session' in props, true)
  const eventTypesDesc = props.event_types?.description ?? ''
  for (const tName of [
    'user/message',
    'assistant/message',
    'tool/call',
    'tool/result',
    'todo/write',
    'turn/end',
  ]) {
    assert.ok(
      eventTypesDesc.includes(tName),
      `missing ${tName} in event_types description`,
    )
  }

  // Always excludes current session (sa), forwards limit+1 and default matchesPerSession=3.
  const out = (await searchTool.execute(
    { query: 'alpha', limit: 5 },
    toolExec(agentA),
  )) as string
  assert.equal(h.getLastSearchRequest()?.limit, 6)
  assert.equal(
    h.getLastSearchRequest()?.matchesPerSession,
    DEFAULT_TOOL_MATCHES_PER_SESSION,
  )
  assert.doesNotMatch(out, /Session sa/)
  assert.match(out, /Session sb/)
  assert.match(out, /Matches \(3 of 5\):/)
  assert.match(out, /alpha first/)
  assert.match(out, /alpha second/)
  assert.match(out, /alpha third/)

  // Out-of-range matches_per_session is rejected instead of silently clamped.
  await assert.rejects(
    () =>
      searchTool.execute(
        { query: 'alpha', matches_per_session: 99 },
        toolExec(agentA),
      ),
    /matches_per_session must be an integer between 1 and 10/,
  )

  // Huge output is capped at MAX_TOOL_SEARCH_OUTPUT_BYTES (24 KiB).
  returnHuge = true
  const hugeOut = (await searchTool.execute(
    { query: 'alpha', limit: 10, matches_per_session: 3 },
    toolExec(agentA),
  )) as string
  assert.ok(Buffer.byteLength(hugeOut, 'utf8') <= MAX_TOOL_SEARCH_OUTPUT_BYTES)
  assert.match(hugeOut, /truncated at 24 KiB limit/)
  assert.match(hugeOut, /Next cursor: cur-next/)
})

test('current-session-only mode exposes only 3 tools, blocks other sessions, and keeps compaction reminder', async (t: TestContext) => {
  const sessionA = makeSession('sa', '/ws/a', [
    {
      seq: 1,
      type: 'user/message',
      time: 100,
      data: { text: 'remember needle token' },
    },
    {
      seq: 2,
      type: 'user/message',
      time: 200,
      data: { text: 'summary' },
      surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 },
    },
    { seq: 3, type: 'turn/start', time: 300, data: {} },
    {
      seq: 4,
      type: 'user/message',
      time: 400,
      data: { text: 'needle in active turn' },
    },
  ])
  const agentA: MockAgent = { session: sessionA }
  const h = createHarness(t, {
    workspaces: [
      {
        id: 'ws-a',
        title: 'Alpha',
        mainDirectory: '',
        sessionIds: ['sa', 'sb'],
      },
    ],
    enabledWorkspaceIds: [],
    agents: [agentA],
    onTraceEvent: ({ sessionId, seq }) => ({
      target: { seq, type: 'user/message', surface: 'shadowed', time: 100 },
      replacedBy: 2,
      replacementChain: [2],
      replacedEventSeqs: [],
      sourceEventSeqs: [],
      derivedEventSeqs: [],
      session: { id: sessionId },
    }),
    onReadEvent: ({ sessionId, seq }) => ({
      session: { id: sessionId },
      target: {
        seq,
        type: 'user/message',
        time: 100,
        data: { text: 'remember needle token' },
      },
      events: [],
    }),
  })
  await h.manager.updatePolicy({
    global: {
      toolsEnabled: true,
      onlyIndexedWorkspaces: true,
      allowCurrentSessionSearch: true,
    },
  })

  const reg = h.getIncludedRegistry()!
  assert.deepEqual(
    reg
      .getAll(agentA)
      .map((tool) => tool.name)
      .sort(),
    [...CURRENT_SESSION_TOOL_NAMES].sort(),
  )
  assert.equal(reg.get('session_search', agentA), undefined)
  assert.equal(reg.get('session_trace', agentA), undefined)
  assert.equal(reg.get(CROSS_WORKSPACE_TOOL_NAME, agentA), undefined)

  const exposure = h.manager.getExposureSnapshot()
  assert.equal(exposure.activeAgentCount, 1)
  assert.equal(exposure.baseVisibleCount, 0)
  assert.equal(exposure.currentSessionOnlyCount, 1)
  assert.equal(exposure.crossWorkspaceVisibleCount, 0)
  assert.equal(exposure.hiddenCount, 0)

  const prompt = h.getPromptText({ session: sessionA, scope: agentA })!
  assert.match(prompt, /session_event_search/)
  assert.match(prompt, /session_event_trace/)
  assert.match(prompt, /session_event_read/)
  assert.match(prompt, /compaction/i)
  assert.doesNotMatch(prompt, /\bsession_search\b/)
  assert.doesNotMatch(prompt, /\bsession_trace\b/)
  assert.doesNotMatch(prompt, /cross_workspace_session_search/)

  // Self calls succeed and strictly respect seq < currentTurnStartSeq (3).
  const evSearch = h.manager.registry.get('session_event_search', agentA)!
  const selfSearch = (await evSearch.execute(
    { query: 'needle' },
    toolExec(agentA),
  )) as string
  assert.match(selfSearch, /seq 1/)
  assert.doesNotMatch(selfSearch, /seq 4/)

  const evTrace = h.manager.registry.get('session_event_trace', agentA)!
  const selfTrace = (await evTrace.execute(
    { seq: 1 },
    toolExec(agentA),
  )) as string
  assert.match(selfTrace, /Replaced by: 2/)
  const blockedTrace = JSON.parse(
    (await evTrace.execute({ seq: 4 }, toolExec(agentA))) as string,
  ) as { ok: boolean; reason: string }
  assert.equal(blockedTrace.reason, 'current_turn_restricted')

  const evRead = h.manager.registry.get('session_event_read', agentA)!
  const selfRead = (await evRead.execute(
    { seq: 1 },
    toolExec(agentA),
  )) as string
  assert.match(selfRead, /remember needle token/)
  const blockedRead = JSON.parse(
    (await evRead.execute({ seq: 3 }, toolExec(agentA))) as string,
  ) as { ok: boolean; reason: string }
  assert.equal(blockedRead.reason, 'current_turn_restricted')

  // Other session calls are rejected with current_session_only.
  for (const [tool, args] of [
    [evSearch, { session_id: 'sb', query: 'needle' }],
    [evTrace, { session_id: 'sb', seq: 1 }],
    [evRead, { session_id: 'sb', seq: 1 }],
  ] as const) {
    const res = JSON.parse(
      (await tool.execute(args, toolExec(agentA))) as string,
    ) as {
      ok: boolean
      reason: string
      sessionId: string
      hint: string
    }
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'current_session_only')
    assert.equal(res.sessionId, 'sb')
    assert.equal(res.hint, CURRENT_SESSION_ONLY_HINT)
  }
})

test('searchInMemoryEvents strictly ranks non-compaction events before compaction summaries', async (t: TestContext) => {
  const sessionA = makeSession('sa', '/ws/a', [
    {
      seq: 1,
      type: 'user/message',
      time: 100,
      data: { text: 'topic original early' },
    },
    {
      seq: 2,
      type: 'assistant/message',
      time: 200,
      data: { text: 'topic original late' },
    },
    {
      seq: 3,
      type: 'compaction/summary',
      time: 300,
      data: { text: 'topic summary event' },
    },
    {
      seq: 4,
      type: 'user/message',
      time: 400,
      data: { text: 'topic replace summary' },
      surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 },
    },
    {
      seq: 5,
      type: 'user/message',
      time: 500,
      data: { text: 'topic checkpoint', isCompactionCheckpoint: true },
    },
    {
      seq: 6,
      type: 'user/message',
      time: 600,
      data: { text: 'topic source string', source: 'compaction' },
    },
    {
      seq: 7,
      type: 'user/message',
      time: 700,
      data: { text: 'topic source object', source: { kind: 'compaction' } },
    },
    {
      seq: 8,
      type: 'user/message',
      time: 800,
      data: { text: '<compacted-summary>topic tag</compacted-summary>' },
    },
    { seq: 9, type: 'turn/start', time: 900, data: {} },
  ])
  const agentA: MockAgent = { session: sessionA }
  const h = createHarness(t, {
    workspaces: [
      { id: 'ws-a', title: 'Alpha', mainDirectory: '', sessionIds: ['sa'] },
    ],
    enabledWorkspaceIds: [],
    agents: [agentA],
  })
  await h.manager.updatePolicy({ global: { toolsEnabled: true } })
  const evSearch = h.manager.registry.get('session_event_search', agentA)!
  const out = (await evSearch.execute(
    { query: 'topic', seq_from: 1, seq_to: 8, limit: 10 },
    toolExec(agentA),
  )) as string
  const seqOrder = [...out.matchAll(/seq (\d+) \|/g)].map((m) => Number(m[1]))
  assert.deepEqual(seqOrder, [2, 1, 8, 7, 6, 5, 4, 3])
})

test('agent/created { agent, source } exposes base tools for PTC enumeration and agent/disposed { agent } clears visibility', async (t: TestContext) => {
  const sessionA = makeSession('sa', '/ws/a')
  const agentA: MockAgent = { session: sessionA }
  const h = createHarness(t, {
    workspaces: [
      { id: 'ws-a', title: 'Alpha', mainDirectory: '', sessionIds: ['sa'] },
    ],
    enabledWorkspaceIds: ['ws-a'],
  })
  await h.manager.updatePolicy({ global: { toolsEnabled: true } })
  const reg = h.getIncludedRegistry()!
  assert.ok(reg)
  assert.equal(h.manager.getExposureSnapshot().activeAgentCount, 0)
  assert.deepEqual(h.manager.registry.getVisibleNames(agentA), [])

  // Real DSH payload: { agent, source: 'startup' } (not the bare Agent).
  h.emit('agent/created', { agent: agentA, source: 'startup' })
  assert.equal(h.manager.getExposureSnapshot().activeAgentCount, 1)
  assert.deepEqual(
    h.manager.registry.getVisibleNames(agentA).slice().sort(),
    [...BASE_TOOL_NAMES].sort(),
  )
  // Simulate PTC bindings(toolStep.agent) / ToolStep.capture(tools, agent).
  assert.deepEqual(
    reg
      .getAll(agentA)
      .map((tool) => tool.name)
      .sort(),
    [...BASE_TOOL_NAMES].sort(),
  )

  // Real DSH payload: { agent } clears activeAgents + registry binding.
  h.emit('agent/disposed', toolExec(agentA))
  assert.equal(h.manager.getExposureSnapshot().activeAgentCount, 0)
  assert.deepEqual(h.manager.registry.getVisibleNames(agentA), [])
})

test('missing agent scope self-heals on first scoped query and hides when the global switch turns off', async (t: TestContext) => {
  const sessionA = makeSession('sa', '/ws/a')
  const agentA: MockAgent = { session: sessionA }
  const h = createHarness(t, {
    workspaces: [
      { id: 'ws-a', title: 'Alpha', mainDirectory: '', sessionIds: ['sa'] },
    ],
    enabledWorkspaceIds: ['ws-a'],
  })
  await h.manager.updatePolicy({ global: { toolsEnabled: true } })
  const reg = h.getIncludedRegistry()!
  assert.ok(reg)
  // Never announced via agent/created and absent from agents.list.
  assert.equal(h.manager.getExposureSnapshot().activeAgentCount, 0)

  assert.ok(reg.get('session_search', agentA))
  assert.deepEqual(
    reg
      .getAll(agentA)
      .map((tool) => tool.name)
      .sort(),
    [...BASE_TOOL_NAMES].sort(),
  )
  assert.equal(h.manager.getExposureSnapshot().activeAgentCount, 1)

  await h.manager.updatePolicy({ global: { toolsEnabled: false } })
  assert.equal(reg.get('session_search', agentA), undefined)
  assert.deepEqual(reg.getAll(agentA), [])
  assert.deepEqual(h.manager.registry.getVisibleNames(agentA), [])
})

test('tools.include failure warns and suppresses the prompt section to avoid split visibility', async (t: TestContext) => {
  const sessionA = makeSession('sa', '/ws/a')
  const agentA: MockAgent = { session: sessionA }
  const h = createHarness(t, {
    workspaces: [
      { id: 'ws-a', title: 'Alpha', mainDirectory: '', sessionIds: ['sa'] },
    ],
    enabledWorkspaceIds: ['ws-a'],
    agents: [agentA],
    toolsIncludeError: new Error('tool "session_search" is already registered'),
  })
  await h.manager.updatePolicy({ global: { toolsEnabled: true } })
  assert.equal(h.getIncludedRegistry(), undefined)
  assert.equal(h.getPromptText({ session: sessionA, scope: agentA }), '')
  assert.ok(
    h.getWarnings().some((message) => message.includes('session_search')),
  )
  assert.equal(h.manager.registry.getAll(agentA).length, BASE_TOOL_NAMES.length)
})

test('self session_event_search engine path forwards seq bounds and preserves shadowed surface', async (t: TestContext) => {
  const sessionA = makeSession('sa', '/ws/a', [
    {
      seq: 0,
      type: 'user/message',
      time: 100,
      surfaceOp: 'append',
      data: {
        role: 'user',
        id: 'u-0',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'needle early shadowed' }],
      },
    },
    {
      seq: 1,
      type: 'assistant/message',
      time: 200,
      surfaceOp: 'append',
      data: {
        turn: 0,
        step: 0,
        message: {
          role: 'assistant',
          id: 'a-1',
          content: [{ type: 'text', text: 'needle early reply' }],
        },
        stream: [],
      },
    },
    {
      seq: 2,
      type: 'user/message',
      time: 300,
      surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 },
      sourceEventSeqs: [0, 1],
      data: {
        role: 'user',
        id: 'u-2',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'needle compaction summary' }],
      },
    },
    {
      seq: 3,
      type: 'user/message',
      time: 400,
      surfaceOp: 'append',
      data: {
        role: 'user',
        id: 'u-3',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'needle current turn blocked' }],
      },
    },
  ])
  const agentA: MockAgent = { session: sessionA }
  const engineCalls: Array<{
    req: AdvancedSearchEventsRequest
    options?: {
      skipWorkspaceEnabledCheck?: boolean
      maxSeqExclusive?: number
      signal?: AbortSignal
    }
  }> = []
  const h = createHarness(t, {
    workspaces: [
      { id: 'ws-a', title: 'Alpha', mainDirectory: '', sessionIds: ['sa'] },
    ],
    enabledWorkspaceIds: [],
    agents: [agentA],
    turnBoundaries: new Map([['sa', { openTurnStartSeq: 3 }]]),
    onSearchSessionEventsForTool: (req, options) => {
      engineCalls.push({ req, options })
      const docs = buildSessionEventSearchDocuments(
        SessionId('sa'),
        sessionA.events as unknown as SessionEvent[],
      )
      const matched = docs
        .filter((doc) => {
          if (!doc.text.toLowerCase().includes(req.query.toLowerCase())) {
            return false
          }
          if (req.seqFrom !== undefined && Number(doc.seq) < req.seqFrom) {
            return false
          }
          if (req.seqTo !== undefined && Number(doc.seq) > req.seqTo) {
            return false
          }
          if (
            req.surfaces !== undefined &&
            !req.surfaces.includes(doc.surface)
          ) {
            return false
          }
          if (
            options?.maxSeqExclusive !== undefined &&
            Number(doc.seq) >= options.maxSeqExclusive
          ) {
            return false
          }
          return true
        })
        .sort((a, b) => Number(b.seq) - Number(a.seq))
      return {
        sessionId: 'sa',
        title: 'Alpha',
        query: req.query,
        queryTokens: [req.query],
        items: matched.slice(0, req.limit ?? 10).map((doc) => ({
          sessionId: 'sa',
          seq: Number(doc.seq),
          type: doc.type,
          time: doc.time,
          surface: doc.surface,
          snippet: doc.text,
          matchField: 'body' as const,
        })),
        nextCursor: null,
        totalMatchedEvents: matched.length,
        tookMs: 1,
      }
    },
  })
  await h.manager.updatePolicy({ global: { toolsEnabled: true } })
  const eventSearch = h.manager.registry.get('session_event_search', agentA)!

  const shadowed = (await eventSearch.execute(
    { query: 'needle', surfaces: ['shadowed'], seq_to: 2 },
    toolExec(agentA),
  )) as string
  assert.match(shadowed, /seq 0 \| user\/message \| shadowed/)
  assert.match(shadowed, /seq 1 \| assistant\/message \| shadowed/)
  assert.doesNotMatch(shadowed, /seq 2 \|/)
  assert.doesNotMatch(shadowed, /seq 3 \|/)
  assert.match(shadowed, /Event search results \(2 of 2\)/)
  assert.equal(engineCalls.length, 1)
  assert.equal(engineCalls[0]!.req.seqFrom, undefined)
  assert.equal(engineCalls[0]!.req.seqTo, 2)
  assert.deepEqual(engineCalls[0]!.req.surfaces, ['shadowed'])
  assert.equal(engineCalls[0]!.options?.skipWorkspaceEnabledCheck, true)
  assert.equal(engineCalls[0]!.options?.maxSeqExclusive, 3)

  const current = (await eventSearch.execute(
    { query: 'needle', surfaces: ['current'], seq_to: 2 },
    toolExec(agentA),
  )) as string
  assert.match(current, /seq 2 \| user\/message \| current/)
  assert.doesNotMatch(current, /seq 0 \|/)
  assert.doesNotMatch(current, /seq 1 \|/)
  assert.doesNotMatch(current, /seq 3 \|/)
  assert.match(current, /Event search results \(1 of 1\)/)

  const unbounded = (await eventSearch.execute(
    { query: 'needle' },
    toolExec(agentA),
  )) as string
  assert.match(unbounded, /seq 0 \| user\/message \| shadowed/)
  assert.match(unbounded, /seq 1 \| assistant\/message \| shadowed/)
  assert.match(unbounded, /seq 2 \| user\/message \| current/)
  assert.doesNotMatch(unbounded, /seq 3 \|/)
  assert.equal(engineCalls.length, 3)
  assert.equal(engineCalls[2]!.req.seqTo, undefined)
  assert.equal(engineCalls[2]!.options?.maxSeqExclusive, 3)

  const ranged = (await eventSearch.execute(
    {
      query: 'needle',
      surfaces: ['shadowed'],
      seq_from: 1,
      seq_to: 2,
    },
    toolExec(agentA),
  )) as string
  assert.match(ranged, /seq 1 \| assistant\/message \| shadowed/)
  assert.doesNotMatch(ranged, /seq 0 \|/)
  assert.equal(engineCalls.length, 4)
  assert.equal(engineCalls[3]!.req.seqFrom, 1)
  assert.equal(engineCalls[3]!.req.seqTo, 2)
})

test('self session_event_search fallback recognizes DSH replace ranges and keeps log-only events log-only', async (t: TestContext) => {
  const sessionA = makeSession('sa', '/ws/a', [
    {
      seq: 0,
      type: 'user/message',
      time: 100,
      data: { text: 'needle early user' },
    },
    {
      seq: 1,
      type: 'tool/call',
      time: 200,
      data: { name: 'needle_tool', input: { arg: 'needle' } },
    },
    {
      seq: 2,
      type: 'assistant/message',
      time: 300,
      data: { text: 'needle early reply' },
    },
    {
      seq: 3,
      type: 'user/message',
      time: 400,
      data: { text: 'needle compaction summary' },
      surfaceOp: { op: 'replace', startSeq: 0, endSeq: 2 },
    },
    {
      seq: 4,
      type: 'developer/message',
      time: 500,
      data: { text: 'needle developer note' },
    },
    {
      seq: 5,
      type: 'user/message',
      time: 600,
      data: { text: 'needle later current' },
    },
  ])
  const agentA: MockAgent = { session: sessionA }
  const h = createHarness(t, {
    workspaces: [
      { id: 'ws-a', title: 'Alpha', mainDirectory: '', sessionIds: ['sa'] },
    ],
    enabledWorkspaceIds: [],
    agents: [agentA],
  })
  await h.manager.updatePolicy({ global: { toolsEnabled: true } })
  const eventSearch = h.manager.registry.get('session_event_search', agentA)!

  const shadowed = (await eventSearch.execute(
    { query: 'needle', surfaces: ['shadowed'], seq_from: 0, seq_to: 3 },
    toolExec(agentA),
  )) as string
  assert.match(shadowed, /seq 0 \| user\/message \| shadowed/)
  assert.match(shadowed, /seq 2 \| assistant\/message \| shadowed/)
  assert.doesNotMatch(shadowed, /seq 1 \|/)
  assert.doesNotMatch(shadowed, /seq 3 \|/)
  assert.match(shadowed, /Event search results \(2 of 2\)/)

  const unboundedShadowed = (await eventSearch.execute(
    { query: 'needle', surfaces: ['shadowed'] },
    toolExec(agentA),
  )) as string
  assert.match(unboundedShadowed, /seq 0 \| user\/message \| shadowed/)
  assert.match(unboundedShadowed, /seq 2 \| assistant\/message \| shadowed/)
  assert.match(unboundedShadowed, /Event search results \(2 of 2\)/)

  const current = (await eventSearch.execute(
    { query: 'needle', surfaces: ['current'], seq_from: 0, seq_to: 4 },
    toolExec(agentA),
  )) as string
  assert.match(current, /seq 3 \| user\/message \| current/)
  assert.match(current, /seq 4 \| developer\/message \| current/)
  assert.doesNotMatch(current, /seq 0 \|/)
  assert.doesNotMatch(current, /seq 1 \|/)
  assert.doesNotMatch(current, /seq 2 \|/)
  assert.match(current, /Event search results \(2 of 2\)/)

  const all = (await eventSearch.execute(
    { query: 'needle', seq_from: 0, seq_to: 3 },
    toolExec(agentA),
  )) as string
  assert.match(all, /seq 0 \| user\/message \| shadowed/)
  assert.match(all, /seq 1 \| tool\/call \| log-only/)
  assert.match(all, /seq 2 \| assistant\/message \| shadowed/)
  assert.match(all, /seq 3 \| user\/message \| current/)
  assert.match(all, /Event search results \(4 of 4\)/)

  const logOnly = (await eventSearch.execute(
    { query: 'needle', surfaces: ['log-only'], seq_from: 0, seq_to: 3 },
    toolExec(agentA),
  )) as string
  assert.match(logOnly, /seq 1 \| tool\/call \| log-only/)
  assert.doesNotMatch(logOnly, /seq 0 \|/)
  assert.doesNotMatch(logOnly, /seq 2 \|/)
  assert.doesNotMatch(logOnly, /seq 3 \|/)
  assert.match(logOnly, /Event search results \(1 of 1\)/)
})

test('session_event_search forwards seq_from/seq_to to engine for other sessions', async (t: TestContext) => {
  const sessionA = makeSession('sa', '/ws/a')
  const sessionB = makeSession('sb', '/ws/a')
  const agentA: MockAgent = { session: sessionA }
  const requests: AdvancedSearchEventsRequest[] = []
  const h = createHarness(t, {
    workspaces: [
      {
        id: 'ws-a',
        title: 'Alpha',
        mainDirectory: '',
        sessionIds: ['sa', 'sb'],
      },
    ],
    enabledWorkspaceIds: ['ws-a'],
    agents: [agentA],
    sessions: [sessionA, sessionB],
    onSearchSessionEventsAdvanced: (req) => {
      requests.push(req)
      const forwarded = req.seqFrom === 3 && req.seqTo === 5
      return {
        sessionId: req.sessionId,
        title: 'Beta',
        query: req.query,
        queryTokens: [req.query],
        items: [
          {
            sessionId: req.sessionId,
            seq: forwarded ? 4 : 2,
            type: 'user/message',
            time: forwarded ? 400 : 200,
            surface: 'current' as const,
            snippet: forwarded ? 'forwarded needle' : 'wrong page needle',
            matchField: 'body' as const,
          },
        ],
        nextCursor: null,
        totalMatchedEvents: 7,
        tookMs: 1,
      }
    },
  })
  await h.manager.updatePolicy({ global: { toolsEnabled: true } })
  const eventSearch = h.manager.registry.get('session_event_search', agentA)!

  const out = (await eventSearch.execute(
    {
      session_id: 'sb',
      query: 'needle',
      seq_from: 3,
      seq_to: 5,
      limit: 10,
    },
    toolExec(agentA),
  )) as string
  assert.match(out, /seq 4 \| user\/message \| current/)
  assert.match(out, /forwarded needle/)
  assert.match(out, /Event search results \(1 of 7\)/)
  assert.equal(requests.length, 1)
  assert.equal(requests[0]!.seqFrom, 3)
  assert.equal(requests[0]!.seqTo, 5)
})

test('session_event_search fallback supports OR and -exclude queries', async (t: TestContext) => {
  const sessionA = makeSession('sa', '/ws/a', [
    {
      seq: 1,
      type: 'user/message',
      time: 100,
      data: { text: '会话搜索 成功完成' },
    },
    {
      seq: 2,
      type: 'assistant/message',
      time: 200,
      data: { text: '会话搜索 失败 报错' },
    },
    {
      seq: 3,
      type: 'assistant/message',
      time: 300,
      data: { text: '加载 PluginManager 组件' },
    },
    {
      seq: 4,
      type: 'assistant/message',
      time: 400,
      data: { text: '调用 zsearch 工具' },
    },
    {
      seq: 5,
      type: 'turn/end',
      time: 500,
      data: { turn: 1 },
    },
  ])
  const agentA: MockAgent = { session: sessionA }
  const h = createHarness(t, {
    workspaces: [
      { id: 'ws-a', title: 'A', mainDirectory: '', sessionIds: ['sa'] },
    ],
    enabledWorkspaceIds: [],
    agents: [agentA],
    sessions: [sessionA],
  })
  await h.manager.updatePolicy({ global: { toolsEnabled: true } })
  const evTool = h.manager.registry.get('session_event_search', agentA)!

  const orCjk = (await evTool.execute(
    { query: '会话搜索 OR 失败' },
    toolExec(agentA),
  )) as string
  assert.match(orCjk, /seq 1 /)
  assert.match(orCjk, /seq 2 /)
  assert.doesNotMatch(orCjk, /seq 3 /)

  const orAscii = (await evTool.execute(
    { query: 'PluginManager OR zsearch' },
    toolExec(agentA),
  )) as string
  assert.match(orAscii, /seq 3 /)
  assert.match(orAscii, /seq 4 /)
  assert.doesNotMatch(orAscii, /seq 1 /)

  const excl = (await evTool.execute(
    { query: '会话搜索 -失败' },
    toolExec(agentA),
  )) as string
  assert.match(excl, /seq 1 /)
  assert.doesNotMatch(excl, /seq 2 /)

  await assert.rejects(
    () => evTool.execute({ query: '-失败' }, toolExec(agentA)),
    /positive/i,
  )
})

test('session_search and cross_workspace_session_search forward OR/-exclude and classify skipped workspace_ids in text format', async (t: TestContext) => {
  const sessionA = makeSession('sa', '/ws/a', [])
  const agentA: MockAgent = { session: sessionA }
  const h = createHarness(t, {
    workspaces: [
      { id: 'ws-a', title: 'Alpha', mainDirectory: '', sessionIds: ['sa'] },
      { id: 'ws-b', title: 'Beta', mainDirectory: '', sessionIds: [] },
      { id: 'ws-c', title: 'Gamma', mainDirectory: '', sessionIds: [] },
      { id: 'ws-unidx', title: 'Unindexed', mainDirectory: '', sessionIds: [] },
    ],
    enabledWorkspaceIds: ['ws-a', 'ws-b', 'ws-c'],
    agents: [agentA],
    sessions: [sessionA],
    onSearchSessions: () => ({
      items: [
        {
          sessionId: 'sb',
          workspaceId: 'ws-b',
          workspaceTitle: 'Beta',
          title: 'Beta Session',
          bestMatch: {
            sessionId: 'sb',
            seq: 1,
            type: 'user/message',
            time: 100,
            surface: 'current',
            snippet: 'PluginManager loaded',
            matchField: 'body',
          },
          matchCount: 1,
          score: 5,
        },
      ],
      nextCursor: null,
    }),
  })
  await h.manager.updatePolicy({
    global: { toolsEnabled: true, allowCrossWorkspaceByDefault: true },
    workspace: { workspaceId: 'ws-c', allowCrossWorkspaceRead: false },
  })

  const searchTool = h.manager.registry.get('session_search', agentA)!
  await searchTool.execute({ query: '会话搜索 -失败' }, toolExec(agentA))
  assert.equal(h.getLastSearchRequest()?.query, '会话搜索 -失败')

  const crossTool = h.manager.registry.get(CROSS_WORKSPACE_TOOL_NAME, agentA)!

  // All invalid workspace_ids -> consistent plain text with exact per-ID reasons.
  const allSkipped = (await crossTool.execute(
    {
      query: 'PluginManager OR zsearch',
      workspace_ids: ['ws-a', 'ws-missing', 'ws-unidx', 'ws-c', 'ws-a'],
    },
    toolExec(agentA),
  )) as string
  assert.ok(allSkipped.startsWith('No matching sessions found.\n'))
  assert.match(
    allSkipped,
    /Skipped workspace_ids: ws-a \(current workspace; use session_search instead\), ws-missing \(workspace not found\), ws-unidx \(workspace not indexed\), ws-c \(cross-workspace reading disabled\)\./,
  )

  // Mixed valid + invalid workspace_ids -> executes on valid ws-b and appends note.
  const partial = (await crossTool.execute(
    {
      query: 'PluginManager OR zsearch',
      workspace_ids: ['ws-a', 'ws-b', 'ws-missing'],
    },
    toolExec(agentA),
  )) as string
  assert.deepEqual(h.getLastSearchRequest()?.workspaceIds, ['ws-b'])
  assert.equal(h.getLastSearchRequest()?.query, 'PluginManager OR zsearch')
  assert.match(partial, /Session sb — Beta Session/)
  assert.match(
    partial,
    /Note: skipped workspace_ids: ws-a \(current workspace; use session_search instead\), ws-missing \(workspace not found\)\./,
  )

  // Empty readable set with no workspace_ids -> plain text note.
  await h.manager.updatePolicy({
    global: { toolsEnabled: true, allowCrossWorkspaceByDefault: false },
    workspace: { workspaceId: 'ws-b', allowCrossWorkspaceRead: false },
  })
  const crossDisabledWs = h.manager.registry.get(
    CROSS_WORKSPACE_TOOL_NAME,
    agentA,
  )
  assert.equal(crossDisabledWs, undefined)
})

test('cross_workspace_session_search returns plain text when no other indexed workspaces exist', async (t: TestContext) => {
  const sessionA = makeSession('sa', '/ws/a', [])
  const agentA: MockAgent = { session: sessionA }
  const h = createHarness(t, {
    workspaces: [
      { id: 'ws-a', title: 'Alpha', mainDirectory: '', sessionIds: ['sa'] },
    ],
    enabledWorkspaceIds: ['ws-a'],
    agents: [agentA],
    sessions: [sessionA],
  })
  await h.manager.updatePolicy({
    global: { toolsEnabled: true, allowCrossWorkspaceByDefault: true },
  })
  await h.manager.setSessionPolicy('sa', { crossWorkspaceMode: 'enabled' })
  const crossTool = h.manager.registry.get(CROSS_WORKSPACE_TOOL_NAME, agentA)!
  const emptyOut = (await crossTool.execute(
    { query: 'alpha' },
    toolExec(agentA),
  )) as string
  assert.equal(
    emptyOut,
    'No matching sessions found.\nNote: no other indexed workspaces are currently available for cross-workspace reading.',
  )
  const skippedSelf = (await crossTool.execute(
    { query: 'alpha', workspace_ids: ['ws-a'] },
    toolExec(agentA),
  )) as string
  assert.match(
    skippedSelf,
    /ws-a \(current workspace; use session_search instead\)/,
  )
  assert.match(
    skippedSelf,
    /Note: no other indexed workspaces are currently available for cross-workspace reading\./,
  )
})

test('tool integer parameters reject out-of-range and non-integer values', async (t: TestContext) => {
  const sessionA = makeSession('sa', '/ws/a', [
    { seq: 1, type: 'user/message', time: 100, data: { text: 'hello' } },
    { seq: 2, type: 'turn/end', time: 200, data: { turn: 1 } },
  ])
  const agentA: MockAgent = { session: sessionA }
  const h = createHarness(t, {
    workspaces: [
      { id: 'ws-a', title: 'Alpha', mainDirectory: '', sessionIds: ['sa'] },
      { id: 'ws-b', title: 'Beta', mainDirectory: '', sessionIds: [] },
    ],
    enabledWorkspaceIds: ['ws-a', 'ws-b'],
    agents: [agentA],
    sessions: [sessionA],
  })
  await h.manager.updatePolicy({
    global: { toolsEnabled: true, allowCrossWorkspaceByDefault: true },
  })

  const searchTool = h.manager.registry.get('session_search', agentA)!
  const evTool = h.manager.registry.get('session_event_search', agentA)!
  const traceTool = h.manager.registry.get('session_trace', agentA)!
  const readTool = h.manager.registry.get('session_event_read', agentA)!
  const crossTool = h.manager.registry.get(CROSS_WORKSPACE_TOOL_NAME, agentA)!

  await assert.rejects(
    () => searchTool.execute({ query: 'hello', limit: 0 }, toolExec(agentA)),
    /limit must be an integer between 1 and 20/,
  )
  await assert.rejects(
    () => searchTool.execute({ query: 'hello', limit: 21 }, toolExec(agentA)),
    /limit must be an integer between 1 and 20/,
  )
  await assert.rejects(
    () => searchTool.execute({ query: 'hello', limit: 1.5 }, toolExec(agentA)),
    /limit must be an integer between 1 and 20/,
  )
  await assert.rejects(
    () =>
      searchTool.execute(
        { query: 'hello', matches_per_session: 0 },
        toolExec(agentA),
      ),
    /matches_per_session must be an integer between 1 and 10/,
  )
  await assert.rejects(
    () => evTool.execute({ query: 'hello', limit: 0 }, toolExec(agentA)),
    /limit must be an integer between 1 and 20/,
  )
  await assert.rejects(
    () => evTool.execute({ query: 'hello', seq_from: -1 }, toolExec(agentA)),
    /seq_from must be a non-negative integer/,
  )
  await assert.rejects(
    () => evTool.execute({ query: 'hello', seq_to: -1 }, toolExec(agentA)),
    /seq_to must be a non-negative integer/,
  )
  await assert.rejects(
    () => evTool.execute({ query: 'hello', seq_from: 1.5 }, toolExec(agentA)),
    /seq_from must be a non-negative integer/,
  )
  await assert.rejects(
    () => traceTool.execute({ max_depth: 0 }, toolExec(agentA)),
    /max_depth must be an integer between 1 and 5/,
  )
  await assert.rejects(
    () => traceTool.execute({ max_depth: 6 }, toolExec(agentA)),
    /max_depth must be an integer between 1 and 5/,
  )
  await assert.rejects(
    () => readTool.execute({ seq: 1, before: -1 }, toolExec(agentA)),
    /before must be an integer between 0 and 20/,
  )
  await assert.rejects(
    () => readTool.execute({ seq: 1, after: 21 }, toolExec(agentA)),
    /after must be an integer between 0 and 20/,
  )
  await assert.rejects(
    () => crossTool.execute({ query: 'hello', limit: 0 }, toolExec(agentA)),
    /limit must be an integer between 1 and 20/,
  )
  await assert.rejects(
    () =>
      crossTool.execute(
        { query: 'hello', matches_per_session: 0 },
        toolExec(agentA),
      ),
    /matches_per_session must be an integer between 1 and 10/,
  )
})
