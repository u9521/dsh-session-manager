import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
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
  SessionPersistenceNotFoundError,
  SessionPersistenceRevision,
} from '@deepseek-ai/dsh-session-persistence'
import type {
  SessionHandle,
  SessionPersistenceSnapshot,
} from '@deepseek-ai/dsh-session-persistence'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import { RollbackService } from '../src/server/rollback/rollback-service.ts'
import {
  atomicRewriteV4Jsonl,
  compressZstdFrame,
  decompressZstdFrames,
  isZstdBuffer,
  readV4Jsonl,
  rewriteHeaderLineIsSeeded,
  scanZstdFrames,
} from '../src/server/rollback/v4-jsonl-writer.ts'
import {
  classifyRollbackSubsessions,
  computeConfirmationLevel,
  computeRollbackPlanHash,
  resolveRollbackBoundary,
  type RawSessionEvent,
  type RollbackTreeNode,
} from '../src/server/rollback/boundary.ts'
import { WORKSPACE_SEARCH_ENGINE_TAG } from '../src/server/routes.ts'
import type { AgentDisposeTracker } from '../src/server/core/agent-tracker.ts'
import {
  RollbackInProgressError,
  RollbackInheritedPrefixError,
  RollbackInvalidCutError,
  RollbackPlanStaleError,
  RollbackUnsupportedSessionError,
  SessionActiveError,
  UnsupportedBackendError,
} from '../src/server/errors.ts'
import type { RollbackSubsessionSummary, SessionOrigin } from '../src/types.ts'

const ZSTD_MAGIC = 0xfd2fb528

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

function sessionHeaderLine(
  id: string,
  extra: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    type: 'session',
    version: 4,
    id,
    createdAt: 1000,
    cwd: '/work/' + id,
    isSeeded: false,
    ...extra,
  })
}

async function writeZstdV4(
  path: string,
  headerLine: string,
  events: readonly RawSessionEvent[],
): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await atomicRewriteV4Jsonl(
    path,
    headerLine,
    events.map((event) => JSON.stringify(event)),
  )
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function listTempFiles(dir: string): Promise<string[]> {
  const names = await readdir(dir)
  return names.filter(
    (name) => name.startsWith('.rollback-') && name.endsWith('.tmp'),
  )
}

function ev(
  seq: number,
  type: string,
  data?: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): RawSessionEvent {
  return {
    type,
    seq,
    time: 1000 + seq,
    ...(data === undefined ? {} : { data }),
    ...extra,
  }
}

function userEvent(
  seq: number,
  id: string,
  content: unknown,
  options: { sourceKind?: string; time?: number } = {},
): RawSessionEvent {
  return {
    type: 'user/message',
    seq,
    time: options.time ?? 1000 + seq,
    data: {
      id,
      role: 'user',
      content,
      source: { kind: options.sourceKind ?? 'user' },
    },
  }
}

// --------------------------------------------------------------------------
// v4-jsonl-writer
// --------------------------------------------------------------------------

test('atomicRewriteV4Jsonl round-trips dual checksummed Zstd frames and readV4Jsonl', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-rollback-writer-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const path = join(root, 'session.v4.jsonl.zstd')
  const headerLine = sessionHeaderLine('s1')
  const events = [
    userEvent(0, 'm1', 'hello'),
    ev(1, 'assistant/message', { text: 'hi' }),
  ]
  const eventLines = events.map((event) => JSON.stringify(event))

  await atomicRewriteV4Jsonl(path, headerLine, eventLines)
  const raw = await readFile(path)
  assert.equal(isZstdBuffer(raw), true)
  const scan = scanZstdFrames(raw)
  assert.equal(scan.tornStart, undefined)
  assert.equal(scan.frames.length, 2)
  for (const frame of scan.frames) {
    assert.equal(raw.readUInt32LE(frame.start), ZSTD_MAGIC)
    const descriptor = raw.readUInt8(frame.start + 4)
    assert.equal((descriptor & 0x04) !== 0, true)
  }
  const decompressed = await decompressZstdFrames(raw)
  assert.equal(decompressed.tornStart, undefined)
  assert.equal(decompressed.frames.length, 2)
  assert.equal(decompressed.frames[0]?.toString('utf8'), headerLine + '\n')
  assert.equal(
    decompressed.frames[1]?.toString('utf8'),
    eventLines.join('\n') + '\n',
  )

  const doc = await readV4Jsonl(path)
  assert.equal(doc.isZstd, true)
  assert.equal(doc.headerLine, headerLine)
  assert.equal(doc.header.id, 's1')
  assert.deepEqual(
    doc.eventLines.map((line) => line.raw),
    eventLines,
  )
  assert.deepEqual(
    doc.eventLines.map((line) => line.event),
    events,
  )
  assert.deepEqual(await listTempFiles(root), [])
})

test('atomicRewriteV4Jsonl writes strictly one header Zstd frame for zero events', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-rollback-writer-zero-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const path = join(root, 'session.v4.jsonl.zstd')
  const headerLine = sessionHeaderLine('s2')
  const events = [userEvent(0, 'm1', 'hello')]
  await atomicRewriteV4Jsonl(
    path,
    headerLine,
    events.map((event) => JSON.stringify(event)),
  )
  assert.equal(scanZstdFrames(await readFile(path)).frames.length, 2)

  await atomicRewriteV4Jsonl(path, headerLine, [])
  const raw = await readFile(path)
  const scan = scanZstdFrames(raw)
  assert.equal(scan.tornStart, undefined)
  assert.equal(scan.frames.length, 1)
  const descriptor = raw.readUInt8((scan.frames[0]?.start ?? 0) + 4)
  assert.equal((descriptor & 0x04) !== 0, true)
  const decompressed = await decompressZstdFrames(raw)
  assert.equal(decompressed.frames.length, 1)
  assert.equal(decompressed.frames[0]?.toString('utf8'), headerLine + '\n')
  const doc = await readV4Jsonl(path)
  assert.equal(doc.isZstd, true)
  assert.equal(doc.eventLines.length, 0)
  assert.deepEqual(await listTempFiles(root), [])
})

test('atomicRewriteV4Jsonl handles uncompressed .jsonl reads and zero-event rewrites', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-rollback-writer-jsonl-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const path = join(root, 'session.v4.jsonl')
  const headerLine = sessionHeaderLine('s3')
  const events = [userEvent(0, 'm1', 'hello'), ev(1, 'assistant/message', {})]
  const eventLines = events.map((event) => JSON.stringify(event))
  await atomicRewriteV4Jsonl(path, headerLine, eventLines)
  assert.equal(
    await readFile(path, 'utf8'),
    headerLine + '\n' + eventLines.join('\n') + '\n',
  )
  const doc = await readV4Jsonl(path)
  assert.equal(doc.isZstd, false)
  assert.equal(doc.headerLine, headerLine)
  assert.equal(doc.eventLines.length, 2)
  assert.deepEqual(
    doc.eventLines.map((line) => line.event),
    events,
  )

  await atomicRewriteV4Jsonl(path, headerLine, [])
  assert.equal(await readFile(path, 'utf8'), headerLine + '\n')
  const empty = await readV4Jsonl(path)
  assert.equal(empty.isZstd, false)
  assert.equal(empty.eventLines.length, 0)
  assert.deepEqual(await listTempFiles(root), [])
})

test('atomicRewriteV4Jsonl replaces via atomic rename with a new inode and no temp leftovers', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-rollback-writer-inode-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const path = join(root, 'session.v4.jsonl.zstd')
  const headerLine = sessionHeaderLine('s4')
  await atomicRewriteV4Jsonl(path, headerLine, [
    JSON.stringify(userEvent(0, 'm1', 'first')),
  ])
  const before = await stat(path, { bigint: true })
  await atomicRewriteV4Jsonl(path, headerLine, [
    JSON.stringify(userEvent(0, 'm1', 'second')),
  ])
  const after = await stat(path, { bigint: true })
  assert.notEqual(before.ino, after.ino)
  assert.deepEqual(await listTempFiles(root), [])
  const doc = await readV4Jsonl(path)
  assert.equal(doc.eventLines[0]?.event.data?.content, 'second')
})

test('atomicRewriteV4Jsonl rejects invalid or non-contiguous events without touching the original', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-rollback-writer-invalid-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const path = join(root, 'session.v4.jsonl.zstd')
  const headerLine = sessionHeaderLine('s5')
  const originalLine = JSON.stringify(userEvent(0, 'm1', 'original'))
  await atomicRewriteV4Jsonl(path, headerLine, [originalLine])
  const originalBytes = await readFile(path)

  const invalidCases: Array<{ header: string; lines: string[] }> = [
    {
      header: headerLine,
      lines: [JSON.stringify({ type: 'user/message', seq: 1 })],
    },
    { header: headerLine, lines: ['{}'] },
    { header: headerLine, lines: ['{bad json'] },
    {
      header: headerLine,
      lines: [
        JSON.stringify(userEvent(0, 'm1', 'a')),
        JSON.stringify(userEvent(2, 'm2', 'b')),
      ],
    },
    { header: headerLine + '\n' + '{}', lines: [] },
  ]
  for (const item of invalidCases) {
    await assert.rejects(atomicRewriteV4Jsonl(path, item.header, item.lines))
    assert.deepEqual(await readFile(path), originalBytes)
    assert.deepEqual(await listTempFiles(root), [])
  }
})

test('rewriteHeaderLineIsSeeded toggles isSeeded while preserving every other header field', () => {
  const original = {
    type: 'session',
    version: 4,
    id: 's-header',
    createdAt: 1234,
    cwd: '/work/s-header',
    isSeeded: true,
    parentSession: 'parent-1',
    origin: 'rewind',
    delegationDepth: 2,
    agentPreset: 'default',
  }
  const headerLine = JSON.stringify(original)

  const seededToFalse = rewriteHeaderLineIsSeeded(headerLine, false)
  const parsedFalse = JSON.parse(seededToFalse) as Record<string, unknown>
  assert.equal(parsedFalse.isSeeded, false)
  assert.equal(parsedFalse.type, 'session')
  assert.equal(parsedFalse.version, 4)
  assert.equal(parsedFalse.id, 's-header')
  assert.equal(parsedFalse.createdAt, 1234)
  assert.equal(parsedFalse.cwd, '/work/s-header')
  assert.equal(parsedFalse.parentSession, 'parent-1')
  assert.equal(parsedFalse.origin, 'rewind')
  assert.equal(parsedFalse.delegationDepth, 2)
  assert.equal(parsedFalse.agentPreset, 'default')
  assert.deepEqual(parsedFalse, { ...original, isSeeded: false })

  const unseededToTrue = rewriteHeaderLineIsSeeded(seededToFalse, true)
  const parsedTrue = JSON.parse(unseededToTrue) as Record<string, unknown>
  assert.equal(parsedTrue.isSeeded, true)
  assert.deepEqual(parsedTrue, { ...original, isSeeded: true })

  const headerLineUnseeded = JSON.stringify({
    ...original,
    isSeeded: false,
  })
  const rewritten = rewriteHeaderLineIsSeeded(headerLineUnseeded, true)
  assert.deepEqual(JSON.parse(rewritten), { ...original, isSeeded: true })
})

