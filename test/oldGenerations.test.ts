import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { SESSION_FORMAT_VERSION, SessionId } from '@deepseek-ai/dsh-session'
import type { Session, SessionHeader } from '@deepseek-ai/dsh-session'
import {
  SessionPersistenceCorruptionError,
  SessionPersistenceRevision,
} from '@deepseek-ai/dsh-session-persistence'
import type { SessionPersistenceSnapshot } from '@deepseek-ai/dsh-session-persistence'
import { OldGenerationService } from '../src/server/upgrade/old-generations.ts'
import { UnsupportedBackendError } from '../src/server/errors.ts'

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
  path: string,
  formatStatus: 'current' | 'migration-required',
  header: Partial<SessionHeader> = {},
): SessionPersistenceSnapshot {
  return {
    header: makeHeader(id, header),
    formatStatus,
    revision: SessionPersistenceRevision(`rev-${id}`),
    location: { kind: 'jsonl', path },
  }
}

async function writeFixtureFile(
  path: string,
  content: string,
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

type StatImpl = (
  id: SessionId,
  options?: { signal?: AbortSignal },
) => Promise<SessionPersistenceSnapshot | undefined>

class FakePersistence {
  snapshots: SessionPersistenceSnapshot[]
  statImpl: StatImpl | undefined
  listCalls = 0

  constructor(snapshots: SessionPersistenceSnapshot[]) {
    this.snapshots = snapshots
  }

  async list(_options?: {
    signal?: AbortSignal
  }): Promise<readonly SessionPersistenceSnapshot[]> {
    this.listCalls += 1
    return this.snapshots
  }

  async stat(
    id: SessionId,
    options?: { signal?: AbortSignal },
  ): Promise<SessionPersistenceSnapshot | undefined> {
    if (this.statImpl !== undefined) return this.statImpl(id, options)
    return this.snapshots.find(
      (snapshot) => String(snapshot.header.id) === String(id),
    )
  }
}

interface ContextOptions {
  live?: Iterable<string>
  running?: Iterable<string>
  archived?: Iterable<string>
  cachedTitles?: Record<string, string>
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
  const archivedIds = [...(options.archived ?? [])].map((id) => SessionId(id))
  const cachedTitles = new Map(Object.entries(options.cachedTitles ?? {}))
  const ctx = {
    sessionPersistence: persistence,
    sessions: {
      get: (id: SessionId) => liveSessions.get(String(id)),
    },
    sessionProjections: {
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
    },
    get(name: string) {
      if (name === 'workspaceRegistry') {
        return { archivedSessionIds: archivedIds }
      }
      if (name === 'agents') {
        return {
          get: (id: SessionId) =>
            runningIds.has(String(id)) ? { status: 'running' } : undefined,
        }
      }
      return undefined
    },
  }
  return ctx as unknown as Context
}

const SIZES = {
  aV0: 10,
  aV3: 20,
  aV4: 30,
  aLock: 1,
  aTmp: 5,
  aV3Tmp: 7,
  aPlainV2: 11,
  aPlainV0: 12,
  aV03: 13,
  aV0Tagged: 14,
  aFutureV5: 15,
  dV1: 40,
  dV4: 50,
  bV0: 5,
  bV3: 60,
  cV4: 70,
  eV2: 25,
  eV4: 35,
} as const

interface Fixture {
  root: string
  snapshots: SessionPersistenceSnapshot[]
  paths: {
    a: string
    b: string
    c: string
    d: string
    e: string
  }
}

async function createFixture(t: TestContext): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-manager-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const a = join(root, 'a')
  const b = join(root, 'b')
  const c = join(root, 'c')
  const d = join(root, 'd')
  const e = join(root, 'e')
  await writeFixtureFile(join(a, 'session.jsonl.zstd'), 'a'.repeat(SIZES.aV0))
  await writeFixtureFile(
    join(a, 'session.v3.jsonl.zstd'),
    'b'.repeat(SIZES.aV3),
  )
  await writeFixtureFile(
    join(a, 'session.v4.jsonl.zstd'),
    'c'.repeat(SIZES.aV4),
  )
  await writeFixtureFile(join(a, 'session.lock'), 'l'.repeat(SIZES.aLock))
  await writeFixtureFile(join(a, '.rollback-abc.tmp'), 't'.repeat(SIZES.aTmp))
  await writeFixtureFile(
    join(a, 'session.v3.jsonl.zstd.tmp'),
    'u'.repeat(SIZES.aV3Tmp),
  )
  await writeFixtureFile(
    join(a, 'session.v2.jsonl'),
    'p'.repeat(SIZES.aPlainV2),
  )
  await writeFixtureFile(join(a, 'session.jsonl'), 'q'.repeat(SIZES.aPlainV0))
  await writeFixtureFile(
    join(a, 'session.v03.jsonl.zstd'),
    'r'.repeat(SIZES.aV03),
  )
  await writeFixtureFile(
    join(a, 'session.v0.jsonl.zstd'),
    's'.repeat(SIZES.aV0Tagged),
  )
  await writeFixtureFile(
    join(a, 'session.v5.jsonl.zstd'),
    'v'.repeat(SIZES.aFutureV5),
  )
  // A directory named like a generation must never be treated as a file.
  await mkdir(join(a, 'session.v1.jsonl.zstd'), { recursive: true })

  await writeFixtureFile(join(b, 'session.jsonl.zstd'), 'B'.repeat(SIZES.bV0))
  await writeFixtureFile(
    join(b, 'session.v3.jsonl.zstd'),
    'C'.repeat(SIZES.bV3),
  )

  await writeFixtureFile(
    join(c, 'session.v4.jsonl.zstd'),
    'D'.repeat(SIZES.cV4),
  )

  await writeFixtureFile(
    join(d, 'session.v1.jsonl.zstd'),
    'E'.repeat(SIZES.dV1),
  )
  await writeFixtureFile(
    join(d, 'session.v4.jsonl.zstd'),
    'F'.repeat(SIZES.dV4),
  )

  await writeFixtureFile(
    join(e, 'session.v2.jsonl.zstd'),
    'G'.repeat(SIZES.eV2),
  )
  await writeFixtureFile(
    join(e, 'session.v4.jsonl.zstd'),
    'H'.repeat(SIZES.eV4),
  )

  const snapshots = [
    makeSnapshot('a', join(a, 'session.v4.jsonl.zstd'), 'current', {
      cwd: '/work/a',
    }),
    makeSnapshot('b', join(b, 'session.v3.jsonl.zstd'), 'migration-required'),
    makeSnapshot('c', join(c, 'session.v4.jsonl.zstd'), 'current'),
    makeSnapshot('d', join(d, 'session.v4.jsonl.zstd'), 'current'),
    makeSnapshot('e', join(e, 'session.v4.jsonl.zstd'), 'current'),
  ]
  return {
    root,
    snapshots,
    paths: { a, b, c, d, e },
  }
}

