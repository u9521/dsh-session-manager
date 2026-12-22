/**
 * Structural equivalent of `@deepseek-ai/dsh-tools` `AgentToolRegistry`.
 *
 * Kept dependency-free so this plugin does not require `@deepseek-ai/dsh-tools`
 * in `node_modules`: `ctx.tools.include(registry)` only consumes
 * `Pick<ToolRegistry, "get" | "getAll">`.
 */

/** Plain text content block rendered by tool outputs. */
export interface ToolContentBlockLike {
  readonly type: 'text'
  readonly text: string
}

/** Structural tool output schema and renderer contract. */
export interface ToolOutputDefinitionLike {
  readonly schema: Record<string, unknown>
  render(args: unknown, value: unknown): ToolContentBlockLike[]
}

/** Execution context passed to a tool's `execute` handler. */
export interface ToolRunContextLike {
  readonly agent?: unknown
  readonly signal?: AbortSignal
  readonly callId?: string
}

/** Structural tool definition registered into {@link ScopedAgentToolRegistry}. */
export interface ToolDefinitionLike {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly output: ToolOutputDefinitionLike
  readonly host?: 'bound' | 'explicit' | 'independent'
  readonly timeoutMs?: number
  isConcurrencySafe?(args: unknown): boolean
  execute(args: unknown, exec: ToolRunContextLike): Promise<unknown>
  presentCall?(args: unknown): {
    card: 'generic'
    kind: 'search' | 'read'
    title: string
    rawInput?: unknown
  }
}

/**
 * Per-Agent tool visibility registry.
 *
 * Unscoped queries (`scope === undefined`) return every registered tool so the
 * host can validate names, ordering, and conflicts before any Agent sees them.
 * Scoped queries (`scope !== undefined`) return only the exact subset last
 * installed via {@link set} for that Agent (empty when unset).
 */
/** Construction options for {@link ScopedAgentToolRegistry}. */
export interface ScopedAgentToolRegistryOptions {
  /**
   * Synchronously heal a missing Agent binding before a scoped query reads it.
   * Implementations must be pure synchronous state computation (never re-enter
   * `ctx.tools`) and are expected to install the scope via {@link set}.
   */
  onMissingScope?: (scope: object) => void
}

/** Registry holding all plugin tools while exposing a per-Agent visibility subset. */
export class ScopedAgentToolRegistry {
  private readonly tools = new Map<string, ToolDefinitionLike>()
  private readonly added = new WeakMap<object, ReadonlySet<string>>()
  private readonly resolving = new WeakSet<object>()
  private readonly onMissingScope?: (scope: object) => void

  constructor(options: ScopedAgentToolRegistryOptions = {}) {
    this.onMissingScope = options.onMissingScope
  }

  /** Register a tool definition globally and return its unregister callback. */
  register(tool: ToolDefinitionLike): () => void {
    if (this.tools.has(tool.name)) {
      throw new Error(`tool "${tool.name}" is already registered`)
    }
    this.tools.set(tool.name, tool)
    return () => {
      if (this.tools.get(tool.name) === tool) {
        this.tools.delete(tool.name)
      }
    }
  }

  /**
   * Replace the registered tools one Agent sees.
   * An empty list hides every tool from that Agent.
   * @throws Error when any name is not registered here.
   */
  set(agent: object, names: readonly string[]): void {
    const unknown = names.filter((name) => !this.tools.has(name))
    if (unknown.length > 0) {
      throw new Error(
        `cannot add unregistered tool${unknown.length > 1 ? 's' : ''} ${unknown.map((name) => `"${name}"`).join(', ')} to an Agent`,
      )
    }
    this.added.set(agent, new Set(names))
  }

  /** Drop an Agent visibility binding (e.g. on `agent/disposed`). */
  delete(agent: object): void {
    this.added.delete(agent)
  }

  /** Check whether a specific tool is currently visible to an Agent. */
  has(agent: object, name: string): boolean {
    return this.added.get(agent)?.has(name) === true && this.tools.has(name)
  }

  /** Return the visible tool names currently assigned to an Agent. */
  getVisibleNames(agent: object): readonly string[] {
    const names = this.added.get(agent)
    if (names === undefined) return []
    return [...names].filter((name) => this.tools.has(name))
  }

  /** Look up a tool by name, enforcing per-Agent visibility when `scope` is provided. */
  get(name: string, scope?: object): ToolDefinitionLike | undefined {
    if (scope !== undefined) {
      const names = this.ensureScope(scope)
      if (names?.has(name) !== true) return undefined
    }
    return this.tools.get(name)
  }

  /** List all registered tools, or only those visible to `scope` when provided. */
  getAll(scope?: object): readonly ToolDefinitionLike[] {
    const all = [...this.tools.values()]
    if (scope === undefined) return all
    const names = this.ensureScope(scope)
    return names === undefined ? [] : all.filter((tool) => names.has(tool.name))
  }

  /**
   * Read a scope's visibility set, self-healing a missing binding once through
   * `onMissingScope` (e.g. HMR reload, startup race, or an unlisted subagent).
   */
  private ensureScope(scope: object): ReadonlySet<string> | undefined {
    const existing = this.added.get(scope)
    if (existing !== undefined) return existing
    const onMissingScope = this.onMissingScope
    if (onMissingScope === undefined || this.resolving.has(scope)) {
      return undefined
    }
    this.resolving.add(scope)
    try {
      onMissingScope(scope)
    } finally {
      this.resolving.delete(scope)
    }
    return this.added.get(scope)
  }
}