test('atomicRewriteV4Jsonl rejects seeded marker invariant violations without touching the original', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-rollback-writer-seeded-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const path = join(root, 'session.v4.jsonl.zstd')
  const headerLine = sessionHeaderLine('s6')
  await atomicRewriteV4Jsonl(path, headerLine, [
    JSON.stringify(userEvent(0, 'm1', 'original')),
  ])
  const originalBytes = await readFile(path)

  await assert.rejects(
    atomicRewriteV4Jsonl(path, sessionHeaderLine('s6', { isSeeded: true }), [
      JSON.stringify(userEvent(0, 'm1', 'rewritten')),
    ]),
    /seeded session .*must contain at least one session\/end-seed/,
  )
  assert.deepEqual(await readFile(path), originalBytes)
  assert.deepEqual(await listTempFiles(root), [])

  await assert.rejects(
    atomicRewriteV4Jsonl(path, sessionHeaderLine('s6', { isSeeded: false }), [
      JSON.stringify(userEvent(0, 'm1', 'rewritten')),
      JSON.stringify(ev(1, 'session/end-seed', { inherited: true })),
    ]),
    /non-seeded session .*must not contain session\/end-seed/,
  )
  assert.deepEqual(await readFile(path), originalBytes)
  assert.deepEqual(await listTempFiles(root), [])
})

test('compressZstdFrame emits checksummed frames and scanZstdFrames reports torn tails', async () => {
  const frame = await compressZstdFrame('hello\n')
  const descriptor = frame.readUInt8(4)
  assert.equal((descriptor & 0x04) !== 0, true)
  const scan = scanZstdFrames(frame)
  assert.equal(scan.frames.length, 1)
  const torn = scanZstdFrames(frame.subarray(0, frame.length - 2))
  assert.equal(torn.frames.length, 0)
  assert.equal(torn.tornStart, 0)
  assert.throws(
    () => scanZstdFrames(Buffer.from([1, 2, 3, 4])),
    /invalid frame magic/,
  )
})

// --------------------------------------------------------------------------
// boundary
// --------------------------------------------------------------------------

test('resolveRollbackBoundary resets to zero events for the first non-seeded user message', () => {
  const events = [userEvent(0, 'm1', 'Hello world', { time: 1234 })]
  const result = resolveRollbackBoundary({ isSeeded: false }, events, 0)
  assert.equal(result.cutSeq, 0)
  assert.equal(result.cutEventTime, 1234)
  assert.equal(result.isFirstUserMessageReset, true)
  assert.equal(result.truncateBeforeSeq, 0)
  assert.equal(result.appendsCancelSplice, false)
  assert.equal(result.cancelSpliceEvent, null)
  assert.equal(result.inheritedEventCount, 0)
  assert.equal(result.messageId, 'm1')
  assert.equal(result.recalledText, 'Hello world')
  assert.equal(result.messagePreview, 'Hello world')
  assert.equal(result.hasNonTextAttachments, false)
  assert.equal(result.removedTurns, 1)
  assert.equal(result.removedMessages, 1)
  assert.equal(result.removedEvents, 1)
})

test('resolveRollbackBoundary truncates ordinary turns before the splice or turn start', () => {
  const withSplice = [
    userEvent(0, 'm1', 'first'),
    ev(1, 'assistant/message', {}),
    ev(2, 'turn/end', { turn: 1, reason: 'completed' }),
    ev(3, 'agent/inbox/spliced', {
      target: 'next-turn',
      start: 0,
      removedCount: 0,
      inserted: [{ id: 'm2' }],
    }),
    ev(4, 'turn/start', { turn: 2 }),
    userEvent(5, 'm2', 'second'),
  ]
  const spliced = resolveRollbackBoundary(
    { isSeeded: false },
    withSplice,
    5,
    'm2',
  )
  assert.equal(spliced.isFirstUserMessageReset, false)
  assert.equal(spliced.truncateBeforeSeq, 3)
  assert.equal(spliced.appendsCancelSplice, false)
  assert.equal(spliced.cancelSpliceEvent, null)
  assert.equal(spliced.removedEvents, 3)
  assert.equal(spliced.removedTurns, 1)
  assert.equal(spliced.removedMessages, 1)
  assert.equal(spliced.recalledText, 'second')

  const plain = [
    userEvent(0, 'm1', 'first'),
    ev(1, 'assistant/message', {}),
    ev(2, 'turn/end', { turn: 1, reason: 'completed' }),
    ev(3, 'turn/start', { turn: 2 }),
    userEvent(4, 'm2', 'second'),
  ]
  const plainResult = resolveRollbackBoundary(
    { isSeeded: false },
    plain,
    4,
    'm2',
  )
  assert.equal(plainResult.truncateBeforeSeq, 3)
  assert.equal(plainResult.appendsCancelSplice, false)
  assert.equal(plainResult.removedEvents, 2)
  assert.equal(plainResult.removedTurns, 1)
  assert.equal(plainResult.removedMessages, 1)
})

test('resolveRollbackBoundary truncates cross-turn queued messages and appends a canceled splice', () => {
  const events = [
    userEvent(0, 'm1', 'first'),
    ev(1, 'agent/inbox/spliced', {
      target: 'next-turn',
      start: 0,
      removedCount: 0,
      inserted: [{ id: 'queued-other' }],
    }),
    ev(2, 'agent/inbox/spliced', {
      target: 'next-turn',
      start: 1,
      removedCount: 0,
      inserted: [{ id: 'm2' }],
    }),
    ev(3, 'turn/end', { turn: 1, reason: 'completed' }),
    ev(4, 'turn/start', { turn: 2 }),
    userEvent(5, 'm2', 'second'),
  ]
  const result = resolveRollbackBoundary({ isSeeded: false }, events, 5, 'm2', {
    now: 424242,
  })
  assert.equal(result.isFirstUserMessageReset, false)
  assert.equal(result.truncateBeforeSeq, 4)
  assert.equal(result.appendsCancelSplice, true)
  assert.ok(result.cancelSpliceEvent)
  const cancel = result.cancelSpliceEvent
  assert.equal(cancel.type, 'agent/inbox/spliced')
  assert.equal(cancel.seq, 4)
  assert.equal(cancel.time, 424242)
  assert.deepEqual(cancel.data, {
    target: 'next-turn',
    start: 1,
    removedCount: 1,
    inserted: [],
    outcome: 'canceled',
  })
  assert.equal('surfaceOp' in cancel, false)
  assert.equal('sourceEventSeqs' in cancel, false)
  assert.equal(result.removedEvents, 2)
  assert.equal(result.removedTurns, 1)
  assert.equal(result.removedMessages, 1)
})

test('resolveRollbackBoundary rejects mid-turn steering messages', () => {
  const stepEvents = [
    ev(0, 'turn/start', { turn: 1 }),
    userEvent(1, 'm1', 'first'),
    ev(2, 'step/start', { turn: 1, step: 1 }),
    ev(3, 'assistant/message', {}),
    ev(4, 'step/end', { turn: 1, step: 1 }),
    ev(5, 'step/start', { turn: 1, step: 2 }),
    userEvent(6, 'm2', 'steer'),
  ]
  assert.throws(
    () => resolveRollbackBoundary({ isSeeded: false }, stepEvents, 6),
    (error: unknown) => {
      assert.ok(error instanceof RollbackInvalidCutError)
      assert.equal(error.code, 'rollback_invalid_cut')
      return true
    },
  )

  const nextStepEvents = [
    userEvent(0, 'm1', 'first'),
    ev(1, 'agent/inbox/spliced', {
      target: 'next-step',
      start: 0,
      removedCount: 0,
      inserted: [{ id: 'm2' }],
    }),
    ev(2, 'turn/start', { turn: 2 }),
    userEvent(3, 'm2', 'steer'),
  ]
  assert.throws(
    () => resolveRollbackBoundary({ isSeeded: false }, nextStepEvents, 3),
    (error: unknown) => {
      assert.ok(error instanceof RollbackInvalidCutError)
      assert.equal(error.code, 'rollback_invalid_cut')
      return true
    },
  )
})

test('resolveRollbackBoundary rejects invalid cut points and mismatched metadata', () => {
  const invalidCases: Array<{
    events: RawSessionEvent[]
    cutSeq: number
    messageId?: string
  }> = [
    {
      events: [userEvent(0, 'm1', 'x'), ev(1, 'assistant/message', {})],
      cutSeq: 1,
    },
    {
      events: [userEvent(0, 'm1', 'x', { sourceKind: 'agent' })],
      cutSeq: 0,
    },
    { events: [userEvent(0, 'm1', 'x')], cutSeq: 0, messageId: 'other' },
    { events: [userEvent(0, 'm1', 'x')], cutSeq: -1 },
    { events: [userEvent(0, 'm1', 'x')], cutSeq: 1 },
    { events: [userEvent(0, 'm1', 'x')], cutSeq: 0.5 },
    { events: [ev(0, 'user/message')], cutSeq: 0 },
  ]
  for (const item of invalidCases) {
    assert.throws(
      () =>
        resolveRollbackBoundary(
          { isSeeded: false },
          item.events,
          item.cutSeq,
          item.messageId,
        ),
      (error: unknown) => {
        assert.ok(error instanceof RollbackInvalidCutError)
        assert.equal(error.code, 'rollback_invalid_cut')
        return true
      },
    )
  }
})

function seededSingleGenerationEvents(): RawSessionEvent[] {
  return [
    ev(0, 'turn/start', { turn: 1 }),
    userEvent(1, 'inh-m1', 'inherited first', { time: 10 }),
    ev(2, 'step/start', { turn: 1, step: 1 }),
    ev(3, 'assistant/message', {}),
    ev(4, 'step/end', { turn: 1, step: 1 }),
    ev(5, 'turn/end', { turn: 1, reason: 'completed' }),
    ev(6, 'turn/start', { turn: 2 }),
    userEvent(7, 'inh-m2', 'inherited second', { time: 20 }),
    ev(8, 'step/start', { turn: 2, step: 1 }),
    ev(9, 'assistant/message', {}),
    ev(10, 'step/end', { turn: 2, step: 1 }),
    ev(11, 'turn/end', { turn: 2, reason: 'completed' }),
    ev(12, 'session/end-seed', { inherited: true }),
    ev(13, 'turn/start', { turn: 3 }),
    userEvent(14, 'own-m3', 'own third', { time: 30 }),
    ev(15, 'turn/end', { turn: 3, reason: 'completed' }),
  ]
}

test('resolveRollbackBoundary rejects seeded sessions missing an inherited marker without a hint', () => {
  assert.throws(
    () =>
      resolveRollbackBoundary(
        { isSeeded: true },
        [userEvent(0, 'm0', 'old')],
        0,
      ),
    (error: unknown) => {
      assert.ok(error instanceof RollbackInheritedPrefixError)
      assert.equal(error.code, 'rollback_inherited_prefix')
      assert.equal(error.details?.cutSeq, 0)
      assert.equal(error.details?.inheritedEventCount, 0)
      return true
    },
  )

  const withHint = resolveRollbackBoundary(
    { isSeeded: true },
    [userEvent(0, 'm0', 'old')],
    0,
    undefined,
    { inheritedEventCountHint: 2 },
  )
  assert.equal(withHint.inheritedEventCount, 2)
  assert.equal(withHint.rewritesInheritedPrefix, true)
  assert.equal(withHint.isFirstUserMessageReset, true)
  assert.equal(withHint.truncateBeforeSeq, 0)
  assert.equal(withHint.newIsSeeded, false)
  assert.equal(withHint.appendsInheritedMarker, false)
  assert.equal(withHint.inheritedMarkerEvent, null)
})

