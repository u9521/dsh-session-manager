import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import type { RawSessionExtractInput } from '../src/server/query/extractor.ts'
import { parseSearchQuery } from '../src/server/query/tokenizer.ts'
import {
  QueryWorkerClient,
  WorkerRpcError,
} from '../src/server/query/worker-client.ts'
import type { WorkerEvent } from '../src/server/query/worker-protocol.ts'

function makeSession(
  sessionId: string,
  workspaceId: string,
  title: string,
  body: string,
): RawSessionExtractInput {
  return {
    sessionId,
    workspaceId,
    cwd: '/tmp/ws',
    title,
    origin: null,
    parentSession: null,
    createdAt: Date.now(),
    isSeeded: false,
    delegationDepth: null,
    agentPreset: null,
    version: 4,
    revision: 'rev-1',
    live: false,
    persisted: true,
    events: [
      {
        seq: 1,
        type: 'user/message',
        time: Date.now(),
        turn: 1,
        text: body,
      },
    ],
  }
}

test('QueryWorkerClient runs writes, priority queries, cancellation, and compact on real worker_threads', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsm-worker-test-'))
  const dbPath = join(dir, 'search.db')
  const events: WorkerEvent[] = []
  const client = new QueryWorkerClient({
    workerUrl: new URL('../src/server/query/worker.ts', import.meta.url),
  })
  const unsubscribe = client.onEvent((ev) => events.push(ev))

  try {
    const initRes = await client.init({ dbPath })
    assert.equal(initRes.schemaVersion, '1')
    assert.equal(client.workerState, 'ready')
    assert.ok(events.some((e) => e.type === 'ready'))

    await client.writeSessionsBatch({
      taskId: 't-seed',
      workspaceId: 'ws-1',
      sessions: [
        makeSession(
          's-1',
          'ws-1',
          'Alpha 搜索优化',
          '数据库中存在大量空闲页需要回收',
        ),
      ],
      includeToolResult: false,
    })

    const batch1 = client.writeSessionsBatch({
      taskId: 't-batch-1',
      workspaceId: 'ws-1',
      sessions: [
        makeSession(
          's-2',
          'ws-1',
          'Beta 并发写入',
          Array.from({ length: 1500 }, (_, i) => `b1_${i}`).join(' '),
        ),
      ],
      includeToolResult: false,
    })
    const cancelledBatch = client.writeSessionsBatch({
      taskId: 't-cancel-me',
      workspaceId: 'ws-1',
      sessions: [
        makeSession('s-cancelled', 'ws-1', 'Never Indexed', 'cancelled body'),
      ],
      includeToolResult: false,
    })
    const cancelledErrorPromise = cancelledBatch.then(
      () => null,
      (error: unknown) => error,
    )
    const cancelAck = client.cancelTask('t-cancel-me')
    const queryPromise = client.queryCandidates({
      ftsMatch: parseSearchQuery('Alpha').ftsMatch,
      columns: ['title_tokens', 'message_tokens'],
      workspaceIds: ['ws-1'],
      origins: [],
      limit: 10,
    })

    const [b1Res, cancelRes, qHits, cancelledError] = await Promise.all([
      batch1,
      cancelAck,
      queryPromise,
      cancelledErrorPromise,
    ])
    assert.equal(b1Res.writtenCount, 1)
    assert.equal(cancelRes.cancelled, true)
    assert.deepEqual(
      qHits.map((h) => h.sessionId),
      ['s-1'],
    )
    assert.ok(
      cancelledError instanceof WorkerRpcError &&
        cancelledError.code === 'TASK_CANCELLED',
    )
    assert.equal(await client.getIndexedSession('s-cancelled'), null)

    await client.deleteSessions({ sessionIds: ['s-2'] })
    const compactRes = await client.compact({
      taskId: 't-compact',
      forceFullVacuum: true,
    })
    assert.equal(compactRes.mode, 'vacuum')
    assert.ok(
      events.some(
        (e) =>
          e.type === 'progress' &&
          e.taskId === 't-compact' &&
          e.phase === 'completed',
      ),
    )
    assert.ok(events.some((e) => e.type === 'dbStatsChanged'))
  } finally {
    unsubscribe()
    await client.close()
    assert.equal(client.workerState, 'stopped')
    rmSync(dir, { recursive: true, force: true })
  }
})

test('built lib/query-worker.js runs cleanly in :memory: mode when present', async () => {
  const builtUrl = new URL('../lib/query-worker.js', import.meta.url)
  if (!existsSync(builtUrl)) return

  const client = new QueryWorkerClient({ workerUrl: builtUrl })
  try {
    const initRes = await client.init({ dbPath: ':memory:' })
    assert.equal(initRes.schemaVersion, '1')
    await client.writeSessionsBatch({
      workspaceId: 'ws-mem',
      sessions: [makeSession('m-1', 'ws-mem', 'Memory Title', 'hello world')],
      includeToolResult: false,
    })
    const hits = await client.queryCandidates({
      ftsMatch: parseSearchQuery('Memory').ftsMatch,
      columns: ['title_tokens'],
      workspaceIds: ['ws-mem'],
      origins: [],
      limit: 5,
    })
    assert.deepEqual(
      hits.map((h) => h.sessionId),
      ['m-1'],
    )
  } finally {
    await client.close()
  }
})

test('QueryWorkerClient applies backoff restarts, enters degraded state, and recovers via retryRestart()', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsm-worker-crash-'))
  const flagFile = join(dir, 'healthy.flag')
  const scriptFile = join(dir, 'flaky-worker.mjs')
  writeFileSync(
    scriptFile,
    [
      "import { existsSync } from 'node:fs'",
      "import { parentPort } from 'node:worker_threads'",
      'const flag = ' + JSON.stringify(flagFile),
      "parentPort.on('message', (msg) => {",
      "  if (msg.type === 'shutdown') {",
      "    parentPort.postMessage({ kind: 'response', response: { id: msg.id, ok: true, data: { closed: true } } })",
      '    parentPort.close()',
      '    return',
      '  }',
      '  if (!existsSync(flag)) { process.exit(1) }',
      "  parentPort.postMessage({ kind: 'response', response: { id: msg.id, ok: true, data: { schemaVersion: '1', rebuilt: false, reclaimedBytesOnRebuild: 0, dbStats: { dbPath: null, dbSizeBytes: 0, logicalIndexBytes: 0, reclaimableBytes: 0, pageCount: 0, freelistPages: 0, pageSize: 0, schemaVersion: '1', tokenizerVersion: 'zh-v1-unicode61', lastOptimizeAt: null, lastVacuumAt: null, deletedSinceOptimize: 0 } } } })",
      '})',
    ].join('\n'),
  )

  const states: string[] = []
  const client = new QueryWorkerClient({
    workerUrl: pathToFileURL(scriptFile),
    restartDelaysMs: [10, 10],
    onStateChange: (state) => states.push(state),
  })

  try {
    await assert.rejects(
      client.init({ dbPath: ':memory:' }),
      (error: unknown) =>
        error instanceof WorkerRpcError && error.code === 'WORKER_CRASHED',
    )
    const deadline = Date.now() + 2000
    while (client.workerState !== 'degraded' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.equal(client.workerState, 'degraded')
    assert.ok(states.includes('restarting'))
    assert.ok(client.totalRestarts >= 2)

    writeFileSync(flagFile, 'ok')
    const recovered = await client.retryRestart()
    assert.equal(recovered.schemaVersion, '1')
    assert.equal(client.workerState, 'ready')
    assert.equal(client.failureCount, 0)
  } finally {
    await client.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
