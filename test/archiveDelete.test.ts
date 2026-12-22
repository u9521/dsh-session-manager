import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import {
  SESSION_FORMAT_VERSION,
  SessionId,
  SessionLogOffset,
} from '@deepseek-ai/dsh-session'
import type { SessionHeader } from '@deepseek-ai/dsh-session'
import {
  SessionAlreadyOwnedError,
  SessionPersistenceNotFoundError,
  SessionPersistenceRevision,
} from '@deepseek-ai/dsh-session-persistence'
import type {
  SessionHandle,
  SessionPersistenceSnapshot,
} from '@deepseek-ai/dsh-session-persistence'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import {
  ArchiveDeleteService,
  measureDirectoryBytes,
} from '../src/server/delete/delete-service.ts'
import type { AgentDisposeTracker } from '../src/server/core/agent-tracker.ts'
import {
  ConfirmationRequiredError,
  DeleteInProgressError,
  SessionActiveError,
  SessionManagerError,
  SessionNotArchivedError,
  SessionNotFoundError,
  UnsupportedBackendError,
} from '../src/server/errors.ts'
import {
  buildReverseParentTree,
  countDescendantsByOrigin,
  planArchiveDeletion,
  sortLeafToRoot,
  type TreeSessionNode,
} from '../src/shared/tree.ts'
import type { SessionOrigin } from '../src/types.ts'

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

function makeSnapshot(
  id: string,
  options: {
    formatStatus?: 'current' | 'migration-required'
    path?: string
    header?: Partial<SessionHeader>
    noLocation?: boolean
    eventCount?: number
  } = {},
): SessionPersistenceSnapshot {
  return {
    header: makeHeader(id, options.header),
    revision: SessionPersistenceRevision('rev-' + id),
    ...(options.formatStatus === undefined
      ? {}
      : { formatStatus: options.formatStatus }),
    ...(options.eventCount === undefined
      ? {}
      : { eventCount: options.eventCount }),
    ...(options.noLocation === true
      ? {}
      : {
          location: {
            kind: 'jsonl',
            path: options.path ?? '/data/' + id + '/session.v4.jsonl.zstd',
          },
        }),
  }
}

function makeHandle(
  id: SessionId,
  header: SessionHeader,
  events: string[],
): SessionHandle {
  return {
    id,
    header,
    inheritedEventCount: SessionLogOffset(0),
    access: 'write',
    read: async () => ({ eventState: 'detached', events: [] }),
    append: async () => {},
    flush: async () => {},
    close: async () => {
      events.push('close:' + String(id))
    },
    [Symbol.asyncDispose]: async () => {},
  }
}

type OpenImpl = (
  id: SessionId,
  access: 'read' | 'write',
  options?: { signal?: AbortSignal },
) => Promise<SessionHandle>
type StatImpl = (
  id: SessionId,
  options?: { signal?: AbortSignal },
) => Promise<SessionPersistenceSnapshot | undefined>
type ListImpl = (options?: {
  signal?: AbortSignal
}) => Promise<readonly SessionPersistenceSnapshot[]>

class FakePersistence {
  snapshots: SessionPersistenceSnapshot[]
  byId = new Map<string, SessionPersistenceSnapshot>()
  calls: string[] = []
  openImpl: OpenImpl | undefined
  statImpl: StatImpl | undefined
  listImpl: ListImpl | undefined
  private readonly events: string[]
  constructor(snapshots: SessionPersistenceSnapshot[], events: string[]) {
    this.snapshots = snapshots
    this.events = events
    for (const snapshot of snapshots) {
      this.byId.set(String(snapshot.header.id), snapshot)
    }
  }
  async list(options?: {
    signal?: AbortSignal
  }): Promise<readonly SessionPersistenceSnapshot[]> {
    this.calls.push('list')
    if (this.listImpl !== undefined) return this.listImpl(options)
    return this.snapshots
  }
  async stat(
    id: SessionId,
    options?: { signal?: AbortSignal },
  ): Promise<SessionPersistenceSnapshot | undefined> {
    this.calls.push('stat:' + String(id))
    this.events.push('stat:' + String(id))
    if (this.statImpl !== undefined) return this.statImpl(id, options)
    return this.byId.get(String(id))
  }
  async open(
    id: SessionId,
    access: 'read' | 'write',
    options?: { signal?: AbortSignal },
  ): Promise<SessionHandle> {
    this.calls.push('open:' + access + ':' + String(id))
    this.events.push('open:' + access + ':' + String(id))
    if (this.openImpl !== undefined) return this.openImpl(id, access, options)
    const snapshot = this.byId.get(String(id))
    if (snapshot === undefined) {
      throw new SessionPersistenceNotFoundError(id)
    }
    return makeHandle(id, snapshot.header, this.events)
  }
}

interface FakeAgent {
  id: SessionId
  status: string
  session: { header: { origin?: SessionOrigin } }
}

class FakeTracker {
  readonly tracked = new Set<string>()
  readonly disposed: string[] = []
  private readonly liveSessions: Map<string, { id: SessionId }>
  private readonly liveAgents: Map<string, FakeAgent>
  constructor(
    liveSessions: Map<string, { id: SessionId }>,
    liveAgents: Map<string, FakeAgent>,
  ) {
    this.liveSessions = liveSessions
    this.liveAgents = liveAgents
  }
  has(id: string): boolean {
    return this.tracked.has(id)
  }
  get(_id: string): undefined {
    return undefined
  }
  get size(): number {
    return this.tracked.size
  }
  async disposeTracked(id: string): Promise<boolean> {
    if (!this.tracked.has(id)) return false
    this.tracked.delete(id)
    this.disposed.push(id)
    return true
  }
  async releaseIdleSessions(
    _ctx: Context,
    orderedIds: readonly string[],
  ): Promise<string[]> {
    const released: string[] = []
    for (const id of orderedIds) {
      const live = this.liveSessions.has(id) || this.liveAgents.has(id)
      if (!live) continue
      if (!this.tracked.has(id)) {
        throw new Error(
          'Session "' +
            id +
            '" is live in memory but was not created through this plugin agent tracker. Restart dsh web once to release its resident handle.',
        )
      }
      this.disposed.push(id)
      this.tracked.delete(id)
      this.liveSessions.delete(id)
      this.liveAgents.delete(id)
      released.push(id)
    }
    return released
  }
}

function makeWorkspace(options: {
  id: string
  title: string
  path: string
  sessionIds?: string[]
  events: string[]
}): Workspace {
  return {
    id: options.id,
    path: options.path,
    title: options.title,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    sessionIds: (options.sessionIds ?? []).map((id) => SessionId(id)),
    getSessionHeaders: () => [],
    setTitle: async () => {},
    attachSession: async () => {},
    insertSessionBefore: async () => {},
    detachSession: async (sessionId: SessionId) => {
      options.events.push('detach:' + options.id + ':' + String(sessionId))
    },
    status: async () => 'ok',
  } as unknown as Workspace
}