test('resolveRollbackBoundary rewrites inherited prefix rounds and appends a marker at the new boundary', () => {
  const events = seededSingleGenerationEvents()
  const result = resolveRollbackBoundary(
    { isSeeded: true },
    events,
    7,
    'inh-m2',
    { now: 424242 },
  )
  assert.equal(result.cutSeq, 7)
  assert.equal(result.truncateBeforeSeq, 6)
  assert.equal(result.inheritedEventCount, 12)
  assert.equal(result.rewritesInheritedPrefix, true)
  assert.equal(result.appendsInheritedMarker, true)
  assert.equal(result.newIsSeeded, true)
  assert.equal(result.isFirstUserMessageReset, false)
  assert.equal(result.appendsCancelSplice, false)
  assert.equal(result.cancelSpliceEvent, null)
  const marker = result.inheritedMarkerEvent
  assert.ok(marker)
  assert.equal(marker.type, 'session/end-seed')
  assert.equal(marker.seq, 6)
  assert.equal(marker.time, 424242)
  assert.deepEqual(marker.data, { inherited: true })
  assert.equal('surfaceOp' in marker, false)
  assert.equal('sourceEventSeqs' in marker, false)
  assert.equal(result.recalledText, 'inherited second')
})

test('resolveRollbackBoundary resets a seeded inherited first message to zero events', () => {
  const events = [
    userEvent(0, 'inh-first', 'inherited first'),
    ev(1, 'assistant/message', {}),
    ev(2, 'turn/end', { turn: 1, reason: 'completed' }),
    ev(3, 'session/end-seed', { inherited: true }),
    ev(4, 'turn/start', { turn: 2 }),
    userEvent(5, 'own', 'own message'),
  ]
  const result = resolveRollbackBoundary(
    { isSeeded: true },
    events,
    0,
    'inh-first',
  )
  assert.equal(result.cutSeq, 0)
  assert.equal(result.truncateBeforeSeq, 0)
  assert.equal(result.inheritedEventCount, 3)
  assert.equal(result.rewritesInheritedPrefix, true)
  assert.equal(result.isFirstUserMessageReset, true)
  assert.equal(result.newIsSeeded, false)
  assert.equal(result.appendsInheritedMarker, false)
  assert.equal(result.inheritedMarkerEvent, null)
  assert.equal(result.appendsCancelSplice, false)
  assert.equal(result.recalledText, 'inherited first')
})

test('resolveRollbackBoundary orders the inherited marker before a cancel splice inside the inherited prefix', () => {
  const events = [
    userEvent(0, 'inh-m1', 'first'),
    ev(1, 'agent/inbox/spliced', {
      target: 'next-turn',
      start: 0,
      removedCount: 0,
      inserted: [{ id: 'queued-other' }],
    }),
    ev(2, 'agent/inbox/spliced', {
      target: 'next-turn',
      start: 1,
      removedCount: 0,
      inserted: [{ id: 'm2' }],
    }),
    ev(3, 'turn/end', { turn: 1, reason: 'completed' }),
    ev(4, 'turn/start', { turn: 2 }),
    userEvent(5, 'm2', 'second'),
    ev(6, 'turn/end', { turn: 2, reason: 'completed' }),
    ev(7, 'session/end-seed', { inherited: true }),
    ev(8, 'turn/start', { turn: 3 }),
    userEvent(9, 'own', 'own'),
  ]
  const result = resolveRollbackBoundary({ isSeeded: true }, events, 5, 'm2', {
    now: 424242,
  })
  const T = result.truncateBeforeSeq
  assert.equal(T, 4)
  assert.equal(result.inheritedEventCount, 7)
  assert.equal(result.rewritesInheritedPrefix, true)
  assert.equal(result.appendsInheritedMarker, true)
  assert.equal(result.appendsCancelSplice, true)
  const marker = result.inheritedMarkerEvent
  const cancel = result.cancelSpliceEvent
  assert.ok(marker)
  assert.ok(cancel)
  assert.equal(marker.seq, T)
  assert.equal(cancel.seq, T + 1)
  assert.equal(marker.seq < cancel.seq, true)
  assert.equal(marker.type, 'session/end-seed')
  assert.equal(marker.time, 424242)
  assert.deepEqual(marker.data, { inherited: true })
  assert.equal('surfaceOp' in marker, false)
  assert.equal('sourceEventSeqs' in marker, false)
  assert.equal(cancel.type, 'agent/inbox/spliced')
  assert.equal(cancel.time, 424242)
  assert.deepEqual(cancel.data, {
    target: 'next-turn',
    start: 1,
    removedCount: 1,
    inserted: [],
    outcome: 'canceled',
  })
})

test('resolveRollbackBoundary preserves ancestor markers when rewriting a multi-generation fork prefix', () => {
  const ancestorMarkerSeq = 6
  const currentMarkerSeq = 13
  const events: RawSessionEvent[] = [
    ev(0, 'turn/start', { turn: 1 }),
    userEvent(1, 'gen0-m1', 'gen0 hello', { time: 10 }),
    ev(2, 'step/start', { turn: 1, step: 1 }),
    ev(3, 'assistant/message', {}),
    ev(4, 'step/end', { turn: 1, step: 1 }),
    ev(5, 'turn/end', { turn: 1, reason: 'completed' }),
    ev(6, 'session/end-seed', { inherited: true }),
    ev(7, 'turn/start', { turn: 2 }),
    userEvent(8, 'fork1-m2', 'fork1 second', { time: 20 }),
    ev(9, 'step/start', { turn: 2, step: 1 }),
    ev(10, 'assistant/message', {}),
    ev(11, 'step/end', { turn: 2, step: 1 }),
    ev(12, 'turn/end', { turn: 2, reason: 'completed' }),
    ev(13, 'session/end-seed', { inherited: true }),
    ev(14, 'turn/start', { turn: 3 }),
    userEvent(15, 'fork2-m3', 'fork2 third', { time: 30 }),
    ev(16, 'turn/end', { turn: 3, reason: 'completed' }),
  ]
  const result = resolveRollbackBoundary(
    { isSeeded: true },
    events,
    8,
    'fork1-m2',
    { now: 424242 },
  )
  assert.equal(result.inheritedEventCount, currentMarkerSeq)
  assert.equal(result.rewritesInheritedPrefix, true)
  assert.equal(result.appendsInheritedMarker, true)
  assert.equal(result.newIsSeeded, true)
  assert.equal(result.isFirstUserMessageReset, false)
  assert.equal(result.truncateBeforeSeq, 7)
  assert.equal(result.truncateBeforeSeq > ancestorMarkerSeq, true)
  const marker = result.inheritedMarkerEvent
  assert.ok(marker)
  assert.equal(marker.seq, result.truncateBeforeSeq)
  assert.equal(marker.type, 'session/end-seed')
  assert.deepEqual(marker.data, { inherited: true })
  const keptPrefix = events.slice(0, result.truncateBeforeSeq)
  const keptMarkers = keptPrefix.filter(
    (event) =>
      event.type === 'session/end-seed' && event.data?.inherited === true,
  )
  assert.deepEqual(
    keptMarkers.map((event) => event.seq),
    [ancestorMarkerSeq],
  )
  assert.deepEqual(
    [...keptMarkers, marker].map((event) => event.seq),
    [ancestorMarkerSeq, result.truncateBeforeSeq],
  )
})

test('resolveRollbackBoundary keeps seeded own rounds seeded without appending a marker', () => {
  const events = seededSingleGenerationEvents()
  const result = resolveRollbackBoundary(
    { isSeeded: true },
    events,
    14,
    'own-m3',
  )
  assert.equal(result.cutSeq, 14)
  assert.equal(result.truncateBeforeSeq, 13)
  assert.equal(result.inheritedEventCount, 12)
  assert.equal(result.rewritesInheritedPrefix, false)
  assert.equal(result.appendsInheritedMarker, false)
  assert.equal(result.newIsSeeded, true)
  assert.equal(result.isFirstUserMessageReset, false)
  assert.equal(result.inheritedMarkerEvent, null)
  assert.equal(result.recalledText, 'own third')
})

test('resolveRollbackBoundary extracts multi-block recalled text and detects non-text attachments', () => {
  const multi = resolveRollbackBoundary(
    { isSeeded: false },
    [
      userEvent(0, 'm1', [
        { type: 'text', text: 'first line' },
        { type: 'image', attachment: { attachmentId: 'sha256:abc' } },
        { type: 'text', text: 'second line' },
      ]),
    ],
    0,
  )
  assert.equal(multi.recalledText, 'first line\nsecond line')
  assert.equal(multi.messagePreview, 'first line second line')
  assert.equal(multi.hasNonTextAttachments, true)

  const plain = resolveRollbackBoundary(
    { isSeeded: false },
    [userEvent(0, 'm1', 'single string')],
    0,
  )
  assert.equal(plain.recalledText, 'single string')
  assert.equal(plain.hasNonTextAttachments, false)
})

function treeNode(
  sessionId: string,
  parentSessionId: string | null,
  origin: SessionOrigin | null,
  createdAt: number | null,
  sizeBytes = 0,
): RollbackTreeNode {
  return {
    sessionId,
    parentSessionId,
    origin,
    createdAt,
    sizeBytes,
  }
}

function summaryOf(
  node: RollbackTreeNode,
  parentId: string,
  rootId: string,
  depth: number,
): RollbackSubsessionSummary {
  return {
    sessionId: node.sessionId,
    title: 'Title ' + node.sessionId,
    origin: node.origin ?? 'rewind',
    parentSessionId: parentId,
    rootSessionId: rootId,
    depth,
    path: null,
    sizeBytes: node.sizeBytes,
    createdAt: node.createdAt,
    live: false,
  }
}

test('classifyRollbackSubsessions partitions deleted and preserved descendants by markers', () => {
  const rootEvents = [
    ev(0, 'subagent/catalog', { childId: 'sub-before' }),
    ev(1, 'plugin:client-ui-sidechat/forked', {
      sourceId: 'root',
      childId: 'side-before',
    }),
    ev(2, 'subagent/catalog', { childId: 'sub-after' }),
    ev(3, 'plugin:client-ui-sidechat/forked', {
      sourceId: 'root',
      childId: 'side-after',
    }),
  ]
  const childrenByParent = new Map<string, RollbackTreeNode[]>([
    [
      'root',
      [
        treeNode('sub-before', 'root', 'subagent', 1000),
        treeNode('side-before', 'root', 'side', 1100),
        treeNode('sub-after', 'root', 'subagent', 1200),
        treeNode('side-after', 'root', 'side', 1300),
        treeNode('rewind-child', 'root', 'rewind', 1400),
      ],
    ],
    ['sub-after', [treeNode('sub-after-grand', 'sub-after', 'subagent', 1250)]],
  ])
  const result = classifyRollbackSubsessions({
    rootId: 'root',
    rootEvents,
    truncateBeforeSeq: 2,
    inheritedEventCount: 0,
    cutEventTime: null,
    childrenByParent,
    toSummary: summaryOf,
  })
  assert.deepEqual(
    result.deletedSubagents.map((item) => [
      item.sessionId,
      item.depth,
      item.parentSessionId,
    ]),
    [
      ['sub-after', 1, 'root'],
      ['sub-after-grand', 2, 'sub-after'],
    ],
  )
  assert.deepEqual(
    result.preservedSubagents.map((item) => item.sessionId),
    ['sub-before'],
  )
  assert.deepEqual(
    result.deletedSideSessions.map((item) => item.sessionId),
    ['side-after'],
  )
  assert.deepEqual(
    result.preservedDerivedSessions.map((item) => item.sessionId),
    ['side-before', 'rewind-child'],
  )
  assert.equal(result.deletedSubagents[0]?.rootSessionId, 'root')
  assert.equal(result.deletedSubagents[1]?.rootSessionId, 'root')
})

