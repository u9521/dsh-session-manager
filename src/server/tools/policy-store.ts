/**
 * Three-layer model search tool policy store (`session_manager_search_tools`, v1).
 *
 * Completely decoupled from the SQLite search index database so clearing or
 * rebuilding search indexes never erases tool exposure policies.
 */
import { z } from 'zod'
import {
  defineDomain,
  domainTable,
  type Domain,
  type DomainFacility,
} from '@deepseek-ai/dsh-storage-domain'
import type {
  CrossWorkspaceMode,
  EffectiveToolPolicy,
  SearchToolGlobalPolicy,
  SearchToolSessionPolicy,
  SearchToolWorkspacePolicy,
} from '../../types.ts'

/** Zod schema for per-workspace or per-session override modes. */
export const crossWorkspaceModeSchema = z.enum([
  'inherit',
  'enabled',
  'disabled',
])

/** Zod schema for global model search tool policy settings. */
export const searchToolGlobalPolicySchema = z.object({
  toolsEnabled: z.boolean(),
  onlyIndexedWorkspaces: z.boolean(),
  allowCrossWorkspaceByDefault: z.boolean(),
  allowCurrentSessionSearch: z.boolean().default(true),
  updatedAt: z.number(),
})

/** Zod schema for per-workspace model search tool policy settings. */
export const searchToolWorkspacePolicySchema = z.object({
  toolDisabledOverride: z.boolean(),
  allowCrossWorkspaceRead: z.boolean(),
  crossWorkspaceEnabled: crossWorkspaceModeSchema,
  currentSessionSearchEnabled: crossWorkspaceModeSchema.default('inherit'),
  updatedAt: z.number(),
})

/** Zod schema for per-session cross-workspace search overrides. */
export const searchToolSessionPolicySchema = z.object({
  crossWorkspaceMode: crossWorkspaceModeSchema,
  updatedAt: z.number(),
})

/** Return the safe default global policy (search tools disabled until opted in). */
export function defaultSearchToolGlobalPolicy(): SearchToolGlobalPolicy {
  return {
    toolsEnabled: false,
    onlyIndexedWorkspaces: true,
    allowCrossWorkspaceByDefault: false,
    allowCurrentSessionSearch: true,
    updatedAt: 0,
  }
}

/** Return the default per-workspace policy inheriting global settings. */
export function defaultSearchToolWorkspacePolicy(): SearchToolWorkspacePolicy {
  return {
    toolDisabledOverride: false,
    allowCrossWorkspaceRead: true,
    crossWorkspaceEnabled: 'inherit',
    currentSessionSearchEnabled: 'inherit',
    updatedAt: 0,
  }
}

/** Return the default per-session policy inheriting workspace/global settings. */
export function defaultSearchToolSessionPolicy(): SearchToolSessionPolicy {
  return {
    crossWorkspaceMode: 'inherit',
    updatedAt: 0,
  }
}

/** Storage domain specification for persisting search tool policies independently of the index DB. */
export const SEARCH_TOOLS_POLICY_DOMAIN_SPEC = defineDomain({
  name: 'session_manager_search_tools',
  version: 1,
  invalidRecords: 'backup-and-skip',
  global: {
    schema: searchToolGlobalPolicySchema,
    initial: defaultSearchToolGlobalPolicy(),
  },
  tables: {
    workspaces: domainTable<string, SearchToolWorkspacePolicy>(
      searchToolWorkspacePolicySchema,
    ),
    sessions: domainTable<string, SearchToolSessionPolicy>(
      searchToolSessionPolicySchema,
    ),
  },
})

type PolicyDomain = Domain<typeof SEARCH_TOOLS_POLICY_DOMAIN_SPEC>

export interface PolicyWorkspaceState {
  readonly id: string
  readonly indexEnabled: boolean
  readonly allowCrossWorkspaceRead: boolean
}

export interface PolicyInput {
  readonly workspaceId: string
  readonly workspaceIndexEnabled: boolean
  readonly global: SearchToolGlobalPolicy
  readonly workspace: SearchToolWorkspacePolicy
  readonly session: SearchToolSessionPolicy
  readonly allWorkspaces: readonly PolicyWorkspaceState[]
}

/** Event emitted whenever global, workspace, or session search tool policies change. */
export interface PolicyChangedEvent {
  readonly scope: 'global' | 'workspace' | 'session' | 'delete' | 'host'
  readonly workspaceId?: string
  readonly sessionId?: string
  readonly sessionIds?: readonly string[]
}

