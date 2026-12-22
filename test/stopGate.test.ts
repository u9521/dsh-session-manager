import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { checkStopGate } from '../src/server/core/stop-gate.ts'
import type { AgentDisposeTracker } from '../src/server/core/agent-tracker.ts'
import type { SessionOrigin, StopGateBlocker } from '../src/types.ts'

interface Activity {
  kind: string
  items?: Array<{ id: string; label?: string }>
}

interface MockOptions {
  agents?: { get: (id: SessionId) => unknown }
  jobs?: { list: (id: SessionId) => unknown[] }
  terminalController?: { list: (id: SessionId) => unknown[] }
  subagents?: {
    listDescendants: (id: SessionId, signal?: AbortSignal) => Promise<unknown[]>
  }
  sessions?: { get: (id: SessionId) => unknown }
  waterfall?: (
    name: string,
    request: { sessionId: SessionId },
    next: () => Promise<readonly Activity[]>,
  ) => Promise<readonly Activity[]>
}

function makeCtx(options: MockOptions): Context {
  const services: Record<string, unknown> = {
    agents: options.agents,
    jobs: options.jobs,
    terminalController: options.terminalController,
    subagents: options.subagents,
    sessions: options.sessions,
  }
  const ctx: Record<string, unknown> = {
    get(name: string) {
      return services[name]
    },
  }
  if (options.waterfall !== undefined) ctx.waterfall = options.waterfall
  return ctx as unknown as Context
}

function kinds(blockers: readonly StopGateBlocker[]): string[] {
  return blockers.map((blocker) => blocker.kind)
}

test('detects running agents, owned running jobs, and running terminals via state', async () => {
  const agent = {
    id: SessionId('s1'),
    status: 'running',
    session: { header: { origin: 'side' } },
  }
  const ctx = makeCtx({
    agents: {
      get: (id) => (String(id) === 's1' ? agent : undefined),
    },
    jobs: {
      list: (id) => {
        if (String(id) !== 's1') return []
        return [
          { id: 'job-a', owner: 's1', status: 'running', label: 'Run tests' },
          { id: 'job-b', owner: 'other', status: 'running', label: 'Other' },
          { id: 'job-c', owner: 's1', status: 'stopping', label: 'Stopping' },
          { id: 'job-d', owner: 's1', status: 'completed', label: 'Done' },
          { id: 'job-e', owner: 's1', status: 'killed', label: 'Killed' },
        ]
      },
    },
    terminalController: {
      list: (id) => {
        if (String(id) !== 's1') return []
        return [
          { id: 'term-1', title: 'Shell', state: 'running' },
          { id: 'term-2', title: 'Old', state: 'exited' },
          { id: 'term-3', title: 'Bad', state: 'failed' },
          {
            id: 'term-4',
            title: 'State wins',
            status: 'exited',
            state: 'running',
          },
          {
            id: 'term-5',
            title: 'Status ignored',
            status: 'running',
            state: 'exited',
          },
        ]
      },
    },
    sessions: {
      get: (id) => (String(id) === 's1' ? { id: SessionId('s1') } : undefined),
    },
  })
  const result = await checkStopGate(ctx, {
    sessionIds: ['s1'],
    resolveTitle: () => 'Session One',
  })
  assert.deepEqual(kinds(result.blockers), [
    'agent_running',
    'job_running',
    'job_running',
    'terminal_running',
    'terminal_running',
  ])
  assert.deepEqual(
    result.blockers
      .filter((blocker) => blocker.kind === 'job_running')
      .map((blocker) => blocker.itemId),
    ['job-a', 'job-c'],
  )
  assert.deepEqual(
    result.blockers
      .filter((blocker) => blocker.kind === 'terminal_running')
      .map((blocker) => blocker.itemId),
    ['term-1', 'term-4'],
  )
  assert.equal(result.blockers[0].sessionTitle, 'Session One')
  assert.equal(
    result.blockers.some(
      (blocker) => blocker.kind === 'untracked_live_session',
    ),
    false,
  )
  assert.deepEqual(result.idleLiveSessions, [])
})