test('classifyRollbackSubsessions falls back to createdAt when no catalog marker exists', () => {
  const childrenByParent = new Map<string, RollbackTreeNode[]>([
    [
      'root',
      [
        treeNode('sub-by-time', 'root', 'subagent', 5000),
        treeNode('sub-old', 'root', 'subagent', 4000),
        treeNode('side-by-time', 'root', 'side', 6000),
        treeNode('side-old', 'root', 'side', 3000),
      ],
    ],
  ])
  const result = classifyRollbackSubsessions({
    rootId: 'root',
    rootEvents: [],
    truncateBeforeSeq: 1,
    inheritedEventCount: 0,
    cutEventTime: 5000,
    childrenByParent,
    toSummary: summaryOf,
  })
  assert.deepEqual(
    result.deletedSubagents.map((item) => item.sessionId),
    ['sub-by-time'],
  )
  assert.deepEqual(
    result.preservedSubagents.map((item) => item.sessionId),
    ['sub-old'],
  )
  assert.deepEqual(
    result.deletedSideSessions.map((item) => item.sessionId),
    ['side-by-time'],
  )
  assert.deepEqual(
    result.preservedDerivedSessions.map((item) => item.sessionId),
    ['side-old'],
  )
})

test('computeConfirmationLevel and computeRollbackPlanHash apply the documented thresholds', () => {
  assert.equal(computeConfirmationLevel(1, [], []), 'L2')
  assert.equal(computeConfirmationLevel(2, [], []), 'L1')
  assert.equal(computeConfirmationLevel(1, [{}], []), 'L1')
  assert.equal(computeConfirmationLevel(1, [], [{}]), 'L1')

  const base = {
    sessionId: 's1',
    revision: 'rev-1',
    cutSeq: 5,
    truncateBeforeSeq: 3,
    rewritesInheritedPrefix: false,
    appendsInheritedMarker: false,
    newIsSeeded: false,
    isFirstUserMessageReset: false,
    appendsCancelSplice: false,
    deletedSubagentIds: ['b', 'a'],
    deletedSideIds: ['y', 'x'],
  }
  const hash = computeRollbackPlanHash(base)
  assert.equal(hash.length, 64)
  assert.equal(
    computeRollbackPlanHash({
      ...base,
      deletedSubagentIds: ['a', 'b'],
      deletedSideIds: ['x', 'y'],
    }),
    hash,
  )
  assert.notEqual(computeRollbackPlanHash({ ...base, revision: 'rev-2' }), hash)
  assert.notEqual(
    computeRollbackPlanHash({ ...base, rewritesInheritedPrefix: true }),
    hash,
  )
  assert.notEqual(
    computeRollbackPlanHash({ ...base, appendsInheritedMarker: true }),
    hash,
  )
  assert.notEqual(computeRollbackPlanHash({ ...base, newIsSeeded: true }), hash)
})

// --------------------------------------------------------------------------
// RollbackService integration harness
// --------------------------------------------------------------------------

class FakePersistence {
  snapshots: SessionPersistenceSnapshot[]
  byId = new Map<string, SessionPersistenceSnapshot>()
  calls: string[] = []
  events: string[]
  beforeOpen:
    | ((
        id: SessionId,
        access: 'read' | 'write',
        options?: { signal?: AbortSignal },
      ) => Promise<void>)
    | undefined
  constructor(snapshots: SessionPersistenceSnapshot[], events: string[]) {
    this.snapshots = [...snapshots]
    this.events = events
    for (const snapshot of this.snapshots) {
      this.byId.set(String(snapshot.header.id), snapshot)
    }
  }
  async list(_options?: {
    signal?: AbortSignal
  }): Promise<readonly SessionPersistenceSnapshot[]> {
    this.calls.push('list')
    return this.snapshots
  }
  async stat(
    id: SessionId,
    _options?: { signal?: AbortSignal },
  ): Promise<SessionPersistenceSnapshot | undefined> {
    this.calls.push('stat:' + String(id))
    this.events.push('stat:' + String(id))
    return this.byId.get(String(id))
  }
  async open(
    id: SessionId,
    access: 'read' | 'write',
    options?: { signal?: AbortSignal },
  ): Promise<SessionHandle> {
    this.calls.push('open:' + access + ':' + String(id))
    this.events.push('open:' + access + ':' + String(id))
    if (this.beforeOpen !== undefined) {
      await this.beforeOpen(id, access, options)
    }
    const snapshot = this.byId.get(String(id))
    if (snapshot === undefined) {
      throw new SessionPersistenceNotFoundError(id)
    }
    let diskDoc: Awaited<ReturnType<typeof readV4Jsonl>> | undefined
    if (snapshot.location?.kind === 'jsonl') {
      try {
        diskDoc = await readV4Jsonl(snapshot.location.path)
      } catch {
        diskDoc = undefined
      }
    }
    return this.makeHandle(id, snapshot, access, diskDoc)
  }
  makeHandle(
    id: SessionId,
    snapshot: SessionPersistenceSnapshot,
    access: 'read' | 'write',
    diskDoc?: Awaited<ReturnType<typeof readV4Jsonl>>,
  ): SessionHandle {
    const events = this.events
    const header = diskDoc?.header ?? snapshot.header
    let inheritedEventCount = 0
    if (diskDoc !== undefined && header.isSeeded === true) {
      for (const line of diskDoc.eventLines) {
        if (
          line.event.type === 'session/end-seed' &&
          line.event.data?.inherited === true
        ) {
          inheritedEventCount = line.event.seq
        }
      }
    }
    return {
      id,
      header: header as unknown as SessionHeader,
      inheritedEventCount: SessionLogOffset(inheritedEventCount),
      access,
      read: async () => {
        const loc = snapshot.location
        if (loc?.kind !== 'jsonl') {
          return { eventState: 'detached', events: [] }
        }
        const doc = await readV4Jsonl(loc.path)
        return {
          eventState: 'detached',
          events: doc.eventLines.map((line) => line.event),
        }
      },
      append: async () => {},
      flush: async () => {},
      close: async () => {
        events.push('close:' + String(id))
      },
      [Symbol.asyncDispose]: async () => {},
    } as unknown as SessionHandle
  }
  replaceSnapshot(id: string, next: SessionPersistenceSnapshot): void {
    this.byId.set(id, next)
    this.snapshots = this.snapshots.map((item) =>
      String(item.header.id) === id ? next : item,
    )
  }
}

