/**
 * Model-side read-only session search tools, dynamic visibility manager,
 * and Cordis `sessionSearchTools` service.
 *
 * Registers 6 read-only tools through {@link ScopedAgentToolRegistry} and
 * `ctx.tools.include(registry)`.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, SurfaceOp } from '@deepseek-ai/dsh-session'
import type { SessionLineageNode } from '@deepseek-ai/dsh-session-query'
import type {
  AssembleContext,
  SystemPrompt,
} from '@deepseek-ai/dsh-system-prompt'
import type {
  ToolDefinition,
  ToolRunContext,
  ToolsService,
} from '@deepseek-ai/dsh-tools'
import type { Workspace, WorkspaceRegistry } from '@deepseek-ai/dsh-workspace'
import {
  MAX_MATCHES_PER_SESSION,
  UNGROUPED_WORKSPACE_ID,
  type AdvancedSearchEventHit,
  type AdvancedSearchEventsResult,
  type AdvancedSearchSessionHit,
  type EffectiveToolPolicy,
  type GetSessionToolPolicyResult,
  type SearchEventSurface,
  type SearchToolExposureSummary,
  type SearchToolGlobalPolicy,
  type SearchToolPolicyStatusResult,
  type SearchToolSessionPolicy,
  type SearchToolWorkspacePolicy,
  type SearchToolWorkspacePolicyEntry,
  type UpdateSearchToolPolicyRequest,
} from '../../types.ts'
import { SessionManagerError } from '../errors.ts'
import {
  buildSnippet as buildSnippetCore,
  matchTextWithParsedQuery,
  parseSearchQueryCore,
} from '../query/tokenizer-core.ts'
import { getWorkspaceSearchController } from '../routes.ts'
import { ScopedAgentToolRegistry } from './agent-registry.ts'
import {
  SearchToolPolicyStore,
  resolveEffectiveToolPolicy,
  type PolicyChangedEvent,
  type PolicyWorkspaceState,
} from './policy-store.ts'

export const BASE_TOOL_NAMES = [
  'session_search',
  'session_event_search',
  'session_trace',
  'session_event_trace',
  'session_event_read',
] as const

export const CURRENT_SESSION_TOOL_NAMES = [
  'session_event_search',
  'session_event_trace',
  'session_event_read',
] as const

export const CROSS_WORKSPACE_TOOL_NAME = 'cross_workspace_session_search'

export const ALL_SEARCH_TOOL_NAMES = [
  ...BASE_TOOL_NAMES,
  CROSS_WORKSPACE_TOOL_NAME,
] as const

export const SEARCH_TOOL_PROMPT_SECTION = 'session-manager:search-tools'
export const SEARCH_TOOL_PROMPT_ORDER = 2310
export const MAX_TOOL_LIMIT = 20
export const DEFAULT_TOOL_MATCHES_PER_SESSION = 3
export const MAX_TOOL_SEARCH_OUTPUT_BYTES = 24 * 1024
export const MAX_TRACE_DEPTH = 5
export const MAX_TRACE_NODES = 50
export const MAX_EVENT_READ_WINDOW = 20
export const MAX_EVENT_READ_BYTES = 16 * 1024

export const WORKSPACE_NOT_INDEXED_HINT =
  'Session search indexing is not enabled for the current workspace. You can still use session_event_search to search the current session history. To search past sessions in this workspace, ask the user to enable indexing in Session Manager.'

export const CURRENT_SESSION_ONLY_HINT =
  'Indexing is not enabled for the current workspace, so only the current session history can be searched. Omit session_id to search the current session, or enable indexing for this workspace in Session Manager.'

const TEXT_OUTPUT = {
  schema: { type: 'string' as const },
  render: (_args: unknown, value: unknown) => [
    { type: 'text' as const, text: String(value) },
  ],
}

/** Constant parameter schema for `session_search` (never changes with policy — protects KV cache). */
export const SESSION_SEARCH_PARAMETERS: Record<string, unknown> = Object.freeze(
  {
    type: 'object',
    additionalProperties: false,
    required: ['query'],
    properties: {
      query: {
        type: 'string',
        description:
          'Literal full-text query over other prior sessions in the current workspace (always excludes the current session). Supports space-separated AND terms, "exact phrase", -exclude, OR, case-insensitive matching, CJK text, and code identifiers.',
      },
      limit: {
        type: 'integer',
        description: `Maximum matching sessions to return (1-${MAX_TOOL_LIMIT}; defaults to 10).`,
      },
      matches_per_session: {
        type: 'integer',
        description: `Top N most relevant event snippets to return per matched session (1-${MAX_MATCHES_PER_SESSION}; defaults to ${DEFAULT_TOOL_MATCHES_PER_SESSION}). Original events are prioritized and compaction summaries are automatically down-ranked. Increase to inspect multiple relevant positions within the same session.`,
      },
      cursor: {
        type: 'string',
        description:
          'Opaque pagination cursor returned by a previous session_search call to fetch the next page of sessions.',
      },
      event_types: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional event type filter. Common indexed types: user/message (user input/messages), assistant/message (model replies), tool/call (tool invocations and arguments), tool/result (tool outputs; searchable only when tool result indexing is enabled for the workspace), todo/write (task checklist updates), turn/end (turn end summaries). Omit to search all indexed event types.',
      },
      surfaces: {
        type: 'array',
        items: { type: 'string', enum: ['current', 'shadowed', 'log-only'] },
        description:
          'Optional event surface filter: current (events visible in the active context window), shadowed (earlier original events replaced by context compaction), log-only (metadata events kept only in the event log). Omit to search all surfaces.',
      },
    },
  },
)

export const SESSION_EVENT_SEARCH_PARAMETERS: Record<string, unknown> =
  Object.freeze({
    type: 'object',
    additionalProperties: false,
    required: ['query'],
    properties: {
      session_id: {
        type: 'string',
        description:
          'Target session id. Omit to scan the current session full memory log directly (strictly before the current turn, including original pre-compaction shadowed messages). Passing another session id requires workspace index access.',
      },
      query: {
        type: 'string',
        description:
          'Literal full-text query over events in the target session. Supports space-separated AND terms, "exact phrase", -exclude, OR, case-insensitive matching, CJK text, and code identifiers.',
      },
      event_types: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional event type filter. Common types: user/message (user input/messages), assistant/message (model replies), tool/call (tool invocations and arguments), tool/result (tool outputs), todo/write (task checklist updates), turn/end (turn end summaries), system/message (system prompts/notices), developer/message (developer instructions), compaction/summary (compaction summaries). Omit to search all event types.',
      },
      surfaces: {
        type: 'array',
        items: { type: 'string', enum: ['current', 'shadowed', 'log-only'] },
        description:
          'Optional event surface filter: current (events visible in the active context window), shadowed (earlier original events replaced by context compaction), log-only (metadata events kept only in the event log). Omit to search all surfaces; do not restrict surfaces when retrieving pre-compaction details.',
      },
      seq_from: {
        type: 'integer',
        description:
          'Optional inclusive lower bound on event sequence number (seq). Omit for no lower bound.',
      },
      seq_to: {
        type: 'integer',
        description:
          'Optional inclusive upper bound on event sequence number (seq). When targeting the current session, results are still strictly restricted to seq before the current turn.',
      },
      limit: {
        type: 'integer',
        description: `Maximum matching events to return (1-${MAX_TOOL_LIMIT}; defaults to 10).`,
      },
      cursor: {
        type: 'string',
        description:
          'Opaque pagination cursor returned by a previous session_event_search call to fetch the next page of events.',
      },
    },
  })

export const SESSION_TRACE_PARAMETERS: Record<string, unknown> = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: {
    session_id: {
      type: 'string',
      description:
        'Target session id within authorized workspace boundaries. Omit to trace the current session.',
    },
    direction: {
      type: 'string',
      enum: ['ancestors', 'descendants', 'both'],
      description:
        'Lineage direction to traverse: ancestors (parent chain), descendants (child/subagent tree), or both. Defaults to both.',
    },
    max_depth: {
      type: 'integer',
      description: `Maximum lineage traversal depth (1-${MAX_TRACE_DEPTH}; defaults to ${MAX_TRACE_DEPTH}). Output is also capped at ${MAX_TRACE_NODES} nodes.`,
    },
  },
})

export const SESSION_EVENT_TRACE_PARAMETERS: Record<string, unknown> =
  Object.freeze({
    type: 'object',
    additionalProperties: false,
    required: ['seq'],
    properties: {
      session_id: {
        type: 'string',
        description:
          'Target session id. Omit to inspect an event in the current session (strictly before the current turn). Passing another session id requires workspace index access.',
      },
      seq: {
        type: 'integer',
        description:
          'Non-negative target event sequence number whose replacement and derivation lineage should be traced.',
      },
    },
  })

export const SESSION_EVENT_READ_PARAMETERS: Record<string, unknown> =
  Object.freeze({
    type: 'object',
    additionalProperties: false,
    required: ['seq'],
    properties: {
      session_id: {
        type: 'string',
        description:
          'Target session id. Omit to read an event from the current session (strictly before the current turn). Passing another session id requires workspace index access.',
      },
      seq: {
        type: 'integer',
        description:
          'Non-negative target event sequence number to read in full (total output is capped at 16 KiB).',
      },
      before: {
        type: 'integer',
        description: `Number of immediately preceding raw events to include as short summaries (0-${MAX_EVENT_READ_WINDOW}; defaults to 0).`,
      },
      after: {
        type: 'integer',
        description: `Number of immediately following raw events to include as short summaries (0-${MAX_EVENT_READ_WINDOW}; defaults to 0; strictly before the current turn for the current session).`,
      },
    },
  })

