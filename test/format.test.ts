import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import type { SessionId } from '@deepseek-ai/dsh-session'
import {
  SessionAlreadyOwnedError,
  SessionFormatUnsupportedError,
  SessionPersistenceCorruptionError,
  SessionPersistenceNotFoundError,
} from '@deepseek-ai/dsh-session-persistence'
import {
  CURRENT_FORMAT_VERSION,
  classifyUpgradeError,
  inferCompressionFromLogPath,
  parseGenerationFilename,
  sortUpgradeOrder,
} from '../src/shared/format.ts'

test('CURRENT_FORMAT_VERSION matches SESSION_FORMAT_VERSION', () => {
  assert.equal(CURRENT_FORMAT_VERSION, SESSION_FORMAT_VERSION)
  assert.equal(CURRENT_FORMAT_VERSION, 4)
})

test('inferCompressionFromLogPath distinguishes zstd, plain, and non-artifacts', () => {
  assert.equal(inferCompressionFromLogPath('/x/session.v4.jsonl.zstd'), 'zstd')
  assert.equal(inferCompressionFromLogPath('session.v3.jsonl.zstd'), 'zstd')
  assert.equal(inferCompressionFromLogPath('/x/session.v3.jsonl'), 'none')
  assert.equal(inferCompressionFromLogPath('session.jsonl'), 'none')
  assert.equal(inferCompressionFromLogPath('session.lock'), undefined)
  assert.equal(inferCompressionFromLogPath('session.v4.jsonl.tmp'), undefined)
  assert.equal(inferCompressionFromLogPath('session.v4.zstd'), undefined)
  assert.equal(
    inferCompressionFromLogPath('session.v4.jsonl.zstd.bak'),
    undefined,
  )
})

test('parseGenerationFilename accepts canonical v0 and vN names', () => {
  assert.equal(parseGenerationFilename('session.jsonl', 'none'), 0)
  assert.equal(parseGenerationFilename('session.jsonl.zstd', 'zstd'), 0)
  assert.equal(parseGenerationFilename('session.v1.jsonl', 'none'), 1)
  assert.equal(parseGenerationFilename('session.v3.jsonl', 'none'), 3)
  assert.equal(parseGenerationFilename('session.v3.jsonl.zstd', 'zstd'), 3)
  assert.equal(parseGenerationFilename('session.v4.jsonl.zstd', 'zstd'), 4)
  assert.equal(parseGenerationFilename('session.v10.jsonl.zstd', 'zstd'), 10)
})

test('parseGenerationFilename rejects noncanonical, temporary, and opposite-compression names', () => {
  const invalid: Array<[string, 'zstd' | 'none']> = [
    ['session.v0.jsonl', 'none'],
    ['session.v0.jsonl.zstd', 'zstd'],
    ['session.v03.jsonl', 'none'],
    ['session.v03.jsonl.zstd', 'zstd'],
    ['session.v01.jsonl.zstd', 'zstd'],
    ['session.v.jsonl', 'none'],
    ['session.v.jsonl.zstd', 'zstd'],
    ['session.V3.jsonl', 'none'],
    ['SESSION.v3.jsonl', 'none'],
    ['.tmp', 'none'],
    ['.tmp', 'zstd'],
    ['session.lock', 'none'],
    ['session.lock', 'zstd'],
    ['session.tmp.jsonl', 'none'],
    ['session.v3.jsonl.tmp', 'none'],
    ['session.v3.jsonl.zstd.tmp', 'zstd'],
    ['session.v3.jsonl.bak', 'none'],
    ['session.v3.jsonl', 'zstd'],
    ['session.v3.jsonl.zstd', 'none'],
    ['session.jsonl', 'zstd'],
    ['session.jsonl.zstd', 'none'],
    ['session.v3.jsonl.zstd.zstd', 'zstd'],
    ['/abs/session.v3.jsonl.zstd', 'zstd'],
    ['session.v99999999999999999999.jsonl', 'none'],
  ]
  for (const [name, compression] of invalid) {
    assert.equal(
      parseGenerationFilename(name, compression),
      undefined,
      `${name} (${compression}) must be rejected`,
    )
  }
})

test('sortUpgradeOrder puts children before parents across multiple levels', () => {
  const items = [
    { id: 'parent', createdAt: 100 },
    { id: 'child', parentSession: 'parent', createdAt: 200 },
    { id: 'grandchild', parentSession: 'child', createdAt: 300 },
    { id: 'unrelated', createdAt: 50 },
  ]
  const ordered = sortUpgradeOrder(items).map((item) => item.id)
  assert.deepEqual(ordered, ['unrelated', 'grandchild', 'child', 'parent'])
  // The input array is not mutated.
  assert.equal(items[0].id, 'parent')
})