class FakeTracker {
  readonly tracked = new Set<string>()
  readonly disposed: string[] = []
  readonly releaseCalls: string[][] = []
  private readonly liveSessions: Map<string, { id: SessionId }>
  private readonly liveAgents: Map<string, { id: SessionId; status: string }>
  constructor(
    liveSessions: Map<string, { id: SessionId }>,
    liveAgents: Map<string, { id: SessionId; status: string }>,
  ) {
    this.liveSessions = liveSessions
    this.liveAgents = liveAgents
  }
  has(id: string): boolean {
    return this.tracked.has(id)
  }
  async releaseIdleSessions(
    _ctx: Context,
    orderedIds: readonly string[],
  ): Promise<string[]> {
    this.releaseCalls.push([...orderedIds])
    const released: string[] = []
    for (const id of orderedIds) {
      const live = this.liveSessions.has(id) || this.liveAgents.has(id)
      if (!live) continue
      if (!this.tracked.has(id)) {
        throw new Error('Session "' + id + '" is live but untracked')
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

const mainDirectoryByEnvironment = new Map<string, string>()

function environmentIdOf(workspaceId: string): string {
  return `env-${workspaceId}`
}

function makeWorkspace(options: {
  id: string
  title: string
  mainDirectory: string
  sessionIds?: string[]
  events: string[]
}): Workspace {
  mainDirectoryByEnvironment.set(
    environmentIdOf(options.id),
    options.mainDirectory,
  )
  return {
    id: options.id,
    defaultEnvironmentId: environmentIdOf(options.id),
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
  } as unknown as Workspace
}

function makeRegistry(archived: string[], workspaces: Workspace[]) {
  return {
    archivedSessionIds: archived.map((id) => SessionId(id)),
    list: () => workspaces,
    environments: {
      mainDirectory(id: string): string {
        const dir = mainDirectoryByEnvironment.get(String(id))
        if (dir === undefined) {
          throw new Error('unknown environment ' + String(id))
        }
        return dir
      },
    },
  }
}

interface StoragePut {
  domain: string
  table: string
  id: string
  value: unknown
}

function makeStorage(initial: Record<string, Record<string, string[]>>) {
  const tables = new Map<string, Map<string, Map<string, unknown>>>()
  for (const [domainName, tableMap] of Object.entries(initial)) {
    const inner = new Map<string, Map<string, unknown>>()
    for (const [tableName, ids] of Object.entries(tableMap)) {
      const rows = new Map<string, unknown>()
      for (const id of ids) rows.set(id, true)
      inner.set(tableName, rows)
    }
    tables.set(domainName, inner)
  }
  const calls: string[] = []
  const puts: StoragePut[] = []
  const service = {
    get(domainName: string) {
      const tableMap = tables.get(domainName)
      if (tableMap === undefined) return undefined
      return {
        table(tableName: string) {
          const rows = tableMap.get(tableName)
          if (rows === undefined) {
            throw new Error('unknown table ' + tableName)
          }
          return {
            async delete(id: string) {
              calls.push('delete:' + domainName + '.' + tableName + ':' + id)
              return rows.delete(id)
            },
            async put(id: string, value: unknown) {
              calls.push('put:' + domainName + '.' + tableName + ':' + id)
              puts.push({ domain: domainName, table: tableName, id, value })
              rows.set(id, value)
            },
          }
        },
      }
    },
  }
  const has = (domain: string, table: string, id: string): boolean =>
    tables.get(domain)?.get(table)?.has(id) === true
  const get = (domain: string, table: string, id: string): unknown =>
    tables.get(domain)?.get(table)?.get(id)
  return { service, tables, calls, puts, has, get }
}

interface FakeScheduleTask {
  id: string
  title: string
  status: 'active' | 'paused' | 'ended'
  target: { kind: 'session' | 'new_once' | 'new'; sessionId?: string }
  involvedSessionIds?: string[]
  scheduledAt?: string
}

function makeSchedule(tasks: FakeScheduleTask[]) {
  const calls: string[] = []
  const schedule = {
    async catalog() {
      calls.push('catalog')
      return tasks.map((task) => ({
        ...task,
        involvedSessionIds: task.involvedSessionIds ?? [],
        scheduledAt: task.scheduledAt ?? '2026-01-01T00:00:00.000Z',
      }))
    },
  }
  return { schedule, calls }
}

interface SearchCall {
  type: 'reindex' | 'remove'
  sessionId?: string
  options?: unknown
  ids?: string[]
}

interface CreateRollbackEnvOptions {
  snapshots: SessionPersistenceSnapshot[]
  archived?: string[]
  live?: string[]
  running?: string[]
  tracked?: string[]
  titles?: Record<string, string>
  workspaces?: Workspace[]
  schedule?: FakeScheduleTask[]
  storage?: ReturnType<typeof makeStorage>
  events?: string[]
  beforeOpen?: FakePersistence['beforeOpen']
}

type PreStepHandler = (
  payload: { agent: { id: unknown } },
  next: () => Promise<unknown>,
) => Promise<unknown>

function createRollbackEnv(options: CreateRollbackEnvOptions) {
  const events = options.events ?? []
  const persistence = new FakePersistence(options.snapshots, events)
  if (options.beforeOpen !== undefined) {
    persistence.beforeOpen = options.beforeOpen
  }
  const snapshotForLive = new Map(
    options.snapshots.map((snapshot) => [String(snapshot.header.id), snapshot]),
  )
  const liveSessions = new Map<
    string,
    {
      id: SessionId
      header: SessionHeader | undefined
      inheritedEventCount: number
      readEvents: () => Promise<unknown[]>
    }
  >()
  for (const id of options.live ?? []) {
    const snapshot = snapshotForLive.get(id)
    const location = snapshot?.location
    liveSessions.set(id, {
      id: SessionId(id),
      header: snapshot?.header,
      inheritedEventCount: 0,
      readEvents: async () => {
        if (location?.kind !== 'jsonl') return []
        const doc = await readV4Jsonl(location.path)
        return doc.eventLines.map((line) => line.event)
      },
    })
  }
  const running = new Set(options.running ?? [])
  const liveAgents = new Map<string, { id: SessionId; status: string }>()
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
  const registry = makeRegistry(options.archived ?? [], workspaces)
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
  const scheduleService =
    options.schedule === undefined ? undefined : makeSchedule(options.schedule)
  const searchCalls: SearchCall[] = []
  const searchController = {
    [WORKSPACE_SEARCH_ENGINE_TAG]: true,
    async reindexSession(
      sessionId: string,
      opts?: { priority?: string; reason?: string },
    ) {
      searchCalls.push({ type: 'reindex', sessionId, options: opts })
    },
    async removeSessions(ids: readonly string[]) {
      searchCalls.push({ type: 'remove', ids: [...ids] })
    },
  }
  const preStepHandlers = new Set<PreStepHandler>()
  let preStepDisposeCalls = 0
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
      if (name === 'schedule') return scheduleService?.schedule
      if (name === 'storageDomain') return options.storage?.service
      if (name === 'agents') return agents
      if (name === 'sessions') return sessions
      if (name === 'sessionQuery') return searchController
      return undefined
    },
    on(event: string, listener: PreStepHandler) {
      if (event === 'agent/pre-step') {
        preStepHandlers.add(listener)
        return () => {
          preStepHandlers.delete(listener)
          preStepDisposeCalls += 1
        }
      }
      return () => {}
    },
  } as unknown as Context
  const onSessionsDeletedCalls: string[][] = []
  const service = new RollbackService(ctx, {
    agentTracker: tracker as unknown as AgentDisposeTracker,
    onSessionsDeleted: (ids) => {
      onSessionsDeletedCalls.push([...ids])
    },
  })
  return {
    ctx,
    persistence,
    tracker,
    service,
    events,
    liveSessions,
    running,
    storage: options.storage,
    scheduleCalls: scheduleService?.calls ?? [],
    searchCalls,
    preStepHandlers,
    getPreStepDisposeCalls: () => preStepDisposeCalls,
    onSessionsDeletedCalls,
  }
}

async function writeSessionDir(
  root: string,
  id: string,
  events: readonly RawSessionEvent[],
  options: {
    dirName?: string
    fileName?: string
    header?: Record<string, unknown>
  } = {},
): Promise<{ dir: string; path: string; headerLine: string }> {
  const dir = join(root, options.dirName ?? id)
  const fileName = options.fileName ?? 'session.v4.jsonl.zstd'
  const path = join(dir, fileName)
  const headerLine = sessionHeaderLine(id, options.header)
  await writeZstdV4(path, headerLine, events)
  return { dir, path, headerLine }
}

test('RollbackService rejects unsupported backends, origins, and archived sessions', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-rollback-reject-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const file = await writeSessionDir(root, 'root', [
    userEvent(0, 'm1', 'hello'),
  ])
  const sqliteEnv = createRollbackEnv({
    snapshots: [
      makeSnapshot('sqlite', {
        formatStatus: 'current',
        noLocation: true,
        eventCount: 3,
      }),
    ],
  })
  for (const call of [
    () => sqliteEnv.service.inspect({ sessionId: 'sqlite', cutSeq: 0 }),
    () => sqliteEnv.service.execute({ sessionId: 'sqlite', cutSeq: 0 }),
  ]) {
    await assert.rejects(call, (error: unknown) => {
      assert.ok(error instanceof UnsupportedBackendError)
      assert.equal(error.code, 'unsupported_backend')
      return true
    })
  }

  const subFile = await writeSessionDir(root, 'sub', [
    userEvent(0, 'sm', 'child'),
  ])
  const sideFile = await writeSessionDir(root, 'side', [
    userEvent(0, 'xm', 'side'),
  ])
  const env = createRollbackEnv({
    snapshots: [
      makeSnapshot('root', {
        formatStatus: 'current',
        path: file.path,
      }),
      makeSnapshot('sub', {
        formatStatus: 'current',
        path: subFile.path,
        header: {
          createdAt: 1100,
          parentSession: SessionId('root'),
          origin: 'subagent',
        },
      }),
      makeSnapshot('side', {
        formatStatus: 'current',
        path: sideFile.path,
        header: {
          createdAt: 1200,
          parentSession: SessionId('root'),
          origin: 'side',
        },
      }),
    ],
    archived: ['root'],
  })
  for (const sessionId of ['sub', 'side', 'root']) {
    for (const call of [
      () => env.service.inspect({ sessionId, cutSeq: 0 }),
      () => env.service.execute({ sessionId, cutSeq: 0 }),
    ]) {
      await assert.rejects(call, (error: unknown) => {
        assert.ok(error instanceof RollbackUnsupportedSessionError)
        assert.equal(error.code, 'rollback_unsupported_session')
        assert.equal(error.details?.sessionId, sessionId)
        return true
      })
    }
  }
})

function inspectableRootEvents(): RawSessionEvent[] {
  return [
    ev(0, 'turn/start', { turn: 1 }),
    userEvent(1, 'm1', 'first'),
    ev(2, 'step/start', { turn: 1, step: 1 }),
    ev(3, 'assistant/message', {}),
    ev(4, 'step/end', { turn: 1, step: 1 }),
    ev(5, 'turn/end', { turn: 1, reason: 'completed' }),
    ev(6, 'agent/inbox/spliced', {
      target: 'next-turn',
      start: 0,
      removedCount: 0,
      inserted: [{ id: 'm2' }],
    }),
    ev(7, 'turn/start', { turn: 2 }),
    userEvent(8, 'm2', 'second'),
    ev(9, 'step/start', { turn: 2, step: 1 }),
    ev(10, 'assistant/message', {}),
    ev(11, 'step/end', { turn: 2, step: 1 }),
    ev(12, 'turn/end', { turn: 2, reason: 'completed' }),
  ]
}

test('RollbackService.inspect previews scope, non-blocking schedules, and running blockers', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-rollback-inspect-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const file = await writeSessionDir(root, 'root', inspectableRootEvents())
  const schedule = [
    {
      id: 'sched-direct',
      title: 'Daily direct task',
      status: 'active' as const,
      target: { kind: 'session' as const, sessionId: 'root' },
      involvedSessionIds: ['root'],
      scheduledAt: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 'sched-involved',
      title: 'Involved task',
      status: 'active' as const,
      target: { kind: 'new' as const },
      involvedSessionIds: ['root'],
      scheduledAt: '2026-01-02T00:00:00.000Z',
    },
    {
      id: 'sched-ended',
      title: 'Ended task',
      status: 'ended' as const,
      target: { kind: 'session' as const, sessionId: 'root' },
      involvedSessionIds: ['root'],
      scheduledAt: '2026-01-03T00:00:00.000Z',
    },
    {
      id: 'sched-unrelated',
      title: 'Unrelated task',
      status: 'active' as const,
      target: { kind: 'session' as const, sessionId: 'other' },
      involvedSessionIds: ['other'],
      scheduledAt: '2026-01-04T00:00:00.000Z',
    },
  ]
  const env = createRollbackEnv({
    snapshots: [
      makeSnapshot('root', {
        formatStatus: 'current',
        path: file.path,
        header: { createdAt: 1000, cwd: '/work/root' },
      }),
    ],
    titles: { root: 'Root Session' },
    schedule,
  })
  const preview = await env.service.inspect({
    sessionId: 'root',
    cutSeq: 8,
    messageId: 'm2',
  })
  assert.equal(preview.sessionId, 'root')
  assert.equal(preview.sessionTitle, 'Root Session')
  assert.equal(preview.origin, null)
  assert.equal(preview.cutSeq, 8)
  assert.equal(preview.truncateBeforeSeq, 6)
  assert.equal(preview.isFirstUserMessageReset, false)
  assert.equal(preview.appendsCancelSplice, false)
  assert.equal(preview.messageId, 'm2')
  assert.equal(preview.messagePreview, 'second')
  assert.equal(preview.recalledText, 'second')
  assert.equal(preview.hasNonTextAttachments, false)
  assert.equal(preview.removedTurns, 1)
  assert.equal(preview.removedMessages, 2)
  assert.equal(preview.removedEvents, 7)
  assert.equal(preview.requiresUpgradeToV4, false)
  assert.equal(preview.confirmationLevel, 'L2')
  assert.equal(preview.planHash.length, 64)
  assert.equal(preview.canExecute, true)
  assert.deepEqual(preview.blockers, [])
  assert.deepEqual(preview.deletedSubagents, [])
  assert.deepEqual(preview.deletedSideSessions, [])
  assert.deepEqual(preview.preservedSubagents, [])
  assert.deepEqual(preview.preservedDerivedSessions, [])
  assert.deepEqual(
    preview.activeSchedules.map((item) => [
      item.id,
      item.relation,
      item.targetKind,
      item.targetSessionId,
    ]),
    [
      ['sched-direct', 'direct', 'session', 'root'],
      ['sched-involved', 'involved', 'new', null],
    ],
  )

  env.running.add('root')
  const blocked = await env.service.inspect({
    sessionId: 'root',
    cutSeq: 8,
    messageId: 'm2',
  })
  assert.equal(blocked.canExecute, false)
  assert.equal(blocked.blockers.length, 1)
  assert.equal(blocked.blockers[0]?.kind, 'agent_running')
  assert.equal(blocked.blockers[0]?.sessionId, 'root')
  await assert.rejects(
    env.service.execute({ sessionId: 'root', cutSeq: 8 }),
    (error: unknown) => {
      assert.ok(error instanceof SessionActiveError)
      assert.equal(error.code, 'session_active')
      return true
    },
  )
  assert.equal(await exists(file.dir), true)
})

