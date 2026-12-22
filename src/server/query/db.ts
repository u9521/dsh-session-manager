/**
 * Schema v1 SQLite + contentless FTS5 storage layer built on `node:sqlite`.
 *
 * Zero `@deepseek-ai/*` runtime dependencies so this runs directly inside the
 * isolated `worker_threads` single-writer worker.
 *
 * IMPORTANT: SQLite 3.54.1 disables double-quoted string literals (DQS).
 * Every SQL string literal in this module MUST use single quotes (`'...'`).
 */
import { mkdirSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  estimateBucketsIndexBytes,
  extractSessionBuckets,
  type RawSessionExtractInput,
} from './extractor.ts'
import {
  ALL_FTS_BUCKET_COLUMNS,
  FTS_TOKENIZER_NAME,
  TOKENIZER_VERSION,
  buildBucketFtsMatchQuery,
  tokenizeForIndex,
  type FtsBucketColumn,
} from './tokenizer-core.ts'

export type JournalMode = 'wal' | 'delete' | 'truncate' | 'persist'

export const SEARCH_SCHEMA_VERSION = '1'
export const AUTO_OPTIMIZE_DELETED_THRESHOLD = 50
export const FULL_VACUUM_FRAGMENTATION_RATIO = 0.3
export const FULL_VACUUM_MIN_RECLAIMABLE_BYTES = 8 * 1024 * 1024
export const DEFAULT_INCREMENTAL_VACUUM_PAGES = 512
export const MAX_SQL_IN_CHUNK = 500
export const MAX_CANDIDATE_LIMIT = 500

const REQUIRED_V1_TABLES = [
  'search_meta',
  'workspace_generation',
  'workspace_index_config_fallback',
  'indexed_sessions',
  'indexed_session_fts',
] as const

const DROP_ORDER_TABLES = [
  'indexed_docs',
  'indexed_session_fts',
  'indexed_sessions',
  'workspace_generation',
  'workspace_index_config_fallback',
  'search_meta',
] as const

const VALID_BUCKET_COLUMNS = new Set<string>(ALL_FTS_BUCKET_COLUMNS)

export interface OpenSearchDatabaseOptions {
  journalMode?: JournalMode
  tokenizerVersion?: string
  busyTimeoutMs?: number
}

export interface SearchDbStats {
  dbPath: string | null
  dbSizeBytes: number
  logicalIndexBytes: number
  reclaimableBytes: number
  pageCount: number
  freelistPages: number
  pageSize: number
  schemaVersion: string
  tokenizerVersion: string
  lastOptimizeAt: number | null
  lastVacuumAt: number | null
  deletedSinceOptimize: number
}

export interface IndexedSessionRow {
  ftsRowid: number
  sessionId: string
  workspaceId: string
  cwd: string | null
  title: string
  origin: string | null
  parentSession: string | null
  createdAt: number
  isSeeded: boolean
  delegationDepth: number | null
  agentPreset: string | null
  version: number
  revision: string
  live: boolean
  persisted: boolean
  lastIndexedSeq: number
  eventCount: number
  toolResultIndexed: boolean
  indexedBytesEstimate: number
  tokenizerVersion: string
  sessionGeneration: number
  indexedAt: number
}

export interface CandidateSessionHit extends IndexedSessionRow {
  /** FTS5 BM25 score (negative; lower = stronger match). */
  bm25Score: number
}

export interface QueryCandidatesInput {
  ftsMatch: string
  columns?: readonly FtsBucketColumn[]
  workspaceIds?: readonly string[]
  origins?: readonly string[]
  limit: number
}

export interface WrittenSessionResult {
  sessionId: string
  workspaceId: string
  ftsRowid: number
  sessionGeneration: number
  lastIndexedSeq: number
  eventCount: number
  indexedBytesEstimate: number
  dedupedToolCallCount: number
  droppedNoisyChars: number
}

export interface WriteSessionsBatchResult {
  writtenCount: number
  deletedCount: number
  workspaceGenerations: Record<string, number>
  sessions: WrittenSessionResult[]
  deletedSinceOptimize: number
}

export interface DeleteSessionsResult {
  deletedIds: string[]
  deletedCount: number
  workspaceGenerations: Record<string, number>
  deletedSinceOptimize: number
}

export interface ClearWorkspaceResult {
  workspaceId: string
  deletedCount: number
  usedDeleteAll: boolean
  workspaceGeneration: number
  deletedSinceOptimize: number
}

export interface CompactDatabaseResult {
  mode: 'vacuum' | 'incremental'
  before: SearchDbStats
  after: SearchDbStats
  reclaimedBytes: number
}

export interface WorkspaceSummaryStatRow {
  workspaceId: string
  sessionCount: number
  logicalIndexBytes: number
  toolResultIndexedCount: number
  needsTokenizerRebuildCount: number
  lastIndexedAt: number | null
  generation: number
}

export interface FallbackWorkspaceConfigRow {
  workspaceId: string
  enabled: boolean
  includeToolResult: boolean
  updatedAt: number
}

export interface OpenSearchDatabaseResult {
  db: SearchDatabase
  rebuilt: boolean
  reclaimedBytesOnRebuild: number
}

export interface DatabaseFileSizes {
  mainBytes: number
  walBytes: number
  shmBytes: number
  totalBytes: number
}

