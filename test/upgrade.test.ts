import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import {
  SESSION_FORMAT_VERSION,
  SessionId,
  SessionLogOffset,
} from '@deepseek-ai/dsh-session'
import type { Session, SessionHeader } from '@deepseek-ai/dsh-session'
import {
  SessionAlreadyOwnedError,
  SessionFormatUnsupportedError,
  SessionPersistenceCorruptionError,
  SessionPersistenceNotFoundError,
  SessionPersistenceRevision,
} from '@deepseek-ai/dsh-session-persistence'
import type {
  SessionHandle,
  SessionPersistenceSnapshot,
} from '@deepseek-ai/dsh-session-persistence'
import { UpgradeService } from '../src/server/upgrade/upgrade-service.ts'
import {
  JobAlreadyRunningError,
  UnsupportedBackendError,
} from '../src/server/errors.ts'
import type { UpgradeJobSnapshot } from '../src/types.ts'

interface SnapshotOptions {
  formatStatus?: 'current' | 'migration-required'
  path?: string
  kind?: string
  sizeBytes?: number
  header?: Partial<SessionHeader>
  eventCount?: number
  noLocation?: boolean
}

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
  options: SnapshotOptions = {},
): SessionPersistenceSnapshot {
  return {
    header: makeHeader(id, options.header),
    revision: SessionPersistenceRevision(`rev-${id}`),
    ...(options.formatStatus === undefined
      ? {}
      : { formatStatus: options.formatStatus }),
    ...(options.sizeBytes === undefined
      ? {}
      : { sizeBytes: options.sizeBytes }),
    ...(options.eventCount === undefined
      ? {}
      : { eventCount: options.eventCount }),
    ...(options.noLocation === true
      ? {}
      : {
          location: {
            kind: options.kind ?? 'jsonl',
            path: options.path ?? `/data/${id}/session.v4.jsonl.zstd`,
          },
        }),
  }
}

function makeHandle(
  id: SessionId,
  header: SessionHeader,
  onClose: () => void,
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
      onClose()
    },
    [Symbol.asyncDispose]: async () => {
      onClose()
    },
  }
}

type OpenImpl = (
  id: SessionId,
  access: 'read' | 'write',
  options?: { signal?: AbortSignal },
) => Promise<SessionHandle>

class FakePersistence {
  snapshots: SessionPersistenceSnapshot[]
  byId = new Map<string, SessionPersistenceSnapshot>()
  calls: string[] = []
  openImpl: OpenImpl | undefined
  statImpl:
    | ((
        id: SessionId,
        options?: { signal?: AbortSignal },
      ) => Promise<SessionPersistenceSnapshot | undefined>)
    | undefined
  listImpl:
    | ((options?: {
        signal?: AbortSignal
      }) => Promise<readonly SessionPersistenceSnapshot[]>)
    | undefined

  constructor(snapshots: SessionPersistenceSnapshot[] = []) {
    this.snapshots = snapshots
    for (const snapshot of snapshots) {
      this.byId.set(String(snapshot.header.id), snapshot)
    }
  }