test('RollbackService.execute truncates the root log, cascades post-cut subsessions, and updates storage/search', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-rollback-execute-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const rootEvents: RawSessionEvent[] = [
    ev(0, 'turn/start', { turn: 1 }),
    userEvent(1, 'm1', 'first'),
    ev(2, 'step/start', { turn: 1, step: 1 }),
    ev(3, 'subagent/catalog', { childId: 'sub-before' }),
    ev(4, 'plugin:client-ui-sidechat/forked', {
      sourceId: 'root',
      childId: 'side-before',
    }),
    ev(5, 'assistant/message', {}),
    ev(6, 'step/end', { turn: 1, step: 1 }),
    ev(7, 'turn/end', { turn: 1, reason: 'completed' }),
    ev(8, 'agent/inbox/spliced', {
      target: 'next-turn',
      start: 0,
      removedCount: 0,
      inserted: [{ id: 'm2' }],
    }),
    ev(9, 'turn/start', { turn: 2 }),
    userEvent(10, 'm2', 'second', { time: 5000 }),
    ev(11, 'subagent/catalog', { childId: 'sub-after' }),
    ev(12, 'plugin:client-ui-sidechat/forked', {
      sourceId: 'root',
      childId: 'side-after',
    }),
    ev(13, 'step/start', { turn: 2, step: 1 }),
    ev(14, 'assistant/message', {}),
    ev(15, 'step/end', { turn: 2, step: 1 }),
    ev(16, 'turn/end', { turn: 2, reason: 'completed' }),
  ]
  const rootFile = await writeSessionDir(root, 'root', rootEvents, {
    header: { createdAt: 1000, cwd: '/work/root' },
  })
  const childIds = [
    'sub-before',
    'side-before',
    'rewind-child',
    'sub-after',
    'sub-after-grand',
    'side-after',
    'side-by-time',
  ]
  const files = new Map<string, { dir: string; path: string }>()
  for (const id of childIds) {
    files.set(
      id,
      await writeSessionDir(root, id, [userEvent(0, 'child-' + id, 'child')], {
        header: { createdAt: 1000 },
      }),
    )
  }
  const events: string[] = []
  const storage = makeStorage({
    session_projcache: {
      sessions: ['root', ...childIds],
    },
    session_auto_resume: {
      running: ['root', ...childIds],
    },
  })
  const env = createRollbackEnv({
    snapshots: [
      makeSnapshot('root', {
        formatStatus: 'current',
        path: rootFile.path,
        header: { createdAt: 1000, cwd: '/work/root' },
      }),
      makeSnapshot('sub-before', {
        formatStatus: 'current',
        path: files.get('sub-before')?.path,
        header: {
          createdAt: 1000,
          parentSession: SessionId('root'),
          origin: 'subagent',
        },
      }),
      makeSnapshot('side-before', {
        formatStatus: 'current',
        path: files.get('side-before')?.path,
        header: {
          createdAt: 1100,
          parentSession: SessionId('root'),
          origin: 'side',
        },
      }),
      makeSnapshot('rewind-child', {
        formatStatus: 'current',
        path: files.get('rewind-child')?.path,
        header: {
          createdAt: 900,
          parentSession: SessionId('root'),
          origin: 'rewind',
        },
      }),
      makeSnapshot('sub-after', {
        formatStatus: 'current',
        path: files.get('sub-after')?.path,
        header: {
          createdAt: 2000,
          parentSession: SessionId('root'),
          origin: 'subagent',
        },
      }),
      makeSnapshot('sub-after-grand', {
        formatStatus: 'current',
        path: files.get('sub-after-grand')?.path,
        header: {
          createdAt: 2100,
          parentSession: SessionId('sub-after'),
          origin: 'subagent',
        },
      }),
      makeSnapshot('side-after', {
        formatStatus: 'current',
        path: files.get('side-after')?.path,
        header: {
          createdAt: 2200,
          parentSession: SessionId('root'),
          origin: 'side',
        },
      }),
      makeSnapshot('side-by-time', {
        formatStatus: 'current',
        path: files.get('side-by-time')?.path,
        header: {
          createdAt: 6000,
          parentSession: SessionId('root'),
          origin: 'side',
        },
      }),
    ],
    live: ['sub-after-grand', 'root'],
    tracked: ['sub-after-grand', 'root'],
    titles: {
      root: 'Root Session',
      'sub-before': 'Before Subagent',
      'side-before': 'Before Side',
      'rewind-child': 'Rewind Child',
      'sub-after': 'After Subagent',
      'sub-after-grand': 'After Grandchild',
      'side-after': 'After Side',
      'side-by-time': 'Side By Time',
    },
    workspaces: [
      makeWorkspace({
        id: 'ws-1',
        title: 'WS1',
        mainDirectory: '/work/root',
        sessionIds: ['root', ...childIds],
        events,
      }),
      makeWorkspace({
        id: 'ws-2',
        title: 'WS2',
        mainDirectory: '/work/other',
        sessionIds: ['root'],
        events,
      }),
    ],
    storage,
    events,
  })
  const preview = await env.service.inspect({
    sessionId: 'root',
    cutSeq: 10,
    messageId: 'm2',
  })
  assert.equal(preview.truncateBeforeSeq, 8)
  assert.equal(preview.confirmationLevel, 'L1')
  assert.deepEqual(
    preview.deletedSubagents.map((item) => item.sessionId),
    ['sub-after', 'sub-after-grand'],
  )
  assert.deepEqual(
    preview.deletedSideSessions.map((item) => item.sessionId),
    ['side-after', 'side-by-time'],
  )
  assert.deepEqual(
    preview.preservedSubagents.map((item) => item.sessionId),
    ['sub-before'],
  )
  assert.deepEqual(
    preview.preservedDerivedSessions.map((item) => item.sessionId),
    ['rewind-child', 'side-before'],
  )
  assert.equal(preview.canExecute, true)

  const result = await env.service.execute({
    sessionId: 'root',
    cutSeq: 10,
    messageId: 'm2',
    expectedPlanHash: preview.planHash,
  })
  assert.equal(result.sessionId, 'root')
  assert.equal(result.cutSeq, 10)
  assert.equal(result.truncateBeforeSeq, 8)
  assert.equal(result.isFirstUserMessageReset, false)
  assert.equal(result.upgradedToV4, false)
  assert.equal(result.removedEvents, 9)
  assert.equal(result.removedTurns, 1)
  assert.equal(result.remainingEvents, 8)
  assert.equal(result.recalledText, 'second')
  assert.deepEqual(result.deletedSubagentIds, ['sub-after-grand', 'sub-after'])
  assert.deepEqual(result.deletedSideSessionIds, ['side-after', 'side-by-time'])
  assert.deepEqual(result.warnings, [])

  assert.deepEqual(env.tracker.releaseCalls, [
    ['sub-after-grand', 'sub-after', 'side-after', 'side-by-time', 'root'],
  ])
  assert.deepEqual(env.tracker.disposed, ['sub-after-grand', 'root'])
  assert.equal(env.liveSessions.has('root'), false)
  assert.equal(env.liveSessions.has('sub-after-grand'), false)

  const doc = await readV4Jsonl(rootFile.path)
  assert.equal(doc.eventLines.length, 8)
  assert.deepEqual(
    doc.eventLines.map((line) => line.event.seq),
    [0, 1, 2, 3, 4, 5, 6, 7],
  )
  assert.equal(doc.headerLine, rootFile.headerLine)
  assert.deepEqual(await listTempFiles(rootFile.dir), [])

  for (const kept of ['sub-before', 'side-before', 'rewind-child']) {
    assert.equal(await exists(files.get(kept)?.dir ?? ''), true)
  }
  for (const removed of [
    'sub-after',
    'sub-after-grand',
    'side-after',
    'side-by-time',
  ]) {
    assert.equal(await exists(files.get(removed)?.dir ?? ''), false)
  }

  const deletedOrder = [
    'sub-after-grand',
    'sub-after',
    'side-after',
    'side-by-time',
  ]
  for (const workspaceId of ['ws-1', 'ws-2']) {
    assert.deepEqual(
      events
        .filter((event) => event.startsWith('detach:' + workspaceId + ':'))
        .map((event) => event.slice(('detach:' + workspaceId + ':').length)),
      deletedOrder,
    )
  }
  assert.equal(
    events.some(
      (event) => event.startsWith('detach:') && event.endsWith(':root'),
    ),
    false,
  )
  assert.deepEqual(
    events
      .filter((event) => event.startsWith('open:write:'))
      .map((event) => event.slice('open:write:'.length)),
    ['root', ...deletedOrder],
  )

  for (const id of deletedOrder) {
    assert.equal(storage.has('session_projcache', 'sessions', id), false)
    assert.equal(storage.has('session_auto_resume', 'running', id), false)
  }
  assert.equal(storage.has('session_projcache', 'sessions', 'root'), false)
  assert.equal(storage.has('session_auto_resume', 'running', 'root'), false)
  for (const kept of ['sub-before', 'side-before', 'rewind-child']) {
    assert.equal(storage.has('session_projcache', 'sessions', kept), true)
    assert.equal(storage.has('session_auto_resume', 'running', kept), true)
  }
  assert.equal(storage.puts.length, 0)

  assert.deepEqual(env.searchCalls, [
    {
      type: 'reindex',
      sessionId: 'root',
      options: { priority: 'high', reason: 'rollback' },
    },
    {
      type: 'remove',
      ids: ['sub-after-grand', 'sub-after', 'side-after', 'side-by-time'],
    },
  ])
  assert.deepEqual(env.onSessionsDeletedCalls, [
    ['sub-after-grand', 'sub-after', 'side-after', 'side-by-time'],
  ])
})

test('RollbackService.execute resets the first user message to a 0-event log with a blank checkpoint', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-rollback-reset-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const events: RawSessionEvent[] = [
    ev(0, 'turn/start', { turn: 1 }),
    userEvent(1, 'm1', 'fresh start'),
    ev(2, 'step/start', { turn: 1, step: 1 }),
    ev(3, 'assistant/message', {}),
    ev(4, 'step/end', { turn: 1, step: 1 }),
    ev(5, 'turn/end', { turn: 1, reason: 'completed' }),
  ]
  const file = await writeSessionDir(root, 'root', events, {
    header: { createdAt: 1234, cwd: '/work/root' },
  })
  const storage = makeStorage({
    session_projcache: { sessions: ['root'] },
    session_auto_resume: { running: ['root'] },
  })
  const env = createRollbackEnv({
    snapshots: [
      makeSnapshot('root', {
        formatStatus: 'current',
        path: file.path,
        header: { createdAt: 1234, cwd: '/work/root' },
      }),
    ],
    storage,
    titles: { root: 'Root Session' },
  })
  const preview = await env.service.inspect({ sessionId: 'root', cutSeq: 1 })
  assert.equal(preview.isFirstUserMessageReset, true)
  assert.equal(preview.truncateBeforeSeq, 0)
  assert.equal(preview.confirmationLevel, 'L2')

  const result = await env.service.execute({
    sessionId: 'root',
    cutSeq: 1,
    expectedPlanHash: preview.planHash,
  })
  assert.equal(result.isFirstUserMessageReset, true)
  assert.equal(result.truncateBeforeSeq, 0)
  assert.equal(result.remainingEvents, 0)
  assert.equal(result.removedEvents, 6)
  assert.equal(result.removedTurns, 1)
  assert.equal(result.recalledText, 'fresh start')
  assert.equal(result.upgradedToV4, false)
  assert.deepEqual(result.deletedSubagentIds, [])
  assert.deepEqual(result.deletedSideSessionIds, [])

  const raw = await readFile(file.path)
  const scan = scanZstdFrames(raw)
  assert.equal(scan.frames.length, 1)
  const decompressed = await decompressZstdFrames(raw)
  assert.equal(decompressed.frames.length, 1)
  assert.equal(decompressed.frames[0]?.toString('utf8'), file.headerLine + '\n')
  const doc = await readV4Jsonl(file.path)
  assert.equal(doc.eventLines.length, 0)
  assert.deepEqual(await listTempFiles(file.dir), [])

  assert.equal(storage.puts.length, 1)
  assert.deepEqual(storage.puts[0], {
    domain: 'session_projcache',
    table: 'sessions',
    id: 'root',
    value: {
      identity: {
        formatVersion: 4,
        createdAt: 1234,
        cwd: '/work/root',
        isSeeded: false,
        inheritedEventCount: 0,
      },
      rows: {
        sessionListMetadata: {
          ver: 1,
          seq: -1,
          val: { blank: true, lastPromptAt: null },
        },
      },
    },
  })
  assert.equal(storage.has('session_projcache', 'sessions', 'root'), true)
  assert.equal(storage.has('session_auto_resume', 'running', 'root'), false)
  assert.deepEqual(env.searchCalls, [
    {
      type: 'reindex',
      sessionId: 'root',
      options: { priority: 'high', reason: 'rollback' },
    },
  ])
  assert.deepEqual(env.onSessionsDeletedCalls, [])
})