test('scanOldGenerations finds only canonical older same-compression regular files', async (t) => {
  const fixture = await createFixture(t)
  const persistence = new FakePersistence(fixture.snapshots)
  const service = new OldGenerationService(
    makeContext(persistence, {
      live: ['e'],
      archived: ['d'],
      cachedTitles: { a: 'Session A' },
    }),
  )
  const result = await service.scanOldGenerations()
  assert.equal(result.backend, 'jsonl')
  assert.equal(result.totalFiles, 4)
  assert.equal(result.totalBytes, SIZES.aV0 + SIZES.aV3 + SIZES.dV1 + SIZES.eV2)
  assert.equal(typeof result.scannedAt, 'number')
  assert.deepEqual(
    result.sessions.map((session) => session.sessionId),
    ['a', 'd', 'e'],
  )

  const a = result.sessions[0]
  assert.equal(a.title, 'Session A')
  assert.equal(a.cwd, '/work/a')
  assert.equal(a.archived, false)
  assert.equal(a.currentVersion, 4)
  assert.equal(a.currentPath, join(fixture.paths.a, 'session.v4.jsonl.zstd'))
  assert.equal(a.fileCount, 2)
  assert.equal(a.totalBytes, SIZES.aV0 + SIZES.aV3)
  assert.deepEqual(
    a.files.map((file) => ({
      name: file.name,
      version: file.version,
      sizeBytes: file.sizeBytes,
    })),
    [
      { name: 'session.jsonl.zstd', version: 0, sizeBytes: SIZES.aV0 },
      { name: 'session.v3.jsonl.zstd', version: 3, sizeBytes: SIZES.aV3 },
    ],
  )
  assert.deepEqual(
    a.files.map((file) => file.path),
    [
      join(fixture.paths.a, 'session.jsonl.zstd'),
      join(fixture.paths.a, 'session.v3.jsonl.zstd'),
    ],
  )

  const d = result.sessions[1]
  assert.equal(d.archived, true)
  assert.deepEqual(
    d.files.map((file) => file.name),
    ['session.v1.jsonl.zstd'],
  )
  const e = result.sessions[2]
  assert.equal(e.archived, false)
  assert.deepEqual(
    e.files.map((file) => file.name),
    ['session.v2.jsonl.zstd'],
  )

  // Scanning is read-only: every file (including the v4, lock, and tmp files) remains.
  for (const name of [
    'session.jsonl.zstd',
    'session.v3.jsonl.zstd',
    'session.v4.jsonl.zstd',
    'session.lock',
    '.rollback-abc.tmp',
  ]) {
    assert.equal(
      await exists(join(fixture.paths.a, name)),
      true,
      `${name} remains`,
    )
  }
})

