import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import {
  access,
  chmod,
  link,
  mkdir,
  mkdtemp,
  rm,
  utimes,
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
import type { Session, SessionHeader } from '@deepseek-ai/dsh-session'
import {
  SessionPersistenceNotFoundError,
  SessionPersistenceRevision,
} from '@deepseek-ai/dsh-session-persistence'
import type {
  SessionHandle,
  SessionPersistenceSnapshot,
} from '@deepseek-ai/dsh-session-persistence'
import {
  WORKSPACE_SEARCH_ENGINE_TAG,
  registerRoutes,
  type WorkspaceSearchController,
} from '../src/server/routes.ts'
import {
  TaskNotFoundError,
  WorkspaceIndexDisabledError,
  WorkspaceNotFoundError,
  RollbackInProgressError,
  RollbackInheritedPrefixError,
  RollbackInvalidCutError,
  RollbackPlanStaleError,
  RollbackUnsupportedSessionError,
  SessionActiveError,
  SessionNotFoundError,
  UnsupportedBackendError,
} from '../src/server/errors.ts'
import { AgentDisposeTracker } from '../src/server/core/agent-tracker.ts'
import { ArchiveDeleteService } from '../src/server/delete/delete-service.ts'
import type { RollbackService } from '../src/server/rollback/rollback-service.ts'
import { AttachmentCleanupService } from '../src/server/attachments/attachment-service.ts'
import { UpgradeService } from '../src/server/upgrade/upgrade-service.ts'
import { OldGenerationService } from '../src/server/upgrade/old-generations.ts'
import { SessionSearchToolsManager } from '../src/server/tools/search-tools.ts'
import { apply, inject, name } from '../src/index.ts'
import {
  API_ENDPOINTS,
  API_METHODS,
  PLUGIN_ID,
  type ApiErr,
  type AdvancedSearchEventsResponse,
  type AdvancedSearchSessionsResponse,
  type CachedScanAttachmentsResponse,
  type CachedScanOldGenerationsResponse,
  type CancelPluginTaskResponse,
  type CancelWorkspaceIndexResponse,
  type CleanAttachmentsResponse,
  type CleanOldGenerationsResponse,
  type CompactSearchIndexResponse,
  type DeleteInspectResult,
  type ExecuteDeleteResponse,
  type GetPluginTasksResponse,
  type GetSearchIndexStatusResponse,
  type GetSearchToolPolicyResponse,
  type GetSessionToolPolicyResponse,
  type GetStatusResponse,
  type GetUpgradeJobResponse,
  type InspectDeleteResponse,
  type ListArchivedResponse,
  type ScanAttachmentsResponse,
  type ScanOldGenerationsResponse,
  type RetryTasksWorkerResponse,
  type ScanUpgradeResponse,
  type RollbackExecuteRequest,
  type RollbackExecuteResult,
  type RollbackInspectRequest,
  type RollbackInspectResult,
  type SessionManagerStatus,
  type StartAttachmentsScanResponse,
  type StartOldGenerationsScanResponse,
  type StartUpgradeResponse,
  type UnarchiveSessionsResponse,
  type UpdateSearchToolPolicyResponse,
  type UpdateSessionToolPolicyResponse,
  type WorkspaceIndexActionResponse,
  type CancelUpgradeResponse,
} from '../src/types.ts'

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
    revision: SessionPersistenceRevision(`rev-${id}`),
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
            path: options.path ?? `/data/${id}/session.v4.jsonl.zstd`,
          },
        }),
  }
}

function makeHandle(id: SessionId, header: SessionHeader): SessionHandle {
  return {
    id,
    header,
    inheritedEventCount: SessionLogOffset(0),
    access: 'write',
    read: async () => ({ eventState: 'detached', events: [] }),
    append: async () => {},
    flush: async () => {},
    close: async () => {},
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

  constructor(snapshots: SessionPersistenceSnapshot[] = []) {
    this.snapshots = snapshots
    for (const snapshot of snapshots) {
      this.byId.set(String(snapshot.header.id), snapshot)
    }
  }

  markCurrent(id: string): void {
    const snapshot = this.byId.get(id)
    if (snapshot === undefined) return
    const updated: SessionPersistenceSnapshot = {
      ...snapshot,
      formatStatus: 'current',
      location: { kind: 'jsonl', path: `/data/${id}/session.v4.jsonl.zstd` },
    }
    this.byId.set(id, updated)
    this.snapshots = this.snapshots.map((item) =>
      String(item.header.id) === id ? updated : item,
    )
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
    this.calls.push(`stat:${String(id)}`)
    if (this.statImpl !== undefined) return this.statImpl(id, options)
    return this.byId.get(String(id))
  }

  async open(
    id: SessionId,
    access: 'read' | 'write',
    options?: { signal?: AbortSignal },
  ): Promise<SessionHandle> {
    this.calls.push(`open:${access}:${String(id)}`)
    if (this.openImpl !== undefined) return this.openImpl(id, access, options)
    const snapshot = this.byId.get(String(id))
    if (snapshot === undefined) throw new SessionPersistenceNotFoundError(id)
    if (access === 'write') this.markCurrent(String(id))
    return makeHandle(id, snapshot.header)
  }
}

interface RegisteredRoute {
  path: string
  methods: readonly string[]
  requestBody: string
  fetch: (request: Request) => Promise<Response>
}

interface TestEnv {
  persistence: FakePersistence
  routes: Map<string, RegisteredRoute>
  upgrade: UpgradeService
  oldGenerations: OldGenerationService
  archiveDelete: ArchiveDeleteService
  attachments: AttachmentCleanupService
  tracker: AgentDisposeTracker
  detachCalls: Array<{ workspaceId: string; sessionId: string }>
  unarchiveCalls: string[]
  scheduleEditCalls: string[]
  call: (
    endpoint: keyof typeof API_ENDPOINTS,
    init?: { body?: string; query?: string },
  ) => Promise<Response>
  disposeEffects: () => Promise<void>
}

interface RouteScheduleTask {
  id: string
  title: string
  status: 'active' | 'paused' | 'ended'
  target: { kind: 'session' | 'new_once' | 'new'; sessionId?: string }
  involvedSessionIds: string[]
  scheduledAt: string
}

interface EnvOptions {
  snapshots?: SessionPersistenceSnapshot[]
  live?: Iterable<string>
  running?: Iterable<string>
  archived?: Iterable<string>
  cachedTitles?: Record<string, string>
  workspaces?: Array<{
    id: string
    title: string
    mainDirectory: string
    sessionIds?: string[]
  }>
  scheduleTasks?: RouteScheduleTask[]
  storageRecords?: Record<string, Record<string, string[]>>
  openImpl?: OpenImpl
  statImpl?: StatImpl
  listImpl?: ListImpl
  attachmentsRoot?: string
  sessionQuery?: unknown
  version?: string
  rollback?: RollbackService
}

function createEnv(options: EnvOptions = {}): TestEnv {
  const persistence = new FakePersistence(options.snapshots ?? [])
  if (options.openImpl !== undefined) persistence.openImpl = options.openImpl
  if (options.statImpl !== undefined) persistence.statImpl = options.statImpl
  if (options.listImpl !== undefined) persistence.listImpl = options.listImpl

  const routes = new Map<string, RegisteredRoute>()
  const effectDisposers: Array<() => unknown> = []
  const connection = {
    fetch: {
      register(route: RegisteredRoute) {
        routes.set(route.path, route)
        return async () => {
          routes.delete(route.path)
        }
      },
    },
  }
  const liveSessions = new Map<string, Session>()
  for (const id of options.live ?? []) {
    liveSessions.set(id, { id: SessionId(id) } as unknown as Session)
  }
  const runningIds = new Set(options.running ?? [])
  const archivedIds = [...(options.archived ?? [])].map((id) => SessionId(id))
  const detachCalls: Array<{ workspaceId: string; sessionId: string }> = []
  const unarchiveCalls: string[] = []
  const workspaceMainDirectories = new Map<string, string>()
  const workspaceList = (options.workspaces ?? []).map((workspace) => {
    const environmentId = `env-${workspace.id}`
    workspaceMainDirectories.set(environmentId, workspace.mainDirectory)
    return {
      id: workspace.id,
      title: workspace.title,
      defaultEnvironmentId: environmentId,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      sessionIds: (workspace.sessionIds ?? []).map((id) => SessionId(id)),
      getSessionHeaders: () => [],
      setTitle: async () => {},
      attachSession: async () => {},
      insertSessionBefore: async () => {},
      detachSession: async (sessionId: SessionId) => {
        detachCalls.push({
          workspaceId: workspace.id,
          sessionId: String(sessionId),
        })
      },
    }
  })
  const registry = {
    archivedSessionIds: archivedIds,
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
    async unarchiveSession(sessionId: SessionId) {
      const key = String(sessionId)
      unarchiveCalls.push(key)
      const index = archivedIds.findIndex((entry) => String(entry) === key)
      if (index >= 0) archivedIds.splice(index, 1)
    },
  }
  const scheduleTasks = [...(options.scheduleTasks ?? [])]
  const scheduleEditCalls: string[] = []
  const schedule =
    options.scheduleTasks === undefined
      ? undefined
      : {
          async catalog() {
            return scheduleTasks.map((task) => ({ ...task }))
          },
          async edit(request: { id: string; action: string }) {
            scheduleEditCalls.push(request.id)
            if (request.action === 'delete') {
              const index = scheduleTasks.findIndex(
                (task) => task.id === request.id,
              )
              if (index < 0) {
                return {
                  id: request.id,
                  deleted: false,
                  code: 'schedule_not_found',
                }
              }
              scheduleTasks.splice(index, 1)
              return { id: request.id, deleted: true }
            }
            return { id: request.id, code: 'schedule_conflict' }
          },
        }
  const storageSets = new Map<string, Map<string, Set<string>>>()
  for (const [domainName, tables] of Object.entries(
    options.storageRecords ?? {},
  )) {
    const tableMap = new Map<string, Set<string>>()
    for (const [tableName, ids] of Object.entries(tables)) {
      tableMap.set(tableName, new Set(ids))
    }
    storageSets.set(domainName, tableMap)
  }
  const storageDomain =
    options.storageRecords === undefined
      ? undefined
      : {
          get(domainName: string) {
            const tableMap = storageSets.get(domainName)
            if (tableMap === undefined) return undefined
            return {
              table(tableName: string) {
                const set = tableMap.get(tableName)
                if (set === undefined) {
                  throw new Error('unknown table ' + tableName)
                }
                return {
                  async delete(id: string) {
                    return set.delete(id)
                  },
                }
              },
            }
          },
        }
  const cachedTitles = new Map(Object.entries(options.cachedTitles ?? {}))
  const sessionProjections = {
    getProjections: () => ({ values: {} }),
    getProjectionsFromCache: (
      header: SessionHeader,
      keys?: readonly string[],
    ) => ({
      values:
        keys?.includes('title') === true
          ? { title: cachedTitles.get(String(header.id)) ?? null }
          : {},
    }),
  }
  const ctx = {
    sessionPersistence: persistence,
    sessions: {
      get: (id: SessionId) => liveSessions.get(String(id)),
      list: () => [...liveSessions.values()],
    },
    sessionProjections,
    connection,
    logger: {
      warn: () => {},
      error: () => {},
      info: () => {},
      debug: () => {},
    },
    on: () => () => {},
    inject: () => ({ dispose: async () => {} }),
    effect(execute: () => unknown) {
      const disposer = execute()
      if (typeof disposer === 'function') {
        effectDisposers.push(disposer as () => unknown)
      }
      return async () => {}
    },
    get(name: string) {
      if (name === 'connection') return connection
      if (name === 'sessionQuery') return options.sessionQuery
      if (name === 'workspaceRegistry') return registry
      if (name === 'schedule') return schedule
      if (name === 'storageDomain') return storageDomain
      if (name === 'attachments') {
        return options.attachmentsRoot === undefined
          ? undefined
          : { root: options.attachmentsRoot }
      }
      if (name === 'agents') {
        return {
          get: (id: SessionId) =>
            runningIds.has(String(id)) ? { status: 'running' } : undefined,
          list: () =>
            [...runningIds].map((id) => ({
              id: SessionId(id),
              status: 'running',
            })),
        }
      }
      return undefined
    },
  } as unknown as Context
  const upgrade = new UpgradeService(ctx)
  const oldGenerations = new OldGenerationService(ctx)
  const tracker = new AgentDisposeTracker()
  tracker.install(ctx)
  const archiveDelete = new ArchiveDeleteService(ctx, {
    agentTracker: tracker,
  })
  const attachments = new AttachmentCleanupService(ctx)
  const searchTools = new SessionSearchToolsManager(ctx)
  searchTools.start()
  registerRoutes(ctx, {
    upgrade,
    oldGenerations,
    archiveDelete,
    attachments,
    searchTools,
    ...(options.rollback === undefined ? {} : { rollback: options.rollback }),
    ...(options.version === undefined ? {} : { version: options.version }),
  })
  const env: TestEnv = {
    persistence,
    routes,
    upgrade,
    oldGenerations,
    archiveDelete,
    attachments,
    tracker,
    detachCalls,
    unarchiveCalls,
    scheduleEditCalls,
    call: (endpoint, init) => callRoute(routes, endpoint, init),
    disposeEffects: async () => {
      await searchTools.dispose()
      for (const disposer of effectDisposers.splice(0).reverse()) {
        await disposer()
      }
    },
  }
  return env
}

async function callRoute(
  routes: Map<string, RegisteredRoute>,
  endpoint: keyof typeof API_ENDPOINTS,
  init: { body?: string; query?: string } = {},
): Promise<Response> {
  const route = routes.get(API_ENDPOINTS[endpoint])
  assert.ok(route, `route ${endpoint} must be registered`)
  const method = API_METHODS[endpoint]
  assert.ok(
    route.methods.includes(method),
    `route ${endpoint} must support ${method} (got ${route.methods.join(', ')})`,
  )
  assert.equal(route.requestBody, 'buffered')
  const request = new Request(
    `http://127.0.0.1:3080${route.path}${init.query ?? ''}`,
    {
      method,
      ...(init.body === undefined
        ? {}
        : {
            body: init.body,
            headers: { 'content-type': 'application/json' },
          }),
    },
  )
  return route.fetch(request)
}

async function readJson<T>(response: Response): Promise<T> {
  assert.equal(
    response.headers.get('content-type'),
    'application/json; charset=utf-8',
  )
  assert.equal(response.headers.get('cache-control'), 'no-store')
  return (await response.json()) as T
}

async function readErr(response: Response): Promise<ApiErr> {
  const body = await readJson<ApiErr>(response)
  assert.equal(body.ok, false)
  return body
}

function abortError(): Error {
  const error = new Error('aborted')
  error.name = 'AbortError'
  return error
}

async function waitForJobRoute(
  env: TestEnv,
  timeoutMs = 2000,
): Promise<GetUpgradeJobResponse['data']> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const response = await env.call('getUpgradeJob')
    assert.equal(response.status, 200)
    const body = await readJson<GetUpgradeJobResponse>(response)
    assert.equal(body.ok, true)
    if (body.data.status !== 'running') return body.data
    await new Promise<void>((resolve) => setTimeout(resolve, 1))
  }
  throw new Error('upgrade job did not settle in time')
}

