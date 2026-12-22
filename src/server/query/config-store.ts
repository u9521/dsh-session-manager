/**
 * Durable workspace search-index configuration store (v1).
 *
 * Primary persistence uses `@deepseek-ai/dsh-storage-domain`
 * (`session_manager_search`, version 1). When `ctx.storageDomain` is
 * unavailable, it persists through the isolated worker's
 * `workspace_index_config_fallback` table so the main thread never touches
 * `DatabaseSync`.
 */
import { z } from 'zod'
import {
  defineDomain,
  domainTable,
  type Domain,
  type DomainFacility,
} from '@deepseek-ai/dsh-storage-domain'
import type { WorkspaceIndexConfig } from '../../types.ts'
import type { FallbackWorkspaceConfigRow } from './db.ts'

export const workspaceIndexConfigSchema = z.object({
  enabled: z.boolean(),
  includeToolResult: z.boolean(),
  updatedAt: z.number(),
})

export const SEARCH_CONFIG_DOMAIN_SPEC = defineDomain({
  name: 'session_manager_search',
  version: 1,
  invalidRecords: 'backup-and-skip',
  tables: {
    workspaces: domainTable<string, WorkspaceIndexConfig>(
      workspaceIndexConfigSchema,
    ),
  },
})

type SearchConfigDomain = Domain<typeof SEARCH_CONFIG_DOMAIN_SPEC>

/** Async fallback persistence interface (satisfied by `QueryWorkerClient`). */
export interface FallbackConfigBackend {
  listFallbackWorkspaceConfigs(): Promise<FallbackWorkspaceConfigRow[]>
  upsertFallbackWorkspaceConfig(
    config: FallbackWorkspaceConfigRow,
  ): Promise<{ updated: boolean }>
  deleteFallbackWorkspaceConfig(
    workspaceId: string,
  ): Promise<{ deleted: boolean }>
}

export function defaultWorkspaceIndexConfig(): WorkspaceIndexConfig {
  return {
    enabled: false,
    includeToolResult: false,
    updatedAt: 0,
  }
}

function normalizeConfig(value: WorkspaceIndexConfig): WorkspaceIndexConfig {
  return {
    enabled: Boolean(value.enabled),
    includeToolResult: Boolean(value.includeToolResult),
    updatedAt: Number.isFinite(value.updatedAt) ? value.updatedAt : 0,
  }
}

/**
 * In-memory workspace index configuration with durable write-through.
 *
 * The storage domain is authoritative when available; the worker's fallback
 * table is used when it is missing or fails to open, and is also mirrored on
 * every write. Attaching a domain later merges both sources by newest
 * `updatedAt` so toggles made while only the fallback existed are preserved.
 */
export class WorkspaceIndexConfigStore {
  private readonly configs = new Map<string, WorkspaceIndexConfig>()
  private fallback: FallbackConfigBackend | undefined
  private domain: SearchConfigDomain | undefined
  private storageDomainFacility: DomainFacility | undefined
  private closed = false

  /** Bind the fallback backend and optional storage domain, then load state. */
  async open(
    fallback: FallbackConfigBackend | undefined,
    storageDomain?: DomainFacility,
  ): Promise<void> {
    this.fallback = fallback
    this.closed = false
    await this.attachStorageDomain(storageDomain)
  }

  /**
   * Open (or re-open) the storage domain and merge it with the fallback table.
   * Falls back to the worker table when the domain is unavailable or fails.
   */
  async attachStorageDomain(storageDomain?: DomainFacility): Promise<void> {
    if (this.closed) return
    this.storageDomainFacility = storageDomain
    if (
      storageDomain !== undefined &&
      typeof storageDomain.open === 'function'
    ) {
      if (this.domain !== undefined) {
        try {
          await this.domain.close()
        } catch {
          // Best-effort close of the previous domain; reopening replaces it.
        }
        this.domain = undefined
      }
      try {
        const opened = await storageDomain.open(SEARCH_CONFIG_DOMAIN_SPEC)
        if (this.closed) {
          try {
            await opened.close()
          } catch {
            // Store closed while opening; discard the late domain handle.
          }
          return
        }
        this.domain = opened
        await this.mergeDomainAndFallback(opened)
        return
      } catch {
        // Fall back to worker SQLite fallback table when storageDomain fails.
      }
    }
    await this.loadFromFallback()
  }