function makeRegistry(
  archived: string[],
  workspaces: Workspace[],
  events: string[],
) {
  const archivedSessionIds = archived.map((id) => SessionId(id))
  return {
    archivedSessionIds,
    list: () => workspaces,
    async unarchiveSession(sessionId: SessionId) {
      const id = String(sessionId)
      events.push('unarchive:' + id)
      const index = archivedSessionIds.findIndex(
        (entry) => String(entry) === id,
      )
      if (index >= 0) archivedSessionIds.splice(index, 1)
    },
  }
}

function makeStorage(
  initial: Record<string, Record<string, string[]>>,
  events: string[],
) {
  const sets = new Map<string, Map<string, Set<string>>>()
  for (const [domainName, tables] of Object.entries(initial)) {
    const tableMap = new Map<string, Set<string>>()
    for (const [tableName, ids] of Object.entries(tables)) {
      tableMap.set(tableName, new Set(ids))
    }
    sets.set(domainName, tableMap)
  }
  const service = {
    get(domainName: string) {
      const tableMap = sets.get(domainName)
      if (tableMap === undefined) return undefined
      return {
        table(tableName: string) {
          const set = tableMap.get(tableName)
          if (set === undefined) {
            throw new Error('unknown table ' + tableName)
          }
          return {
            async delete(id: string) {
              const existed = set.delete(id)
              events.push('domain:' + domainName + ':' + id)
              return existed
            },
          }
        },
      }
    },
  }
  return { service, sets }
}

interface FakeTask {
  id: string
  title: string
  status: 'active' | 'paused' | 'ended'
  target: {
    kind: 'session' | 'new_once' | 'new'
    sessionId?: string
  }
  involvedSessionIds: string[]
  scheduledAt: string
}