  markCurrent(id: string, path?: string): void {
    const snapshot = this.byId.get(id)
    if (snapshot === undefined) return
    const updated: SessionPersistenceSnapshot = {
      ...snapshot,
      formatStatus: 'current',
      location: {
        kind: 'jsonl',
        path: path ?? `/data/${id}/session.v4.jsonl.zstd`,
      },
      revision: SessionPersistenceRevision(`rev-${id}-current`),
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
    return makeHandle(id, snapshot.header, () => {})
  }
}

interface ContextOptions {
  live?: Iterable<string>
  running?: Iterable<string>
  archived?: Iterable<string>
  cachedTitles?: Record<string, string>
  liveTitles?: Record<string, string>
}

function makeContext(
  persistence: FakePersistence,
  options: ContextOptions = {},
): Context {
  const liveSessions = new Map<string, Session>()
  for (const id of options.live ?? []) {
    liveSessions.set(id, { id: SessionId(id) } as unknown as Session)
  }
  const runningIds = new Set(options.running ?? [])
  const archivedIds = [...(options.archived ?? [])]
  const cachedTitles = new Map(Object.entries(options.cachedTitles ?? {}))
  const liveTitles = new Map(Object.entries(options.liveTitles ?? {}))
  const agents = {
    get: (id: SessionId) =>
      runningIds.has(String(id)) ? { status: 'running' } : undefined,
  }
  const workspaceRegistry = {
    archivedSessionIds: archivedIds.map((id) => SessionId(id)),
  }
  const sessionTitle = {
    get: (session: Session) => {
      const title = liveTitles.get(String(session.id))
      return title === undefined ? undefined : { title }
    },
  }
  const sessionProjections = {
    getProjections: (session: Session, keys?: readonly string[]) => ({
      values:
        keys === undefined || keys.includes('title')
          ? { title: liveTitles.get(String(session.id)) ?? null }
          : {},
    }),
    getProjectionsFromCache: (
      header: SessionHeader,
      keys?: readonly string[],
      _options?: { acceptLowerFormatVersion?: boolean },
    ) => ({
      values:
        keys === undefined || keys.includes('title')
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
    get(name: string) {
      if (name === 'workspaceRegistry') return workspaceRegistry
      if (name === 'agents') return agents
      if (name === 'sessionTitle') return sessionTitle
      return undefined
    },
  }
  return ctx as unknown as Context
}

async function waitForJob(
  service: UpgradeService,
  timeoutMs = 2000,
): Promise<UpgradeJobSnapshot> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const job = service.getJob()
    if (job.status !== 'running') return job
    await new Promise<void>((resolve) => setTimeout(resolve, 1))
  }
  throw new Error('upgrade job did not settle in time')
}

test('scanUpgrade parses storedVersion from path, includes archived, and sorts child-before-parent', async () => {
  const persistence = new FakePersistence([
    makeSnapshot('current-one', {
      formatStatus: 'current',
      path: '/data/current-one/session.v4.jsonl.zstd',
      sizeBytes: 10,
      header: { createdAt: 500 },
    }),
    makeSnapshot('child', {
      formatStatus: 'migration-required',
      path: '/data/child/session.v3.jsonl.zstd',
      sizeBytes: 111,
      header: {
        createdAt: 3000,
        parentSession: SessionId('parent'),
        origin: 'subagent',
        cwd: '/work',
      },
    }),
    makeSnapshot('parent', {
      formatStatus: 'migration-required',
      path: '/data/parent/session.jsonl.zstd',
      sizeBytes: 222,
      header: { createdAt: 1000, cwd: '/work' },
    }),
    makeSnapshot('archived-one', {
      formatStatus: 'migration-required',
      path: '/data/archived-one/session.v2.jsonl.zstd',
      sizeBytes: 333,
      header: { createdAt: 2000 },
    }),
    makeSnapshot('pending', { noLocation: true, header: { createdAt: 4000 } }),
  ])
  const ctx = makeContext(persistence, {
    live: ['child'],
    running: ['parent'],
    archived: ['archived-one'],
    cachedTitles: { parent: 'Parent title', 'archived-one': 'Archived title' },
    liveTitles: { child: 'Child live title' },
  })
  const service = new UpgradeService(ctx)
  const result = await service.scanUpgrade()
  assert.equal(result.backend, 'jsonl')
  assert.equal(result.totalSessions, 5)
  assert.equal(result.currentSessions, 1)
  assert.equal(result.targetVersion, 4)
  assert.equal(result.inUseCount, 2)
  assert.equal(typeof result.scannedAt, 'number')
  assert.deepEqual(
    result.candidates.map((candidate) => candidate.sessionId),
    ['child', 'parent', 'archived-one'],
  )

  const child = result.candidates[0]
  assert.equal(child.title, 'Child live title')
  assert.equal(child.cwd, '/work')
  assert.equal(child.origin, 'subagent')
  assert.equal(child.parentSessionId, 'parent')
  assert.equal(child.archived, false)
  assert.equal(child.inUse, true)
  assert.equal(child.storedVersion, 3)
  assert.equal(child.targetVersion, 4)
  assert.equal(child.formatStatus, 'migration-required')
  assert.equal(child.path, '/data/child/session.v3.jsonl.zstd')
  assert.equal(child.sizeBytes, 111)
  assert.equal(child.createdAt, 3000)

  const parent = result.candidates[1]
  assert.equal(parent.title, 'Parent title')
  assert.equal(parent.storedVersion, 0)
  assert.equal(parent.inUse, true)
  assert.equal(parent.archived, false)
  assert.equal(parent.origin, null)
  assert.equal(parent.parentSessionId, null)

  const archived = result.candidates[2]
  assert.equal(archived.title, 'Archived title')
  assert.equal(archived.archived, true)
  assert.equal(archived.inUse, false)
  assert.equal(archived.storedVersion, 2)
})

test('scanUpgrade classifies SQLite and non-JSONL backends as unsupported and empty stores as jsonl', async () => {
  const sqlite = new FakePersistence([
    makeSnapshot('sqlite-session', {
      formatStatus: 'current',
      noLocation: true,
      eventCount: 12,
    }),
  ])
  const sqliteResult = await new UpgradeService(
    makeContext(sqlite),
  ).scanUpgrade()
  assert.equal(sqliteResult.backend, 'unsupported')
  assert.deepEqual(sqliteResult.candidates, [])
  assert.equal(sqliteResult.totalSessions, 1)
  assert.equal(sqliteResult.currentSessions, 1)

  const other = new FakePersistence([
    makeSnapshot('other', {
      formatStatus: 'migration-required',
      kind: 'sqlite',
      path: '/x/session.v3.jsonl',
    }),
  ])
  const otherResult = await new UpgradeService(makeContext(other)).scanUpgrade()
  assert.equal(otherResult.backend, 'unsupported')
  assert.deepEqual(otherResult.candidates, [])

  const emptyResult = await new UpgradeService(
    makeContext(new FakePersistence([])),
  ).scanUpgrade()
  assert.equal(emptyResult.backend, 'jsonl')
  assert.equal(emptyResult.totalSessions, 0)
  assert.equal(emptyResult.currentSessions, 0)
})

test('scanUpgrade keeps candidates whose artifact filename cannot be classified', async () => {
  const persistence = new FakePersistence([
    makeSnapshot('weird', {
      formatStatus: 'migration-required',
      path: '/data/weird/legacy.bin',
    }),
    makeSnapshot('noncanonical', {
      formatStatus: 'migration-required',
      path: '/data/noncanonical/session.v03.jsonl.zstd',
    }),
  ])
  const result = await new UpgradeService(
    makeContext(persistence),
  ).scanUpgrade()
  assert.deepEqual(
    result.candidates.map((candidate) => [
      candidate.sessionId,
      candidate.storedVersion,
    ]),
    [
      ['noncanonical', null],
      ['weird', null],
    ],
  )
})

test('startUpgrade runs serially in child-before-parent order and verifies current status', async () => {
  const persistence = new FakePersistence([
    makeSnapshot('parent', {
      formatStatus: 'migration-required',
      path: '/data/parent/session.v3.jsonl.zstd',
      sizeBytes: 10,
      header: { createdAt: 1000 },
    }),
    makeSnapshot('child', {
      formatStatus: 'migration-required',
      path: '/data/child/session.v3.jsonl.zstd',
      sizeBytes: 20,
      header: { createdAt: 2000, parentSession: SessionId('parent') },
    }),
  ])
  const opened: string[] = []
  const closed: string[] = []
  persistence.openImpl = async (id, access) => {
    assert.equal(access, 'write')
    const key = String(id)
    opened.push(key)
    persistence.markCurrent(key, `/data/${key}/session.v4.jsonl.zstd`)
    return makeHandle(id, makeHeader(key), () => {
      closed.push(key)
    })
  }
  const service = new UpgradeService(makeContext(persistence))
  const initial = await service.startUpgrade({})
  assert.equal(initial.status, 'running')
  assert.equal(initial.total, 2)
  assert.equal(initial.requestedIds, null)
  const final = await waitForJob(service)
  assert.equal(final.status, 'completed')
  assert.deepEqual(opened, ['child', 'parent'])
  assert.deepEqual(closed, ['child', 'parent'])
  assert.deepEqual(
    final.results.map((result) => result.sessionId),
    ['child', 'parent'],
  )
  assert.deepEqual(
    final.results.map((result) => result.outcome),
    ['upgraded', 'upgraded'],
  )
  assert.equal(final.succeeded, 2)
  assert.equal(final.skipped, 0)
  assert.equal(final.failed, 0)
  assert.equal(final.completed, 2)
  assert.equal(final.total, 2)
  assert.equal(final.currentId, null)
  assert.equal(typeof final.startedAt, 'number')
  assert.equal(typeof final.finishedAt, 'number')
  assert.equal(final.results[0].path, '/data/child/session.v4.jsonl.zstd')
  assert.ok(final.results[0].durationMs >= 0)
  assert.equal(persistence.calls.filter((call) => call === 'list').length, 1)
})

test('startUpgrade honors requested ids and reports already_current and not_found', async () => {
  const persistence = new FakePersistence([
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
    makeSnapshot('current', {
      formatStatus: 'current',
      path: '/data/current/session.v4.jsonl.zstd',
    }),
  ])
  const opened: string[] = []
  persistence.openImpl = async (id) => {
    opened.push(String(id))
    persistence.markCurrent(String(id))
    return makeHandle(id, makeHeader(String(id)), () => {})
  }
  const service = new UpgradeService(makeContext(persistence))
  const initial = await service.startUpgrade({
    sessionIds: ['parent', 'child', 'current', 'missing'],
  })
  assert.equal(initial.requestedIds?.join(','), 'parent,child,current,missing')
  assert.equal(initial.total, 4)
  const final = await waitForJob(service)
  assert.deepEqual(opened, ['child', 'parent'])
  const outcomes = new Map(
    final.results.map((result) => [result.sessionId, result.outcome]),
  )
  assert.equal(outcomes.get('child'), 'upgraded')
  assert.equal(outcomes.get('parent'), 'upgraded')
  assert.equal(outcomes.get('current'), 'already_current')
  assert.equal(outcomes.get('missing'), 'not_found')
  assert.equal(final.succeeded, 2)
  assert.equal(final.skipped, 1)
  assert.equal(final.failed, 1)
  assert.equal(final.completed, 4)
})

test('startUpgrade retries once on JsonlGenerationSourceChangedError', async () => {
  const persistence = new FakePersistence([
    makeSnapshot('s1', {
      formatStatus: 'migration-required',
      path: '/data/s1/session.v3.jsonl.zstd',
    }),
  ])
  let attempts = 0
  persistence.openImpl = async (id) => {
    attempts += 1
    if (attempts === 1) {
      throw Object.assign(new Error('changed'), {
        name: 'JsonlGenerationSourceChangedError',
        path: '/data/s1/session.v3.jsonl.zstd',
      })
    }
    persistence.markCurrent(String(id))
    return makeHandle(id, makeHeader(String(id)), () => {})
  }
  const service = new UpgradeService(makeContext(persistence))
  await service.startUpgrade({})
  const final = await waitForJob(service)
  assert.equal(attempts, 2)
  assert.equal(final.status, 'completed')
  assert.equal(final.results[0].outcome, 'upgraded')
  assert.equal(final.succeeded, 1)
})

test('startUpgrade stops retrying after one source-changed retry and continues the batch', async () => {
  const persistence = new FakePersistence([
    makeSnapshot('bad', {
      formatStatus: 'migration-required',
      path: '/data/bad/session.v3.jsonl.zstd',
    }),
    makeSnapshot('good', {
      formatStatus: 'migration-required',
      path: '/data/good/session.v3.jsonl.zstd',
    }),
  ])
  const attempts = new Map<string, number>()
  persistence.openImpl = async (id) => {
    const key = String(id)
    attempts.set(key, (attempts.get(key) ?? 0) + 1)
    if (key === 'bad') {
      throw Object.assign(new Error('still changed'), {
        name: 'JsonlGenerationSourceChangedError',
      })
    }
    persistence.markCurrent(key)
    return makeHandle(id, makeHeader(key), () => {})
  }
  const service = new UpgradeService(makeContext(persistence))
  await service.startUpgrade({})
  const final = await waitForJob(service)
  assert.equal(attempts.get('bad'), 2)
  assert.equal(attempts.get('good'), 1)
  assert.equal(final.status, 'completed')
  const bad = final.results.find((result) => result.sessionId === 'bad')
  const good = final.results.find((result) => result.sessionId === 'good')
  assert.equal(bad?.outcome, 'error')
  assert.equal(good?.outcome, 'upgraded')
  assert.equal(final.failed, 1)
  assert.equal(final.succeeded, 1)
})

test('startUpgrade classifies per-session failures without aborting the batch', async () => {
  const persistence = new FakePersistence([
    makeSnapshot('owned', {
      formatStatus: 'migration-required',
      path: '/data/owned/session.v3.jsonl.zstd',
    }),
    makeSnapshot('unsupported', {
      formatStatus: 'migration-required',
      path: '/data/unsupported/session.v3.jsonl.zstd',
    }),
    makeSnapshot('corrupt', {
      formatStatus: 'migration-required',
      path: '/data/corrupt/session.v3.jsonl.zstd',
    }),
    makeSnapshot('missing', {
      formatStatus: 'migration-required',
      path: '/data/missing/session.v3.jsonl.zstd',
    }),
    makeSnapshot('ok', {
      formatStatus: 'migration-required',
      path: '/data/ok/session.v3.jsonl.zstd',
    }),
  ])
  persistence.openImpl = async (id) => {
    const key = String(id)
    if (key === 'owned') throw new SessionAlreadyOwnedError(id)
    if (key === 'unsupported') {
      throw new SessionFormatUnsupportedError('future event', {
        kind: 'jsonl',
        path: `/data/${key}/session.v3.jsonl.zstd`,
      })
    }
    if (key === 'corrupt') {
      throw new SessionPersistenceCorruptionError('corrupt log', {
        cause: new Error('bad'),
      })
    }
    if (key === 'missing') throw new SessionPersistenceNotFoundError(id)
    persistence.markCurrent(key)
    return makeHandle(id, makeHeader(key), () => {})
  }
  const service = new UpgradeService(makeContext(persistence))
  await service.startUpgrade({})
  const final = await waitForJob(service)
  const results = new Map(
    final.results.map((result) => [result.sessionId, result]),
  )
  assert.equal(results.get('owned')?.outcome, 'skipped_in_use')
  assert.equal(results.get('unsupported')?.outcome, 'unsupported')
  assert.equal(
    results.get('unsupported')?.path,
    '/data/unsupported/session.v3.jsonl.zstd',
  )
  assert.equal(results.get('corrupt')?.outcome, 'corrupt')
  assert.equal(results.get('missing')?.outcome, 'not_found')
  assert.equal(results.get('ok')?.outcome, 'upgraded')
  assert.equal(final.status, 'completed')
  assert.equal(final.succeeded, 1)
  assert.equal(final.skipped, 1)
  assert.equal(final.failed, 3)
  assert.equal(final.completed, 5)
})

test('startUpgrade reports an error when the post-upgrade stat is not current', async () => {
  const persistence = new FakePersistence([
    makeSnapshot('s1', {
      formatStatus: 'migration-required',
      path: '/data/s1/session.v3.jsonl.zstd',
    }),
  ])
  persistence.openImpl = async (id) =>
    makeHandle(id, makeHeader(String(id)), () => {})
  const service = new UpgradeService(makeContext(persistence))
  await service.startUpgrade({})
  const final = await waitForJob(service)
  assert.equal(final.results[0].outcome, 'error')
  assert.match(
    final.results[0].message ?? '',
    /did not produce a current-format artifact/,
  )
  assert.equal(final.failed, 1)
})

test('cancelUpgrade aborts the active job and returns a cancelled snapshot', async () => {
  const persistence = new FakePersistence([
    makeSnapshot('s1', {
      formatStatus: 'migration-required',
      path: '/data/s1/session.v3.jsonl.zstd',
    }),
    makeSnapshot('s2', {
      formatStatus: 'migration-required',
      path: '/data/s2/session.v3.jsonl.zstd',
    }),
  ])
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let markStarted!: () => void
  const started = new Promise<void>((resolve) => {
    markStarted = resolve
  })
  persistence.openImpl = async (id, _access, options) => {
    markStarted()
    await gate
    options?.signal?.throwIfAborted()
    return makeHandle(id, makeHeader(String(id)), () => {})
  }
  const service = new UpgradeService(makeContext(persistence))
  const initial = await service.startUpgrade({})
  assert.equal(initial.status, 'running')
  await started
  const cancelPromise = service.cancelUpgrade()
  release()
  const cancelled = await cancelPromise
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(cancelled.cancelRequested, true)
  assert.equal(cancelled.completed, 0)
  assert.equal(cancelled.currentId, null)
  assert.equal(cancelled.results.length, 0)
  assert.equal(typeof cancelled.finishedAt, 'number')
  assert.equal(service.getJob().status, 'cancelled')
})

test('cancelUpgrade on an idle service returns the idle snapshot', async () => {
  const service = new UpgradeService(makeContext(new FakePersistence([])))
  const snapshot = await service.cancelUpgrade()
  assert.equal(snapshot.status, 'idle')
  assert.equal(snapshot.startedAt, null)
  assert.equal(snapshot.finishedAt, null)
  assert.deepEqual(snapshot.results, [])
})

test('startUpgrade rejects a concurrent start with job_already_running', async () => {
  const persistence = new FakePersistence([
    makeSnapshot('s1', {
      formatStatus: 'migration-required',
      path: '/data/s1/session.v3.jsonl.zstd',
    }),
  ])
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let markStarted!: () => void
  const started = new Promise<void>((resolve) => {
    markStarted = resolve
  })
  persistence.openImpl = async (id, _access, options) => {
    markStarted()
    await gate
    options?.signal?.throwIfAborted()
    return makeHandle(id, makeHeader(String(id)), () => {})
  }
  const service = new UpgradeService(makeContext(persistence))
  await service.startUpgrade({})
  await started
  await assert.rejects(
    () => service.startUpgrade({}),
    (error: unknown) => {
      assert.ok(error instanceof JobAlreadyRunningError)
      assert.equal(error.code, 'job_already_running')
      return true
    },
  )
  const cancelPromise = service.cancelUpgrade()
  release()
  const cancelled = await cancelPromise
  assert.equal(cancelled.status, 'cancelled')
})

test('startUpgrade rejects unsupported backends', async () => {
  const persistence = new FakePersistence([
    makeSnapshot('sqlite', {
      formatStatus: 'current',
      noLocation: true,
      eventCount: 3,
    }),
  ])
  const service = new UpgradeService(makeContext(persistence))
  await assert.rejects(
    () => service.startUpgrade({}),
    (error: unknown) => {
      assert.ok(error instanceof UnsupportedBackendError)
      assert.equal(error.code, 'unsupported_backend')
      return true
    },
  )
  assert.equal(service.getJob().status, 'idle')
})

test('dispose aborts an active job and prevents new starts', async () => {
  const persistence = new FakePersistence([
    makeSnapshot('s1', {
      formatStatus: 'migration-required',
      path: '/data/s1/session.v3.jsonl.zstd',
    }),
  ])
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let markStarted!: () => void
  const started = new Promise<void>((resolve) => {
    markStarted = resolve
  })
  persistence.openImpl = async (id, _access, options) => {
    markStarted()
    await gate
    options?.signal?.throwIfAborted()
    return makeHandle(id, makeHeader(String(id)), () => {})
  }
  const service = new UpgradeService(makeContext(persistence))
  await service.startUpgrade({})
  await started
  const disposePromise = service.dispose()
  release()
  await disposePromise
  const job = service.getJob()
  assert.equal(job.status, 'cancelled')
  assert.equal(job.cancelRequested, true)
  await assert.rejects(() => service.startUpgrade({}), /disposed/)
})
