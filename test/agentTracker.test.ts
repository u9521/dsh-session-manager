import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import { symbols } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { AgentDisposeTracker } from '../src/server/core/agent-tracker.ts'
import type { SessionOrigin } from '../src/types.ts'

interface FakeAgent {
  id: SessionId
  status: string
  session: { header: { origin?: SessionOrigin } }
}

function makeAgent(
  id: string,
  origin?: SessionOrigin,
  status = 'idle',
): FakeAgent {
  return {
    id: SessionId(id),
    status,
    session: { header: origin === undefined ? {} : { origin } },
  }
}

interface MockCtxOptions {
  services: Record<string, unknown>
  on?: (name: string, listener: (event: unknown) => void) => () => void
}

function makeCtx(options: MockCtxOptions): {
  ctx: Context
  disposers: Array<() => unknown>
  listeners: Map<string, (event: unknown) => void>
} {
  const disposers: Array<() => unknown> = []
  const listeners = new Map<string, (event: unknown) => void>()
  const ctx = {
    get(name: string) {
      return options.services[name]
    },
    effect(execute: () => unknown) {
      const disposer = execute()
      if (typeof disposer === 'function') {
        disposers.push(disposer as () => unknown)
      }
      return async () => {}
    },
    on(name: string, listener: (event: unknown) => void) {
      listeners.set(name, listener)
      if (options.on !== undefined) return options.on(name, listener)
      return () => {
        listeners.delete(name)
      }
    },
  } as unknown as Context
  return { ctx, disposers, listeners }
}

interface HandleOptions {
  id: string
  origin?: SessionOrigin
}

interface RawHandle {
  agent: FakeAgent
  dispose: () => Promise<void>
}

interface RawRegistry {
  calls: string[]
  create: (this: RawRegistry, options: HandleOptions) => Promise<RawHandle>
  resume: (this: RawRegistry, options: HandleOptions) => Promise<RawHandle>
  createFromData: (
    this: RawRegistry,
    options: HandleOptions,
  ) => Promise<RawHandle>
  get: (id: SessionId) => FakeAgent | undefined
}

function makeRegistry() {
  const disposed: string[] = []
  const liveAgents = new Map<string, FakeAgent>()
  const liveSessions = new Map<string, { id: SessionId }>()
  const seenThis: unknown[] = []
  const makeHandle = (options: HandleOptions) => {
    const agent = makeAgent(options.id, options.origin)
    liveAgents.set(options.id, agent)
    liveSessions.set(options.id, { id: SessionId(options.id) })
    return {
      agent,
      dispose: async () => {
        disposed.push(options.id)
        liveAgents.delete(options.id)
        liveSessions.delete(options.id)
      },
    }
  }
  const raw: RawRegistry = {
    calls: [] as string[],
    create: async function (this: RawRegistry, options: HandleOptions) {
      seenThis.push(this)
      this.calls.push('create:' + options.id)
      return makeHandle(options)
    },
    resume: async function (this: RawRegistry, options: HandleOptions) {
      seenThis.push(this)
      this.calls.push('resume:' + options.id)
      return makeHandle(options)
    },
    createFromData: async function (this: RawRegistry, options: HandleOptions) {
      seenThis.push(this)
      this.calls.push('createFromData:' + options.id)
      return makeHandle(options)
    },
    get(id: SessionId) {
      return liveAgents.get(String(id))
    },
  }
  return {
    raw,
    disposed,
    liveAgents,
    liveSessions,
    getLastThis: () => seenThis[seenThis.length - 1],
  }
}

test('wraps create/resume/createFromData and preserves this without symbols.original', async () => {
  const registry = makeRegistry()
  const { ctx } = makeCtx({ services: { agents: registry.raw } })
  const tracker = new AgentDisposeTracker()
  tracker.install(ctx)

  assert.equal(tracker.size, 0)
  const created = await registry.raw.create({ id: 'a' })
  assert.equal(registry.getLastThis(), registry.raw)
  assert.equal(String(created.agent.id), 'a')
  assert.equal(tracker.has('a'), true)
  assert.equal(tracker.size, 1)

  await registry.raw.resume({ id: 'b' })
  await registry.raw.createFromData({ id: 'c' })
  assert.deepEqual(registry.raw.calls, [
    'create:a',
    'resume:b',
    'createFromData:c',
  ])
  assert.equal(tracker.size, 3)
  assert.ok(tracker.get('a') !== undefined)
})