export const CROSS_WORKSPACE_SEARCH_PARAMETERS: Record<string, unknown> =
  Object.freeze({
    type: 'object',
    additionalProperties: false,
    required: ['query'],
    properties: {
      query: {
        type: 'string',
        description:
          'Literal full-text query across readable indexed workspaces outside the current workspace. Supports space-separated AND terms, "exact phrase", -exclude, OR, case-insensitive matching, CJK text, and code identifiers.',
      },
      workspace_ids: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional subset of authorized cross-workspace ids to search. Omit or pass empty to search all readable indexed workspaces outside the current workspace.',
      },
      limit: {
        type: 'integer',
        description: `Maximum matching sessions to return (1-${MAX_TOOL_LIMIT}; defaults to 10).`,
      },
      matches_per_session: {
        type: 'integer',
        description: `Top N most relevant event snippets to return per matched session (1-${MAX_MATCHES_PER_SESSION}; defaults to ${DEFAULT_TOOL_MATCHES_PER_SESSION}). Original events are prioritized and compaction summaries are automatically down-ranked. Increase to inspect multiple relevant positions within the same session.`,
      },
      cursor: {
        type: 'string',
        description:
          'Opaque pagination cursor returned by a previous cross_workspace_session_search call to fetch the next page of sessions.',
      },
      event_types: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional event type filter. Common indexed types: user/message (user input/messages), assistant/message (model replies), tool/call (tool invocations and arguments), tool/result (tool outputs; searchable only when tool result indexing is enabled for the workspace), todo/write (task checklist updates), turn/end (turn end summaries). Omit to search all indexed event types.',
      },
      surfaces: {
        type: 'array',
        items: { type: 'string', enum: ['current', 'shadowed', 'log-only'] },
        description:
          'Optional event surface filter: current (events visible in the active context window), shadowed (earlier original events replaced by context compaction), log-only (metadata events kept only in the event log). Omit to search all surfaces.',
      },
    },
  })

/** Optional Cordis service contract for sibling plugins integrating with session search policies and panel ownership. */
export interface SessionSearchToolsService {
  getGlobalPolicy(): SearchToolGlobalPolicy
  getWorkspacePolicy(workspaceId: string): SearchToolWorkspacePolicy
  getSessionPolicy(sessionId: string): SearchToolSessionPolicy
  setSessionPolicy(
    sessionId: string,
    patch: Partial<SearchToolSessionPolicy>,
  ): Promise<SearchToolSessionPolicy>
  resolveEffective(sessionId: string, workspaceId: string): EffectiveToolPolicy
  deleteSessionPolicies(sessionIds: readonly string[]): Promise<void>
  onPolicyChanged(listener: (event: PolicyChangedEvent) => void): () => void
  /** Register an external plugin that owns the per-session search policy UI; returns an idempotent unregister function. */
  registerExternalPanelHost(id: string): () => void
  /** Return true while at least one external panel host ID is registered. */
  hasExternalPanelHost(): boolean
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    sessionSearchTools?: SessionSearchToolsService
  }
}

function sessionIdOf(session: Session): string {
  return String(session.header?.id ?? session.id ?? '')
}

function parseOptionalIntInRange(
  value: unknown,
  field: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined) return fallback
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new Error(`${field} must be an integer between ${min} and ${max}`)
  }
  return value
}