test('cleanOldGenerations removes only verified old generations and reports freed bytes', async (t) => {
  const fixture = await createFixture(t)
  const persistence = new FakePersistence(fixture.snapshots)
  const service = new OldGenerationService(
    makeContext(persistence, { live: ['e'], archived: ['d'] }),
  )
  const result = await service.cleanOldGenerations({})
  assert.equal(result.deletedFiles, 3)
  assert.equal(result.freedBytes, SIZES.aV0 + SIZES.aV3 + SIZES.dV1)
  assert.deepEqual(result.cleanedSessionIds, ['a', 'd'])
  assert.equal(result.errors.length, 0)
  assert.equal(result.skipped.length, 1)
  assert.equal(result.skipped[0].sessionId, 'e')
  assert.equal(result.skipped[0].reason, 'in_use')
  assert.equal(result.skipped[0].path, null)

  // Removed: only canonical old same-compression files.
  assert.equal(await exists(join(fixture.paths.a, 'session.jsonl.zstd')), false)
  assert.equal(
    await exists(join(fixture.paths.a, 'session.v3.jsonl.zstd')),
    false,
  )
  assert.equal(
    await exists(join(fixture.paths.d, 'session.v1.jsonl.zstd')),
    false,
  )

  // Never removed: current v4, lock, temp, opposite compression, noncanonical, future, directory.
  const mustRemain = [
    'session.v4.jsonl.zstd',
    'session.lock',
    '.rollback-abc.tmp',
    'session.v3.jsonl.zstd.tmp',
    'session.v2.jsonl',
    'session.jsonl',
    'session.v03.jsonl.zstd',
    'session.v0.jsonl.zstd',
    'session.v5.jsonl.zstd',
    'session.v1.jsonl.zstd',
  ]
  for (const name of mustRemain) {
    assert.equal(
      await exists(join(fixture.paths.a, name)),
      true,
      `${name} must survive cleanup`,
    )
  }
  assert.equal(
    await exists(join(fixture.paths.d, 'session.v4.jsonl.zstd')),
    true,
  )

  // Live session E and migration-required session B were left untouched.
  assert.equal(
    await exists(join(fixture.paths.e, 'session.v2.jsonl.zstd')),
    true,
  )
  assert.equal(await exists(join(fixture.paths.b, 'session.jsonl.zstd')), true)
  assert.equal(
    await exists(join(fixture.paths.b, 'session.v3.jsonl.zstd')),
    true,
  )
  // Session C had no old files.
  assert.equal(
    await exists(join(fixture.paths.c, 'session.v4.jsonl.zstd')),
    true,
  )
})

test('cleanOldGenerations skips requested sessions with precise reasons', async (t) => {
  const fixture = await createFixture(t)
  const persistence = new FakePersistence(fixture.snapshots)
  const runningService = new OldGenerationService(
    makeContext(persistence, { live: ['e'], running: ['c'] }),
  )
  const result = await runningService.cleanOldGenerations({
    sessionIds: ['b', 'c', 'e', 'missing'],
  })
  assert.equal(result.deletedFiles, 0)
  assert.equal(result.freedBytes, 0)
  assert.deepEqual(result.cleanedSessionIds, [])
  assert.equal(result.errors.length, 0)
  const reasons = new Map(
    result.skipped.map((skip) => [skip.sessionId, skip.reason]),
  )
  assert.equal(reasons.get('b'), 'not_current')
  assert.equal(reasons.get('c'), 'in_use')
  assert.equal(reasons.get('e'), 'in_use')
  assert.equal(reasons.get('missing'), 'not_found')
  assert.equal(await exists(join(fixture.paths.b, 'session.jsonl.zstd')), true)
  assert.equal(
    await exists(join(fixture.paths.b, 'session.v3.jsonl.zstd')),
    true,
  )
  assert.equal(
    await exists(join(fixture.paths.e, 'session.v2.jsonl.zstd')),
    true,
  )

  const idleService = new OldGenerationService(makeContext(persistence))
  const nothing = await idleService.cleanOldGenerations({ sessionIds: ['c'] })
  assert.equal(nothing.deletedFiles, 0)
  assert.equal(nothing.skipped.length, 1)
  assert.equal(nothing.skipped[0].reason, 'nothing_to_clean')
  assert.equal(nothing.skipped[0].sessionId, 'c')
})