/**
 * Resolve effective tool visibility and readable cross-workspace IDs
 * from the three-layer global/workspace/session policy model.
 */
export function resolveEffectiveToolPolicy(
  input: PolicyInput,
): EffectiveToolPolicy {
  const wsIndexed = input.workspaceIndexEnabled
  const baseEligible =
    input.global.toolsEnabled &&
    !input.workspace.toolDisabledOverride &&
    (!input.global.onlyIndexedWorkspaces || wsIndexed)

  let currentSessionSearchVisible = false
  let currentSessionOnlyMode = false
  if (baseEligible) {
    // Rule A: when workspace-level cross-session search is enabled, current session search is always allowed.
    currentSessionSearchVisible = true
    currentSessionOnlyMode = false
  } else if (
    input.global.toolsEnabled &&
    !input.workspace.toolDisabledOverride
  ) {
    // Rule B: unindexed workspace with onlyIndexedWorkspaces=true falls back to global/workspace self-search policy.
    const wsSelfAllowed =
      input.workspace.currentSessionSearchEnabled === 'inherit'
        ? input.global.allowCurrentSessionSearch
        : input.workspace.currentSessionSearchEnabled === 'enabled'
    currentSessionSearchVisible = wsSelfAllowed
    currentSessionOnlyMode = wsSelfAllowed
  }

  const wsCrossDefault =
    input.workspace.crossWorkspaceEnabled === 'inherit'
      ? input.global.allowCrossWorkspaceByDefault
      : input.workspace.crossWorkspaceEnabled === 'enabled'

  const crossWorkspaceEnabled =
    baseEligible &&
    (input.session.crossWorkspaceMode === 'inherit'
      ? wsCrossDefault
      : input.session.crossWorkspaceMode === 'enabled')

  return {
    baseToolsVisible: baseEligible,
    currentSessionSearchVisible,
    currentSessionOnlyMode,
    workspaceSearchIndexed: wsIndexed,
    crossWorkspaceToolVisible: crossWorkspaceEnabled,
    readableCrossWorkspaceIds: input.allWorkspaces
      .filter(
        (w) =>
          w.id !== input.workspaceId &&
          w.indexEnabled &&
          w.allowCrossWorkspaceRead,
      )
      .map((w) => w.id),
  }
}

function normalizeGlobal(
  value: Partial<SearchToolGlobalPolicy> | undefined,
  fallback: SearchToolGlobalPolicy = defaultSearchToolGlobalPolicy(),
): SearchToolGlobalPolicy {
  return {
    toolsEnabled: Boolean(value?.toolsEnabled ?? fallback.toolsEnabled),
    onlyIndexedWorkspaces: Boolean(
      value?.onlyIndexedWorkspaces ?? fallback.onlyIndexedWorkspaces,
    ),
    allowCrossWorkspaceByDefault: Boolean(
      value?.allowCrossWorkspaceByDefault ??
      fallback.allowCrossWorkspaceByDefault,
    ),
    allowCurrentSessionSearch: Boolean(
      value?.allowCurrentSessionSearch ?? fallback.allowCurrentSessionSearch,
    ),
    updatedAt:
      typeof value?.updatedAt === 'number' && Number.isFinite(value.updatedAt)
        ? value.updatedAt
        : fallback.updatedAt,
  }
}

function normalizeWorkspace(
  value: Partial<SearchToolWorkspacePolicy> | undefined,
  fallback: SearchToolWorkspacePolicy = defaultSearchToolWorkspacePolicy(),
): SearchToolWorkspacePolicy {
  return {
    toolDisabledOverride: Boolean(
      value?.toolDisabledOverride ?? fallback.toolDisabledOverride,
    ),
    allowCrossWorkspaceRead: Boolean(
      value?.allowCrossWorkspaceRead ?? fallback.allowCrossWorkspaceRead,
    ),
    crossWorkspaceEnabled: normalizeMode(
      value?.crossWorkspaceEnabled,
      fallback.crossWorkspaceEnabled,
    ),
    currentSessionSearchEnabled: normalizeMode(
      value?.currentSessionSearchEnabled,
      fallback.currentSessionSearchEnabled,
    ),
    updatedAt:
      typeof value?.updatedAt === 'number' && Number.isFinite(value.updatedAt)
        ? value.updatedAt
        : fallback.updatedAt,
  }
}

