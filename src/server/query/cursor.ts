/**
 * Limit normalization, array-length guards, metadata filter helpers, and
 * opaque fine-grained generation-bound cursor encoding/decoding (v1).
 */
import {
  SessionQueryError,
  materializeSessionEventResultFilters,
  materializeSessionResultFilters,
  type SessionEventMetadataFilter,
  type SessionEventResultFilter,
  type SessionResultFilter,
  type SessionSearchCursor,
} from '@deepseek-ai/dsh-session-query'
import type { SearchEventSurface, SessionOrigin } from '../../types.ts'

/** Page-size ceiling kept below SQLite's signed 64-bit limit. */
export const SQLITE_MAX_PAGE_LIMIT = Number.MAX_SAFE_INTEGER - 1

/** Maximum accepted lengths for request filter arrays. */
export const FILTER_ARRAY_LIMITS = {
  workspaceIds: 100,
  eventTypes: 32,
  surfaces: 3,
  origins: 16,
  sessionIds: 500,
} as const

/** Search endpoints that can issue a paging cursor. */
export type CursorScope =
  'sessions' | 'events' | 'advanced-sessions' | 'advanced-events'

/**
 * Opaque cursor payload (base64url JSON). Scope and request fingerprint must
 * match exactly; the generation map makes paging fail closed once any relevant
 * workspace or session has been rewritten.
 */
export interface CursorPayload {
  version: 1
  instance: string
  scope: CursorScope
  fingerprint: string
  /**
   * Fine-grained generation map: workspace id -> `workspace_generation` for
   * session searches, or `session:<id>` -> `session_generation` for event
   * searches.
   */
  generations: Record<string, number>
  offset: number
}

/** Reject a filter array longer than its endpoint-specific bound. */
export function assertFilterArrayLimit(
  field: keyof typeof FILTER_ARRAY_LIMITS,
  values: readonly unknown[] | undefined,
): void {
  if (values === undefined) return
  const max = FILTER_ARRAY_LIMITS[field]
  if (values.length > max) {
    throw new SessionQueryError(
      `${field} filter exceeds maximum length of ${max}`,
      'SESSION_QUERY_INVALID_FILTER',
    )
  }
}

/** Validate `limit` against the configured default and maximum page size. */
export function normalizeLimit(
  limit: number | undefined,
  defaultLimit: number,
  maxLimit: number,
): number {
  const resolved = limit ?? defaultLimit
  const effectiveMax = Math.min(maxLimit, SQLITE_MAX_PAGE_LIMIT)
  if (
    !Number.isSafeInteger(resolved) ||
    resolved < 1 ||
    resolved > effectiveMax
  ) {
    throw new SessionQueryError(
      `session-search limit must be an integer between 1 and ${effectiveMax}`,
      'SESSION_QUERY_INVALID_LIMIT',
    )
  }
  return resolved
}

/** Normalize session filters and enforce the session-id array bound. */
export function materializeSessionFilters(
  filters: readonly SessionResultFilter[] | undefined,
): SessionResultFilter[] {
  if (filters === undefined) return []
  const materialized = materializeSessionResultFilters(filters)
  for (const filter of materialized) {
    if (filter.kind === 'id') {
      assertFilterArrayLimit('sessionIds', filter.values)
    }
  }
  return materialized
}

/**
 * Validate event metadata filters (no text clauses) and enforce event-type and
 * surface array bounds before they reach SQL or in-memory matching.
 */
