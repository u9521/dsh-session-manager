import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import {
  SEARCH_SCHEMA_VERSION,
  openSearchDatabase,
} from '../src/server/query/db.ts'
import type { RawSessionExtractInput } from '../src/server/query/extractor.ts'
import {
  TOKENIZER_VERSION,
  parseSearchQuery,
} from '../src/server/query/tokenizer.ts'

function makeSession(overrides: {
  sessionId: string
  workspaceId?: string
  title?: string
  origin?: string | null
  createdAt?: number
  messageText?: string
  toolCallName?: string
  toolCallArgs?: string
  toolResultText?: string
}): RawSessionExtractInput {
  const events: RawSessionExtractInput['events'] = []
  let seq = 1
  if (overrides.messageText) {
    events.push({
      seq: seq++,
      type: 'user/message',
      time: 1000 + seq,
      turn: 1,
      text: overrides.messageText,
    })
  }
  if (overrides.toolCallName || overrides.toolCallArgs) {
    events.push({
      seq: seq++,
      type: 'tool/call',
      time: 1000 + seq,
      turn: 1,
      callId: `call-${overrides.sessionId}`,
      toolName: overrides.toolCallName ?? 'tool',
      toolArgs: overrides.toolCallArgs ?? '',
    })
  }
  if (overrides.toolResultText) {
    events.push({
      seq: seq++,
      type: 'tool/result',
      time: 1000 + seq,
      turn: 1,
      text: overrides.toolResultText,
    })
  }
  return {
    sessionId: overrides.sessionId,
    workspaceId: overrides.workspaceId ?? 'ws-1',
    cwd: '/tmp/ws',
    title: overrides.title ?? '',
    origin: overrides.origin ?? null,
    parentSession: null,
    createdAt: overrides.createdAt ?? 1000,
    isSeeded: false,
    delegationDepth: null,
    agentPreset: null,
    version: 4,
    revision: 'rev-1',
    live: false,
    persisted: true,
    events,
  }
}

test('openSearchDatabase creates clean Schema v1 with incremental auto_vacuum and contentless_delete FTS5', () => {
  const opened = openSearchDatabase(':memory:')
  assert.equal(opened.rebuilt, false)
  assert.equal(opened.db.getAutoVacuumMode(), 2)
  const stats = opened.db.getDbStats()
  assert.equal(stats.schemaVersion, SEARCH_SCHEMA_VERSION)
  assert.equal(stats.tokenizerVersion, TOKENIZER_VERSION)
  assert.equal(stats.dbPath, null)
  assert.equal(stats.logicalIndexBytes, 0)
  assert.equal(stats.lastOptimizeAt, null)
  assert.equal(stats.lastVacuumAt, null)
  opened.db.close()
})