export function isMemoryDatabasePath(dbPath: string): boolean {
  return dbPath === ':memory:' || dbPath.startsWith('file::memory:')
}

function safeStatSize(path: string): number {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

export function getDatabaseFileSizes(dbPath: string): DatabaseFileSizes {
  if (isMemoryDatabasePath(dbPath)) {
    return { mainBytes: 0, walBytes: 0, shmBytes: 0, totalBytes: 0 }
  }
  const mainBytes = safeStatSize(dbPath)
  const walBytes = safeStatSize(`${dbPath}-wal`)
  const shmBytes = safeStatSize(`${dbPath}-shm`)
  return {
    mainBytes,
    walBytes,
    shmBytes,
    totalBytes: mainBytes + walBytes + shmBytes,
  }
}

function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

function listUserTables(raw: DatabaseSync): string[] {
  const rows = raw
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all() as Array<{ name: string }>
  return rows.map((row) => row.name)
}

function readMetaValue(raw: DatabaseSync, key: string): string | null {
  const row = raw
    .prepare('SELECT value FROM search_meta WHERE key = ?')
    .get(key) as { value?: string } | undefined
  return typeof row?.value === 'string' ? row.value : null
}

function parseNullableTimestamp(value: string | null): number | null {
  if (value === null) return null
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed <= 0) return null
  return parsed
}

