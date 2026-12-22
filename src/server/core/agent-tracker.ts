/**
 * Tracks the `dispose()` capability returned by `AgentHandle`s created
 * through `ctx.agents`.
 *
 * `SessionController` drops the handle returned by `create`/`resume`/
 * `createFromData`, and `AgentRegistry` has no public per-id disposal API.
 * Wrapping those three methods lets archive deletion and rollback release an
 * idle live session (and its JSONL write lease) without restarting the host.
 * Nothing here ever disposes an agent the plugin did not itself observe being
 * created.
 */
import type { Context } from '@deepseek-ai/cordis'
import { symbols } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-subagent'
import type { SessionOrigin } from '../../types.ts'

const WRAPPED_METHODS = ['create', 'resume', 'createFromData'] as const
type WrappedMethod = (typeof WRAPPED_METHODS)[number]

type OptionalServiceName = 'agents' | 'sessions' | 'subagents'

function optionalService<K extends OptionalServiceName>(
  ctx: Context,
  name: K,
): Context[K] | undefined {
  const getter = (ctx as { get?: (name: string) => unknown }).get
  if (typeof getter === 'function') {
    try {
      const value = getter.call(ctx, name)
      if (value !== undefined) return value as Context[K]
    } catch {
      // Optional host service lookup; fall through to direct property access.
    }
  }
  try {
    return (ctx as unknown as Record<string, unknown>)[name] as
      Context[K] | undefined
  } catch {
    return undefined
  }
}

interface SavedMethod {
  name: WrappedMethod
  descriptor: PropertyDescriptor | undefined
}

interface AgentLike {
  readonly id?: unknown
  readonly status?: unknown
  readonly session?: { readonly header?: { readonly origin?: unknown } }
}

interface AgentHandleLike {
  readonly agent?: AgentLike
  readonly dispose?: () => Promise<void> | void
}

function isUnauthorizedError(error: unknown): boolean {
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code
    if (code === 'UNAUTHORIZED' || code === 'subagent/unauthorized') {
      return true
    }
  }
  const message = error instanceof Error ? error.message : String(error)
  return message.includes('UNAUTHORIZED')
}

function agentOrigin(agent: AgentLike | undefined): SessionOrigin | null {
  const origin = agent?.session?.header?.origin
  return origin === 'subagent' || origin === 'side' || origin === 'rewind'
    ? origin
    : null
}

function dedupeIds(ids: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const id of ids) {
    if (seen.has(id)) continue
    seen.add(id)
    result.push(id)
  }
  return result
}

function trackHandle(
  disposers: Map<string, () => Promise<void>>,
  handle: unknown,
): void {
  if (typeof handle !== 'object' || handle === null) return
  const candidate = handle as AgentHandleLike
  if (
    candidate.agent === undefined ||
    typeof candidate.dispose !== 'function'
  ) {
    return
  }
  const id = candidate.agent.id
  if (id === undefined || id === null) return
  const dispose = candidate.dispose
  const key = String(id)
  disposers.set(key, async () => {
    await dispose.call(candidate)
  })
}

/**
 * Tracks the `dispose()` capability of live agent handles observed through
 * `ctx.agents`, letting archive deletion and rollback release idle live
 * sessions without restarting the host. Only handles created while installed
 * are tracked; uninstall restores the original methods without disposing.
 */
export class AgentDisposeTracker {
  private readonly disposers = new Map<string, () => Promise<void>>()
  private restore: (() => void) | null = null
  private installed = false

  /** Number of tracked live handles. */
  get size(): number {
    return this.disposers.size
  }

  /** Whether a dispose capability is tracked for `id`. */
  has(id: string): boolean {
    return this.disposers.has(id)
  }

  /** The tracked dispose capability for `id`, if any. */
  get(id: string): (() => Promise<void>) | undefined {
    return this.disposers.get(id)
  }

  /**
   * Dispose one tracked handle by id and drop it from the map.
   * @returns `true` when a tracked handle was disposed, `false` when absent.
   */
  async disposeTracked(id: string): Promise<boolean> {
    const dispose = this.disposers.get(id)
    if (dispose === undefined) return false
    await dispose()
    this.disposers.delete(id)
    return true
  }

