/**
 * Workspace-scoped SQLite FTS5 session query engine (Schema v1).
 *
 * All SQLite operations execute inside an isolated `worker_threads` single
 * writer via {@link QueryWorkerClient}. The main thread never opens a
 * `DatabaseSync` handle.
 */
import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { resolve } from 'node:path'
import { type Context, Service, type Fiber } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import {
  SESSION_FORMAT_VERSION,
  SessionId,
  SessionSeq,
  type Session,
  type SessionEvent,
  type SessionEventType,
  type SessionHeader,
} from '@deepseek-ai/dsh-session'
import type SessionPersistence from '@deepseek-ai/dsh-session-persistence'
import type { SessionPersistenceSnapshot } from '@deepseek-ai/dsh-session-persistence'
import {
  SessionQueryEngine,
  SESSION_QUERY_DEFAULT_PERSISTED_INSPECT_CONCURRENCY,
  SESSION_QUERY_DEFAULT_PREPARED_SESSION_CACHE_SIZE,
  SESSION_QUERY_READ_WINDOW_MAX,
  SessionQueryError,
  buildSessionEventSearchDocuments,
  readColdSessionLog,
  type Config as SessionQueryConfig,
  type SessionEventMetadataFilter,
  type SessionEventSearchDocument,
  type SessionEventSearchHit,
  type SessionEventSearchPage,
  type SessionEventSearchRequest,
  type SessionResultFilter,
  type SessionSearchCursor,
  type SessionSearchExecContext,
  type SessionSearchHit,
  type SessionSearchPage,
  type SessionSearchRequest,
} from '@deepseek-ai/dsh-session-query'
import { foldSessionTitle } from '@deepseek-ai/dsh-session-title'
import type { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import type { Workspace, WorkspaceRegistry } from '@deepseek-ai/dsh-workspace'
import {
  UNGROUPED_WORKSPACE_ID,
  MAX_MATCHES_PER_SESSION,
  type AdvancedSearchEventHit,
  type AdvancedSearchEventsRequest,
  type AdvancedSearchEventsResult,
  type AdvancedSearchSessionHit,
  type AdvancedSearchSessionsRequest,
  type AdvancedSearchSessionsResult,
  type CompactSearchIndexRequest,
  type IndexTaskKind,
  type IndexTaskPhase,
  type IndexTaskSnapshot,
  type IndexWorkerState,
  type IndexWorkerStatus,
  type SearchDbStats,
  type SearchEventSurface,
  type SearchIndexStatusResult,
  type SessionOrigin,
  type UpdateWorkspaceIndexRequest,
  type WorkspaceIndexConfig,
  type WorkspaceIndexStatus,
  type WorkspaceIndexSummary,
} from '../../types.ts'
import {
  TaskNotFoundError,
  WorkerDegradedError,
  WorkspaceIndexDisabledError,
  WorkspaceNotFoundError,
  errorMessage,
} from '../errors.ts'
import {
  WORKSPACE_SEARCH_ENGINE_TAG,
  getWorkspaceSearchController,
  type WorkspaceSearchController,
} from '../routes.ts'
import { readSessionTitle } from '../upgrade/metadata.ts'
import { WorkspaceIndexConfigStore } from './config-store.ts'
import {
  SQLITE_MAX_PAGE_LIMIT,
  advancedEventsRequestFingerprint,
  advancedSessionsRequestFingerprint,
  assertFilterArrayLimit,
  decodeCursor,
  encodeCursor,
  eventRequestFingerprint,
  materializeEventMetadataFilters,
  materializeSessionFilters,
  normalizeLimit,
  sessionRequestFingerprint,
} from './cursor.ts'
import {
  AUTO_OPTIMIZE_DELETED_THRESHOLD,
  MAX_CANDIDATE_LIMIT,
  SEARCH_SCHEMA_VERSION,
  type CandidateSessionHit,
  type IndexedSessionRow,
  type JournalMode,
  type WorkspaceSummaryStatRow,
} from './db.ts'
import type {
  RawSessionEventInput,
  RawSessionExtractInput,
} from './extractor.ts'
import {
  ALL_FTS_BUCKET_COLUMNS,
  DEFAULT_SNIPPET_CHARS,
  TOKENIZER_VERSION,
  buildBucketFtsMatchQuery,
  buildSnippet,
  matchTextWithParsedQuery,
  matchesExcludedClauses,
  parseSearchQuery,
  type FtsBucketColumn,
  type ParsedSearchQuery,
} from './tokenizer.ts'
import { QueryWorkerClient, WorkerRpcError } from './worker-client.ts'

export {
  WORKSPACE_SEARCH_ENGINE_TAG,
  getWorkspaceSearchController,
  type WorkspaceSearchController,
}

export const DEFAULT_SEARCH_LIMIT = 20
export const MAX_SEARCH_LIMIT = 100
export const DEFAULT_TURN_END_DEBOUNCE_MS = 2_500
export const DEFAULT_LONG_TURN_CHECKPOINT_MS = 60_000
export const DEFAULT_CHECKPOINT_INTERVAL_MS = 15_000
export const DEFAULT_WORKSPACE_DEBOUNCE_MS = 300
export const DEFAULT_BATCH_SIZE = 4
export const DEFAULT_BATCH_MAX_BYTES = 2 * 1024 * 1024
export const DEFAULT_LRU_MAX_SESSIONS = 32
export const DEFAULT_LRU_MAX_BYTES = 16 * 1024 * 1024
export const DEFAULT_REALPATH_TTL_MS = 60_000
export const DEFAULT_REALPATH_MAX_ENTRIES = 512
export const MAX_RECENT_TASKS = 10

const MESSAGE_BUCKET_COLUMNS: readonly FtsBucketColumn[] = [
  'title_tokens',
  'message_tokens',
]
const TOOL_BUCKET_COLUMNS: readonly FtsBucketColumn[] = [
  'tool_call_tokens',
  'tool_result_tokens',
]
const MESSAGE_EVENT_TYPES = new Set([
  'user/message',
  'assistant/message',
  'compaction/summary',
  'session/title',
])
const TOOL_EVENT_TYPES = new Set(['tool/call', 'tool/result'])

/**
 * Narrow callback surface the in-place rollback service uses to keep the
 * workspace search index consistent after rewriting a session log.
 */
export interface RollbackIndexHooks {
  reindexSession(
    sessionId: string,
    options: {
      priority: 'high'
      reason: 'rollback' | 'manual' | 'title'
    },
  ): Promise<void>
  removeSessions(sessionIds: readonly string[]): Promise<void>
}

/** Why a session is queued for reindexing; drives dirty-state clearing. */
export type SessionReindexReason =
  | 'rollback'
  | 'manual'
  | 'title'
  | 'turn/end'
  | 'disposed'
  | 'unarchive'
  | 'checkpoint'

/**
 * Engine configuration: persistence path and journal mode, pagination and
 * snippet sizing, event coalescing/checkpoint intervals, worker batch limits,
 * session-doc LRU caps, and realpath cache bounds.
 */
export interface WorkspaceQueryEngineConfig extends SessionQueryConfig {
  /** SQLite database path; `:memory:` keeps the index ephemeral. */
  path?: string
  /** SQLite journal mode; WAL is the default for cross-process reads. */
  journalMode?: JournalMode
  /** Page size used when a request omits `limit`. */
  defaultLimit?: number
  /** Maximum accepted page size. */
  maxLimit?: number
  /** Maximum characters returned in a search snippet. */
  snippetChars?: number
  /** Debounce applied after `turn/end` before the session is reindexed. */
  turnEndDebounceMs?: number
  /** Age of unflushed dirty state that triggers a low-priority checkpoint. */
  longTurnCheckpointMs?: number
  /** How often the checkpoint timer scans dirty sessions. */
  checkpointIntervalMs?: number
  /** Debounce for workspace/domain change-triggered syncs. */
  workspaceDebounceMs?: number
  /** Maximum sessions per worker write batch. */
  batchSize?: number
  /** Maximum estimated bytes per worker write batch. */
  batchMaxBytes?: number
  /** Maximum session-document sets kept in the in-memory LRU cache. */
  lruMaxSessions?: number
  /** Maximum estimated bytes kept in the in-memory LRU cache. */
  lruMaxBytes?: number
  /** TTL for cached canonical filesystem paths. */
  realpathCacheTtlMs?: number
  /** Maximum entries in the canonical path cache. */
  realpathCacheMaxEntries?: number
  /** Worker script override for bundled hosts or tests. */
  workerUrl?: URL | string
}

interface ResolvedEngineConfig {
  path: string
  journalMode: JournalMode
  defaultLimit: number
  maxLimit: number
  snippetChars: number
  turnEndDebounceMs: number
  longTurnCheckpointMs: number
  checkpointIntervalMs: number
  workspaceDebounceMs: number
  batchSize: number
  batchMaxBytes: number
  lruMaxSessions: number
  lruMaxBytes: number
  realpathCacheTtlMs: number
  realpathCacheMaxEntries: number
  workerUrl?: URL | string
  readWindowMax: number
  persistedReadConcurrency: number
  preparedSessionCacheSize: number
}

interface LogicalSessionEntry {
  id: string
  header: SessionHeader
  liveSession?: Session
  snapshot?: SessionPersistenceSnapshot
  workspaceId: string
  archived: boolean
}

interface CorpusOwnershipResult {
  workspaces: Workspace[]
  canonicalPaths: Map<string, string>
  archivedIds: Set<string>
  sessions: Map<string, LogicalSessionEntry>
  complete: boolean
}

interface DisposedSnapshot {
  header: SessionHeader
  events: SessionEvent[]
  title: string
  persisted: boolean
  workspaceId: string
}

interface DirtySessionState {
  sessionId: string
  workspaceId: string
  firstDirtySeq: number
  lastSeq: number
  firstDirtyAt: number
  lastEventAt: number
  titleChanged: boolean
  turnEndTimer: ReturnType<typeof setTimeout> | null
  checkpointInFlight: boolean
  disposedSnapshot?: DisposedSnapshot
}

interface WorkspaceRuntimeStats {
  lastFailed: number
  lastIndexedAt: number | null
  lastError: string | null
  progressCompleted: number
  progressTotal: number
}

interface InternalTask {
  snapshot: IndexTaskSnapshot
  priority: 'high' | 'normal' | 'low'
  controller: AbortController
  run: (task: InternalTask) => Promise<void>
  resolve: () => void
  reject: (error: unknown) => void
  settled: boolean
}

interface CachedSessionDocs {
  key: string
  sessionId: string
  revision: string
  header: SessionHeader
  title: string
  docs: SessionEventSearchDocument[]
  compactionSummarySeqs: ReadonlySet<number>
  estimatedBytes: number
}

interface MatchedEventInternal {
  sessionId: string
  seq: number
  type: string
  time: number
  surface: SearchEventSurface
  snippet: string
  matchField: 'title' | 'body' | 'both'
  score: number
  isCompactionSummary: boolean
}

interface MatchedSessionCandidate {
  sessionId: string
  workspaceId: string
  header: SessionHeader
  title: string
  live: boolean
  persisted: boolean
  liveOverlay: boolean
  matchCount: number
  bestMatch: MatchedEventInternal
  matches: MatchedEventInternal[]
  rankScore: number
}

interface RealpathCacheEntry {
  value: string
  expiresAt: number
}

type OptionalServiceName =
  'sessionPersistence' | 'workspaceRegistry' | 'storageDomain' | 'sessionTitle'

function optionalService<K extends OptionalServiceName>(
  ctx: Context,
  name: K,
): Context[K] | undefined {
  const getter = (ctx as { get?: (key: string) => unknown }).get
  if (typeof getter === 'function') {
    try {
      const value = getter.call(ctx, name)
      if (value !== undefined) return value as Context[K]
    } catch {
      // Optional host service lookup; fall back to direct property access.
    }
  }
  try {
    return (ctx as unknown as Record<string, unknown>)[name] as
      Context[K] | undefined
  } catch {
    return undefined
  }
}

function emptyDbStats(dbPath: string | null): SearchDbStats {
  return {
    dbPath,
    dbSizeBytes: 0,
    logicalIndexBytes: 0,
    reclaimableBytes: 0,
    pageCount: 0,
    freelistPages: 0,
    pageSize: 0,
    schemaVersion: SEARCH_SCHEMA_VERSION,
    tokenizerVersion: TOKENIZER_VERSION,
    lastOptimizeAt: null,
    lastVacuumAt: null,
  }
}

function defaultWorkspaceRuntimeStats(): WorkspaceRuntimeStats {
  return {
    lastFailed: 0,
    lastIndexedAt: null,
    lastError: null,
    progressCompleted: 0,
    progressTotal: 0,
  }
}

function resolveEngineConfig(
  config: WorkspaceQueryEngineConfig = {},
): ResolvedEngineConfig {
  const maxLimit = config.maxLimit ?? MAX_SEARCH_LIMIT
  const resolved: ResolvedEngineConfig = {
    path: config.path ?? ':memory:',
    journalMode: config.journalMode ?? 'wal',
    defaultLimit:
      config.defaultLimit ?? Math.min(DEFAULT_SEARCH_LIMIT, maxLimit),
    maxLimit,
    snippetChars: config.snippetChars ?? DEFAULT_SNIPPET_CHARS,
    turnEndDebounceMs: config.turnEndDebounceMs ?? DEFAULT_TURN_END_DEBOUNCE_MS,
    longTurnCheckpointMs:
      config.longTurnCheckpointMs ?? DEFAULT_LONG_TURN_CHECKPOINT_MS,
    checkpointIntervalMs:
      config.checkpointIntervalMs ?? DEFAULT_CHECKPOINT_INTERVAL_MS,
    workspaceDebounceMs:
      config.workspaceDebounceMs ?? DEFAULT_WORKSPACE_DEBOUNCE_MS,
    batchSize: config.batchSize ?? DEFAULT_BATCH_SIZE,
    batchMaxBytes: config.batchMaxBytes ?? DEFAULT_BATCH_MAX_BYTES,
    lruMaxSessions: config.lruMaxSessions ?? DEFAULT_LRU_MAX_SESSIONS,
    lruMaxBytes: config.lruMaxBytes ?? DEFAULT_LRU_MAX_BYTES,
    realpathCacheTtlMs: config.realpathCacheTtlMs ?? DEFAULT_REALPATH_TTL_MS,
    realpathCacheMaxEntries:
      config.realpathCacheMaxEntries ?? DEFAULT_REALPATH_MAX_ENTRIES,
    workerUrl: config.workerUrl,
    readWindowMax: config.readWindowMax ?? SESSION_QUERY_READ_WINDOW_MAX,
    persistedReadConcurrency:
      config.persistedReadConcurrency ??
      SESSION_QUERY_DEFAULT_PERSISTED_INSPECT_CONCURRENCY,
    preparedSessionCacheSize:
      config.preparedSessionCacheSize ??
      SESSION_QUERY_DEFAULT_PREPARED_SESSION_CACHE_SIZE,
  }
  if (!Number.isInteger(resolved.maxLimit) || resolved.maxLimit < 1) {
    throw new SessionQueryError(
      'workspace search config: maxLimit must be a positive integer',
      'SESSION_QUERY_INVALID_CONFIG',
    )
  }
  if (
    !Number.isInteger(resolved.defaultLimit) ||
    resolved.defaultLimit < 1 ||
    resolved.defaultLimit > resolved.maxLimit
  ) {
    throw new SessionQueryError(
      'workspace search config: defaultLimit must be between 1 and maxLimit',
      'SESSION_QUERY_INVALID_CONFIG',
    )
  }
  if (!Number.isInteger(resolved.snippetChars) || resolved.snippetChars < 1) {
    throw new SessionQueryError(
      'workspace search config: snippetChars must be a positive integer',
      'SESSION_QUERY_INVALID_CONFIG',
    )
  }
  if (!Number.isInteger(resolved.batchSize) || resolved.batchSize < 1) {
    throw new SessionQueryError(
      'workspace search config: batchSize must be a positive integer',
      'SESSION_QUERY_INVALID_CONFIG',
    )
  }
  return resolved
}

function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw new SessionQueryError(
      'session-search aborted',
      'SESSION_QUERY_ABORTED',
    )
  }
}