function parseNonNegativeInt(value: string | null): number {
  if (value === null) return 0
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

function needsCleanRebuild(
  raw: DatabaseSync,
  tables: readonly string[],
): boolean {
  if (tables.length === 0) return false
  const tableSet = new Set(tables)
  if (tableSet.has('indexed_docs')) return true
  if (!tableSet.has('search_meta')) return true
  for (const required of REQUIRED_V1_TABLES) {
    if (!tableSet.has(required)) return true
  }
  const schemaVersion = readMetaValue(raw, 'schema_version')
  return schemaVersion !== SEARCH_SCHEMA_VERSION
}

function dropAllUserTables(raw: DatabaseSync): void {
  for (const table of DROP_ORDER_TABLES) {
    raw.exec(`DROP TABLE IF EXISTS ${quoteIdentifier(table)}`)
  }
  // Clean up any leftover unrecognized tables (virtual tables first).
  const leftovers = listUserTables(raw)
  for (const table of leftovers) {
    if (
      table.startsWith('indexed_docs_') ||
      table.startsWith('indexed_session_fts_')
    ) {
      continue
    }
    raw.exec(`DROP TABLE IF EXISTS ${quoteIdentifier(table)}`)
  }
  const finalLeftovers = listUserTables(raw)
  for (const table of finalLeftovers) {
    raw.exec(`DROP TABLE IF EXISTS ${quoteIdentifier(table)}`)
  }
}

function createV1Schema(raw: DatabaseSync, tokenizerVersion: string): void {
  raw.exec(`
    CREATE TABLE IF NOT EXISTS search_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) STRICT
  `)
  raw.exec(`
    CREATE TABLE IF NOT EXISTS workspace_generation (
      workspace_id TEXT PRIMARY KEY,
      generation INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    ) STRICT
  `)
  raw.exec(`
    CREATE TABLE IF NOT EXISTS workspace_index_config_fallback (
      workspace_id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 0,
      include_tool_result INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    ) STRICT
  `)
  raw.exec(`
    CREATE TABLE IF NOT EXISTS indexed_sessions (
      fts_rowid INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL UNIQUE,
      workspace_id TEXT NOT NULL,
      cwd TEXT,
      title TEXT NOT NULL DEFAULT '',
      origin TEXT,
      parent_session TEXT,
      created_at INTEGER NOT NULL,
      is_seeded INTEGER NOT NULL DEFAULT 0,
      delegation_depth INTEGER,
      agent_preset TEXT,
      version INTEGER NOT NULL DEFAULT 4,
      revision TEXT NOT NULL,
      live INTEGER NOT NULL DEFAULT 0,
      persisted INTEGER NOT NULL DEFAULT 1,
      last_indexed_seq INTEGER NOT NULL DEFAULT -1,
      event_count INTEGER NOT NULL DEFAULT 0,
      tool_result_indexed INTEGER NOT NULL DEFAULT 0,
      indexed_bytes_estimate INTEGER NOT NULL DEFAULT 0,
      tokenizer_version TEXT NOT NULL,
      session_generation INTEGER NOT NULL DEFAULT 1,
      indexed_at INTEGER NOT NULL
    ) STRICT
  `)
  raw.exec(
    'CREATE INDEX IF NOT EXISTS idx_indexed_sessions_ws ON indexed_sessions(workspace_id)',
  )
  raw.exec(
    'CREATE INDEX IF NOT EXISTS idx_indexed_sessions_ws_created ON indexed_sessions(workspace_id, created_at DESC)',
  )
  raw.exec(
    'CREATE INDEX IF NOT EXISTS idx_indexed_sessions_parent ON indexed_sessions(parent_session) WHERE parent_session IS NOT NULL',
  )
  raw.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS indexed_session_fts USING fts5(
      title_tokens,
      message_tokens,
      tool_call_tokens,
      tool_result_tokens,
      content='',
      contentless_delete=1,
      tokenize='${FTS_TOKENIZER_NAME} remove_diacritics 2'
    )
  `)

  const insertMeta = raw.prepare(
    'INSERT OR IGNORE INTO search_meta (key, value) VALUES (?, ?)',
  )
  insertMeta.run('schema_version', SEARCH_SCHEMA_VERSION)
  insertMeta.run('tokenizer_version', tokenizerVersion)
  insertMeta.run('deleted_since_optimize', '0')
  insertMeta.run('last_optimize_at', '0')
  insertMeta.run('last_vacuum_at', '0')
}

interface RawIndexedSessionRow {
  fts_rowid: number
  session_id: string
  workspace_id: string
  cwd: string | null
  title: string
  origin: string | null
  parent_session: string | null
  created_at: number
  is_seeded: number
  delegation_depth: number | null
  agent_preset: string | null
  version: number
  revision: string
  live: number
  persisted: number
  last_indexed_seq: number
  event_count: number
  tool_result_indexed: number
  indexed_bytes_estimate: number
  tokenizer_version: string
  session_generation: number
  indexed_at: number
}

function mapSessionRow(row: RawIndexedSessionRow): IndexedSessionRow {
  return {
    ftsRowid: row.fts_rowid,
    sessionId: row.session_id,
    workspaceId: row.workspace_id,
    cwd: row.cwd,
    title: row.title,
    origin: row.origin,
    parentSession: row.parent_session,
    createdAt: row.created_at,
    isSeeded: row.is_seeded === 1,
    delegationDepth: row.delegation_depth,
    agentPreset: row.agent_preset,
    version: row.version,
    revision: row.revision,
    live: row.live === 1,
    persisted: row.persisted === 1,
    lastIndexedSeq: row.last_indexed_seq,
    eventCount: row.event_count,
    toolResultIndexed: row.tool_result_indexed === 1,
    indexedBytesEstimate: row.indexed_bytes_estimate,
    tokenizerVersion: row.tokenizer_version,
    sessionGeneration: row.session_generation,
    indexedAt: row.indexed_at,
  }
}

function scopeMatchExpressionIfNeeded(
  ftsMatch: string,
  columns: readonly FtsBucketColumn[] | undefined,
): string {
  if (!columns || columns.length === 0) return ftsMatch
  const uniqueCols: FtsBucketColumn[] = []
  const seen = new Set<string>()
  for (const col of columns) {
    if (!VALID_BUCKET_COLUMNS.has(col)) {
      throw new Error(`Unknown FTS bucket column: ${col}`)
    }
    if (!seen.has(col)) {
      seen.add(col)
      uniqueCols.push(col)
    }
  }
  if (
    uniqueCols.length === 0 ||
    uniqueCols.length === ALL_FTS_BUCKET_COLUMNS.length
  ) {
    return ftsMatch
  }
  // If the caller already produced a column-scoped expression via
  // `buildBucketFtsMatchQuery`, leave it intact.
  if (
    uniqueCols.some(
      (c) => ftsMatch.includes(`${c} :`) || ftsMatch.includes(`${c}:`),
    ) ||
    (ftsMatch.includes('{') && ftsMatch.includes('} :'))
  ) {
    return ftsMatch
  }
  return buildBucketFtsMatchQuery(
    {
      normalizedQuery: ftsMatch,
      ftsMatch,
      displayTerms: [],
    },
    uniqueCols,
  )
}

function readPragmaNumber(
  raw: DatabaseSync,
  pragmaSql: string,
  key: string,
): number {
  const row = raw.prepare(pragmaSql).get() as
    Record<string, unknown> | undefined
  const value = row?.[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/**
 * Single-writer SQLite handle for the v1 search schema.
 *
 * Mutating methods run inside a `BEGIN IMMEDIATE` transaction, bump affected
 * workspace generations (and the per-session generation on rewrite), and keep
 * the FTS5 row in lockstep with `indexed_sessions`. Read methods are plain
 * queries; the handle is owned by the worker thread and never opened here.
 */
export class SearchDatabase {
  readonly raw: DatabaseSync
  readonly dbPath: string
  readonly memory: boolean
  readonly journalMode: JournalMode
  readonly tokenizerVersion: string
  private closed = false

  constructor(
    raw: DatabaseSync,
    dbPath: string,
    journalMode: JournalMode,
    tokenizerVersion: string,
  ) {
    this.raw = raw
    this.dbPath = dbPath
    this.memory = isMemoryDatabasePath(dbPath)
    this.journalMode = journalMode
    this.tokenizerVersion = tokenizerVersion
  }

  private setMeta(key: string, value: string): void {
    const stmt = this.raw.prepare(
      'INSERT INTO search_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    // Guard against stale 64-bit sqlite3_last_insert_rowid() left by FTS5
    // contentless_delete=1 DELETE statements in node:sqlite.
    stmt.setReadBigInts(true)
    stmt.run(key, value)
  }

  private getDeletedSinceOptimize(): number {
    return parseNonNegativeInt(
      readMetaValue(this.raw, 'deleted_since_optimize'),
    )
  }

  private bumpDeletedSinceOptimize(delta: number): number {
    const next = this.getDeletedSinceOptimize() + Math.max(0, delta)
    this.setMeta('deleted_since_optimize', String(next))
    return next
  }

  private bumpWorkspaceGeneration(workspaceId: string, now: number): number {
    const stmt = this.raw.prepare(
      'INSERT INTO workspace_generation (workspace_id, generation, updated_at) VALUES (?, 1, ?) ON CONFLICT(workspace_id) DO UPDATE SET generation = generation + 1, updated_at = excluded.updated_at RETURNING generation',
    )
    stmt.setReadBigInts(true)
    const row = stmt.get(workspaceId, now) as { generation: bigint }
    return Number(row.generation)
  }

  private runInTransaction<T>(fn: () => T): T {
    // BEGIN IMMEDIATE acquires the write lock before the first statement so a
    // mid-transaction failure rolls back both FTS and metadata rows atomically.
    this.raw.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.raw.exec('COMMIT')
      return result
    } catch (error) {
      try {
        this.raw.exec('ROLLBACK')
      } catch {
        // Ignore rollback failure; rethrow the original write error.
      }
      throw error
    }
  }

  /** SQLite `PRAGMA data_version`; changes when another connection commits. */
  getDataVersion(): number {
    return readPragmaNumber(this.raw, 'PRAGMA data_version', 'data_version')
  }

  getAutoVacuumMode(): number {
    return readPragmaNumber(this.raw, 'PRAGMA auto_vacuum', 'auto_vacuum')
  }

  /** Generation counter per workspace, defaulting to 0 for unseen ids. */
  getWorkspaceGenerations(
    workspaceIds?: readonly string[],
  ): Record<string, number> {
    const result: Record<string, number> = {}
    if (workspaceIds !== undefined) {
      if (workspaceIds.length === 0) return result
      for (let i = 0; i < workspaceIds.length; i += MAX_SQL_IN_CHUNK) {
        const chunk = workspaceIds.slice(i, i + MAX_SQL_IN_CHUNK)
        const placeholders = chunk.map(() => '?').join(', ')
        const rows = this.raw
          .prepare(
            `SELECT workspace_id, generation FROM workspace_generation WHERE workspace_id IN (${placeholders})`,
          )
          .all(...chunk) as Array<{ workspace_id: string; generation: number }>
        for (const row of rows) {
          result[row.workspace_id] = row.generation
        }
      }
      for (const id of workspaceIds) {
        if (!(id in result)) result[id] = 0
      }
      return result
    }
    const rows = this.raw
      .prepare('SELECT workspace_id, generation FROM workspace_generation')
      .all() as Array<{ workspace_id: string; generation: number }>
    for (const row of rows) {
      result[row.workspace_id] = row.generation
    }
    return result
  }

  getIndexedSession(sessionId: string): IndexedSessionRow | null {
    const row = this.raw
      .prepare('SELECT * FROM indexed_sessions WHERE session_id = ?')
      .get(sessionId) as RawIndexedSessionRow | undefined
    return row ? mapSessionRow(row) : null
  }

  listIndexedSessionsForWorkspace(workspaceId: string): IndexedSessionRow[] {
    const rows = this.raw
      .prepare(
        'SELECT * FROM indexed_sessions WHERE workspace_id = ? ORDER BY created_at DESC, session_id ASC',
      )
      .all(workspaceId) as unknown as RawIndexedSessionRow[]
    return rows.map(mapSessionRow)
  }

  /**
   * Tokenize and upsert a batch of sessions atomically. CPU work runs before
   * the transaction; inside, each rewritten session deletes its old FTS row,
   * increments its session generation, and bumps every affected workspace
   * generation.
   */
  writeSessionsBatch(
    workspaceId: string,
    sessions: readonly RawSessionExtractInput[],
    includeToolResult: boolean,
  ): WriteSessionsBatchResult {
    if (sessions.length === 0) {
      return {
        writtenCount: 0,
        deletedCount: 0,
        workspaceGenerations: {},
        sessions: [],
        deletedSinceOptimize: this.getDeletedSinceOptimize(),
      }
    }

    // CPU work (denoising, dedup, budget clipping, tokenization) runs before
    // acquiring the SQLite write lock so the transaction stays tiny.
    const prepared = sessions.map((session) => {
      const buckets = extractSessionBuckets(session, { includeToolResult })
      const titleTokens = tokenizeForIndex(buckets.title)
      const messageTokens = tokenizeForIndex(buckets.message)
      const toolCallTokens = tokenizeForIndex(buckets.toolCall)
      const toolResultTokens = includeToolResult
        ? tokenizeForIndex(buckets.toolResult)
        : ''
      const indexedBytesEstimate = estimateBucketsIndexBytes(buckets, {
        titleTokens,
        messageTokens,
        toolCallTokens,
        toolResultTokens,
        sessionId: session.sessionId,
        title: buckets.title,
      })
      return {
        session,
        buckets,
        titleTokens,
        messageTokens,
        toolCallTokens,
        toolResultTokens,
        indexedBytesEstimate,
      }
    })

    const now = Date.now()
    return this.runInTransaction(() => {
      const selectExisting = this.raw.prepare(
        'SELECT fts_rowid, workspace_id, session_generation FROM indexed_sessions WHERE session_id = ?',
      )
      const deleteFts = this.raw.prepare(
        'DELETE FROM indexed_session_fts WHERE rowid = ?',
      )
      // SQLite FTS5 contentless_delete=1 may set sqlite3_last_insert_rowid() to a
      // 64-bit internal value > Number.MAX_SAFE_INTEGER; readBigInts prevents node:sqlite
      // from throwing ERR_OUT_OF_RANGE on run().
      deleteFts.setReadBigInts(true)
      const deleteSession = this.raw.prepare(
        'DELETE FROM indexed_sessions WHERE fts_rowid = ?',
      )
      deleteSession.setReadBigInts(true)
      const insertSession = this.raw.prepare(`
        INSERT INTO indexed_sessions (
          session_id,
          workspace_id,
          cwd,
          title,
          origin,
          parent_session,
          created_at,
          is_seeded,
          delegation_depth,
          agent_preset,
          version,
          revision,
          live,
          persisted,
          last_indexed_seq,
          event_count,
          tool_result_indexed,
          indexed_bytes_estimate,
          tokenizer_version,
          session_generation,
          indexed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      const insertFts = this.raw.prepare(`
        INSERT INTO indexed_session_fts (
          rowid,
          title_tokens,
          message_tokens,
          tool_call_tokens,
          tool_result_tokens
        ) VALUES (?, ?, ?, ?, ?)
      `)
      insertFts.setReadBigInts(true)

      const affectedWorkspaces = new Set<string>()
      const writtenResults: WrittenSessionResult[] = []
      let deletedCount = 0

      for (const item of prepared) {
        const { session, buckets } = item
        const targetWorkspaceId = session.workspaceId || workspaceId
        const existing = selectExisting.get(session.sessionId) as
          | {
              fts_rowid: number
              workspace_id: string
              session_generation: number
            }
          | undefined

        let nextSessionGeneration = 1
        if (existing) {
          deleteFts.run(existing.fts_rowid)
          deleteSession.run(existing.fts_rowid)
          nextSessionGeneration = existing.session_generation + 1
          deletedCount += 1
          affectedWorkspaces.add(existing.workspace_id)
        }

        const insertRes = insertSession.run(
          session.sessionId,
          targetWorkspaceId,
          session.cwd,
          buckets.title,
          session.origin,
          session.parentSession,
          session.createdAt,
          session.isSeeded ? 1 : 0,
          session.delegationDepth,
          session.agentPreset,
          session.version,
          session.revision,
          session.live ? 1 : 0,
          session.persisted ? 1 : 0,
          buckets.lastIndexedSeq,
          buckets.eventCount,
          buckets.toolResultIndexed ? 1 : 0,
          item.indexedBytesEstimate,
          this.tokenizerVersion,
          nextSessionGeneration,
          now,
        )
        const ftsRowid = Number(insertRes.lastInsertRowid)
        insertFts.run(
          ftsRowid,
          item.titleTokens,
          item.messageTokens,
          item.toolCallTokens,
          item.toolResultTokens,
        )

        affectedWorkspaces.add(targetWorkspaceId)
        writtenResults.push({
          sessionId: session.sessionId,
          workspaceId: targetWorkspaceId,
          ftsRowid,
          sessionGeneration: nextSessionGeneration,
          lastIndexedSeq: buckets.lastIndexedSeq,
          eventCount: buckets.eventCount,
          indexedBytesEstimate: item.indexedBytesEstimate,
          dedupedToolCallCount: buckets.dedupedToolCallCount,
          droppedNoisyChars: buckets.droppedNoisyChars,
        })
      }

      const deletedSinceOptimize =
        deletedCount > 0
          ? this.bumpDeletedSinceOptimize(deletedCount)
          : this.getDeletedSinceOptimize()

      const workspaceGenerations: Record<string, number> = {}
      for (const wsId of affectedWorkspaces) {
        workspaceGenerations[wsId] = this.bumpWorkspaceGeneration(wsId, now)
      }

      return {
        writtenCount: writtenResults.length,
        deletedCount,
        workspaceGenerations,
        sessions: writtenResults,
        deletedSinceOptimize,
      }
    })
  }

  /**
   * Delete indexed rows for the given session ids atomically and bump the
   * generations of workspaces that lost a row.
   */
  deleteSessions(sessionIds: readonly string[]): DeleteSessionsResult {
    const uniqueIds = [...new Set(sessionIds.filter((id) => id.length > 0))]
    if (uniqueIds.length === 0) {
      return {
        deletedIds: [],
        deletedCount: 0,
        workspaceGenerations: {},
        deletedSinceOptimize: this.getDeletedSinceOptimize(),
      }
    }

    const now = Date.now()
    return this.runInTransaction(() => {
      const deleteFts = this.raw.prepare(
        'DELETE FROM indexed_session_fts WHERE rowid = ?',
      )
      deleteFts.setReadBigInts(true)
      const deleteSession = this.raw.prepare(
        'DELETE FROM indexed_sessions WHERE fts_rowid = ?',
      )
      deleteSession.setReadBigInts(true)

      const deletedIds: string[] = []
      const affectedWorkspaces = new Set<string>()

      for (let i = 0; i < uniqueIds.length; i += MAX_SQL_IN_CHUNK) {
        const chunk = uniqueIds.slice(i, i + MAX_SQL_IN_CHUNK)
        const placeholders = chunk.map(() => '?').join(', ')
        const rows = this.raw
          .prepare(
            `SELECT fts_rowid, session_id, workspace_id FROM indexed_sessions WHERE session_id IN (${placeholders})`,
          )
          .all(...chunk) as Array<{
          fts_rowid: number
          session_id: string
          workspace_id: string
        }>
        for (const row of rows) {
          deleteFts.run(row.fts_rowid)
          deleteSession.run(row.fts_rowid)
          deletedIds.push(row.session_id)
          affectedWorkspaces.add(row.workspace_id)
        }
      }

      const deletedSinceOptimize =
        deletedIds.length > 0
          ? this.bumpDeletedSinceOptimize(deletedIds.length)
          : this.getDeletedSinceOptimize()

      const workspaceGenerations: Record<string, number> = {}
      for (const wsId of affectedWorkspaces) {
        workspaceGenerations[wsId] = this.bumpWorkspaceGeneration(wsId, now)
      }

      return {
        deletedIds,
        deletedCount: deletedIds.length,
        workspaceGenerations,
        deletedSinceOptimize,
      }
    })
  }

  /**
   * Remove every indexed session in a workspace atomically. When the table is
   * emptied, the contentless FTS5 index is reset with `delete-all`.
   */
  clearWorkspace(workspaceId: string): ClearWorkspaceResult {
    const now = Date.now()
    return this.runInTransaction(() => {
      const rows = this.raw
        .prepare(
          'SELECT fts_rowid FROM indexed_sessions WHERE workspace_id = ?',
        )
        .all(workspaceId) as Array<{ fts_rowid: number }>

      const deleteFts = this.raw.prepare(
        'DELETE FROM indexed_session_fts WHERE rowid = ?',
      )
      deleteFts.setReadBigInts(true)
      for (const row of rows) {
        deleteFts.run(row.fts_rowid)
      }
      const deleteWorkspaceSessions = this.raw.prepare(
        'DELETE FROM indexed_sessions WHERE workspace_id = ?',
      )
      deleteWorkspaceSessions.setReadBigInts(true)
      deleteWorkspaceSessions.run(workspaceId)

      const remaining = this.raw
        .prepare('SELECT COUNT(*) AS cnt FROM indexed_sessions')
        .get() as { cnt: number }
      let usedDeleteAll = false
      if (remaining.cnt === 0) {
        // Reset the contentless FTS5 index once empty to reclaim stale segments.
        this.raw.exec(
          "INSERT INTO indexed_session_fts(indexed_session_fts) VALUES('delete-all')",
        )
        usedDeleteAll = true
      }

      const deletedSinceOptimize =
        rows.length > 0
          ? this.bumpDeletedSinceOptimize(rows.length)
          : this.getDeletedSinceOptimize()
      const workspaceGeneration = this.bumpWorkspaceGeneration(workspaceId, now)

      return {
        workspaceId,
        deletedCount: rows.length,
        usedDeleteAll,
        workspaceGeneration,
        deletedSinceOptimize,
      }
    })
  }

  /**
   * Recall candidate sessions matching an FTS5 expression, optionally scoped
   * to workspaces/origins and ordered by weighted BM25 then recency.
   */
  queryCandidates(input: QueryCandidatesInput): CandidateSessionHit[] {
    if (input.workspaceIds !== undefined && input.workspaceIds.length === 0) {
      return []
    }
    const safeLimit = Math.max(
      1,
      Math.min(MAX_CANDIDATE_LIMIT, Math.trunc(input.limit)),
    )
    const matchExpr = scopeMatchExpressionIfNeeded(
      input.ftsMatch,
      input.columns,
    )
    const whereParts: string[] = ['indexed_session_fts MATCH ?']
    const params: Array<string | number> = [matchExpr]

    if (input.workspaceIds !== undefined) {
      const placeholders = input.workspaceIds.map(() => '?').join(', ')
      whereParts.push(`s.workspace_id IN (${placeholders})`)
      params.push(...input.workspaceIds)
    }

    if (input.origins !== undefined && input.origins.length > 0) {
      const includeRoot = input.origins.includes('root')
      const nonRoot = input.origins.filter((o) => o !== 'root')
      const originClauses: string[] = []
      if (nonRoot.length > 0) {
        const placeholders = nonRoot.map(() => '?').join(', ')
        originClauses.push(`s.origin IN (${placeholders})`)
        params.push(...nonRoot)
      }
      if (includeRoot) {
        originClauses.push('s.origin IS NULL')
      }
      if (originClauses.length === 0) return []
      whereParts.push(`(${originClauses.join(' OR ')})`)
    }

    params.push(safeLimit)
    // Weights prioritize title, then message, then tool traffic; SQLite BM25
    // scores are negative, so ascending order is strongest first.
    const sql = `
      SELECT
        s.*,
        bm25(indexed_session_fts, 5.0, 2.0, 1.5, 1.0) AS bm25_score
      FROM indexed_session_fts
      JOIN indexed_sessions s ON s.fts_rowid = indexed_session_fts.rowid
      WHERE ${whereParts.join(' AND ')}
      ORDER BY bm25_score ASC, s.created_at DESC, s.session_id ASC
      LIMIT ?
    `
    const rows = this.raw.prepare(sql).all(...params) as unknown as Array<
      RawIndexedSessionRow & { bm25_score: number }
    >
    return rows.map((row) => ({
      ...mapSessionRow(row),
      bm25Score: row.bm25_score,
    }))
  }

  /**
   * Optimize the FTS5 index and reclaim space with a full VACUUM when
   * fragmentation/reclaimable thresholds are met, else incremental vacuum.
   */
  compact(
    options: {
      forceFullVacuum?: boolean
      incrementalPages?: number
    } = {},
  ): CompactDatabaseResult {
    const before = this.getDbStats()
    const now = Date.now()

    this.raw.exec(
      "INSERT INTO indexed_session_fts(indexed_session_fts) VALUES('optimize')",
    )
    this.setMeta('last_optimize_at', String(now))
    this.setMeta('deleted_since_optimize', '0')

    const mid = this.getDbStats()
    const shouldFullVacuum =
      options.forceFullVacuum === true ||
      (mid.dbSizeBytes > 0 &&
        mid.reclaimableBytes / mid.dbSizeBytes >=
          FULL_VACUUM_FRAGMENTATION_RATIO &&
        mid.reclaimableBytes >= FULL_VACUUM_MIN_RECLAIMABLE_BYTES)

    let mode: 'vacuum' | 'incremental' = 'incremental'
    if (shouldFullVacuum) {
      mode = 'vacuum'
      this.raw.exec('VACUUM')
      this.setMeta('last_vacuum_at', String(now))
    } else {
      const pages = Math.max(0, Math.trunc(options.incrementalPages ?? 0))
      this.raw.exec(`PRAGMA incremental_vacuum(${pages})`)
    }

    if (!this.memory && this.journalMode === 'wal') {
      this.raw.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    }

    const after = this.getDbStats()
    return {
      mode,
      before,
      after,
      reclaimedBytes: Math.max(0, before.dbSizeBytes - after.dbSizeBytes),
    }
  }

  /** Snapshot of file sizes, page/freelist counters, and metadata timestamps. */
  getDbStats(): SearchDbStats {
    const fileSizes = getDatabaseFileSizes(this.dbPath)
    const pageCount = readPragmaNumber(
      this.raw,
      'PRAGMA page_count',
      'page_count',
    )
    const freelistPages = readPragmaNumber(
      this.raw,
      'PRAGMA freelist_count',
      'freelist_count',
    )
    const pageSize = readPragmaNumber(this.raw, 'PRAGMA page_size', 'page_size')
    const logicalRow = this.raw
      .prepare(
        'SELECT COALESCE(SUM(indexed_bytes_estimate), 0) AS total FROM indexed_sessions',
      )
      .get() as { total: number }
    const logicalIndexBytes = logicalRow?.total ?? 0
    const reclaimableBytes = freelistPages * pageSize + fileSizes.walBytes

    return {
      dbPath: this.memory ? null : this.dbPath,
      dbSizeBytes: fileSizes.totalBytes,
      logicalIndexBytes,
      reclaimableBytes,
      pageCount,
      freelistPages,
      pageSize,
      schemaVersion:
        readMetaValue(this.raw, 'schema_version') ?? SEARCH_SCHEMA_VERSION,
      tokenizerVersion:
        readMetaValue(this.raw, 'tokenizer_version') ?? this.tokenizerVersion,
      lastOptimizeAt: parseNullableTimestamp(
        readMetaValue(this.raw, 'last_optimize_at'),
      ),
      lastVacuumAt: parseNullableTimestamp(
        readMetaValue(this.raw, 'last_vacuum_at'),
      ),
      deletedSinceOptimize: this.getDeletedSinceOptimize(),
    }
  }

  getWorkspaceSummaryStats(): WorkspaceSummaryStatRow[] {
    const rows = this.raw
      .prepare(
        `SELECT
          s.workspace_id,
          COUNT(*) AS session_count,
          COALESCE(SUM(s.indexed_bytes_estimate), 0) AS logical_index_bytes,
          SUM(CASE WHEN s.tool_result_indexed = 1 THEN 1 ELSE 0 END) AS tool_result_indexed_count,
          SUM(CASE WHEN s.tokenizer_version != ? THEN 1 ELSE 0 END) AS needs_rebuild_count,
          MAX(s.indexed_at) AS last_indexed_at,
          COALESCE(g.generation, 0) AS generation
        FROM indexed_sessions s
        LEFT JOIN workspace_generation g ON g.workspace_id = s.workspace_id
        GROUP BY s.workspace_id
        ORDER BY s.workspace_id ASC`,
      )
      .all(this.tokenizerVersion) as Array<{
      workspace_id: string
      session_count: number
      logical_index_bytes: number
      tool_result_indexed_count: number
      needs_rebuild_count: number
      last_indexed_at: number | null
      generation: number
    }>
    return rows.map((row) => ({
      workspaceId: row.workspace_id,
      sessionCount: row.session_count,
      logicalIndexBytes: row.logical_index_bytes,
      toolResultIndexedCount: row.tool_result_indexed_count,
      needsTokenizerRebuildCount: row.needs_rebuild_count,
      lastIndexedAt: row.last_indexed_at,
      generation: row.generation,
    }))
  }

  getFallbackWorkspaceConfig(
    workspaceId: string,
  ): FallbackWorkspaceConfigRow | null {
    const row = this.raw
      .prepare(
        'SELECT workspace_id, enabled, include_tool_result, updated_at FROM workspace_index_config_fallback WHERE workspace_id = ?',
      )
      .get(workspaceId) as
      | {
          workspace_id: string
          enabled: number
          include_tool_result: number
          updated_at: number
        }
      | undefined
    if (!row) return null
    return {
      workspaceId: row.workspace_id,
      enabled: row.enabled === 1,
      includeToolResult: row.include_tool_result === 1,
      updatedAt: row.updated_at,
    }
  }

  listFallbackWorkspaceConfigs(): FallbackWorkspaceConfigRow[] {
    const rows = this.raw
      .prepare(
        'SELECT workspace_id, enabled, include_tool_result, updated_at FROM workspace_index_config_fallback ORDER BY workspace_id ASC',
      )
      .all() as Array<{
      workspace_id: string
      enabled: number
      include_tool_result: number
      updated_at: number
    }>
    return rows.map((row) => ({
      workspaceId: row.workspace_id,
      enabled: row.enabled === 1,
      includeToolResult: row.include_tool_result === 1,
      updatedAt: row.updated_at,
    }))
  }

  upsertFallbackWorkspaceConfig(input: FallbackWorkspaceConfigRow): void {
    const stmt = this.raw.prepare(
      `INSERT INTO workspace_index_config_fallback (
        workspace_id, enabled, include_tool_result, updated_at
      ) VALUES (?, ?, ?, ?)
      ON CONFLICT(workspace_id) DO UPDATE SET
        enabled = excluded.enabled,
        include_tool_result = excluded.include_tool_result,
        updated_at = excluded.updated_at`,
    )
    stmt.setReadBigInts(true)
    stmt.run(
      input.workspaceId,
      input.enabled ? 1 : 0,
      input.includeToolResult ? 1 : 0,
      input.updatedAt,
    )
  }

  deleteFallbackWorkspaceConfig(workspaceId: string): boolean {
    const stmt = this.raw.prepare(
      'DELETE FROM workspace_index_config_fallback WHERE workspace_id = ?',
    )
    stmt.setReadBigInts(true)
    const res = stmt.run(workspaceId)
    return Number(res.changes) > 0
  }

  /** Close the underlying SQLite handle once; repeated calls are no-ops. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.raw.close()
  }
}

/**
 * Open and initialize the Schema v1 search database.
 *
 * If a legacy schema (e.g. `indexed_docs` or `schema_version !== '1'`) is
 * detected on a non-empty database, performs a clean v1 rebuild: drops all old
 * tables, switches `auto_vacuum = INCREMENTAL`, executes a full `VACUUM` to
 * immediately reclaim freelist pages, and recreates the clean v1 schema.
 */