async function writeFixtureFile(
  path: string,
  content: string | Buffer,
): Promise<number> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, content)
  return Buffer.byteLength(content)
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

function attachmentHash(prefix: string, filler: string): string {
  return (prefix + filler.repeat(64)).slice(0, 64)
}

function attachmentIdOf(hash: string): string {
  return `sha256:${hash}`
}

function makePngFixture(width: number, height: number): Buffer {
  const buf = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12, 'ascii')
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  buf[24] = 8
  buf[25] = 6
  return buf
}

function userMessageEventWithAttachment(
  attachmentId: string,
): Record<string, unknown> {
  return {
    seq: 1,
    type: 'user/message',
    data: {
      message: {
        id: 'message-1',
        role: 'user',
        content: [{ type: 'image', attachment: { attachmentId } }],
      },
    },
  }
}

async function writeRouteSessionDir(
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
    bytes += await writeFixtureFile(join(dir, relative), content)
  }
  return { dir, path: join(dir, 'session.v4.jsonl.zstd'), bytes }
}

function makeRollbackInspectResult(
  overrides: Partial<RollbackInspectResult> = {},
): RollbackInspectResult {
  return {
    sessionId: 'current',
    sessionTitle: 'Current Session',
    origin: null,
    cutSeq: 0,
    truncateBeforeSeq: 0,
    isFirstUserMessageReset: true,
    rewritesInheritedPrefix: false,
    appendsInheritedMarker: false,
    appendsCancelSplice: false,
    messageId: 'm1',
    messagePreview: 'hello',
    recalledText: 'hello',
    hasNonTextAttachments: false,
    removedTurns: 1,
    removedMessages: 1,
    removedEvents: 1,
    requiresUpgradeToV4: false,
    confirmationLevel: 'L2',
    deletedSubagents: [],
    deletedSideSessions: [],
    preservedSubagents: [],
    preservedDerivedSessions: [],
    activeSchedules: [],
    blockers: [],
    canExecute: true,
    planHash: 'plan-hash-1',
    ...overrides,
  }
}

function makeRollbackExecuteResult(
  overrides: Partial<RollbackExecuteResult> = {},
): RollbackExecuteResult {
  return {
    sessionId: 'current',
    cutSeq: 0,
    truncateBeforeSeq: 0,
    isFirstUserMessageReset: true,
    upgradedToV4: false,
    removedEvents: 1,
    removedTurns: 1,
    remainingEvents: 0,
    recalledText: 'hello',
    deletedSubagentIds: [],
    deletedSideSessionIds: [],
    warnings: [],
    ...overrides,
  }
}

test('registers all routes and removes them through the effect disposer', async () => {
  const env = createEnv({
    snapshots: [makeSnapshot('current', { formatStatus: 'current' })],
  })
  assert.equal(env.routes.size, 31)
  for (const [key, path] of Object.entries(API_ENDPOINTS)) {
    const route = env.routes.get(path)
    assert.ok(route, `missing route ${path}`)
    const method = API_METHODS[key as keyof typeof API_METHODS]
    assert.ok(
      route.methods.includes(method),
      `route ${path} must support ${method} (got ${route.methods.join(', ')})`,
    )
    assert.equal(route.requestBody, 'buffered')
  }
  await env.disposeEffects()
  assert.equal(env.routes.size, 0)
})

test('GET /status reports backend, capabilities, version, and no-store caching', async () => {
  const env = createEnv({
    version: '9.8.7',
    snapshots: [makeSnapshot('current', { formatStatus: 'current' })],
    attachmentsRoot: '/attachments-test',
  })
  const response = await env.call('getStatus')
  assert.equal(response.status, 200)
  const body = await readJson<GetStatusResponse>(response)
  assert.equal(body.ok, true)
  const status: SessionManagerStatus = body.data
  assert.equal(status.pluginId, PLUGIN_ID)
  assert.equal(status.version, '9.8.7')
  assert.equal(status.backend, 'jsonl')
  assert.equal(status.backendDetail, null)
  assert.deepEqual(status.capabilities, {
    upgrade: true,
    oldGenerationsCleanup: true,
    archiveDelete: true,
    attachmentCleanup: true,
    rollback: false,
    workspaceSearch: false,
  })
  assert.equal(status.upgradeJob, null)
})

test('GET /status reports unsupported SQLite backends and internal errors', async () => {
  const sqliteEnv = createEnv({
    snapshots: [
      makeSnapshot('sqlite', {
        formatStatus: 'current',
        noLocation: true,
        eventCount: 7,
      }),
    ],
  })
  const sqliteResponse = await sqliteEnv.call('getStatus')
  assert.equal(sqliteResponse.status, 200)
  const sqliteBody = await readJson<GetStatusResponse>(sqliteResponse)
  assert.equal(sqliteBody.ok, true)
  assert.equal(sqliteBody.data.backend, 'unsupported')
  assert.equal(typeof sqliteBody.data.backendDetail, 'string')
  assert.equal(sqliteBody.data.capabilities.upgrade, false)
  assert.equal(sqliteBody.data.capabilities.oldGenerationsCleanup, false)
  assert.equal(sqliteBody.data.capabilities.archiveDelete, false)
  assert.equal(sqliteBody.data.capabilities.attachmentCleanup, false)

  const failingEnv = createEnv({
    listImpl: async () => {
      throw new Error('storage exploded')
    },
  })
  const failingResponse = await failingEnv.call('getStatus')
  assert.equal(failingResponse.status, 500)
  const error = await readErr(failingResponse)
  assert.equal(error.code, 'internal_error')
  assert.equal(error.error, 'storage exploded')
})

test('upgrade scan/run/job routes execute a job and report progress', async () => {
  const env = createEnv({
    snapshots: [
      makeSnapshot('parent', {
        formatStatus: 'migration-required',
        path: '/data/parent/session.v3.jsonl.zstd',
        header: { createdAt: 1000 },
      }),
      makeSnapshot('child', {
        formatStatus: 'migration-required',
        path: '/data/child/session.v3.jsonl.zstd',
        header: { createdAt: 2000, parentSession: SessionId('parent') },
      }),
      makeSnapshot('current', { formatStatus: 'current' }),
    ],
  })
  const scanResponse = await env.call('scanUpgrade')
  assert.equal(scanResponse.status, 200)
  const scanBody = await readJson<ScanUpgradeResponse>(scanResponse)
  assert.equal(scanBody.ok, true)
  assert.equal(scanBody.data.backend, 'jsonl')
  assert.equal(scanBody.data.totalSessions, 3)
  assert.equal(scanBody.data.currentSessions, 1)
  assert.equal(scanBody.data.targetVersion, 4)
  assert.deepEqual(
    scanBody.data.candidates.map((candidate) => candidate.sessionId),
    ['child', 'parent'],
  )

  const idleResponse = await env.call('getUpgradeJob')
  assert.equal(idleResponse.status, 200)
  const idleBody = await readJson<GetUpgradeJobResponse>(idleResponse)
  assert.equal(idleBody.ok, true)
  assert.equal(idleBody.data.status, 'idle')
  assert.equal(idleBody.data.startedAt, null)
  assert.deepEqual(idleBody.data.results, [])

  const runResponse = await env.call('startUpgrade', { body: '{}' })
  assert.equal(runResponse.status, 200)
  const runBody = await readJson<StartUpgradeResponse>(runResponse)
  assert.equal(runBody.ok, true)
  assert.equal(runBody.data.status, 'running')
  assert.equal(runBody.data.total, 2)
  assert.equal(runBody.data.requestedIds, null)

  const final = await waitForJobRoute(env)
  assert.equal(final.status, 'completed')
  assert.equal(final.succeeded, 2)
  assert.equal(final.failed, 0)
  assert.equal(final.completed, 2)
  assert.deepEqual(
    final.results.map((result) => result.sessionId),
    ['child', 'parent'],
  )
  assert.deepEqual(
    final.results.map((result) => result.outcome),
    ['upgraded', 'upgraded'],
  )
  assert.deepEqual(
    env.persistence.calls.filter((call) => call.startsWith('open:')),
    ['open:write:child', 'open:write:parent'],
  )

  // Status now embeds the compact job summary.
  const statusResponse = await env.call('getStatus')
  const statusBody = await readJson<GetStatusResponse>(statusResponse)
  assert.equal(statusBody.ok, true)
  assert.equal(statusBody.data.upgradeJob?.status, 'completed')
  assert.equal(statusBody.data.upgradeJob?.succeeded, 2)
  assert.equal(statusBody.data.upgradeJob?.total, 2)
})

test('upgrade routes reject malformed bodies, unsupported backends, and concurrent jobs', async () => {
  const env = createEnv({
    snapshots: [
      makeSnapshot('parent', {
        formatStatus: 'migration-required',
        path: '/data/parent/session.v3.jsonl.zstd',
        header: { createdAt: 1000 },
      }),
    ],
  })
  const badBodies = [
    '{not json',
    '[]',
    'null',
    '42',
    '{"sessionIds": "parent"}',
    '{"sessionIds": [1]}',
    '{"sessionIds": [""]}',
    '{"sessionIds": ["   "]}',
  ]
  for (const body of badBodies) {
    const response = await env.call('startUpgrade', { body })
    assert.equal(response.status, 400, `body ${body} must be rejected`)
    const error = await readErr(response)
    assert.equal(error.code, 'invalid_request')
  }
  assert.equal(env.upgrade.getJob().status, 'idle')

  const cancelBad = await env.call('cancelUpgrade', { body: '{bad' })
  assert.equal(cancelBad.status, 400)
  assert.equal((await readErr(cancelBad)).code, 'invalid_request')

  // Idle cancel is a harmless no-op.
  const idleCancel = await env.call('cancelUpgrade', { body: '{}' })
  assert.equal(idleCancel.status, 200)
  const idleCancelBody = await readJson<CancelUpgradeResponse>(idleCancel)
  assert.equal(idleCancelBody.ok, true)
  assert.equal(idleCancelBody.data.status, 'idle')

  const unsupportedEnv = createEnv({
    snapshots: [
      makeSnapshot('sqlite', {
        formatStatus: 'current',
        noLocation: true,
        eventCount: 2,
      }),
    ],
  })
  const unsupportedRun = await unsupportedEnv.call('startUpgrade', {
    body: '{}',
  })
  assert.equal(unsupportedRun.status, 400)
  const unsupportedError = await readErr(unsupportedRun)
  assert.equal(unsupportedError.code, 'unsupported_backend')

  // A blocked open lets the first job stay running so a second start conflicts.
  const gatedEnv = createEnv({
    snapshots: [
      makeSnapshot('s1', {
        formatStatus: 'migration-required',
        path: '/data/s1/session.v3.jsonl.zstd',
      }),
    ],
    openImpl: async (_id, _access, options) => {
      await new Promise<void>((_resolve, reject) => {
        if (options?.signal?.aborted) {
          reject(abortError())
          return
        }
        options?.signal?.addEventListener('abort', () => reject(abortError()), {
          once: true,
        })
      })
      throw new Error('unreachable')
    },
  })
  const firstRun = await gatedEnv.call('startUpgrade', { body: '{}' })
  assert.equal(firstRun.status, 200)
  const firstBody = await readJson<StartUpgradeResponse>(firstRun)
  assert.equal(firstBody.ok, true)
  assert.equal(firstBody.data.status, 'running')

  const secondRun = await gatedEnv.call('startUpgrade', { body: '{}' })
  assert.equal(secondRun.status, 409)
  const conflict = await readErr(secondRun)
  assert.equal(conflict.code, 'job_already_running')

  const cancelResponse = await gatedEnv.call('cancelUpgrade', { body: '{}' })
  assert.equal(cancelResponse.status, 200)
  const cancelBody = await readJson<CancelUpgradeResponse>(cancelResponse)
  assert.equal(cancelBody.ok, true)
  assert.equal(cancelBody.data.status, 'cancelled')
  assert.equal(cancelBody.data.cancelRequested, true)

  const jobResponse = await gatedEnv.call('getUpgradeJob')
  const jobBody = await readJson<GetUpgradeJobResponse>(jobResponse)
  assert.equal(jobBody.ok, true)
  assert.equal(jobBody.data.status, 'cancelled')
})