test('cleanOldGenerations re-stats and skips sessions that are no longer current', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-manager-restat-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const sDir = join(root, 's')
  const uDir = join(root, 'u')
  const vDir = join(root, 'v')
  const wDir = join(root, 'w')
  for (const [dir, id] of [
    [sDir, 's'],
    [uDir, 'u'],
    [vDir, 'v'],
    [wDir, 'w'],
  ] as const) {
    await writeFixtureFile(join(dir, 'session.v3.jsonl.zstd'), id.repeat(20))
    await writeFixtureFile(join(dir, 'session.v4.jsonl.zstd'), id.repeat(30))
  }
  const snapshots = [
    makeSnapshot('s', join(sDir, 'session.v4.jsonl.zstd'), 'current'),
    makeSnapshot('u', join(uDir, 'session.v4.jsonl.zstd'), 'current'),
    makeSnapshot('v', join(vDir, 'session.v4.jsonl.zstd'), 'current'),
    makeSnapshot('w', join(wDir, 'session.v4.jsonl.zstd'), 'current'),
  ]
  const persistence = new FakePersistence(snapshots)
  persistence.statImpl = async (id) => {
    const key = String(id)
    if (key === 's') {
      // Between list() and clean(), the session is no longer current.
      return makeSnapshot(
        's',
        join(sDir, 'session.v3.jsonl.zstd'),
        'migration-required',
      )
    }
    if (key === 'u') return undefined
    if (key === 'v') {
      throw new SessionPersistenceCorruptionError('corrupt log', {
        cause: new Error('bad bytes'),
      })
    }
    if (key === 'w') {
      // The current artifact claims a v3 basename: never delete its siblings.
      return makeSnapshot('w', join(wDir, 'session.v3.jsonl.zstd'), 'current')
    }
    return undefined
  }
  const service = new OldGenerationService(makeContext(persistence))
  const result = await service.cleanOldGenerations({
    sessionIds: ['s', 'u', 'v', 'w'],
  })
  assert.equal(result.deletedFiles, 0)
  assert.equal(result.freedBytes, 0)
  assert.deepEqual(result.cleanedSessionIds, [])
  const reasons = new Map(
    result.skipped.map((skip) => [skip.sessionId, skip.reason]),
  )
  assert.equal(reasons.get('s'), 'not_current')
  assert.equal(reasons.get('u'), 'not_found')
  assert.equal(reasons.get('v'), 'corrupt')
  assert.equal(reasons.get('w'), 'not_current')
  for (const dir of [sDir, uDir, vDir, wDir]) {
    assert.equal(await exists(join(dir, 'session.v3.jsonl.zstd')), true)
    assert.equal(await exists(join(dir, 'session.v4.jsonl.zstd')), true)
  }
})

test('old-generation cleanup rejects non-JSONL backends', async () => {
  const sqliteSnapshot: SessionPersistenceSnapshot = {
    header: makeHeader('sqlite'),
    formatStatus: 'current',
    eventCount: 4,
    revision: SessionPersistenceRevision('rev-sqlite'),
  }
  const persistence = new FakePersistence([sqliteSnapshot])
  const service = new OldGenerationService(makeContext(persistence))
  const scan = await service.scanOldGenerations()
  assert.equal(scan.backend, 'unsupported')
  assert.deepEqual(scan.sessions, [])
  assert.equal(scan.totalFiles, 0)
  assert.equal(scan.totalBytes, 0)
  await assert.rejects(
    () => service.cleanOldGenerations({}),
    (error: unknown) => {
      assert.ok(error instanceof UnsupportedBackendError)
      assert.equal(error.code, 'unsupported_backend')
      return true
    },
  )
})