test('reports session_activity and honors ignoreScheduleActivity', async () => {
  const activities: Activity[] = [
    { kind: 'turn' },
    {
      kind: 'subagent',
      items: [{ id: 'sub-1', label: 'Helper' }, { id: 'sub-2' }],
    },
    { kind: 'schedule', items: [{ id: 'sched-1', label: 'Reminder' }] },
    { kind: 'custom', items: [{ id: 'custom-1', label: 'Custom' }] },
  ]
  const ctx = makeCtx({
    waterfall: async () => activities,
  })
  const all = await checkStopGate(ctx, { sessionIds: ['s1'] })
  assert.equal(all.blockers.length, 5)
  assert.deepEqual(
    all.blockers.map((blocker) => blocker.activityKind),
    ['turn', 'subagent', 'subagent', 'schedule', 'custom'],
  )
  assert.equal(all.blockers[0].itemId, undefined)
  assert.equal(all.blockers[3].itemId, 'sched-1')
  assert.equal(all.blockers[3].label, 'Reminder')

  const ignored = await checkStopGate(ctx, {
    sessionIds: ['s1'],
    ignoreScheduleActivity: true,
  })
  assert.equal(ignored.blockers.length, 4)
  assert.equal(
    ignored.blockers.some((blocker) => blocker.activityKind === 'schedule'),
    false,
  )
})

test('deduplicates turn and job activity against direct agent/job blockers', async () => {
  const ctx = makeCtx({
    agents: {
      get: (id) =>
        String(id) === 's1'
          ? { id, status: 'running', session: { header: {} } }
          : undefined,
    },
    jobs: {
      list: (id) =>
        String(id) === 's1'
          ? [{ id: 'job-1', owner: 's1', status: 'running', label: 'Job 1' }]
          : [],
    },
    waterfall: async () => [
      { kind: 'turn' },
      { kind: 'job', items: [{ id: 'job-1', label: 'Job 1' }] },
      { kind: 'job', items: [{ id: 'job-2', label: 'Job 2' }] },
    ],
  })
  const result = await checkStopGate(ctx, { sessionIds: ['s1'] })
  assert.deepEqual(kinds(result.blockers), [
    'agent_running',
    'job_running',
    'session_activity',
  ])
  assert.equal(result.blockers[2].activityKind, 'job')
  assert.equal(result.blockers[2].itemId, 'job-2')
})

test('identifies idle live sessions, deduplicates ids, and reports untracked live sessions', async () => {
  const tracker = {
    has: (id: string) => id === 'live-1',
  } as unknown as AgentDisposeTracker
  const ctx = makeCtx({
    agents: {
      get: (id) =>
        String(id) === 'live-2'
          ? {
              id,
              status: 'idle',
              session: { header: { origin: 'rewind' } },
            }
          : undefined,
    },
    sessions: {
      get: (id) =>
        ['live-1', 'live-2'].includes(String(id)) ? { id } : undefined,
    },
  })
  const result = await checkStopGate(ctx, {
    sessionIds: ['live-1', 'live-1', 'live-2'],
    tracker,
    resolveTitle: (id) => (id === 'live-1' ? 'Live One' : 'Live Two'),
    resolveOrigin: (id): SessionOrigin | null =>
      id === 'live-1' ? 'side' : null,
  })
  assert.deepEqual(result.idleLiveSessions, [
    { sessionId: 'live-1', title: 'Live One', origin: 'side' },
  ])
  assert.equal(result.blockers.length, 1)
  assert.equal(result.blockers[0].sessionId, 'live-2')
  assert.equal(result.blockers[0].kind, 'untracked_live_session')
  assert.match(result.blockers[0].detail, /dsh web/)
})

test('includeSubagentCatalogRoots adds only child entries and ignores catalog failures', async () => {
  const calls: string[] = []
  const ctx = makeCtx({
    agents: {
      get: (id) =>
        String(id) === 'child-1'
          ? { id, status: 'running', session: { header: {} } }
          : undefined,
    },
    subagents: {
      async listDescendants(id) {
        calls.push(String(id))
        return [
          { kind: 'child', id: SessionId('child-1') },
          { kind: 'diagnostic', id: SessionId('diag-1') },
        ]
      },
    },
  })
  const result = await checkStopGate(ctx, {
    sessionIds: ['root'],
    includeSubagentCatalogRoots: ['root'],
  })
  assert.deepEqual(calls, ['root'])
  assert.deepEqual(kinds(result.blockers), ['agent_running'])
  assert.equal(result.blockers[0].sessionId, 'child-1')

  const failingCtx = makeCtx({
    subagents: {
      async listDescendants() {
        throw new Error('catalog unavailable')
      },
    },
  })
  const failed = await checkStopGate(failingCtx, {
    sessionIds: ['root'],
    includeSubagentCatalogRoots: ['root'],
  })
  assert.deepEqual(failed.blockers, [])
})