  /**
   * Wrap the agent registry's factory methods for this plugin's lifetime.
   *
   * The wrapper preserves the call receiver (`this`) so Cordis shadow
   * contexts and the caller fiber's ownership remain exactly as the host
   * expects. The uninstall effect restores the original descriptors and
   * clears tracked handles without disposing anything.
   */
  install(ctx: Context): void {
    if (this.installed) return
    const agents = optionalService(ctx, 'agents')
    if (agents === undefined) {
      const ctxInject = (ctx as unknown as { inject?: unknown }).inject
      if (typeof ctxInject === 'function') {
        try {
          ;(
            ctxInject as (
              deps: readonly string[],
              callback: (child: Context) => void,
            ) => unknown
          ).call(ctx, ['agents'], (agentCtx) => {
            this.install(agentCtx)
          })
        } catch {
          // Host does not expose ctx.inject; the tracker stays inactive.
        }
      }
      return
    }
    const raw = ((agents as unknown as Record<symbol, unknown>)[
      symbols.original
    ] ?? agents) as Record<string, unknown>

    const saved: SavedMethod[] = []
    const disposers = this.disposers
    for (const name of WRAPPED_METHODS) {
      const original = raw[name]
      if (typeof original !== 'function') continue
      const descriptor = Object.getOwnPropertyDescriptor(raw, name)
      const wrapped = async function (
        this: unknown,
        ...args: unknown[]
      ): Promise<unknown> {
        const handle = await (
          original as (...callArgs: unknown[]) => Promise<unknown>
        ).apply(this, args)
        trackHandle(disposers, handle)
        return handle
      }
      try {
        Object.defineProperty(raw, name, {
          value: wrapped,
          writable: true,
          configurable: true,
          enumerable: descriptor?.enumerable ?? false,
        })
      } catch {
        continue
      }
      saved.push({ name, descriptor })
    }
    if (saved.length === 0) return
    this.installed = true

    let restored = false
    const cleanup = (): void => {
      if (restored) return
      restored = true
      for (const entry of saved) {
        try {
          if (entry.descriptor === undefined) {
            delete raw[entry.name]
          } else {
            Object.defineProperty(raw, entry.name, entry.descriptor)
          }
        } catch {
          // Best-effort restore; keep unwinding the remaining wrappers.
        }
      }
      this.disposers.clear()
      this.restore = null
      this.installed = false
    }
    this.restore = cleanup

    let off: unknown
    const on = (
      ctx as {
        on?: (name: string, listener: (event: unknown) => void) => unknown
      }
    ).on
    if (typeof on === 'function') {
      try {
        off = on.call(ctx, 'agent/disposed', (event: unknown) => {
          const agent = (event as { agent?: { id?: unknown } } | undefined)
            ?.agent
          if (agent?.id !== undefined && agent?.id !== null) {
            this.disposers.delete(String(agent.id))
          }
        })
      } catch {
        off = undefined
      }
    }

    const effect = (
      ctx as { effect?: (execute: () => unknown, label?: string) => unknown }
    ).effect
    if (typeof effect === 'function') {
      effect.call(
        ctx,
        () => () => {
          try {
            if (typeof off === 'function') off()
          } catch {
            // Listener unsubscribe is best-effort during teardown.
          }
          cleanup()
        },
        'session-manager: agent dispose tracker',
      )
    }
  }

  /** Restore the wrapped methods immediately (used by tests and manual cleanup). */
  uninstall(): void {
    this.restore?.()
  }

  /**
   * Release idle live sessions in leaf-to-root order before physical deletion.
   *
   * Before disposing anything, each live non-subagent root that is about to be
   * disposed gets one `drainDescendants` call so a live subagent tree closes
   * through the host's normal path. `UNAUTHORIZED` from a root without an
   * activation owner is ignored; other failures propagate. Untracked live
   * sessions (resident before this plugin loaded) produce an explicit error
   * asking the operator to restart `dsh web`.
   *
   * @returns the session ids whose tracked handle was disposed.
   */
  async releaseIdleSessions(
    ctx: Context,
    orderedLeafToRootIds: readonly string[],
  ): Promise<string[]> {
    const ids = dedupeIds(orderedLeafToRootIds)
    const agents = optionalService(ctx, 'agents')
    const sessions = optionalService(ctx, 'sessions')
    const subagents = optionalService(ctx, 'subagents')
    const getAgent = (id: string): AgentLike | undefined => {
      if (agents === undefined || typeof agents.get !== 'function') {
        return undefined
      }
      try {
        return agents.get(SessionId(id)) as AgentLike | undefined
      } catch {
        return undefined
      }
    }
    const hasSession = (id: string): boolean => {
      if (sessions === undefined || typeof sessions.get !== 'function') {
        return false
      }
      try {
        return sessions.get(SessionId(id)) !== undefined
      } catch {
        return false
      }
    }

    const drain =
      subagents !== undefined &&
      typeof subagents.drainDescendants === 'function'
        ? subagents.drainDescendants.bind(subagents)
        : undefined
    if (drain !== undefined) {
      for (const id of ids) {
        const agent = getAgent(id)
        if (agent === undefined) continue
        // Only drain roots we are about to dispose immediately.
        if (!this.disposers.has(id)) continue
        if (agentOrigin(agent) === 'subagent') continue
        try {
          await drain([agent as never])
        } catch (error) {
          if (!isUnauthorizedError(error)) throw error
        }
      }
    }

    const releasedIds: string[] = []
    for (const id of ids) {
      const agent = getAgent(id)
      const sessionLive = hasSession(id)
      if (agent === undefined && !sessionLive) continue
      const dispose = this.disposers.get(id)
      if (dispose === undefined) {
        throw new Error(
          `Session "${id}" is live in memory but was not created through this plugin's agent tracker. Restart \`dsh web\` once to release its resident handle before deleting it.`,
        )
      }
      await dispose()
      this.disposers.delete(id)
      releasedIds.push(id)
    }
    return releasedIds
  }
}