function makeTask(id: string, overrides: Partial<FakeTask> = {}): FakeTask {
  return {
    id,
    title: 'Task ' + id,
    status: 'active',
    target: { kind: 'session', sessionId: 's1' },
    involvedSessionIds: ['s1'],
    scheduledAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

function makeSchedule(options: {
  tasks: FakeTask[]
  catalog?: boolean
  events: string[]
}) {
  const tasks = [...options.tasks]
  const calls = {
    catalog: 0,
    list: [] as Array<{ limit?: number; offset?: number }>,
    edit: [] as string[],
  }
  const schedule: Record<string, unknown> = {
    async edit(request: { id: string; action: string }) {
      calls.edit.push(request.id)
      options.events.push('schedule:' + request.action + ':' + request.id)
      if (request.action === 'delete') {
        const index = tasks.findIndex((task) => task.id === request.id)
        if (index < 0) {
          return { id: request.id, deleted: false, code: 'schedule_not_found' }
        }
        tasks.splice(index, 1)
        return { id: request.id, deleted: true }
      }
      return { id: request.id, code: 'schedule_conflict' }
    },
  }
  if (options.catalog !== false) {
    schedule.catalog = async () => {
      calls.catalog += 1
      return tasks.map((task) => ({ ...task }))
    }
  }
  schedule.list = async (request: { limit?: number; offset?: number } = {}) => {
    calls.list.push(request)
    const limit = request.limit ?? 100
    const offset = request.offset ?? 0
    const page = tasks.slice(offset, offset + limit)
    return {
      items: page.map((task) => ({ ...task })),
      shown: page.length,
      total: tasks.length,
      limit,
      offset,
    }
  }
  return { schedule, calls, tasks }
}

interface CreateEnvOptions {
  snapshots: SessionPersistenceSnapshot[]
  archived?: string[]
  live?: string[]
  running?: string[]
  tracked?: string[]
  titles?: Record<string, string>
  workspaces?: Workspace[]
  schedule?: ReturnType<typeof makeSchedule>
  storage?: ReturnType<typeof makeStorage>
  events?: string[]
  openImpl?: OpenImpl
  statImpl?: StatImpl
  listImpl?: ListImpl
}

interface TestEnv {
  ctx: Context
  persistence: FakePersistence
  registry: ReturnType<typeof makeRegistry>
  tracker: FakeTracker
  service: ArchiveDeleteService
  events: string[]
  liveSessions: Map<string, { id: SessionId }>
  running: Set<string>
  onSessionsDeletedCalls: string[][]
}

function createEnv(options: CreateEnvOptions): TestEnv {
  const events = options.events ?? []
  const persistence = new FakePersistence(options.snapshots, events)
  if (options.openImpl !== undefined) persistence.openImpl = options.openImpl
  if (options.statImpl !== undefined) persistence.statImpl = options.statImpl
  if (options.listImpl !== undefined) persistence.listImpl = options.listImpl

  const liveSessions = new Map<string, { id: SessionId }>()
  for (const id of options.live ?? []) {
    liveSessions.set(id, { id: SessionId(id) })
  }
  const running = new Set(options.running ?? [])
  const liveAgents = new Map<string, FakeAgent>()
  const originById = new Map<string, SessionOrigin | null>()
  for (const snapshot of options.snapshots) {
    originById.set(String(snapshot.header.id), snapshot.header.origin ?? null)
  }
  const agents = {
    get: (id: SessionId) => {
      const key = String(id)
      if (!running.has(key) && !liveSessions.has(key)) return undefined
      const origin = originById.get(key) ?? null
      return {
        id: SessionId(key),
        status: running.has(key) ? 'running' : 'idle',
        session: { header: origin === null ? {} : { origin } },
      }
    },
  }
  const tracker = new FakeTracker(liveSessions, liveAgents)
  for (const id of options.tracked ?? []) tracker.tracked.add(id)

  const workspaces = options.workspaces ?? []
  const registry = makeRegistry(options.archived ?? [], workspaces, events)
  const titles = options.titles ?? {}
  const sessionProjections = {
    getProjections: (
      session: { id?: SessionId },
      keys?: readonly string[],
    ) => ({
      values:
        keys?.includes('title') === true
          ? { title: titles[String(session.id)] ?? null }
          : {},
    }),
    getProjectionsFromCache: (
      header: SessionHeader,
      keys?: readonly string[],
    ) => ({
      values:
        keys?.includes('title') === true
          ? { title: titles[String(header.id)] ?? null }
          : {},
    }),
  }
  const sessions = {
    get: (id: SessionId) => liveSessions.get(String(id)),
  }
  const ctx = {
    sessionPersistence: persistence,
    sessions,
    sessionProjections,
    logger: {
      warn: () => {},
      error: () => {},
      info: () => {},
      debug: () => {},
    },
    get(name: string) {
      if (name === 'workspaceRegistry') return registry
      if (name === 'schedule') return options.schedule?.schedule
      if (name === 'storageDomain') return options.storage?.service
      if (name === 'agents') return agents
      if (name === 'sessions') return sessions
      return undefined
    },
  } as unknown as Context
  const onSessionsDeletedCalls: string[][] = []
  const service = new ArchiveDeleteService(ctx, {
    agentTracker: tracker as unknown as AgentDisposeTracker,
    onSessionsDeleted: (ids) => {
      onSessionsDeletedCalls.push([...ids])
    },
  })
  return {
    ctx,
    persistence,
    registry,
    tracker,
    service,
    events,
    liveSessions,
    running,
    onSessionsDeletedCalls,
  }
}

async function writeSessionDir(
  root: string,
  id: string,
  files: Record<string, string> = {
    'session.v4.jsonl.zstd': 'x'.repeat(10),
  },
): Promise<{ dir: string; path: string; bytes: number }> {
  const dir = join(root, id)
  await mkdir(dir, { recursive: true })
  let bytes = 0
  for (const [relative, content] of Object.entries(files)) {
    const fullPath = join(dir, relative)
    await mkdir(dirname(fullPath), { recursive: true })
    await writeFile(fullPath, content)
    bytes += Buffer.byteLength(content)
  }
  return { dir, path: join(dir, 'session.v4.jsonl.zstd'), bytes }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

test('listArchived matches workspaces, counts descendants, measures bytes, and includes missing entries', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-manager-archive-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const parent = await writeSessionDir(root, 'parent', {
    'session.v4.jsonl.zstd': 'p'.repeat(100),
    'cache/index.bin': 'c'.repeat(50),
  })
  const older = await writeSessionDir(root, 'older', {
    'session.v4.jsonl.zstd': 'o'.repeat(20),
  })
  assert.equal(await measureDirectoryBytes(parent.dir), 150)
  assert.equal(await measureDirectoryBytes(join(root, 'does-not-exist')), 0)

  const snapshots = [
    makeSnapshot('parent', {
      formatStatus: 'current',
      path: parent.path,
      header: { createdAt: 2000, cwd: '/work/a' },
    }),
    makeSnapshot('older', {
      formatStatus: 'migration-required',
      path: older.path,
      header: { createdAt: 1000, cwd: '/work/b' },
    }),
    makeSnapshot('sub', {
      formatStatus: 'current',
      header: {
        createdAt: 2100,
        parentSession: SessionId('parent'),
        origin: 'subagent',
      },
    }),
    makeSnapshot('subsub', {
      formatStatus: 'current',
      header: {
        createdAt: 2200,
        parentSession: SessionId('sub'),
        origin: 'subagent',
      },
    }),
    makeSnapshot('side', {
      formatStatus: 'current',
      header: {
        createdAt: 2300,
        parentSession: SessionId('parent'),
        origin: 'side',
      },
    }),
    makeSnapshot('rewind', {
      formatStatus: 'current',
      header: {
        createdAt: 2400,
        parentSession: SessionId('parent'),
        origin: 'rewind',
      },
    }),
    makeSnapshot('rewind-sub', {
      formatStatus: 'current',
      header: {
        createdAt: 2500,
        parentSession: SessionId('rewind'),
        origin: 'subagent',
      },
    }),
  ]
  const events: string[] = []
  const env = createEnv({
    snapshots,
    archived: ['parent', 'older', 'missing'],
    live: ['parent'],
    running: ['parent'],
    titles: {
      parent: 'Parent Session',
      older: 'Older Session',
      sub: 'Sub Session',
    },
    workspaces: [
      makeWorkspace({
        id: 'ws-1',
        title: 'Workspace A',
        path: '/work/a',
        sessionIds: ['parent'],
        events,
      }),
      makeWorkspace({
        id: 'ws-2',
        title: 'Workspace B',
        path: '/work/b',
        sessionIds: [],
        events,
      }),
    ],
    events,
  })
  const result = await env.service.listArchived()
  assert.equal(result.backend, 'jsonl')
  assert.equal(result.totalArchived, 3)
  assert.deepEqual(
    result.sessions.map((session) => session.sessionId),
    ['parent', 'older', 'missing'],
  )
  const byId = new Map(
    result.sessions.map((session) => [session.sessionId, session]),
  )
  const parentItem = byId.get('parent')
  assert.ok(parentItem)
  assert.equal(parentItem.title, 'Parent Session')
  assert.equal(parentItem.cwd, '/work/a')
  assert.equal(parentItem.workspaceId, 'ws-1')
  assert.equal(parentItem.workspaceTitle, 'Workspace A')
  assert.equal(parentItem.formatStatus, 'current')
  assert.equal(parentItem.path, parent.path)
  assert.equal(parentItem.sizeBytes, 150)
  assert.equal(parentItem.createdAt, 2000)
  assert.equal(parentItem.live, true)
  assert.equal(parentItem.running, true)
  assert.equal(parentItem.missingOnDisk, false)
  assert.deepEqual(parentItem.descendants, {
    subagentCount: 2,
    sideCount: 1,
    rewindCount: 1,
  })

  const olderItem = byId.get('older')
  assert.ok(olderItem)
  assert.equal(olderItem.title, 'Older Session')
  assert.equal(olderItem.cwd, '/work/b')
  assert.equal(olderItem.workspaceId, 'ws-2')
  assert.equal(olderItem.workspaceTitle, 'Workspace B')
  assert.equal(olderItem.formatStatus, 'migration-required')
  assert.equal(olderItem.sizeBytes, 20)
  assert.equal(olderItem.live, false)
  assert.equal(olderItem.missingOnDisk, false)
  assert.deepEqual(olderItem.descendants, {
    subagentCount: 0,
    sideCount: 0,
    rewindCount: 0,
  })

  const missingItem = byId.get('missing')
  assert.ok(missingItem)
  assert.equal(missingItem.title, null)
  assert.equal(missingItem.path, null)
  assert.equal(missingItem.sizeBytes, 0)
  assert.equal(missingItem.createdAt, null)
  assert.equal(missingItem.workspaceId, null)
  assert.equal(missingItem.missingOnDisk, true)
  assert.deepEqual(missingItem.descendants, {
    subagentCount: 0,
    sideCount: 0,
    rewindCount: 0,
  })

  assert.equal(result.totalBytes, 170)
  assert.equal(result.totalCascadeDescendants, 3)
  assert.equal(result.liveCount, 1)
  assert.equal(typeof result.scannedAt, 'number')
})

test('reverse tree classifies cascade, rewind blockers, and batch targets without duplicates', () => {
  const n = (
    sessionId: string,
    parentSessionId: string | null = null,
    origin: SessionOrigin | null = null,
    createdAt = 0,
    sizeBytes = 0,
  ): TreeSessionNode => ({
    sessionId,
    parentSessionId,
    origin,
    createdAt,
    sizeBytes,
  })

  // buildReverseParentTree ignores self/missing parents and breaks cycles.
  const cycleNodes = [
    n('a', null, null, 1),
    n('b', 'a', null, 2),
    n('c', 'a', null, 3),
    n('d', 'b', null, 4),
    n('self', 'self', null, 5),
    n('orphan', 'ghost', null, 6),
    n('cycle1', 'cycle2', null, 7),
    n('cycle2', 'cycle1', null, 8),
  ]
  const cycleTree = buildReverseParentTree(cycleNodes)
  assert.deepEqual(
    (cycleTree.get('a') ?? []).map((node) => node.sessionId),
    ['b', 'c'],
  )
  assert.deepEqual(
    (cycleTree.get('b') ?? []).map((node) => node.sessionId),
    ['d'],
  )
  assert.equal(cycleTree.get('self'), undefined)
  assert.equal(cycleTree.get('ghost'), undefined)
  assert.equal(cycleTree.get('cycle1'), undefined)
  assert.equal(cycleTree.get('cycle2'), undefined)

  // A fork that inherited another session's subagent/catalog does not own it.
  const forkNodes = [
    n('original-root', null, null, 1),
    n('original-child', 'original-root', 'subagent', 2),
    n('fork', null, null, 3),
  ]
  const forkById = new Map(forkNodes.map((node) => [node.sessionId, node]))
  const forkTree = buildReverseParentTree(forkNodes)
  const forkPlan = planArchiveDeletion(['fork'], forkById, forkTree, new Set())
  assert.deepEqual(forkPlan.cascade, [])
  assert.deepEqual([...forkPlan.deletionSet], ['fork'])
  const originalPlan = planArchiveDeletion(
    ['original-root'],
    forkById,
    forkTree,
    new Set(),
  )
  assert.deepEqual(
    originalPlan.cascade.map((item) => item.sessionId),
    ['original-child'],
  )

  // subagent + side cascade recursively.
  const cascadeNodes = [
    n('root', null, null, 1),
    n('sub1', 'root', 'subagent', 2, 10),
    n('sub2', 'sub1', 'subagent', 3, 20),
    n('side1', 'root', 'side', 4, 30),
    n('side-sub', 'side1', 'subagent', 5, 40),
  ]
  const cascadeById = new Map(
    cascadeNodes.map((node) => [node.sessionId, node]),
  )
  const cascadeTree = buildReverseParentTree(cascadeNodes)
  const cascadePlan = planArchiveDeletion(
    ['root'],
    cascadeById,
    cascadeTree,
    new Set(),
  )
  assert.deepEqual(
    cascadePlan.cascade.map((item) => ({
      sessionId: item.sessionId,
      parentSessionId: item.parentSessionId,
      rootSessionId: item.rootSessionId,
      depth: item.depth,
    })),
    [
      {
        sessionId: 'sub1',
        parentSessionId: 'root',
        rootSessionId: 'root',
        depth: 1,
      },
      {
        sessionId: 'sub2',
        parentSessionId: 'sub1',
        rootSessionId: 'root',
        depth: 2,
      },
      {
        sessionId: 'side1',
        parentSessionId: 'root',
        rootSessionId: 'root',
        depth: 1,
      },
      {
        sessionId: 'side-sub',
        parentSessionId: 'side1',
        rootSessionId: 'root',
        depth: 2,
      },
    ],
  )
  assert.equal(cascadePlan.deletionSet.size, 5)
  assert.deepEqual(countDescendantsByOrigin('root', cascadeTree), {
    subagentCount: 3,
    sideCount: 1,
    rewindCount: 0,
  })

  // rewind blockers keep their subtree untouched unless selected.
  const rewindNodes = [
    n('root', null, null, 1),
    n('rw', 'root', 'rewind', 2, 10),
    n('rw-sub', 'rw', 'subagent', 3, 20),
    n('rw-sub-sub', 'rw-sub', 'subagent', 4, 30),
    n('nested-rw', 'rw', 'rewind', 5, 40),
    n('nested-rw-sub', 'nested-rw', 'subagent', 6, 50),
  ]
  const rewindById = new Map(rewindNodes.map((node) => [node.sessionId, node]))
  const rewindTree = buildReverseParentTree(rewindNodes)
  assert.deepEqual(countDescendantsByOrigin('root', rewindTree), {
    subagentCount: 0,
    sideCount: 0,
    rewindCount: 1,
  })
  const keptPlan = planArchiveDeletion(
    ['root'],
    rewindById,
    rewindTree,
    new Set(),
  )
  assert.deepEqual(keptPlan.cascade, [])
  assert.equal(keptPlan.rewindBlockers.length, 1)
  assert.deepEqual(keptPlan.rewindBlockers[0], {
    sessionId: 'rw',
    parentSessionId: 'root',
    rootSessionId: 'root',
    depth: 1,
    cascadeCount: 2,
    cascadeBytes: 50,
    selectedForDelete: false,
  })
  assert.deepEqual([...keptPlan.deletionSet], ['root'])

  const deleteRwPlan = planArchiveDeletion(
    ['root'],
    rewindById,
    rewindTree,
    new Set(['rw']),
  )
  assert.deepEqual(
    deleteRwPlan.cascade.map((item) => item.sessionId),
    ['rw-sub', 'rw-sub-sub'],
  )
  assert.deepEqual(
    deleteRwPlan.rewindBlockers.map((blocker) => ({
      sessionId: blocker.sessionId,
      parentSessionId: blocker.parentSessionId,
      depth: blocker.depth,
      cascadeCount: blocker.cascadeCount,
      cascadeBytes: blocker.cascadeBytes,
      selectedForDelete: blocker.selectedForDelete,
    })),
    [
      {
        sessionId: 'rw',
        parentSessionId: 'root',
        depth: 1,
        cascadeCount: 2,
        cascadeBytes: 50,
        selectedForDelete: true,
      },
      {
        sessionId: 'nested-rw',
        parentSessionId: 'rw',
        depth: 2,
        cascadeCount: 1,
        cascadeBytes: 50,
        selectedForDelete: false,
      },
    ],
  )
  assert.deepEqual([...deleteRwPlan.deletionSet].sort(), [
    'root',
    'rw',
    'rw-sub',
    'rw-sub-sub',
  ])

  // Batch-selecting a parent and its child never duplicates or misclassifies.
  const batchNodes = [
    n('root', null, null, 1),
    n('sub1', 'root', 'subagent', 2),
    n('sub2', 'sub1', 'subagent', 3),
    n('side1', 'root', 'side', 4),
  ]
  const batchById = new Map(batchNodes.map((node) => [node.sessionId, node]))
  const batchTree = buildReverseParentTree(batchNodes)
  const batchPlan = planArchiveDeletion(
    ['root', 'sub1'],
    batchById,
    batchTree,
    new Set(),
  )
  assert.deepEqual(batchPlan.targets, ['root', 'sub1'])
  assert.deepEqual(
    batchPlan.cascade.map((item) => item.sessionId),
    ['side1', 'sub2'],
  )
  assert.deepEqual([...batchPlan.deletionSet].sort(), [
    'root',
    'side1',
    'sub1',
    'sub2',
  ])
  assert.deepEqual(batchPlan.rewindBlockers, [])

  // A rewind child that is itself selected as a target is not a blocker.
  const batchRewindPlan = planArchiveDeletion(
    ['root', 'rw'],
    rewindById,
    rewindTree,
    new Set(),
  )
  assert.deepEqual(batchRewindPlan.targets, ['root', 'rw'])
  // The selected rewind target is not a blocker, but its own nested rewind is.
  assert.deepEqual(
    batchRewindPlan.rewindBlockers.map((blocker) => blocker.sessionId),
    ['nested-rw'],
  )
  assert.deepEqual(
    batchRewindPlan.cascade.map((item) => item.sessionId),
    ['rw-sub', 'rw-sub-sub'],
  )
  assert.deepEqual([...batchRewindPlan.deletionSet].sort(), [
    'root',
    'rw',
    'rw-sub',
    'rw-sub-sub',
  ])

  // Leaf-to-root ordering is deterministic and cycle-safe.
  const ordered = sortLeafToRoot(
    ['side-sub', 'side1', 'sub2', 'sub1', 'root'],
    cascadeById,
  )
  assert.deepEqual(ordered, ['sub2', 'sub1', 'side-sub', 'side1', 'root'])
  const cyclic = sortLeafToRoot(
    ['a', 'b'],
    new Map([
      ['a', n('a', 'b', null, 1)],
      ['b', n('b', 'a', null, 2)],
    ]),
  )
  assert.equal(cyclic.length, 2)
  assert.deepEqual([...cyclic].sort(), ['a', 'b'])
})

test('inspectDelete classifies direct required and optional schedules', async () => {
  const events: string[] = []
  const snapshots = [
    makeSnapshot('s1', {
      formatStatus: 'current',
      header: { createdAt: 1000 },
    }),
    makeSnapshot('s1-sub', {
      formatStatus: 'current',
      header: {
        createdAt: 1100,
        parentSession: SessionId('s1'),
        origin: 'subagent',
      },
    }),
  ]
  const schedule = makeSchedule({
    tasks: [
      makeTask('t1', {
        title: 'Active direct',
        status: 'active',
        target: { kind: 'session', sessionId: 's1' },
        involvedSessionIds: ['s1'],
      }),
      makeTask('t2', {
        title: 'Paused direct',
        status: 'paused',
        target: { kind: 'new_once', sessionId: 's1' },
        involvedSessionIds: ['s1'],
      }),
      makeTask('t3', {
        title: 'Ended direct',
        status: 'ended',
        target: { kind: 'session', sessionId: 's1' },
        involvedSessionIds: ['s1'],
      }),
      makeTask('t4', {
        title: 'Active involved',
        status: 'active',
        target: { kind: 'session', sessionId: 'other' },
        involvedSessionIds: ['s1'],
      }),
      makeTask('t5', {
        title: 'Active cascade direct',
        status: 'active',
        target: { kind: 'session', sessionId: 's1-sub' },
        involvedSessionIds: ['s1-sub'],
      }),
      makeTask('t6', {
        title: 'New target involved',
        status: 'active',
        target: { kind: 'new' },
        involvedSessionIds: ['s1'],
      }),
      makeTask('t7', {
        title: 'Unrelated',
        status: 'active',
        target: { kind: 'session', sessionId: 'unrelated' },
        involvedSessionIds: ['unrelated'],
      }),
    ],
    events,
  })
  const env = createEnv({
    snapshots,
    archived: ['s1'],
    schedule,
    events,
  })
  const result = await env.service.inspectDelete({ sessionIds: ['s1'] })
  assert.equal(schedule.calls.catalog, 1)
  assert.equal(schedule.calls.list.length, 0)
  assert.deepEqual(
    result.scheduleBlockers.map((blocker) => blocker.id),
    ['t1', 't2', 't3', 't4', 't5', 't6'],
  )
  const byId = new Map(
    result.scheduleBlockers.map((blocker) => [blocker.id, blocker]),
  )
  const t1 = byId.get('t1')
  assert.ok(t1)
  assert.equal(t1.relation, 'direct')
  assert.equal(t1.targetKind, 'session')
  assert.equal(t1.targetSessionId, 's1')
  assert.deepEqual(t1.matchedSessionIds, ['s1'])
  assert.equal(t1.required, true)
  assert.equal(t1.status, 'active')
  assert.equal(t1.title, 'Active direct')
  assert.equal(t1.scheduledAt, '2026-01-01T00:00:00.000Z')

  const t2 = byId.get('t2')
  assert.ok(t2)
  assert.equal(t2.relation, 'direct')
  assert.equal(t2.targetKind, 'new_once')
  assert.equal(t2.targetSessionId, 's1')
  assert.equal(t2.required, true)
  assert.equal(t2.status, 'paused')

  const t3 = byId.get('t3')
  assert.ok(t3)
  assert.equal(t3.relation, 'direct')
  assert.equal(t3.status, 'ended')
  assert.equal(t3.required, false)

  const t4 = byId.get('t4')
  assert.ok(t4)
  assert.equal(t4.relation, 'involved')
  assert.equal(t4.targetSessionId, 'other')
  assert.deepEqual(t4.matchedSessionIds, ['s1'])
  assert.equal(t4.required, false)

  const t5 = byId.get('t5')
  assert.ok(t5)
  assert.equal(t5.relation, 'direct')
  assert.equal(t5.targetSessionId, 's1-sub')
  assert.equal(t5.required, true)

  const t6 = byId.get('t6')
  assert.ok(t6)
  assert.equal(t6.relation, 'involved')
  assert.equal(t6.targetKind, 'new')
  assert.equal(t6.targetSessionId, null)
  assert.deepEqual(t6.matchedSessionIds, ['s1'])
  assert.equal(t6.required, false)

  assert.equal(result.summary.requiredScheduleCount, 3)
  assert.equal(result.summary.optionalScheduleCount, 3)
  assert.equal(result.summary.cascadeSubagentCount, 1)
})

test('inspectDelete falls back to paginated schedule.list when catalog is absent', async () => {
  const events: string[] = []
  const tasks: FakeTask[] = []
  for (let index = 0; index < 500; index += 1) {
    tasks.push(
      makeTask('unrelated-' + index, {
        target: { kind: 'session', sessionId: 'u-' + index },
        involvedSessionIds: ['u-' + index],
      }),
    )
  }
  tasks.push(
    makeTask('match', {
      target: { kind: 'session', sessionId: 's1' },
      involvedSessionIds: ['s1'],
    }),
  )
  const schedule = makeSchedule({ tasks, catalog: false, events })
  const env = createEnv({
    snapshots: [makeSnapshot('s1', { formatStatus: 'current' })],
    archived: ['s1'],
    schedule,
    events,
  })
  const result = await env.service.inspectDelete({ sessionIds: ['s1'] })
  assert.deepEqual(
    result.scheduleBlockers.map((blocker) => blocker.id),
    ['match'],
  )
  assert.equal(schedule.calls.list.length, 2)
  assert.deepEqual(
    schedule.calls.list.map((request) => ({
      limit: request.limit,
      offset: request.offset,
    })),
    [
      { limit: 500, offset: 0 },
      { limit: 500, offset: 500 },
    ],
  )
})

test('executeDelete enforces rewind/schedule confirmations and the stop gate', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-manager-confirm-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const rootDir = await writeSessionDir(root, 'root')
  const rwDir = await writeSessionDir(root, 'rw')
  const events: string[] = []
  const schedule = makeSchedule({
    tasks: [
      makeTask('t1', {
        target: { kind: 'session', sessionId: 'root' },
        involvedSessionIds: ['root'],
      }),
    ],
    events,
  })
  const env = createEnv({
    snapshots: [
      makeSnapshot('root', {
        formatStatus: 'current',
        path: rootDir.path,
        header: { createdAt: 1000 },
      }),
      makeSnapshot('rw', {
        formatStatus: 'current',
        path: rwDir.path,
        header: {
          createdAt: 1100,
          parentSession: SessionId('root'),
          origin: 'rewind',
        },
      }),
    ],
    archived: ['root'],
    schedule,
    events,
  })

  await assert.rejects(
    env.service.executeDelete({ sessionIds: ['root'] }),
    (error: unknown) => {
      assert.ok(error instanceof ConfirmationRequiredError)
      assert.equal(error.code, 'confirmation_required')
      assert.deepEqual(error.details?.missingRewindIds, ['rw'])
      return true
    },
  )
  assert.equal(await exists(rootDir.dir), true)
  assert.equal(await exists(rwDir.dir), true)
  assert.deepEqual(
    env.persistence.calls.filter((call) => call.startsWith('open:')),
    [],
  )
  assert.deepEqual(schedule.calls.edit, [])

  await assert.rejects(
    env.service.executeDelete({
      sessionIds: ['root'],
      rewindDecisions: { rw: 'keep' },
    }),
    (error: unknown) => {
      assert.ok(error instanceof ConfirmationRequiredError)
      assert.equal(error.code, 'confirmation_required')
      assert.deepEqual(error.details?.missingScheduleIds, ['t1'])
      return true
    },
  )
  assert.equal(await exists(rootDir.dir), true)
  assert.deepEqual(
    env.persistence.calls.filter((call) => call.startsWith('open:')),
    [],
  )
  assert.deepEqual(schedule.calls.edit, [])

  // A running agent blocks execution even when all confirmations are present.
  env.running.add('root')
  await assert.rejects(
    env.service.executeDelete({
      sessionIds: ['root'],
      rewindDecisions: { rw: 'keep' },
      deleteScheduleIds: ['t1'],
    }),
    (error: unknown) => {
      assert.ok(error instanceof SessionActiveError)
      assert.equal(error.code, 'session_active')
      const blockers = error.details?.blockers as Array<{ kind: string }>
      assert.ok(Array.isArray(blockers))
      assert.equal(
        blockers.some((blocker) => blocker.kind === 'agent_running'),
        true,
      )
      return true
    },
  )
  assert.equal(await exists(rootDir.dir), true)
  assert.equal(await exists(rwDir.dir), true)
  assert.deepEqual(
    env.persistence.calls.filter((call) => call.startsWith('open:')),
    [],
  )
  assert.deepEqual(schedule.calls.edit, [])
})

test('executeDelete rejects concurrent execution with DeleteInProgressError', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-manager-busy-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const rootDir = await writeSessionDir(root, 'root')
  const events: string[] = []
  let releaseOpen!: () => void
  const openGate = new Promise<void>((resolve) => {
    releaseOpen = resolve
  })
  let openStartedResolve!: () => void
  const openStarted = new Promise<void>((resolve) => {
    openStartedResolve = resolve
  })
  const env = createEnv({
    snapshots: [
      makeSnapshot('root', {
        formatStatus: 'current',
        path: rootDir.path,
      }),
    ],
    archived: ['root'],
    events,
    openImpl: async (id, _access) => {
      openStartedResolve()
      await openGate
      return makeHandle(id, makeHeader(String(id)), events)
    },
  })
  const first = env.service.executeDelete({ sessionIds: ['root'] })
  await openStarted
  await assert.rejects(
    env.service.executeDelete({ sessionIds: ['root'] }),
    (error: unknown) => {
      assert.ok(error instanceof DeleteInProgressError)
      assert.equal(error.code, 'delete_in_progress')
      return true
    },
  )
  releaseOpen()
  const result = await first
  assert.deepEqual(
    result.deletedSessions.map((session) => session.sessionId),
    ['root'],
  )
  assert.equal(await exists(rootDir.dir), false)
})