test('RollbackService rewrites a multi-generation fork inherited prefix and cascades fork-owned subsessions', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-rollback-fork-inherited-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const fork2Events: RawSessionEvent[] = [
    ev(0, 'turn/start', { turn: 1 }),
    userEvent(1, 'gen0-m1', 'gen0 hello', { time: 10 }),
    ev(2, 'step/start', { turn: 1, step: 1 }),
    ev(3, 'assistant/message', {}),
    ev(4, 'step/end', { turn: 1, step: 1 }),
    ev(5, 'turn/end', { turn: 1, reason: 'completed' }),
    ev(6, 'session/end-seed', { inherited: true }),
    ev(7, 'turn/start', { turn: 2 }),
    userEvent(8, 'fork1-m1', 'fork1 first', { time: 20 }),
    ev(9, 'agent/inbox/spliced', {
      target: 'next-turn',
      start: 0,
      removedCount: 0,
      inserted: [{ id: 'queued-other' }],
    }),
    ev(10, 'agent/inbox/spliced', {
      target: 'next-turn',
      start: 1,
      removedCount: 0,
      inserted: [{ id: 'fork1-m2' }],
    }),
    ev(11, 'turn/end', { turn: 2, reason: 'completed' }),
    ev(12, 'turn/start', { turn: 3 }),
    userEvent(13, 'fork1-m2', 'fork1 second', { time: 30 }),
    ev(14, 'step/start', { turn: 3, step: 1 }),
    ev(15, 'assistant/message', {}),
    ev(16, 'step/end', { turn: 3, step: 1 }),
    ev(17, 'turn/end', { turn: 3, reason: 'completed' }),
    ev(18, 'session/end-seed', { inherited: true }),
    ev(19, 'turn/start', { turn: 4 }),
    userEvent(20, 'fork2-m3', 'fork2 third', { time: 40 }),
    ev(21, 'subagent/catalog', { childId: 'fork2-sub-after' }),
    ev(22, 'plugin:client-ui-sidechat/forked', {
      sourceId: 'fork2',
      childId: 'fork2-side-after',
    }),
    ev(23, 'step/start', { turn: 4, step: 1 }),
    ev(24, 'assistant/message', {}),
    ev(25, 'step/end', { turn: 4, step: 1 }),
    ev(26, 'turn/end', { turn: 4, reason: 'completed' }),
  ]
  const fork2File = await writeSessionDir(root, 'fork2', fork2Events, {
    header: {
      createdAt: 1000,
      cwd: '/work/fork2',
      isSeeded: true,
      parentSession: 'fork1',
      origin: 'rewind',
    },
  })
  const sourceFile = await writeSessionDir(
    root,
    'source',
    [userEvent(0, 'source-m1', 'source hello')],
    { header: { createdAt: 500, cwd: '/work/source' } },
  )
  const fork1File = await writeSessionDir(
    root,
    'fork1',
    [
      userEvent(0, 'gen0-m1', 'gen0 hello'),
      ev(1, 'assistant/message', {}),
      ev(2, 'turn/end', { turn: 1, reason: 'completed' }),
      ev(3, 'session/end-seed', { inherited: true }),
      ev(4, 'turn/start', { turn: 2 }),
      userEvent(5, 'fork1-m2', 'fork1 second'),
      ev(6, 'turn/end', { turn: 2, reason: 'completed' }),
    ],
    {
      header: {
        createdAt: 800,
        cwd: '/work/fork1',
        isSeeded: true,
        parentSession: 'source',
        origin: 'rewind',
      },
    },
  )
  const sourceSubFile = await writeSessionDir(
    root,
    'source-sub',
    [userEvent(0, 'source-sub-m1', 'source child')],
    {
      header: {
        createdAt: 600,
        parentSession: 'source',
        origin: 'subagent',
      },
    },
  )
  const fork2SubFile = await writeSessionDir(
    root,
    'fork2-sub-after',
    [userEvent(0, 'fork2-sub-m1', 'fork2 child')],
    {
      header: {
        createdAt: 3000,
        parentSession: 'fork2',
        origin: 'subagent',
      },
    },
  )
  const fork2SideFile = await writeSessionDir(
    root,
    'fork2-side-after',
    [userEvent(0, 'fork2-side-m1', 'fork2 side')],
    {
      header: {
        createdAt: 3100,
        parentSession: 'fork2',
        origin: 'side',
      },
    },
  )
  const storedIds = [
    'fork2',
    'source',
    'source-sub',
    'fork2-sub-after',
    'fork2-side-after',
  ]
  const storage = makeStorage({
    session_projcache: { sessions: storedIds },
    session_auto_resume: { running: storedIds },
  })
  const env = createRollbackEnv({
    snapshots: [
      makeSnapshot('source', {
        formatStatus: 'current',
        path: sourceFile.path,
        header: { createdAt: 500, cwd: '/work/source' },
      }),
      makeSnapshot('fork1', {
        formatStatus: 'current',
        path: fork1File.path,
        header: {
          createdAt: 800,
          cwd: '/work/fork1',
          isSeeded: true,
          parentSession: SessionId('source'),
          origin: 'rewind',
        },
      }),
      makeSnapshot('fork2', {
        formatStatus: 'current',
        path: fork2File.path,
        header: {
          createdAt: 1000,
          cwd: '/work/fork2',
          isSeeded: true,
          parentSession: SessionId('fork1'),
          origin: 'rewind',
        },
      }),
      makeSnapshot('source-sub', {
        formatStatus: 'current',
        path: sourceSubFile.path,
        header: {
          createdAt: 600,
          parentSession: SessionId('source'),
          origin: 'subagent',
        },
      }),
      makeSnapshot('fork2-sub-after', {
        formatStatus: 'current',
        path: fork2SubFile.path,
        header: {
          createdAt: 3000,
          parentSession: SessionId('fork2'),
          origin: 'subagent',
        },
      }),
      makeSnapshot('fork2-side-after', {
        formatStatus: 'current',
        path: fork2SideFile.path,
        header: {
          createdAt: 3100,
          parentSession: SessionId('fork2'),
          origin: 'side',
        },
      }),
    ],
    titles: { fork2: 'Fork Two' },
    storage,
  })

  const preview = await env.service.inspect({
    sessionId: 'fork2',
    cutSeq: 13,
    messageId: 'fork1-m2',
  })
  assert.equal(preview.truncateBeforeSeq, 12)
  assert.equal(preview.isFirstUserMessageReset, false)
  assert.equal(preview.rewritesInheritedPrefix, true)
  assert.equal(preview.appendsInheritedMarker, true)
  assert.equal(preview.appendsCancelSplice, true)
  assert.equal(preview.canExecute, true)
  assert.deepEqual(
    preview.deletedSubagents.map((item) => item.sessionId),
    ['fork2-sub-after'],
  )
  assert.deepEqual(
    preview.deletedSideSessions.map((item) => item.sessionId),
    ['fork2-side-after'],
  )

  const result = await env.service.execute({
    sessionId: 'fork2',
    cutSeq: 13,
    messageId: 'fork1-m2',
    expectedPlanHash: preview.planHash,
  })
  assert.equal(result.truncateBeforeSeq, 12)
  assert.equal(result.remainingEvents, 14)
  assert.equal(result.removedEvents, 15)
  assert.equal(result.isFirstUserMessageReset, false)
  assert.deepEqual(result.deletedSubagentIds, ['fork2-sub-after'])
  assert.deepEqual(result.deletedSideSessionIds, ['fork2-side-after'])
  assert.deepEqual(result.warnings, [])

  const doc = await readV4Jsonl(fork2File.path)
  assert.equal(doc.isZstd, true)
  assert.equal(doc.header.isSeeded, true)
  assert.equal(doc.headerLine, fork2File.headerLine)
  assert.equal(doc.eventLines.length, 14)
  assert.deepEqual(
    doc.eventLines.map((line) => line.event.seq),
    Array.from({ length: 14 }, (_, index) => index),
  )
  const writtenEvents = doc.eventLines.map((line) => line.event)
  const markers = writtenEvents.filter(
    (event) =>
      event.type === 'session/end-seed' && event.data?.inherited === true,
  )
  assert.deepEqual(
    markers.map((event) => event.seq),
    [6, 12],
  )
  const appendedMarker = writtenEvents[12]
  assert.equal(appendedMarker?.type, 'session/end-seed')
  assert.equal(appendedMarker?.seq, 12)
  assert.deepEqual(appendedMarker?.data, { inherited: true })
  assert.equal(
    appendedMarker !== undefined && 'surfaceOp' in appendedMarker,
    false,
  )
  assert.equal(
    appendedMarker !== undefined && 'sourceEventSeqs' in appendedMarker,
    false,
  )
  const appendedCancel = writtenEvents[13]
  assert.equal(appendedCancel?.type, 'agent/inbox/spliced')
  assert.equal(appendedCancel?.seq, 13)
  assert.deepEqual(appendedCancel?.data, {
    target: 'next-turn',
    start: 1,
    removedCount: 1,
    inserted: [],
    outcome: 'canceled',
  })
  assert.equal(
    appendedCancel !== undefined && 'surfaceOp' in appendedCancel,
    false,
  )
  assert.equal(
    appendedCancel !== undefined && 'sourceEventSeqs' in appendedCancel,
    false,
  )
  assert.deepEqual(await listTempFiles(fork2File.dir), [])

  assert.equal(await exists(fork2SubFile.dir), false)
  assert.equal(await exists(fork2SideFile.dir), false)
  assert.equal(await exists(sourceSubFile.dir), true)
  assert.equal(await exists(sourceFile.dir), true)
  assert.equal(await exists(fork1File.dir), true)

  for (const deleted of ['fork2-sub-after', 'fork2-side-after']) {
    assert.equal(storage.has('session_projcache', 'sessions', deleted), false)
    assert.equal(storage.has('session_auto_resume', 'running', deleted), false)
  }
  assert.equal(storage.has('session_projcache', 'sessions', 'fork2'), false)
  assert.equal(storage.has('session_auto_resume', 'running', 'fork2'), false)
  for (const kept of ['source', 'source-sub']) {
    assert.equal(storage.has('session_projcache', 'sessions', kept), true)
    assert.equal(storage.has('session_auto_resume', 'running', kept), true)
  }
  assert.equal(storage.puts.length, 0)
  assert.deepEqual(env.searchCalls, [
    {
      type: 'reindex',
      sessionId: 'fork2',
      options: { priority: 'high', reason: 'rollback' },
    },
    {
      type: 'remove',
      ids: ['fork2-sub-after', 'fork2-side-after'],
    },
  ])
})