function parseOptionalNonNegativeInt(
  value: unknown,
  field: string,
): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${field} must be a non-negative integer`)
  }
  return value
}

function assertObjectArgs(args: unknown): Record<string, unknown> {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    throw new Error('tool arguments must be an object')
  }
  return args as Record<string, unknown>
}

function parseOptionalStringArray(
  value: unknown,
  field: string,
  maxLen = 32,
): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) {
    throw new Error(`${field} must be an array of strings`)
  }
  if (value.length > maxLen) {
    throw new Error(`${field} must contain at most ${maxLen} items`)
  }
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') {
      throw new Error(`${field} items must be strings`)
    }
    out.push(item)
  }
  return out
}

function parseOptionalSurfaces(
  value: unknown,
): SearchEventSurface[] | undefined {
  const arr = parseOptionalStringArray(value, 'surfaces', 3)
  if (arr === undefined) return undefined
  const out: SearchEventSurface[] = []
  for (const item of arr) {
    if (item !== 'current' && item !== 'shadowed' && item !== 'log-only') {
      throw new Error(
        'surfaces must only contain "current", "shadowed", or "log-only"',
      )
    }
    out.push(item)
  }
  return out
}

function truncateUtf8(
  text: string,
  maxBytes: number,
  suffix = '\n... [truncated at 16 KiB limit]',
): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'))
  let low = 0
  let high = text.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= budget) {
      low = mid
    } else {
      high = mid - 1
    }
  }
  return text.slice(0, low) + suffix
}

function extractEventText(event: SessionEvent): string {
  const data = event.data
  if (typeof data === 'string') return data
  if (typeof data !== 'object' || data === null) return ''
  const rec = data as Record<string, unknown>
  const parts: string[] = []
  if (typeof rec.text === 'string') parts.push(rec.text)
  if (Array.isArray(rec.content)) {
    for (const block of rec.content) {
      if (typeof block === 'string') {
        parts.push(block)
      } else if (typeof block === 'object' && block !== null) {
        const b = block as Record<string, unknown>
        if (typeof b.text === 'string') parts.push(b.text)
        else if (typeof b.name === 'string') parts.push(b.name)
        if (b.input !== undefined) parts.push(safeStringify(b.input))
      }
    }
  } else if (typeof rec.content === 'string') {
    parts.push(rec.content)
  }
  if (typeof rec.name === 'string') parts.push(rec.name)
  if (typeof rec.summary === 'string') parts.push(rec.summary)
  if (rec.input !== undefined && typeof rec.input === 'object') {
    parts.push(safeStringify(rec.input))
  }
  if (rec.result !== undefined)
    parts.push(
      typeof rec.result === 'string' ? rec.result : safeStringify(rec.result),
    )
  if (parts.length === 0 && typeof rec.output === 'string')
    parts.push(rec.output)
  if (parts.length === 0) return safeStringify(data)
  return parts.join('\n')
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function buildSnippetSimple(
  text: string,
  query: string,
  maxChars = 240,
): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (normalized.length === 0) return ''
  const lower = normalized.toLowerCase()
  const q = query.trim().toLowerCase()
  const idx = q.length > 0 ? lower.indexOf(q) : -1
  if (idx < 0 || normalized.length <= maxChars) {
    return normalized.length <= maxChars
      ? normalized
      : normalized.slice(0, maxChars) + '...'
  }
  const start = Math.max(0, idx - Math.floor(maxChars / 3))
  const end = Math.min(normalized.length, start + maxChars)
  return (
    (start > 0 ? '...' : '') +
    normalized.slice(start, end) +
    (end < normalized.length ? '...' : '')
  )
}

const SURFACE_EVENT_TYPES: ReadonlySet<string> = new Set([
  'user/message',
  'assistant/message',
  'system/message',
  'developer/message',
  'tool/result',
])

function surfaceOpOfEvent(event: SessionEvent): SurfaceOp | undefined {
  const value = (event as { readonly surfaceOp?: unknown }).surfaceOp
  if (value === 'append') return 'append'
  if (typeof value === 'object' && value !== null) return value as SurfaceOp
  return undefined
}

function computeEventSurfaces(
  events: readonly SessionEvent[],
): Map<number, SearchEventSurface> {
  const shadowed = new Set<number>()
  for (const event of events) {
    const surfaceOp = surfaceOpOfEvent(event)
    if (typeof surfaceOp !== 'object' || surfaceOp.op !== 'replace') continue
    const replaceSeq = Number(event.seq)
    const from = Number(surfaceOp.startSeq)
    const to = Number(surfaceOp.endSeq)
    for (let seq = from; seq <= to && seq < replaceSeq; seq += 1) {
      shadowed.add(seq)
    }
  }

  const map = new Map<number, SearchEventSurface>()
  for (const event of events) {
    const seq = Number(event.seq)
    const isSurfaceEvent = SURFACE_EVENT_TYPES.has(event.type)
    if (isSurfaceEvent && shadowed.has(seq)) {
      map.set(seq, 'shadowed')
    } else if (isSurfaceEvent) {
      map.set(seq, 'current')
    } else {
      map.set(seq, 'log-only')
    }
  }
  return map
}

function eventHasCompactionMarker(event: SessionEvent): boolean {
  const type = String(event.type)
  if (type === 'compaction/end' || type === 'compaction/checkpoint') {
    return true
  }
  if (type === 'user/message') {
    const op = surfaceOpOfEvent(event)
    if (typeof op === 'object' && op.op === 'replace') return true
  }
  return false
}

function isCompactionSummaryEvent(event: SessionEvent, text: string): boolean {
  if (String(event.type) === 'compaction/summary') return true
  if (text.includes('<compacted-summary>')) return true
  const data =
    typeof event.data === 'object' && event.data !== null
      ? (event.data as unknown as Record<string, unknown>)
      : undefined
  if (event.type === 'user/message') {
    const op = surfaceOpOfEvent(event)
    if (typeof op === 'object' && op.op === 'replace') return true
  }
  if (data !== undefined) {
    if (data.isCompactionCheckpoint === true) return true
    if (data.source === 'compaction') return true
    if (
      typeof data.source === 'object' &&
      data.source !== null &&
      (data.source as Record<string, unknown>).kind === 'compaction'
    ) {
      return true
    }
  }
  return false
}

function formatTime(value: number | undefined | null): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'unknown'
  try {
    return new Date(value).toISOString()
  } catch {
    return 'unknown'
  }
}

function seqList(values: readonly number[] | undefined): string {
  return values === undefined || values.length === 0
    ? 'none'
    : values.join(', ')
}

function encodeOffsetCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ v: 1, o: offset }), 'utf8').toString(
    'base64url',
  )
}

function decodeOffsetCursor(cursor: string): number {
  try {
    const parsed = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8'),
    ) as {
      v?: unknown
      o?: unknown
    }
    if (
      parsed.v === 1 &&
      typeof parsed.o === 'number' &&
      Number.isInteger(parsed.o) &&
      parsed.o >= 0
    ) {
      return parsed.o
    }
  } catch {
    // Malformed cursor; fall through to the invalid-cursor error.
  }
  throw new Error('invalid cursor')
}

/**
 * Manages model-side search tool definitions, per-Agent exposure, dynamic
 * `systemPrompt.section`, lifecycle-driven refreshes, and external panel host registration.
 */
export class SessionSearchToolsManager implements SessionSearchToolsService {
  private readonly ctx: Context
  readonly policyStore: SearchToolPolicyStore
  readonly registry: ScopedAgentToolRegistry
  private readonly activeAgents = new Set<Agent>()
  private readonly compactedSessions = new Set<string>()
  private readonly externalPanelHosts = new Set<string>()
  private readonly hostListeners = new Set<
    (event: PolicyChangedEvent) => void
  >()
  private readonly disposers: Array<() => void> = []
  private indexStateUnsub: (() => void) | undefined
  private promptUnsub: (() => void) | undefined
  private toolsUnsub: (() => void) | undefined
  private toolsIncludeAttempted = false
  private toolsIncluded = false
  private disposed = false

  constructor(ctx: Context, policyStore = new SearchToolPolicyStore()) {
    this.ctx = ctx
    this.policyStore = policyStore
    this.registry = new ScopedAgentToolRegistry({
      onMissingScope: (scope) => {
        if (!this.disposed && isAgent(scope)) {
          this.activeAgents.add(scope)
          this.refreshAgent(scope)
        }
      },
    })
    this.registerAllTools()
  }

  /** Attach listeners, mount tools/prompt when available, and hydrate policy storage. */
  start(): void {
    if (this.disposed) return

    // Refresh whenever policy changes (global, workspace, session, or deletion).
    this.disposers.push(
      this.policyStore.onPolicyChanged(() => {
        this.refreshAllAgents()
      }),
    )

    // Storage domain (primary + late attachment).
    const initialStorage = this.ctx.get('storageDomain')
    if (initialStorage !== undefined) {
      void this.policyStore
        .attachStorageDomain(initialStorage)
        .then(() => this.refreshAllAgents())
        .catch(() => {})
    }
    this.injectOptional(['storageDomain'], (childCtx) => {
      const service = childCtx.get('storageDomain')
      if (service !== undefined) {
        void this.policyStore
          .attachStorageDomain(service)
          .then(() => this.refreshAllAgents())
          .catch(() => {})
      }
      childCtx.effect(
        () => () => {
          this.policyStore.detachStorageDomain(service)
        },
        'session-manager: search-tools storageDomain',
      )
    })

    // Tool registry inclusion (optional host service).
    this.attachToolsService(this.ctx.get('tools'))
    this.injectOptional(['tools'], (childCtx) => {
      const service = childCtx.get('tools')
      this.attachToolsService(service)
      childCtx.effect(
        () => () => {
          this.detachToolsService()
        },
        'session-manager: search-tools registry',
      )
    })

    // Dynamic system prompt section (optional host service).
    this.attachSystemPrompt(this.ctx.get('systemPrompt'))
    this.injectOptional(['systemPrompt'], (childCtx) => {
      const service = childCtx.get('systemPrompt')
      this.attachSystemPrompt(service)
      childCtx.effect(
        () => () => {
          this.detachSystemPrompt()
        },
        'session-manager: search-tools systemPrompt',
      )
    })

    // Workspace index state changes (optional query controller).
    this.attachIndexStateListener()
    this.injectOptional(['sessionQuery'], (childCtx) => {
      this.attachIndexStateListener()
      this.refreshAllAgents()
      childCtx.effect(
        () => () => {
          this.detachIndexStateListener()
          this.refreshAllAgents()
        },
        'session-manager: search-tools index listener',
      )
    })

    // Agent lifecycle & session event triggers (triggers 1, 2, 6).
    // Late-mounted agents service: reseed visibility for all existing agents.
    this.injectOptional(['agents'], () => {
      this.refreshAllAgents()
    })

    this.disposers.push(
      this.ctx.on('agent/created', ({ agent }) => {
        this.activeAgents.add(agent)
        this.refreshAgent(agent)
      }),
      this.ctx.on('agent/disposed', ({ agent }) => {
        this.activeAgents.delete(agent)
        this.registry.delete(agent)
      }),
      this.ctx.on('session/event', (session, event) => {
        this.handleSessionEvent(session, event)
      }),
    )

    // Seed visibility for any agents already alive when mounted.
    this.refreshAllAgents()
  }

  private injectOptional(
    deps: string[],
    callback: (childCtx: Context) => void,
  ): void {
    try {
      const fiber = this.ctx.inject(deps, callback)
      this.disposers.push(() => {
        void fiber.dispose()
      })
    } catch {
      // Optional injection is best-effort; tools work without it.
    }
  }

  private attachToolsService(service: ToolsService | undefined): void {
    if (service === undefined) return
    if (this.toolsIncluded || this.toolsUnsub !== undefined) return
    this.toolsIncludeAttempted = true
    try {
      const unsub = service.include(this.registry)
      this.toolsUnsub = unsub
      this.toolsIncluded = true
      this.refreshAllAgents()
    } catch (error) {
      this.toolsIncluded = false
      const message = error instanceof Error ? error.message : String(error)
      try {
        const logger = (
          this.ctx as { logger?: { warn?: (message: string) => void } }
        ).logger
        logger?.warn?.(
          `session-manager: failed to include session search tools; prompt section disabled to avoid advertising unavailable tools (${message})`,
        )
      } catch {
        // Logging is best-effort; the include failure is already handled.
      }
    }
  }

  private detachToolsService(): void {
    const unsub = this.toolsUnsub
    this.toolsUnsub = undefined
    this.toolsIncluded = false
    this.toolsIncludeAttempted = false
    if (unsub !== undefined) {
      try {
        unsub()
      } catch {
        // Unsubscribe is best-effort during tool-service detach.
      }
    }
  }

  private attachSystemPrompt(service: SystemPrompt | undefined): void {
    if (service === undefined) return
    if (this.promptUnsub !== undefined) return
    try {
      const unsub = service.section({
        name: SEARCH_TOOL_PROMPT_SECTION,
        order: SEARCH_TOOL_PROMPT_ORDER,
        interpolate: false,
        text: (assembleCtx) => this.buildPromptText(assembleCtx),
      })
      this.promptUnsub = unsub
    } catch {
      // Prompt section registration is best-effort; tools remain usable.
    }
  }

  private detachSystemPrompt(): void {
    const unsub = this.promptUnsub
    this.promptUnsub = undefined
    if (unsub !== undefined) {
      try {
        unsub()
      } catch {
        // Unsubscribe is best-effort during prompt-section detach.
      }
    }
  }

  private attachIndexStateListener(): void {
    this.detachIndexStateListener()
    const controller = getWorkspaceSearchController(this.ctx)
    if (controller !== undefined) {
      this.indexStateUnsub = controller.onIndexStateChanged(() => {
        this.refreshAllAgents()
      })
    }
  }

  private detachIndexStateListener(): void {
    const unsub = this.indexStateUnsub
    this.indexStateUnsub = undefined
    if (unsub !== undefined) {
      try {
        unsub()
      } catch {
        // Unsubscribe is best-effort during index-state listener detach.
      }
    }
  }

  private handleSessionEvent(session: unknown, event: unknown): void {
    if (typeof event !== 'object' || event === null || !('type' in event)) {
      return
    }
    const eventType = String((event as { type?: unknown }).type ?? '')
    if (
      eventType !== 'agent-preset/selected' &&
      eventType !== 'compaction/end'
    ) {
      return
    }
    const targetId = isSession(session) ? sessionIdOf(session) : undefined
    if (
      eventType === 'compaction/end' &&
      targetId !== undefined &&
      targetId.length > 0
    ) {
      this.compactedSessions.add(targetId)
    }
    if (targetId !== undefined) {
      for (const agent of this.collectAgents()) {
        if (sessionIdOf(agent.session) === targetId) {
          this.refreshAgent(agent)
        }
      }
    } else {
      this.refreshAllAgents()
    }
  }

  // --------------------------------------------------------------------------
  // SessionSearchToolsService implementation
  // --------------------------------------------------------------------------

  getGlobalPolicy(): SearchToolGlobalPolicy {
    return this.policyStore.getGlobalPolicy()
  }

  getWorkspacePolicy(workspaceId: string): SearchToolWorkspacePolicy {
    return this.policyStore.getWorkspacePolicy(workspaceId)
  }

  getSessionPolicy(sessionId: string): SearchToolSessionPolicy {
    return this.policyStore.getSessionPolicy(sessionId)
  }

  async setSessionPolicy(
    sessionId: string,
    patch: Partial<SearchToolSessionPolicy>,
  ): Promise<SearchToolSessionPolicy> {
    const updated = await this.policyStore.setSessionPolicy(sessionId, patch)
    // Listener triggers refreshAllAgents synchronously, ensuring immediate update.
    return updated
  }

  resolveEffective(
    sessionId: string,
    workspaceId: string,
  ): EffectiveToolPolicy {
    const enabledIds = this.getEnabledWorkspaceIdSet()
    const allWorkspaces = this.collectAllWorkspaceStates(enabledIds)
    if (!allWorkspaces.some((w) => w.id === workspaceId)) {
      allWorkspaces.push({
        id: workspaceId,
        indexEnabled: enabledIds.has(workspaceId),
        allowCrossWorkspaceRead:
          this.policyStore.getWorkspacePolicy(workspaceId)
            .allowCrossWorkspaceRead,
      })
    }
    return resolveEffectiveToolPolicy({
      workspaceId,
      workspaceIndexEnabled: enabledIds.has(workspaceId),
      global: this.policyStore.getGlobalPolicy(),
      workspace: this.policyStore.getWorkspacePolicy(workspaceId),
      session: this.policyStore.getSessionPolicy(sessionId),
      allWorkspaces,
    })
  }

  async deleteSessionPolicies(sessionIds: readonly string[]): Promise<void> {
    await this.policyStore.deleteSessionPolicies(sessionIds)
    for (const id of sessionIds) {
      this.compactedSessions.delete(String(id))
    }
  }

  /** Register an external plugin ID that owns the per-session search panel; returns an idempotent unregister callback. */
  registerExternalPanelHost(id: string): () => void {
    const hostId = typeof id === 'string' ? id.trim() : ''
    if (hostId.length === 0) {
      throw new Error('external panel host id must be a non-empty string')
    }
    if (this.disposed) return () => {}
    const wasLinked = this.externalPanelHosts.size > 0
    this.externalPanelHosts.add(hostId)
    if (!wasLinked && this.externalPanelHosts.size > 0) {
      this.emitHostStateChanged()
    }
    let released = false
    return () => {
      if (released) return
      released = true
      const hadLinked = this.externalPanelHosts.size > 0
      this.externalPanelHosts.delete(hostId)
      if (hadLinked && this.externalPanelHosts.size === 0) {
        this.emitHostStateChanged()
      }
    }
  }

  /** Return true while at least one external plugin has registered as the session panel host. */
  hasExternalPanelHost(): boolean {
    return this.externalPanelHosts.size > 0
  }

  private emitHostStateChanged(): void {
    const event: PolicyChangedEvent = { scope: 'host' }
    for (const listener of [...this.hostListeners]) {
      try {
        listener(event)
      } catch {
        // Listener failures must not break external host registration.
      }
    }
  }

  onPolicyChanged(listener: (event: PolicyChangedEvent) => void): () => void {
    const unsubStore = this.policyStore.onPolicyChanged(listener)
    this.hostListeners.add(listener)
    return () => {
      unsubStore()
      this.hostListeners.delete(listener)
    }
  }

  // --------------------------------------------------------------------------
  // HTTP API facade methods
  // --------------------------------------------------------------------------

  getPolicyStatus(): SearchToolPolicyStatusResult {
    const enabledIds = this.getEnabledWorkspaceIdSet()
    const registry = this.ctx.get('workspaceRegistry')
    const seen = new Set<string>()
    const workspaces: SearchToolWorkspacePolicyEntry[] = []
    for (const ws of safeListWorkspaces(registry)) {
      const id = String(ws.id)
      if (seen.has(id)) continue
      seen.add(id)
      workspaces.push({
        workspaceId: id,
        workspaceTitle: ws.title ?? null,
        indexEnabled: enabledIds.has(id),
        policy: this.policyStore.getWorkspacePolicy(id),
      })
    }
    for (const id of enabledIds) {
      if (seen.has(id)) continue
      seen.add(id)
      workspaces.push({
        workspaceId: id,
        workspaceTitle: id === UNGROUPED_WORKSPACE_ID ? null : null,
        indexEnabled: true,
        policy: this.policyStore.getWorkspacePolicy(id),
      })
    }
    for (const [id, policy] of this.policyStore.listWorkspacePolicies()) {
      if (seen.has(id)) continue
      seen.add(id)
      workspaces.push({
        workspaceId: id,
        workspaceTitle: null,
        indexEnabled: enabledIds.has(id),
        policy,
      })
    }
    return {
      global: this.policyStore.getGlobalPolicy(),
      workspaces,
      externalHostLinked: this.hasExternalPanelHost(),
      exposure: this.getExposureSnapshot(),
    }
  }

  async updatePolicy(
    request: UpdateSearchToolPolicyRequest,
  ): Promise<SearchToolPolicyStatusResult> {
    if (request.global !== undefined) {
      await this.policyStore.setGlobalPolicy(request.global)
    }
    if (request.workspace !== undefined) {
      const { workspaceId, ...patch } = request.workspace
      await this.policyStore.setWorkspacePolicy(workspaceId, patch)
    }
    this.refreshAllAgents()
    return this.getPolicyStatus()
  }

  async getSessionToolPolicy(
    sessionId: string,
  ): Promise<GetSessionToolPolicyResult> {
    const workspaceId = await this.resolveWorkspaceIdForSessionId(sessionId)
    return {
      sessionId,
      workspaceId,
      session: this.policyStore.getSessionPolicy(sessionId),
      effective: this.resolveEffective(sessionId, workspaceId),
      externalHostLinked: this.hasExternalPanelHost(),
    }
  }

  // --------------------------------------------------------------------------
  // Visibility refresh & exposure snapshot
  // --------------------------------------------------------------------------

  refreshAllAgents(): void {
    if (this.disposed) return
    for (const agent of this.collectAgents()) {
      this.refreshAgent(agent)
    }
  }

  refreshAgent(agent: Agent): void {
    if (this.disposed) return
    void this.detectCompaction(agent.session)
    const sessionId = sessionIdOf(agent.session)
    const workspaceId = this.resolveWorkspaceIdForSessionSync(agent.session)
    const effective = this.resolveEffective(sessionId, workspaceId)
    if (effective.baseToolsVisible) {
      const names: string[] = [...BASE_TOOL_NAMES]
      if (effective.crossWorkspaceToolVisible) {
        names.push(CROSS_WORKSPACE_TOOL_NAME)
      }
      this.registry.set(agent, names)
      return
    }
    if (effective.currentSessionOnlyMode) {
      this.registry.set(agent, [...CURRENT_SESSION_TOOL_NAMES])
      return
    }
    this.registry.set(agent, [])
  }

  getExposureSnapshot(): SearchToolExposureSummary {
    const agents = this.collectAgents()
    let baseVisibleCount = 0
    let currentSessionOnlyCount = 0
    let crossWorkspaceVisibleCount = 0
    let hiddenCount = 0
    for (const agent of agents) {
      const sessionId = sessionIdOf(agent.session)
      const workspaceId = this.resolveWorkspaceIdForSessionSync(agent.session)
      const effective = this.resolveEffective(sessionId, workspaceId)
      if (effective.baseToolsVisible) {
        baseVisibleCount += 1
        if (effective.crossWorkspaceToolVisible) {
          crossWorkspaceVisibleCount += 1
        }
      } else if (effective.currentSessionOnlyMode) {
        currentSessionOnlyCount += 1
      } else {
        hiddenCount += 1
      }
    }
    return {
      activeAgentCount: agents.length,
      baseVisibleCount,
      currentSessionOnlyCount,
      crossWorkspaceVisibleCount,
      hiddenCount,
    }
  }

  // --------------------------------------------------------------------------
  // Dynamic system prompt section
  // --------------------------------------------------------------------------

  buildPromptText(assembleCtx: AssembleContext | undefined): string {
    if (this.toolsIncludeAttempted && !this.toolsIncluded) return ''
    const session = this.resolveSessionFromAssembleContext(assembleCtx)
    if (session === undefined) return ''
    const sessionId = sessionIdOf(session)
    const workspaceId = this.resolveWorkspaceIdForSessionSync(session)
    const effective = this.resolveEffective(sessionId, workspaceId)
    if (!effective.baseToolsVisible && !effective.currentSessionOnlyMode) {
      return ''
    }

    if (effective.currentSessionOnlyMode) {
      const parts: string[] = [
        'Current-session history search tools are enabled for this session (restricted to the current session only, strictly before the current turn). Use `session_event_search` to search earlier events in this session (including pre-compaction shadowed details), `session_event_trace` to inspect event replacement/derivation lineage, and `session_event_read` to read a specific event and its neighbors.',
      ]
      if (this.hasCompaction(session)) {
        parts.push(
          'This session has undergone context compaction. When you need exact details from earlier turns that may have been compacted, prefer calling `session_event_search` on the current session (without restricting `surfaces`).',
        )
      }
      return parts.join('\n\n')
    }

    const parts: string[] = [
      'Session search tools are enabled for this session. Use `session_search` to search other prior sessions in the current workspace (it always excludes the current session). To search the current session own history, call `session_event_search` with `session_id` omitted (it covers current, shadowed, and log-only events strictly before the current turn). Use `session_trace` to inspect session lineage, `session_event_trace` to inspect event replacement/derivation lineage, and `session_event_read` to read a specific event and its neighbors.',
    ]

    if (this.hasCompaction(session)) {
      parts.push(
        'This session has undergone context compaction. When you need exact details from earlier turns that may have been compacted, prefer calling `session_event_search` on the current session (without restricting `surfaces`).',
      )
    }

    if (effective.crossWorkspaceToolVisible) {
      parts.push(
        'Cross-workspace search is enabled for this session. You may call `cross_workspace_session_search` to search other indexed workspaces that allow cross-workspace reading, and pass authorized cross-workspace session IDs to `session_event_search`, `session_trace`, `session_event_trace`, or `session_event_read`.',
      )
    }

    return parts.join('\n\n')
  }

  private resolveSessionFromAssembleContext(
    assembleCtx: AssembleContext | undefined,
  ): Session | undefined {
    if (assembleCtx === undefined) return undefined
    if (isSession(assembleCtx.session)) return assembleCtx.session
    if (isAgent(assembleCtx.scope)) return assembleCtx.scope.session
    return undefined
  }

  private hasCompaction(session: Session): boolean {
    const id = sessionIdOf(session)
    if (this.compactedSessions.has(id)) return true
    const surface = (
      session as { readonly surface?: { readonly replaceGeneration?: number } }
    ).surface
    if ((surface?.replaceGeneration ?? 0) > 0) {
      this.compactedSessions.add(id)
      return true
    }
    return false
  }

  private async detectCompaction(session: Session): Promise<void> {
    const id = sessionIdOf(session)
    if (this.compactedSessions.has(id)) return
    try {
      for (const event of await session.readEvents()) {
        if (eventHasCompactionMarker(event)) {
          this.compactedSessions.add(id)
          return
        }
      }
    } catch {
      // Compaction detection is advisory.
    }
  }

  // --------------------------------------------------------------------------
  // Anti-self-reference boundary
  // --------------------------------------------------------------------------

  async computeCurrentTurnStartSeq(
    session: Session,
  ): Promise<number | undefined> {
    const agents = this.ctx.get('agents')
    if (agents !== undefined) {
      try {
        const boundary = agents.turnBoundaryOf(session)
        if (
          typeof boundary?.openTurnStartSeq === 'number' &&
          Number.isFinite(boundary.openTurnStartSeq)
        ) {
          return boundary.openTurnStartSeq
        }
        if (
          typeof boundary?.lastStepStartSeq === 'number' &&
          Number.isFinite(boundary.lastStepStartSeq)
        ) {
          return boundary.lastStepStartSeq
        }
      } catch {
        // Fall back to event scanning when the boundary lookup fails.
      }
    }

    const events = await session.readEvents()
    let sawTurnEnd = false
    let sawStepEnd = false
    let openStepStart: number | undefined
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const event = events[i]!
      if (event.type === 'turn/end') {
        sawTurnEnd = true
      } else if (event.type === 'turn/start' && !sawTurnEnd) {
        return Number(event.seq)
      }
      if (openStepStart === undefined && !sawTurnEnd) {
        if (event.type === 'step/end') {
          sawStepEnd = true
        } else if (event.type === 'step/start' && !sawStepEnd) {
          openStepStart = Number(event.seq)
        }
      }
    }
    return openStepStart
  }

  // --------------------------------------------------------------------------
  // Workspace & agent helpers
  // --------------------------------------------------------------------------

  private collectAgents(): Agent[] {
    const seen = new Set<Agent>()
    const agents = this.ctx.get('agents')
    if (agents !== undefined) {
      try {
        for (const agent of agents.list()) {
          if (isAgent(agent)) seen.add(agent)
        }
      } catch {
        // Fall back to tracked agents when listing fails.
      }
    }
    for (const agent of this.activeAgents) {
      seen.add(agent)
    }
    return [...seen]
  }

  private getEnabledWorkspaceIdSet(): Set<string> {
    const controller = getWorkspaceSearchController(this.ctx)
    if (controller !== undefined) {
      try {
        return new Set(controller.getEnabledWorkspaceIds())
      } catch {
        // Treat a failed lookup as no enabled workspaces.
      }
    }
    return new Set()
  }

  private collectAllWorkspaceStates(
    enabledIds: ReadonlySet<string>,
  ): PolicyWorkspaceState[] {
    const ids = new Set<string>(enabledIds)
    const registry = this.ctx.get('workspaceRegistry')
    for (const ws of safeListWorkspaces(registry)) {
      ids.add(String(ws.id))
    }
    for (const id of this.policyStore.listWorkspacePolicies().keys()) {
      ids.add(id)
    }
    return [...ids].map((id) => ({
      id,
      indexEnabled: enabledIds.has(id),
      allowCrossWorkspaceRead:
        this.policyStore.getWorkspacePolicy(id).allowCrossWorkspaceRead,
    }))
  }

  private workspaceTitleMap(): Map<string, string | null> {
    const map = new Map<string, string | null>()
    const registry = this.ctx.get('workspaceRegistry')
    for (const ws of safeListWorkspaces(registry)) {
      map.set(String(ws.id), ws.title ?? null)
    }
    return map
  }

  private archivedIdSet(): Set<string> {
    const registry = this.ctx.get('workspaceRegistry')
    const set = new Set<string>()
    for (const id of registry?.archivedSessionIds ?? []) {
      set.add(String(id))
    }
    return set
  }

  private resolveWorkspaceIdForSessionSync(session: Session): string {
    return this.resolveWorkspaceIdFromHeader(sessionIdOf(session))
  }

  private resolveWorkspaceIdFromHeader(sessionId: string): string {
    const registry = this.ctx.get('workspaceRegistry')
    const workspaces = safeListWorkspaces(registry)
    for (const ws of workspaces) {
      if (ws.sessionIds?.some((id) => String(id) === sessionId)) {
        return String(ws.id)
      }
    }
    return UNGROUPED_WORKSPACE_ID
  }

  private async resolveWorkspaceIdForSessionId(
    sessionId: string,
  ): Promise<string> {
    const sessions = this.ctx.get('sessions')
    const live = sessions?.get?.(SessionId(sessionId))
    if (live !== undefined) {
      return this.resolveWorkspaceIdForSessionSync(live)
    }
    const byRegistry = this.resolveWorkspaceIdFromHeader(sessionId)
    if (byRegistry !== UNGROUPED_WORKSPACE_ID) return byRegistry
    const persistence = this.ctx.get('sessionPersistence')
    if (persistence !== undefined) {
      try {
        const stat = await persistence.stat(SessionId(sessionId))
        if (stat !== undefined) {
          return this.resolveWorkspaceIdFromHeader(sessionId)
        }
      } catch {
        // Fall back to ungrouped when persistence stat fails.
      }
    }
    return UNGROUPED_WORKSPACE_ID
  }

  private callerSessionOf(exec: ToolRunContext): Session {
    const agent = exec.agent
    if (isAgent(agent)) return agent.session
    throw new Error('search tools require an active Agent caller')
  }

  private isAuthorizedWorkspace(
    targetWorkspaceId: string,
    callerWorkspaceId: string,
    effective: EffectiveToolPolicy,
  ): boolean {
    if (targetWorkspaceId === callerWorkspaceId) return true
    return (
      effective.crossWorkspaceToolVisible &&
      effective.readableCrossWorkspaceIds.includes(targetWorkspaceId)
    )
  }

  private titleForLiveSession(sessionId: string): string | null {
    const sessions = this.ctx.get('sessions')
    const live = sessions?.get?.(SessionId(sessionId))
    if (live === undefined) return null
    const titles = this.ctx.get('sessionTitle')
    try {
      return titles?.get?.(live)?.title ?? null
    } catch {
      return null
    }
  }

  // --------------------------------------------------------------------------
  // Tool registration & execution (6 read-only tools)
  // --------------------------------------------------------------------------

  private registerAllTools(): void {
    const tools: ToolDefinition[] = [
      {
        name: 'session_search',
        host: 'independent',
        description:
          'Search other prior sessions in the current indexed workspace (always excludes the current session). To search the current session own history, use session_event_search with session_id omitted. Schema is stable regardless of cross-workspace settings.',
        parameters: SESSION_SEARCH_PARAMETERS,
        output: TEXT_OUTPUT,
        isConcurrencySafe: () => true,
        execute: (args, exec) => this.executeSessionSearch(args, exec),
        presentCall: (args) => ({
          card: 'generic',
          kind: 'search',
          title: 'Search workspace sessions',
          rawInput: args,
        }),
      },
      {
        name: 'session_event_search',
        host: 'independent',
        description:
          'Search events in a single session. Omit session_id to scan the current session full memory log (current, shadowed, and log-only surfaces by default) strictly before the current turn, ideal for recovering pre-compaction details. Compaction summaries are automatically down-ranked behind original events.',
        parameters: SESSION_EVENT_SEARCH_PARAMETERS,
        output: TEXT_OUTPUT,
        isConcurrencySafe: () => true,
        execute: (args, exec) => this.executeSessionEventSearch(args, exec),
        presentCall: (args) => ({
          card: 'generic',
          kind: 'search',
          title: 'Search session events',
          rawInput: args,
        }),
      },
      {
        name: 'session_trace',
        host: 'independent',
        description:
          'Trace ancestor and descendant session lineage around a session (omit session_id for the current session) within authorized workspace boundaries. Depth 1-5 and capped at 50 nodes.',
        parameters: SESSION_TRACE_PARAMETERS,
        output: TEXT_OUTPUT,
        isConcurrencySafe: () => true,
        execute: (args, exec) => this.executeSessionTrace(args, exec),
        presentCall: (args) => ({
          card: 'generic',
          kind: 'read',
          title: 'Trace session lineage',
          rawInput: args,
        }),
      },
      {
        name: 'session_event_trace',
        host: 'independent',
        description:
          'Trace replacement and derivation lineage for one event sequence number. Omit session_id for the current session (strictly before the current turn).',
        parameters: SESSION_EVENT_TRACE_PARAMETERS,
        output: TEXT_OUTPUT,
        isConcurrencySafe: () => true,
        execute: (args, exec) => this.executeSessionEventTrace(args, exec),
        presentCall: (args) => ({
          card: 'generic',
          kind: 'read',
          title: 'Trace event lineage',
          rawInput: args,
        }),
      },
      {
        name: 'session_event_read',
        host: 'independent',
        description:
          'Read one unabridged event and optional neighboring event summaries (0-20 before/after; output capped at 16 KiB). Omit session_id for the current session (strictly before the current turn).',
        parameters: SESSION_EVENT_READ_PARAMETERS,
        output: TEXT_OUTPUT,
        isConcurrencySafe: () => true,
        execute: (args, exec) => this.executeSessionEventRead(args, exec),
        presentCall: (args) => ({
          card: 'generic',
          kind: 'read',
          title: 'Read session event',
          rawInput: args,
        }),
      },
      {
        name: CROSS_WORKSPACE_TOOL_NAME,
        host: 'independent',
        description:
          'Search other prior sessions across authorized indexed workspaces outside the current workspace. Returns top N matched event snippets per session (compaction summaries down-ranked).',
        parameters: CROSS_WORKSPACE_SEARCH_PARAMETERS,
        output: TEXT_OUTPUT,
        isConcurrencySafe: () => true,
        execute: (args, exec) => this.executeCrossWorkspaceSearch(args, exec),
        presentCall: (args) => ({
          card: 'generic',
          kind: 'search',
          title: 'Search cross-workspace sessions',
          rawInput: args,
        }),
      },
    ]
    for (const tool of tools) {
      this.registry.register(tool)
    }
  }

  private async executeSessionSearch(
    rawArgs: unknown,
    exec: ToolRunContext,
  ): Promise<string> {
    const args = assertObjectArgs(rawArgs)
    const caller = this.callerSessionOf(exec)
    const callerId = sessionIdOf(caller)
    const callerWorkspaceId = this.resolveWorkspaceIdForSessionSync(caller)
    const effective = this.resolveEffective(callerId, callerWorkspaceId)
    if (!effective.baseToolsVisible) {
      return JSON.stringify({
        ok: false,
        reason: 'tools_disabled',
        hint: 'Model session search tools are disabled for the current session.',
      })
    }
    if (!effective.workspaceSearchIndexed) {
      return JSON.stringify({
        ok: false,
        reason: 'workspace_not_indexed',
        workspaceId: callerWorkspaceId,
        hint: WORKSPACE_NOT_INDEXED_HINT,
      })
    }
    if (typeof args.query !== 'string' || args.query.trim().length === 0) {
      throw new Error('query must be a non-empty string')
    }
    const limit = parseOptionalIntInRange(
      args.limit,
      'limit',
      10,
      1,
      MAX_TOOL_LIMIT,
    )
    const matchesPerSession = parseOptionalIntInRange(
      args.matches_per_session,
      'matches_per_session',
      DEFAULT_TOOL_MATCHES_PER_SESSION,
      1,
      MAX_MATCHES_PER_SESSION,
    )
    const eventTypes = parseOptionalStringArray(
      args.event_types,
      'event_types',
      32,
    )
    const surfaces = parseOptionalSurfaces(args.surfaces)
    const cursor =
      typeof args.cursor === 'string' && args.cursor.length > 0
        ? args.cursor
        : undefined
    const controller = getWorkspaceSearchController(this.ctx)
    if (controller === undefined) {
      return JSON.stringify({
        ok: false,
        reason: 'search_engine_unavailable',
        hint: 'The session search index engine is currently unavailable.',
      })
    }

    const res = await controller.searchSessionsAdvanced(
      {
        query: args.query,
        workspaceIds: [callerWorkspaceId],
        limit: Math.min(MAX_TOOL_LIMIT, limit + 1),
        matchesPerSession,
        ...(cursor === undefined ? {} : { cursor }),
        ...(eventTypes === undefined ? {} : { eventTypes }),
        ...(surfaces === undefined ? {} : { surfaces }),
      },
      { signal: exec.signal },
    )

    const items: AdvancedSearchSessionHit[] = []
    for (const hit of res.items) {
      if (hit.sessionId === callerId) continue
      items.push(hit)
      if (items.length >= limit) break
    }

    return formatSessionSearchOutput(items, res.nextCursor, false)
  }

  private async executeSessionEventSearch(
    rawArgs: unknown,
    exec: ToolRunContext,
  ): Promise<string> {
    const args = assertObjectArgs(rawArgs)
    const caller = this.callerSessionOf(exec)
    const callerId = sessionIdOf(caller)
    const callerWorkspaceId = this.resolveWorkspaceIdForSessionSync(caller)
    const effective = this.resolveEffective(callerId, callerWorkspaceId)
    if (!effective.baseToolsVisible && !effective.currentSessionOnlyMode) {
      return JSON.stringify({
        ok: false,
        reason: 'tools_disabled',
        hint: 'Model session search tools are disabled for the current session.',
      })
    }
    if (typeof args.query !== 'string' || args.query.trim().length === 0) {
      throw new Error('query must be a non-empty string')
    }
    const targetId =
      typeof args.session_id === 'string' && args.session_id.trim().length > 0
        ? args.session_id.trim()
        : callerId
    const isSelf = targetId === callerId
    const limit = parseOptionalIntInRange(
      args.limit,
      'limit',
      10,
      1,
      MAX_TOOL_LIMIT,
    )
    const eventTypes = parseOptionalStringArray(
      args.event_types,
      'event_types',
      32,
    )
    // Do NOT apply a default surfaces filter so current, shadowed, and log-only are all included.
    const surfaces = parseOptionalSurfaces(args.surfaces)
    const seqFrom = parseOptionalNonNegativeInt(args.seq_from, 'seq_from')
    const seqTo = parseOptionalNonNegativeInt(args.seq_to, 'seq_to')
    const cursor =
      typeof args.cursor === 'string' && args.cursor.length > 0
        ? args.cursor
        : undefined

    const controller = getWorkspaceSearchController(this.ctx)

    if (isSelf) {
      const currentTurnStartSeq = await this.computeCurrentTurnStartSeq(caller)
      const maxSeqExclusive =
        seqTo !== undefined
          ? currentTurnStartSeq !== undefined
            ? Math.min(currentTurnStartSeq, seqTo + 1)
            : seqTo + 1
          : currentTurnStartSeq

      if (controller?.searchSessionEventsForTool !== undefined) {
        const res: AdvancedSearchEventsResult =
          await controller.searchSessionEventsForTool(
            {
              sessionId: targetId,
              query: args.query,
              limit,
              ...(cursor === undefined ? {} : { cursor }),
              ...(eventTypes === undefined ? {} : { eventTypes }),
              ...(surfaces === undefined ? {} : { surfaces }),
              ...(seqFrom === undefined ? {} : { seqFrom }),
              ...(seqTo === undefined ? {} : { seqTo }),
            },
            {
              skipWorkspaceEnabledCheck: true,
              maxSeqExclusive: currentTurnStartSeq,
              signal: exec.signal,
            },
          )
        return formatEventSearchOutput(
          targetId,
          res.title,
          res.items,
          res.nextCursor,
          res.totalMatchedEvents,
        )
      }

      if (
        seqFrom !== undefined &&
        maxSeqExclusive !== undefined &&
        seqFrom >= maxSeqExclusive
      ) {
        return formatEventSearchOutput(
          targetId,
          this.titleForLiveSession(targetId),
          [],
          null,
          0,
        )
      }

      const offset = cursor === undefined ? 0 : decodeOffsetCursor(cursor)
      const res = await this.searchInMemoryEvents(caller, {
        query: args.query,
        eventTypes,
        surfaces,
        seqFrom,
        maxSeqExclusive,
        limit,
        offset,
      })
      return formatEventSearchOutput(
        targetId,
        this.titleForLiveSession(targetId),
        res.items,
        res.nextCursor,
        res.totalMatched,
      )
    }

    // Other session: check archive status, workspace boundary, and index enablement.
    if (effective.currentSessionOnlyMode) {
      return JSON.stringify({
        ok: false,
        reason: 'current_session_only',
        sessionId: targetId,
        hint: CURRENT_SESSION_ONLY_HINT,
      })
    }
    if (this.archivedIdSet().has(targetId)) {
      return JSON.stringify({
        ok: false,
        reason: 'session_archived',
        sessionId: targetId,
        hint: 'The target session is archived and cannot be read through search tools.',
      })
    }
    const targetWorkspaceId =
      await this.resolveWorkspaceIdForSessionId(targetId)
    if (
      !this.isAuthorizedWorkspace(
        targetWorkspaceId,
        callerWorkspaceId,
        effective,
      )
    ) {
      return JSON.stringify({
        ok: false,
        reason: 'workspace_access_denied',
        sessionId: targetId,
        hint: 'The target session is outside the workspaces authorized for this session.',
      })
    }
    const enabledIds = this.getEnabledWorkspaceIdSet()
    if (!enabledIds.has(targetWorkspaceId)) {
      return JSON.stringify({
        ok: false,
        reason: 'workspace_not_indexed',
        workspaceId: targetWorkspaceId,
        hint: WORKSPACE_NOT_INDEXED_HINT,
      })
    }
    if (controller === undefined) {
      return JSON.stringify({
        ok: false,
        reason: 'search_engine_unavailable',
        hint: 'The session search index engine is currently unavailable.',
      })
    }

    const res = await controller.searchSessionEventsAdvanced(
      {
        sessionId: targetId,
        query: args.query,
        limit,
        ...(cursor === undefined ? {} : { cursor }),
        ...(eventTypes === undefined ? {} : { eventTypes }),
        ...(surfaces === undefined ? {} : { surfaces }),
        ...(seqFrom === undefined ? {} : { seqFrom }),
        ...(seqTo === undefined ? {} : { seqTo }),
      },
      { signal: exec.signal },
    )
    return formatEventSearchOutput(
      targetId,
      res.title,
      res.items,
      res.nextCursor,
      res.totalMatchedEvents,
    )
  }

  private async searchInMemoryEvents(
    session: Session,
    options: {
      query: string
      eventTypes?: string[]
      surfaces?: SearchEventSurface[]
      seqFrom?: number
      maxSeqExclusive?: number
      limit: number
      offset: number
    },
  ): Promise<{
    items: AdvancedSearchEventHit[]
    nextCursor: string | null
    totalMatched: number
  }> {
    const sessionId = sessionIdOf(session)
    const events = await session.readEvents()
    const surfaceMap = computeEventSurfaces(events)
    const parsed = parseSearchQueryCore(options.query)
    const typeSet =
      options.eventTypes && options.eventTypes.length > 0
        ? new Set(options.eventTypes)
        : undefined
    const surfaceSet =
      options.surfaces && options.surfaces.length > 0
        ? new Set(options.surfaces)
        : undefined

    const matched: Array<{
      hit: AdvancedSearchEventHit
      isCompactionSummary: boolean
    }> = []
    for (const event of events) {
      const seq = Number(event.seq)
      if (
        options.maxSeqExclusive !== undefined &&
        seq >= options.maxSeqExclusive
      )
        continue
      if (options.seqFrom !== undefined && seq < options.seqFrom) continue
      if (typeSet !== undefined && !typeSet.has(event.type)) continue
      const surface = surfaceMap.get(seq) ?? 'log-only'
      if (surfaceSet !== undefined && !surfaceSet.has(surface)) continue
      const text = extractEventText(event)
      if (!matchTextWithParsedQuery(text, parsed)) continue
      matched.push({
        hit: {
          sessionId,
          seq,
          type: event.type,
          time: Number(event.time ?? 0),
          surface,
          snippet: buildSnippetCore(text, '', parsed.displayTerms, 240).snippet,
          matchField: 'body',
        },
        isCompactionSummary: isCompactionSummaryEvent(event, text),
      })
    }

    // Strict two-tier ordering: non-compaction events always precede compaction summaries; seq DESC within each tier.
    matched.sort((a, b) => {
      if (a.isCompactionSummary !== b.isCompactionSummary) {
        return a.isCompactionSummary ? 1 : -1
      }
      return b.hit.seq - a.hit.seq
    })
    const page = matched
      .slice(options.offset, options.offset + options.limit)
      .map((entry) => entry.hit)
    const hasMore = matched.length > options.offset + options.limit
    return {
      items: page,
      nextCursor: hasMore
        ? encodeOffsetCursor(options.offset + options.limit)
        : null,
      totalMatched: matched.length,
    }
  }

  private async executeSessionTrace(
    rawArgs: unknown,
    exec: ToolRunContext,
  ): Promise<string> {
    const args = assertObjectArgs(rawArgs)
    const caller = this.callerSessionOf(exec)
    const callerId = sessionIdOf(caller)
    const callerWorkspaceId = this.resolveWorkspaceIdForSessionSync(caller)
    const effective = this.resolveEffective(callerId, callerWorkspaceId)
    if (!effective.baseToolsVisible) {
      return JSON.stringify({ ok: false, reason: 'tools_disabled' })
    }
    const targetId =
      typeof args.session_id === 'string' && args.session_id.trim().length > 0
        ? args.session_id.trim()
        : callerId
    const direction =
      args.direction === 'ancestors' ||
      args.direction === 'descendants' ||
      args.direction === 'both'
        ? args.direction
        : 'both'
    const maxDepth = parseOptionalIntInRange(
      args.max_depth,
      'max_depth',
      MAX_TRACE_DEPTH,
      1,
      MAX_TRACE_DEPTH,
    )

    if (targetId !== callerId) {
      if (this.archivedIdSet().has(targetId)) {
        return JSON.stringify({
          ok: false,
          reason: 'session_archived',
          sessionId: targetId,
        })
      }
      const targetWs = await this.resolveWorkspaceIdForSessionId(targetId)
      if (!this.isAuthorizedWorkspace(targetWs, callerWorkspaceId, effective)) {
        return JSON.stringify({
          ok: false,
          reason: 'workspace_access_denied',
          sessionId: targetId,
        })
      }
    }

    const sessionQuery = this.ctx.get('sessionQuery')
    if (sessionQuery === undefined) {
      return JSON.stringify({ ok: false, reason: 'session_query_unavailable' })
    }
    const trace = await sessionQuery.traceSession(
      SessionId(targetId),
      exec.signal,
    )
    let nodeCount = 1
    const lines: string[] = [
      `Session ${trace.target.header.id}`,
      `Created: ${formatTime(trace.target.header.createdAt)}`,
      `Origin: ${trace.target.header.origin ?? 'root'}`,
    ]

    if (direction === 'ancestors' || direction === 'both') {
      lines.push('', 'Ancestors (nearest first):')
      const ancestors = trace.ancestors ?? []
      let hitBoundary = false
      let shown = 0
      for (let i = 0; i < ancestors.length && i < maxDepth; i += 1) {
        if (nodeCount >= MAX_TRACE_NODES) {
          hitBoundary = true
          break
        }
        const record = ancestors[i]!
        const recWs = this.resolveWorkspaceIdFromHeader(
          String(record.header.id),
        )
        if (!this.isAuthorizedWorkspace(recWs, callerWorkspaceId, effective)) {
          hitBoundary = true
          break
        }
        lines.push(
          `- ${record.header.id} | ${formatTime(record.header.createdAt)} | ws:${recWs}`,
        )
        shown += 1
        nodeCount += 1
      }
      if (
        trace.complete === false &&
        !hitBoundary &&
        ancestors.length < maxDepth
      ) {
        hitBoundary = true
      }
      if (shown === 0 && !hitBoundary)
        lines.push('- none (target is a root session)')
      if (hitBoundary) lines.push('- [outside workspace boundary]')
    }

    if (direction === 'descendants' || direction === 'both') {
      lines.push('', 'Descendants:')
      const descendants = trace.descendants ?? []
      if (descendants.length === 0) {
        lines.push('- none')
      } else {
        const visit = (
          nodes: readonly SessionLineageNode[],
          depth: number,
        ): void => {
          if (depth > maxDepth) return
          for (const node of nodes) {
            const indent = '  '.repeat(depth)
            if (nodeCount >= MAX_TRACE_NODES) {
              lines.push(`${indent}- [node cap reached]`)
              return
            }
            const rec = node.session
            const recWs = this.resolveWorkspaceIdFromHeader(
              String(rec.header.id),
            )
            if (
              !this.isAuthorizedWorkspace(recWs, callerWorkspaceId, effective)
            ) {
              lines.push(`${indent}- [outside workspace subtree]`)
              continue
            }
            lines.push(
              `${indent}- ${rec.header.id} | ${formatTime(rec.header.createdAt)} | ws:${recWs}`,
            )
            nodeCount += 1
            if (node.descendants.length > 0) {
              visit(node.descendants, depth + 1)
            }
          }
        }
        visit(descendants, 1)
      }
    }

    return lines.join('\n')
  }

  private async executeSessionEventTrace(
    rawArgs: unknown,
    exec: ToolRunContext,
  ): Promise<string> {
    const args = assertObjectArgs(rawArgs)
    const caller = this.callerSessionOf(exec)
    const callerId = sessionIdOf(caller)
    const callerWorkspaceId = this.resolveWorkspaceIdForSessionSync(caller)
    const effective = this.resolveEffective(callerId, callerWorkspaceId)
    if (!effective.baseToolsVisible && !effective.currentSessionOnlyMode) {
      return JSON.stringify({ ok: false, reason: 'tools_disabled' })
    }
    if (
      typeof args.seq !== 'number' ||
      !Number.isSafeInteger(args.seq) ||
      args.seq < 0
    ) {
      throw new Error('seq must be a non-negative integer')
    }
    const seq = args.seq
    const targetId =
      typeof args.session_id === 'string' && args.session_id.trim().length > 0
        ? args.session_id.trim()
        : callerId
    const isSelf = targetId === callerId
    if (isSelf) {
      const currentTurnStartSeq = await this.computeCurrentTurnStartSeq(caller)
      if (currentTurnStartSeq !== undefined && seq >= currentTurnStartSeq) {
        return JSON.stringify({
          ok: false,
          reason: 'current_turn_restricted',
          seq,
          currentTurnStartSeq,
          hint: 'Cannot trace events from the currently active turn to prevent self-reference.',
        })
      }
    } else {
      if (effective.currentSessionOnlyMode) {
        return JSON.stringify({
          ok: false,
          reason: 'current_session_only',
          sessionId: targetId,
          hint: CURRENT_SESSION_ONLY_HINT,
        })
      }
      if (this.archivedIdSet().has(targetId)) {
        return JSON.stringify({
          ok: false,
          reason: 'session_archived',
          sessionId: targetId,
        })
      }
      const targetWs = await this.resolveWorkspaceIdForSessionId(targetId)
      if (!this.isAuthorizedWorkspace(targetWs, callerWorkspaceId, effective)) {
        return JSON.stringify({
          ok: false,
          reason: 'workspace_access_denied',
          sessionId: targetId,
        })
      }
      if (!this.getEnabledWorkspaceIdSet().has(targetWs)) {
        return JSON.stringify({
          ok: false,
          reason: 'workspace_not_indexed',
          workspaceId: targetWs,
          hint: WORKSPACE_NOT_INDEXED_HINT,
        })
      }
    }

    const sessionQuery = this.ctx.get('sessionQuery')
    if (sessionQuery === undefined) {
      return JSON.stringify({ ok: false, reason: 'session_query_unavailable' })
    }
    const trace = await sessionQuery.traceEvent(
      { sessionId: SessionId(targetId), seq: SessionSeq(seq) },
      exec.signal,
    )
    return [
      `Session ${targetId}`,
      `Target: seq ${trace.target.seq} | ${trace.target.type} | ${trace.target.surface ?? 'unknown'} | ${formatTime(trace.target.time)}`,
      `Replaced by: ${trace.replacedBy ?? 'none'}`,
      `Replacement chain: ${seqList(trace.replacementChain)}`,
      `Events replaced by target: ${seqList(trace.replacedEventSeqs)}`,
      `Events cited directly as sources: ${seqList(trace.sourceEventSeqs)}`,
      `Direct derived events: ${seqList(trace.derivedEventSeqs)}`,
    ].join('\n')
  }

  private async executeSessionEventRead(
    rawArgs: unknown,
    exec: ToolRunContext,
  ): Promise<string> {
    const args = assertObjectArgs(rawArgs)
    const caller = this.callerSessionOf(exec)
    const callerId = sessionIdOf(caller)
    const callerWorkspaceId = this.resolveWorkspaceIdForSessionSync(caller)
    const effective = this.resolveEffective(callerId, callerWorkspaceId)
    if (!effective.baseToolsVisible && !effective.currentSessionOnlyMode) {
      return JSON.stringify({ ok: false, reason: 'tools_disabled' })
    }
    if (
      typeof args.seq !== 'number' ||
      !Number.isSafeInteger(args.seq) ||
      args.seq < 0
    ) {
      throw new Error('seq must be a non-negative integer')
    }
    const seq = args.seq
    const before = parseOptionalIntInRange(
      args.before,
      'before',
      0,
      0,
      MAX_EVENT_READ_WINDOW,
    )
    const after = parseOptionalIntInRange(
      args.after,
      'after',
      0,
      0,
      MAX_EVENT_READ_WINDOW,
    )
    const targetId =
      typeof args.session_id === 'string' && args.session_id.trim().length > 0
        ? args.session_id.trim()
        : callerId
    const isSelf = targetId === callerId
    let currentTurnStartSeq: number | undefined
    if (isSelf) {
      currentTurnStartSeq = await this.computeCurrentTurnStartSeq(caller)
      if (currentTurnStartSeq !== undefined && seq >= currentTurnStartSeq) {
        return JSON.stringify({
          ok: false,
          reason: 'current_turn_restricted',
          seq,
          currentTurnStartSeq,
          hint: 'Cannot read events from the currently active turn to prevent self-reference.',
        })
      }
    } else {
      if (effective.currentSessionOnlyMode) {
        return JSON.stringify({
          ok: false,
          reason: 'current_session_only',
          sessionId: targetId,
          hint: CURRENT_SESSION_ONLY_HINT,
        })
      }
      if (this.archivedIdSet().has(targetId)) {
        return JSON.stringify({
          ok: false,
          reason: 'session_archived',
          sessionId: targetId,
        })
      }
      const targetWs = await this.resolveWorkspaceIdForSessionId(targetId)
      if (!this.isAuthorizedWorkspace(targetWs, callerWorkspaceId, effective)) {
        return JSON.stringify({
          ok: false,
          reason: 'workspace_access_denied',
          sessionId: targetId,
        })
      }
      if (!this.getEnabledWorkspaceIdSet().has(targetWs)) {
        return JSON.stringify({
          ok: false,
          reason: 'workspace_not_indexed',
          workspaceId: targetWs,
          hint: WORKSPACE_NOT_INDEXED_HINT,
        })
      }
    }

    const sessionQuery = this.ctx.get('sessionQuery')
    if (sessionQuery === undefined) {
      return JSON.stringify({ ok: false, reason: 'session_query_unavailable' })
    }
    const window = await sessionQuery.readEvent(
      { sessionId: SessionId(targetId), seq: SessionSeq(seq), before, after },
      exec.signal,
    )
    const filteredEvents =
      isSelf && currentTurnStartSeq !== undefined
        ? window.events.filter((e) => Number(e.seq) < currentTurnStartSeq!)
        : window.events
    const beforeEvents = filteredEvents.filter(
      (e) => Number(e.seq) < Number(window.target.seq),
    )
    const afterEvents = filteredEvents.filter(
      (e) => Number(e.seq) > Number(window.target.seq),
    )
    const lines: string[] = [
      `Session ${targetId}`,
      `Target event seq ${window.target.seq}:`,
      '```json',
      JSON.stringify(window.target, null, 2),
      '```',
    ]
    if (beforeEvents.length > 0) {
      lines.push('', 'Before:')
      for (const ev of beforeEvents) {
        const text = extractEventText(ev)
        lines.push(
          `- seq ${ev.seq} | ${ev.type} | ${formatTime(ev.time)}${text.length > 0 ? `\n  ${buildSnippetSimple(text, '', 200)}` : ''}`,
        )
      }
    }
    if (afterEvents.length > 0) {
      lines.push('', 'After:')
      for (const ev of afterEvents) {
        const text = extractEventText(ev)
        lines.push(
          `- seq ${ev.seq} | ${ev.type} | ${formatTime(ev.time)}${text.length > 0 ? `\n  ${buildSnippetSimple(text, '', 200)}` : ''}`,
        )
      }
    }
    return truncateUtf8(lines.join('\n'), MAX_EVENT_READ_BYTES)
  }

  private async executeCrossWorkspaceSearch(
    rawArgs: unknown,
    exec: ToolRunContext,
  ): Promise<string> {
    const args = assertObjectArgs(rawArgs)
    const caller = this.callerSessionOf(exec)
    const callerId = sessionIdOf(caller)
    const callerWorkspaceId = this.resolveWorkspaceIdForSessionSync(caller)
    const effective = this.resolveEffective(callerId, callerWorkspaceId)
    if (!effective.crossWorkspaceToolVisible) {
      return JSON.stringify({
        ok: false,
        reason: 'cross_workspace_disabled',
        hint: 'Cross-workspace search is not enabled for the current session.',
      })
    }
    if (typeof args.query !== 'string' || args.query.trim().length === 0) {
      throw new Error('query must be a non-empty string')
    }
    const limit = parseOptionalIntInRange(
      args.limit,
      'limit',
      10,
      1,
      MAX_TOOL_LIMIT,
    )
    const matchesPerSession = parseOptionalIntInRange(
      args.matches_per_session,
      'matches_per_session',
      DEFAULT_TOOL_MATCHES_PER_SESSION,
      1,
      MAX_MATCHES_PER_SESSION,
    )
    const eventTypes = parseOptionalStringArray(
      args.event_types,
      'event_types',
      32,
    )
    const surfaces = parseOptionalSurfaces(args.surfaces)
    const cursor =
      typeof args.cursor === 'string' && args.cursor.length > 0
        ? args.cursor
        : undefined
    const readableSet = new Set(effective.readableCrossWorkspaceIds)
    const requestedIds = parseOptionalStringArray(
      args.workspace_ids,
      'workspace_ids',
      32,
    )
    const hasRequestedIds =
      requestedIds !== undefined && requestedIds.length > 0
    const targetWorkspaceIds: string[] = []
    const skipped: Array<{ id: string; reason: string }> = []
    if (hasRequestedIds) {
      const enabledIds = this.getEnabledWorkspaceIdSet()
      const knownIds = new Set<string>(enabledIds)
      const registry = this.ctx.get('workspaceRegistry')
      for (const ws of safeListWorkspaces(registry)) {
        knownIds.add(String(ws.id))
      }
      for (const id of this.policyStore.listWorkspacePolicies().keys()) {
        knownIds.add(id)
      }
      const seenTarget = new Set<string>()
      const seenSkipped = new Set<string>()
      for (const id of requestedIds) {
        if (readableSet.has(id)) {
          if (!seenTarget.has(id)) {
            seenTarget.add(id)
            targetWorkspaceIds.push(id)
          }
          continue
        }
        if (seenSkipped.has(id)) continue
        seenSkipped.add(id)
        if (id === callerWorkspaceId) {
          skipped.push({
            id,
            reason: 'current workspace; use session_search instead',
          })
        } else if (!knownIds.has(id)) {
          skipped.push({ id, reason: 'workspace not found' })
        } else if (!enabledIds.has(id)) {
          skipped.push({ id, reason: 'workspace not indexed' })
        } else {
          skipped.push({ id, reason: 'cross-workspace reading disabled' })
        }
      }
    } else {
      targetWorkspaceIds.push(...readableSet)
    }
    if (targetWorkspaceIds.length === 0) {
      if (!hasRequestedIds) {
        return 'No matching sessions found.\nNote: no other indexed workspaces are currently available for cross-workspace reading.'
      }
      const skippedSummary = skipped
        .map((entry) => `${entry.id} (${entry.reason})`)
        .join(', ')
      const lines = [
        'No matching sessions found.',
        `Skipped workspace_ids: ${skippedSummary}.`,
      ]
      if (readableSet.size === 0) {
        lines.push(
          'Note: no other indexed workspaces are currently available for cross-workspace reading.',
        )
      }
      return lines.join('\n')
    }
    const controller = getWorkspaceSearchController(this.ctx)
    if (controller === undefined) {
      return JSON.stringify({
        ok: false,
        reason: 'search_engine_unavailable',
      })
    }
    const res = await controller.searchSessionsAdvanced(
      {
        query: args.query,
        workspaceIds: targetWorkspaceIds,
        limit,
        matchesPerSession,
        ...(cursor === undefined ? {} : { cursor }),
        ...(eventTypes === undefined ? {} : { eventTypes }),
        ...(surfaces === undefined ? {} : { surfaces }),
      },
      { signal: exec.signal },
    )
    const titleMap = this.workspaceTitleMap()
    const enriched = res.items.map((hit) => ({
      ...hit,
      workspaceTitle:
        hit.workspaceTitle ?? titleMap.get(hit.workspaceId) ?? null,
    }))
    const output = formatSessionSearchOutput(enriched, res.nextCursor, true)
    if (skipped.length === 0) return output
    const skippedSummary = skipped
      .map((entry) => `${entry.id} (${entry.reason})`)
      .join(', ')
    return `${output}\nNote: skipped workspace_ids: ${skippedSummary}.`
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.detachToolsService()
    this.detachSystemPrompt()
    this.detachIndexStateListener()
    for (const unsub of this.disposers.splice(0)) {
      try {
        unsub()
      } catch {
        // Disposers are best-effort during shutdown.
      }
    }
    for (const agent of this.activeAgents) {
      this.registry.delete(agent)
    }
    this.activeAgents.clear()
    this.compactedSessions.clear()
    this.externalPanelHosts.clear()
    this.hostListeners.clear()
    await this.policyStore.close()
  }
}

