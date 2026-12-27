import assert from 'node:assert/strict'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'
import {
  SESSION_FORMAT_VERSION,
  SessionId,
  SessionLogOffset,
  SessionSeq,
  type Session,
  type SessionEvent,
  type SessionHeader,
} from '@deepseek-ai/dsh-session'
import {
  SessionPersistenceNotFoundError,
  SessionPersistenceRevision,
  type SessionHandle,
  type SessionPersistenceSnapshot,
} from '@deepseek-ai/dsh-session-persistence'
import { SessionQueryError } from '@deepseek-ai/dsh-session-query'
import type { DomainSpec } from '@deepseek-ai/dsh-storage-domain'
import { UNGROUPED_WORKSPACE_ID } from '../src/types.ts'
import {
  WORKSPACE_SEARCH_ENGINE_TAG,
  WorkspaceSessionQueryEngine,
  default as DefaultQueryPlugin,
  getWorkspaceSearchController,
  name as queryPluginName,
  type WorkspaceQueryEngineConfig,
} from '../src/query.ts'
import {
  TaskNotFoundError,
  WorkspaceIndexDisabledError,
  WorkspaceNotFoundError,
} from '../src/server/errors.ts'

function makeHeader(
  id: string,
  extra: Partial<SessionHeader> = {},
): SessionHeader {
  return {
    version: SESSION_FORMAT_VERSION,
    id: SessionId(id),
    createdAt: 1000,
    isSeeded: false,
    ...extra,
  }
}

function userMsg(
  seq: number,
  time: number,
  text: string,
  surfaceOp: 'append' | 'replace' = 'append',
): SessionEvent {
  return {
    seq: SessionSeq(seq),
    time,
    type: 'user/message',
    surfaceOp,
    data: {
      role: 'user',
      id: `u-${seq}`,
      source: { kind: 'user' },
      content: [{ type: 'text', text }],
    },
  } as unknown as SessionEvent
}

function assistantMsg(
  seq: number,
  time: number,
  text: string,
  surfaceOp: 'append' | 'replace' = 'append',
): SessionEvent {
  return {
    seq: SessionSeq(seq),
    time,
    type: 'assistant/message',
    surfaceOp,
    data: {
      turn: 0,
      step: 0,
      message: {
        role: 'assistant',
        id: `a-${seq}`,
        content: [{ type: 'text', text }],
      },
      stream: [],
    },
  } as unknown as SessionEvent
}

function toolCallEvent(
  seq: number,
  time: number,
  name: string,
  args: string,
): SessionEvent {
  return {
    seq: SessionSeq(seq),
    time,
    type: 'tool/call',
    data: {
      turn: 0,
      step: 0,
      callId: `call-${seq}`,
      name,
      arguments: args,
    },
  } as unknown as SessionEvent
}

function toolResultEvent(
  seq: number,
  time: number,
  callId: string,
  output: string,
): SessionEvent {
  return {
    seq: SessionSeq(seq),
    time,
    type: 'tool/result',
    surfaceOp: 'append',
    data: {
      turn: 0,
      step: 0,
      callId,
      message: {
        role: 'tool',
        id: `t-${seq}`,
        source: { kind: 'tool', callId },
        content: [{ type: 'text', text: output }],
      },
      isError: false,
    },
  } as unknown as SessionEvent
}

function turnEndEvent(seq: number, time: number, turn = 0): SessionEvent {
  return {
    seq: SessionSeq(seq),
    time,
    type: 'turn/end',
    data: { turn, reason: { kind: 'completed' } },
  } as unknown as SessionEvent
}

function compactionEndEvent(
  seq: number,
  time: number,
  startSeq: number,
  endSeq: number,
  summaryText: string,
): SessionEvent {
  return {
    seq: SessionSeq(seq),
    time,
    type: 'user/message',
    surfaceOp: {
      op: 'replace',
      startSeq: SessionSeq(startSeq),
      endSeq: SessionSeq(endSeq),
    },
    sourceEventSeqs: [SessionSeq(startSeq), SessionSeq(endSeq)],
    data: {
      role: 'user',
      id: `c-${seq}`,
      source: { kind: 'user' },
      content: [{ type: 'text', text: summaryText }],
    },
  } as unknown as SessionEvent
}

function titleEvent(seq: number, time: number, title: string): SessionEvent {
  return {
    seq: SessionSeq(seq),
    time,
    type: 'session/title',
    data: {
      title,
      messageSeqs: [],
      source: { kind: 'user' },
    },
  } as SessionEvent
}

interface PersistedEntry {
  header: SessionHeader
  revision: string
  events: SessionEvent[]
}

interface WorkspaceSpec {
  id: string
  title: string
  path: string
  sessionIds?: string[]
}

interface LiveEntry {
  header: SessionHeader
  events: SessionEvent[]
}

interface Harness {
  ctx: Context
  engine: WorkspaceSessionQueryEngine
  persisted: Map<string, PersistedEntry>
  live: Map<string, LiveEntry>
  workspaces: WorkspaceSpec[]
  archived: Set<string>
  domainData: Map<string, Record<string, unknown>>
  listCalls: () => number
  resetListCalls: () => void
  setFailPersistenceList: (fail: boolean) => void
  setFailRegistryList: (fail: boolean) => void
  emitSessionEvent: (sessionId: string, event: SessionEvent) => void
  emitSessionCreated: (sessionId: string) => void
  emitSessionDisposed: (sessionId: string) => void
  emitSessionArchived: (sessionId: string) => void
  emitSessionUnarchiving: (sessionId: string) => void
  emitWorkspaceChanged: () => void
  dispose: () => Promise<void>
}