export function openSearchDatabase(
  dbPath: string,
  options: OpenSearchDatabaseOptions = {},
): OpenSearchDatabaseResult {
  const memory = isMemoryDatabasePath(dbPath)
  const journalMode: JournalMode = options.journalMode ?? 'wal'
  const tokenizerVersion = options.tokenizerVersion ?? TOKENIZER_VERSION
  const busyTimeoutMs = Math.max(0, Math.trunc(options.busyTimeoutMs ?? 5000))

  if (!memory) {
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 })
  }
  const beforeSizes = getDatabaseFileSizes(dbPath)
  const raw = new DatabaseSync(dbPath)
  let rebuilt = false
  let reclaimedBytesOnRebuild = 0

  try {
    raw.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`)
    const existingTables = listUserTables(raw)

    if (existingTables.length === 0) {
      raw.exec('PRAGMA auto_vacuum = INCREMENTAL')
      if (!memory) {
        raw.exec(`PRAGMA journal_mode = ${journalMode.toUpperCase()}`)
      }
      raw.exec('PRAGMA synchronous = NORMAL')
      createV1Schema(raw, tokenizerVersion)
    } else if (needsCleanRebuild(raw, existingTables)) {
      rebuilt = true
      dropAllUserTables(raw)
      raw.exec('PRAGMA auto_vacuum = INCREMENTAL')
      raw.exec('VACUUM')
      if (!memory) {
        raw.exec(`PRAGMA journal_mode = ${journalMode.toUpperCase()}`)
      }
      raw.exec('PRAGMA synchronous = NORMAL')
      createV1Schema(raw, tokenizerVersion)
      if (!memory && journalMode === 'wal') {
        raw.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      }
      const afterSizes = getDatabaseFileSizes(dbPath)
      reclaimedBytesOnRebuild = Math.max(
        0,
        beforeSizes.totalBytes - afterSizes.totalBytes,
      )
    } else {
      if (!memory) {
        raw.exec(`PRAGMA journal_mode = ${journalMode.toUpperCase()}`)
      }
      raw.exec('PRAGMA synchronous = NORMAL')
      // Ensure indexes and meta defaults exist without altering existing data.
      createV1Schema(raw, tokenizerVersion)
    }

    return {
      db: new SearchDatabase(raw, dbPath, journalMode, tokenizerVersion),
      rebuilt,
      reclaimedBytesOnRebuild,
    }
  } catch (error) {
    try {
      raw.close()
    } catch {
      // Best-effort close; surface the original initialization error.
    }
    throw error
  }
}