test('writeSessionsBatch, monotonic fts_rowid, O(1) delete, and 4-column weighted bm25 ranking', () => {
  const { db } = openSearchDatabase(':memory:')
  const writeRes = db.writeSessionsBatch(
    'ws-1',
    [
      makeSession({
        sessionId: 's-title',
        title: 'phoenix alpha beta',
        messageText: 'unrelated body text',
      }),
      makeSession({
        sessionId: 's-msg',
        title: 'unrelated title text',
        messageText: 'phoenix alpha beta',
      }),
      makeSession({
        sessionId: 's-call',
        title: 'unrelated title text',
        toolCallName: 'phoenix',
        toolCallArgs: 'alpha beta',
      }),
      makeSession({
        sessionId: 's-res',
        title: 'unrelated title text',
        toolResultText: 'phoenix alpha beta',
      }),
      makeSession({
        sessionId: 's-sub',
        workspaceId: 'ws-2',
        origin: 'subagent',
        title: 'phoenix subagent',
      }),
    ],
    true,
  )
  assert.equal(writeRes.writtenCount, 5)
  assert.equal(writeRes.workspaceGenerations['ws-1'], 1)
  assert.equal(writeRes.workspaceGenerations['ws-2'], 1)

  const parsed = parseSearchQuery('phoenix')
  const ranked = db.queryCandidates({
    ftsMatch: parsed.ftsMatch,
    workspaceIds: ['ws-1'],
    limit: 10,
  })
  assert.deepEqual(
    ranked.map((h) => h.sessionId),
    ['s-title', 's-msg', 's-call', 's-res'],
  )

  const callOnly = db.queryCandidates({
    ftsMatch: parsed.ftsMatch,
    columns: ['tool_call_tokens'],
    workspaceIds: ['ws-1'],
    limit: 10,
  })
  assert.deepEqual(
    callOnly.map((h) => h.sessionId),
    ['s-call'],
  )

  assert.deepEqual(
    db.queryCandidates({
      ftsMatch: parsed.ftsMatch,
      workspaceIds: [],
      limit: 10,
    }),
    [],
  )
  const subOnly = db.queryCandidates({
    ftsMatch: parsed.ftsMatch,
    workspaceIds: ['ws-1', 'ws-2'],
    origins: ['subagent'],
    limit: 10,
  })
  assert.deepEqual(
    subOnly.map((h) => h.sessionId),
    ['s-sub'],
  )
  const rootOnly = db.queryCandidates({
    ftsMatch: parsed.ftsMatch,
    workspaceIds: ['ws-1', 'ws-2'],
    origins: ['root'],
    limit: 10,
  })
  assert.equal(rootOnly.length, 4)
  const allOrigins = db.queryCandidates({
    ftsMatch: parsed.ftsMatch,
    workspaceIds: ['ws-1', 'ws-2'],
    origins: [],
    limit: 10,
  })
  assert.equal(allOrigins.length, 5)

  const prev = db.getIndexedSession('s-title')!
  const rewrite = db.writeSessionsBatch(
    'ws-1',
    [
      makeSession({
        sessionId: 's-title',
        title: 'updated dragon guide',
      }),
    ],
    false,
  )
  assert.equal(rewrite.deletedCount, 1)
  assert.equal(rewrite.workspaceGenerations['ws-1'], 2)
  assert.ok(rewrite.sessions[0].ftsRowid > prev.ftsRowid)
  assert.equal(rewrite.sessions[0].sessionGeneration, 2)

  const afterRewriteOld = db.queryCandidates({
    ftsMatch: parseSearchQuery('phoenix').ftsMatch,
    workspaceIds: ['ws-1'],
    limit: 10,
  })
  assert.ok(!afterRewriteOld.some((h) => h.sessionId === 's-title'))
  const afterRewriteNew = db.queryCandidates({
    ftsMatch: parseSearchQuery('dragon').ftsMatch,
    workspaceIds: ['ws-1'],
    limit: 10,
  })
  assert.deepEqual(
    afterRewriteNew.map((h) => h.sessionId),
    ['s-title'],
  )

  const del = db.deleteSessions(['s-msg', 'missing'])
  assert.deepEqual(del.deletedIds, ['s-msg'])
  assert.equal(del.workspaceGenerations['ws-1'], 3)
  assert.equal(db.getIndexedSession('s-msg'), null)

  const summaries = db.getWorkspaceSummaryStats()
  assert.equal(summaries.length, 2)
  db.upsertFallbackWorkspaceConfig({
    workspaceId: 'ws-1',
    enabled: true,
    includeToolResult: false,
    updatedAt: 5000,
  })
  assert.equal(db.getFallbackWorkspaceConfig('ws-1')?.enabled, true)
  assert.equal(db.listFallbackWorkspaceConfigs().length, 1)
  assert.equal(db.deleteFallbackWorkspaceConfig('ws-1'), true)
  assert.equal(db.getFallbackWorkspaceConfig('ws-1'), null)

  const clr1 = db.clearWorkspace('ws-1')
  assert.equal(clr1.usedDeleteAll, false)
  assert.equal(
    db.queryCandidates({
      ftsMatch: parseSearchQuery('phoenix').ftsMatch,
      workspaceIds: ['ws-2'],
      limit: 10,
    }).length,
    1,
  )
  const clr2 = db.clearWorkspace('ws-2')
  assert.equal(clr2.usedDeleteAll, true)
  db.close()
})