async function createEngineHarness(
  t: TestContext,
  options: {
    dbPath?: string
    withStorageDomain?: boolean
    withWorkspaceRegistry?: boolean
    withPersistence?: boolean
    engineConfig?: Partial<WorkspaceQueryEngineConfig>
  } = {},
): Promise<Harness> {
  const ctx = new Context()
  const persisted = new Map<string, PersistedEntry>()
  const live = new Map<string, LiveEntry>()
  const workspaces: WorkspaceSpec[] = []
  const archived = new Set<string>()
  const domainData = new Map<string, Record<string, unknown>>()
  let listCallsCount = 0
  let failPersistenceList = false
  let failRegistryList = false

  const makeLiveSession = (id: string, entry: LiveEntry): Session =>
    ({
      id: SessionId(id),
      header: entry.header,
      readEvents: async () => [...entry.events],
    }) as unknown as Session

  const makeHandle = (entry: PersistedEntry): SessionHandle =>
    ({
      header: entry.header,
      revision: SessionPersistenceRevision(entry.revision),
      read: async (offset: number, limit?: number) => {
        const end = limit === undefined ? entry.events.length : offset + limit
        return {
          events: entry.events.slice(offset, end),
          eof: end >= entry.events.length,
          nextOffset: SessionLogOffset(Math.min(entry.events.length, end)),
        }
      },
      readAll: async () => [...entry.events],
      close: async () => {},
      stat: async () => ({
        header: entry.header,
        revision: SessionPersistenceRevision(entry.revision),
        eventCount: entry.events.length,
      }),
    }) as unknown as SessionHandle

  const sessionsService = {
    list: () => [...live.entries()].map(([id, e]) => makeLiveSession(id, e)),
    get: (id: SessionId) => {
      const e = live.get(String(id))
      return e ? makeLiveSession(String(id), e) : undefined
    },
  }

  ctx.provide('sessions', sessionsService as never)
  ctx.provide('sessionProjections', { register: () => () => {} } as never)

  if (options.withPersistence !== false) {
    const persistence = {
      list: async () => {
        listCallsCount += 1
        if (failPersistenceList) {
          throw new Error('simulated persistence failure')
        }
        return [...persisted.entries()].map(
          ([, e]) =>
            ({
              header: e.header,
              revision: SessionPersistenceRevision(e.revision),
              eventCount: e.events.length,
            }) as SessionPersistenceSnapshot,
        )
      },
      stat: async (id: SessionId) => {
        const e = persisted.get(String(id))
        if (!e) return undefined
        return {
          header: e.header,
          revision: SessionPersistenceRevision(e.revision),
          eventCount: e.events.length,
        }
      },
      open: async (id: SessionId) => {
        const e = persisted.get(String(id))
        if (!e) {
          throw new SessionPersistenceNotFoundError(id)
        }
        return makeHandle(e)
      },
    }
    ctx.provide('sessionPersistence', persistence as never)
  }

  if (options.withWorkspaceRegistry !== false) {
    const environmentIdOf = (workspaceId: string): string =>
      `env-${workspaceId}`
    const registry = {
      list: () => {
        if (failRegistryList) {
          throw new Error('simulated registry failure')
        }
        return workspaces.map((ws) => ({
          id: ws.id,
          title: ws.title,
          defaultEnvironmentId: environmentIdOf(ws.id),
          sessionIds: ws.sessionIds ? ws.sessionIds.map(SessionId) : [],
        }))
      },
      environments: {
        mainDirectory: (id: string): string => {
          const ws = workspaces.find(
            (w) => environmentIdOf(w.id) === String(id),
          )
          if (ws === undefined)
            throw new Error(`unknown environment ${String(id)}`)
          return ws.path
        },
      },
      get archivedSessionIds() {
        return [...archived].map(SessionId)
      },
    }
    ctx.provide('workspaceRegistry', registry as never)
  }

  if (options.withStorageDomain === true) {
    const facility = {
      open: async (spec: DomainSpec) => {
        const tableMap = new Map<string, Record<string, unknown>>()
        for (const [k, v] of domainData.entries()) tableMap.set(k, v)
        return {
          name: spec.name,
          table: () => ({
            entries: () => tableMap.entries(),
            get: (k: string) => tableMap.get(k),
            put: async (k: string, v: Record<string, unknown>) => {
              tableMap.set(k, v)
              domainData.set(k, v)
            },
            delete: async (k: string) => {
              tableMap.delete(k)
              domainData.delete(k)
            },
          }),
          close: async () => {},
        }
      },
    }
    ctx.provide('storageDomain', facility as never)
  }

  const engine = new WorkspaceSessionQueryEngine(ctx, {
    path: options.dbPath ?? ':memory:',
    turnEndDebounceMs: 60,
    longTurnCheckpointMs: 250,
    checkpointIntervalMs: 80,
    workspaceDebounceMs: 40,
    ...options.engineConfig,
  })
  await engine[Service.init]()

  const dispose = async () => {
    await engine.close()
    await ctx.fiber.dispose()
  }
  t.after(dispose)

  return {
    ctx,
    engine,
    persisted,
    live,
    workspaces,
    archived,
    domainData,
    listCalls: () => listCallsCount,
    resetListCalls: () => {
      listCallsCount = 0
    },
    setFailPersistenceList: (fail: boolean) => {
      failPersistenceList = fail
    },
    setFailRegistryList: (fail: boolean) => {
      failRegistryList = fail
    },
    emitSessionEvent: (sessionId: string, event: SessionEvent) => {
      const entry = live.get(sessionId)
      if (!entry) return
      entry.events.push(event)
      ctx.emit('session/event', makeLiveSession(sessionId, entry), event)
    },
    emitSessionCreated: (sessionId: string) => {
      const entry = live.get(sessionId)
      if (!entry) return
      ctx.emit('session/created', makeLiveSession(sessionId, entry))
    },
    emitSessionDisposed: (sessionId: string) => {
      const entry = live.get(sessionId)
      if (!entry) return
      const snapshot = makeLiveSession(sessionId, entry)
      live.delete(sessionId)
      ctx.emit('session/disposed', snapshot)
    },
    emitSessionArchived: (sessionId: string) => {
      archived.add(sessionId)
      ctx.emit('workspace/session-archived', {
        sessionId: SessionId(sessionId),
      })
    },
    emitSessionUnarchiving: (sessionId: string) => {
      archived.delete(sessionId)
      ctx.emit('workspace/session-unarchiving', {
        sessionId: SessionId(sessionId),
      })
    },
    emitWorkspaceChanged: () => {
      ctx.emit('domain/changed', { domain: 'workspace' } as never)
    },
    dispose,
  }
}