function formatSessionSearchOutput(
  items: readonly AdvancedSearchSessionHit[],
  nextCursor: string | null,
  includeWorkspace: boolean,
): string {
  if (items.length === 0) return 'No matching sessions found.'
  const lines: string[] = [`Session search results (${items.length}):`]
  for (const [index, hit] of items.entries()) {
    const wsSuffix = includeWorkspace
      ? ` | workspaceId=${hit.workspaceId} | workspaceTitle=${hit.workspaceTitle ?? 'untitled'}`
      : ''
    const matches =
      hit.matches && hit.matches.length > 0 ? hit.matches : [hit.bestMatch]
    const totalMatches = Math.max(hit.matchCount, matches.length)
    lines.push(
      '',
      `${index + 1}. Session ${hit.sessionId} — ${hit.title ?? 'untitled'}${wsSuffix}`,
    )
    if (matches.length === 1) {
      const m = matches[0]!
      lines.push(
        `   Match (1 of ${totalMatches}): seq ${m.seq} | ${m.type} | ${m.surface} | ${formatTime(m.time)}`,
        `   Snippet: ${m.snippet}`,
      )
    } else {
      lines.push(`   Matches (${matches.length} of ${totalMatches}):`)
      for (const m of matches) {
        lines.push(
          `   - seq ${m.seq} | ${m.type} | ${m.surface} | ${formatTime(m.time)}`,
          `     Snippet: ${m.snippet}`,
        )
      }
    }
  }
  if (nextCursor !== null) {
    lines.push('', `Next cursor: ${nextCursor}`)
  }
  const output = lines.join('\n')
  if (Buffer.byteLength(output, 'utf8') <= MAX_TOOL_SEARCH_OUTPUT_BYTES) {
    return output
  }
  const suffix =
    nextCursor !== null
      ? `\n... [truncated at 24 KiB limit; lower limit or matches_per_session to see more]\nNext cursor: ${nextCursor}`
      : '\n... [truncated at 24 KiB limit; lower limit or matches_per_session to see more]'
  return truncateUtf8(output, MAX_TOOL_SEARCH_OUTPUT_BYTES, suffix)
}