test('executeDelete physically deletes targets, cascade, and selected rewinds while preserving kept rewinds', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-manager-exec-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const rootDir = await writeSessionDir(root, 'root', {
    'session.v4.jsonl.zstd': 'R'.repeat(100),
    'nested/cache.bin': 'C'.repeat(40),
  })
  const subDir = await writeSessionDir(root, 'sub', {
    'session.v4.jsonl.zstd': 'S'.repeat(30),
  })
  const sideDir = await writeSessionDir(root, 'side', {
    'session.v4.jsonl.zstd': 'D'.repeat(20),
  })
  const rwKeepDir = await writeSessionDir(root, 'rw-keep', {
    'session.v4.jsonl.zstd': 'K'.repeat(10),
  })
  const rwKeepSubDir = await writeSessionDir(root, 'rw-keep-sub', {
    'session.v4.jsonl.zstd': 'Q'.repeat(11),
  })
  const rwDeleteDir = await writeSessionDir(root, 'rw-delete', {
    'session.v4.jsonl.zstd': 'X'.repeat(12),
  })
  const rwDeleteSubDir = await writeSessionDir(root, 'rw-delete-sub', {
    'session.v4.jsonl.zstd': 'Y'.repeat(13),
  })
  const events: string[] = []
  const schedule = makeSchedule({
    tasks: [
      makeTask('t1', {
        title: 'Required task',
        status: 'active',
        target: { kind: 'session', sessionId: 'root' },
        involvedSessionIds: ['root'],
      }),
      makeTask('t2', {
        title: 'Optional ended task',
        status: 'ended',
        target: { kind: 'session', sessionId: 'root' },
        involvedSessionIds: ['root'],
      }),
    ],
    events,
  })
  const storage = makeStorage(
    {
      session_projcache: {
        sessions: [
          'root',
          'sub',
          'side',
          'rw-keep',
          'rw-delete',
          'rw-delete-sub',
        ],
      },
      session_auto_resume: {
        running: ['root', 'sub'],
      },
    },
    events,
  )
  const snapshots = [
    makeSnapshot('root', {
      formatStatus: 'current',
      path: rootDir.path,
      header: { createdAt: 1000, cwd: '/work/a' },
    }),
    makeSnapshot('sub', {
      formatStatus: 'current',
      path: subDir.path,
      header: {
        createdAt: 1100,
        parentSession: SessionId('root'),
        origin: 'subagent',
      },
    }),
    makeSnapshot('side', {
      formatStatus: 'current',
      path: sideDir.path,
      header: {
        createdAt: 1200,
        parentSession: SessionId('root'),
        origin: 'side',
      },
    }),
    makeSnapshot('rw-keep', {
      formatStatus: 'current',
      path: rwKeepDir.path,
      header: {
        createdAt: 1300,
        parentSession: SessionId('root'),
        origin: 'rewind',
      },
    }),
    makeSnapshot('rw-keep-sub', {
      formatStatus: 'current',
      path: rwKeepSubDir.path,
      header: {
        createdAt: 1400,
        parentSession: SessionId('rw-keep'),
        origin: 'subagent',
      },
    }),
    makeSnapshot('rw-delete', {
      formatStatus: 'current',
      path: rwDeleteDir.path,
      header: {
        createdAt: 1500,
        parentSession: SessionId('root'),
        origin: 'rewind',
      },
    }),
    makeSnapshot('rw-delete-sub', {
      formatStatus: 'current',
      path: rwDeleteSubDir.path,
      header: {
        createdAt: 1600,
        parentSession: SessionId('rw-delete'),
        origin: 'subagent',
      },
    }),
  ]
  const env = createEnv({
    snapshots,
    archived: ['root'],
    live: ['root', 'sub'],
    tracked: ['root', 'sub'],
    titles: {
      root: 'Root Session',
      sub: 'Sub Session',
      side: 'Side Session',
      'rw-keep': 'Keep Rewind',
      'rw-keep-sub': 'Keep Child',
      'rw-delete': 'Delete Rewind',
      'rw-delete-sub': 'Delete Child',
    },
    workspaces: [
      makeWorkspace({
        id: 'ws-1',
        title: 'WS1',
        path: '/work/a',
        sessionIds: ['root', 'sub', 'rw-keep'],
        events,
      }),
      makeWorkspace({
        id: 'ws-2',
        title: 'WS2',
        path: '/work/z',
        sessionIds: ['root'],
        events,
      }),
    ],
    schedule,
    storage,
    events,
  })

  const result = await env.service.executeDelete({
    sessionIds: ['root'],
    rewindDecisions: { 'rw-keep': 'keep', 'rw-delete': 'delete' },
    deleteScheduleIds: ['t1', 'unrelated-schedule-id'],
  })

  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.keptRewindIds, ['rw-keep'])
  assert.deepEqual(result.releasedLiveIds, ['sub', 'root'])
  assert.deepEqual(env.tracker.disposed, ['sub', 'root'])
  assert.deepEqual(result.deletedScheduleIds, ['t1'])
  assert.deepEqual(schedule.calls.edit, ['t1'])
  assert.deepEqual(result.cleanedDomains, {
    session_projcache: 5,
    session_auto_resume: 2,
  })
  assert.deepEqual(
    result.deletedSessions.map((session) => ({
      sessionId: session.sessionId,
      role: session.role,
      freedBytes: session.freedBytes,
      missingOnDisk: session.missingOnDisk,
    })),
    [
      {
        sessionId: 'sub',
        role: 'cascade',
        freedBytes: 30,
        missingOnDisk: false,
      },
      {
        sessionId: 'side',
        role: 'cascade',
        freedBytes: 20,
        missingOnDisk: false,
      },
      {
        sessionId: 'rw-delete-sub',
        role: 'cascade',
        freedBytes: 13,
        missingOnDisk: false,
      },
      {
        sessionId: 'rw-delete',
        role: 'rewind',
        freedBytes: 12,
        missingOnDisk: false,
      },
      {
        sessionId: 'root',
        role: 'target',
        freedBytes: 140,
        missingOnDisk: false,
      },
    ],
  )
  assert.equal(result.freedBytes, 215)
  assert.deepEqual(env.onSessionsDeletedCalls, [
    ['sub', 'side', 'rw-delete-sub', 'rw-delete', 'root'],
  ])

  // Deleted directories are gone; kept rewind subtrees are intact and unmodified.
  assert.equal(await exists(rootDir.dir), false)
  assert.equal(await exists(subDir.dir), false)
  assert.equal(await exists(sideDir.dir), false)
  assert.equal(await exists(rwDeleteDir.dir), false)
  assert.equal(await exists(rwDeleteSubDir.dir), false)
  assert.equal(await exists(rwKeepDir.dir), true)
  assert.equal(await exists(rwKeepSubDir.dir), true)
  assert.equal(
    await readFile(join(rwKeepDir.dir, 'session.v4.jsonl.zstd'), 'utf8'),
    'K'.repeat(10),
  )
  assert.equal(
    await readFile(join(rwKeepSubDir.dir, 'session.v4.jsonl.zstd'), 'utf8'),
    'Q'.repeat(11),
  )

  // Storage-domain records for deleted sessions are gone; kept ones remain.
  const projcache = storage.sets.get('session_projcache')?.get('sessions')
  assert.ok(projcache)
  assert.deepEqual([...projcache].sort(), ['rw-keep'])
  const autoResume = storage.sets.get('session_auto_resume')?.get('running')
  assert.ok(autoResume)
  assert.equal(autoResume.size, 0)

  // Every deleted id was detached from every workspace and unarchived.
  const detachWs1 = events.filter((event) => event.startsWith('detach:ws-1:'))
  const detachWs2 = events.filter((event) => event.startsWith('detach:ws-2:'))
  assert.deepEqual(
    detachWs1.map((event) => event.slice('detach:ws-1:'.length)),
    ['sub', 'side', 'rw-delete-sub', 'rw-delete', 'root'],
  )
  assert.deepEqual(
    detachWs2.map((event) => event.slice('detach:ws-2:'.length)),
    ['sub', 'side', 'rw-delete-sub', 'rw-delete', 'root'],
  )
  assert.deepEqual(
    events
      .filter((event) => event.startsWith('unarchive:'))
      .map((event) => event.slice('unarchive:'.length)),
    ['sub', 'side', 'rw-delete-sub', 'rw-delete', 'root'],
  )

  // Leaf-to-root order: children are opened and removed before their parents.
  assert.deepEqual(
    events
      .filter((event) => event.startsWith('open:write:'))
      .map((event) => event.slice('open:write:'.length)),
    ['sub', 'side', 'rw-delete-sub', 'rw-delete', 'root'],
  )
  assert.deepEqual(
    events
      .filter((event) => event.startsWith('stat:'))
      .map((event) => event.slice('stat:'.length)),
    ['sub', 'side', 'rw-delete-sub', 'rw-delete', 'root'],
  )

  // Per-session ordering: stat -> open -> close -> detach -> unarchive -> domains.
  const indexOf = (needle: string): number => events.indexOf(needle)
  for (const id of ['sub', 'root']) {
    assert.ok(indexOf('stat:' + id) < indexOf('open:write:' + id))
    assert.ok(indexOf('open:write:' + id) < indexOf('close:' + id))
    assert.ok(indexOf('close:' + id) < indexOf('detach:ws-1:' + id))
    assert.ok(indexOf('detach:ws-1:' + id) < indexOf('unarchive:' + id))
    assert.ok(
      indexOf('unarchive:' + id) < indexOf('domain:session_projcache:' + id),
    )
  }
  assert.ok(indexOf('unarchive:root') < indexOf('schedule:delete:t1'))
})