test('uses symbols.original and forwards the caller receiver through the Cordis proxy', async () => {
  const registry = makeRegistry()
  const proxy = new Proxy(registry.raw, {
    get(target, prop, receiver) {
      if (prop === symbols.original) return target
      return Reflect.get(target, prop, receiver)
    },
  })
  const { ctx } = makeCtx({ services: { agents: proxy } })
  const tracker = new AgentDisposeTracker()
  tracker.install(ctx)

  // The wrapper must be installed on the underlying registry, not the proxy.
  assert.notEqual(
    registry.raw.create,
    Object.getPrototypeOf(registry.raw).create,
  )
  const handle = await proxy.create({ id: 'proxied' })
  assert.equal(String(handle.agent.id), 'proxied')
  assert.equal(registry.getLastThis(), proxy)
  assert.equal(tracker.has('proxied'), true)
  assert.equal(tracker.size, 1)
})

test('agent/disposed removes the tracked dispose capability', async () => {
  const registry = makeRegistry()
  const { ctx, listeners } = makeCtx({ services: { agents: registry.raw } })
  const tracker = new AgentDisposeTracker()
  tracker.install(ctx)
  await registry.raw.create({ id: 'disposed-later' })
  assert.equal(tracker.has('disposed-later'), true)
  const listener = listeners.get('agent/disposed')
  assert.ok(listener, 'agent/disposed listener must be registered')
  listener({ agent: { id: SessionId('disposed-later') } })
  assert.equal(tracker.has('disposed-later'), false)
  assert.equal(tracker.size, 0)
})

test('uninstall restores own descriptors, deletes prototype wrappers, and never auto-disposes', async () => {
  const registry = makeRegistry()
  const ownDescriptor = Object.getOwnPropertyDescriptor(registry.raw, 'create')
  const originalCreate = registry.raw.create
  let offCalls = 0
  const { ctx, disposers, listeners } = makeCtx({
    services: { agents: registry.raw },
    on() {
      return () => {
        offCalls += 1
      }
    },
  })
  const tracker = new AgentDisposeTracker()
  tracker.install(ctx)
  await registry.raw.create({ id: 'tracked' })
  assert.equal(tracker.size, 1)
  assert.notEqual(registry.raw.create, originalCreate)

  const cleanup = disposers[0]
  assert.ok(cleanup)
  await cleanup()
  assert.equal(registry.raw.create, originalCreate)
  assert.deepEqual(
    Object.getOwnPropertyDescriptor(registry.raw, 'create'),
    ownDescriptor,
  )
  assert.equal(tracker.size, 0)
  assert.deepEqual(registry.disposed, [])
  assert.equal(offCalls, 1)
  assert.equal(listeners.has('agent/disposed'), true)

  // Prototype methods were not own properties, so uninstall deletes the wrapper.
  class PrototypeRegistry {
    calls: string[] = []
    async create(options: HandleOptions) {
      this.calls.push('create:' + options.id)
      return { agent: makeAgent(options.id), dispose: async () => {} }
    }
    async resume() {
      return { agent: makeAgent('resume'), dispose: async () => {} }
    }
    async createFromData() {
      return { agent: makeAgent('from-data'), dispose: async () => {} }
    }
  }
  const prototypeRegistry = new PrototypeRegistry()
  const protoCreate = PrototypeRegistry.prototype.create
  const protoCtx = makeCtx({ services: { agents: prototypeRegistry } })
  const protoTracker = new AgentDisposeTracker()
  protoTracker.install(protoCtx.ctx)
  assert.equal(Object.hasOwn(prototypeRegistry, 'create'), true)
  await prototypeRegistry.create({ id: 'proto' })
  assert.equal(protoTracker.has('proto'), true)
  await protoCtx.disposers[0]()
  assert.equal(Object.hasOwn(prototypeRegistry, 'create'), false)
  assert.equal(prototypeRegistry.create, protoCreate)
  assert.equal(protoTracker.size, 0)
})