test('old-generation scan and clean routes operate on real files', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-manager-routes-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const dir = join(root, 'session-a')
  const v0 = await writeFixtureFile(
    join(dir, 'session.jsonl.zstd'),
    '0'.repeat(10),
  )
  const v3 = await writeFixtureFile(
    join(dir, 'session.v3.jsonl.zstd'),
    '3'.repeat(20),
  )
  await writeFixtureFile(join(dir, 'session.v4.jsonl.zstd'), '4'.repeat(30))
  await writeFixtureFile(join(dir, 'session.lock'), 'l')
  await writeFixtureFile(join(dir, 'session.v3.jsonl.zstd.tmp'), 't')
  await writeFixtureFile(join(dir, 'session.v2.jsonl'), 'p'.repeat(5))
  const snapshot = makeSnapshot('session-a', {
    formatStatus: 'current',
    path: join(dir, 'session.v4.jsonl.zstd'),
    header: { cwd: '/work/a' },
  })
  const env = createEnv({
    snapshots: [snapshot],
    cachedTitles: { 'session-a': 'Route test session' },
  })

  const scanResponse = await env.call('scanOldGenerations')
  assert.equal(scanResponse.status, 200)
  const scanBody = await readJson<ScanOldGenerationsResponse>(scanResponse)
  assert.equal(scanBody.ok, true)
  assert.equal(scanBody.data.backend, 'jsonl')
  assert.equal(scanBody.data.totalFiles, 2)
  assert.equal(scanBody.data.totalBytes, v0 + v3)
  assert.equal(scanBody.data.sessions.length, 1)
  assert.equal(scanBody.data.sessions[0].sessionId, 'session-a')
  assert.equal(scanBody.data.sessions[0].title, 'Route test session')
  assert.equal(scanBody.data.sessions[0].cwd, '/work/a')
  assert.deepEqual(
    scanBody.data.sessions[0].files.map((file) => file.name),
    ['session.jsonl.zstd', 'session.v3.jsonl.zstd'],
  )

  const badJson = await env.call('cleanOldGenerations', { body: '{bad' })
  assert.equal(badJson.status, 400)
  assert.equal((await readErr(badJson)).code, 'invalid_request')
  const badIds = await env.call('cleanOldGenerations', {
    body: '{"sessionIds": "session-a"}',
  })
  assert.equal(badIds.status, 400)
  assert.equal((await readErr(badIds)).code, 'invalid_request')

  // A live session is skipped conservatively and its files remain.
  const liveEnv = createEnv({
    snapshots: [snapshot],
    live: ['session-a'],
  })
  const liveClean = await liveEnv.call('cleanOldGenerations', {
    body: '{"sessionIds": ["session-a"]}',
  })
  assert.equal(liveClean.status, 200)
  const liveBody = await readJson<CleanOldGenerationsResponse>(liveClean)
  assert.equal(liveBody.ok, true)
  assert.equal(liveBody.data.deletedFiles, 0)
  assert.equal(liveBody.data.skipped.length, 1)
  assert.equal(liveBody.data.skipped[0].reason, 'in_use')
  assert.equal(await exists(join(dir, 'session.v3.jsonl.zstd')), true)

  const cleanResponse = await env.call('cleanOldGenerations', { body: '{}' })
  assert.equal(cleanResponse.status, 200)
  const cleanBody = await readJson<CleanOldGenerationsResponse>(cleanResponse)
  assert.equal(cleanBody.ok, true)
  assert.equal(cleanBody.data.deletedFiles, 2)
  assert.equal(cleanBody.data.freedBytes, v0 + v3)
  assert.deepEqual(cleanBody.data.cleanedSessionIds, ['session-a'])
  assert.equal(cleanBody.data.errors.length, 0)
  assert.equal(await exists(join(dir, 'session.jsonl.zstd')), false)
  assert.equal(await exists(join(dir, 'session.v3.jsonl.zstd')), false)
  assert.equal(await exists(join(dir, 'session.v4.jsonl.zstd')), true)
  assert.equal(await exists(join(dir, 'session.lock')), true)
  assert.equal(await exists(join(dir, 'session.v3.jsonl.zstd.tmp')), true)
  assert.equal(await exists(join(dir, 'session.v2.jsonl')), true)

  // An empty body is accepted as an empty request and finds nothing left.
  const emptyBody = await env.call('cleanOldGenerations')
  assert.equal(emptyBody.status, 200)
  const emptyBodyJson = await readJson<CleanOldGenerationsResponse>(emptyBody)
  assert.equal(emptyBodyJson.ok, true)
  assert.equal(emptyBodyJson.data.deletedFiles, 0)

  const unsupportedEnv = createEnv({
    snapshots: [
      makeSnapshot('sqlite', {
        formatStatus: 'current',
        noLocation: true,
        eventCount: 1,
      }),
    ],
  })
  const unsupportedScan = await unsupportedEnv.call('scanOldGenerations')
  assert.equal(unsupportedScan.status, 200)
  const unsupportedScanBody =
    await readJson<ScanOldGenerationsResponse>(unsupportedScan)
  assert.equal(unsupportedScanBody.ok, true)
  assert.equal(unsupportedScanBody.data.backend, 'unsupported')
  assert.deepEqual(unsupportedScanBody.data.sessions, [])

  const unsupportedClean = await unsupportedEnv.call('cleanOldGenerations', {
    body: '{}',
  })
  assert.equal(unsupportedClean.status, 400)
  const unsupportedError = await readErr(unsupportedClean)
  assert.equal(unsupportedError.code, 'unsupported_backend')
})

test('archive delete routes list, inspect, and execute archived sessions', async (t: TestContext) => {
  const root = await mkdtemp(
    join(tmpdir(), 'dsh-session-manager-routes-delete-'),
  )
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const rootDir = await writeRouteSessionDir(root, 'root', {
    'session.v4.jsonl.zstd': 'R'.repeat(100),
  })
  const subDir = await writeRouteSessionDir(root, 'sub', {
    'session.v4.jsonl.zstd': 'S'.repeat(30),
  })
  const rwDir = await writeRouteSessionDir(root, 'rw', {
    'session.v4.jsonl.zstd': 'W'.repeat(12),
  })
  const env = createEnv({
    snapshots: [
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
      makeSnapshot('rw', {
        formatStatus: 'current',
        path: rwDir.path,
        header: {
          createdAt: 1200,
          parentSession: SessionId('root'),
          origin: 'rewind',
        },
      }),
    ],
    archived: ['root'],
    cachedTitles: { root: 'Root', sub: 'Sub', rw: 'Rewind' },
    workspaces: [
      {
        id: 'ws-1',
        title: 'WS1',
        mainDirectory: '/work/a',
        sessionIds: ['root'],
      },
    ],
    scheduleTasks: [
      {
        id: 't1',
        title: 'Required task',
        status: 'active',
        target: { kind: 'session', sessionId: 'root' },
        involvedSessionIds: ['root'],
        scheduledAt: '2026-01-01T00:00:00.000Z',
      },
    ],
    storageRecords: {
      session_projcache: { sessions: ['root', 'sub'] },
    },
  })

  const listResponse = await env.call('listArchived')
  assert.equal(listResponse.status, 200)
  const listBody = await readJson<ListArchivedResponse>(listResponse)
  assert.equal(listBody.ok, true)
  assert.equal(listBody.data.backend, 'jsonl')
  assert.equal(listBody.data.sessions.length, 1)
  const archivedItem = listBody.data.sessions[0]
  assert.equal(archivedItem.sessionId, 'root')
  assert.equal(archivedItem.title, 'Root')
  assert.equal(archivedItem.workspaceId, 'ws-1')
  assert.equal(archivedItem.workspaceTitle, 'WS1')
  assert.equal(archivedItem.sizeBytes, rootDir.bytes)
  assert.deepEqual(archivedItem.descendants, {
    subagentCount: 1,
    sideCount: 0,
    rewindCount: 1,
  })

  const inspectResponse = await env.call('inspectDelete', {
    body: JSON.stringify({ sessionIds: ['root'] }),
  })
  assert.equal(inspectResponse.status, 200)
  const inspectBody = await readJson<InspectDeleteResponse>(inspectResponse)
  assert.equal(inspectBody.ok, true)
  const inspect: DeleteInspectResult = inspectBody.data
  assert.deepEqual(
    inspect.targets.map((target) => target.sessionId),
    ['root'],
  )
  assert.deepEqual(
    inspect.cascade.map((item) => item.sessionId),
    ['sub'],
  )
  assert.equal(inspect.rewindBlockers.length, 1)
  assert.equal(inspect.rewindBlockers[0].sessionId, 'rw')
  assert.equal(inspect.rewindBlockers[0].selectedForDelete, false)
  assert.equal(inspect.scheduleBlockers.length, 1)
  assert.equal(inspect.scheduleBlockers[0].id, 't1')
  assert.equal(inspect.scheduleBlockers[0].required, true)
  assert.deepEqual(inspect.activeBlockers, [])
  assert.equal(inspect.summary.targetCount, 1)
  assert.equal(inspect.summary.cascadeSubagentCount, 1)
  assert.equal(inspect.summary.requiredScheduleCount, 1)
  assert.equal(inspect.summary.totalDeleteCount, 2)
  assert.equal(inspect.summary.totalBytes, rootDir.bytes + subDir.bytes)
  assert.equal(inspect.summary.canExecute, true)
  assert.equal(inspect.summary.hasRewindBlockers, true)

  const selectedInspectResponse = await env.call('inspectDelete', {
    body: JSON.stringify({
      sessionIds: ['root'],
      deleteRewindIds: ['rw'],
    }),
  })
  assert.equal(selectedInspectResponse.status, 200)
  const selectedBody = await readJson<InspectDeleteResponse>(
    selectedInspectResponse,
  )
  assert.equal(selectedBody.ok, true)
  assert.equal(selectedBody.data.rewindBlockers[0].selectedForDelete, true)
  assert.equal(selectedBody.data.summary.totalDeleteCount, 3)

  const executeResponse = await env.call('executeDelete', {
    body: JSON.stringify({
      sessionIds: ['root'],
      rewindDecisions: { rw: 'keep' },
      deleteScheduleIds: ['t1'],
    }),
  })
  assert.equal(executeResponse.status, 200)
  const executeBody = await readJson<ExecuteDeleteResponse>(executeResponse)
  assert.equal(executeBody.ok, true)
  assert.deepEqual(executeBody.data.errors, [])
  assert.deepEqual(executeBody.data.keptRewindIds, ['rw'])
  assert.deepEqual(
    executeBody.data.deletedSessions.map((session) => session.sessionId),
    ['sub', 'root'],
  )
  assert.deepEqual(
    executeBody.data.deletedSessions.map((session) => session.role),
    ['cascade', 'target'],
  )
  assert.equal(executeBody.data.freedBytes, rootDir.bytes + subDir.bytes)
  assert.deepEqual(executeBody.data.deletedScheduleIds, ['t1'])
  assert.deepEqual(executeBody.data.releasedLiveIds, [])
  assert.deepEqual(executeBody.data.cleanedDomains, {
    session_projcache: 2,
  })
  assert.equal(await exists(rootDir.dir), false)
  assert.equal(await exists(subDir.dir), false)
  assert.equal(await exists(rwDir.dir), true)
  assert.deepEqual(
    env.detachCalls.map((call) => call.workspaceId + ':' + call.sessionId),
    ['ws-1:sub', 'ws-1:root'],
  )
  assert.deepEqual(env.unarchiveCalls, ['sub', 'root'])
  assert.deepEqual(env.scheduleEditCalls, ['t1'])
})

