import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionPersistenceSnapshot } from '@deepseek-ai/dsh-session-persistence'
import {
  AttachmentCleanupService,
  OldGenerationService,
  PluginTaskHub,
  TaskNotFoundError,
  UpgradeService,
  createSearchTaskProvider,
  type IndexTaskSnapshot,
  type IndexWorkerStatus,
  type WorkspaceSearchController,
  WORKSPACE_SEARCH_ENGINE_TAG,
} from '../src/index.ts'

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

test('PluginTaskHub: read locks run concurrently, write locks serialize FIFO, and queued tasks cancel cleanly', async () => {
  const hub = new PluginTaskHub()
  const events: string[] = []
  const r1Gate = deferred<void>()
  const r2Gate = deferred<void>()
  const w1Gate = deferred<void>()
  const r3Gate = deferred<void>()
  const w2Gate = deferred<void>()

  const r1 = hub.submit({
    domain: 'attachments',
    kind: 'attachments_scan',
    title: 'r1',
    locks: [{ resource: 'fs:sessions', mode: 'read' }],
    run: async () => {
      events.push('r1:start')
      await r1Gate.promise
      events.push('r1:end')
    },
  })
  const r2 = hub.submit({
    domain: 'oldGenerations',
    kind: 'oldgen_scan',
    title: 'r2',
    locks: [{ resource: 'fs:sessions', mode: 'read' }],
    run: async () => {
      events.push('r2:start')
      await r2Gate.promise
      events.push('r2:end')
    },
  })

  // Both read tasks run concurrently.
  assert.deepEqual(events, ['r1:start', 'r2:start'])
  assert.equal(hub.getStatus().activeTasks.length, 2)

  // Write task queues behind readers.
  const w1 = hub.submit({
    domain: 'upgrade',
    kind: 'upgrade_run',
    title: 'w1',
    locks: [{ resource: 'fs:sessions', mode: 'write' }],
    run: async () => {
      events.push('w1:start')
      await w1Gate.promise
      events.push('w1:end')
    },
  })
  assert.equal(w1.task.phase, 'queued')

  // Later read task queues behind w1 (FIFO fairness, no writer starvation).
  const r3 = hub.submit({
    domain: 'oldGenerations',
    kind: 'oldgen_scan',
    title: 'r3',
    locks: [{ resource: 'fs:sessions', mode: 'read' }],
    run: async () => {
      events.push('r3:start')
      await r3Gate.promise
      events.push('r3:end')
    },
  })
  assert.equal(r3.task.phase, 'queued')

  // Independent resource task runs immediately without waiting on fs:sessions.
  const indep = hub.submit({
    domain: 'attachments',
    kind: 'attachments_clean',
    title: 'indep',
    locks: [{ resource: 'fs:attachments', mode: 'write' }],
    run: async () => {
      events.push('indep:start')
    },
  })
  assert.equal(indep.task.phase, 'running')
  await indep.promise

  // Cancel a queued write task (w2) directly while still queued.
  const w2 = hub.submit({
    domain: 'archiveDelete',
    kind: 'archive_delete',
    title: 'w2',
    locks: [{ resource: 'fs:sessions', mode: 'write' }],
    run: async () => {
      events.push('w2:start')
      await w2Gate.promise
    },
  })
  w2.promise.catch(() => {})
  assert.equal(w2.task.phase, 'queued')
  const cancelRes = await hub.cancelTask(w2.task.taskId)
  assert.equal(cancelRes.cancelled, true)
  assert.equal(cancelRes.task?.phase, 'cancelled')
  await assert.rejects(w2.promise, /cancel/i)

  // Finish r1 and r2 → w1 starts next.
  r1Gate.resolve()
  r2Gate.resolve()
  await Promise.all([r1.promise, r2.promise])
  await flushMicrotasks()
  assert.ok(events.includes('w1:start'))
  assert.ok(!events.includes('r3:start'))

  // Finish w1 → r3 starts, w2 never ran.
  w1Gate.resolve()
  await w1.promise
  await flushMicrotasks()
  assert.ok(events.includes('r3:start'))
  assert.ok(!events.includes('w2:start'))

  r3Gate.resolve()
  await r3.promise
  await hub.dispose()
})