export function materializeEventMetadataFilters(
  filters: readonly SessionEventMetadataFilter[] | undefined,
): SessionEventMetadataFilter[] {
  if (filters === undefined) return []
  if (!Array.isArray(filters)) {
    throw new SessionQueryError(
      'session filters must be an array',
      'SESSION_QUERY_INVALID_FILTER',
    )
  }
  for (const filter of filters as readonly SessionEventResultFilter[]) {
    if (filter === null || typeof filter !== 'object') {
      throw new SessionQueryError(
        'session event filter must be an object',
        'SESSION_QUERY_INVALID_FILTER',
      )
    }
    switch (filter.kind) {
      case 'seq':
      case 'time':
        break
      case 'type':
        if (Array.isArray(filter.values)) {
          assertFilterArrayLimit('eventTypes', filter.values)
        }
        break
      case 'surface':
        if (Array.isArray(filter.values)) {
          assertFilterArrayLimit('surfaces', filter.values)
        }
        break
      case 'text':
        throw new SessionQueryError(
          'session-search metadata filters do not accept text clauses',
          'SESSION_QUERY_INVALID_FILTER',
        )
      default: {
        const kind = (filter as { kind?: unknown }).kind
        throw new SessionQueryError(
          `unknown event filter kind ${typeof kind === 'string' ? `"${kind}"` : '(missing)'}`,
          'SESSION_QUERY_INVALID_FILTER',
        )
      }
    }
  }
  return materializeSessionEventResultFilters(
    filters,
  ) as SessionEventMetadataFilter[]
}

function compareNullable(
  a: string | number | null,
  b: string | number | null,
): number {
  if (a === b) return 0
  if (a === null) return -1
  if (b === null) return 1
  return String(a).localeCompare(String(b))
}

function canonicalFilters(
  filters: readonly (SessionResultFilter | SessionEventMetadataFilter)[],
): unknown[] {
  return filters.map((filter) => {
    if ('values' in filter) {
      return {
        kind: filter.kind,
        values: [...filter.values].sort(compareNullable),
      }
    }
    return {
      kind: filter.kind,
      from: filter.from ?? null,
      to: filter.to ?? null,
    }
  })
}

/** Stable fingerprint of a normalized session-search request. */
export function sessionRequestFingerprint(
  ftsMatch: string,
  sessionFilters: readonly SessionResultFilter[],
  eventFilters: readonly SessionEventMetadataFilter[],
  limit: number,
): string {
  return JSON.stringify({
    scope: 'sessions',
    ftsMatch,
    sessionFilters: canonicalFilters(sessionFilters),
    eventFilters: canonicalFilters(eventFilters),
    limit,
  })
}

/** Stable fingerprint of a normalized per-session event-search request. */
export function eventRequestFingerprint(
  sessionId: string,
  ftsMatch: string,
  filters: readonly SessionEventMetadataFilter[],
  limit: number,
): string {
  return JSON.stringify({
    scope: 'events',
    sessionId,
    ftsMatch,
    filters: canonicalFilters(filters),
    limit,
  })
}

/** Stable fingerprint of a normalized advanced session-search request. */
export function advancedSessionsRequestFingerprint(input: {
  ftsMatch: string
  workspaceIds: readonly string[] | undefined
  eventTypes: readonly string[] | undefined
  surfaces: readonly SearchEventSurface[] | undefined
  origins: readonly (SessionOrigin | 'root')[] | undefined
  limit: number
  matchesPerSession: number
}): string {
  return JSON.stringify({
    scope: 'advanced-sessions',
    ftsMatch: input.ftsMatch,
    workspaceIds:
      input.workspaceIds === undefined ? null : [...input.workspaceIds].sort(),
    eventTypes:
      input.eventTypes === undefined ? null : [...input.eventTypes].sort(),
    surfaces: input.surfaces === undefined ? null : [...input.surfaces].sort(),
    origins: input.origins === undefined ? null : [...input.origins].sort(),
    limit: input.limit,
    matchesPerSession: input.matchesPerSession,
  })
}

/** Stable fingerprint of a normalized advanced event-search request. */
export function advancedEventsRequestFingerprint(input: {
  sessionId: string
  ftsMatch: string
  eventTypes: readonly string[] | undefined
  surfaces: readonly SearchEventSurface[] | undefined
  seqFrom: number | null
  seqTo: number | null
  limit: number
}): string {
  return JSON.stringify({
    scope: 'advanced-events',
    sessionId: input.sessionId,
    ftsMatch: input.ftsMatch,
    eventTypes:
      input.eventTypes === undefined ? null : [...input.eventTypes].sort(),
    surfaces: input.surfaces === undefined ? null : [...input.surfaces].sort(),
    seqFrom: input.seqFrom,
    seqTo: input.seqTo,
    limit: input.limit,
  })
}