function normalizeSession(
  value: Partial<SearchToolSessionPolicy> | undefined,
  fallback: SearchToolSessionPolicy = defaultSearchToolSessionPolicy(),
): SearchToolSessionPolicy {
  return {
    crossWorkspaceMode: normalizeMode(
      value?.crossWorkspaceMode,
      fallback.crossWorkspaceMode,
    ),
    updatedAt:
      typeof value?.updatedAt === 'number' && Number.isFinite(value.updatedAt)
        ? value.updatedAt
        : fallback.updatedAt,
  }
}

function normalizeMode(
  value: unknown,
  fallback: CrossWorkspaceMode,
): CrossWorkspaceMode {
  return value === 'inherit' || value === 'enabled' || value === 'disabled'
    ? value
    : fallback
}

/**
 * Persistent store for global, workspace, and session tool policies.
 * Operates cleanly in-memory when `storageDomain` is unavailable and
 * hydrates/persists automatically once `storageDomain` attaches.
 */
export class SearchToolPolicyStore {
  private domain: PolicyDomain | undefined
  private facility: DomainFacility | undefined
  private globalPolicy: SearchToolGlobalPolicy = defaultSearchToolGlobalPolicy()
  private readonly workspacePolicies = new Map<
    string,
    SearchToolWorkspacePolicy
  >()
  private readonly sessionPolicies = new Map<string, SearchToolSessionPolicy>()
  private readonly listeners = new Set<(event: PolicyChangedEvent) => void>()
  private closed = false

  async attachStorageDomain(storageDomain?: DomainFacility): Promise<void> {
    if (this.closed) return
    this.facility = storageDomain
    if (this.domain !== undefined) {
      try {
        await this.domain.close()
      } catch {
        // Best-effort close; the previous domain is discarded anyway.
      }
      this.domain = undefined
    }
    if (
      storageDomain === undefined ||
      typeof storageDomain.open !== 'function'
    ) {
      return
    }
    try {
      const opened = await storageDomain.open(SEARCH_TOOLS_POLICY_DOMAIN_SPEC)
      if (this.closed) {
        try {
          await opened.close()
        } catch {
          // Best-effort close of a domain opened after shutdown began.
        }
        return
      }
      this.domain = opened
      await this.hydrateAndMerge(opened)
    } catch {
      // Remain functional in memory if the storage medium fails to open.
    }
  }

  private async hydrateAndMerge(domain: PolicyDomain): Promise<void> {
    const storedGlobal = normalizeGlobal(domain.global.get())
    if (storedGlobal.updatedAt >= this.globalPolicy.updatedAt) {
      this.globalPolicy = storedGlobal
    } else {
      await domain.global.set(this.globalPolicy)
    }

    const wsTable = domain.table('workspaces')
    for (const [id, value] of wsTable.entries()) {
      const stored = normalizeWorkspace(value)
      const mem = this.workspacePolicies.get(id)
      if (mem === undefined || stored.updatedAt >= mem.updatedAt) {
        this.workspacePolicies.set(id, stored)
      } else {
        await wsTable.put(id, mem)
      }
    }
    for (const [id, mem] of this.workspacePolicies) {
      if (wsTable.get(id) === undefined) {
        await wsTable.put(id, mem)
      }
    }

    const sessionTable = domain.table('sessions')
    for (const [id, value] of sessionTable.entries()) {
      const stored = normalizeSession(value)
      const mem = this.sessionPolicies.get(id)
      if (mem === undefined || stored.updatedAt >= mem.updatedAt) {
        this.sessionPolicies.set(id, stored)
      } else {
        await sessionTable.put(id, mem)
      }
    }
    for (const [id, mem] of this.sessionPolicies) {
      if (sessionTable.get(id) === undefined) {
        await sessionTable.put(id, mem)
      }
    }

    this.emit({ scope: 'global' })
  }

  detachStorageDomain(storageDomain?: DomainFacility): void {
    if (storageDomain !== undefined && this.facility !== storageDomain) return
    const old = this.domain
    this.domain = undefined
    this.facility = undefined
    if (old !== undefined) {
      void old.close().catch(() => {})
    }
  }

  /** Return a shallow copy of the current global search tool policy. */
  getGlobalPolicy(): SearchToolGlobalPolicy {
    return { ...this.globalPolicy }
  }