test('PluginTaskHub: dedupeKey reuses in-flight task without duplicating execution', async () => {
  const hub = new PluginTaskHub()
  const gate = deferred<number>()
  let runs = 0
  const first = hub.submit({
    domain: 'attachments',
    kind: 'attachments_scan',
    title: 'scan',
    dedupeKey: 'attachments:scan',
    run: async () => {
      runs += 1
      return await gate.promise
    },
  })
  const second = hub.submit({
    domain: 'attachments',
    kind: 'attachments_scan',
    title: 'scan',
    dedupeKey: 'attachments:scan',
    run: async () => {
      runs += 1
      return 999
    },
  })
  assert.equal(first.reused, false)
  assert.equal(second.reused, true)
  assert.equal(second.task.taskId, first.task.taskId)
  assert.equal(runs, 1)
  gate.resolve(42)
  assert.equal(await first.promise, 42)
  assert.equal(await second.promise, 42)
  await hub.dispose()
})

test('PluginTaskHub: aggregates external search worker tasks, degraded alerts, cancel routing, and retryWorker', async () => {
  const hub = new PluginTaskHub()
  const activeSearchTask: IndexTaskSnapshot = {
    taskId: 'search-task-1',
    kind: 'workspace_rebuild',
    phase: 'indexing',
    workspaceId: 'ws-1',
    workspaceTitle: 'My Repo',
    sessionId: null,
    progressCompleted: 3,
    progressTotal: 10,
    failedCount: 0,
    cancellable: true,
    reason: 'manual',
    error: null,
    createdAt: 100,
    startedAt: 110,
    updatedAt: 120,
    finishedAt: null,
  }
  const workerStatus: IndexWorkerStatus = {
    workerState: 'degraded',
    restartCount: 3,
    activeTask: activeSearchTask,
    queuedTasks: [],
    recentTasks: [],
    dbStats: {
      dbPath: '/tmp/search.db',
      dbSizeBytes: 1024,
      logicalIndexBytes: 512,
      reclaimableBytes: 128,
      pageCount: 1,
      freelistPages: 0,
      pageSize: 4096,
      schemaVersion: '1',
      tokenizerVersion: 'v1',
      lastOptimizeAt: null,
      lastVacuumAt: null,
    },
    lastError: 'worker crashed',
  }
  const cancelledIds: string[] = []
  let retried = 0
  const controller = {
    [WORKSPACE_SEARCH_ENGINE_TAG]: true as const,
    getWorkerStatus: () => workerStatus,
    async cancelTask(taskId: string) {
      cancelledIds.push(taskId)
      if (taskId !== activeSearchTask.taskId)
        throw new TaskNotFoundError(taskId)
      return { ...activeSearchTask, phase: 'cancelled' as const }
    },
    async retryWorker() {
      retried += 1
      workerStatus.workerState = 'ready'
      workerStatus.lastError = null
      return workerStatus
    },
  } as unknown as WorkspaceSearchController

  hub.registerExternalProvider(
    createSearchTaskProvider({} as Context, {
      resolveController: () => controller,
    }),
  )

  const localGate = deferred<void>()
  const localTask = hub.submit({
    domain: 'upgrade',
    kind: 'upgrade_run',
    title: 'upgrade',
    run: async () => {
      await localGate.promise
    },
  })

  const status = hub.getStatus()
  assert.equal(status.activeTasks.length, 2)
  // Higher-priority domain (upgrade) comes before searchIndex.
  assert.equal(status.activeTasks[0]?.domain, 'upgrade')
  assert.equal(status.activeTasks[1]?.domain, 'searchIndex')
  assert.equal(status.activeTasks[1]?.kind, 'search_rebuild')
  assert.equal(status.alerts.length, 1)
  assert.equal(status.alerts[0]?.severity, 'error')
  assert.equal(status.alerts[0]?.retryable, true)
  assert.equal(status.searchDbStats?.reclaimableBytes, 128)

  // Cancel routes strictly to search provider.
  const cancelRes = await hub.cancelTask('search-task-1')
  assert.equal(cancelRes.cancelled, true)
  assert.deepEqual(cancelledIds, ['search-task-1'])

  // Unknown taskId throws TaskNotFoundError.
  await assert.rejects(hub.cancelTask('no-such-task'), TaskNotFoundError)

  // Retry worker clears degraded alert.
  const afterRetry = await hub.retryWorker()
  assert.equal(retried, 1)
  assert.equal(afterRetry.alerts.length, 0)

  localGate.resolve()
  await localTask.promise
  await hub.dispose()
})