  /**
   * When `storageDomain` attaches (initially or late), preserve any entries
   * that exist only in the fallback table (or have a newer `updatedAt`) and
   * write them back into the domain so no toggle is silently lost.
   */
  private async mergeDomainAndFallback(
    domain: SearchConfigDomain,
  ): Promise<void> {
    const merged = new Map<string, WorkspaceIndexConfig>()
    const table = domain.table('workspaces')
    for (const [workspaceId, value] of table.entries()) {
      merged.set(workspaceId, normalizeConfig(value))
    }

    if (this.fallback !== undefined) {
      let fallbackRows: FallbackWorkspaceConfigRow[] = []
      try {
        fallbackRows = await this.fallback.listFallbackWorkspaceConfigs()
      } catch {
        // Unreadable fallback rows must not block using the domain state.
        fallbackRows = []
      }
      for (const row of fallbackRows) {
        const candidate: WorkspaceIndexConfig = normalizeConfig({
          enabled: row.enabled,
          includeToolResult: row.includeToolResult,
          updatedAt: row.updatedAt,
        })
        const existing = merged.get(row.workspaceId)
        if (
          existing === undefined ||
          candidate.updatedAt > existing.updatedAt
        ) {
          merged.set(row.workspaceId, candidate)
          await table.put(row.workspaceId, candidate)
        }
      }
    }

    if (this.closed) return
    this.configs.clear()
    for (const [id, cfg] of merged) {
      this.configs.set(id, cfg)
    }
  }

  private async loadFromFallback(): Promise<void> {
    if (this.fallback === undefined) return
    const rows = await this.fallback.listFallbackWorkspaceConfigs()
    if (this.closed) return
    this.configs.clear()
    for (const row of rows) {
      this.configs.set(
        row.workspaceId,
        normalizeConfig({
          enabled: row.enabled,
          includeToolResult: row.includeToolResult,
          updatedAt: row.updatedAt,
        }),
      )
    }
  }

  /**
   * Reload persisted configuration from the active backend (used after
   * detecting cross-process changes via `PRAGMA data_version`).
   */
  async reloadFromPersistence(): Promise<void> {
    if (this.closed) return
    if (this.domain !== undefined) {
      await this.mergeDomainAndFallback(this.domain)
      return
    }
    if (this.storageDomainFacility !== undefined) {
      await this.attachStorageDomain(this.storageDomainFacility)
      return
    }
    await this.loadFromFallback()
  }

  /** Current config for a workspace, or disabled defaults when unset. */
  get(workspaceId: string): WorkspaceIndexConfig {
    const existing = this.configs.get(workspaceId)
    return existing === undefined
      ? defaultWorkspaceIndexConfig()
      : { ...existing }
  }

  /** Whether a persisted config entry exists for this workspace. */
  has(workspaceId: string): boolean {
    return this.configs.has(workspaceId)
  }

  /** Defensive copy of all configured workspaces. */
  entries(): Array<[string, WorkspaceIndexConfig]> {
    return [...this.configs.entries()].map(([id, cfg]) => [id, { ...cfg }])
  }

  /** Ids of workspaces whose index is enabled. */
  enabledWorkspaceIds(): string[] {
    const ids: string[] = []
    for (const [id, cfg] of this.configs) {
      if (cfg.enabled) ids.push(id)
    }
    return ids
  }

  /** Whether the workspace index is enabled. */
  isEnabled(workspaceId: string): boolean {
    return this.configs.get(workspaceId)?.enabled === true
  }

  /** Persist one config to the active backend and update the cache. */
  async set(workspaceId: string, config: WorkspaceIndexConfig): Promise<void> {
    const copy = normalizeConfig(config)
    if (this.domain !== undefined) {
      await this.domain.table('workspaces').put(workspaceId, copy)
      if (this.fallback !== undefined) {
        // Mirror best-effort; the domain remains authoritative on merge.
        await this.fallback
          .upsertFallbackWorkspaceConfig({
            workspaceId,
            enabled: copy.enabled,
            includeToolResult: copy.includeToolResult,
            updatedAt: copy.updatedAt,
          })
          .catch(() => {})
      }
    } else if (this.fallback !== undefined) {
      await this.fallback.upsertFallbackWorkspaceConfig({
        workspaceId,
        enabled: copy.enabled,
        includeToolResult: copy.includeToolResult,
        updatedAt: copy.updatedAt,
      })
    }
    this.configs.set(workspaceId, copy)
  }

  /** Remove one workspace config from the active backend and the cache. */
  async delete(workspaceId: string): Promise<void> {
    if (this.domain !== undefined) {
      await this.domain.table('workspaces').delete(workspaceId)
      if (this.fallback !== undefined) {
        // Mirror best-effort; merge resolves any stale fallback row by timestamp.
        await this.fallback
          .deleteFallbackWorkspaceConfig(workspaceId)
          .catch(() => {})
      }
    } else if (this.fallback !== undefined) {
      await this.fallback.deleteFallbackWorkspaceConfig(workspaceId)
    }
    this.configs.delete(workspaceId)
  }

  /** Close the storage domain and drop backend references. */
  async close(): Promise<void> {
    this.closed = true
    if (this.domain !== undefined) {
      const domain = this.domain
      this.domain = undefined
      try {
        await domain.close()
      } catch {
        // Best-effort close: shutdown must release references even on failure.
      }
    }
    this.fallback = undefined
    this.storageDomainFacility = undefined
  }
}