function isAbortError(error: unknown): boolean {
  if (error instanceof SessionQueryError) {
    return error.code === 'SESSION_QUERY_ABORTED'
  }
  if (error instanceof WorkerRpcError) {
    return error.code === 'TASK_CANCELLED'
  }
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: unknown }).name === 'AbortError'
  )
}

function estimateEventDocsBytes(
  title: string,
  docs: readonly SessionEventSearchDocument[],
): number {
  let bytes = 128 + Buffer.byteLength(title, 'utf8')
  for (const doc of docs) {
    bytes += 64 + Buffer.byteLength(doc.text, 'utf8')
  }
  return bytes
}

/**
 * Bounded LRU cache of parsed event-search documents keyed by session id and
 * revision. The revision in each key prevents stale documents after a session
 * changes; session invalidation still drops every revision for that session.
 */
class SessionEventLruCache {
  private readonly entries = new Map<string, CachedSessionDocs>()
  private readonly maxSessions: number
  private readonly maxBytes: number
  private totalBytes = 0

  constructor(maxSessions: number, maxBytes: number) {
    this.maxSessions = maxSessions
    this.maxBytes = maxBytes
  }

  get(sessionId: string, revision: string): CachedSessionDocs | undefined {
    const key = `${sessionId}\0${revision}`
    const entry = this.entries.get(key)
    if (entry === undefined) return undefined
    // Re-insert to move the entry to the Map's newest position (LRU order).
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry
  }

  set(
    sessionId: string,
    revision: string,
    header: SessionHeader,
    title: string,
    docs: SessionEventSearchDocument[],
    compactionSummarySeqs: ReadonlySet<number>,
  ): void {
    const key = `${sessionId}\0${revision}`
    const existing = this.entries.get(key)
    if (existing !== undefined) {
      this.totalBytes -= existing.estimatedBytes
      this.entries.delete(key)
    }
    const estimatedBytes = estimateEventDocsBytes(title, docs)
    // Oversized entries are skipped so one large session cannot evict the
    // whole cache; maxSessions <= 0 disables caching.
    if (estimatedBytes > this.maxBytes || this.maxSessions <= 0) return
    this.entries.set(key, {
      key,
      sessionId,
      revision,
      header,
      title,
      docs,
      compactionSummarySeqs,
      estimatedBytes,
    })
    this.totalBytes += estimatedBytes
    this.evict()
  }

  invalidateSession(sessionId: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.sessionId === sessionId) {
        this.totalBytes -= entry.estimatedBytes
        this.entries.delete(key)
      }
    }
  }

  clear(): void {
    this.entries.clear()
    this.totalBytes = 0
  }

  private evict(): void {
    while (
      this.entries.size > this.maxSessions ||
      this.totalBytes > this.maxBytes
    ) {
      // The first key is the least recently used because `get` re-inserts.
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.entries.get(oldestKey)!
      this.totalBytes -= oldest.estimatedBytes
      this.entries.delete(oldestKey)
    }
  }
}

function rowToSessionHeader(row: {
  sessionId: string
  version: number
  createdAt: number
  cwd: string | null
  parentSession: string | null
  isSeeded: boolean
  origin: string | null
  delegationDepth: number | null
  agentPreset: string | null
}): SessionHeader {
  return {
    version: (row.version ||
      SESSION_FORMAT_VERSION) as typeof SESSION_FORMAT_VERSION,
    id: SessionId(row.sessionId),
    createdAt: row.createdAt,
    ...(row.cwd === null ? {} : { cwd: row.cwd }),
    ...(row.parentSession === null
      ? {}
      : { parentSession: SessionId(row.parentSession) }),
    isSeeded: row.isSeeded,
    ...(row.origin === null ? {} : { origin: row.origin as SessionOrigin }),
    ...(row.delegationDepth === null
      ? {}
      : { delegationDepth: row.delegationDepth }),
    ...(row.agentPreset === null ? {} : { agentPreset: row.agentPreset }),
  }
}

function toRawEventInput(event: SessionEvent): RawSessionEventInput {
  const data =
    typeof event.data === 'object' && event.data !== null
      ? (event.data as Record<string, unknown>)
      : undefined
  const turn =
    typeof data?.turn === 'number' && Number.isFinite(data.turn)
      ? data.turn
      : undefined
  return {
    seq: Number(event.seq),
    type: String(event.type),
    time: Number(event.time),
    ...(turn === undefined ? {} : { turn }),
    ...(data === undefined ? {} : { data }),
  }
}

function estimateRawInputBytes(input: RawSessionExtractInput): number {
  let bytes = 128 + Buffer.byteLength(input.title, 'utf8')
  for (const event of input.events) {
    bytes += 48
    if (event.data !== undefined) {
      try {
        bytes += Buffer.byteLength(JSON.stringify(event.data), 'utf8')
      } catch {
        bytes += 256
      }
    }
  }
  return bytes
}

function selectTargetColumns(
  eventTypes: readonly string[] | undefined,
): FtsBucketColumn[] {
  if (eventTypes === undefined || eventTypes.length === 0) {
    return [...ALL_FTS_BUCKET_COLUMNS]
  }
  const allMessages = eventTypes.every((t) => MESSAGE_EVENT_TYPES.has(t))
  if (allMessages) return [...MESSAGE_BUCKET_COLUMNS]
  const allTools = eventTypes.every((t) => TOOL_EVENT_TYPES.has(t))
  if (allTools) return [...TOOL_BUCKET_COLUMNS]
  return [...ALL_FTS_BUCKET_COLUMNS]
}

function extractEventTypesFromFilters(
  filters: readonly SessionEventMetadataFilter[],
): string[] | undefined {
  const typeFilters = filters.filter(
    (f): f is Extract<SessionEventMetadataFilter, { kind: 'type' }> =>
      f.kind === 'type',
  )
  if (typeFilters.length === 0) return undefined
  let current = new Set<string>(typeFilters[0]!.values.map(String))
  for (let i = 1; i < typeFilters.length; i += 1) {
    const next = new Set<string>(typeFilters[i]!.values.map(String))
    current = new Set([...current].filter((v) => next.has(v)))
  }
  return [...current]
}

function matchesEventMetadataFilters(
  doc: SessionEventSearchDocument,
  filters: readonly SessionEventMetadataFilter[],
): boolean {
  for (const filter of filters) {
    switch (filter.kind) {
      case 'seq': {
        const seq = Number(doc.seq)
        if (filter.from !== undefined && seq < filter.from) return false
        if (filter.to !== undefined && seq > filter.to) return false
        break
      }
      case 'time': {
        const time = Number(doc.time)
        if (filter.from !== undefined && time < filter.from) return false
        if (filter.to !== undefined && time > filter.to) return false
        break
      }
      case 'type': {
        if (!(filter.values as readonly string[]).includes(String(doc.type))) {
          return false
        }
        break
      }
      case 'surface': {
        if (
          !(filter.values as readonly string[]).includes(String(doc.surface))
        ) {
          return false
        }
        break
      }
    }
  }
  return true
}

function matchesSessionFilters(
  header: SessionHeader,
  live: boolean,
  persisted: boolean,
  filters: readonly SessionResultFilter[],
): boolean {
  for (const filter of filters) {
    switch (filter.kind) {
      case 'id': {
        if (!(filter.values as readonly string[]).includes(String(header.id))) {
          return false
        }
        break
      }
      case 'cwd': {
        const cwd = header.cwd ?? null
        if (!(filter.values as readonly (string | null)[]).includes(cwd)) {
          return false
        }
        break
      }
      case 'created-at': {
        if (filter.from !== undefined && header.createdAt < filter.from) {
          return false
        }
        if (filter.to !== undefined && header.createdAt > filter.to) {
          return false
        }
        break
      }
      case 'parent': {
        const parent = header.parentSession
          ? String(header.parentSession)
          : null
        if (!(filter.values as readonly (string | null)[]).includes(parent)) {
          return false
        }
        break
      }
      case 'availability': {
        const wantLive = filter.values.includes('live')
        const wantPersisted = filter.values.includes('persisted')
        if (!((wantLive && live) || (wantPersisted && persisted))) {
          return false
        }
        break
      }
    }
  }
  return true
}

function matchesOriginFilter(
  origin: SessionOrigin | null,
  origins: readonly (SessionOrigin | 'root')[] | undefined,
): boolean {
  if (origins === undefined || origins.length === 0) return true
  if (origin === null) return origins.includes('root')
  return origins.includes(origin)
}

function buildMetadataFiltersFromRequest(
  eventTypes: readonly string[] | undefined,
  surfaces: readonly SearchEventSurface[] | undefined,
): SessionEventMetadataFilter[] {
  const filters: SessionEventMetadataFilter[] = []
  if (eventTypes !== undefined && eventTypes.length > 0) {
    filters.push({
      kind: 'type',
      values: eventTypes as unknown as SessionEventType[],
    })
  }
  if (surfaces !== undefined && surfaces.length > 0) {
    filters.push({
      kind: 'surface',
      values: surfaces as unknown as readonly (
        'current' | 'shadowed' | 'log-only'
      )[],
    })
  }
  return filters
}

function compareMatchedEvents(
  a: MatchedEventInternal,
  b: MatchedEventInternal,
): number {
  if (a.isCompactionSummary !== b.isCompactionSummary) {
    return a.isCompactionSummary ? 1 : -1
  }
  if (a.score !== b.score) return b.score - a.score
  if (a.time !== b.time) return b.time - a.time
  return b.seq - a.seq
}

function compareMatchedSessions(
  a: MatchedSessionCandidate,
  b: MatchedSessionCandidate,
): number {
  if (a.rankScore !== b.rankScore) return b.rankScore - a.rankScore
  if (a.bestMatch.time !== b.bestMatch.time) {
    return b.bestMatch.time - a.bestMatch.time
  }
  return a.sessionId.localeCompare(b.sessionId)
}

const EMPTY_COMPACTION_SUMMARY_SEQS: ReadonlySet<number> = new Set<number>()

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isCompactionSummaryRawEvent(event: SessionEvent): boolean {
  const raw = event as unknown as {
    type?: unknown
    surfaceOp?: { op?: unknown }
    data?: unknown
  }
  if (raw.type === 'compaction/summary') return true
  if (raw.type === 'user/message') {
    if (raw.surfaceOp?.op === 'replace') return true
    if (
      isPlainRecord(raw.data) &&
      isPlainRecord(raw.data.surfaceOp) &&
      raw.data.surfaceOp.op === 'replace'
    ) {
      return true
    }
  }
  if (isPlainRecord(raw.data)) {
    if (raw.data.isCompactionCheckpoint === true) return true
    if (raw.data.source === 'compaction') return true
    if (
      isPlainRecord(raw.data.source) &&
      raw.data.source.kind === 'compaction'
    ) {
      return true
    }
  }
  return false
}

function collectCompactionSummarySeqs(
  events: readonly SessionEvent[],
): ReadonlySet<number> {
  const seqs = new Set<number>()
  for (const event of events) {
    if (isCompactionSummaryRawEvent(event)) seqs.add(Number(event.seq))
  }
  return seqs
}

function isCompactionSummaryDoc(
  doc: SessionEventSearchDocument,
  compactionSummarySeqs?: ReadonlySet<number>,
): boolean {
  if (compactionSummarySeqs?.has(Number(doc.seq)) === true) return true
  if (String(doc.type) === 'compaction/summary') return true
  if (doc.text.includes('<compacted-summary>')) return true
  return false
}

function normalizeMatchesPerSession(value: number | undefined): number {
  if (value === undefined || typeof value !== 'number' || Number.isNaN(value)) {
    return 1
  }
  const normalized = Math.trunc(value)
  if (normalized < 1) return 1
  if (normalized > MAX_MATCHES_PER_SESSION) return MAX_MATCHES_PER_SESSION
  return normalized
}

function cloneTaskSnapshot(task: IndexTaskSnapshot): IndexTaskSnapshot {
  return { ...task }
}

function cloneDbStats(stats: SearchDbStats): SearchDbStats {
  return { ...stats }
}

/**
 * Workspace-scoped search engine that owns index scheduling and merges the
 * SQLite FTS5 index with live session state.
 *
 * Index maintenance is event-driven: session events mark dirty ranges that
 * coalesce into debounced `turn/end`, periodic long-turn checkpoint, and
 * dispose reindex tasks. Searches use two-stage retrieval (FTS5 candidate
 * recall plus a Live Overlay of dirty/live sessions, then exact in-memory
 * matching) and bind cursors to per-workspace or per-session generations so
 * paging fails closed once the indexed corpus changes.
 */