test('openSearchDatabase cleanly rebuilds bloated legacy indexed_docs DB and reclaims disk space', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsm-search-rebuild-'))
  const dbPath = join(dir, 'search.db')
  try {
    const legacy = new DatabaseSync(dbPath)
    legacy.exec('PRAGMA auto_vacuum = NONE')
    legacy.exec(
      'CREATE TABLE search_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
    )
    legacy.exec(
      "INSERT INTO search_meta (key, value) VALUES ('schema_version', '2')",
    )
    legacy.exec(
      "CREATE VIRTUAL TABLE indexed_docs USING fts5(title_tokens, body_tokens, tokenize='unicode61')",
    )
    legacy.exec(
      'CREATE TABLE bloat_pad (id INTEGER PRIMARY KEY, payload TEXT NOT NULL)',
    )
    const insertPad = legacy.prepare(
      'INSERT INTO bloat_pad (payload) VALUES (?)',
    )
    const big = 'Z'.repeat(65_536)
    legacy.exec('BEGIN')
    for (let i = 0; i < 64; i += 1) insertPad.run(big)
    legacy.exec('COMMIT')
    legacy.exec('DELETE FROM bloat_pad')
    legacy.close()

    const beforeSize = statSync(dbPath).size
    assert.ok(
      beforeSize > 2 * 1024 * 1024,
      `expected bloated DB, got ${beforeSize}`,
    )

    const opened = openSearchDatabase(dbPath)
    assert.equal(opened.rebuilt, true)
    assert.ok(opened.reclaimedBytesOnRebuild > 1024 * 1024)
    assert.equal(opened.db.getAutoVacuumMode(), 2)
    assert.equal(opened.db.getDbStats().schemaVersion, SEARCH_SCHEMA_VERSION)

    const tables = opened.db.raw
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
      )
      .all() as Array<{ name: string }>
    const tableNames = new Set(tables.map((t) => t.name))
    assert.ok(!tableNames.has('indexed_docs'))
    assert.ok(!tableNames.has('bloat_pad'))
    assert.ok(tableNames.has('indexed_sessions'))
    assert.ok(tableNames.has('indexed_session_fts'))
    opened.db.close()

    const afterSize = statSync(dbPath).size
    assert.ok(
      afterSize < 256 * 1024,
      `expected compacted DB < 256 KiB, got ${afterSize}`,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('compact reclaims freelist pages and truncates WAL, and data_version detects external writes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsm-search-compact-'))
  const dbPath = join(dir, 'search.db')
  try {
    const { db } = openSearchDatabase(dbPath)
    const sessions: RawSessionExtractInput[] = []
    for (let i = 0; i < 40; i += 1) {
      sessions.push(
        makeSession({
          sessionId: `bulk-${i}`,
          title: `Session ${i}`,
          messageText: Array.from(
            { length: 800 },
            (_, j) => `tok${i}_${j}`,
          ).join(' '),
        }),
      )
    }
    db.writeSessionsBatch('ws-1', sessions, false)
    db.deleteSessions(sessions.map((s) => s.sessionId))
    const beforeCompact = db.getDbStats()
    assert.ok(beforeCompact.deletedSinceOptimize >= 40)

    const compactRes = db.compact({ forceFullVacuum: true })
    assert.equal(compactRes.mode, 'vacuum')
    assert.equal(compactRes.after.deletedSinceOptimize, 0)
    assert.ok(compactRes.after.lastOptimizeAt !== null)
    assert.ok(compactRes.after.lastVacuumAt !== null)
    assert.equal(compactRes.after.freelistPages, 0)
    assert.ok(compactRes.after.dbSizeBytes <= beforeCompact.dbSizeBytes)

    const dvBefore = db.getDataVersion()
    const ext = openSearchDatabase(dbPath)
    ext.db.writeSessionsBatch(
      'ws-ext',
      [
        makeSession({
          sessionId: 'ext-1',
          workspaceId: 'ws-ext',
          title: 'ext',
        }),
      ],
      false,
    )
    ext.db.close()
    const dvAfter = db.getDataVersion()
    assert.ok(dvAfter > dvBefore)

    db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('failed transaction rollback does not drift workspace_generation', () => {
  const { db } = openSearchDatabase(':memory:')
  db.writeSessionsBatch(
    'ws-1',
    [makeSession({ sessionId: 'ok-1', title: 'hello' })],
    false,
  )
  const genBefore = db.getWorkspaceGenerations(['ws-1'])['ws-1']
  assert.equal(genBefore, 1)

  db.raw.exec(
    "CREATE TRIGGER fail_bad BEFORE INSERT ON indexed_sessions WHEN NEW.session_id = 'boom' BEGIN SELECT RAISE(ABORT, 'forced failure'); END",
  )
  assert.throws(() => {
    db.writeSessionsBatch(
      'ws-1',
      [
        makeSession({ sessionId: 'ok-2', title: 'should rollback' }),
        makeSession({ sessionId: 'boom', title: 'kaboom' }),
      ],
      false,
    )
  })

  assert.equal(db.getWorkspaceGenerations(['ws-1'])['ws-1'], genBefore)
  assert.equal(db.getIndexedSession('ok-2'), null)
  db.close()
})