test('executeDelete records SessionAlreadyOwnedError without deleting files', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-manager-owned-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const busyDir = await writeSessionDir(root, 'busy', {
    'session.v4.jsonl.zstd': 'B'.repeat(25),
  })
  const events: string[] = []
  const storage = makeStorage(
    { session_projcache: { sessions: ['busy'] } },
    events,
  )
  const env = createEnv({
    snapshots: [
      makeSnapshot('busy', {
        formatStatus: 'current',
        path: busyDir.path,
      }),
    ],
    archived: ['busy'],
    workspaces: [
      makeWorkspace({
        id: 'ws-1',
        title: 'WS1',
        path: '/work/a',
        sessionIds: ['busy'],
        events,
      }),
    ],
    storage,
    events,
    openImpl: async (id) => {
      throw new SessionAlreadyOwnedError(id)
    },
  })
  const result = await env.service.executeDelete({ sessionIds: ['busy'] })
  assert.deepEqual(result.deletedSessions, [])
  assert.equal(result.freedBytes, 0)
  assert.equal(result.errors.length, 1)
  assert.equal(result.errors[0].sessionId, 'busy')
  assert.equal(result.errors[0].code, 'session_already_owned')
  assert.match(result.errors[0].message, /already owned/)
  assert.equal(await exists(busyDir.dir), true)
  assert.equal(
    await readFile(join(busyDir.dir, 'session.v4.jsonl.zstd'), 'utf8'),
    'B'.repeat(25),
  )
  assert.deepEqual(
    events.filter((event) => event.startsWith('unarchive:')),
    [],
  )
  const projcache = storage.sets.get('session_projcache')?.get('sessions')
  assert.ok(projcache)
  assert.deepEqual([...projcache], ['busy'])
  assert.equal(events.includes('detach:ws-1:busy'), false)
  assert.deepEqual(env.onSessionsDeletedCalls, [])
})