test('delete routes validate bodies and map service errors to HTTP statuses', async () => {
  const env = createEnv({
    snapshots: [makeSnapshot('not-archived', { formatStatus: 'current' })],
    archived: [],
  })
  const badInspectBodies = [
    '{bad',
    '[]',
    'null',
    '{}',
    '{"sessionIds":[]}',
    '{"sessionIds":"not-archived"}',
    '{"sessionIds":[1]}',
    '{"sessionIds":[""]}',
    '{"sessionIds":["   "]}',
    '{"sessionIds":["not-archived"],"deleteRewindIds":"x"}',
    '{"sessionIds":["not-archived"],"deleteRewindIds":[1]}',
    '{"sessionIds":["not-archived"],"deleteRewindIds":[""]}',
  ]
  for (const body of badInspectBodies) {
    const response = await env.call('inspectDelete', { body })
    assert.equal(response.status, 400, 'inspect body ' + body)
    assert.equal((await readErr(response)).code, 'invalid_request')
  }
  const badExecuteBodies = [
    '{bad',
    '[]',
    '{}',
    '{"sessionIds":[]}',
    '{"sessionIds":"x"}',
    '{"sessionIds":["not-archived"],"rewindDecisions":[]}',
    '{"sessionIds":["not-archived"],"rewindDecisions":null}',
    '{"sessionIds":["not-archived"],"rewindDecisions":{"rw":"maybe"}}',
    '{"sessionIds":["not-archived"],"deleteScheduleIds":"t1"}',
    '{"sessionIds":["not-archived"],"deleteScheduleIds":[1]}',
  ]
  for (const body of badExecuteBodies) {
    const response = await env.call('executeDelete', { body })
    assert.equal(response.status, 400, 'execute body ' + body)
    assert.equal((await readErr(response)).code, 'invalid_request')
  }

  const notArchived = await env.call('inspectDelete', {
    body: '{"sessionIds":["not-archived"]}',
  })
  assert.equal(notArchived.status, 400)
  const notArchivedError = await readErr(notArchived)
  assert.equal(notArchivedError.code, 'session_not_archived')
  assert.equal(notArchivedError.details?.sessionId, 'not-archived')

  const notFound = await env.call('inspectDelete', {
    body: '{"sessionIds":["missing"]}',
  })
  assert.equal(notFound.status, 404)
  assert.equal((await readErr(notFound)).code, 'session_not_found')

  const confirmEnv = createEnv({
    snapshots: [
      makeSnapshot('root', { formatStatus: 'current' }),
      makeSnapshot('rw', {
        formatStatus: 'current',
        header: {
          parentSession: SessionId('root'),
          origin: 'rewind',
        },
      }),
    ],
    archived: ['root'],
    scheduleTasks: [
      {
        id: 't1',
        title: 'Required task',
        status: 'active',
        target: { kind: 'session', sessionId: 'root' },
        involvedSessionIds: ['root'],
        scheduledAt: '2026-01-01T00:00:00.000Z',
      },
    ],
  })
  const missingRewind = await confirmEnv.call('executeDelete', {
    body: '{"sessionIds":["root"]}',
  })
  assert.equal(missingRewind.status, 409)
  const missingRewindError = await readErr(missingRewind)
  assert.equal(missingRewindError.code, 'confirmation_required')
  assert.deepEqual(missingRewindError.details?.missingRewindIds, ['rw'])

  const missingSchedule = await confirmEnv.call('executeDelete', {
    body: '{"sessionIds":["root"],"rewindDecisions":{"rw":"keep"}}',
  })
  assert.equal(missingSchedule.status, 409)
  const missingScheduleError = await readErr(missingSchedule)
  assert.equal(missingScheduleError.code, 'confirmation_required')
  assert.deepEqual(missingScheduleError.details?.missingScheduleIds, ['t1'])

  const runningEnv = createEnv({
    snapshots: [
      makeSnapshot('root', { formatStatus: 'current' }),
      makeSnapshot('rw', {
        formatStatus: 'current',
        header: {
          parentSession: SessionId('root'),
          origin: 'rewind',
        },
      }),
    ],
    archived: ['root'],
    running: ['root'],
    scheduleTasks: [
      {
        id: 't1',
        title: 'Required task',
        status: 'active',
        target: { kind: 'session', sessionId: 'root' },
        involvedSessionIds: ['root'],
        scheduledAt: '2026-01-01T00:00:00.000Z',
      },
    ],
  })
  const active = await runningEnv.call('executeDelete', {
    body: JSON.stringify({
      sessionIds: ['root'],
      rewindDecisions: { rw: 'keep' },
      deleteScheduleIds: ['t1'],
    }),
  })
  assert.equal(active.status, 409)
  const activeError = await readErr(active)
  assert.equal(activeError.code, 'session_active')
  const blockers = activeError.details?.blockers as Array<{ kind: string }>
  assert.ok(Array.isArray(blockers))
  assert.equal(
    blockers.some((blocker) => blocker.kind === 'agent_running'),
    true,
  )

  const sqliteEnv = createEnv({
    snapshots: [
      makeSnapshot('sqlite', {
        formatStatus: 'current',
        noLocation: true,
        eventCount: 2,
      }),
    ],
    archived: ['sqlite'],
  })
  const listSqlite = await sqliteEnv.call('listArchived')
  assert.equal(listSqlite.status, 200)
  const listSqliteBody = await readJson<ListArchivedResponse>(listSqlite)
  assert.equal(listSqliteBody.ok, true)
  assert.equal(listSqliteBody.data.backend, 'unsupported')
  assert.deepEqual(listSqliteBody.data.sessions, [])

  const inspectSqlite = await sqliteEnv.call('inspectDelete', {
    body: '{"sessionIds":["sqlite"]}',
  })
  assert.equal(inspectSqlite.status, 400)
  assert.equal((await readErr(inspectSqlite)).code, 'unsupported_backend')

  const executeSqlite = await sqliteEnv.call('executeDelete', {
    body: '{"sessionIds":["sqlite"]}',
  })
  assert.equal(executeSqlite.status, 400)
  assert.equal((await readErr(executeSqlite)).code, 'unsupported_backend')
})

test('execute delete route reports delete_in_progress while another deletion runs', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-manager-routes-busy-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const rootDir = await writeRouteSessionDir(root, 'root', {
    'session.v4.jsonl.zstd': 'R'.repeat(20),
  })
  const header = makeHeader('root')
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
    openImpl: async (id) => {
      openStartedResolve()
      await openGate
      return makeHandle(id, header)
    },
  })
  const first = env.call('executeDelete', {
    body: '{"sessionIds":["root"]}',
  })
  await openStarted
  const second = await env.call('executeDelete', {
    body: '{"sessionIds":["root"]}',
  })
  assert.equal(second.status, 409)
  assert.equal((await readErr(second)).code, 'delete_in_progress')
  releaseOpen()
  const firstResponse = await first
  assert.equal(firstResponse.status, 200)
  const firstBody = await readJson<ExecuteDeleteResponse>(firstResponse)
  assert.equal(firstBody.ok, true)
  assert.deepEqual(
    firstBody.data.deletedSessions.map((session) => session.sessionId),
    ['root'],
  )
  assert.equal(await exists(rootDir.dir), false)
})

test('rollback routes return 501 without a service, validate bodies, and map errors', async () => {
  const absentEnv = createEnv({
    snapshots: [makeSnapshot('current', { formatStatus: 'current' })],
  })
  for (const endpoint of ['rollbackInspect', 'rollbackExecute'] as const) {
    const response = await absentEnv.call(endpoint, {
      body: '{"sessionId":"current","cutSeq":0}',
    })
    assert.equal(response.status, 501)
    assert.equal((await readErr(response)).code, 'not_implemented')
  }

  const inspectResult = makeRollbackInspectResult()
  const executeResult = makeRollbackExecuteResult()
  let inspectCalls = 0
  let executeCalls = 0
  let lastInspectRequest: unknown = null
  let lastExecuteRequest: unknown = null
  let inspectError: unknown
  let executeError: unknown
  const rollback = {
    async inspect(request: RollbackInspectRequest) {
      inspectCalls += 1
      lastInspectRequest = request
      if (inspectError !== undefined) throw inspectError
      return inspectResult
    },
    async execute(request: RollbackExecuteRequest) {
      executeCalls += 1
      lastExecuteRequest = request
      if (executeError !== undefined) throw executeError
      return executeResult
    },
  } as unknown as RollbackService
  const env = createEnv({
    snapshots: [makeSnapshot('current', { formatStatus: 'current' })],
    rollback,
  })

  const statusResponse = await env.call('getStatus')
  assert.equal(statusResponse.status, 200)
  const statusBody = await readJson<GetStatusResponse>(statusResponse)
  assert.equal(statusBody.data.capabilities.rollback, true)
  assert.deepEqual(statusBody.data.capabilities, {
    upgrade: true,
    oldGenerationsCleanup: true,
    archiveDelete: true,
    attachmentCleanup: false,
    rollback: true,
    workspaceSearch: false,
  })

  const badInspectBodies = [
    '{bad',
    '[]',
    'null',
    '{}',
    '{"sessionId":"","cutSeq":0}',
    '{"sessionId":"   ","cutSeq":0}',
    '{"sessionId":"current"}',
    '{"sessionId":"current","cutSeq":-1}',
    '{"sessionId":"current","cutSeq":1.5}',
    '{"sessionId":"current","cutSeq":"0"}',
    '{"sessionId":"current","cutSeq":0,"messageId":""}',
    '{"sessionId":"current","cutSeq":0,"messageId":5}',
  ]
  for (const body of badInspectBodies) {
    const response = await env.call('rollbackInspect', { body })
    assert.equal(response.status, 400, 'inspect body ' + body)
    assert.equal((await readErr(response)).code, 'invalid_request')
  }
  const badExecuteBodies = [
    ...badInspectBodies,
    '{"sessionId":"current","cutSeq":0,"expectedPlanHash":""}',
    '{"sessionId":"current","cutSeq":0,"expectedPlanHash":5}',
    '{"sessionId":"current","cutSeq":0,"expectedEventCount":-1}',
    '{"sessionId":"current","cutSeq":0,"expectedEventCount":1.5}',
    '{"sessionId":"current","cutSeq":0,"expectedEventCount":"2"}',
  ]
  for (const body of badExecuteBodies) {
    const response = await env.call('rollbackExecute', { body })
    assert.equal(response.status, 400, 'execute body ' + body)
    assert.equal((await readErr(response)).code, 'invalid_request')
  }
  assert.equal(inspectCalls, 0)
  assert.equal(executeCalls, 0)

  const inspectResponse = await env.call('rollbackInspect', {
    body: '{"sessionId":"current","cutSeq":0,"messageId":"m1"}',
  })
  assert.equal(inspectResponse.status, 200)
  const inspectBody = await readJson<{ ok: true; data: RollbackInspectResult }>(
    inspectResponse,
  )
  assert.deepEqual(inspectBody.data, inspectResult)
  assert.deepEqual(lastInspectRequest, {
    sessionId: 'current',
    cutSeq: 0,
    messageId: 'm1',
  })

  const inspectNoMessage = await env.call('rollbackInspect', {
    body: '{"sessionId":"current","cutSeq":0}',
  })
  assert.equal(inspectNoMessage.status, 200)
  assert.deepEqual(lastInspectRequest, { sessionId: 'current', cutSeq: 0 })

  const executeResponse = await env.call('rollbackExecute', {
    body: JSON.stringify({
      sessionId: 'current',
      cutSeq: 0,
      messageId: 'm1',
      expectedPlanHash: 'plan-hash-1',
      expectedEventCount: 1,
    }),
  })
  assert.equal(executeResponse.status, 200)
  const executeBody = await readJson<{ ok: true; data: RollbackExecuteResult }>(
    executeResponse,
  )
  assert.deepEqual(executeBody.data, executeResult)
  assert.deepEqual(lastExecuteRequest, {
    sessionId: 'current',
    cutSeq: 0,
    messageId: 'm1',
    expectedPlanHash: 'plan-hash-1',
    expectedEventCount: 1,
  })

  const errorCases: Array<{ error: unknown; status: number; code: string }> = [
    {
      error: new RollbackInvalidCutError(0),
      status: 400,
      code: 'rollback_invalid_cut',
    },
    {
      error: new RollbackInheritedPrefixError(0, 1),
      status: 400,
      code: 'rollback_inherited_prefix',
    },
    {
      error: new RollbackUnsupportedSessionError('current'),
      status: 400,
      code: 'rollback_unsupported_session',
    },
    {
      error: new UnsupportedBackendError(),
      status: 400,
      code: 'unsupported_backend',
    },
    {
      error: new RollbackPlanStaleError('old', 'new'),
      status: 409,
      code: 'rollback_plan_stale',
    },
    {
      error: new RollbackInProgressError(),
      status: 409,
      code: 'rollback_in_progress',
    },
    {
      error: new SessionActiveError([
        {
          sessionId: 'current',
          sessionTitle: 'Current Session',
          kind: 'agent_running',
          detail: 'running',
        },
      ]),
      status: 409,
      code: 'session_active',
    },
    {
      error: new SessionNotFoundError('current'),
      status: 404,
      code: 'session_not_found',
    },
  ]
  for (const item of errorCases) {
    inspectError = item.error
    const inspectErrResponse = await env.call('rollbackInspect', {
      body: '{"sessionId":"current","cutSeq":0}',
    })
    assert.equal(inspectErrResponse.status, item.status, item.code)
    assert.equal((await readErr(inspectErrResponse)).code, item.code)
    executeError = item.error
    const executeErrResponse = await env.call('rollbackExecute', {
      body: '{"sessionId":"current","cutSeq":0}',
    })
    assert.equal(executeErrResponse.status, item.status, item.code)
    assert.equal((await readErr(executeErrResponse)).code, item.code)
  }
})

test('plugin entry exports name/inject and apply wires routes and service cleanup', async () => {
  assert.equal(name, 'session-manager')
  assert.deepEqual(
    [...inject],
    ['connection', 'sessionPersistence', 'sessions', 'sessionProjections'],
  )

  const routes = new Map<string, RegisteredRoute>()
  const effectLabels: string[] = []
  const effectDisposers: Array<() => unknown> = []
  const persistence = new FakePersistence([
    makeSnapshot('current', { formatStatus: 'current' }),
  ])
  const connection = {
    fetch: {
      register(route: RegisteredRoute) {
        routes.set(route.path, route)
        return async () => {
          routes.delete(route.path)
        }
      },
    },
  }
  const ctx = {
    sessionPersistence: persistence,
    sessions: { get: () => undefined },
    sessionProjections: {
      getProjections: () => ({ values: {} }),
      getProjectionsFromCache: () => ({ values: {} }),
    },
    connection,
    logger: {
      warn: () => {},
      error: () => {},
      info: () => {},
      debug: () => {},
    },
    on: () => () => {},
    inject: () => ({ dispose: async () => {} }),
    provide: () => () => {},
    effect(execute: () => unknown, label?: string) {
      effectLabels.push(label ?? '')
      const disposer = execute()
      if (typeof disposer === 'function') {
        effectDisposers.push(disposer as () => unknown)
      }
      return async () => {}
    },
    get(serviceName: string) {
      return serviceName === 'connection' ? connection : undefined
    },
  } as unknown as Context
  apply(ctx)
  assert.equal(routes.size, 31)
  assert.deepEqual(effectLabels, [
    'session-manager: task hub & upgrade service',
    'session-manager: search tools',
    'session-manager: routes',
  ])
  for (const disposer of effectDisposers.splice(0).reverse()) {
    await disposer()
  }
  assert.equal(routes.size, 0)
})