  /** Merge and persist a partial update to the global search tool policy. */
  async setGlobalPolicy(
    patch: Partial<
      Pick<
        SearchToolGlobalPolicy,
        | 'toolsEnabled'
        | 'onlyIndexedWorkspaces'
        | 'allowCrossWorkspaceByDefault'
        | 'allowCurrentSessionSearch'
      >
    >,
  ): Promise<SearchToolGlobalPolicy> {
    const next = normalizeGlobal(
      { ...patch, updatedAt: Date.now() },
      this.globalPolicy,
    )
    this.globalPolicy = next
    if (this.domain !== undefined) {
      await this.domain.global.set(next)
    }
    this.emit({ scope: 'global' })
    return { ...next }
  }

  /** Return the policy for a workspace, or defaults when none is stored. */
  getWorkspacePolicy(workspaceId: string): SearchToolWorkspacePolicy {
    const stored = this.workspacePolicies.get(workspaceId)
    return stored === undefined
      ? defaultSearchToolWorkspacePolicy()
      : { ...stored }
  }

  /** Return a snapshot map of all stored per-workspace policies. */
  listWorkspacePolicies(): Map<string, SearchToolWorkspacePolicy> {
    const out = new Map<string, SearchToolWorkspacePolicy>()
    for (const [id, policy] of this.workspacePolicies) {
      out.set(id, { ...policy })
    }
    return out
  }

  /** Merge and persist a partial update to a workspace's search tool policy. */
  async setWorkspacePolicy(
    workspaceId: string,
    patch: Partial<
      Pick<
        SearchToolWorkspacePolicy,
        | 'toolDisabledOverride'
        | 'allowCrossWorkspaceRead'
        | 'crossWorkspaceEnabled'
        | 'currentSessionSearchEnabled'
      >
    >,
  ): Promise<SearchToolWorkspacePolicy> {
    const prev = this.getWorkspacePolicy(workspaceId)
    const next = normalizeWorkspace({ ...patch, updatedAt: Date.now() }, prev)
    this.workspacePolicies.set(workspaceId, next)
    if (this.domain !== undefined) {
      await this.domain.table('workspaces').put(workspaceId, next)
    }
    this.emit({ scope: 'workspace', workspaceId })
    return { ...next }
  }

  /** Return the policy for a session, or defaults when none is stored. */
  getSessionPolicy(sessionId: string): SearchToolSessionPolicy {
    const stored = this.sessionPolicies.get(sessionId)
    return stored === undefined
      ? defaultSearchToolSessionPolicy()
      : { ...stored }
  }

  /** Merge and persist a partial update to a session's cross-workspace override. */
  async setSessionPolicy(
    sessionId: string,
    patch: Partial<SearchToolSessionPolicy>,
  ): Promise<SearchToolSessionPolicy> {
    const prev = this.getSessionPolicy(sessionId)
    const next = normalizeSession({ ...patch, updatedAt: Date.now() }, prev)
    this.sessionPolicies.set(sessionId, next)
    if (this.domain !== undefined) {
      await this.domain.table('sessions').put(sessionId, next)
    }
    this.emit({ scope: 'session', sessionId })
    return { ...next }
  }

  /** Delete stored session policies for permanently removed sessions. */
  async deleteSessionPolicies(sessionIds: readonly string[]): Promise<void> {
    const deleted: string[] = []
    const table =
      this.domain !== undefined ? this.domain.table('sessions') : undefined
    for (const rawId of sessionIds) {
      const id = String(rawId)
      const hadMemory = this.sessionPolicies.delete(id)
      const hadDomain = table !== undefined && table.get(id) !== undefined
      if (hadDomain) {
        await table.delete(id)
      }
      if (hadMemory || hadDomain) {
        deleted.push(id)
      }
    }
    if (deleted.length > 0) {
      this.emit({ scope: 'delete', sessionIds: deleted })
    }
  }

  /** Subscribe to policy changes and return an unsubscribe callback. */
  onPolicyChanged(listener: (event: PolicyChangedEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(event: PolicyChangedEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event)
      } catch {
        // Listener failures must not break policy persistence.
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const old = this.domain
    this.domain = undefined
    this.facility = undefined
    this.listeners.clear()
    if (old !== undefined) {
      try {
        await old.close()
      } catch {
        // Best-effort close; the store is already marked closed.
      }
    }
  }
}