test('sortUpgradeOrder is deterministic by createdAt then id', () => {
  const items = [
    { id: 'b', createdAt: 5 },
    { id: 'a', createdAt: 5 },
    { id: 'c', parentSession: 'a', createdAt: 5 },
    { id: 'z', createdAt: 1 },
  ]
  const first = sortUpgradeOrder(items).map((item) => item.id)
  const second = sortUpgradeOrder([...items].reverse()).map((item) => item.id)
  assert.deepEqual(first, ['z', 'c', 'a', 'b'])
  assert.deepEqual(second, first)
})

test('sortUpgradeOrder breaks cycles and self-parenting safely', () => {
  const items = [
    { id: 'a', parentSession: 'b', createdAt: 1 },
    { id: 'b', parentSession: 'a', createdAt: 2 },
    { id: 'c', parentSession: 'c', createdAt: 3 },
    { id: 'd', parentSession: 'missing', createdAt: 4 },
  ]
  const ordered = sortUpgradeOrder(items)
  assert.equal(ordered.length, items.length)
  assert.deepEqual([...ordered.map((item) => item.id)].sort(), [
    'a',
    'b',
    'c',
    'd',
  ])
  const threeCycle = [
    { id: 'x', parentSession: 'z', createdAt: 1 },
    { id: 'y', parentSession: 'x', createdAt: 2 },
    { id: 'z', parentSession: 'y', createdAt: 3 },
  ]
  const cycleOrdered = sortUpgradeOrder(threeCycle).map((item) => item.id)
  assert.deepEqual([...cycleOrdered].sort(), ['x', 'y', 'z'])
  assert.deepEqual(sortUpgradeOrder([]), [])
})

test('classifyUpgradeError classifies persistence error instances', () => {
  const owned = classifyUpgradeError(
    new SessionAlreadyOwnedError('s1' as SessionId),
  )
  assert.equal(owned.kind, 'skipped_in_use')
  assert.equal(owned.retryable, false)

  const unsupported = classifyUpgradeError(
    new SessionFormatUnsupportedError('unsupported', {
      kind: 'jsonl',
      path: '/data/s1/session.v2.jsonl.zstd',
    }),
  )
  assert.equal(unsupported.kind, 'unsupported')
  assert.equal(unsupported.path, '/data/s1/session.v2.jsonl.zstd')

  const corrupt = classifyUpgradeError(
    new SessionPersistenceCorruptionError('corrupt', {
      cause: new Error('bad bytes'),
    }),
  )
  assert.equal(corrupt.kind, 'corrupt')

  const notFound = classifyUpgradeError(
    new SessionPersistenceNotFoundError('s2' as SessionId),
  )
  assert.equal(notFound.kind, 'not_found')
})

test('classifyUpgradeError falls back to stable error names', () => {
  const named = (name: string, extra: Record<string, unknown> = {}): Error =>
    Object.assign(new Error(`${name} message`), { name, ...extra })

  assert.equal(
    classifyUpgradeError(named('SessionAlreadyOwnedError')).kind,
    'skipped_in_use',
  )

  const unsupported = classifyUpgradeError(
    named('SessionFormatUnsupportedError', {
      location: { kind: 'jsonl', path: '/raw/session.v1.jsonl.zstd' },
    }),
  )
  assert.equal(unsupported.kind, 'unsupported')
  assert.equal(unsupported.path, '/raw/session.v1.jsonl.zstd')
  assert.equal(unsupported.message, 'SessionFormatUnsupportedError message')

  assert.equal(
    classifyUpgradeError(named('SessionPersistenceCorruptionError')).kind,
    'corrupt',
  )
  assert.equal(
    classifyUpgradeError(named('SessionPersistenceNotFoundError')).kind,
    'not_found',
  )

  const sourceChanged = classifyUpgradeError(
    named('JsonlGenerationSourceChangedError', {
      path: '/raw/session.v3.jsonl.zstd',
    }),
  )
  assert.equal(sourceChanged.kind, 'error')
  assert.equal(sourceChanged.retryable, true)
  assert.equal(sourceChanged.path, '/raw/session.v3.jsonl.zstd')

  assert.equal(classifyUpgradeError(named('AbortError')).kind, 'aborted')
  assert.equal(
    classifyUpgradeError(new DOMException('aborted', 'AbortError')).kind,
    'aborted',
  )

  const generic = classifyUpgradeError(new Error('boom'))
  assert.equal(generic.kind, 'error')
  assert.equal(generic.retryable, false)
  assert.equal(generic.message, 'boom')
  assert.equal(generic.path, null)

  const nonError = classifyUpgradeError('plain failure')
  assert.equal(nonError.kind, 'error')
  assert.equal(nonError.message, 'plain failure')
})