export class WorkspaceSessionQueryEngine
  extends SessionQueryEngine
  implements WorkspaceSearchController, RollbackIndexHooks
{
  static override inject = ['sessions', 'sessionProjections']

  static Config: z<WorkspaceQueryEngineConfig> = z.object({
    path: z.string().default(':memory:'),
    journalMode: z
      .union(['wal', 'delete', 'truncate', 'persist'] as const)
      .default('wal'),
    defaultLimit: z.number().step(1).min(1).max(SQLITE_MAX_PAGE_LIMIT),
    maxLimit: z
      .number()
      .step(1)
      .min(1)
      .max(SQLITE_MAX_PAGE_LIMIT)
      .default(MAX_SEARCH_LIMIT),
    snippetChars: z.number().step(1).min(1).default(DEFAULT_SNIPPET_CHARS),
    turnEndDebounceMs: z
      .number()
      .step(1)
      .min(0)
      .default(DEFAULT_TURN_END_DEBOUNCE_MS),
    longTurnCheckpointMs: z
      .number()
      .step(1)
      .min(100)
      .default(DEFAULT_LONG_TURN_CHECKPOINT_MS),
    checkpointIntervalMs: z
      .number()
      .step(1)
      .min(50)
      .default(DEFAULT_CHECKPOINT_INTERVAL_MS),
    workspaceDebounceMs: z
      .number()
      .step(1)
      .min(0)
      .default(DEFAULT_WORKSPACE_DEBOUNCE_MS),
    batchSize: z.number().step(1).min(1).default(DEFAULT_BATCH_SIZE),
    batchMaxBytes: z
      .number()
      .step(1)
      .min(1024)
      .default(DEFAULT_BATCH_MAX_BYTES),
    lruMaxSessions: z.number().step(1).min(0).default(DEFAULT_LRU_MAX_SESSIONS),
    lruMaxBytes: z.number().step(1).min(0).default(DEFAULT_LRU_MAX_BYTES),
    realpathCacheTtlMs: z
      .number()
      .step(1)
      .min(100)
      .default(DEFAULT_REALPATH_TTL_MS),
    realpathCacheMaxEntries: z
      .number()
      .step(1)
      .min(1)
      .default(DEFAULT_REALPATH_MAX_ENTRIES),
    readWindowMax: z
      .number()
      .step(1)
      .min(0)
      .default(SESSION_QUERY_READ_WINDOW_MAX),
    persistedReadConcurrency: z
      .number()
      .step(1)
      .min(1)
      .max(Number.MAX_SAFE_INTEGER)
      .default(SESSION_QUERY_DEFAULT_PERSISTED_INSPECT_CONCURRENCY),
    preparedSessionCacheSize: z
      .number()
      .step(1)
      .min(1)
      .max(Number.MAX_SAFE_INTEGER)
      .default(SESSION_QUERY_DEFAULT_PREPARED_SESSION_CACHE_SIZE),
  })

  readonly [WORKSPACE_SEARCH_ENGINE_TAG] = true as const
  readonly config: ResolvedEngineConfig

  private readonly instanceId = randomUUID()
  private readonly configStore = new WorkspaceIndexConfigStore()
  private readonly lruCache: SessionEventLruCache
  private readonly realpathCache = new Map<string, RealpathCacheEntry>()
  private readonly sessionWorkspaceHint = new Map<string, string>()
  private readonly enabledWorkspaceIdsCache = new Set<string>()
  private readonly dirtySessions = new Map<string, DirtySessionState>()
  private readonly workspaceStats = new Map<string, WorkspaceRuntimeStats>()
  private readonly optionalFibers: Fiber[] = []
  private readonly taskQueue: InternalTask[] = []
  private readonly recentTasks: IndexTaskSnapshot[] = []
  private readonly inFlightBackground = new Set<Promise<void>>()

  private workerClient: QueryWorkerClient | undefined
  private workerUnsubscribe: (() => void) | undefined
  private workerState: IndexWorkerState = 'stopped'
  private workerLastError: string | null = null
  private workerRestartCount = 0
  private dbStats: SearchDbStats
  private lastDataVersion: number | null = null
  private activeTask: InternalTask | null = null
  private drainingTasks = false
  private idleWaiters: Array<() => void> = []
  private autoCompactQueued = false

  private persistenceService: SessionPersistence | undefined
  private workspaceRegistryService: WorkspaceRegistry | undefined
  private storageDomainService: DomainFacility | undefined
  private checkpointInterval: ReturnType<typeof setInterval> | undefined
  private workspaceSyncTimer: ReturnType<typeof setTimeout> | undefined
  private readonly indexStateListeners = new Set<() => void>()
  private closed = false
  private closePromise: Promise<void> | undefined

  constructor(ctx: Context, config: WorkspaceQueryEngineConfig = {}) {
    super(ctx, (config = resolveEngineConfig(config)))
    this.config = config as ResolvedEngineConfig
    this.lruCache = new SessionEventLruCache(
      this.config.lruMaxSessions,
      this.config.lruMaxBytes,
    )
    this.dbStats = emptyDbStats(this.config.path)

    this.persistenceService = optionalService(ctx, 'sessionPersistence')
    this.workspaceRegistryService = optionalService(ctx, 'workspaceRegistry')
    this.storageDomainService = optionalService(ctx, 'storageDomain')

    const injectFn = (ctx as { inject?: unknown }).inject
    if (typeof injectFn === 'function') {
      this.optionalFibers.push(
        ctx.inject(['sessionPersistence'], (childCtx) => {
          const service = childCtx.sessionPersistence
          this.persistenceService = service
          childCtx.effect(
            () => () => {
              if (this.persistenceService === service) {
                this.persistenceService = undefined
              }
            },
            'workspaceQuery.persistence',
          )
        }),
        ctx.inject(['workspaceRegistry'], (childCtx) => {
          const service = childCtx.workspaceRegistry
          this.workspaceRegistryService = service
          this.sessionWorkspaceHint.clear()
          childCtx.effect(
            () => () => {
              if (this.workspaceRegistryService === service) {
                this.workspaceRegistryService = undefined
              }
            },
            'workspaceQuery.workspaceRegistry',
          )
        }),
        ctx.inject(['storageDomain'], (childCtx) => {
          const service = childCtx.storageDomain
          this.storageDomainService = service
          if (this.workerClient !== undefined && !this.closed) {
            void this.configStore
              .attachStorageDomain(service)
              .then(() => {
                this.syncEnabledWorkspaceCache()
              })
              .catch(() => {})
          }
          childCtx.effect(
            () => () => {
              if (this.storageDomainService === service) {
                this.storageDomainService = undefined
              }
            },
            'workspaceQuery.storageDomain',
          )
        }),
      )
    }

    ctx.effect(
      () => async () => {
        await this.close()
      },
      'workspaceQuery.close',
    )
  }

  protected override async [Service.init](): Promise<void> {
    await super[Service.init]()

    const client = new QueryWorkerClient({
      workerUrl: this.config.workerUrl,
      onStateChange: (state, lastError) => {
        this.workerState = state
        this.workerLastError = lastError
        if (this.workerClient !== undefined) {
          this.workerRestartCount = this.workerClient.totalRestarts
        }
      },
      onReady: (result) => {
        this.dbStats = cloneDbStats(result.dbStats)
        if (this.workerClient !== undefined) {
          this.workerRestartCount = this.workerClient.totalRestarts
        }
        if (result.rebuilt && !this.closed) {
          this.schedulePostRebuildSync()
        }
      },
    })
    this.workerClient = client
    this.workerUnsubscribe = client.onEvent((event) => {
      if (event.type === 'dbStatsChanged') {
        this.dbStats = cloneDbStats(event.dbStats)
      }
    })

    const initResult = await client.init({
      dbPath: this.config.path,
      journalMode: this.config.journalMode,
      tokenizerVersion: TOKENIZER_VERSION,
    })
    this.dbStats = cloneDbStats(initResult.dbStats)
    this.workerState = client.workerState
    this.workerRestartCount = client.totalRestarts
    try {
      this.lastDataVersion = await client.getDataVersion()
    } catch {
      this.lastDataVersion = null
    }

    await this.configStore.open(client, this.getStorageDomain())
    this.syncEnabledWorkspaceCache()

    const onFn = (this.ctx as { on?: unknown }).on
    if (typeof onFn === 'function') {
      this.ctx.on('session/event', (session, event) => {
        this.handleSessionEvent(session, event)
      })
      this.ctx.on('session/created', (session) => {
        this.handleSessionCreated(session)
      })
      this.ctx.on('session/disposed', (session) => {
        this.handleSessionDisposed(session)
      })
      this.ctx.on('workspace/session-archived', (request) => {
        this.handleSessionArchived(String(request.sessionId))
      })
      this.ctx.on('workspace/session-unarchiving', (request) => {
        this.handleSessionUnarchiving(String(request.sessionId))
      })
      this.ctx.on('domain/changed', (change) => {
        if (change.domain === 'workspace') {
          this.realpathCache.clear()
          this.sessionWorkspaceHint.clear()
          if (this.enabledWorkspaceIdsCache.size > 0) {
            this.scheduleWorkspaceSync()
          }
        }
      })
    }

    this.checkpointInterval = setInterval(() => {
      this.runLongTurnCheckpointTick()
    }, this.config.checkpointIntervalMs)
    this.checkpointInterval.unref?.()

    if (this.enabledWorkspaceIdsCache.size > 0) {
      this.schedulePostRebuildSync()
    }
  }

  private schedulePostRebuildSync(): void {
    const enabledIds = [...this.enabledWorkspaceIdsCache]
    for (const workspaceId of enabledIds) {
      this.trackBackground(
        this.enqueueTask({
          kind: 'workspace_incremental',
          workspaceId,
          workspaceTitle: this.workspaceTitleFor(workspaceId),
          sessionId: null,
          priority: 'normal',
          reason: 'startup-sync',
          cancellable: true,
          run: (task) =>
            this.executeWorkspaceBackfill(task, workspaceId, false),
        }).catch(() => {}),
      )
    }
  }

  /**
   * Stop timers, cancel queued work, close the worker, and release optional
   * service fibers. Repeated calls share the same close promise.
   */
  async close(): Promise<void> {
    if (this.closePromise !== undefined) return this.closePromise
    this.closePromise = this.closeInternal()
    return this.closePromise
  }

  private async closeInternal(): Promise<void> {
    this.closed = true
    if (this.checkpointInterval !== undefined) {
      clearInterval(this.checkpointInterval)
      this.checkpointInterval = undefined
    }
    this.indexStateListeners.clear()
    if (this.workspaceSyncTimer !== undefined) {
      clearTimeout(this.workspaceSyncTimer)
      this.workspaceSyncTimer = undefined
    }
    for (const dirty of this.dirtySessions.values()) {
      if (dirty.turnEndTimer !== null) {
        clearTimeout(dirty.turnEndTimer)
        dirty.turnEndTimer = null
      }
    }
    this.dirtySessions.clear()
    this.lruCache.clear()
    this.realpathCache.clear()
    this.sessionWorkspaceHint.clear()

    if (this.activeTask !== null) {
      this.activeTask.controller.abort()
      void this.workerClient
        ?.cancelTask(this.activeTask.snapshot.taskId)
        .catch(() => {})
    }
    while (this.taskQueue.length > 0) {
      const queued = this.taskQueue.shift()!
      this.finishTask(queued, 'cancelled', null)
    }

    const pending: Array<Promise<unknown>> = [...this.inFlightBackground]
    if (this.activeTask !== null) {
      pending.push(
        new Promise<void>((resolve) => {
          this.idleWaiters.push(resolve)
        }),
      )
    }
    await Promise.allSettled(pending)

    this.workerUnsubscribe?.()
    this.workerUnsubscribe = undefined

    await this.configStore.close()

    if (this.workerClient !== undefined) {
      const client = this.workerClient
      this.workerClient = undefined
      await client.close()
    }
    this.workerState = 'stopped'

    for (const fiber of this.optionalFibers) {
      try {
        fiber.dispose()
      } catch {
        // Best-effort cleanup: a failed fiber dispose must not block close.
      }
    }
    this.optionalFibers.length = 0
    this.notifyIdleWaiters()
  }

  /** Resolve once no active, queued, or background work remains. */
  async waitForIdle(workspaceId?: string): Promise<void> {
    while (this.hasPendingWork(workspaceId)) {
      await new Promise<void>((resolve) => {
        this.idleWaiters.push(resolve)
      })
    }
  }

  private hasPendingWork(workspaceId?: string): boolean {
    if (workspaceId === undefined) {
      return (
        this.activeTask !== null ||
        this.taskQueue.length > 0 ||
        this.inFlightBackground.size > 0
      )
    }
    if (this.activeTask?.snapshot.workspaceId === workspaceId) return true
    if (this.taskQueue.some((t) => t.snapshot.workspaceId === workspaceId)) {
      return true
    }
    return false
  }

  private notifyIdleWaiters(): void {
    const waiters = this.idleWaiters.splice(0, this.idleWaiters.length)
    for (const resolve of waiters) resolve()
  }

  private trackBackground(promise: Promise<void>): void {
    this.inFlightBackground.add(promise)
    void promise.finally(() => {
      this.inFlightBackground.delete(promise)
      if (!this.hasPendingWork()) {
        this.notifyIdleWaiters()
      }
    })
  }

  private getPersistence(): SessionPersistence | undefined {
    return (
      this.persistenceService ?? optionalService(this.ctx, 'sessionPersistence')
    )
  }

  private getWorkspaceRegistry(): WorkspaceRegistry | undefined {
    return (
      this.workspaceRegistryService ??
      optionalService(this.ctx, 'workspaceRegistry')
    )
  }

  private getStorageDomain(): DomainFacility | undefined {
    return (
      this.storageDomainService ?? optionalService(this.ctx, 'storageDomain')
    )
  }

  private requireWorker(): QueryWorkerClient {
    if (this.workerClient === undefined || this.closed) {
      throw new SessionQueryError(
        'workspace search engine is not open',
        'SESSION_QUERY_SEARCH_DISABLED',
      )
    }
    if (this.workerState === 'degraded') {
      throw new WorkerDegradedError(
        this.workerLastError ??
          'Search index worker is degraded after repeated failures.',
      )
    }
    return this.workerClient
  }

  private syncEnabledWorkspaceCache(): void {
    const next = new Set(this.configStore.enabledWorkspaceIds())
    let changed = next.size !== this.enabledWorkspaceIdsCache.size
    if (!changed) {
      for (const id of next) {
        if (!this.enabledWorkspaceIdsCache.has(id)) {
          changed = true
          break
        }
      }
    }
    this.enabledWorkspaceIdsCache.clear()
    for (const id of next) {
      this.enabledWorkspaceIdsCache.add(id)
    }
    if (changed) {
      this.emitIndexStateChanged()
    }
  }

  /** Subscribe to config-driven index state changes; returns an unsubscribe. */
  onIndexStateChanged(listener: () => void): () => void {
    this.indexStateListeners.add(listener)
    return () => {
      this.indexStateListeners.delete(listener)
    }
  }

  /** Workspace ids (including the ungrouped bucket) currently enabled. */
  getEnabledWorkspaceIds(): string[] {
    return this.configStore.enabledWorkspaceIds()
  }

  private emitIndexStateChanged(): void {
    for (const listener of [...this.indexStateListeners]) {
      try {
        listener()
      } catch {
        // Listener failures are isolated so one subscriber cannot break others.
      }
    }
  }

  private async syncIfExternalChange(): Promise<void> {
    const worker = this.workerClient
    if (
      worker === undefined ||
      this.closed ||
      this.workerState === 'degraded'
    ) {
      return
    }
    try {
      const currentVersion = await worker.getDataVersion()
      if (this.lastDataVersion === null) {
        this.lastDataVersion = currentVersion
        return
      }
      if (currentVersion !== this.lastDataVersion) {
        this.lastDataVersion = currentVersion
        await this.configStore.reloadFromPersistence()
        this.syncEnabledWorkspaceCache()
        this.realpathCache.clear()
        this.sessionWorkspaceHint.clear()
        this.lruCache.clear()
      }
    } catch {
      // Best-effort cross-process check
    }
  }

  private getWorkspaceRuntimeStats(workspaceId: string): WorkspaceRuntimeStats {
    let stats = this.workspaceStats.get(workspaceId)
    if (stats === undefined) {
      stats = defaultWorkspaceRuntimeStats()
      this.workspaceStats.set(workspaceId, stats)
    }
    return stats
  }

  private listRegisteredWorkspacesSafe(): {
    workspaces: Workspace[]
    complete: boolean
  } {
    const registry = this.getWorkspaceRegistry()
    if (registry === undefined || typeof registry.list !== 'function') {
      return { workspaces: [], complete: false }
    }
    try {
      return { workspaces: [...registry.list()], complete: true }
    } catch {
      return { workspaces: [], complete: false }
    }
  }

  private getArchivedIdSet(): Set<string> {
    const registry = this.getWorkspaceRegistry()
    if (registry === undefined) return new Set()
    try {
      return new Set((registry.archivedSessionIds ?? []).map(String))
    } catch {
      return new Set()
    }
  }

  private workspaceTitleFor(workspaceId: string): string | null {
    if (workspaceId === UNGROUPED_WORKSPACE_ID) return null
    const { workspaces } = this.listRegisteredWorkspacesSafe()
    return workspaces.find((w) => w.id === workspaceId)?.title ?? null
  }

  private assertWorkspaceExists(workspaceId: string): Workspace | null {
    if (workspaceId === UNGROUPED_WORKSPACE_ID) return null
    const { workspaces } = this.listRegisteredWorkspacesSafe()
    const found = workspaces.find((ws) => ws.id === workspaceId)
    if (found === undefined) {
      throw new WorkspaceNotFoundError(workspaceId)
    }
    return found
  }

  private async resolveCanonicalPath(rawPath: string): Promise<string> {
    const now = Date.now()
    const cached = this.realpathCache.get(rawPath)
    if (cached !== undefined && cached.expiresAt > now) {
      this.realpathCache.delete(rawPath)
      this.realpathCache.set(rawPath, cached)
      return cached.value
    }
    if (cached !== undefined) {
      this.realpathCache.delete(rawPath)
    }
    let resolved: string
    try {
      resolved = await realpath(rawPath)
    } catch {
      resolved = resolve(rawPath)
    }
    if (this.realpathCache.size >= this.config.realpathCacheMaxEntries) {
      const oldest = this.realpathCache.keys().next().value
      if (oldest !== undefined) this.realpathCache.delete(oldest)
    }
    this.realpathCache.set(rawPath, {
      value: resolved,
      expiresAt: now + this.config.realpathCacheTtlMs,
    })
    return resolved
  }

  /**
   * Resolve a session's workspace id using in-memory registry state only
   * (never calls `persistence.list()`).
   */
  private resolveWorkspaceForSessionFast(
    sessionId: string,
    cwd: string | undefined,
  ): string {
    const hinted = this.sessionWorkspaceHint.get(sessionId)
    if (hinted !== undefined) return hinted
    const { workspaces } = this.listRegisteredWorkspacesSafe()
    for (const ws of workspaces) {
      if ((ws.sessionIds ?? []).some((id) => String(id) === sessionId)) {
        this.sessionWorkspaceHint.set(sessionId, ws.id)
        return ws.id
      }
    }
    if (cwd !== undefined && cwd.length > 0) {
      const normalizedCwd = resolve(cwd)
      for (const ws of workspaces) {
        if (resolve(ws.path) === normalizedCwd) {
          this.sessionWorkspaceHint.set(sessionId, ws.id)
          return ws.id
        }
        const cachedWsPath = this.realpathCache.get(ws.path)
        if (
          cachedWsPath !== undefined &&
          cachedWsPath.expiresAt > Date.now() &&
          cachedWsPath.value === normalizedCwd
        ) {
          this.sessionWorkspaceHint.set(sessionId, ws.id)
          return ws.id
        }
      }
    }
    return UNGROUPED_WORKSPACE_ID
  }

  private async resolveWorkspaceForHeader(
    sessionId: string,
    cwd: string | undefined,
  ): Promise<string> {
    const fast = this.resolveWorkspaceForSessionFast(sessionId, cwd)
    if (fast !== UNGROUPED_WORKSPACE_ID) return fast
    const { workspaces } = this.listRegisteredWorkspacesSafe()
    if (cwd !== undefined && cwd.length > 0) {
      const cwdCanon = await this.resolveCanonicalPath(cwd)
      for (const ws of workspaces) {
        const wsCanon = await this.resolveCanonicalPath(ws.path)
        if (wsCanon === cwdCanon) {
          this.sessionWorkspaceHint.set(sessionId, ws.id)
          return ws.id
        }
      }
    }
    return UNGROUPED_WORKSPACE_ID
  }

  private async collectCorpusOwnership(
    signal?: AbortSignal,
  ): Promise<CorpusOwnershipResult> {
    assertNotAborted(signal)
    const { workspaces, complete: registryComplete } =
      this.listRegisteredWorkspacesSafe()
    const archivedIds = this.getArchivedIdSet()
    const sessionToWorkspace = new Map<string, string>()
    const pathToWorkspace = new Map<string, string>()
    const canonicalPaths = new Map<string, string>()

    for (const ws of workspaces) {
      for (const sid of ws.sessionIds ?? []) {
        const id = String(sid)
        if (!sessionToWorkspace.has(id)) {
          sessionToWorkspace.set(id, ws.id)
        }
      }
      const canon = await this.resolveCanonicalPath(ws.path)
      canonicalPaths.set(ws.id, canon)
      if (!pathToWorkspace.has(canon)) {
        pathToWorkspace.set(canon, ws.id)
      }
    }

    const sessions = new Map<string, LogicalSessionEntry>()
    const persistence = this.getPersistence()
    let persistenceComplete = false
    if (persistence !== undefined) {
      try {
        const snapshots = await persistence.list(
          signal === undefined ? undefined : { signal },
        )
        assertNotAborted(signal)
        persistenceComplete = true
        for (const snapshot of snapshots) {
          const id = String(snapshot.header.id)
          sessions.set(id, {
            id,
            header: snapshot.header,
            snapshot,
            workspaceId: UNGROUPED_WORKSPACE_ID,
            archived: archivedIds.has(id),
          })
        }
      } catch (error) {
        if (isAbortError(error)) throw error
        persistenceComplete = false
      }
    }

    for (const liveSession of this.ctx.sessions.list()) {
      const id = String(liveSession.id)
      const existing = sessions.get(id)
      sessions.set(id, {
        id,
        header: liveSession.header,
        liveSession,
        snapshot: existing?.snapshot,
        workspaceId: UNGROUPED_WORKSPACE_ID,
        archived: archivedIds.has(id),
      })
    }

    for (const entry of sessions.values()) {
      const direct = sessionToWorkspace.get(entry.id)
      if (direct !== undefined) {
        entry.workspaceId = direct
        this.sessionWorkspaceHint.set(entry.id, direct)
        continue
      }
      if (entry.header.cwd !== undefined && entry.header.cwd.length > 0) {
        const cwdCanon = await this.resolveCanonicalPath(entry.header.cwd)
        const matched = pathToWorkspace.get(cwdCanon)
        if (matched !== undefined) {
          entry.workspaceId = matched
          this.sessionWorkspaceHint.set(entry.id, matched)
        }
      }
    }

    return {
      workspaces,
      canonicalPaths,
      archivedIds,
      sessions,
      complete: registryComplete && persistenceComplete,
    }
  }

  // --------------------------------------------------------------------------
  // Task queue & scheduling
  // --------------------------------------------------------------------------

  private enqueueTask(input: {
    kind: IndexTaskKind
    workspaceId: string | null
    workspaceTitle: string | null
    sessionId: string | null
    priority: 'high' | 'normal' | 'low'
    reason: string | null
    cancellable: boolean
    run: (task: InternalTask) => Promise<void>
  }): Promise<void> {
    if (this.closed) {
      return Promise.resolve()
    }
    const now = Date.now()
    const snapshot: IndexTaskSnapshot = {
      taskId: randomUUID(),
      kind: input.kind,
      phase: 'queued',
      workspaceId: input.workspaceId,
      workspaceTitle: input.workspaceTitle,
      sessionId: input.sessionId,
      progressCompleted: 0,
      progressTotal: 0,
      failedCount: 0,
      cancellable: input.cancellable,
      reason: input.reason,
      error: null,
      createdAt: now,
      startedAt: null,
      updatedAt: now,
      finishedAt: null,
    }
    return new Promise<void>((resolve, reject) => {
      const task: InternalTask = {
        snapshot,
        priority: input.priority,
        controller: new AbortController(),
        run: input.run,
        resolve,
        reject,
        settled: false,
      }
      if (input.priority === 'high') {
        const idx = this.taskQueue.findIndex((t) => t.priority !== 'high')
        if (idx === -1) this.taskQueue.push(task)
        else this.taskQueue.splice(idx, 0, task)
      } else if (input.priority === 'normal') {
        const idx = this.taskQueue.findIndex((t) => t.priority === 'low')
        if (idx === -1) this.taskQueue.push(task)
        else this.taskQueue.splice(idx, 0, task)
      } else {
        this.taskQueue.push(task)
      }
      this.scheduleTaskDrain()
    })
  }

  private scheduleTaskDrain(): void {
    if (this.drainingTasks || this.closed) return
    if (this.taskQueue.length === 0) return
    this.drainingTasks = true
    queueMicrotask(() => {
      void this.drainTasks()
    })
  }

  private async drainTasks(): Promise<void> {
    try {
      while (!this.closed && this.taskQueue.length > 0) {
        const task = this.taskQueue.shift()!
        if (task.settled) continue
        this.activeTask = task
        const now = Date.now()
        task.snapshot.startedAt = now
        task.snapshot.updatedAt = now
        try {
          if (task.controller.signal.aborted) {
            this.finishTask(task, 'cancelled', null)
          } else {
            await task.run(task)
            if (!task.settled) {
              this.finishTask(task, 'completed', null)
            }
          }
        } catch (error) {
          if (!task.settled) {
            if (isAbortError(error) || task.controller.signal.aborted) {
              this.finishTask(task, 'cancelled', null)
            } else {
              this.finishTask(task, 'failed', errorMessage(error))
            }
          }
        } finally {
          if (this.activeTask === task) {
            this.activeTask = null
          }
          if (!this.hasPendingWork()) {
            this.notifyIdleWaiters()
          }
        }
      }
    } finally {
      this.drainingTasks = false
      if (!this.closed && this.taskQueue.length > 0) {
        this.scheduleTaskDrain()
      }
    }
  }

  private updateTaskPhase(
    task: InternalTask,
    phase: IndexTaskPhase,
    patch?: Partial<
      Pick<
        IndexTaskSnapshot,
        'progressCompleted' | 'progressTotal' | 'failedCount' | 'reclaimedBytes'
      >
    >,
  ): void {
    task.snapshot.phase = phase
    task.snapshot.updatedAt = Date.now()
    if (patch?.progressCompleted !== undefined) {
      task.snapshot.progressCompleted = patch.progressCompleted
    }
    if (patch?.progressTotal !== undefined) {
      task.snapshot.progressTotal = patch.progressTotal
    }
    if (patch?.failedCount !== undefined) {
      task.snapshot.failedCount = patch.failedCount
    }
    if (patch?.reclaimedBytes !== undefined) {
      task.snapshot.reclaimedBytes = patch.reclaimedBytes
    }
  }

  private finishTask(
    task: InternalTask,
    phase: 'completed' | 'cancelled' | 'failed',
    error: string | null,
  ): void {
    if (task.settled) return
    task.settled = true
    const now = Date.now()
    task.snapshot.phase = phase
    task.snapshot.error = error
    task.snapshot.updatedAt = now
    task.snapshot.finishedAt = now
    task.snapshot.cancellable = false

    this.recentTasks.unshift(cloneTaskSnapshot(task.snapshot))
    if (this.recentTasks.length > MAX_RECENT_TASKS) {
      this.recentTasks.length = MAX_RECENT_TASKS
    }

    if (task.snapshot.workspaceId !== null) {
      const wsStats = this.getWorkspaceRuntimeStats(task.snapshot.workspaceId)
      wsStats.progressCompleted = task.snapshot.progressCompleted
      wsStats.progressTotal = task.snapshot.progressTotal
      wsStats.lastFailed = task.snapshot.failedCount
      if (phase === 'completed') {
        wsStats.lastIndexedAt = now
        wsStats.lastError = null
      } else if (phase === 'failed') {
        wsStats.lastError = error
      }
    }

    if (phase === 'failed' && error !== null) {
      task.reject(new Error(error))
    } else {
      task.resolve()
    }
  }

  private maybeScheduleAutoCompact(deletedSinceOptimize: number): void {
    if (
      this.closed ||
      this.autoCompactQueued ||
      deletedSinceOptimize < AUTO_OPTIMIZE_DELETED_THRESHOLD
    ) {
      return
    }
    this.autoCompactQueued = true
    this.trackBackground(
      this.enqueueTask({
        kind: 'db_compact',
        workspaceId: null,
        workspaceTitle: null,
        sessionId: null,
        priority: 'low',
        reason: 'auto-optimize',
        cancellable: true,
        run: async (task) => {
          await this.executeCompact(task, false)
        },
      })
        .catch(() => {})
        .finally(() => {
          this.autoCompactQueued = false
        }),
    )
  }

  // --------------------------------------------------------------------------
  // Live session event listeners (3-timing flush + O(1) disabled early exit)
  // --------------------------------------------------------------------------

  private getOrCreateDirtyState(
    sessionId: string,
    workspaceId: string,
    seq: number,
  ): DirtySessionState {
    const now = Date.now()
    let state = this.dirtySessions.get(sessionId)
    if (state === undefined) {
      state = {
        sessionId,
        workspaceId,
        firstDirtySeq: seq,
        lastSeq: seq,
        firstDirtyAt: now,
        lastEventAt: now,
        titleChanged: false,
        turnEndTimer: null,
        checkpointInFlight: false,
      }
      this.dirtySessions.set(sessionId, state)
    } else {
      state.workspaceId = workspaceId
      if (seq >= 0 && seq < state.firstDirtySeq) state.firstDirtySeq = seq
      if (seq > state.lastSeq) state.lastSeq = seq
      state.lastEventAt = now
    }
    return state
  }

  private handleSessionCreated(session: Session): void {
    if (this.closed || this.enabledWorkspaceIdsCache.size === 0) return
    const sessionId = String(session.id)
    const workspaceId = this.resolveWorkspaceForSessionFast(
      sessionId,
      session.header.cwd,
    )
    if (
      !this.enabledWorkspaceIdsCache.has(workspaceId) ||
      this.getArchivedIdSet().has(sessionId)
    ) {
      return
    }
    this.sessionWorkspaceHint.set(sessionId, workspaceId)
  }

  private handleSessionEvent(session: Session, event?: SessionEvent): void {
    // Line 1 O(1) early exit when all workspaces are disabled.
    if (this.closed || this.enabledWorkspaceIdsCache.size === 0) return
    const sessionId = String(session.id)
    const workspaceId = this.resolveWorkspaceForSessionFast(
      sessionId,
      session.header.cwd,
    )
    if (
      !this.enabledWorkspaceIdsCache.has(workspaceId) ||
      this.getArchivedIdSet().has(sessionId)
    ) {
      return
    }

    let resolvedEvent = event
    if (resolvedEvent === undefined) {
      try {
        const events = session.snapshotEvents()
        if (events.length > 0) resolvedEvent = events[events.length - 1]
      } catch {
        // Session may already be disposed; treat missing snapshot as no event.
      }
    }
    const eventSeq =
      resolvedEvent !== undefined ? Number(resolvedEvent.seq) : -1
    const eventType =
      resolvedEvent !== undefined ? String(resolvedEvent.type) : ''

    const dirty = this.getOrCreateDirtyState(sessionId, workspaceId, eventSeq)

    if (eventType === 'session/title') {
      dirty.titleChanged = true
      this.trackBackground(
        this.reindexSession(sessionId, {
          priority: 'high',
          reason: 'title',
        }).catch(() => {}),
      )
      return
    }

    if (eventType === 'turn/end') {
      if (dirty.turnEndTimer !== null) {
        clearTimeout(dirty.turnEndTimer)
      }
      dirty.turnEndTimer = setTimeout(() => {
        // Debounce turn/end so bursty tool events coalesce into one reindex.
        dirty.turnEndTimer = null
        if (this.closed) return
        this.trackBackground(
          this.enqueueSessionReindex(sessionId, 'normal', 'turn/end').catch(
            () => {},
          ),
        )
      }, this.config.turnEndDebounceMs)
      dirty.turnEndTimer.unref?.()
    }
  }

  private handleSessionDisposed(session: Session): void {
    if (this.closed || this.enabledWorkspaceIdsCache.size === 0) return
    const sessionId = String(session.id)
    const workspaceId = this.resolveWorkspaceForSessionFast(
      sessionId,
      session.header.cwd,
    )
    this.lruCache.invalidateSession(sessionId)

    if (
      !this.enabledWorkspaceIdsCache.has(workspaceId) ||
      this.getArchivedIdSet().has(sessionId)
    ) {
      this.clearDirtyState(sessionId)
      return
    }

    let events: SessionEvent[] = []
    try {
      events = [...session.snapshotEvents()]
    } catch {
      events = []
    }
    const title = this.resolveTitleSync(session.header, session, events)
    const dirty = this.getOrCreateDirtyState(
      sessionId,
      workspaceId,
      events.length > 0 ? Number(events[0]!.seq) : -1,
    )
    if (dirty.turnEndTimer !== null) {
      clearTimeout(dirty.turnEndTimer)
      dirty.turnEndTimer = null
    }
    dirty.disposedSnapshot = {
      header: session.header,
      events,
      title,
      persisted: false,
      workspaceId,
    }
    this.trackBackground(
      this.enqueueSessionReindex(sessionId, 'high', 'disposed').catch(() => {}),
    )
  }

  private handleSessionArchived(sessionId: string): void {
    this.clearDirtyState(sessionId)
    this.lruCache.invalidateSession(sessionId)
    if (this.closed || this.workerClient === undefined) return
    this.trackBackground(this.removeSessions([sessionId]).catch(() => {}))
  }

  private handleSessionUnarchiving(sessionId: string): void {
    if (this.closed || this.enabledWorkspaceIdsCache.size === 0) return
    this.trackBackground(
      this.enqueueSessionReindex(sessionId, 'normal', 'unarchive').catch(
        () => {},
      ),
    )
  }

  private runLongTurnCheckpointTick(): void {
    if (this.closed || this.enabledWorkspaceIdsCache.size === 0) return
    const now = Date.now()
    // Long turns may never emit turn/end; flush dirty sessions once their
    // oldest unflushed event ages past the checkpoint threshold. Low priority
    // keeps search latency ahead of background checkpoints.
    for (const dirty of this.dirtySessions.values()) {
      if (
        dirty.checkpointInFlight ||
        dirty.disposedSnapshot !== undefined ||
        !this.enabledWorkspaceIdsCache.has(dirty.workspaceId)
      ) {
        continue
      }
      if (now - dirty.firstDirtyAt >= this.config.longTurnCheckpointMs) {
        dirty.checkpointInFlight = true
        dirty.firstDirtyAt = now
        const sid = dirty.sessionId
        this.trackBackground(
          this.enqueueSessionReindex(sid, 'low', 'checkpoint')
            .catch(() => {})
            .finally(() => {
              const current = this.dirtySessions.get(sid)
              if (current !== undefined) current.checkpointInFlight = false
            }),
        )
      }
    }
  }

  private clearDirtyState(sessionId: string): void {
    const existing = this.dirtySessions.get(sessionId)
    if (existing !== undefined) {
      if (existing.turnEndTimer !== null) {
        clearTimeout(existing.turnEndTimer)
      }
      this.dirtySessions.delete(sessionId)
    }
  }

  private scheduleWorkspaceSync(): void {
    if (this.closed || this.enabledWorkspaceIdsCache.size === 0) return
    if (this.workspaceSyncTimer !== undefined) {
      clearTimeout(this.workspaceSyncTimer)
    }
    this.workspaceSyncTimer = setTimeout(() => {
      this.workspaceSyncTimer = undefined
      if (this.closed || this.enabledWorkspaceIdsCache.size === 0) return
      this.schedulePostRebuildSync()
    }, this.config.workspaceDebounceMs)
    this.workspaceSyncTimer.unref?.()
  }

  // --------------------------------------------------------------------------
  // Session preparation & title resolution
  // --------------------------------------------------------------------------

  private resolveTitleSync(
    header: SessionHeader,
    liveSession: Session | undefined,
    events: readonly SessionEvent[],
  ): string {
    const titleService = optionalService(this.ctx, 'sessionTitle') as
      | { get?: (session: Session) => { title?: unknown } | undefined }
      | undefined
    if (liveSession !== undefined && typeof titleService?.get === 'function') {
      try {
        const title = titleService.get(liveSession)?.title
        if (typeof title === 'string' && title.trim().length > 0) return title
      } catch {
        // Optional title service failed; fall back to folded events/persistence.
      }
    }
    const folded = foldSessionTitle(events)?.title
    if (typeof folded === 'string' && folded.trim().length > 0) return folded
    return readSessionTitle(this.ctx, header) ?? ''
  }

  private async resolveTitle(
    sessionId: string,
    header: SessionHeader,
    liveSession: Session | undefined,
    events: readonly SessionEvent[],
  ): Promise<string> {
    const titleService = optionalService(this.ctx, 'sessionTitle') as
      | {
          readTitle?: (id: SessionId) => Promise<unknown>
          get?: (session: Session) => { title?: unknown } | undefined
        }
      | undefined
    if (
      titleService !== undefined &&
      typeof titleService.readTitle === 'function'
    ) {
      try {
        const result = await titleService.readTitle(SessionId(sessionId))
        if (typeof result === 'string' && result.trim().length > 0) {
          return result
        }
        if (
          typeof result === 'object' &&
          result !== null &&
          typeof (result as { title?: unknown }).title === 'string' &&
          (result as { title: string }).title.trim().length > 0
        ) {
          return (result as { title: string }).title
        }
      } catch {
        // Optional title read failed; fall back to in-memory resolution.
      }
    }
    return this.resolveTitleSync(header, liveSession, events)
  }

  private quickRevisionFor(
    entry: LogicalSessionEntry,
    config: WorkspaceIndexConfig,
  ): string {
    const flags = `${entry.workspaceId}:${config.includeToolResult ? 1 : 0}:${TOKENIZER_VERSION}`
    if (entry.liveSession !== undefined) {
      const events = entry.liveSession.snapshotEvents()
      const lastSeq =
        events.length > 0 ? Number(events[events.length - 1]!.seq) : -1
      return `live:${events.length}:${lastSeq}:${flags}:${entry.snapshot?.revision ?? ''}`
    }
    if (entry.snapshot !== undefined) {
      return `cold:${entry.snapshot.revision}:${flags}`
    }
    return `mem:${entry.id}:${flags}`
  }

  private async buildRawExtractInput(
    entry: LogicalSessionEntry,
    config: WorkspaceIndexConfig,
    signal?: AbortSignal,
    overrideSnapshot?: DisposedSnapshot,
  ): Promise<RawSessionExtractInput> {
    assertNotAborted(signal)
    let header = entry.header
    let events: readonly SessionEvent[] = []
    let title: string
    let persisted = entry.snapshot !== undefined
    let live = entry.liveSession !== undefined

    if (overrideSnapshot !== undefined) {
      header = overrideSnapshot.header
      events = overrideSnapshot.events
      title = overrideSnapshot.title
      persisted = persisted || overrideSnapshot.persisted
      live = false
    } else if (entry.liveSession !== undefined) {
      events = entry.liveSession.snapshotEvents()
      title = await this.resolveTitle(
        entry.id,
        header,
        entry.liveSession,
        events,
      )
    } else if (entry.snapshot !== undefined) {
      const persistence = this.getPersistence()
      if (persistence === undefined) {
        throw new Error('sessionPersistence is unavailable')
      }
      const cold = await readColdSessionLog(
        persistence,
        SessionId(entry.id),
        signal,
      )
      header = cold.header
      events = cold.events
      title = await this.resolveTitle(entry.id, header, undefined, events)
    } else {
      title = await this.resolveTitle(entry.id, header, undefined, [])
    }

    const revision =
      overrideSnapshot !== undefined
        ? `disposed:${events.length}:${events.length > 0 ? Number(events[events.length - 1]!.seq) : -1}:${entry.workspaceId}:${config.includeToolResult ? 1 : 0}:${TOKENIZER_VERSION}`
        : this.quickRevisionFor(entry, config)

    return {
      sessionId: entry.id,
      workspaceId: entry.workspaceId,
      cwd: header.cwd ?? null,
      title,
      origin: header.origin ?? null,
      parentSession: header.parentSession ? String(header.parentSession) : null,
      createdAt: header.createdAt,
      isSeeded: header.isSeeded,
      delegationDepth: header.delegationDepth ?? null,
      agentPreset: header.agentPreset ?? null,
      version: header.version,
      revision,
      live,
      persisted,
      lastIndexedSeq:
        events.length > 0 ? Number(events[events.length - 1]!.seq) : -1,
      eventCount: events.length,
      events: events.map(toRawEventInput),
    }
  }

  // --------------------------------------------------------------------------
  // Task execution handlers
  // --------------------------------------------------------------------------

  private async executeWorkspaceBackfill(
    task: InternalTask,
    workspaceId: string,
    forceRebuild: boolean,
  ): Promise<void> {
    const worker = this.requireWorker()
    const config = this.configStore.get(workspaceId)
    if (!config.enabled) {
      this.updateTaskPhase(task, 'completed', {
        progressCompleted: 0,
        progressTotal: 0,
      })
      return
    }
    await this.syncIfExternalChange()
    this.updateTaskPhase(task, 'scanning')

    const corpus = await this.collectCorpusOwnership(task.controller.signal)
    assertNotAborted(task.controller.signal)

    const targetEntries: LogicalSessionEntry[] = []
    for (const entry of corpus.sessions.values()) {
      if (entry.workspaceId === workspaceId && !entry.archived) {
        targetEntries.push(entry)
      }
    }
    const targetIds = new Set(targetEntries.map((e) => e.id))

    const existingRows =
      await worker.listIndexedSessionsForWorkspace(workspaceId)
    const existingById = new Map<string, IndexedSessionRow>()
    for (const row of existingRows) {
      existingById.set(row.sessionId, row)
    }

    // Only delete obsolete rows when corpus enumeration is complete; a
    // partial listing (unavailable registry/persistence) must not be mistaken
    // for deleted sessions.
    const toDelete: string[] = []
    if (corpus.complete) {
      for (const row of existingRows) {
        if (!targetIds.has(row.sessionId)) {
          toDelete.push(row.sessionId)
        }
      }
    } else {
      // Even when incomplete, still remove explicitly archived sessions.
      for (const row of existingRows) {
        if (corpus.archivedIds.has(row.sessionId)) {
          toDelete.push(row.sessionId)
        }
      }
    }

    if (toDelete.length > 0) {
      const delRes = await worker.deleteSessions({
        taskId: task.snapshot.taskId,
        sessionIds: toDelete,
      })
      this.maybeScheduleAutoCompact(delRes.deletedSinceOptimize)
    }

    const toWrite: LogicalSessionEntry[] = []
    for (const entry of targetEntries) {
      if (forceRebuild) {
        toWrite.push(entry)
        continue
      }
      const existing = existingById.get(entry.id)
      const rev = this.quickRevisionFor(entry, config)
      if (
        existing === undefined ||
        existing.revision !== rev ||
        existing.tokenizerVersion !== TOKENIZER_VERSION ||
        existing.toolResultIndexed !== config.includeToolResult
      ) {
        toWrite.push(entry)
      }
    }

    this.updateTaskPhase(task, 'indexing', {
      progressCompleted: 0,
      progressTotal: toWrite.length,
      failedCount: 0,
    })

    if (toWrite.length === 0) {
      return
    }

    let completed = 0
    let failed = 0
    let batch: RawSessionExtractInput[] = []
    let batchBytes = 0

    const flushBatch = async (): Promise<void> => {
      if (batch.length === 0) return
      assertNotAborted(task.controller.signal)
      const sendBatch = batch
      batch = []
      batchBytes = 0
      const res = await worker.writeSessionsBatch({
        taskId: task.snapshot.taskId,
        workspaceId,
        sessions: sendBatch,
        includeToolResult: config.includeToolResult,
      })
      for (const written of res.sessions) {
        this.clearDirtyIfCleanSeq(written.sessionId, written.lastIndexedSeq)
      }
      completed += sendBatch.length
      this.updateTaskPhase(task, 'indexing', {
        progressCompleted: completed,
        progressTotal: toWrite.length,
        failedCount: failed,
      })
      this.maybeScheduleAutoCompact(res.deletedSinceOptimize)
    }

    for (const entry of toWrite) {
      assertNotAborted(task.controller.signal)
      try {
        const raw = await this.buildRawExtractInput(
          entry,
          config,
          task.controller.signal,
        )
        const size = estimateRawInputBytes(raw)
        if (
          batch.length > 0 &&
          (batch.length >= this.config.batchSize ||
            batchBytes + size > this.config.batchMaxBytes)
        ) {
          await flushBatch()
        }
        batch.push(raw)
        batchBytes += size
      } catch (error) {
        if (isAbortError(error)) throw error
        failed += 1
        completed += 1
        this.updateTaskPhase(task, 'indexing', {
          progressCompleted: completed,
          progressTotal: toWrite.length,
          failedCount: failed,
        })
      }
    }
    await flushBatch()
    this.lastDataVersion = await worker
      .getDataVersion()
      .catch(() => this.lastDataVersion)
  }

  private clearDirtyIfCleanSeq(sessionId: string, indexedSeq: number): void {
    const dirty = this.dirtySessions.get(sessionId)
    if (dirty === undefined) return
    if (dirty.disposedSnapshot !== undefined) {
      if (dirty.lastSeq <= indexedSeq) {
        this.clearDirtyState(sessionId)
      }
      return
    }
    if (dirty.lastSeq <= indexedSeq) {
      this.clearDirtyState(sessionId)
    }
  }

  private enqueueSessionReindex(
    sessionId: string,
    priority: 'high' | 'normal' | 'low',
    reason: SessionReindexReason,
  ): Promise<void> {
    const dirty = this.dirtySessions.get(sessionId)
    const wsId =
      dirty?.workspaceId ?? this.sessionWorkspaceHint.get(sessionId) ?? null
    return this.enqueueTask({
      kind: 'session_reindex',
      workspaceId: wsId,
      workspaceTitle: wsId ? this.workspaceTitleFor(wsId) : null,
      sessionId,
      priority,
      reason,
      cancellable: true,
      run: async (task) => {
        await this.executeSingleSessionReindex(task, sessionId, reason)
      },
    })
  }

  private async executeSingleSessionReindex(
    task: InternalTask,
    sessionId: string,
    reason: SessionReindexReason,
  ): Promise<void> {
    const worker = this.requireWorker()
    const archivedIds = this.getArchivedIdSet()
    const dirty = this.dirtySessions.get(sessionId)
    const disposedSnapshot = dirty?.disposedSnapshot

    if (archivedIds.has(sessionId)) {
      this.clearDirtyState(sessionId)
      this.lruCache.invalidateSession(sessionId)
      await worker.deleteSessions({
        taskId: task.snapshot.taskId,
        sessionIds: [sessionId],
      })
      return
    }

    const liveSession = this.ctx.sessions.get(SessionId(sessionId))
    let snapshot: SessionPersistenceSnapshot | undefined
    const persistence = this.getPersistence()
    if (
      liveSession === undefined &&
      disposedSnapshot === undefined &&
      persistence !== undefined
    ) {
      try {
        snapshot = await persistence.stat(SessionId(sessionId))
      } catch {
        // Fallback: try list only when stat is missing
        if (typeof persistence.stat !== 'function') {
          try {
            const list = await persistence.list()
            snapshot = list.find((s) => String(s.header.id) === sessionId)
          } catch {
            // Session stat/list unavailable; treat the session as not found.
          }
        }
      }
    }

    const header =
      disposedSnapshot?.header ?? liveSession?.header ?? snapshot?.header
    if (header === undefined) {
      this.clearDirtyState(sessionId)
      this.lruCache.invalidateSession(sessionId)
      return
    }

    const workspaceId =
      disposedSnapshot?.workspaceId ??
      (await this.resolveWorkspaceForHeader(sessionId, header.cwd))
    task.snapshot.workspaceId = workspaceId
    task.snapshot.workspaceTitle = this.workspaceTitleFor(workspaceId)

    const config = this.configStore.get(workspaceId)
    if (!config.enabled) {
      this.clearDirtyState(sessionId)
      return
    }

    this.updateTaskPhase(task, 'indexing', {
      progressCompleted: 0,
      progressTotal: 1,
    })

    const entry: LogicalSessionEntry = {
      id: sessionId,
      header,
      liveSession,
      snapshot,
      workspaceId,
      archived: false,
    }

    const raw = await this.buildRawExtractInput(
      entry,
      config,
      task.controller.signal,
      disposedSnapshot,
    )
    const res = await worker.writeSessionsBatch({
      taskId: task.snapshot.taskId,
      workspaceId,
      sessions: [raw],
      includeToolResult: config.includeToolResult,
    })

    if (reason === 'rollback' || reason === 'disposed') {
      this.lruCache.invalidateSession(sessionId)
    }
    if (disposedSnapshot !== undefined) {
      try {
        const docs = buildSessionEventSearchDocuments(
          SessionId(sessionId),
          disposedSnapshot.events,
        )
        this.lruCache.set(
          sessionId,
          raw.revision,
          disposedSnapshot.header,
          disposedSnapshot.title,
          docs,
          collectCompactionSummarySeqs(disposedSnapshot.events),
        )
      } catch {
        // Building cached docs is best-effort; the index write already succeeded.
      }
    }
    const writtenSeq =
      res.sessions[0]?.lastIndexedSeq ?? raw.lastIndexedSeq ?? -1
    if (disposedSnapshot !== undefined) {
      this.clearDirtyState(sessionId)
    } else if (
      reason === 'rollback' ||
      reason === 'title' ||
      reason === 'manual'
    ) {
      this.clearDirtyIfCleanSeq(sessionId, writtenSeq)
    } else {
      this.clearDirtyIfCleanSeq(sessionId, writtenSeq)
    }
    this.updateTaskPhase(task, 'indexing', {
      progressCompleted: 1,
      progressTotal: 1,
    })
    this.maybeScheduleAutoCompact(res.deletedSinceOptimize)
    this.lastDataVersion = await worker
      .getDataVersion()
      .catch(() => this.lastDataVersion)
  }

  private async executeCompact(
    task: InternalTask,
    forceFullVacuum: boolean,
  ): Promise<void> {
    const worker = this.requireWorker()
    this.updateTaskPhase(task, 'compacting', {
      progressCompleted: 0,
      progressTotal: 1,
    })
    const result = await worker.compact({
      taskId: task.snapshot.taskId,
      forceFullVacuum,
      incrementalPages: forceFullVacuum ? 0 : undefined,
    })
    this.dbStats = cloneDbStats(result.after)
    this.updateTaskPhase(task, 'compacting', {
      progressCompleted: 1,
      progressTotal: 1,
      reclaimedBytes: result.reclaimedBytes,
    })
    this.lastDataVersion = await worker
      .getDataVersion()
      .catch(() => this.lastDataVersion)
  }

  // --------------------------------------------------------------------------
  // Rollback hooks & controller deletion/refresh
  // --------------------------------------------------------------------------

  /** Invalidate cached docs and enqueue a high-priority reindex for one session. */
  async reindexSession(
    sessionId: string,
    options?: { priority?: 'high'; reason?: 'rollback' | 'manual' | 'title' },
  ): Promise<void> {
    const priority = options?.priority ?? 'high'
    const reason = options?.reason ?? 'manual'
    if (reason === 'rollback') {
      this.clearDirtyState(sessionId)
      this.lruCache.invalidateSession(sessionId)
    } else {
      this.lruCache.invalidateSession(sessionId)
    }
    await this.enqueueSessionReindex(sessionId, priority, reason)
  }

  /** Drop local state and index rows for the given sessions. */
  async removeSessions(sessionIds: readonly string[]): Promise<void> {
    const unique = [...new Set(sessionIds.filter((id) => id.length > 0))]
    if (unique.length === 0) return
    for (const id of unique) {
      this.clearDirtyState(id)
      this.lruCache.invalidateSession(id)
      this.sessionWorkspaceHint.delete(id)
    }
    if (this.closed || this.workerClient === undefined) return
    const res = await this.workerClient.deleteSessions({ sessionIds: unique })
    this.maybeScheduleAutoCompact(res.deletedSinceOptimize)
    this.lastDataVersion = await this.workerClient
      .getDataVersion()
      .catch(() => this.lastDataVersion)
  }

  /** Re-resolve workspace membership and reindex (or remove) the given sessions. */
  async refreshSessions(sessionIds: readonly string[]): Promise<void> {
    const unique = [...new Set(sessionIds.filter((id) => id.length > 0))]
    if (unique.length === 0 || this.closed) return
    const archivedIds = this.getArchivedIdSet()
    const toRemove: string[] = []
    for (const id of unique) {
      if (archivedIds.has(id)) {
        toRemove.push(id)
      } else {
        this.lruCache.invalidateSession(id)
        await this.enqueueSessionReindex(id, 'normal', 'unarchive')
      }
    }
    if (toRemove.length > 0) {
      await this.removeSessions(toRemove)
    }
  }

  // --------------------------------------------------------------------------
  // Task & worker observability API
  // --------------------------------------------------------------------------

  /** Snapshot of worker health, tasks, and database stats. */
  getWorkerStatus(): IndexWorkerStatus {
    return {
      workerState: this.workerState,
      restartCount: this.workerClient?.totalRestarts ?? this.workerRestartCount,
      activeTask:
        this.activeTask !== null
          ? cloneTaskSnapshot(this.activeTask.snapshot)
          : null,
      queuedTasks: this.taskQueue.map((t) => cloneTaskSnapshot(t.snapshot)),
      recentTasks: this.recentTasks.map(cloneTaskSnapshot),
      dbStats: cloneDbStats(this.dbStats),
      lastError: this.workerLastError,
    }
  }

  /** Abort an active task or cancel a queued one; returns the latest snapshot. */
  async cancelTask(taskId: string): Promise<IndexTaskSnapshot> {
    if (this.activeTask?.snapshot.taskId === taskId) {
      this.activeTask.controller.abort()
      void this.workerClient?.cancelTask(taskId).catch(() => {})
      return cloneTaskSnapshot(this.activeTask.snapshot)
    }
    const idx = this.taskQueue.findIndex((t) => t.snapshot.taskId === taskId)
    if (idx !== -1) {
      const [task] = this.taskQueue.splice(idx, 1)
      this.finishTask(task!, 'cancelled', null)
      return cloneTaskSnapshot(task!.snapshot)
    }
    const recent = this.recentTasks.find((t) => t.taskId === taskId)
    if (recent !== undefined) {
      return cloneTaskSnapshot(recent)
    }
    throw new TaskNotFoundError(taskId)
  }

  /** Run FTS optimize plus incremental vacuum (or full VACUUM) as a task. */
  async compactIndex(
    request?: CompactSearchIndexRequest,
  ): Promise<IndexTaskSnapshot> {
    const forceFullVacuum = request?.forceFullVacuum === true
    let finishedTaskId = ''
    await this.enqueueTask({
      kind: 'db_compact',
      workspaceId: null,
      workspaceTitle: null,
      sessionId: null,
      priority: 'normal',
      reason: forceFullVacuum ? 'manual-vacuum' : 'manual-compact',
      cancellable: true,
      run: async (task) => {
        finishedTaskId = task.snapshot.taskId
        await this.executeCompact(task, forceFullVacuum)
      },
    })
    const found = this.recentTasks.find((t) => t.taskId === finishedTaskId)
    if (found !== undefined) return cloneTaskSnapshot(found)
    throw new TaskNotFoundError(finishedTaskId)
  }

  /** Restart a degraded or stopped worker and resync enabled workspaces. */
  async retryWorker(): Promise<IndexWorkerStatus> {
    if (this.workerClient === undefined || this.closed) {
      throw new SessionQueryError(
        'workspace search engine is not open',
        'SESSION_QUERY_SEARCH_DISABLED',
      )
    }
    const res = await this.workerClient.retryRestart()
    this.dbStats = cloneDbStats(res.dbStats)
    this.workerState = this.workerClient.workerState
    this.workerLastError = this.workerClient.currentError
    this.workerRestartCount = this.workerClient.totalRestarts
    if (this.enabledWorkspaceIdsCache.size > 0) {
      this.schedulePostRebuildSync()
    }
    return this.getWorkerStatus()
  }

  // --------------------------------------------------------------------------
  // Workspace index management controller methods
  // --------------------------------------------------------------------------

  private activeTaskForWorkspace(
    workspaceId: string,
  ): IndexTaskSnapshot | null {
    if (this.activeTask?.snapshot.workspaceId === workspaceId) {
      return cloneTaskSnapshot(this.activeTask.snapshot)
    }
    const queued = this.taskQueue.find(
      (t) => t.snapshot.workspaceId === workspaceId,
    )
    return queued !== undefined ? cloneTaskSnapshot(queued.snapshot) : null
  }

  private buildWorkspaceSummary(
    workspaceId: string,
    title: string,
    path: string | null,
    totalSessions: number,
    stat: WorkspaceSummaryStatRow | undefined,
  ): WorkspaceIndexSummary {
    const config = this.configStore.get(workspaceId)
    const runtime = this.getWorkspaceRuntimeStats(workspaceId)
    const activeTask = this.activeTaskForWorkspace(workspaceId)
    const status: WorkspaceIndexStatus =
      activeTask !== null
        ? 'indexing'
        : runtime.lastError !== null
          ? 'error'
          : 'idle'

    return {
      workspaceId,
      title,
      path,
      isUngrouped: workspaceId === UNGROUPED_WORKSPACE_ID,
      enabled: config.enabled,
      includeToolResult: config.includeToolResult,
      status,
      totalSessions,
      indexedSessions: stat?.sessionCount ?? 0,
      indexSizeBytes: stat?.logicalIndexBytes ?? 0,
      progressCompleted:
        activeTask?.progressCompleted ?? runtime.progressCompleted,
      progressTotal: activeTask?.progressTotal ?? runtime.progressTotal,
      lastFailed: activeTask?.failedCount ?? runtime.lastFailed,
      lastIndexedAt: stat?.lastIndexedAt ?? runtime.lastIndexedAt,
      lastError: runtime.lastError,
      updatedAt: config.updatedAt,
      activeTask,
      needsTokenizerRebuild: (stat?.needsTokenizerRebuildCount ?? 0) > 0,
    }
  }

  private async summarizeSingleWorkspace(
    workspaceId: string,
  ): Promise<WorkspaceIndexSummary> {
    const worker = this.workerClient
    const ws = this.assertWorkspaceExists(workspaceId)
    const stats =
      worker !== undefined && this.workerState !== 'degraded'
        ? await worker.getWorkspaceSummaryStats().catch(() => [])
        : []
    const stat = stats.find((s) => s.workspaceId === workspaceId)
    let totalSessions = 0
    try {
      const corpus = await this.collectCorpusOwnership()
      for (const entry of corpus.sessions.values()) {
        if (entry.workspaceId === workspaceId && !entry.archived) {
          totalSessions += 1
        }
      }
    } catch {
      // Corpus enumeration is optional here; summary still reports index stats.
    }
    return this.buildWorkspaceSummary(
      workspaceId,
      ws?.title ?? '',
      ws ? await this.resolveCanonicalPath(ws.path) : null,
      totalSessions,
      stat,
    )
  }

  /** Aggregate index status across registered workspaces and the ungrouped bucket. */
  async getIndexStatus(signal?: AbortSignal): Promise<SearchIndexStatusResult> {
    assertNotAborted(signal)
    await this.syncIfExternalChange()
    const worker = this.workerClient
    if (worker !== undefined && this.workerState !== 'degraded') {
      try {
        this.dbStats = await worker.getDbStats()
      } catch {
        // Keep the last known db stats when the worker cannot answer.
      }
    }
    const corpus = await this.collectCorpusOwnership(signal)
    const statsRows =
      worker !== undefined && this.workerState !== 'degraded'
        ? await worker.getWorkspaceSummaryStats().catch(() => [])
        : []
    const statsByWs = new Map(statsRows.map((row) => [row.workspaceId, row]))
    const countsByWs = new Map<string, number>()
    for (const entry of corpus.sessions.values()) {
      if (entry.archived) continue
      countsByWs.set(
        entry.workspaceId,
        (countsByWs.get(entry.workspaceId) ?? 0) + 1,
      )
    }

    const workspaces: WorkspaceIndexSummary[] = []
    for (const ws of corpus.workspaces) {
      workspaces.push(
        this.buildWorkspaceSummary(
          ws.id,
          ws.title,
          corpus.canonicalPaths.get(ws.id) ?? ws.path,
          countsByWs.get(ws.id) ?? 0,
          statsByWs.get(ws.id),
        ),
      )
    }

    const ungroupedTotal = countsByWs.get(UNGROUPED_WORKSPACE_ID) ?? 0
    const ungroupedStat = statsByWs.get(UNGROUPED_WORKSPACE_ID)
    if (
      ungroupedTotal > 0 ||
      (ungroupedStat?.sessionCount ?? 0) > 0 ||
      this.configStore.isEnabled(UNGROUPED_WORKSPACE_ID)
    ) {
      workspaces.push(
        this.buildWorkspaceSummary(
          UNGROUPED_WORKSPACE_ID,
          '',
          null,
          ungroupedTotal,
          ungroupedStat,
        ),
      )
    }

    let enabledWorkspaceCount = 0
    let totalIndexedSessions = 0
    for (const ws of workspaces) {
      if (ws.enabled) enabledWorkspaceCount += 1
      totalIndexedSessions += ws.indexedSessions
    }

    return {
      available: true,
      unavailableReason: null,
      dbPath: this.dbStats.dbPath ?? this.config.path,
      dbSizeBytes: this.dbStats.dbSizeBytes,
      dbStats: cloneDbStats(this.dbStats),
      workerStatus: this.getWorkerStatus(),
      enabledWorkspaceCount,
      totalIndexedSessions,
      workspaces,
    }
  }

  /** Persist a workspace's index config, cancelling/clearing or resyncing as needed. */
  async updateWorkspaceConfig(
    request: UpdateWorkspaceIndexRequest,
  ): Promise<WorkspaceIndexSummary> {
    this.assertWorkspaceExists(request.workspaceId)
    const worker = this.requireWorker()
    const prev = this.configStore.get(request.workspaceId)
    const next: WorkspaceIndexConfig = {
      enabled: request.enabled ?? prev.enabled,
      includeToolResult: request.includeToolResult ?? prev.includeToolResult,
      updatedAt: Date.now(),
    }
    await this.configStore.set(request.workspaceId, next)
    this.syncEnabledWorkspaceCache()

    if (!next.enabled) {
      // Cancel any running/queued work for this workspace
      await this.cancelWorkspace(request.workspaceId)
      for (const dirty of [...this.dirtySessions.values()]) {
        if (dirty.workspaceId === request.workspaceId) {
          this.clearDirtyState(dirty.sessionId)
        }
      }
      if (request.clearIndex !== false) {
        const taskPromise = this.enqueueTask({
          kind: 'workspace_clear',
          workspaceId: request.workspaceId,
          workspaceTitle: this.workspaceTitleFor(request.workspaceId),
          sessionId: null,
          priority: 'normal',
          reason: 'disable-clear',
          cancellable: false,
          run: async (task) => {
            this.updateTaskPhase(task, 'indexing', {
              progressCompleted: 0,
              progressTotal: 1,
            })
            const res = await worker.clearWorkspace({
              taskId: task.snapshot.taskId,
              workspaceId: request.workspaceId,
            })
            this.maybeScheduleAutoCompact(res.deletedSinceOptimize)
            this.updateTaskPhase(task, 'indexing', {
              progressCompleted: 1,
              progressTotal: 1,
            })
          },
        })
        await taskPromise
      }
    } else if (
      !prev.enabled ||
      next.includeToolResult !== prev.includeToolResult
    ) {
      const rebuild =
        next.includeToolResult !== prev.includeToolResult && prev.enabled
      this.trackBackground(
        this.enqueueTask({
          kind: rebuild ? 'workspace_rebuild' : 'workspace_incremental',
          workspaceId: request.workspaceId,
          workspaceTitle: this.workspaceTitleFor(request.workspaceId),
          sessionId: null,
          priority: 'normal',
          reason: rebuild ? 'include-tool-result-changed' : 'enabled',
          cancellable: true,
          run: (task) =>
            this.executeWorkspaceBackfill(task, request.workspaceId, rebuild),
        }).catch(() => {}),
      )
    }

    return this.summarizeSingleWorkspace(request.workspaceId)
  }

  /** Force a full reindex of one enabled workspace after clearing cached docs. */
  async rebuildWorkspace(workspaceId: string): Promise<WorkspaceIndexSummary> {
    this.assertWorkspaceExists(workspaceId)
    this.requireWorker()
    if (!this.configStore.isEnabled(workspaceId)) {
      throw new WorkspaceIndexDisabledError(workspaceId)
    }
    this.lruCache.clear()
    this.trackBackground(
      this.enqueueTask({
        kind: 'workspace_rebuild',
        workspaceId,
        workspaceTitle: this.workspaceTitleFor(workspaceId),
        sessionId: null,
        priority: 'normal',
        reason: 'manual-rebuild',
        cancellable: true,
        run: (task) => this.executeWorkspaceBackfill(task, workspaceId, true),
      }).catch(() => {}),
    )
    return this.summarizeSingleWorkspace(workspaceId)
  }

  /** Cancel workspace work and remove all indexed rows for that workspace. */
  async clearWorkspace(workspaceId: string): Promise<WorkspaceIndexSummary> {
    this.assertWorkspaceExists(workspaceId)
    const worker = this.requireWorker()
    await this.cancelWorkspace(workspaceId)
    for (const dirty of [...this.dirtySessions.values()]) {
      if (dirty.workspaceId === workspaceId) {
        this.clearDirtyState(dirty.sessionId)
      }
    }
    await this.enqueueTask({
      kind: 'workspace_clear',
      workspaceId,
      workspaceTitle: this.workspaceTitleFor(workspaceId),
      sessionId: null,
      priority: 'normal',
      reason: 'manual-clear',
      cancellable: false,
      run: async (task) => {
        this.updateTaskPhase(task, 'indexing', {
          progressCompleted: 0,
          progressTotal: 1,
        })
        const res = await worker.clearWorkspace({
          taskId: task.snapshot.taskId,
          workspaceId,
        })
        this.maybeScheduleAutoCompact(res.deletedSinceOptimize)
        this.updateTaskPhase(task, 'indexing', {
          progressCompleted: 1,
          progressTotal: 1,
        })
      },
    })
    this.emitIndexStateChanged()
    return this.summarizeSingleWorkspace(workspaceId)
  }

  /** Abort the active task and drop queued tasks belonging to one workspace. */
  async cancelWorkspace(workspaceId: string): Promise<WorkspaceIndexSummary> {
    this.assertWorkspaceExists(workspaceId)
    if (this.activeTask?.snapshot.workspaceId === workspaceId) {
      this.activeTask.controller.abort()
      void this.workerClient
        ?.cancelTask(this.activeTask.snapshot.taskId)
        .catch(() => {})
    }
    for (let i = this.taskQueue.length - 1; i >= 0; i -= 1) {
      if (this.taskQueue[i]!.snapshot.workspaceId === workspaceId) {
        const [task] = this.taskQueue.splice(i, 1)
        this.finishTask(task!, 'cancelled', null)
      }
    }
    return this.summarizeSingleWorkspace(workspaceId)
  }

  // --------------------------------------------------------------------------
  // In-memory session event loading & matching (LRU + Live Overlay)
  // --------------------------------------------------------------------------

  /**
   * Load searchable event docs from the freshest available source: disposed
   * snapshot, live session memory, or cold persistence (LRU cached by
   * revision). Returns null when the session cannot be read.
   */
  private async loadSessionDocs(
    sessionId: string,
    revisionHint: string | undefined,
    fallbackHeader: SessionHeader | undefined,
    fallbackTitle: string | undefined,
    signal?: AbortSignal,
  ): Promise<{
    header: SessionHeader
    title: string
    docs: SessionEventSearchDocument[]
    compactionSummarySeqs: ReadonlySet<number>
    live: boolean
    persisted: boolean
  } | null> {
    assertNotAborted(signal)
    const dirty = this.dirtySessions.get(sessionId)
    if (dirty?.disposedSnapshot !== undefined) {
      const snap = dirty.disposedSnapshot
      return {
        header: snap.header,
        title: snap.title,
        docs: buildSessionEventSearchDocuments(
          SessionId(sessionId),
          snap.events,
        ),
        compactionSummarySeqs: collectCompactionSummarySeqs(snap.events),
        live: false,
        persisted: snap.persisted,
      }
    }

    const liveSession = this.ctx.sessions.get(SessionId(sessionId))
    if (liveSession !== undefined) {
      const events = liveSession.snapshotEvents()
      const title =
        this.resolveTitleSync(liveSession.header, liveSession, events) ||
        fallbackTitle ||
        ''
      let persisted = false
      if (revisionHint?.startsWith('cold:')) {
        persisted = true
      } else if (revisionHint?.startsWith('live:')) {
        const parts = revisionHint.split(':')
        persisted = parts.length > 6 && parts[6]!.length > 0
      } else {
        const persistence = this.getPersistence()
        if (
          persistence !== undefined &&
          typeof persistence.stat === 'function'
        ) {
          try {
            persisted =
              (await persistence.stat(SessionId(sessionId))) !== undefined
          } catch {
            // Stat is advisory; the persisted flag stays false when unavailable.
          }
        }
      }
      return {
        header: liveSession.header,
        title,
        docs: buildSessionEventSearchDocuments(SessionId(sessionId), events),
        compactionSummarySeqs: collectCompactionSummarySeqs(events),
        live: true,
        persisted,
      }
    }

    const persistence = this.getPersistence()
    if (persistence === undefined) {
      return fallbackHeader !== undefined
        ? {
            header: fallbackHeader,
            title: fallbackTitle ?? '',
            docs: [],
            compactionSummarySeqs: EMPTY_COMPACTION_SUMMARY_SEQS,
            live: false,
            persisted: false,
          }
        : null
    }

    let rev = revisionHint
    if (rev === undefined && typeof persistence.stat === 'function') {
      try {
        rev = String(
          (await persistence.stat(SessionId(sessionId)))?.revision ?? '',
        )
      } catch {
        rev = undefined
      }
    }

    if (rev !== undefined && rev.length > 0) {
      const cached = this.lruCache.get(sessionId, rev)
      if (cached !== undefined) {
        return {
          header: cached.header,
          title: cached.title,
          docs: cached.docs,
          compactionSummarySeqs: cached.compactionSummarySeqs,
          live: false,
          persisted: true,
        }
      }
    }

    try {
      const cold = await readColdSessionLog(
        persistence,
        SessionId(sessionId),
        signal,
      )
      const title = await this.resolveTitle(
        sessionId,
        cold.header,
        undefined,
        cold.events,
      )
      const docs = buildSessionEventSearchDocuments(
        SessionId(sessionId),
        cold.events,
      )
      const compactionSummarySeqs = collectCompactionSummarySeqs(cold.events)
      const cacheKeyRev =
        rev && rev.length > 0
          ? rev
          : `cold:${cold.events.length}:${cold.events.length > 0 ? Number(cold.events[cold.events.length - 1]!.seq) : -1}`
      this.lruCache.set(
        sessionId,
        cacheKeyRev,
        cold.header,
        title,
        docs,
        compactionSummarySeqs,
      )
      return {
        header: cold.header,
        title: title || fallbackTitle || '',
        docs,
        compactionSummarySeqs,
        live: false,
        persisted: true,
      }
    } catch (error) {
      if (isAbortError(error)) throw error
      return null
    }
  }

  /**
   * Apply the parsed query and metadata filters to in-memory docs, producing
   * ranked matches with snippets. Surfaces and exclusions are enforced here,
   * not in FTS5 candidate recall.
   */
  private matchDocsInMemory(
    sessionId: string,
    title: string,
    docs: readonly SessionEventSearchDocument[],
    parsed: ParsedSearchQuery,
    filters: readonly SessionEventMetadataFilter[],
    options?: {
      maxSeqExclusive?: number
      compactionSummarySeqs?: ReadonlySet<number>
    },
  ): MatchedEventInternal[] {
    const matches: MatchedEventInternal[] = []
    const titleMatched =
      title.length > 0 && matchTextWithParsedQuery(title, parsed)
    const maxSeq = options?.maxSeqExclusive

    for (const doc of docs) {
      if (maxSeq !== undefined && Number(doc.seq) >= maxSeq) continue
      if (!matchesEventMetadataFilters(doc, filters)) continue

      // Match body strictly first; include title only when query hits title
      // so surface='current' rejects hits whose query appears solely in shadowed body.
      // Also reject events whose body contains any excluded clause even if title matches.
      const bodyExcluded = matchesExcludedClauses(doc.text, parsed)
      const bodyMatched =
        !bodyExcluded && matchTextWithParsedQuery(doc.text, parsed)
      const effectiveTitleMatched = titleMatched && !bodyExcluded
      const combinedMatched =
        !bodyExcluded &&
        !bodyMatched &&
        !effectiveTitleMatched &&
        title.length > 0
          ? matchTextWithParsedQuery(`${title}\n${doc.text}`, parsed)
          : false

      if (!bodyMatched && !effectiveTitleMatched && !combinedMatched) continue
      const { snippet, matchField } = buildSnippet(
        doc.text,
        title,
        parsed.displayTerms,
        this.config.snippetChars,
      )
      const lowerDoc = doc.text.toLowerCase()
      const termHits = parsed.displayTerms.filter((t) =>
        lowerDoc.includes(t.toLowerCase()),
      ).length
      const score =
        (matchField === 'both' ? 10 : matchField === 'title' ? 6 : 3) +
        Math.min(termHits, 5) * 0.2
      matches.push({
        sessionId,
        seq: Number(doc.seq),
        type: String(doc.type),
        time: Number(doc.time),
        surface: doc.surface as SearchEventSurface,
        snippet,
        matchField,
        score,
        isCompactionSummary: isCompactionSummaryDoc(
          doc,
          options?.compactionSummarySeqs,
        ),
      })
    }

    // If no event doc matched, allow a synthetic title hit only when filters
    // admit session/title + log-only (never leak past surface='current').
    if (matches.length === 0 && titleMatched && maxSeq === undefined) {
      const syntheticDoc: SessionEventSearchDocument = {
        sessionId: SessionId(sessionId),
        seq: SessionSeq(0),
        type: 'session/title' as SessionEventType,
        time: 0,
        surface: 'log-only',
        text: title,
      }
      if (matchesEventMetadataFilters(syntheticDoc, filters)) {
        const { snippet } = buildSnippet(
          '',
          title,
          parsed.displayTerms,
          this.config.snippetChars,
        )
        matches.push({
          sessionId,
          seq: 0,
          type: 'session/title',
          time: 0,
          surface: 'log-only',
          snippet,
          matchField: 'title',
          score: 5,
          isCompactionSummary: false,
        })
      }
    }

    matches.sort(compareMatchedEvents)
    return matches
  }

  /**
   * Evaluate sessions with pending dirty state directly from memory so events
   * not yet written to the index are searchable and fresher revisions shadow
   * stale FTS rows. Only dirty sessions need overlay evaluation.
   */
  private async evaluateLiveOverlaySessions(input: {
    parsed: ParsedSearchQuery
    targetWorkspaceIds: ReadonlySet<string>
    eventFilters: readonly SessionEventMetadataFilter[]
    sessionFilters?: readonly SessionResultFilter[]
    origins?: readonly (SessionOrigin | 'root')[]
    archivedIds: ReadonlySet<string>
    matchesPerSession?: number
    signal?: AbortSignal
  }): Promise<{
    liveEvaluatedIds: Set<string>
    liveHits: MatchedSessionCandidate[]
  }> {
    const liveEvaluatedIds = new Set<string>()
    const liveHits: MatchedSessionCandidate[] = []
    const matchesPerSession = normalizeMatchesPerSession(
      input.matchesPerSession,
    )

    for (const dirty of this.dirtySessions.values()) {
      assertNotAborted(input.signal)
      if (!input.targetWorkspaceIds.has(dirty.workspaceId)) continue
      if (input.archivedIds.has(dirty.sessionId)) continue

      const loaded = await this.loadSessionDocs(
        dirty.sessionId,
        undefined,
        undefined,
        undefined,
        input.signal,
      )
      if (loaded === null) continue
      liveEvaluatedIds.add(dirty.sessionId)

      if (
        input.sessionFilters !== undefined &&
        !matchesSessionFilters(
          loaded.header,
          loaded.live,
          loaded.persisted,
          input.sessionFilters,
        )
      ) {
        continue
      }
      if (
        !matchesOriginFilter(
          (loaded.header.origin ?? null) as SessionOrigin | null,
          input.origins,
        )
      ) {
        continue
      }

      const eventMatches = this.matchDocsInMemory(
        dirty.sessionId,
        loaded.title,
        loaded.docs,
        input.parsed,
        input.eventFilters,
        { compactionSummarySeqs: loaded.compactionSummarySeqs },
      )
      if (eventMatches.length === 0) continue
      const matches = eventMatches.slice(0, matchesPerSession)
      const best = matches[0]!
      if (best.type === 'session/title' && best.time === 0) {
        best.time = loaded.header.createdAt
      }
      liveHits.push({
        sessionId: dirty.sessionId,
        workspaceId: dirty.workspaceId,
        header: loaded.header,
        title: loaded.title,
        live: loaded.live,
        persisted: loaded.persisted,
        liveOverlay: true,
        matchCount: eventMatches.length,
        bestMatch: best,
        matches,
        rankScore: best.score + 0.01,
      })
    }

    return { liveEvaluatedIds, liveHits }
  }

  /**
   * Two-stage session search. Stage 1 recalls candidate sessions from FTS5
   * without exclusion clauses and evaluates the Live Overlay in parallel;
   * stage 2 loads exact documents, applies metadata/surface filters, and
   * computes snippets and ranking. The candidate window expands once if
   * stage-2 filtering leaves too few results.
   */
  private async runTwoStageSessionSearch(input: {
    parsed: ParsedSearchQuery
    targetWorkspaceIds: string[]
    eventFilters: readonly SessionEventMetadataFilter[]
    sessionFilters?: readonly SessionResultFilter[]
    origins?: readonly (SessionOrigin | 'root')[]
    limit: number
    offset: number
    matchesPerSession?: number
    signal?: AbortSignal
  }): Promise<{
    page: MatchedSessionCandidate[]
    hasMore: boolean
    totalMatched: number
  }> {
    assertNotAborted(input.signal)
    const matchesPerSession = normalizeMatchesPerSession(
      input.matchesPerSession,
    )
    if (input.targetWorkspaceIds.length === 0) {
      return { page: [], hasMore: false, totalMatched: 0 }
    }

    const worker = this.requireWorker()
    const targetSet = new Set(input.targetWorkspaceIds)
    const archivedIds = this.getArchivedIdSet()
    const eventTypes = extractEventTypesFromFilters(input.eventFilters)
    const columns = selectTargetColumns(eventTypes)
    // Omit exclusions in Stage-1 session-level recall so an unrelated event containing
    // an excluded term never suppresses a session with another valid matching event.
    const bucketMatch = buildBucketFtsMatchQuery(input.parsed, columns, {
      includeExcludes: false,
    })
    const originsForSql =
      input.origins === undefined || input.origins.length === 0
        ? []
        : [...input.origins]

    const needed = input.offset + input.limit + 1
    let candidateLimit = Math.min(
      MAX_CANDIDATE_LIMIT,
      Math.max(needed * 5, 120),
    )

    // Evaluate dirty/live sessions in parallel with FTS5 recall so their
    // freshest state is visible without waiting for index writes.
    const livePromise = this.evaluateLiveOverlaySessions({
      parsed: input.parsed,
      targetWorkspaceIds: targetSet,
      eventFilters: input.eventFilters,
      sessionFilters: input.sessionFilters,
      origins: input.origins,
      archivedIds,
      matchesPerSession,
      signal: input.signal,
    })

    let ftsCandidates: CandidateSessionHit[] = []
    try {
      ftsCandidates = await worker.queryCandidates({
        ftsMatch: bucketMatch,
        columns,
        workspaceIds: input.targetWorkspaceIds,
        origins: originsForSql,
        limit: candidateLimit,
      })
    } catch (error) {
      if (isAbortError(error)) throw error
      throw error
    }

    const { liveEvaluatedIds, liveHits } = await livePromise

    // Live Overlay hits are authoritative for their session ids; seed the
    // evaluated set so FTS5 candidates cannot duplicate or override them.
    const evaluatedIds = new Set<string>(liveEvaluatedIds)
    const merged: MatchedSessionCandidate[] = [...liveHits]

    const evaluateFtsBatch = async (
      candidates: readonly CandidateSessionHit[],
    ): Promise<void> => {
      for (const candidate of candidates) {
        assertNotAborted(input.signal)
        if (evaluatedIds.has(candidate.sessionId)) continue
        evaluatedIds.add(candidate.sessionId)
        if (archivedIds.has(candidate.sessionId)) continue
        if (!targetSet.has(candidate.workspaceId)) continue

        const header = rowToSessionHeader(candidate)
        if (
          input.sessionFilters !== undefined &&
          !matchesSessionFilters(
            header,
            candidate.live,
            candidate.persisted,
            input.sessionFilters,
          )
        ) {
          continue
        }
        if (
          !matchesOriginFilter(
            (header.origin ?? null) as SessionOrigin | null,
            input.origins,
          )
        ) {
          continue
        }

        const loaded = await this.loadSessionDocs(
          candidate.sessionId,
          candidate.revision,
          header,
          candidate.title,
          input.signal,
        )
        if (loaded === null) continue
        const eventMatches = this.matchDocsInMemory(
          candidate.sessionId,
          loaded.title || candidate.title,
          loaded.docs,
          input.parsed,
          input.eventFilters,
          { compactionSummarySeqs: loaded.compactionSummarySeqs },
        )
        if (eventMatches.length === 0) continue
        const matches = eventMatches.slice(0, matchesPerSession)
        const best = matches[0]!
        if (best.type === 'session/title' && best.time === 0) {
          best.time = header.createdAt
        }
        const bm25Boost = Number.isFinite(candidate.bm25Score)
          ? Math.max(0, -candidate.bm25Score)
          : 0
        merged.push({
          sessionId: candidate.sessionId,
          workspaceId: candidate.workspaceId,
          header: loaded.header,
          title: loaded.title || candidate.title,
          live: loaded.live,
          persisted: loaded.persisted,
          liveOverlay: false,
          matchCount: eventMatches.length,
          bestMatch: best,
          matches,
          rankScore: best.score + Math.min(bm25Boost, 10) * 0.1,
        })
      }
    }

    await evaluateFtsBatch(ftsCandidates)

    // Auto-expand window if exact stage-2 filtering dropped candidates and more may exist.
    while (
      merged.length < needed &&
      ftsCandidates.length >= candidateLimit &&
      candidateLimit < MAX_CANDIDATE_LIMIT
    ) {
      candidateLimit = MAX_CANDIDATE_LIMIT
      ftsCandidates = await worker.queryCandidates({
        ftsMatch: bucketMatch,
        columns,
        workspaceIds: input.targetWorkspaceIds,
        origins: originsForSql,
        limit: candidateLimit,
      })
      await evaluateFtsBatch(ftsCandidates)
    }

    merged.sort(compareMatchedSessions)
    const page = merged.slice(input.offset, input.offset + input.limit)
    const hasMore = merged.length > input.offset + input.limit
    return { page, hasMore, totalMatched: merged.length }
  }

  // --------------------------------------------------------------------------
  // Host SessionQueryEngine overrides
  // --------------------------------------------------------------------------

  /** Host-facing session search with generation-bound pagination cursors. */
  override async searchSessions(
    request: SessionSearchRequest,
    exec?: SessionSearchExecContext,
  ): Promise<SessionSearchPage<SessionSearchHit>> {
    assertNotAborted(exec?.signal)
    await this.syncIfExternalChange()
    const parsed = parseSearchQuery(request.query)
    const limit = normalizeLimit(
      request.limit,
      this.config.defaultLimit,
      this.config.maxLimit,
    )
    const sessionFilters = materializeSessionFilters(request.sessionFilters)
    const eventFilters = materializeEventMetadataFilters(request.eventFilters)
    const enabledWorkspaces = this.configStore.enabledWorkspaceIds().sort()

    if (enabledWorkspaces.length === 0) {
      return { items: [] }
    }

    const worker = this.requireWorker()
    // Cursors are bound to the workspace generations captured before paging;
    // decodeCursor rejects stale cursors after any indexed write.
    const generations = await worker.getWorkspaceGenerations(enabledWorkspaces)
    const fingerprint = sessionRequestFingerprint(
      parsed.ftsMatch,
      sessionFilters,
      eventFilters,
      limit,
    )
    const offset =
      request.cursor === undefined
        ? 0
        : decodeCursor(
            request.cursor,
            this.instanceId,
            'sessions',
            fingerprint,
            generations,
          )

    const { page, hasMore } = await this.runTwoStageSessionSearch({
      parsed,
      targetWorkspaceIds: enabledWorkspaces,
      eventFilters,
      sessionFilters,
      limit,
      offset,
      signal: exec?.signal,
    })

    const items: SessionSearchHit[] = page.map((hit) => ({
      header: hit.header,
      live: hit.live,
      persisted: hit.persisted,
      bestMatch: {
        sessionId: SessionId(hit.sessionId),
        seq: SessionSeq(hit.bestMatch.seq),
        type: hit.bestMatch.type as SessionEventType,
        time: hit.bestMatch.time,
        surface: hit.bestMatch.surface,
        snippet: hit.bestMatch.snippet,
      },
    }))
    const nextCursor: SessionSearchCursor | undefined = hasMore
      ? encodeCursor({
          version: 1,
          instance: this.instanceId,
          scope: 'sessions',
          fingerprint,
          generations,
          offset: offset + limit,
        })
      : undefined
    return nextCursor === undefined ? { items } : { items, nextCursor }
  }

  /** Host-facing event search within one indexed session. */
  override async searchEvents(
    request: SessionEventSearchRequest,
    exec?: SessionSearchExecContext,
  ): Promise<SessionEventSearchPage> {
    assertNotAborted(exec?.signal)
    await this.syncIfExternalChange()
    const parsed = parseSearchQuery(request.query)
    const limit = normalizeLimit(
      request.limit,
      this.config.defaultLimit,
      this.config.maxLimit,
    )
    const filters = materializeEventMetadataFilters(request.filters)
    const sessionId = String(request.sessionId)

    const archivedIds = this.getArchivedIdSet()
    if (archivedIds.has(sessionId)) {
      throw new SessionQueryError(
        `session "${sessionId}" not found`,
        'SESSION_QUERY_SESSION_NOT_FOUND',
      )
    }

    const worker = this.requireWorker()
    const indexedRow = await worker.getIndexedSession(sessionId)
    const liveSession = this.ctx.sessions.get(SessionId(sessionId))
    const workspaceId =
      indexedRow?.workspaceId ??
      (liveSession !== undefined
        ? await this.resolveWorkspaceForHeader(
            sessionId,
            liveSession.header.cwd,
          )
        : undefined)

    if (workspaceId === undefined || !this.configStore.isEnabled(workspaceId)) {
      throw new SessionQueryError(
        `session "${sessionId}" not found or its workspace search index is disabled`,
        'SESSION_QUERY_SESSION_NOT_FOUND',
      )
    }

    const loaded = await this.loadSessionDocs(
      sessionId,
      indexedRow?.revision,
      indexedRow ? rowToSessionHeader(indexedRow) : undefined,
      indexedRow?.title,
      exec?.signal,
    )
    if (loaded === null) {
      throw new SessionQueryError(
        `session "${sessionId}" not found`,
        'SESSION_QUERY_SESSION_NOT_FOUND',
      )
    }

    const generations: Record<string, number> = {
      [`session:${sessionId}`]: indexedRow?.sessionGeneration ?? 0,
    }
    const fingerprint = eventRequestFingerprint(
      sessionId,
      parsed.ftsMatch,
      filters,
      limit,
    )
    const offset =
      request.cursor === undefined
        ? 0
        : decodeCursor(
            request.cursor,
            this.instanceId,
            'events',
            fingerprint,
            generations,
          )

    const matches = this.matchDocsInMemory(
      sessionId,
      loaded.title,
      loaded.docs,
      parsed,
      filters,
      { compactionSummarySeqs: loaded.compactionSummarySeqs },
    )
    const page = matches.slice(offset, offset + limit)
    const hasMore = matches.length > offset + limit
    const items: SessionEventSearchHit[] = page.map((m) => ({
      sessionId: SessionId(m.sessionId),
      seq: SessionSeq(m.seq),
      type: m.type as SessionEventType,
      time: m.time,
      surface: m.surface,
      snippet: m.snippet,
    }))
    const nextCursor: SessionSearchCursor | undefined = hasMore
      ? encodeCursor({
          version: 1,
          instance: this.instanceId,
          scope: 'events',
          fingerprint,
          generations,
          offset: offset + limit,
        })
      : undefined
    return {
      session: loaded.header,
      items,
      ...(nextCursor === undefined ? {} : { nextCursor }),
    }
  }

  // --------------------------------------------------------------------------
  // Advanced plugin HTTP API search methods
  // --------------------------------------------------------------------------

  /** Plugin API session search with per-session match expansion and metadata. */
  async searchSessionsAdvanced(
    request: AdvancedSearchSessionsRequest,
    exec?: { signal?: AbortSignal },
  ): Promise<AdvancedSearchSessionsResult> {
    const startedAt = Date.now()
    assertNotAborted(exec?.signal)
    await this.syncIfExternalChange()

    assertFilterArrayLimit('workspaceIds', request.workspaceIds)
    assertFilterArrayLimit('eventTypes', request.eventTypes)
    assertFilterArrayLimit('surfaces', request.surfaces)
    assertFilterArrayLimit('origins', request.origins)

    const parsed = parseSearchQuery(request.query)
    const limit = normalizeLimit(
      request.limit,
      this.config.defaultLimit,
      this.config.maxLimit,
    )
    const matchesPerSession = normalizeMatchesPerSession(
      request.matchesPerSession,
    )
    const enabledWorkspaces = this.configStore.enabledWorkspaceIds().sort()
    const targetWorkspaceIds =
      request.workspaceIds !== undefined && request.workspaceIds.length > 0
        ? request.workspaceIds
            .filter((id) => this.configStore.isEnabled(id))
            .sort()
        : enabledWorkspaces

    if (enabledWorkspaces.length === 0 || targetWorkspaceIds.length === 0) {
      return {
        query: request.query,
        queryTokens: [...parsed.displayTerms],
        items: [],
        nextCursor: null,
        totalMatchedSessions: 0,
        enabledWorkspaceCount: enabledWorkspaces.length,
        tookMs: Math.max(0, Date.now() - startedAt),
      }
    }

    const worker = this.requireWorker()
    const generations = await worker.getWorkspaceGenerations(targetWorkspaceIds)
    const fingerprint = advancedSessionsRequestFingerprint({
      ftsMatch: parsed.ftsMatch,
      workspaceIds: request.workspaceIds,
      eventTypes: request.eventTypes,
      surfaces: request.surfaces,
      origins: request.origins,
      limit,
      matchesPerSession,
    })
    const offset =
      request.cursor === undefined
        ? 0
        : decodeCursor(
            request.cursor,
            this.instanceId,
            'advanced-sessions',
            fingerprint,
            generations,
          )

    const eventFilters = buildMetadataFiltersFromRequest(
      request.eventTypes,
      request.surfaces,
    )
    const { page, hasMore, totalMatched } = await this.runTwoStageSessionSearch(
      {
        parsed,
        targetWorkspaceIds,
        eventFilters,
        origins: request.origins,
        limit,
        offset,
        matchesPerSession,
        signal: exec?.signal,
      },
    )

    const { workspaces } = this.listRegisteredWorkspacesSafe()
    const titleByWs = new Map<string, string>(
      workspaces.map((w) => [String(w.id), w.title]),
    )

    const items: AdvancedSearchSessionHit[] = page.map((hit) => {
      const matches: AdvancedSearchEventHit[] = hit.matches.map((match) => ({
        sessionId: hit.sessionId,
        seq: match.seq,
        type: match.type,
        time: match.time,
        surface: match.surface,
        snippet: match.snippet,
        matchField: match.matchField,
      }))
      const bestMatch = matches[0]!
      return {
        sessionId: hit.sessionId,
        title: hit.title.length > 0 ? hit.title : null,
        workspaceId: hit.workspaceId,
        workspaceTitle:
          hit.workspaceId === UNGROUPED_WORKSPACE_ID
            ? null
            : (titleByWs.get(hit.workspaceId) ?? null),
        cwd: hit.header.cwd ?? null,
        origin: (hit.header.origin ?? null) as SessionOrigin | null,
        parentSessionId: hit.header.parentSession
          ? String(hit.header.parentSession)
          : null,
        live: hit.live,
        persisted: hit.persisted,
        createdAt: hit.header.createdAt,
        matchCount: hit.matchCount,
        bestMatch,
        matches,
        ...(hit.liveOverlay ? { liveOverlay: true } : {}),
      }
    })

    const nextCursor = hasMore
      ? encodeCursor({
          version: 1,
          instance: this.instanceId,
          scope: 'advanced-sessions',
          fingerprint,
          generations,
          offset: offset + limit,
        })
      : null

    return {
      query: request.query,
      queryTokens: [...parsed.displayTerms],
      items,
      nextCursor,
      totalMatchedSessions: totalMatched,
      enabledWorkspaceCount: enabledWorkspaces.length,
      tookMs: Math.max(0, Date.now() - startedAt),
    }
  }

  /** Plugin API event search with metadata filters and cursor pagination. */
  async searchSessionEventsAdvanced(
    request: AdvancedSearchEventsRequest,
    exec?: { signal?: AbortSignal },
  ): Promise<AdvancedSearchEventsResult> {
    return this.searchSessionEventsInternal(request, {
      skipWorkspaceEnabledCheck: false,
      signal: exec?.signal,
    })
  }

  /**
   * Event-search entry used by model-side tools (`session_event_search` on
   * the agent's own session): callers may bypass the workspace-enabled check
   * and clamp results to `seq < maxSeqExclusive`.
   */
  async searchSessionEventsForTool(
    request: AdvancedSearchEventsRequest,
    options?: {
      skipWorkspaceEnabledCheck?: boolean
      maxSeqExclusive?: number
      signal?: AbortSignal
    },
  ): Promise<AdvancedSearchEventsResult> {
    return this.searchSessionEventsInternal(request, {
      skipWorkspaceEnabledCheck: options?.skipWorkspaceEnabledCheck ?? true,
      maxSeqExclusive: options?.maxSeqExclusive,
      signal: options?.signal,
    })
  }

  private async searchSessionEventsInternal(
    request: AdvancedSearchEventsRequest,
    options: {
      skipWorkspaceEnabledCheck: boolean
      maxSeqExclusive?: number
      signal?: AbortSignal
    },
  ): Promise<AdvancedSearchEventsResult> {
    const startedAt = Date.now()
    assertNotAborted(options.signal)
    await this.syncIfExternalChange()

    assertFilterArrayLimit('eventTypes', request.eventTypes)
    assertFilterArrayLimit('surfaces', request.surfaces)

    const parsed = parseSearchQuery(request.query)
    const limit = normalizeLimit(
      request.limit,
      this.config.defaultLimit,
      this.config.maxLimit,
    )
    const sessionId = request.sessionId

    const archivedIds = this.getArchivedIdSet()
    if (!options.skipWorkspaceEnabledCheck && archivedIds.has(sessionId)) {
      throw new SessionQueryError(
        `session "${sessionId}" not found`,
        'SESSION_QUERY_SESSION_NOT_FOUND',
      )
    }

    const worker = this.workerClient
    const indexedRow =
      worker !== undefined && this.workerState !== 'degraded'
        ? await worker.getIndexedSession(sessionId).catch(() => null)
        : null
    const liveSession = this.ctx.sessions.get(SessionId(sessionId))

    let workspaceId = indexedRow?.workspaceId
    if (workspaceId === undefined && liveSession !== undefined) {
      workspaceId = await this.resolveWorkspaceForHeader(
        sessionId,
        liveSession.header.cwd,
      )
    } else if (
      workspaceId === undefined &&
      !options.skipWorkspaceEnabledCheck
    ) {
      const persistence = this.getPersistence()
      if (persistence !== undefined && typeof persistence.stat === 'function') {
        try {
          const stat = await persistence.stat(SessionId(sessionId))
          if (stat !== undefined) {
            workspaceId = await this.resolveWorkspaceForHeader(
              sessionId,
              stat.header.cwd,
            )
          }
        } catch {
          // Stat lookup is best-effort for workspace resolution.
        }
      }
    }

    if (!options.skipWorkspaceEnabledCheck) {
      if (workspaceId === undefined) {
        throw new SessionQueryError(
          `session "${sessionId}" not found`,
          'SESSION_QUERY_SESSION_NOT_FOUND',
        )
      }
      if (!this.configStore.isEnabled(workspaceId)) {
        throw new WorkspaceIndexDisabledError(workspaceId, sessionId)
      }
    }

    const loaded = await this.loadSessionDocs(
      sessionId,
      indexedRow?.revision,
      indexedRow ? rowToSessionHeader(indexedRow) : undefined,
      indexedRow?.title,
      options.signal,
    )
    if (loaded === null) {
      throw new SessionQueryError(
        `session "${sessionId}" not found`,
        'SESSION_QUERY_SESSION_NOT_FOUND',
      )
    }

    const generations: Record<string, number> = {
      [`session:${sessionId}`]: indexedRow?.sessionGeneration ?? 0,
    }
    const fingerprint = advancedEventsRequestFingerprint({
      sessionId,
      ftsMatch: parsed.ftsMatch,
      eventTypes: request.eventTypes,
      surfaces: request.surfaces,
      seqFrom: request.seqFrom ?? null,
      seqTo: request.seqTo ?? null,
      limit,
    })
    const offset =
      request.cursor === undefined
        ? 0
        : decodeCursor(
            request.cursor,
            this.instanceId,
            'advanced-events',
            fingerprint,
            generations,
          )

    const filters = buildMetadataFiltersFromRequest(
      request.eventTypes,
      request.surfaces,
    )
    if (request.seqFrom !== undefined || request.seqTo !== undefined) {
      filters.push({
        kind: 'seq',
        ...(request.seqFrom === undefined ? {} : { from: request.seqFrom }),
        ...(request.seqTo === undefined ? {} : { to: request.seqTo }),
      })
    }
    const matches = this.matchDocsInMemory(
      sessionId,
      loaded.title,
      loaded.docs,
      parsed,
      filters,
      {
        maxSeqExclusive: options.maxSeqExclusive,
        compactionSummarySeqs: loaded.compactionSummarySeqs,
      },
    )
    const page = matches.slice(offset, offset + limit)
    const hasMore = matches.length > offset + limit
    const items: AdvancedSearchEventHit[] = page.map((m) => ({
      sessionId: m.sessionId,
      seq: m.seq,
      type: m.type,
      time: m.time,
      surface: m.surface,
      snippet: m.snippet,
      matchField: m.matchField,
    }))
    const nextCursor = hasMore
      ? encodeCursor({
          version: 1,
          instance: this.instanceId,
          scope: 'advanced-events',
          fingerprint,
          generations,
          offset: offset + limit,
        })
      : null

    return {
      sessionId,
      title: loaded.title.length > 0 ? loaded.title : null,
      query: request.query,
      queryTokens: [...parsed.displayTerms],
      items,
      nextCursor,
      totalMatchedEvents: matches.length,
      tookMs: Math.max(0, Date.now() - startedAt),
    }
  }
}