test('query plugin exports match contract and clean rebuild shrinks legacy db', async (t) => {
  assert.equal(queryPluginName, 'session-manager-query')
  assert.equal(DefaultQueryPlugin, WorkspaceSessionQueryEngine)

  const dir = await mkdtemp(join(tmpdir(), 'dsh-qm-rebuild-'))
  t.after(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  const dbPath = join(dir, 'search.db')

  // Create a bloated legacy db with old indexed_docs table and freelist pages
  const legacy = new DatabaseSync(dbPath)
  legacy.exec(`
    CREATE TABLE indexed_docs (id INTEGER PRIMARY KEY, payload TEXT);
    CREATE TABLE search_meta (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO search_meta VALUES ('schema_version', '0');
  `)
  const big = 'x'.repeat(8192)
  const ins = legacy.prepare('INSERT INTO indexed_docs (payload) VALUES (?)')
  for (let i = 0; i < 60; i += 1) ins.run(big)
  legacy.exec('DELETE FROM indexed_docs;')
  legacy.close()
  const beforeSize = (await stat(dbPath)).size
  assert.ok(
    beforeSize > 200_000,
    `expected bloated legacy db, got ${beforeSize}`,
  )

  const h = await createEngineHarness(t, { dbPath })
  assert.equal(
    getWorkspaceSearchController(h.ctx)?.[WORKSPACE_SEARCH_ENGINE_TAG],
    true,
  )
  assert.equal(h.engine[WORKSPACE_SEARCH_ENGINE_TAG], true)

  const status = await h.engine.getIndexStatus()
  assert.equal(status.available, true)
  assert.equal(status.dbStats.schemaVersion, '1')
  assert.ok(
    status.dbSizeBytes < beforeSize,
    `expected shrunk db (${status.dbSizeBytes} < ${beforeSize})`,
  )
})

test('disabled workspaces perform O(1) early exit with zero persistence scans', async (t) => {
  const h = await createEngineHarness(t)
  h.workspaces.push({
    id: 'w1',
    title: 'Alpha',
    path: '/ws/alpha',
    sessionIds: ['s1'],
  })
  h.live.set('s1', {
    header: makeHeader('s1', { cwd: '/ws/alpha' }),
    events: [userMsg(0, 1000, 'streaming text')],
  })

  h.resetListCalls()
  for (let i = 1; i < 12; i += 1) {
    h.emitSessionEvent('s1', assistantMsg(i, 1000 + i, `chunk ${i}`))
  }
  h.emitWorkspaceChanged()
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(h.listCalls(), 0)

  const res = await h.engine.searchSessions({ query: 'chunk' })
  assert.equal(res.items.length, 0)
})

test('three-timing persistence: streaming zero writes, checkpoint, and 200ms short-lived dispose', async (t) => {
  const h = await createEngineHarness(t, {
    engineConfig: {
      turnEndDebounceMs: 120,
      longTurnCheckpointMs: 180,
      checkpointIntervalMs: 50,
    },
  })
  h.workspaces.push({
    id: 'w1',
    title: 'Alpha',
    path: '/ws/alpha',
    sessionIds: ['s-stream', 's-short'],
  })
  await h.engine.updateWorkspaceConfig({ workspaceId: 'w1', enabled: true })
  await h.engine.waitForIdle('w1')

  // 1. Streaming event updates Live Overlay immediately, does NOT write SQLite before checkpoint/turn-end
  h.live.set('s-stream', {
    header: makeHeader('s-stream', { cwd: '/ws/alpha' }),
    events: [],
  })
  h.emitSessionCreated('s-stream')
  h.emitSessionEvent('s-stream', userMsg(0, 1000, 'quantum flux capacitor'))

  // Immediately searchable via Live Overlay
  const liveHit = await h.engine.searchSessionsAdvanced({ query: 'capacitor' })
  assert.equal(liveHit.items.length, 1)
  assert.equal(liveHit.items[0]!.sessionId, 's-stream')
  assert.equal(liveHit.items[0]!.liveOverlay, true)

  // Before checkpoint/turn/end, worker DB has 0 indexed sessions
  const midStatus = await h.engine.getIndexStatus()
  assert.equal(midStatus.totalIndexedSessions, 0)

  // Wait for long-turn checkpoint (~180ms + 50ms tick)
  await new Promise((r) => setTimeout(r, 320))
  await h.engine.waitForIdle()
  const afterCheckpoint = await h.engine.getIndexStatus()
  assert.equal(afterCheckpoint.totalIndexedSessions, 1)

  // 2. Short-lived session disposed within 20ms still gets indexed
  h.live.set('s-short', {
    header: makeHeader('s-short', { cwd: '/ws/alpha' }),
    events: [userMsg(0, 2000, 'ephemeral subagent report')],
  })
  h.emitSessionCreated('s-short')
  await new Promise((r) => setTimeout(r, 20))
  h.emitSessionDisposed('s-short')
  await h.engine.waitForIdle()

  const shortHit = await h.engine.searchSessions({ query: 'ephemeral' })
  assert.equal(shortHit.items.length, 1)
  assert.equal(shortHit.items[0]!.header.id, 's-short')
})

test('Live Overlay overrides stale FTS5 hits and turn/end flushes after debounce', async (t) => {
  const h = await createEngineHarness(t, {
    engineConfig: { turnEndDebounceMs: 60 },
  })
  h.workspaces.push({
    id: 'w1',
    title: 'Alpha',
    path: '/ws/alpha',
    sessionIds: ['s1'],
  })
  h.persisted.set('s1', {
    header: makeHeader('s1', { cwd: '/ws/alpha' }),
    revision: 'rev-1',
    events: [userMsg(0, 1000, 'legacyword alpha')],
  })
  await h.engine.updateWorkspaceConfig({ workspaceId: 'w1', enabled: true })
  await h.engine.waitForIdle()

  // Live session mutates events (replaces legacyword with freshword before turn/end)
  h.live.set('s1', {
    header: makeHeader('s1', { cwd: '/ws/alpha' }),
    events: [userMsg(0, 1000, 'freshword alpha')],
  })
  h.emitSessionEvent('s1', assistantMsg(1, 1100, 'updating answer'))

  // Live overlay suppresses stale FTS5 hit
  const staleSearch = await h.engine.searchSessionsAdvanced({
    query: 'legacyword',
  })
  assert.equal(staleSearch.items.length, 0)

  // Live overlay finds new word immediately
  const freshSearch = await h.engine.searchSessionsAdvanced({
    query: 'freshword',
  })
  assert.equal(freshSearch.items.length, 1)
  assert.equal(freshSearch.items[0]!.liveOverlay, true)

  // turn/end triggers debounced flush
  h.emitSessionEvent('s1', turnEndEvent(2, 1200, 0))
  await new Promise((r) => setTimeout(r, 120))
  await h.engine.waitForIdle()

  const postFlush = await h.engine.searchSessionsAdvanced({
    query: 'freshword',
  })
  assert.equal(postFlush.items.length, 1)
  assert.equal(postFlush.items[0]!.liveOverlay, undefined)
})

test('two-stage retrieval enforces surface=current strictly for host sidebar', async (t) => {
  const h = await createEngineHarness(t)
  h.workspaces.push({
    id: 'w1',
    title: 'Alpha',
    path: '/ws/alpha',
    sessionIds: ['s-compacted'],
  })
  h.persisted.set('s-compacted', {
    header: makeHeader('s-compacted', { cwd: '/ws/alpha' }),
    revision: 'rev-1',
    events: [
      userMsg(0, 1000, 'buriedtoken early question'),
      assistantMsg(1, 1010, 'early answer'),
      compactionEndEvent(2, 1020, 0, 1, 'summary mentioning currenttoken'),
      userMsg(3, 1030, 'followup question'),
    ],
  })
  await h.engine.updateWorkspaceConfig({ workspaceId: 'w1', enabled: true })
  await h.engine.waitForIdle()

  // Without surface filter, buriedtoken is found
  const anySurface = await h.engine.searchSessions({
    query: 'buriedtoken',
    eventFilters: [
      { kind: 'type', values: ['user/message', 'assistant/message'] },
    ],
  })
  assert.equal(anySurface.items.length, 1)

  // With surface='current', buriedtoken MUST NOT leak
  const currentOnly = await h.engine.searchSessions({
    query: 'buriedtoken',
    eventFilters: [
      { kind: 'type', values: ['user/message', 'assistant/message'] },
      { kind: 'surface', values: ['current'] },
    ],
  })
  assert.equal(currentOnly.items.length, 0)

  // currenttoken in compaction summary IS current
  const currentMatch = await h.engine.searchSessions({
    query: 'currenttoken',
    eventFilters: [{ kind: 'surface', values: ['current'] }],
  })
  assert.equal(currentMatch.items.length, 1)
})

test('includeToolResult defaults false and re-indexes when toggled on', async (t) => {
  const h = await createEngineHarness(t)
  h.workspaces.push({
    id: 'w1',
    title: 'Alpha',
    path: '/ws/alpha',
    sessionIds: ['s-tool'],
  })
  h.persisted.set('s-tool', {
    header: makeHeader('s-tool', { cwd: '/ws/alpha' }),
    revision: 'rev-1',
    events: [
      userMsg(0, 1000, 'run tool'),
      toolCallEvent(1, 1010, 'read_file', 'specialarg'),
      toolResultEvent(2, 1020, 'call-1', 'resultonlyneedle'),
    ],
  })

  await h.engine.updateWorkspaceConfig({ workspaceId: 'w1', enabled: true })
  await h.engine.waitForIdle()

  const callHit = await h.engine.searchSessionsAdvanced({
    query: 'specialarg',
    eventTypes: ['tool/call', 'tool/result'],
  })
  assert.equal(callHit.items.length, 1)

  const defaultResultHit = await h.engine.searchSessionsAdvanced({
    query: 'resultonlyneedle',
    eventTypes: ['tool/call', 'tool/result'],
  })
  assert.equal(defaultResultHit.items.length, 0)

  await h.engine.updateWorkspaceConfig({
    workspaceId: 'w1',
    includeToolResult: true,
  })
  await h.engine.waitForIdle()

  const enabledResultHit = await h.engine.searchSessionsAdvanced({
    query: 'resultonlyneedle',
    eventTypes: ['tool/call', 'tool/result'],
  })
  assert.equal(enabledResultHit.items.length, 1)
})

test('searchEvents rejects disabled workspace while internal tool helper bypasses with maxSeqExclusive', async (t) => {
  const h = await createEngineHarness(t)
  h.workspaces.push({
    id: 'w1',
    title: 'Alpha',
    path: '/ws/alpha',
    sessionIds: ['s1'],
  })
  h.live.set('s1', {
    header: makeHeader('s1', { cwd: '/ws/alpha' }),
    events: [
      userMsg(0, 1000, 'earlyalpha'),
      userMsg(1, 2000, 'currentturnbeta'),
    ],
  })

  // Host searchEvents rejects disabled workspace
  await assert.rejects(
    () =>
      h.engine.searchEvents({
        sessionId: SessionId('s1'),
        query: 'earlyalpha',
      }),
    (err: unknown) =>
      err instanceof SessionQueryError &&
      err.code === 'SESSION_QUERY_SESSION_NOT_FOUND',
  )

  // Advanced API throws WorkspaceIndexDisabledError
  await assert.rejects(
    () =>
      h.engine.searchSessionEventsAdvanced({
        sessionId: 's1',
        query: 'earlyalpha',
      }),
    (err: unknown) => err instanceof WorkspaceIndexDisabledError,
  )

  // Internal model-tool helper succeeds and enforces maxSeqExclusive
  const toolRes = await h.engine.searchSessionEventsForTool(
    { sessionId: 's1', query: 'earlyalpha' },
    { maxSeqExclusive: 1 },
  )
  assert.equal(toolRes.items.length, 1)
  assert.equal(toolRes.items[0]!.seq, 0)

  const blockedSelf = await h.engine.searchSessionEventsForTool(
    { sessionId: 's1', query: 'currentturnbeta' },
    { maxSeqExclusive: 1 },
  )
  assert.equal(blockedSelf.items.length, 0)
})

test('archive removes index O(1), unarchive rebuilds, and rollback reindexSession leaves zero stale text', async (t) => {
  const h = await createEngineHarness(t)
  h.workspaces.push({
    id: 'w1',
    title: 'Alpha',
    path: '/ws/alpha',
    sessionIds: ['s1'],
  })
  h.persisted.set('s1', {
    header: makeHeader('s1', { cwd: '/ws/alpha' }),
    revision: 'rev-1',
    events: [
      userMsg(0, 1000, 'keptword initial'),
      assistantMsg(1, 1010, 'oldturnsecret'),
    ],
  })
  await h.engine.updateWorkspaceConfig({ workspaceId: 'w1', enabled: true })
  await h.engine.waitForIdle()

  assert.equal(
    (await h.engine.searchSessions({ query: 'oldturnsecret' })).items.length,
    1,
  )

  // Archive immediately removes session from index
  h.emitSessionArchived('s1')
  await h.engine.waitForIdle()
  assert.equal(
    (await h.engine.searchSessions({ query: 'keptword' })).items.length,
    0,
  )

  // Unarchive automatically re-indexes enabled workspace
  h.emitSessionUnarchiving('s1')
  await h.engine.waitForIdle()
  assert.equal(
    (await h.engine.searchSessions({ query: 'keptword' })).items.length,
    1,
  )

  // Simulate in-place rollback truncating seq 2
  h.persisted.set('s1', {
    header: makeHeader('s1', { cwd: '/ws/alpha' }),
    revision: 'rev-2',
    events: [userMsg(0, 1000, 'keptword initial')],
  })
  await h.engine.reindexSession('s1', { priority: 'high', reason: 'rollback' })

  assert.equal(
    (await h.engine.searchSessions({ query: 'keptword' })).items.length,
    1,
  )
  assert.equal(
    (await h.engine.searchSessions({ query: 'oldturnsecret' })).items.length,
    0,
  )
})

test('completeness guard never deletes indexed rows when optional services fail', async (t) => {
  const h = await createEngineHarness(t)
  h.workspaces.push({
    id: 'w1',
    title: 'Alpha',
    path: '/ws/alpha',
    sessionIds: ['s1'],
  })
  h.persisted.set('s1', {
    header: makeHeader('s1', { cwd: '/ws/alpha' }),
    revision: 'rev-1',
    events: [userMsg(0, 1000, 'survivor')],
  })
  await h.engine.updateWorkspaceConfig({ workspaceId: 'w1', enabled: true })
  await h.engine.waitForIdle()
  assert.equal((await h.engine.getIndexStatus()).totalIndexedSessions, 1)

  // Simulate persistence.list() failure during rebuild/sync
  h.setFailPersistenceList(true)
  await h.engine.rebuildWorkspace('w1')
  await h.engine.waitForIdle()

  const afterFail = await h.engine.getIndexStatus()
  assert.equal(afterFail.totalIndexedSessions, 1)
  h.setFailPersistenceList(false)
})

test('fine-grained workspace generation cursor isolates unrelated workspace writes', async (t) => {
  const h = await createEngineHarness(t)
  h.workspaces.push(
    { id: 'w1', title: 'Alpha', path: '/ws/alpha', sessionIds: ['a1', 'a2'] },
    { id: 'w2', title: 'Beta', path: '/ws/beta', sessionIds: ['b1'] },
  )
  h.persisted.set('a1', {
    header: makeHeader('a1', { cwd: '/ws/alpha', createdAt: 1000 }),
    revision: 'rev-a1',
    events: [userMsg(0, 1000, 'sharedneedle one')],
  })
  h.persisted.set('a2', {
    header: makeHeader('a2', { cwd: '/ws/alpha', createdAt: 2000 }),
    revision: 'rev-a2',
    events: [userMsg(0, 2000, 'sharedneedle two')],
  })
  await h.engine.updateWorkspaceConfig({ workspaceId: 'w1', enabled: true })
  await h.engine.updateWorkspaceConfig({ workspaceId: 'w2', enabled: true })
  await h.engine.waitForIdle()

  const page1 = await h.engine.searchSessionsAdvanced({
    query: 'sharedneedle',
    workspaceIds: ['w1'],
    limit: 1,
  })
  assert.equal(page1.items.length, 1)
  assert.ok(page1.nextCursor !== null)

  // Write to UNRELATED workspace w2
  h.persisted.set('b1', {
    header: makeHeader('b1', { cwd: '/ws/beta', createdAt: 3000 }),
    revision: 'rev-b1',
    events: [userMsg(0, 3000, 'sharedneedle three')],
  })
  await h.engine.rebuildWorkspace('w2')
  await h.engine.waitForIdle()

  // Cursor bound to w1 MUST STILL succeed!
  const page2 = await h.engine.searchSessionsAdvanced({
    query: 'sharedneedle',
    workspaceIds: ['w1'],
    limit: 1,
    cursor: page1.nextCursor!,
  })
  assert.equal(page2.items.length, 1)

  // Writing to w1 invalidates w1's cursor
  await h.engine.rebuildWorkspace('w1')
  await h.engine.waitForIdle()
  await assert.rejects(
    () =>
      h.engine.searchSessionsAdvanced({
        query: 'sharedneedle',
        workspaceIds: ['w1'],
        limit: 1,
        cursor: page1.nextCursor!,
      }),
    (err: unknown) =>
      err instanceof SessionQueryError &&
      err.code === 'SESSION_QUERY_STALE_CURSOR',
  )
})

test('array length limits, task cancellation, compactIndex, and unknown errors', async (t) => {
  const h = await createEngineHarness(t)
  h.workspaces.push({ id: 'w1', title: 'Alpha', path: '/ws/alpha' })

  await assert.rejects(
    () =>
      h.engine.updateWorkspaceConfig({ workspaceId: 'nope', enabled: true }),
    (err: unknown) => err instanceof WorkspaceNotFoundError,
  )
  await assert.rejects(
    () => h.engine.cancelTask('no-such-task'),
    (err: unknown) => err instanceof TaskNotFoundError,
  )
  await assert.rejects(
    () =>
      h.engine.searchSessionsAdvanced({
        query: 'hello',
        workspaceIds: Array.from({ length: 101 }, (_, i) => `w-${i}`),
      }),
    (err: unknown) =>
      err instanceof SessionQueryError &&
      err.code === 'SESSION_QUERY_INVALID_FILTER',
  )

  const compactTask = await h.engine.compactIndex({ forceFullVacuum: true })
  assert.equal(compactTask.kind, 'db_compact')
  assert.equal(compactTask.phase, 'completed')
  assert.equal(typeof compactTask.reclaimedBytes, 'number')

  const workerStatus = h.engine.getWorkerStatus()
  assert.equal(workerStatus.workerState, 'ready')
  assert.ok(
    workerStatus.recentTasks.some((task) => task.taskId === compactTask.taskId),
  )

  // Cancel workspace returns valid summary
  const cancelled = await h.engine.cancelWorkspace('w1')
  assert.equal(cancelled.workspaceId, 'w1')

  // Ungrouped workspace search sanity check
  h.persisted.set('u1', {
    header: makeHeader('u1'),
    revision: 'rev-u1',
    events: [
      userMsg(0, 1000, 'ungroupedneedle'),
      titleEvent(1, 1001, 'Ungrouped Title'),
    ],
  })
  await h.engine.updateWorkspaceConfig({
    workspaceId: UNGROUPED_WORKSPACE_ID,
    enabled: true,
  })
  await h.engine.waitForIdle()
  const uHit = await h.engine.searchSessions({ query: 'ungroupedneedle' })
  assert.equal(uHit.items.length, 1)
  await h.engine.removeSessions(['u1'])
  assert.equal(
    (await h.engine.searchSessions({ query: 'ungroupedneedle' })).items.length,
    0,
  )
})

test('searchSessionsAdvanced returns per-session Top N matches and clamps matchesPerSession', async (t) => {
  const h = await createEngineHarness(t)
  h.workspaces.push({
    id: 'w1',
    title: 'Alpha',
    path: '/ws/alpha',
    sessionIds: ['s-many'],
  })
  const events: SessionEvent[] = []
  for (let i = 0; i < 12; i += 1) {
    events.push(userMsg(i, 1000 + i * 10, `needle event ${i}`))
  }
  h.persisted.set('s-many', {
    header: makeHeader('s-many', { cwd: '/ws/alpha' }),
    revision: 'rev-1',
    events,
  })
  await h.engine.updateWorkspaceConfig({ workspaceId: 'w1', enabled: true })
  await h.engine.waitForIdle()

  // Omitted matchesPerSession defaults to 1.
  const defaultPage = await h.engine.searchSessionsAdvanced({ query: 'needle' })
  assert.equal(defaultPage.items.length, 1)
  const defaultHit = defaultPage.items[0]!
  assert.equal(defaultHit.matchCount, 12)
  assert.equal(defaultHit.matches.length, 1)
  assert.strictEqual(defaultHit.bestMatch, defaultHit.matches[0])
  assert.equal(defaultHit.matches[0]!.seq, 11)

  const three = await h.engine.searchSessionsAdvanced({
    query: 'needle',
    matchesPerSession: 3,
  })
  const threeHit = three.items[0]!
  assert.equal(threeHit.matchCount, 12)
  assert.equal(threeHit.matches.length, 3)
  assert.deepEqual(
    threeHit.matches.map((m) => m.seq),
    [11, 10, 9],
  )
  assert.strictEqual(threeHit.bestMatch, threeHit.matches[0])

  // Values above MAX_MATCHES_PER_SESSION clamp to 10.
  const clamped = await h.engine.searchSessionsAdvanced({
    query: 'needle',
    matchesPerSession: 50,
  })
  const clampedHit = clamped.items[0]!
  assert.equal(clampedHit.matches.length, 10)
  assert.equal(clampedHit.bestMatch.seq, 11)
  assert.strictEqual(clampedHit.bestMatch, clampedHit.matches[0])

  // Values below 1 clamp to 1.
  const belowMin = await h.engine.searchSessionsAdvanced({
    query: 'needle',
    matchesPerSession: 0,
  })
  assert.equal(belowMin.items[0]!.matches.length, 1)
})

test('compaction summaries are strictly down-ranked after raw events but still returned', async (t) => {
  const h = await createEngineHarness(t)
  h.workspaces.push({
    id: 'w1',
    title: 'Alpha',
    path: '/ws/alpha',
    sessionIds: ['s-compact', 's-only-summary'],
  })
  h.persisted.set('s-compact', {
    header: makeHeader('s-compact', { cwd: '/ws/alpha' }),
    revision: 'rev-1',
    events: [
      userMsg(0, 1000, 'needle early question'),
      assistantMsg(1, 1010, 'needle early answer'),
      compactionEndEvent(2, 1020, 0, 1, 'needle needle summary'),
    ],
  })
  h.persisted.set('s-only-summary', {
    header: makeHeader('s-only-summary', { cwd: '/ws/alpha' }),
    revision: 'rev-1',
    events: [
      userMsg(0, 2000, 'unrelated preamble'),
      userMsg(
        1,
        2010,
        '<compacted-summary> onlysummary compressed </compacted-summary>',
      ),
    ],
  })
  await h.engine.updateWorkspaceConfig({ workspaceId: 'w1', enabled: true })
  await h.engine.waitForIdle()

  const res = await h.engine.searchSessionsAdvanced({
    query: 'needle',
    matchesPerSession: 3,
  })
  assert.equal(res.items.length, 1)
  const hit = res.items[0]!
  assert.equal(hit.sessionId, 's-compact')
  assert.equal(hit.matchCount, 3)
  assert.equal(hit.matches.length, 3)
  assert.deepEqual(
    hit.matches.map((m) => m.seq),
    [1, 0, 2],
  )
  assert.strictEqual(hit.bestMatch, hit.matches[0])
  assert.equal(hit.bestMatch.seq, 1)

  // Default Top 1 also picks the raw event, never the newer summary.
  const top1 = await h.engine.searchSessionsAdvanced({ query: 'needle' })
  assert.equal(top1.items.length, 1)
  assert.equal(top1.items[0]!.bestMatch.seq, 1)

  const eventsRes = await h.engine.searchSessionEventsAdvanced({
    sessionId: 's-compact',
    query: 'needle',
  })
  assert.equal(eventsRes.totalMatchedEvents, 3)
  assert.deepEqual(
    eventsRes.items.map((item) => item.seq),
    [1, 0, 2],
  )

  const toolRes = await h.engine.searchSessionEventsForTool({
    sessionId: 's-compact',
    query: 'needle',
  })
  assert.deepEqual(
    toolRes.items.map((item) => item.seq),
    [1, 0, 2],
  )

  // A session whose only keyword hit is the summary still returns it.
  const onlySummary = await h.engine.searchSessionsAdvanced({
    query: 'onlysummary',
    matchesPerSession: 3,
  })
  assert.equal(onlySummary.items.length, 1)
  assert.equal(onlySummary.items[0]!.sessionId, 's-only-summary')
  assert.equal(onlySummary.items[0]!.matches.length, 1)
  assert.equal(onlySummary.items[0]!.bestMatch.seq, 1)
  const onlyEvents = await h.engine.searchSessionEventsAdvanced({
    sessionId: 's-only-summary',
    query: 'onlysummary',
  })
  assert.equal(onlyEvents.items.length, 1)
  assert.equal(onlyEvents.items[0]!.seq, 1)
})

test('advanced sessions cursor fingerprint includes matchesPerSession', async (t) => {
  const h = await createEngineHarness(t)
  h.workspaces.push({
    id: 'w1',
    title: 'Alpha',
    path: '/ws/alpha',
    sessionIds: ['s1', 's2'],
  })
  h.persisted.set('s1', {
    header: makeHeader('s1', { cwd: '/ws/alpha', createdAt: 1000 }),
    revision: 'rev-1',
    events: [userMsg(0, 1000, 'needle one'), userMsg(1, 1010, 'needle two')],
  })
  h.persisted.set('s2', {
    header: makeHeader('s2', { cwd: '/ws/alpha', createdAt: 2000 }),
    revision: 'rev-1',
    events: [userMsg(0, 2000, 'needle three')],
  })
  await h.engine.updateWorkspaceConfig({ workspaceId: 'w1', enabled: true })
  await h.engine.waitForIdle()

  const first = await h.engine.searchSessionsAdvanced({
    query: 'needle',
    workspaceIds: ['w1'],
    limit: 1,
    matchesPerSession: 2,
  })
  assert.equal(first.items.length, 1)
  assert.ok(first.nextCursor !== null)
  assert.equal(
    first.items[0]!.matches.length,
    Math.min(2, first.items[0]!.matchCount),
  )

  // Reusing the cursor with the same matchesPerSession still works.
  const second = await h.engine.searchSessionsAdvanced({
    query: 'needle',
    workspaceIds: ['w1'],
    limit: 1,
    matchesPerSession: 2,
    cursor: first.nextCursor!,
  })
  assert.equal(second.items.length, 1)
  assert.notEqual(second.items[0]!.sessionId, first.items[0]!.sessionId)

  // Changing matchesPerSession invalidates the old cursor.
  await assert.rejects(
    () =>
      h.engine.searchSessionsAdvanced({
        query: 'needle',
        workspaceIds: ['w1'],
        limit: 1,
        matchesPerSession: 1,
        cursor: first.nextCursor!,
      }),
    (err: unknown) =>
      err instanceof SessionQueryError &&
      err.code === 'SESSION_QUERY_INVALID_CURSOR',
  )
})

test('advanced event search seqFrom/seqTo preserve compaction surfaces, pagination, and cursor fingerprint', async (t) => {
  const h = await createEngineHarness(t)
  h.workspaces.push({
    id: 'w1',
    title: 'Alpha',
    path: '/ws/alpha',
    sessionIds: ['s-seq'],
  })
  h.persisted.set('s-seq', {
    header: makeHeader('s-seq', { cwd: '/ws/alpha' }),
    revision: 'rev-1',
    events: [
      userMsg(0, 1000, 'needle early question'),
      assistantMsg(1, 1010, 'needle early answer'),
      compactionEndEvent(2, 1020, 0, 1, 'needle summary'),
      userMsg(3, 1030, 'needle later current'),
    ],
  })
  await h.engine.updateWorkspaceConfig({ workspaceId: 'w1', enabled: true })
  await h.engine.waitForIdle()

  const unbounded = await h.engine.searchSessionEventsAdvanced({
    sessionId: 's-seq',
    query: 'needle',
    limit: 10,
  })
  assert.equal(unbounded.totalMatchedEvents, 4)
  const surfaceBySeq = new Map(
    unbounded.items.map((item) => [item.seq, item.surface]),
  )
  assert.equal(surfaceBySeq.get(0), 'shadowed')
  assert.equal(surfaceBySeq.get(1), 'shadowed')
  assert.equal(surfaceBySeq.get(2), 'current')
  assert.equal(surfaceBySeq.get(3), 'current')

  const shadowedBounded = await h.engine.searchSessionEventsAdvanced({
    sessionId: 's-seq',
    query: 'needle',
    seqFrom: 0,
    seqTo: 2,
    surfaces: ['shadowed'],
    limit: 10,
  })
  assert.equal(shadowedBounded.totalMatchedEvents, 2)
  assert.deepEqual(
    shadowedBounded.items.map((item) => item.seq),
    [1, 0],
  )
  assert.ok(shadowedBounded.items.every((item) => item.surface === 'shadowed'))

  const currentBounded = await h.engine.searchSessionEventsAdvanced({
    sessionId: 's-seq',
    query: 'needle',
    seqFrom: 0,
    seqTo: 2,
    surfaces: ['current'],
    limit: 10,
  })
  assert.equal(currentBounded.totalMatchedEvents, 1)
  assert.deepEqual(
    currentBounded.items.map((item) => item.seq),
    [2],
  )
  assert.equal(currentBounded.items[0]!.surface, 'current')

  const page1 = await h.engine.searchSessionEventsAdvanced({
    sessionId: 's-seq',
    query: 'needle',
    seqFrom: 0,
    seqTo: 2,
    limit: 1,
  })
  assert.equal(page1.totalMatchedEvents, 3)
  assert.deepEqual(
    page1.items.map((item) => item.seq),
    [1],
  )
  assert.ok(page1.nextCursor !== null)

  const page2 = await h.engine.searchSessionEventsAdvanced({
    sessionId: 's-seq',
    query: 'needle',
    seqFrom: 0,
    seqTo: 2,
    limit: 1,
    cursor: page1.nextCursor!,
  })
  assert.equal(page2.totalMatchedEvents, 3)
  assert.deepEqual(
    page2.items.map((item) => item.seq),
    [0],
  )
  assert.ok(page2.nextCursor !== null)

  const page3 = await h.engine.searchSessionEventsAdvanced({
    sessionId: 's-seq',
    query: 'needle',
    seqFrom: 0,
    seqTo: 2,
    limit: 1,
    cursor: page2.nextCursor!,
  })
  assert.equal(page3.totalMatchedEvents, 3)
  assert.deepEqual(
    page3.items.map((item) => item.seq),
    [2],
  )
  assert.equal(page3.nextCursor, null)

  // Changing seqFrom or seqTo invalidates an existing cursor.
  await assert.rejects(
    () =>
      h.engine.searchSessionEventsAdvanced({
        sessionId: 's-seq',
        query: 'needle',
        seqFrom: 0,
        seqTo: 1,
        limit: 1,
        cursor: page1.nextCursor!,
      }),
    (err: unknown) =>
      err instanceof SessionQueryError &&
      err.code === 'SESSION_QUERY_INVALID_CURSOR',
  )
  await assert.rejects(
    () =>
      h.engine.searchSessionEventsAdvanced({
        sessionId: 's-seq',
        query: 'needle',
        seqFrom: 1,
        seqTo: 2,
        limit: 1,
        cursor: page1.nextCursor!,
      }),
    (err: unknown) =>
      err instanceof SessionQueryError &&
      err.code === 'SESSION_QUERY_INVALID_CURSOR',
  )

  // Contradictory bounds naturally yield an empty result set.
  const emptyRange = await h.engine.searchSessionEventsAdvanced({
    sessionId: 's-seq',
    query: 'needle',
    seqFrom: 2,
    seqTo: 1,
  })
  assert.equal(emptyRange.totalMatchedEvents, 0)
  assert.deepEqual(emptyRange.items, [])

  // Tool helper intersects seq bounds with maxSeqExclusive.
  const toolIntersect = await h.engine.searchSessionEventsForTool(
    {
      sessionId: 's-seq',
      query: 'needle',
      seqFrom: 0,
      seqTo: 2,
      surfaces: ['shadowed'],
    },
    { maxSeqExclusive: 1 },
  )
  assert.equal(toolIntersect.totalMatchedEvents, 1)
  assert.deepEqual(
    toolIntersect.items.map((item) => item.seq),
    [0],
  )
  assert.equal(toolIntersect.items[0]!.surface, 'shadowed')

  const toolBlocked = await h.engine.searchSessionEventsForTool(
    {
      sessionId: 's-seq',
      query: 'needle',
      seqFrom: 0,
      seqTo: 2,
      surfaces: ['current'],
    },
    { maxSeqExclusive: 2 },
  )
  assert.equal(toolBlocked.totalMatchedEvents, 0)
})

test('synthetic session/title hits respect seq bounds and maxSeqExclusive', async (t) => {
  const h = await createEngineHarness(t)
  h.workspaces.push({
    id: 'w1',
    title: 'Alpha',
    path: '/ws/alpha',
    sessionIds: ['s-title'],
  })
  h.persisted.set('s-title', {
    header: makeHeader('s-title', { cwd: '/ws/alpha' }),
    revision: 'rev-1',
    events: [
      userMsg(0, 1000, 'ordinary message'),
      titleEvent(1, 1001, 'SpecialTitle'),
    ],
  })
  await h.engine.updateWorkspaceConfig({ workspaceId: 'w1', enabled: true })
  await h.engine.waitForIdle()

  const synthetic = await h.engine.searchSessionEventsAdvanced({
    sessionId: 's-title',
    query: 'SpecialTitle',
    eventTypes: ['session/title'],
  })
  assert.equal(synthetic.totalMatchedEvents, 1)
  assert.equal(synthetic.items[0]!.seq, 0)
  assert.equal(synthetic.items[0]!.type, 'session/title')
  assert.equal(synthetic.items[0]!.surface, 'log-only')

  const outOfRange = await h.engine.searchSessionEventsAdvanced({
    sessionId: 's-title',
    query: 'SpecialTitle',
    eventTypes: ['session/title'],
    seqFrom: 1,
  })
  assert.equal(outOfRange.totalMatchedEvents, 0)
  assert.deepEqual(outOfRange.items, [])

  const withinRange = await h.engine.searchSessionEventsAdvanced({
    sessionId: 's-title',
    query: 'SpecialTitle',
    eventTypes: ['session/title'],
    seqFrom: 0,
    seqTo: 0,
  })
  assert.equal(withinRange.totalMatchedEvents, 1)
  assert.equal(withinRange.items[0]!.seq, 0)

  const toolBlocked = await h.engine.searchSessionEventsForTool(
    {
      sessionId: 's-title',
      query: 'SpecialTitle',
      eventTypes: ['session/title'],
    },
    { maxSeqExclusive: 1 },
  )
  assert.equal(toolBlocked.totalMatchedEvents, 0)
  assert.deepEqual(toolBlocked.items, [])
})

test('OR and -exclude work consistently across indexed sessions, live overlay, and title/body interaction', async (t) => {
  const h = await createEngineHarness(t)
  h.workspaces.push({
    id: 'w1',
    title: 'Alpha',
    path: '/ws/alpha',
    sessionIds: ['s-idx', 's-only-z', 's-live'],
  })

  // Indexed session s-idx has event 0 (positive only) AND event 2 (contains excluded term 失败).
  // Stage-1 session-level recall must NOT drop s-idx because of event 2.
  h.persisted.set('s-idx', {
    header: makeHeader('s-idx', { cwd: '/ws/alpha' }),
    revision: 'rev-1',
    events: [
      titleEvent(0, 1000, '会话搜索专题'),
      userMsg(1, 1001, '会话搜索 成功完成'),
      assistantMsg(2, 1002, '无关编译 失败 了'),
      assistantMsg(3, 1003, '加载 PluginManager 模块'),
    ],
  })
  h.persisted.set('s-only-z', {
    header: makeHeader('s-only-z', { cwd: '/ws/alpha' }),
    revision: 'rev-1',
    events: [userMsg(0, 1010, '调用 zsearch 接口')],
  })
  await h.engine.updateWorkspaceConfig({ workspaceId: 'w1', enabled: true })
  await h.engine.waitForIdle()

  // Live overlay session mirrors the same mixed positive + excluded events.
  h.live.set('s-live', {
    header: makeHeader('s-live', { cwd: '/ws/alpha' }),
    events: [
      titleEvent(0, 2000, '会话搜索专题'),
      userMsg(1, 2001, '会话搜索 成功完成'),
      assistantMsg(2, 2002, '无关编译 失败 了'),
    ],
  })
  h.emitSessionEvent('s-live', assistantMsg(3, 2003, '调用 zsearch 接口'))

  // 1. 会话搜索 OR 失败 across searchSessionsAdvanced & searchSessionEventsAdvanced
  const orRes = await h.engine.searchSessionsAdvanced({
    query: '会话搜索 OR 失败',
    workspaceIds: ['w1'],
    limit: 10,
    matchesPerSession: 5,
  })
  const orIds = new Set(orRes.items.map((item) => item.sessionId))
  assert.ok(orIds.has('s-idx'))
  assert.ok(orIds.has('s-live'))
  assert.ok(!orIds.has('s-only-z'))

  // 2. PluginManager OR zsearch matches all three sessions
  const asciiOr = await h.engine.searchSessionsAdvanced({
    query: 'PluginManager OR zsearch',
    workspaceIds: ['w1'],
    limit: 10,
  })
  assert.deepEqual(
    new Set(asciiOr.items.map((item) => item.sessionId)),
    new Set(['s-idx', 's-only-z', 's-live']),
  )

  // 3. 会话搜索 -失败 keeps both s-idx and s-live in session search,
  //    returning seq 1 (and NOT seq 2 whose body contains 失败 even though title matches!).
  const exclSess = await h.engine.searchSessionsAdvanced({
    query: '会话搜索 -失败',
    workspaceIds: ['w1'],
    limit: 10,
    matchesPerSession: 5,
  })
  const idxHit = exclSess.items.find((item) => item.sessionId === 's-idx')
  const liveHit = exclSess.items.find((item) => item.sessionId === 's-live')
  assert.ok(idxHit, 'indexed session should survive Stage-1 recall')
  assert.ok(liveHit, 'live session should match')
  assert.ok(idxHit.matches!.some((m) => m.seq === 1))
  assert.ok(!idxHit.matches!.some((m) => m.seq === 2))
  assert.ok(liveHit.matches!.some((m) => m.seq === 1))
  assert.ok(!liveHit.matches!.some((m) => m.seq === 2))

  // 4. Event-level consistency between searchSessionEventsAdvanced and searchSessionEventsForTool
  const idxEvents = await h.engine.searchSessionEventsAdvanced({
    sessionId: 's-idx',
    query: '会话搜索 -失败',
    limit: 10,
  })
  const liveEvents = await h.engine.searchSessionEventsForTool({
    sessionId: 's-live',
    query: '会话搜索 -失败',
    limit: 10,
  })
  assert.ok(idxEvents.items.some((e) => e.seq === 1))
  assert.ok(!idxEvents.items.some((e) => e.seq === 2))
  assert.ok(liveEvents.items.some((e) => e.seq === 1))
  assert.ok(!liveEvents.items.some((e) => e.seq === 2))
  // Event 3 body is clean ("调用 zsearch 接口") while title matches "会话搜索专题" -> allowed as title hit.
  assert.ok(liveEvents.items.some((e) => e.seq === 3))

  // 5. Event search with OR query
  const idxOrEvents = await h.engine.searchSessionEventsAdvanced({
    sessionId: 's-idx',
    query: '会话搜索 OR 失败',
    limit: 10,
  })
  assert.ok(idxOrEvents.items.some((e) => e.seq === 1))
  assert.ok(idxOrEvents.items.some((e) => e.seq === 2))
})