test('releaseIdleSessions drains non-subagent roots only, disposes leaf-to-root, and ignores UNAUTHORIZED', async () => {
  const registry = makeRegistry()
  const drainCalls: string[][] = []
  let drainFailure: unknown
  const subagents = {
    async drainDescendants(parents: readonly FakeAgent[]) {
      drainCalls.push(parents.map((parent) => String(parent.id)))
      if (drainFailure !== undefined) throw drainFailure
    },
  }
  const services: Record<string, unknown> = {
    agents: registry.raw,
    subagents,
    sessions: {
      get: (id: SessionId) => registry.liveSessions.get(String(id)),
    },
  }
  const { ctx } = makeCtx({ services })
  const tracker = new AgentDisposeTracker()
  tracker.install(ctx)
  await registry.raw.create({ id: 'sub', origin: 'subagent' })
  await registry.raw.create({ id: 'side', origin: 'side' })
  await registry.raw.create({ id: 'root' })

  const released = await tracker.releaseIdleSessions(ctx, [
    'sub',
    'side',
    'root',
  ])
  assert.deepEqual(released, ['sub', 'side', 'root'])
  assert.deepEqual(registry.disposed, ['sub', 'side', 'root'])
  assert.deepEqual(drainCalls, [['side'], ['root']])
  assert.equal(tracker.size, 0)

  // A UNAUTHORIZED drain error is swallowed so the remaining releases proceed.
  await registry.raw.create({ id: 'root2' })
  drainFailure = Object.assign(new Error('no owner'), { code: 'UNAUTHORIZED' })
  drainCalls.length = 0
  const released2 = await tracker.releaseIdleSessions(ctx, ['root2'])
  assert.deepEqual(released2, ['root2'])
  assert.deepEqual(drainCalls, [['root2']])

  // A critical drain failure propagates before anything is disposed.
  await registry.raw.create({ id: 'root3' })
  drainFailure = new Error('drain exploded')
  await assert.rejects(
    tracker.releaseIdleSessions(ctx, ['root3']),
    /drain exploded/,
  )
  assert.equal(registry.disposed.includes('root3'), false)
  assert.equal(tracker.has('root3'), true)

  // disposeTracked is idempotent for absent ids.
  assert.equal(await tracker.disposeTracked('missing'), false)
  assert.equal(await tracker.disposeTracked('root3'), true)
  assert.equal(tracker.has('root3'), false)
})

test('releaseIdleSessions rejects untracked live sessions with a restart hint', async () => {
  const registry = makeRegistry()
  const drainCalls: string[][] = []
  const services: Record<string, unknown> = {
    agents: registry.raw,
    sessions: {
      get: (id: SessionId) => registry.liveSessions.get(String(id)),
    },
    subagents: {
      async drainDescendants(parents: readonly FakeAgent[]) {
        drainCalls.push(parents.map((parent) => String(parent.id)))
      },
    },
  }
  const { ctx } = makeCtx({ services })
  const tracker = new AgentDisposeTracker()
  tracker.install(ctx)

  // A session resident before the plugin loaded has no tracked dispose handle.
  registry.liveAgents.set('ghost', makeAgent('ghost'))
  registry.liveSessions.set('ghost', { id: SessionId('ghost') })
  await assert.rejects(tracker.releaseIdleSessions(ctx, ['ghost']), /dsh web/)
  assert.deepEqual(drainCalls, [])
  assert.equal(tracker.has('ghost'), false)
})

test('install attaches via ctx.inject when agents is provisioned later', async () => {
  const registry = makeRegistry()
  let deferredCallback: ((child: Context) => void) | undefined
  const ctx = {
    get() {
      return undefined
    },
    inject(deps: readonly string[], callback: (child: Context) => void) {
      assert.deepEqual(deps, ['agents'])
      deferredCallback = callback
    },
  } as unknown as Context
  const tracker = new AgentDisposeTracker()
  tracker.install(ctx)
  assert.ok(deferredCallback)
  const child = makeCtx({ services: { agents: registry.raw } })
  deferredCallback(child.ctx)
  await registry.raw.create({ id: 'late-agent' })
  assert.equal(tracker.has('late-agent'), true)
})