test('attachment scan and preview routes read local objects and validate parameters', async (t: TestContext) => {
  const root = await mkdtemp(
    join(tmpdir(), 'dsh-session-manager-routes-attach-'),
  )
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const attachmentRoot = join(root, 'attachments')
  const sessionsRoot = join(root, 'sessions')
  const hashImgOld = attachmentHash('aa', '0')
  const hashImgRecent = attachmentHash('bb', '1')
  const hashImgRef = attachmentHash('cc', '2')
  const hashFile = attachmentHash('dd', '3')
  const hashText = attachmentHash('ee', '4')
  const hashMissing = attachmentHash('ff', '5')
  const png = makePngFixture(10, 20)
  const oldDate = new Date(Date.now() - 2 * 60 * 60 * 1000)
  const recentDate = new Date(Date.now() - 60 * 1000)
  const imageOldPath = join(
    attachmentRoot,
    'objects',
    hashImgOld.slice(0, 2),
    hashImgOld,
  )
  await writeFixtureFile(imageOldPath, png)
  await utimes(imageOldPath, oldDate, oldDate)
  await chmod(imageOldPath, 0o400)
  const imageRecentPath = join(
    attachmentRoot,
    'objects',
    hashImgRecent.slice(0, 2),
    hashImgRecent,
  )
  await writeFixtureFile(imageRecentPath, png)
  await utimes(imageRecentPath, recentDate, recentDate)
  const imageRefPath = join(
    attachmentRoot,
    'objects',
    hashImgRef.slice(0, 2),
    hashImgRef,
  )
  await writeFixtureFile(imageRefPath, png)
  await utimes(imageRefPath, oldDate, oldDate)
  const textPath = join(
    attachmentRoot,
    'objects',
    hashText.slice(0, 2),
    hashText,
  )
  await writeFixtureFile(textPath, 'not an image')
  await utimes(textPath, oldDate, oldDate)
  const fileCanonical = join(
    attachmentRoot,
    'file-objects',
    hashFile.slice(0, 2),
    hashFile,
  )
  await writeFixtureFile(fileCanonical, 'f'.repeat(64))
  const fileAlias = join(
    attachmentRoot,
    'files',
    hashFile.slice(0, 2),
    hashFile,
    'hello.txt',
  )
  await mkdir(dirname(fileAlias), { recursive: true })
  await link(fileCanonical, fileAlias)
  await utimes(fileCanonical, oldDate, oldDate)
  const refLog = join(
    sessionsRoot,
    '--project--',
    'session-ref',
    'session.v4.jsonl',
  )
  await writeFixtureFile(
    refLog,
    JSON.stringify(userMessageEventWithAttachment(attachmentIdOf(hashImgRef))) +
      '\n',
  )
  const env = createEnv({
    snapshots: [
      makeSnapshot('session-ref', { formatStatus: 'current', path: refLog }),
    ],
    attachmentsRoot: attachmentRoot,
  })
  const scanResponse = await env.call('scanAttachments')
  assert.equal(scanResponse.status, 200)
  const scanBody = await readJson<ScanAttachmentsResponse>(scanResponse)
  assert.equal(scanBody.ok, true)
  const scan = scanBody.data
  assert.equal(scan.supported, true)
  assert.equal(scan.unsupportedReason, null)
  assert.equal(scan.rootPath, attachmentRoot)
  assert.equal(scan.gracePeriodMinutes, 60)
  assert.equal(scan.totalObjects, 5)
  assert.equal(scan.referencedCount, 1)
  assert.equal(scan.protectedRecentCount, 1)
  assert.equal(scan.unreferencedCount, 3)
  assert.equal(scan.scannedSessions, 1)
  assert.equal(scan.runningSessionCount, 0)
  assert.deepEqual(scan.unreadableSessions, [])
  assert.equal(
    scan.protectedRecent[0]?.attachmentId,
    attachmentIdOf(hashImgRecent),
  )
  assert.equal(scan.protectedRecent[0]?.inGracePeriod, true)
  const imageItem = scan.unreferenced.find(
    (item) => item.attachmentId === attachmentIdOf(hashImgOld),
  )
  assert.ok(imageItem)
  assert.equal(imageItem?.kind, 'image')
  assert.equal(imageItem?.mediaType, 'image/png')
  assert.equal(imageItem?.width, 10)
  assert.equal(imageItem?.height, 20)
  assert.equal(imageItem?.previewable, true)
  const textItem = scan.unreferenced.find(
    (item) => item.attachmentId === attachmentIdOf(hashText),
  )
  assert.ok(textItem)
  assert.equal(textItem?.previewable, false)
  assert.equal(textItem?.mediaType, null)
  const fileItem = scan.unreferenced.find(
    (item) => item.attachmentId === attachmentIdOf(hashFile),
  )
  assert.ok(fileItem)
  assert.equal(fileItem?.kind, 'file')
  assert.deepEqual(fileItem?.fileNames, ['hello.txt'])
  assert.equal(
    scan.unreferenced.some(
      (item) => item.attachmentId === attachmentIdOf(hashImgRef),
    ),
    false,
  )

  const zeroGrace = await env.call('scanAttachments', {
    query: '?graceMinutes=0',
  })
  assert.equal(zeroGrace.status, 200)
  const zeroGraceBody = await readJson<ScanAttachmentsResponse>(zeroGrace)
  assert.equal(zeroGraceBody.data.gracePeriodMinutes, 0)
  assert.equal(zeroGraceBody.data.protectedRecentCount, 0)
  assert.equal(zeroGraceBody.data.unreferencedCount, 4)
  const emptyGrace = await env.call('scanAttachments', {
    query: '?graceMinutes=',
  })
  assert.equal(emptyGrace.status, 200)
  const emptyGraceBody = await readJson<ScanAttachmentsResponse>(emptyGrace)
  assert.equal(emptyGraceBody.data.gracePeriodMinutes, 60)
  for (const query of [
    '?graceMinutes=abc',
    '?graceMinutes=-1',
    '?graceMinutes=Infinity',
  ]) {
    const response = await env.call('scanAttachments', { query })
    assert.equal(response.status, 400, query)
    assert.equal((await readErr(response)).code, 'invalid_request')
  }

  const previewResponse = await env.call('previewAttachment', {
    query: `?id=${encodeURIComponent(attachmentIdOf(hashImgOld))}`,
  })
  assert.equal(previewResponse.status, 200)
  assert.equal(previewResponse.headers.get('content-type'), 'image/png')
  assert.equal(previewResponse.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(
    previewResponse.headers.get('cache-control'),
    'private, max-age=300',
  )
  assert.deepEqual(Buffer.from(await previewResponse.arrayBuffer()), png)
  const missingPreview = await env.call('previewAttachment')
  assert.equal(missingPreview.status, 400)
  assert.equal((await readErr(missingPreview)).code, 'invalid_request')
  const traversal = await env.call('previewAttachment', {
    query: `?id=${encodeURIComponent('../../etc/passwd')}`,
  })
  assert.equal(traversal.status, 400)
  assert.equal((await readErr(traversal)).code, 'invalid_request')
  for (const id of [attachmentIdOf(hashMissing), attachmentIdOf(hashText)]) {
    const notFound = await env.call('previewAttachment', {
      query: `?id=${encodeURIComponent(id)}`,
    })
    assert.equal(notFound.status, 404)
    assert.equal((await readErr(notFound)).code, 'attachment_not_found')
  }
})

test('attachment clean route validates bodies, deletes objects, and reports skips', async (t: TestContext) => {
  const root = await mkdtemp(
    join(tmpdir(), 'dsh-session-manager-routes-clean-'),
  )
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const attachmentRoot = join(root, 'attachments')
  const sessionsRoot = join(root, 'sessions')
  const hashImgOld = attachmentHash('aa', '0')
  const hashImgRecent = attachmentHash('bb', '1')
  const hashImgRef = attachmentHash('cc', '2')
  const hashFile = attachmentHash('dd', '3')
  const hashMissing = attachmentHash('ee', '4')
  const png = makePngFixture(5, 6)
  const oldDate = new Date(Date.now() - 2 * 60 * 60 * 1000)
  const recentDate = new Date(Date.now() - 60 * 1000)
  const imageOldPath = join(
    attachmentRoot,
    'objects',
    hashImgOld.slice(0, 2),
    hashImgOld,
  )
  await writeFixtureFile(imageOldPath, png)
  await utimes(imageOldPath, oldDate, oldDate)
  await chmod(imageOldPath, 0o400)
  const imageRecentPath = join(
    attachmentRoot,
    'objects',
    hashImgRecent.slice(0, 2),
    hashImgRecent,
  )
  await writeFixtureFile(imageRecentPath, png)
  await utimes(imageRecentPath, recentDate, recentDate)
  const imageRefPath = join(
    attachmentRoot,
    'objects',
    hashImgRef.slice(0, 2),
    hashImgRef,
  )
  await writeFixtureFile(imageRefPath, png)
  await utimes(imageRefPath, oldDate, oldDate)
  const fileCanonical = join(
    attachmentRoot,
    'file-objects',
    hashFile.slice(0, 2),
    hashFile,
  )
  await writeFixtureFile(fileCanonical, 'f'.repeat(64))
  const fileAlias = join(
    attachmentRoot,
    'files',
    hashFile.slice(0, 2),
    hashFile,
    'hello.txt',
  )
  await mkdir(dirname(fileAlias), { recursive: true })
  await link(fileCanonical, fileAlias)
  await utimes(fileCanonical, oldDate, oldDate)
  await chmod(fileCanonical, 0o400)
  const refLog = join(
    sessionsRoot,
    '--project--',
    'session-ref',
    'session.v4.jsonl',
  )
  await writeFixtureFile(
    refLog,
    JSON.stringify(userMessageEventWithAttachment(attachmentIdOf(hashImgRef))) +
      '\n',
  )
  const env = createEnv({
    snapshots: [
      makeSnapshot('session-ref', { formatStatus: 'current', path: refLog }),
    ],
    attachmentsRoot: attachmentRoot,
  })
  const imgOldId = attachmentIdOf(hashImgOld)
  const badBodies = [
    '{bad',
    '[]',
    '{}',
    '{"attachmentIds":[]}',
    '{"attachmentIds":"x"}',
    '{"attachmentIds":[""]}',
    '{"attachmentIds":[1]}',
    JSON.stringify({ attachmentIds: [imgOldId], graceMinutes: '5' }),
    JSON.stringify({ attachmentIds: [imgOldId], graceMinutes: -1 }),
    JSON.stringify({ attachmentIds: [imgOldId], graceMinutes: null }),
    JSON.stringify({
      attachmentIds: [imgOldId],
      allowUnreadableSessions: 'yes',
    }),
    JSON.stringify({ attachmentIds: [imgOldId], allowUnreadableSessions: 1 }),
  ]
  for (const body of badBodies) {
    const response = await env.call('cleanAttachments', { body })
    assert.equal(response.status, 400, body)
    assert.equal((await readErr(response)).code, 'invalid_request')
  }
  const cleanResponse = await env.call('cleanAttachments', {
    body: JSON.stringify({
      attachmentIds: [imgOldId, attachmentIdOf(hashFile)],
    }),
  })
  assert.equal(cleanResponse.status, 200)
  const cleanBody = await readJson<CleanAttachmentsResponse>(cleanResponse)
  assert.equal(cleanBody.ok, true)
  assert.deepEqual(cleanBody.data.deletedIds, [
    imgOldId,
    attachmentIdOf(hashFile),
  ])
  assert.equal(cleanBody.data.deletedFiles, 3)
  assert.equal(cleanBody.data.freedBytes, png.length + 64)
  assert.deepEqual(cleanBody.data.skipped, [])
  assert.deepEqual(cleanBody.data.errors, [])
  for (const path of [imageOldPath, fileCanonical, fileAlias]) {
    assert.equal(await exists(path), false, path)
  }
  for (const dir of [
    join(attachmentRoot, 'objects', hashImgOld.slice(0, 2)),
    join(attachmentRoot, 'file-objects', hashFile.slice(0, 2)),
    join(attachmentRoot, 'files', hashFile.slice(0, 2), hashFile),
    join(attachmentRoot, 'files', hashFile.slice(0, 2)),
  ]) {
    assert.equal(await exists(dir), false, dir)
  }

  const graceSkip = await env.call('cleanAttachments', {
    body: JSON.stringify({ attachmentIds: [attachmentIdOf(hashImgRecent)] }),
  })
  assert.equal(graceSkip.status, 200)
  const graceBody = await readJson<CleanAttachmentsResponse>(graceSkip)
  assert.equal(graceBody.data.skipped[0]?.reason, 'in_grace_period')
  assert.equal(await exists(imageRecentPath), true)
  const refSkip = await env.call('cleanAttachments', {
    body: JSON.stringify({ attachmentIds: [attachmentIdOf(hashImgRef)] }),
  })
  assert.equal(refSkip.status, 200)
  const refBody = await readJson<CleanAttachmentsResponse>(refSkip)
  assert.equal(refBody.data.skipped[0]?.reason, 'referenced')
  assert.equal(await exists(imageRefPath), true)
  const invalidSkip = await env.call('cleanAttachments', {
    body: JSON.stringify({
      attachmentIds: ['not-a-sha', attachmentIdOf(hashMissing)],
    }),
  })
  assert.equal(invalidSkip.status, 200)
  const invalidBody = await readJson<CleanAttachmentsResponse>(invalidSkip)
  assert.deepEqual(
    invalidBody.data.skipped.map((skip) => skip.reason),
    ['invalid_id', 'not_found'],
  )
})

test('attachment routes report running agents, unreadable sessions, concurrency, and unsupported backends', async (t: TestContext) => {
  const root = await mkdtemp(
    join(tmpdir(), 'dsh-session-manager-routes-attach-errors-'),
  )
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const oldDate = new Date(Date.now() - 2 * 60 * 60 * 1000)
  const png = makePngFixture(4, 4)

  const runningRoot = join(root, 'running-attachments')
  const runningHash = attachmentHash('aa', '0')
  const runningPath = join(
    runningRoot,
    'objects',
    runningHash.slice(0, 2),
    runningHash,
  )
  await writeFixtureFile(runningPath, png)
  await utimes(runningPath, oldDate, oldDate)
  const runningEnv = createEnv({
    snapshots: [],
    attachmentsRoot: runningRoot,
    running: ['busy-session'],
  })
  const runningScan = await runningEnv.call('scanAttachments')
  assert.equal(runningScan.status, 200)
  const runningScanBody = await readJson<ScanAttachmentsResponse>(runningScan)
  assert.equal(runningScanBody.data.runningSessionCount, 1)
  const activeResponse = await runningEnv.call('cleanAttachments', {
    body: JSON.stringify({ attachmentIds: [attachmentIdOf(runningHash)] }),
  })
  assert.equal(activeResponse.status, 409)
  const activeError = await readErr(activeResponse)
  assert.equal(activeError.code, 'session_active')
  const blockers = activeError.details?.blockers as
    Array<{ kind: string; sessionId: string }> | undefined
  assert.equal(blockers?.[0]?.kind, 'agent_running')
  assert.equal(blockers?.[0]?.sessionId, 'busy-session')
  assert.equal(await exists(runningPath), true)

  const unreadableRoot = join(root, 'unreadable-attachments')
  const unreadableHash = attachmentHash('bb', '1')
  const unreadablePath = join(
    unreadableRoot,
    'objects',
    unreadableHash.slice(0, 2),
    unreadableHash,
  )
  await writeFixtureFile(unreadablePath, png)
  await utimes(unreadablePath, oldDate, oldDate)
  const badLog = join(
    root,
    'unreadable-sessions',
    '--project--',
    'bad',
    'session.v4.jsonl.zstd',
  )
  await writeFixtureFile(badLog, Buffer.from('not zstd'))
  const unreadableEnv = createEnv({
    snapshots: [makeSnapshot('bad', { formatStatus: 'current', path: badLog })],
    attachmentsRoot: unreadableRoot,
  })
  const unreadableScan = await unreadableEnv.call('scanAttachments')
  assert.equal(unreadableScan.status, 200)
  const unreadableScanBody =
    await readJson<ScanAttachmentsResponse>(unreadableScan)
  assert.equal(unreadableScanBody.data.unreadableSessions.length, 1)
  assert.equal(unreadableScanBody.data.unreadableSessions[0]?.sessionId, 'bad')
  const blockedClean = await unreadableEnv.call('cleanAttachments', {
    body: JSON.stringify({ attachmentIds: [attachmentIdOf(unreadableHash)] }),
  })
  assert.equal(blockedClean.status, 409)
  const blockedError = await readErr(blockedClean)
  assert.equal(blockedError.code, 'unreadable_sessions')
  const warnings = blockedError.details?.unreadableSessions as
    Array<{ sessionId: string; path: string | null }> | undefined
  assert.equal(warnings?.[0]?.sessionId, 'bad')
  assert.equal(warnings?.[0]?.path, badLog)
  assert.equal(await exists(unreadablePath), true)
  const allowedClean = await unreadableEnv.call('cleanAttachments', {
    body: JSON.stringify({
      attachmentIds: [attachmentIdOf(unreadableHash)],
      allowUnreadableSessions: true,
    }),
  })
  assert.equal(allowedClean.status, 200)
  const allowedBody = await readJson<CleanAttachmentsResponse>(allowedClean)
  assert.deepEqual(allowedBody.data.deletedIds, [
    attachmentIdOf(unreadableHash),
  ])
  assert.equal(await exists(unreadablePath), false)

  const busyRoot = join(root, 'busy-attachments')
  const busyHash = attachmentHash('cc', '2')
  const busyPath = join(busyRoot, 'objects', busyHash.slice(0, 2), busyHash)
  await writeFixtureFile(busyPath, png)
  await utimes(busyPath, oldDate, oldDate)
  let releaseList!: () => void
  const listGate = new Promise<void>((resolve) => {
    releaseList = resolve
  })
  let listStartedResolve!: () => void
  const listStarted = new Promise<void>((resolve) => {
    listStartedResolve = resolve
  })
  const busyEnv = createEnv({
    snapshots: [],
    attachmentsRoot: busyRoot,
    listImpl: async () => {
      listStartedResolve()
      await listGate
      return []
    },
  })
  const firstClean = busyEnv.call('cleanAttachments', {
    body: JSON.stringify({ attachmentIds: [attachmentIdOf(busyHash)] }),
  })
  await listStarted
  const secondClean = await busyEnv.call('cleanAttachments', {
    body: JSON.stringify({ attachmentIds: [attachmentIdOf(busyHash)] }),
  })
  assert.equal(secondClean.status, 409)
  assert.equal(
    (await readErr(secondClean)).code,
    'attachment_cleanup_in_progress',
  )
  releaseList()
  const firstResponse = await firstClean
  assert.equal(firstResponse.status, 200)
  const firstBody = await readJson<CleanAttachmentsResponse>(firstResponse)
  assert.deepEqual(firstBody.data.deletedIds, [attachmentIdOf(busyHash)])
  assert.equal(await exists(busyPath), false)

  const unsupportedEnv = createEnv({ snapshots: [] })
  const unsupportedScan = await unsupportedEnv.call('scanAttachments')
  assert.equal(unsupportedScan.status, 200)
  const unsupportedScanBody =
    await readJson<ScanAttachmentsResponse>(unsupportedScan)
  assert.equal(unsupportedScanBody.data.supported, false)
  assert.equal(unsupportedScanBody.data.rootPath, null)
  assert.equal(typeof unsupportedScanBody.data.unsupportedReason, 'string')
  const unsupportedClean = await unsupportedEnv.call('cleanAttachments', {
    body: JSON.stringify({ attachmentIds: [attachmentIdOf(busyHash)] }),
  })
  assert.equal(unsupportedClean.status, 400)
  assert.equal((await readErr(unsupportedClean)).code, 'unsupported_backend')
  const unsupportedPreview = await unsupportedEnv.call('previewAttachment', {
    query: `?id=${encodeURIComponent(attachmentIdOf(busyHash))}`,
  })
  assert.equal(unsupportedPreview.status, 400)
  assert.equal((await readErr(unsupportedPreview)).code, 'unsupported_backend')
  const unsupportedStatus = await unsupportedEnv.call('getStatus')
  const unsupportedStatusBody =
    await readJson<GetStatusResponse>(unsupportedStatus)
  assert.equal(unsupportedStatusBody.data.capabilities.attachmentCleanup, false)
})

test('search routes report unavailable when workspace search engine is not mounted', async () => {
  const unmountedEnv = createEnv({ snapshots: [] })
  const unmountedStatus = await readJson<GetSearchIndexStatusResponse>(
    await unmountedEnv.call('getSearchIndexStatus'),
  )
  assert.equal(unmountedStatus.ok, true)
  assert.equal(unmountedStatus.data.available, false)
  assert.equal(unmountedStatus.data.dbPath, null)
  assert.equal(unmountedStatus.data.dbSizeBytes, 0)
  assert.equal(unmountedStatus.data.workerStatus.workerState, 'stopped')
  assert.equal(unmountedStatus.data.dbStats.schemaVersion, '1')
  assert.deepEqual(unmountedStatus.data.workspaces, [])
  assert.ok(unmountedStatus.data.unavailableReason?.includes('not mounted'))

  const unmountedTasks = await readJson<GetPluginTasksResponse>(
    await unmountedEnv.call('getTasks'),
  )
  assert.equal(unmountedTasks.ok, true)
  assert.deepEqual(unmountedTasks.data.activeTasks, [])
  assert.deepEqual(unmountedTasks.data.queuedTasks, [])
  assert.equal(unmountedTasks.data.searchDbStats, null)

  const unmountedRetry = await unmountedEnv.call('retryTasksWorker', {
    body: JSON.stringify({}),
  })
  assert.equal(unmountedRetry.status, 503)
  assert.equal(
    (await readErr(unmountedRetry)).code,
    'search_engine_unavailable',
  )

  const badCancel = await unmountedEnv.call('cancelTask', {
    body: JSON.stringify({ taskId: '' }),
  })
  assert.equal(badCancel.status, 400)
  assert.equal((await readErr(badCancel)).code, 'invalid_request')

  const missingCancel = await unmountedEnv.call('cancelTask', {
    body: JSON.stringify({ taskId: 'missing' }),
  })
  assert.equal(missingCancel.status, 404)
  assert.equal((await readErr(missingCancel)).code, 'task_not_found')

  for (const [endpoint, body] of [
    ['updateWorkspaceIndex', { workspaceId: 'w1', enabled: true }],
    ['rebuildWorkspaceIndex', { workspaceId: 'w1' }],
    ['clearWorkspaceIndex', { workspaceId: 'w1' }],
    ['cancelWorkspaceIndex', { workspaceId: 'w1' }],
    ['compactSearchIndex', { forceFullVacuum: false }],
    ['searchSessions', { query: 'hello' }],
    ['searchEvents', { sessionId: 's1', query: 'hello' }],
  ] as const) {
    const res = await unmountedEnv.call(endpoint, {
      body: JSON.stringify(body),
    })
    assert.equal(res.status, 503, endpoint)
    assert.equal((await readErr(res)).code, 'search_engine_unavailable')
  }

  const foreignEnv = createEnv({
    snapshots: [],
    sessionQuery: { searchSessions: async () => ({ items: [] }) },
  })
  const foreignStatus = await readJson<GetStatusResponse>(
    await foreignEnv.call('getStatus'),
  )
  assert.equal(foreignStatus.data.capabilities.workspaceSearch, false)
  const foreignIndexStatus = await readJson<GetSearchIndexStatusResponse>(
    await foreignEnv.call('getSearchIndexStatus'),
  )
  assert.equal(foreignIndexStatus.data.available, false)
  assert.ok(
    foreignIndexStatus.data.unavailableReason?.includes(
      'not dsh-session-manager/query',
    ),
  )
})

test('search routes validate requests, map errors, and sync deleted sessions', async (t: TestContext) => {
  const root = await mkdtemp(
    join(tmpdir(), 'dsh-session-manager-routes-search-'),
  )
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const calls: Array<{ op: string; arg: unknown }> = []
  const removedBatches: string[][] = []
  const sampleDbStats = {
    dbPath: ':memory:',
    dbSizeBytes: 4096,
    logicalIndexBytes: 2048,
    reclaimableBytes: 512,
    pageCount: 1,
    freelistPages: 0,
    pageSize: 4096,
    schemaVersion: '1',
    tokenizerVersion: 'tok-v1',
    lastOptimizeAt: null,
    lastVacuumAt: null,
  }
  const sampleTask = {
    taskId: 'task-1',
    kind: 'db_compact' as const,
    phase: 'completed' as const,
    workspaceId: null,
    workspaceTitle: null,
    sessionId: null,
    progressCompleted: 1,
    progressTotal: 1,
    failedCount: 0,
    cancellable: false,
    reason: 'manual-compact',
    error: null,
    reclaimedBytes: 512,
    createdAt: 1000,
    startedAt: 1001,
    updatedAt: 1002,
    finishedAt: 1002,
  }
  const sampleSummary = {
    workspaceId: 'w1',
    title: 'Workspace 1',
    path: '/ws/1',
    isUngrouped: false,
    enabled: true,
    includeToolResult: false,
    status: 'idle' as const,
    totalSessions: 2,
    indexedSessions: 2,
    indexSizeBytes: 2048,
    progressCompleted: 2,
    progressTotal: 2,
    lastFailed: 0,
    lastIndexedAt: 1234,
    lastError: null,
    updatedAt: 1234,
  }
  const fakeController: WorkspaceSearchController = {
    [WORKSPACE_SEARCH_ENGINE_TAG]: true,
    async getIndexStatus() {
      return {
        available: true,
        unavailableReason: null,
        dbPath: ':memory:',
        dbSizeBytes: 4096,
        dbStats: sampleDbStats,
        workerStatus: {
          workerState: 'ready',
          restartCount: 0,
          activeTask: null,
          queuedTasks: [],
          recentTasks: [sampleTask],
          dbStats: sampleDbStats,
          lastError: null,
        },
        enabledWorkspaceCount: 1,
        totalIndexedSessions: 2,
        workspaces: [sampleSummary],
      }
    },
    getWorkerStatus() {
      calls.push({ op: 'getTasks', arg: null })
      return {
        workerState: 'ready',
        restartCount: 0,
        activeTask: null,
        queuedTasks: [],
        recentTasks: [sampleTask],
        dbStats: sampleDbStats,
        lastError: null,
      }
    },
    async updateWorkspaceConfig(req) {
      calls.push({ op: 'update', arg: req })
      if (req.workspaceId === 'missing') {
        throw new WorkspaceNotFoundError(req.workspaceId)
      }
      return { ...sampleSummary, workspaceId: req.workspaceId }
    },
    async rebuildWorkspace(workspaceId) {
      calls.push({ op: 'rebuild', arg: workspaceId })
      return sampleSummary
    },
    async clearWorkspace(workspaceId) {
      calls.push({ op: 'clear', arg: workspaceId })
      return {
        ...sampleSummary,
        indexedSessions: 0,
        indexSizeBytes: 0,
      }
    },
    async cancelWorkspace(workspaceId) {
      calls.push({ op: 'cancel', arg: workspaceId })
      return sampleSummary
    },
    async cancelTask(taskId) {
      calls.push({ op: 'cancelTask', arg: taskId })
      if (taskId === 'missing') {
        throw new TaskNotFoundError(taskId)
      }
      return { ...sampleTask, taskId, phase: 'cancelled' }
    },
    async compactIndex(req) {
      calls.push({ op: 'compact', arg: req })
      return sampleTask
    },
    async retryWorker() {
      calls.push({ op: 'retryWorker', arg: null })
      return {
        workerState: 'ready',
        restartCount: 1,
        activeTask: null,
        queuedTasks: [],
        recentTasks: [sampleTask],
        dbStats: sampleDbStats,
        lastError: null,
      }
    },
    async searchSessionsAdvanced(req) {
      calls.push({ op: 'searchSessions', arg: req })
      if (req.query.trim() === '') {
        throw Object.assign(new Error('blank query'), {
          code: 'SESSION_QUERY_INVALID_QUERY',
        })
      }
      if (req.limit !== undefined && req.limit > 100) {
        throw Object.assign(new Error('limit too high'), {
          code: 'SESSION_QUERY_INVALID_LIMIT',
        })
      }
      if (req.cursor === 'stale') {
        throw Object.assign(new Error('stale cursor'), {
          code: 'SESSION_QUERY_STALE_CURSOR',
        })
      }
      return {
        query: req.query,
        queryTokens: [req.query],
        items: [],
        nextCursor: null,
        totalMatchedSessions: 0,
        enabledWorkspaceCount: 1,
        tookMs: 1,
      }
    },
    async searchSessionEventsAdvanced(req) {
      calls.push({ op: 'searchEvents', arg: req })
      if (req.sessionId === 'missing') {
        throw Object.assign(new Error('not found'), {
          code: 'SESSION_QUERY_SESSION_NOT_FOUND',
        })
      }
      if (req.sessionId === 'disabled') {
        throw new WorkspaceIndexDisabledError('w-off', 'disabled')
      }
      return {
        sessionId: req.sessionId,
        title: null,
        query: req.query,
        queryTokens: [req.query],
        items: [],
        nextCursor: null,
        totalMatchedEvents: 0,
        tookMs: 1,
      }
    },
    removeSessions(ids) {
      removedBatches.push([...ids])
    },
    async refreshSessions() {},
    async reindexSession() {},
    searchSessionEventsForTool: async () => ({
      sessionId: 's-del',
      title: null,
      query: '',
      queryTokens: [],
      items: [],
      nextCursor: null,
      totalMatchedEvents: 0,
      tookMs: 1,
    }),
    getEnabledWorkspaceIds: () => [],
    onIndexStateChanged: () => () => {},
    async waitForIdle() {},
  }

  const archivedDir = join(root, 'sessions', 's-del')
  await mkdir(archivedDir, { recursive: true })
  const archivedPath = join(archivedDir, 'session.v4.jsonl.zstd')
  await writeFile(archivedPath, Buffer.from('archived-data'))

  const env = createEnv({
    snapshots: [
      makeSnapshot('s-del', {
        formatStatus: 'current',
        path: archivedPath,
        header: { createdAt: 1000 },
      }),
    ],
    archived: ['s-del'],
    sessionQuery: fakeController,
  })

  const statusBody = await readJson<GetStatusResponse>(
    await env.call('getStatus'),
  )
  assert.equal(statusBody.data.capabilities.workspaceSearch, true)

  const idxStatus = await readJson<GetSearchIndexStatusResponse>(
    await env.call('getSearchIndexStatus'),
  )
  assert.equal(idxStatus.data.available, true)
  assert.equal(idxStatus.data.totalIndexedSessions, 2)
  assert.equal(idxStatus.data.dbStats.reclaimableBytes, 512)
  assert.equal(idxStatus.data.workerStatus.workerState, 'ready')

  const tasksStatus = await readJson<GetPluginTasksResponse>(
    await env.call('getTasks'),
  )
  assert.equal(tasksStatus.ok, true)
  assert.equal(tasksStatus.data.searchDbStats?.reclaimableBytes, 512)
  assert.equal(tasksStatus.data.recentTasks.length, 1)
  assert.equal(tasksStatus.data.recentTasks[0]?.domain, 'searchIndex')
  assert.equal(calls.at(-1)?.op, 'getTasks')

  const cancelViaHub = await readJson<CancelPluginTaskResponse>(
    await env.call('cancelTask', {
      body: JSON.stringify({ taskId: sampleTask.taskId }),
    }),
  )
  assert.equal(cancelViaHub.ok, true)
  assert.equal(cancelViaHub.data.task?.taskId, sampleTask.taskId)

  const retryViaHub = await readJson<RetryTasksWorkerResponse>(
    await env.call('retryTasksWorker', { body: JSON.stringify({}) }),
  )
  assert.equal(retryViaHub.ok, true)
  assert.equal(retryViaHub.data.searchDbStats?.reclaimableBytes, 512)
  assert.ok(calls.some((call) => call.op === 'retryWorker'))

  const updated = await readJson<WorkspaceIndexActionResponse>(
    await env.call('updateWorkspaceIndex', {
      body: JSON.stringify({
        workspaceId: 'w1',
        enabled: true,
        includeToolResult: true,
      }),
    }),
  )
  assert.equal(updated.ok, true)
  assert.equal(updated.data.workspaceId, 'w1')
  assert.equal(updated.data.indexSizeBytes, 2048)
  assert.deepEqual(calls.at(-1), {
    op: 'update',
    arg: { workspaceId: 'w1', enabled: true, includeToolResult: true },
  })

  const disableKeep = await env.call('updateWorkspaceIndex', {
    body: JSON.stringify({
      workspaceId: 'w1',
      enabled: false,
      clearIndex: false,
    }),
  })
  assert.equal(disableKeep.status, 200)
  assert.deepEqual(calls.at(-1), {
    op: 'update',
    arg: { workspaceId: 'w1', enabled: false, clearIndex: false },
  })

  const disableClear = await env.call('updateWorkspaceIndex', {
    body: JSON.stringify({
      workspaceId: 'w1',
      enabled: false,
      clearIndex: true,
    }),
  })
  assert.equal(disableClear.status, 200)
  assert.deepEqual(calls.at(-1), {
    op: 'update',
    arg: { workspaceId: 'w1', enabled: false, clearIndex: true },
  })

  const badClearIndex = await env.call('updateWorkspaceIndex', {
    body: JSON.stringify({
      workspaceId: 'w1',
      enabled: false,
      clearIndex: 'yes',
    }),
  })
  assert.equal(badClearIndex.status, 400)
  assert.equal((await readErr(badClearIndex)).code, 'invalid_request')

  const missingWs = await env.call('updateWorkspaceIndex', {
    body: JSON.stringify({ workspaceId: 'missing', enabled: true }),
  })
  assert.equal(missingWs.status, 404)
  assert.equal((await readErr(missingWs)).code, 'workspace_not_found')

  assert.equal(
    (
      await env.call('rebuildWorkspaceIndex', {
        body: JSON.stringify({ workspaceId: 'w1' }),
      })
    ).status,
    200,
  )
  assert.equal(
    (
      await env.call('clearWorkspaceIndex', {
        body: JSON.stringify({ workspaceId: 'w1' }),
      })
    ).status,
    200,
  )
  const cancelWs = await readJson<CancelWorkspaceIndexResponse>(
    await env.call('cancelWorkspaceIndex', {
      body: JSON.stringify({ workspaceId: 'w1' }),
    }),
  )
  assert.equal(cancelWs.data.cancelled, true)
  assert.equal(cancelWs.data.workspace?.workspaceId, 'w1')

  const cancelTaskRes = await readJson<CancelWorkspaceIndexResponse>(
    await env.call('cancelWorkspaceIndex', {
      body: JSON.stringify({ taskId: 'task-1' }),
    }),
  )
  assert.equal(cancelTaskRes.data.cancelled, true)
  assert.equal(cancelTaskRes.data.task?.taskId, 'task-1')

  const cancelMissingTask = await env.call('cancelWorkspaceIndex', {
    body: JSON.stringify({ taskId: 'missing' }),
  })
  assert.equal(cancelMissingTask.status, 404)
  assert.equal((await readErr(cancelMissingTask)).code, 'task_not_found')

  const cancelEmpty = await env.call('cancelWorkspaceIndex', {
    body: JSON.stringify({}),
  })
  assert.equal(cancelEmpty.status, 400)
  assert.equal((await readErr(cancelEmpty)).code, 'invalid_request')

  const compactRes = await readJson<CompactSearchIndexResponse>(
    await env.call('compactSearchIndex', {
      body: JSON.stringify({ forceFullVacuum: true }),
    }),
  )
  assert.equal(compactRes.ok, true)
  assert.equal(compactRes.data.reclaimedBytes, 512)
  assert.deepEqual(calls.at(-1), {
    op: 'compact',
    arg: { forceFullVacuum: true },
  })

  const tooManyWorkspaces = await env.call('searchSessions', {
    body: JSON.stringify({
      query: 'hello',
      workspaceIds: Array.from({ length: 101 }, (_, i) => `w-${i}`),
    }),
  })
  assert.equal(tooManyWorkspaces.status, 400)
  assert.equal((await readErr(tooManyWorkspaces)).code, 'invalid_request')

  const tooManyEventTypes = await env.call('searchSessions', {
    body: JSON.stringify({
      query: 'hello',
      eventTypes: Array.from({ length: 33 }, (_, i) => `t-${i}`),
    }),
  })
  assert.equal(tooManyEventTypes.status, 400)
  assert.equal((await readErr(tooManyEventTypes)).code, 'invalid_request')

  const badSurfaces = await env.call('searchSessions', {
    body: JSON.stringify({ query: 'hello', surfaces: ['invalid'] }),
  })
  assert.equal(badSurfaces.status, 400)
  assert.equal((await readErr(badSurfaces)).code, 'invalid_request')

  const badOrigins = await env.call('searchSessions', {
    body: JSON.stringify({ query: 'hello', origins: ['unknown'] }),
  })
  assert.equal(badOrigins.status, 400)
  assert.equal((await readErr(badOrigins)).code, 'invalid_request')

  const blankQuery = await env.call('searchSessions', {
    body: JSON.stringify({ query: '   ' }),
  })
  assert.equal(blankQuery.status, 400)
  assert.equal((await readErr(blankQuery)).code, 'invalid_query')

  const badLimit = await env.call('searchSessions', {
    body: JSON.stringify({ query: 'hello', limit: 999 }),
  })
  assert.equal(badLimit.status, 400)
  assert.equal((await readErr(badLimit)).code, 'invalid_request')

  for (const badVal of [0, 11, 2.5, '3']) {
    const badMatchesPerSession = await env.call('searchSessions', {
      body: JSON.stringify({ query: 'hello', matchesPerSession: badVal }),
    })
    assert.equal(badMatchesPerSession.status, 400)
    assert.equal((await readErr(badMatchesPerSession)).code, 'invalid_request')
  }

  const stale = await env.call('searchSessions', {
    body: JSON.stringify({ query: 'hello', cursor: 'stale' }),
  })
  assert.equal(stale.status, 409)
  assert.equal((await readErr(stale)).code, 'stale_cursor')

  const okSearch = await readJson<AdvancedSearchSessionsResponse>(
    await env.call('searchSessions', {
      body: JSON.stringify({
        query: 'hello',
        workspaceIds: ['w1'],
        surfaces: ['current'],
        origins: ['root', 'subagent'],
        limit: 10,
        matchesPerSession: 4,
      }),
    }),
  )
  assert.equal(okSearch.ok, true)
  assert.deepEqual(calls.at(-1), {
    op: 'searchSessions',
    arg: {
      query: 'hello',
      workspaceIds: ['w1'],
      surfaces: ['current'],
      origins: ['root', 'subagent'],
      limit: 10,
      matchesPerSession: 4,
    },
  })

  const missingSessionEvents = await env.call('searchEvents', {
    body: JSON.stringify({ sessionId: 'missing', query: 'hello' }),
  })
  assert.equal(missingSessionEvents.status, 404)
  assert.equal((await readErr(missingSessionEvents)).code, 'session_not_found')

  const disabledSessionEvents = await env.call('searchEvents', {
    body: JSON.stringify({ sessionId: 'disabled', query: 'hello' }),
  })
  assert.equal(disabledSessionEvents.status, 409)
  assert.equal(
    (await readErr(disabledSessionEvents)).code,
    'workspace_index_disabled',
  )

  const okEvents = await readJson<AdvancedSearchEventsResponse>(
    await env.call('searchEvents', {
      body: JSON.stringify({ sessionId: 's1', query: 'hello' }),
    }),
  )
  assert.equal(okEvents.ok, true)

  const boundedEvents = await readJson<AdvancedSearchEventsResponse>(
    await env.call('searchEvents', {
      body: JSON.stringify({
        sessionId: 's1',
        query: 'hello',
        seqFrom: 1,
        seqTo: 170,
        surfaces: ['shadowed'],
      }),
    }),
  )
  assert.equal(boundedEvents.ok, true)
  assert.deepEqual(calls.at(-1), {
    op: 'searchEvents',
    arg: {
      sessionId: 's1',
      query: 'hello',
      surfaces: ['shadowed'],
      seqFrom: 1,
      seqTo: 170,
    },
  })

  const zeroBoundEvents = await readJson<AdvancedSearchEventsResponse>(
    await env.call('searchEvents', {
      body: JSON.stringify({
        sessionId: 's1',
        query: 'hello',
        seqFrom: 0,
        seqTo: 0,
      }),
    }),
  )
  assert.equal(zeroBoundEvents.ok, true)
  assert.deepEqual(calls.at(-1), {
    op: 'searchEvents',
    arg: {
      sessionId: 's1',
      query: 'hello',
      seqFrom: 0,
      seqTo: 0,
    },
  })

  for (const field of ['seqFrom', 'seqTo']) {
    for (const badValue of [-1, 1.5, '3']) {
      const badSeqBound = await env.call('searchEvents', {
        body: JSON.stringify({
          sessionId: 's1',
          query: 'hello',
          [field]: badValue,
        }),
      })
      assert.equal(badSeqBound.status, 400)
      assert.equal((await readErr(badSeqBound)).code, 'invalid_request')
    }
  }

  const delRes = await env.call('executeDelete', {
    body: JSON.stringify({ sessionIds: ['s-del'] }),
  })
  assert.equal(delRes.status, 200)
  assert.deepEqual(removedBatches, [['s-del']])
})

test('unarchiveArchived route unarchives, skips idempotently, validates body, and reports errors', async () => {
  const refreshedBatches: string[][] = []
  const env = createEnv({
    snapshots: [makeSnapshot('a1'), makeSnapshot('a2')],
    archived: ['a1', 'a2'],
    sessionQuery: {
      [WORKSPACE_SEARCH_ENGINE_TAG]: true,
      refreshSessions(ids: readonly string[]) {
        refreshedBatches.push([...ids])
      },
      getEnabledWorkspaceIds: () => [],
      onIndexStateChanged: () => () => {},
    },
  })

  // Validation: missing / empty / non-string sessionIds.
  for (const body of [
    '{}',
    JSON.stringify({ sessionIds: [] }),
    JSON.stringify({ sessionIds: [''] }),
    JSON.stringify({ sessionIds: [123] }),
  ]) {
    const bad = await env.call('unarchiveArchived', { body })
    assert.equal(bad.status, 400)
    assert.equal((await readErr(bad)).code, 'invalid_request')
  }

  // Success + idempotent skip.
  const res = await readJson<UnarchiveSessionsResponse>(
    await env.call('unarchiveArchived', {
      body: JSON.stringify({ sessionIds: ['a1', 'not-archived'] }),
    }),
  )
  assert.equal(res.ok, true)
  assert.deepEqual(res.data, {
    unarchivedSessionIds: ['a1'],
    skippedSessionIds: ['not-archived'],
    archivedSessionIds: ['a2'],
    errors: [],
  })
  assert.deepEqual(env.unarchiveCalls, ['a1'])
  assert.deepEqual(refreshedBatches, [['a1']])

  // Partial failure when registry throws for one session.
  const partialArchived = [SessionId('p1'), SessionId('p2')]
  const partialRoutes = new Map<string, RegisteredRoute>()
  const partialConn = {
    fetch: {
      register(route: RegisteredRoute) {
        partialRoutes.set(route.path, route)
        return async () => {}
      },
    },
  }
  const partialCtx = {
    sessionPersistence: env.persistence,
    sessions: { get: () => undefined },
    sessionProjections: {
      getProjections: () => ({ values: {} }),
      getProjectionsFromCache: () => ({ values: {} }),
    },
    connection: partialConn,
    effect: () => {},
    on: () => () => {},
    inject: () => ({ dispose: async () => {} }),
    logger: {
      warn: () => {},
      error: () => {},
      info: () => {},
      debug: () => {},
    },
    get(serviceName: string) {
      if (serviceName === 'connection') return partialConn
      if (serviceName === 'workspaceRegistry') {
        return {
          archivedSessionIds: partialArchived,
          list: () => [],
          async unarchiveSession(sessionId: SessionId) {
            if (String(sessionId) === 'p1') {
              throw Object.assign(new Error('boom'), { code: 'disk_err' })
            }
            const idx = partialArchived.findIndex((id) => String(id) === 'p2')
            if (idx >= 0) partialArchived.splice(idx, 1)
          },
        }
      }
      return undefined
    },
  } as unknown as Context
  const partialTracker = new AgentDisposeTracker()
  registerRoutes(partialCtx, {
    upgrade: new UpgradeService(partialCtx),
    oldGenerations: new OldGenerationService(partialCtx),
    archiveDelete: new ArchiveDeleteService(partialCtx, {
      agentTracker: partialTracker,
    }),
    attachments: new AttachmentCleanupService(partialCtx),
  })
  const partialRes = await readJson<UnarchiveSessionsResponse>(
    await partialRoutes.get(API_ENDPOINTS.unarchiveArchived)!.fetch(
      new Request('http://localhost' + API_ENDPOINTS.unarchiveArchived, {
        method: API_METHODS.unarchiveArchived,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionIds: ['p1', 'p2'] }),
      }),
    ),
  )
  assert.deepEqual(partialRes.data.unarchivedSessionIds, ['p2'])
  assert.deepEqual(partialRes.data.skippedSessionIds, [])
  assert.deepEqual(partialRes.data.archivedSessionIds, ['p1'])
  assert.deepEqual(partialRes.data.errors, [
    { sessionId: 'p1', code: 'disk_err', message: 'boom' },
  ])

  // Missing workspaceRegistry returns 400 unsupported_backend.
  const noRegRoutes = new Map<string, RegisteredRoute>()
  const noRegConn = {
    fetch: {
      register(route: RegisteredRoute) {
        noRegRoutes.set(route.path, route)
        return async () => {}
      },
    },
  }
  const noRegCtx = {
    ...partialCtx,
    connection: noRegConn,
    get: (serviceName: string) =>
      serviceName === 'connection' ? noRegConn : undefined,
  } as unknown as Context
  const noRegTracker = new AgentDisposeTracker()
  registerRoutes(noRegCtx, {
    upgrade: new UpgradeService(noRegCtx),
    oldGenerations: new OldGenerationService(noRegCtx),
    archiveDelete: new ArchiveDeleteService(noRegCtx, {
      agentTracker: noRegTracker,
    }),
    attachments: new AttachmentCleanupService(noRegCtx),
  })
  const noRegRes = await noRegRoutes
    .get(API_ENDPOINTS.unarchiveArchived)!
    .fetch(
      new Request('http://localhost' + API_ENDPOINTS.unarchiveArchived, {
        method: API_METHODS.unarchiveArchived,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionIds: ['p1'] }),
      }),
    )
  assert.equal(noRegRes.status, 400)
  assert.equal((await readErr(noRegRes)).code, 'unsupported_backend')
})