test('AttachmentCleanupService: background scan reports stages, caches, cancels, and clean invalidates cache', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'dsm-hub-attach-'))
  try {
    const attachRoot = join(tempRoot, 'attachments')
    const hash = 'a'.repeat(64)
    const objDir = join(attachRoot, 'objects', hash.slice(0, 2))
    await mkdir(objDir, { recursive: true })
    const objPath = join(objDir, hash)
    await writeFile(
      objPath,
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    )
    const oldTime = new Date(Date.now() - 120 * 60_000)
    await utimes(objPath, oldTime, oldTime)

    const ctx = {
      sessionPersistence: { list: async () => [] },
      sessions: { list: () => [] },
      get(name: string) {
        return (ctx as unknown as Record<string, unknown>)[name]
      },
    } as unknown as Context

    const hub = new PluginTaskHub()
    const service = new AttachmentCleanupService(ctx, {
      rootOverride: attachRoot,
      taskHub: hub,
    })

    const stages: string[] = []
    const scanResult = await service.scanAttachments({
      graceMinutes: 60,
      onProgress: (patch) => {
        if (patch.stage && stages.at(-1) !== patch.stage)
          stages.push(patch.stage)
      },
    })
    assert.equal(scanResult.unreferencedCount, 1)
    assert.deepEqual(stages, ['enumerating', 'scanning_refs', 'classifying'])

    // Cache hit matches graceMinutes and misses mismatched graceMinutes.
    const hit = service.getCachedScan(60)
    assert.equal(hit?.fromCache, true)
    assert.equal(hit?.unreferencedCount, 1)
    assert.equal(service.getCachedScan(30), null)

    // Background scan deduplicates.
    const bg1 = service.startBackgroundScan(hub, { graceMinutes: 60 })
    const bg2 = service.startBackgroundScan(hub, { graceMinutes: 60 })
    assert.equal(bg1.reused, false)
    assert.equal(bg2.reused, true)
    assert.equal(bg1.task.taskId, bg2.task.taskId)
    // Wait for completion.
    for (let i = 0; i < 40; i += 1) {
      if (hub.getStatus().activeTasks.length === 0) break
      await new Promise((r) => setTimeout(r, 10))
    }
    const finishedScan = hub.getTask(bg1.task.taskId)
    assert.equal(finishedScan?.phase, 'completed')
    assert.equal(finishedScan?.summary?.unreferencedCount, 1)

    // Cleaning invalidates the scan cache.
    const cleaned = await service.cleanAttachments({
      attachmentIds: [`sha256:${hash}`],
      graceMinutes: 60,
    })
    assert.equal(cleaned.deletedIds.length, 1)
    assert.equal(service.getCachedScan(60), null)

    await hub.dispose()
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test('OldGenerationService: background scan caches and clean invalidates cache', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'dsm-hub-oldgen-'))
  try {
    const sessionDir = join(tempRoot, 'sessions', 's1')
    await mkdir(sessionDir, { recursive: true })
    const currentPath = join(sessionDir, 'session.v4.jsonl')
    const oldPath = join(sessionDir, 'session.v3.jsonl')
    await writeFile(currentPath, '{}\n')
    await writeFile(oldPath, '{}\n')
    const snap = {
      header: { id: 's1', version: 4, createdAt: 1 },
      formatStatus: 'current',
      location: { kind: 'jsonl', path: currentPath },
      sizeBytes: 3,
    } as unknown as SessionPersistenceSnapshot
    const ctx = {
      sessionPersistence: {
        list: async () => [snap],
        stat: async () => snap,
      },
      sessions: { get: () => undefined },
      sessionProjections: { get: () => undefined },
      get(name: string) {
        return (ctx as unknown as Record<string, unknown>)[name]
      },
    } as unknown as Context

    const hub = new PluginTaskHub()
    const service = new OldGenerationService(ctx, { taskHub: hub })
    assert.equal(service.getCachedScan(), null)
    const started = service.startBackgroundScan(hub)
    assert.equal(started.task.kind, 'oldgen_scan')
    for (let i = 0; i < 40; i += 1) {
      if (hub.getStatus().activeTasks.length === 0) break
      await new Promise((r) => setTimeout(r, 10))
    }
    const cached = service.getCachedScan()
    assert.equal(cached?.fromCache, true)
    assert.equal(cached?.totalFiles, 1)

    const cleaned = await service.cleanOldGenerations({ sessionIds: ['s1'] })
    assert.equal(cleaned.deletedFiles, 1)
    assert.equal(service.getCachedScan(), null)
    await hub.dispose()
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test('UpgradeService: cancelling via PluginTaskHub aborts running upgrade and triggers cache invalidation', async () => {
  const hub = new PluginTaskHub()
  const secondGate = deferred<void>()
  const secondStarted = deferred<void>()
  let openCount = 0
  let completedHookCalls = 0
  const snaps = ['s1', 's2'].map((id) => ({
    header: { id, version: 4, createdAt: 1 },
    formatStatus: 'migration-required',
    location: { kind: 'jsonl', path: `/tmp/${id}/session.v3.jsonl` },
    sizeBytes: 10,
  })) as unknown as SessionPersistenceSnapshot[]
  const byId = new Map(snaps.map((s) => [String(s.header.id), s]))

  const ctx = {
    sessionPersistence: {
      list: async () => snaps,
      stat: async (id: string) => byId.get(String(id)),
      open: async (id: string) => {
        openCount += 1
        if (openCount === 2) {
          secondStarted.resolve()
          await secondGate.promise
        }
        const s = byId.get(String(id))!
        ;(s as { formatStatus: string }).formatStatus = 'current'
        return { close: async () => {} }
      },
    },
    sessions: { get: () => undefined },
    sessionProjections: { get: () => undefined },
    get(name: string) {
      return (ctx as unknown as Record<string, unknown>)[name]
    },
  } as unknown as Context

  const upgrade = new UpgradeService(ctx, {
    taskHub: hub,
    onCompleted: () => {
      completedHookCalls += 1
    },
  })
  const job = await upgrade.startUpgrade()
  assert.equal(job.status, 'running')

  // Wait until the first session succeeded and the second is in-flight.
  await secondStarted.promise
  const active = hub
    .getStatus()
    .activeTasks.find((t) => t.kind === 'upgrade_run')
  assert.ok(active)
  const cancelPromise = hub.cancelTask(active.taskId)
  secondGate.resolve()
  const cancelRes = await cancelPromise
  assert.equal(cancelRes.cancelled, true)
  assert.equal(cancelRes.task?.phase, 'cancelled')
  assert.equal(upgrade.getJob().status, 'cancelled')
  assert.equal(upgrade.getJob().succeeded, 1)
  assert.equal(completedHookCalls, 1)

  await upgrade.dispose()
  await hub.dispose()
})