test('executeDelete handles missing-on-disk archived sessions and validates targets', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-manager-missing-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const events: string[] = []
  const storage = makeStorage(
    { session_projcache: { sessions: ['ghost'] } },
    events,
  )
  const env = createEnv({
    snapshots: [],
    archived: ['ghost'],
    workspaces: [
      makeWorkspace({
        id: 'ws-1',
        title: 'WS1',
        path: '/work/a',
        sessionIds: ['ghost'],
        events,
      }),
    ],
    storage,
    events,
  })
  const inspected = await env.service.inspectDelete({
    sessionIds: ['ghost'],
  })
  assert.equal(inspected.targets.length, 1)
  assert.equal(inspected.targets[0].missingOnDisk, true)
  assert.equal(inspected.targets[0].path, null)
  assert.equal(inspected.targets[0].sizeBytes, 0)
  assert.equal(inspected.targets[0].workspaceId, 'ws-1')

  const result = await env.service.executeDelete({ sessionIds: ['ghost'] })
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.deletedSessions, [
    {
      sessionId: 'ghost',
      title: null,
      origin: null,
      role: 'target',
      freedBytes: 0,
      missingOnDisk: true,
    },
  ])
  assert.equal(result.freedBytes, 0)
  assert.equal(result.releasedLiveIds.length, 0)
  assert.deepEqual(env.onSessionsDeletedCalls, [['ghost']])
  assert.equal(
    env.persistence.calls.some((call) => call.startsWith('open:')),
    false,
  )
  assert.equal(events.includes('detach:ws-1:ghost'), true)
  assert.equal(events.includes('unarchive:ghost'), true)
  assert.deepEqual(result.cleanedDomains, { session_projcache: 1 })

  // Target validation failures.
  const snapshots = [
    makeSnapshot('not-archived', { formatStatus: 'current' }),
    makeSnapshot('sqlite', {
      formatStatus: 'current',
      noLocation: true,
      eventCount: 3,
    }),
  ]
  const validationEnv = createEnv({
    snapshots: [snapshots[0]],
    archived: [],
  })
  await assert.rejects(
    validationEnv.service.inspectDelete({ sessionIds: ['not-archived'] }),
    (error: unknown) => {
      assert.ok(error instanceof SessionNotArchivedError)
      assert.equal(error.code, 'session_not_archived')
      return true
    },
  )
  await assert.rejects(
    validationEnv.service.inspectDelete({ sessionIds: ['unknown'] }),
    (error: unknown) => {
      assert.ok(error instanceof SessionNotFoundError)
      assert.equal(error.code, 'session_not_found')
      return true
    },
  )
  await assert.rejects(
    validationEnv.service.inspectDelete({ sessionIds: [] }),
    (error: unknown) => {
      assert.ok(error instanceof SessionManagerError)
      assert.equal(error.code, 'invalid_request')
      return true
    },
  )

  const sqliteEnv = createEnv({
    snapshots: [snapshots[1]],
    archived: ['sqlite'],
  })
  const listed = await sqliteEnv.service.listArchived()
  assert.equal(listed.backend, 'unsupported')
  assert.deepEqual(listed.sessions, [])
  await assert.rejects(
    sqliteEnv.service.inspectDelete({ sessionIds: ['sqlite'] }),
    (error: unknown) => {
      assert.ok(error instanceof UnsupportedBackendError)
      assert.equal(error.code, 'unsupported_backend')
      return true
    },
  )
  await assert.rejects(
    sqliteEnv.service.executeDelete({ sessionIds: ['sqlite'] }),
    (error: unknown) => {
      assert.ok(error instanceof UnsupportedBackendError)
      assert.equal(error.code, 'unsupported_backend')
      return true
    },
  )
})