/** Return a sorted copy of a generation map with non-finite values coerced to 0. */
export function normalizeGenerationsMap(
  generations: Readonly<Record<string, number>>,
): Record<string, number> {
  const out: Record<string, number> = {}
  for (const key of Object.keys(generations).sort()) {
    const value = generations[key]
    out[key] = typeof value === 'number' && Number.isFinite(value) ? value : 0
  }
  return out
}

function generationsMatch(
  actual: Record<string, number>,
  expected: Record<string, number>,
): boolean {
  const actualKeys = Object.keys(actual).sort()
  const expectedKeys = Object.keys(expected).sort()
  if (actualKeys.length !== expectedKeys.length) return false
  for (let i = 0; i < actualKeys.length; i += 1) {
    const key = actualKeys[i]!
    if (key !== expectedKeys[i]) return false
    if (actual[key] !== expected[key]) return false
  }
  return true
}

/** Encode a cursor payload as an opaque base64url token. */
export function encodeCursor(payload: CursorPayload): SessionSearchCursor {
  const normalized: CursorPayload = {
    ...payload,
    generations: normalizeGenerationsMap(payload.generations),
  }
  return Buffer.from(JSON.stringify(normalized), 'utf8').toString(
    'base64url',
  ) as SessionSearchCursor
}

/**
 * Decode and validate a paging cursor against the current request and index
 * generations. Malformed or mismatched cursors fail with
 * `SESSION_QUERY_INVALID_CURSOR`; a changed corpus fails with
 * `SESSION_QUERY_STALE_CURSOR` so callers restart from offset 0.
 */
export function decodeCursor(
  cursor: string,
  instance: string,
  scope: CursorScope,
  fingerprint: string,
  expectedGenerations: Readonly<Record<string, number>>,
): number {
  if (typeof cursor !== 'string' || cursor.length === 0) {
    throw invalidCursor(new Error('cursor must be a non-empty string'))
  }
  let decoded: Partial<CursorPayload>
  try {
    decoded = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8'),
    ) as Partial<CursorPayload>
  } catch (error) {
    throw invalidCursor(error)
  }
  if (
    typeof decoded !== 'object' ||
    decoded === null ||
    decoded.version !== 1 ||
    decoded.instance !== instance ||
    decoded.scope !== scope ||
    decoded.fingerprint !== fingerprint ||
    typeof decoded.generations !== 'object' ||
    decoded.generations === null ||
    Array.isArray(decoded.generations) ||
    decoded.offset === undefined ||
    !Number.isSafeInteger(decoded.offset) ||
    decoded.offset < 0
  ) {
    throw invalidCursor(new Error('cursor does not match normalized request'))
  }
  for (const [k, v] of Object.entries(decoded.generations)) {
    if (typeof k !== 'string' || typeof v !== 'number' || !Number.isFinite(v)) {
      throw invalidCursor(new Error('cursor generations map is malformed'))
    }
  }
  // A generation mismatch means the index changed after this cursor was
  // issued; continuing would skip or duplicate rows, so fail closed.
  if (
    !generationsMatch(
      decoded.generations,
      normalizeGenerationsMap(expectedGenerations),
    )
  ) {
    throw new SessionQueryError(
      'session-search cursor is stale because the indexed corpus changed',
      'SESSION_QUERY_STALE_CURSOR',
    )
  }
  return decoded.offset
}

function invalidCursor(cause: unknown): SessionQueryError {
  return new SessionQueryError(
    'session-search cursor is invalid',
    'SESSION_QUERY_INVALID_CURSOR',
    { cause },
  )
}