function formatEventSearchOutput(
  sessionId: string,
  title: string | null,
  items: readonly AdvancedSearchEventHit[],
  nextCursor: string | null,
  totalMatched: number,
): string {
  const lines: string[] = [`Session ${sessionId} — ${title ?? 'untitled'}`]
  if (items.length === 0) {
    lines.push('', 'No matching events found.')
    return lines.join('\n')
  }
  lines.push('', `Event search results (${items.length} of ${totalMatched}):`)
  for (const [index, hit] of items.entries()) {
    lines.push(
      `${index + 1}. seq ${hit.seq} | ${hit.type} | ${hit.surface} | ${formatTime(hit.time)}`,
      `   Snippet: ${hit.snippet}`,
    )
  }
  if (nextCursor !== null) {
    lines.push('', `Next cursor: ${nextCursor}`)
  }
  return lines.join('\n')
}

function safeListWorkspaces(
  registry: WorkspaceRegistry | undefined,
): readonly Workspace[] {
  if (registry === undefined) return []
  try {
    return [...registry.list()]
  } catch {
    return []
  }
}

function isSession(value: unknown): value is Session {
  if (typeof value !== 'object' || value === null) return false
  const rec = value as Record<string, unknown>
  return (
    typeof rec.header === 'object' &&
    rec.header !== null &&
    'id' in (rec.header as Record<string, unknown>)
  )
}

function isAgent(value: unknown): value is Agent {
  if (typeof value !== 'object' || value === null) return false
  return isSession((value as Record<string, unknown>).session)
}

/** Narrow validation error helper for route handlers. */
export function assertValidCrossWorkspaceMode(
  value: unknown,
  field: string,
): 'inherit' | 'enabled' | 'disabled' {
  if (value === 'inherit' || value === 'enabled' || value === 'disabled') {
    return value
  }
  throw new SessionManagerError(
    'invalid_request',
    `${field} must be "inherit", "enabled", or "disabled".`,
  )
}