test('search tool policy routes read, validate, and update global, workspace, and session policies', async (t: TestContext) => {
  const env = createEnv({
    snapshots: [makeSnapshot('s1', { header: { cwd: '/repo/a' } })],
    workspaces: [
      {
        id: 'ws-a',
        title: 'Alpha',
        mainDirectory: '/repo/a',
        sessionIds: ['s1'],
      },
      {
        id: 'ws-b',
        title: 'Beta',
        mainDirectory: '/repo/b',
        sessionIds: ['s2'],
      },
    ],
  })
  t.after(async () => {
    await env.disposeEffects()
  })

  // Initial GET policy returns safe defaults.
  const getInitial = await env.call('getSearchToolPolicy')
  assert.equal(getInitial.status, 200)
  const initialBody = await readJson<GetSearchToolPolicyResponse>(getInitial)
  assert.equal(initialBody.ok, true)
  assert.equal(initialBody.data.global.toolsEnabled, false)
  assert.equal(initialBody.data.global.onlyIndexedWorkspaces, true)
  assert.equal(initialBody.data.global.allowCrossWorkspaceByDefault, false)
  assert.equal(initialBody.data.global.allowCurrentSessionSearch, true)
  const initialWsA = initialBody.data.workspaces.find(
    (w) => w.workspaceId === 'ws-a',
  )
  assert.ok(initialWsA)
  assert.equal(initialWsA.policy.currentSessionSearchEnabled, 'inherit')
  assert.equal(initialBody.data.externalHostLinked, false)
  assert.equal(initialBody.data.exposure.activeAgentCount, 0)

  // Empty update payload is rejected.
  const badEmpty = await env.call('updateSearchToolPolicy', { body: '{}' })
  assert.equal(badEmpty.status, 400)
  assert.equal((await readErr(badEmpty)).code, 'invalid_request')

  // Invalid allowCurrentSessionSearch type is rejected.
  const badAllowSelf = await env.call('updateSearchToolPolicy', {
    body: JSON.stringify({
      global: { allowCurrentSessionSearch: 'yes' },
    }),
  })
  assert.equal(badAllowSelf.status, 400)
  assert.equal((await readErr(badAllowSelf)).code, 'invalid_request')

  // Invalid mode enum is rejected.
  const badMode = await env.call('updateSearchToolPolicy', {
    body: JSON.stringify({
      workspace: { workspaceId: 'ws-a', crossWorkspaceEnabled: 'always' },
    }),
  })
  assert.equal(badMode.status, 400)
  assert.equal((await readErr(badMode)).code, 'invalid_request')

  const badSelfMode = await env.call('updateSearchToolPolicy', {
    body: JSON.stringify({
      workspace: { workspaceId: 'ws-a', currentSessionSearchEnabled: 'always' },
    }),
  })
  assert.equal(badSelfMode.status, 400)
  assert.equal((await readErr(badSelfMode)).code, 'invalid_request')

  // Update global + workspace policies.
  const updated = await env.call('updateSearchToolPolicy', {
    body: JSON.stringify({
      global: {
        toolsEnabled: true,
        onlyIndexedWorkspaces: false,
        allowCrossWorkspaceByDefault: false,
        allowCurrentSessionSearch: false,
      },
      workspace: {
        workspaceId: 'ws-b',
        allowCrossWorkspaceRead: false,
        currentSessionSearchEnabled: 'enabled',
      },
    }),
  })
  assert.equal(updated.status, 200)
  const updatedBody = await readJson<UpdateSearchToolPolicyResponse>(updated)
  assert.equal(updatedBody.data.global.toolsEnabled, true)
  assert.equal(updatedBody.data.global.onlyIndexedWorkspaces, false)
  assert.equal(updatedBody.data.global.allowCurrentSessionSearch, false)
  const wsB = updatedBody.data.workspaces.find((w) => w.workspaceId === 'ws-b')
  assert.ok(wsB)
  assert.equal(wsB.policy.allowCrossWorkspaceRead, false)
  assert.equal(wsB.policy.currentSessionSearchEnabled, 'enabled')

  // Session GET requires sessionId query parameter.
  const missingSessionId = await env.call('getSessionToolPolicy')
  assert.equal(missingSessionId.status, 400)
  assert.equal((await readErr(missingSessionId)).code, 'invalid_request')

  // Session GET returns resolved policy.
  const getSession = await env.call('getSessionToolPolicy', {
    query: '?sessionId=s1',
  })
  assert.equal(getSession.status, 200)
  const sessionBody = await readJson<GetSessionToolPolicyResponse>(getSession)
  assert.equal(sessionBody.data.workspaceId, 'ws-a')
  assert.equal(sessionBody.data.session.crossWorkspaceMode, 'inherit')
  assert.equal(sessionBody.data.effective.baseToolsVisible, true)
  assert.equal(sessionBody.data.effective.crossWorkspaceToolVisible, false)

  // Session POST validates mode.
  const badSessionMode = await env.call('updateSessionToolPolicy', {
    body: JSON.stringify({ sessionId: 's1', crossWorkspaceMode: 'bogus' }),
  })
  assert.equal(badSessionMode.status, 400)

  // Session POST overrides crossWorkspaceMode.
  const setSession = await env.call('updateSessionToolPolicy', {
    body: JSON.stringify({ sessionId: 's1', crossWorkspaceMode: 'enabled' }),
  })
  assert.equal(setSession.status, 200)
  const setSessionBody =
    await readJson<UpdateSessionToolPolicyResponse>(setSession)
  assert.equal(setSessionBody.data.session.crossWorkspaceMode, 'enabled')
  assert.equal(setSessionBody.data.effective.crossWorkspaceToolVisible, true)
})