test('unarchiveSessions handles batch success, idempotent skip, partial errors, abort, and refreshSessions', async () => {
  const events: string[] = []
  const refreshed: string[][] = []
  const archived = [SessionId('s1'), SessionId('s2'), SessionId('s3')]
  const ctx = {
    sessionPersistence: new FakePersistence([], events),
    sessions: { get: () => undefined },
    sessionProjections: {
      getProjections: () => ({ values: {} }),
      getProjectionsFromCache: () => ({ values: {} }),
    },
    logger: {
      warn: () => {},
      error: () => {},
      info: () => {},
      debug: () => {},
    },
    get(name: string) {
      if (name === 'workspaceRegistry') {
        return {
          archivedSessionIds: archived,
          list: () => [],
          async unarchiveSession(sessionId: SessionId) {
            const id = String(sessionId)
            events.push('unarchive:' + id)
            if (id === 's2') {
              throw Object.assign(new Error('registry failure'), {
                code: 'unarchive_io',
              })
            }
            const idx = archived.findIndex((entry) => String(entry) === id)
            if (idx >= 0) archived.splice(idx, 1)
          },
        }
      }
      if (name === 'sessionQuery') {
        return {
          [Symbol.for('dsh-session-manager.workspace-search-engine')]: true,
          async refreshSessions(ids: readonly string[]) {
            refreshed.push([...ids])
            throw new Error('refresh should be best-effort')
          },
        }
      }
      return undefined
    },
  } as unknown as Context
  const tracker = new FakeTracker(new Map(), new Map())
  const service = new ArchiveDeleteService(ctx, {
    agentTracker: tracker as unknown as AgentDisposeTracker,
  })

  const result = await service.unarchiveSessions({
    sessionIds: ['s1', 's2', 's1', 'not-archived'],
  })
  assert.deepEqual(result.unarchivedSessionIds, ['s1'])
  assert.deepEqual(result.skippedSessionIds, ['not-archived'])
  assert.deepEqual(result.archivedSessionIds, ['s2', 's3'])
  assert.deepEqual(result.errors, [
    { sessionId: 's2', code: 'unarchive_io', message: 'registry failure' },
  ])
  assert.deepEqual(events, ['unarchive:s1', 'unarchive:s2'])
  assert.deepEqual(refreshed, [['s1']])

  // Aborted signal rejects immediately.
  const controller = new AbortController()
  controller.abort(new Error('cancelled'))
  await assert.rejects(
    service.unarchiveSessions({ sessionIds: ['s3'] }, controller.signal),
    /cancelled/,
  )

  // Missing workspaceRegistry throws UnsupportedBackendError.
  const noRegCtx = { ...ctx, get: () => undefined } as unknown as Context
  const noRegService = new ArchiveDeleteService(noRegCtx, {
    agentTracker: tracker as unknown as AgentDisposeTracker,
  })
  await assert.rejects(
    noRegService.unarchiveSessions({ sessionIds: ['s3'] }),
    UnsupportedBackendError,
  )
})