test('RollbackService resets a fork inherited first message to a 0-event unseeded log with a blank checkpoint', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-rollback-fork-first-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const forkEvents: RawSessionEvent[] = [
    userEvent(0, 'inh-first', 'inherited first', { time: 10 }),
    ev(1, 'assistant/message', {}),
    ev(2, 'turn/end', { turn: 1, reason: 'completed' }),
    ev(3, 'session/end-seed', { inherited: true }),
    ev(4, 'turn/start', { turn: 2 }),
    userEvent(5, 'own-m1', 'own message', { time: 20 }),
    ev(6, 'turn/end', { turn: 2, reason: 'completed' }),
  ]
  const file = await writeSessionDir(root, 'fork', forkEvents, {
    header: {
      createdAt: 1234,
      cwd: '/work/fork',
      isSeeded: true,
      parentSession: 'source',
      origin: 'rewind',
    },
  })
  const storage = makeStorage({
    session_projcache: { sessions: ['fork'] },
    session_auto_resume: { running: ['fork'] },
  })
  const env = createRollbackEnv({
    snapshots: [
      makeSnapshot('fork', {
        formatStatus: 'current',
        path: file.path,
        header: {
          createdAt: 1234,
          cwd: '/work/fork',
          isSeeded: true,
          parentSession: SessionId('source'),
          origin: 'rewind',
        },
      }),
    ],
    titles: { fork: 'Fork Session' },
    storage,
  })

  const preview = await env.service.inspect({
    sessionId: 'fork',
    cutSeq: 0,
    messageId: 'inh-first',
  })
  assert.equal(preview.truncateBeforeSeq, 0)
  assert.equal(preview.rewritesInheritedPrefix, true)
  assert.equal(preview.isFirstUserMessageReset, true)
  assert.equal(preview.appendsInheritedMarker, false)
  assert.equal(preview.canExecute, true)

  const result = await env.service.execute({
    sessionId: 'fork',
    cutSeq: 0,
    messageId: 'inh-first',
    expectedPlanHash: preview.planHash,
  })
  assert.equal(result.truncateBeforeSeq, 0)
  assert.equal(result.remainingEvents, 0)
  assert.equal(result.removedEvents, 7)
  assert.equal(result.isFirstUserMessageReset, true)
  assert.equal(result.removedTurns, 1)
  assert.equal(result.recalledText, 'inherited first')
  assert.deepEqual(result.warnings, [])

  const raw = await readFile(file.path)
  const scan = scanZstdFrames(raw)
  assert.equal(scan.tornStart, undefined)
  assert.equal(scan.frames.length, 1)
  const decompressed = await decompressZstdFrames(raw)
  assert.equal(decompressed.frames.length, 1)
  const doc = await readV4Jsonl(file.path)
  assert.equal(doc.isZstd, true)
  assert.equal(doc.eventLines.length, 0)
  assert.equal(doc.header.isSeeded, false)
  assert.equal(doc.header.createdAt, 1234)
  assert.equal(doc.header.cwd, '/work/fork')
  assert.equal(doc.header.parentSession, 'source')
  assert.equal(doc.header.origin, 'rewind')
  assert.equal(decompressed.frames[0]?.toString('utf8'), doc.headerLine + '\n')
  assert.deepEqual(await listTempFiles(file.dir), [])

  assert.equal(storage.puts.length, 1)
  assert.deepEqual(storage.puts[0], {
    domain: 'session_projcache',
    table: 'sessions',
    id: 'fork',
    value: {
      identity: {
        formatVersion: 4,
        createdAt: 1234,
        cwd: '/work/fork',
        isSeeded: false,
        inheritedEventCount: 0,
      },
      rows: {
        sessionListMetadata: {
          ver: 1,
          seq: -1,
          val: { blank: true, lastPromptAt: null },
        },
      },
    },
  })
  assert.equal(storage.has('session_projcache', 'sessions', 'fork'), true)
  assert.equal(storage.has('session_auto_resume', 'running', 'fork'), false)
  assert.deepEqual(env.searchCalls, [
    {
      type: 'reindex',
      sessionId: 'fork',
      options: { priority: 'high', reason: 'rollback' },
    },
  ])
})

test('RollbackService.execute rejects stale plan hashes and event-count drift', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-rollback-stale-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const file = await writeSessionDir(root, 'root', [
    userEvent(0, 'm1', 'hello'),
  ])
  const env = createRollbackEnv({
    snapshots: [
      makeSnapshot('root', {
        formatStatus: 'current',
        path: file.path,
      }),
    ],
  })
  const preview = await env.service.inspect({ sessionId: 'root', cutSeq: 0 })
  await atomicRewriteV4Jsonl(file.path, file.headerLine, [
    JSON.stringify(userEvent(0, 'm1', 'hello')),
    JSON.stringify(ev(1, 'assistant/message', {})),
  ])
  await assert.rejects(
    env.service.execute({
      sessionId: 'root',
      cutSeq: 0,
      expectedPlanHash: preview.planHash,
    }),
    (error: unknown) => {
      assert.ok(error instanceof RollbackPlanStaleError)
      assert.equal(error.code, 'rollback_plan_stale')
      return true
    },
  )
  assert.equal((await readV4Jsonl(file.path)).eventLines.length, 2)

  const fresh = await env.service.inspect({ sessionId: 'root', cutSeq: 0 })
  await assert.rejects(
    env.service.execute({
      sessionId: 'root',
      cutSeq: 0,
      expectedPlanHash: fresh.planHash,
      expectedEventCount: 99,
    }),
    (error: unknown) => {
      assert.ok(error instanceof RollbackPlanStaleError)
      assert.equal(error.code, 'rollback_plan_stale')
      assert.match(error.message, /expected 99 removed event/)
      return true
    },
  )
  assert.equal((await readV4Jsonl(file.path)).eventLines.length, 2)
})

test('RollbackService.execute rejects concurrent rollbacks for the same session', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-rollback-busy-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const file = await writeSessionDir(root, 'root', [
    userEvent(0, 'm1', 'hello'),
  ])
  let releaseOpen!: () => void
  const openGate = new Promise<void>((resolve) => {
    releaseOpen = resolve
  })
  let openStartedResolve!: () => void
  const openStarted = new Promise<void>((resolve) => {
    openStartedResolve = resolve
  })
  let gated = false
  const env = createRollbackEnv({
    snapshots: [
      makeSnapshot('root', {
        formatStatus: 'current',
        path: file.path,
      }),
    ],
    beforeOpen: async (_id, access) => {
      if (access === 'write' && !gated) {
        gated = true
        openStartedResolve()
        await openGate
      }
    },
  })
  const first = env.service.execute({ sessionId: 'root', cutSeq: 0 })
  await openStarted
  await assert.rejects(
    env.service.execute({ sessionId: 'root', cutSeq: 0 }),
    (error: unknown) => {
      assert.ok(error instanceof RollbackInProgressError)
      assert.equal(error.code, 'rollback_in_progress')
      return true
    },
  )
  releaseOpen()
  const result = await first
  assert.equal(result.remainingEvents, 0)
})

test('RollbackService.execute installs and disposes the temporary agent/pre-step guard', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-rollback-guard-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const file = await writeSessionDir(root, 'root', [
    userEvent(0, 'm1', 'hello'),
  ])
  let guardChecked = false
  let rejectedResult: unknown
  let allowedNextCalls = 0
  const env = createRollbackEnv({
    snapshots: [
      makeSnapshot('root', {
        formatStatus: 'current',
        path: file.path,
      }),
    ],
    beforeOpen: async (_id, access) => {
      if (access !== 'write' || guardChecked) return
      guardChecked = true
      assert.equal(env.preStepHandlers.size, 1)
      const handler = [...env.preStepHandlers][0]
      assert.ok(handler)
      rejectedResult = await handler({ agent: { id: 'root' } }, async () => ({
        kind: 'allow',
      }))
      await handler({ agent: { id: 'other' } }, async () => {
        allowedNextCalls += 1
        return { kind: 'allow' }
      })
    },
  })
  const result = await env.service.execute({ sessionId: 'root', cutSeq: 0 })
  assert.equal(result.remainingEvents, 0)
  assert.deepEqual(rejectedResult, { kind: 'reject' })
  assert.equal(allowedNextCalls, 1)
  assert.equal(env.preStepHandlers.size, 0)
  assert.equal(env.getPreStepDisposeCalls(), 1)
})

test('RollbackService upgrades migration-required sessions through open(write) before truncating', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-rollback-upgrade-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const events: RawSessionEvent[] = [
    ev(0, 'turn/start', { turn: 1 }),
    userEvent(1, 'm1', 'first'),
    ev(2, 'step/start', { turn: 1, step: 1 }),
    ev(3, 'assistant/message', {}),
    ev(4, 'step/end', { turn: 1, step: 1 }),
    ev(5, 'turn/end', { turn: 1, reason: 'completed' }),
    ev(6, 'turn/start', { turn: 2 }),
    userEvent(7, 'm2', 'second'),
    ev(8, 'step/start', { turn: 2, step: 1 }),
    ev(9, 'assistant/message', {}),
    ev(10, 'step/end', { turn: 2, step: 1 }),
    ev(11, 'turn/end', { turn: 2, reason: 'completed' }),
  ]
  const oldFile = await writeSessionDir(root, 'root', events, {
    fileName: 'session.v3.jsonl.zstd',
    header: { version: 3, createdAt: 1000, cwd: '/work/root' },
  })
  const env = createRollbackEnv({
    snapshots: [
      makeSnapshot('root', {
        formatStatus: 'migration-required',
        path: oldFile.path,
        header: { createdAt: 1000, cwd: '/work/root' },
      }),
    ],
  })
  const newPath = join(dirname(oldFile.path), 'session.v4.jsonl.zstd')
  let upgraded = false
  env.persistence.beforeOpen = async (id, access) => {
    if (access !== 'write' || String(id) !== 'root' || upgraded) return
    upgraded = true
    const doc = await readV4Jsonl(oldFile.path)
    const nextHeaderLine = JSON.stringify({
      ...doc.header,
      version: 4,
    })
    await atomicRewriteV4Jsonl(
      newPath,
      nextHeaderLine,
      doc.eventLines.map((line) => line.raw),
    )
    const snapshot = env.persistence.byId.get('root')
    assert.ok(snapshot)
    env.persistence.replaceSnapshot('root', {
      ...snapshot,
      formatStatus: 'current',
      header: { ...snapshot.header, version: 4 },
      location: { kind: 'jsonl', path: newPath },
    })
  }

  const preview = await env.service.inspect({ sessionId: 'root', cutSeq: 7 })
  assert.equal(preview.requiresUpgradeToV4, true)
  assert.equal(preview.truncateBeforeSeq, 6)
  assert.equal(preview.removedEvents, 6)
  assert.equal(preview.confirmationLevel, 'L2')

  const result = await env.service.execute({
    sessionId: 'root',
    cutSeq: 7,
    expectedPlanHash: preview.planHash,
  })
  assert.equal(result.upgradedToV4, true)
  assert.equal(result.remainingEvents, 6)
  assert.equal(result.removedEvents, 6)
  assert.equal(result.removedTurns, 1)
  assert.equal(result.recalledText, 'second')
  assert.equal(upgraded, true)
  assert.equal(env.persistence.calls.includes('open:write:root'), true)
  const upgradedDoc = await readV4Jsonl(newPath)
  assert.equal(upgradedDoc.header.version, 4)
  assert.equal(upgradedDoc.eventLines.length, 6)
  assert.deepEqual(
    upgradedDoc.eventLines.map((line) => line.event.seq),
    [0, 1, 2, 3, 4, 5],
  )
  assert.equal((await readFile(newPath)).length > 0, true)
})