test('cached scan and background scan start endpoints work for attachments and old generations', async () => {
  const env = createEnv({ snapshots: [] })

  // Before any scan, cached=only returns null without scanning.
  const emptyOldGen = await readJson<CachedScanOldGenerationsResponse>(
    await env.call('scanOldGenerations', { query: '?cached=only' }),
  )
  assert.equal(emptyOldGen.ok, true)
  assert.equal(emptyOldGen.data, null)

  const emptyAttach = await readJson<CachedScanAttachmentsResponse>(
    await env.call('scanAttachments', { query: '?cached=only' }),
  )
  assert.equal(emptyAttach.ok, true)
  assert.equal(emptyAttach.data, null)

  // Start background scans and deduplicate concurrent calls.
  const startOldGen1 = await readJson<StartOldGenerationsScanResponse>(
    await env.call('startOldGenerationsScan', { body: JSON.stringify({}) }),
  )
  assert.equal(startOldGen1.ok, true)
  assert.equal(startOldGen1.data.reused, false)
  assert.equal(startOldGen1.data.task.kind, 'oldgen_scan')

  const startAttach1 = await readJson<StartAttachmentsScanResponse>(
    await env.call('startAttachmentsScan', {
      body: JSON.stringify({ graceMinutes: 60 }),
    }),
  )
  assert.equal(startAttach1.ok, true)
  assert.equal(startAttach1.data.reused, false)
  assert.equal(startAttach1.data.task.kind, 'attachments_scan')

  // Wait until both background scans settle.
  for (let i = 0; i < 40; i += 1) {
    const status = await readJson<GetPluginTasksResponse>(
      await env.call('getTasks'),
    )
    if (
      status.data.activeTasks.length === 0 &&
      status.data.queuedTasks.length === 0
    ) {
      break
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }

  // Subsequent cached=only and cached=1 return cached results with fromCache: true.
  const cachedOldGen = await readJson<ScanOldGenerationsResponse>(
    await env.call('scanOldGenerations', { query: '?cached=only' }),
  )
  assert.equal(cachedOldGen.ok, true)
  assert.equal(cachedOldGen.data.fromCache, true)

  const cachedAttach = await readJson<ScanAttachmentsResponse>(
    await env.call('scanAttachments', {
      query: '?cached=1&graceMinutes=60',
    }),
  )
  assert.equal(cachedAttach.ok, true)
  assert.equal(cachedAttach.data.fromCache, true)
})
