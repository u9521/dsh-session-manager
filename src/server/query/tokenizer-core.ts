/**
 * Pure CJK-aware tokenization, safe FTS5 query parsing, bucket column query
 * construction, in-memory matching, and raw-text snippet generation.
 *
 * Zero `@deepseek-ai/*` runtime dependencies so this module can run inside
 * both the host main thread and the isolated SQLite `worker_threads` worker.
 */

export const TOKENIZER_VERSION = 'zh-v1-unicode61'
export const FTS_TOKENIZER_NAME = 'unicode61'

export const MAX_SEARCH_QUERY_LENGTH = 1000
export const DEFAULT_SNIPPET_CHARS = 240

export const ALL_FTS_BUCKET_COLUMNS = [
  'title_tokens',
  'message_tokens',
  'tool_call_tokens',
  'tool_result_tokens',
] as const

export type FtsBucketColumn = (typeof ALL_FTS_BUCKET_COLUMNS)[number]

const VALID_BUCKET_COLUMNS = new Set<string>(ALL_FTS_BUCKET_COLUMNS)

export type SearchMatchFieldCore = 'title' | 'body' | 'both'

export interface QueryClause {
  kind: 'phrase' | 'term' | 'prefix'
  /** Original display text for this clause. */
  raw: string
  /** Lowercased word-segmenter tokens in sequence. */
  tokens: string[]
  /** FTS5-escaped literal clause expression (without column prefix). */
  ftsExpr: string
}

export interface ParsedSearchQuery {
  /** Whitespace-normalized original query text. */
  normalizedQuery: string
  /** Safe FTS5 MATCH expression with quoted terms and `AND`/`OR`/`NOT` operators. */
  ftsMatch: string
  /** Positive-only FTS5 MATCH expression (omits `NOT` exclusions) for safe Stage-1 recall. */
  candidateFtsMatch?: string
  /** Deduplicated terms in original order for snippet windowing and UI highlighting. */
  displayTerms: string[]
  /** Flat positive query clauses for backward compatibility. */
  clauses?: QueryClause[]
  /** Positive DNF branches: matched when any branch matches all of its clauses. */
  orBranches?: QueryClause[][]
  /** Global exclusion clauses: any match rejects the document/event. */
  excludeClauses?: QueryClause[]
}

export interface BuiltSnippetCore {
  snippet: string
  matchField: SearchMatchFieldCore
}

export class InvalidSearchQueryError extends Error {
  readonly code = 'SESSION_QUERY_INVALID_QUERY'

  constructor(message: string) {
    super(message)
    this.name = 'InvalidSearchQueryError'
  }
}

const WORD_SEGMENTER = new Intl.Segmenter('zh', { granularity: 'word' })
const HAN_ONLY_RE = /^\p{Script=Han}+$/u
const HAN_RUN_RE = /\p{Script=Han}{3,}/gu
const ASCII_IDENT_RE = /^[a-z0-9_.-]+$/i

function isControlCodeUnit(code: number): boolean {
  return (
    (code >= 0x00 && code <= 0x08) ||
    code === 0x0b ||
    code === 0x0c ||
    (code >= 0x0e && code <= 0x1f) ||
    code === 0x7f ||
    code === 0xfffe ||
    code === 0xffff
  )
}

export function replaceControlChars(text: string, replacement: string): string {
  let out = ''
  let last = 0
  for (let i = 0; i < text.length; i += 1) {
    if (isControlCodeUnit(text.charCodeAt(i))) {
      if (i > last) out += text.slice(last, i)
      out += replacement
      last = i + 1
    }
  }
  return last === 0 ? text : out + text.slice(last)
}

function sanitizeInput(text: string): string {
  return replaceControlChars(text, ' ')
}

function cleanToken(text: string): string {
  return replaceControlChars(text, '').trim()
}

function escapeFtsPhrase(value: string): string {
  return `"${value.replaceAll('"', '""')}"`
}

function pushUnique(target: string[], seen: Set<string>, value: string): void {
  if (value.length === 0) return
  const key = value.toLowerCase()
  if (seen.has(key)) return
  seen.add(key)
  target.push(value)
}

interface TokenizationResult {
  primary: string[]
  expansions: string[]
}

function segmentForIndex(text: string): TokenizationResult {
  if (typeof text !== 'string' || text.length === 0) {
    return { primary: [], expansions: [] }
  }
  const cleaned = sanitizeInput(text)
  const primary: string[] = []
  const expansions: string[] = []
  const expansionSeen = new Set<string>()

  for (const part of WORD_SEGMENTER.segment(cleaned)) {
    if (!part.isWordLike) continue
    const token = cleanToken(part.segment).toLowerCase()
    if (token.length === 0) continue
    primary.push(token)

    if (HAN_ONLY_RE.test(token)) {
      const chars = Array.from(token)
      if (chars.length >= 3) {
        for (let i = 0; i <= chars.length - 2; i += 1) {
          const bigram = `${chars[i]}${chars[i + 1]}`
          if (!expansionSeen.has(bigram)) {
            expansionSeen.add(bigram)
            expansions.push(bigram)
          }
        }
      }
    } else if (
      ASCII_IDENT_RE.test(token) &&
      (token.includes('_') || token.includes('-'))
    ) {
      for (const sub of token.split(/[_-]+/u)) {
        if (sub.length > 0 && sub !== token && !expansionSeen.has(sub)) {
          expansionSeen.add(sub)
          expansions.push(sub)
        }
      }
    }
  }

  const primarySet = new Set(primary)
  for (const match of cleaned.matchAll(HAN_RUN_RE)) {
    const chars = Array.from(match[0])
    for (let i = 0; i <= chars.length - 2; i += 1) {
      const bigram = `${chars[i]}${chars[i + 1]}`
      if (!primarySet.has(bigram) && !expansionSeen.has(bigram)) {
        expansionSeen.add(bigram)
        expansions.push(bigram)
      }
    }
  }

  return { primary, expansions }
}

/**
 * Tokenize document text into a space-delimited token stream for FTS5 `unicode61`.
 *
 * Preserves segmenter words in primary order for phrase accuracy, and appends
 * 2-char Han bigrams (for >=3-char Han words/runs) plus split sub-words for
 * underscore/hyphenated ASCII identifiers.
 */
export function tokenizeForIndex(text: string): string {
  const { primary, expansions } = segmentForIndex(text)
  if (primary.length === 0 && expansions.length === 0) return ''
  return expansions.length === 0
    ? primary.join(' ')
    : `${primary.join(' ')} ${expansions.join(' ')}`
}

function isWhitespaceChar(ch: string): boolean {
  return /\s/u.test(ch)
}

function segmentWordTokens(
  text: string,
): Array<{ raw: string; token: string }> {
  const out: Array<{ raw: string; token: string }> = []
  for (const part of WORD_SEGMENTER.segment(text)) {
    if (!part.isWordLike) continue
    const raw = cleanToken(part.segment)
    const token = raw.toLowerCase()
    if (token.length === 0) continue
    out.push({ raw, token })
  }
  return out
}

function makeSingleTokenClause(raw: string, token: string): QueryClause {
  if (HAN_ONLY_RE.test(token) && Array.from(token).length === 1) {
    return {
      kind: 'prefix',
      raw,
      tokens: [token],
      ftsExpr: `${escapeFtsPhrase(token)}*`,
    }
  }
  return {
    kind: 'term',
    raw,
    tokens: [token],
    ftsExpr: escapeFtsPhrase(token),
  }
}

function makePhraseClause(text: string): QueryClause | null {
  const phraseDisplay = text.trim().replace(/\s+/gu, ' ')
  const wordTokens = segmentWordTokens(text)
  if (wordTokens.length === 0) return null
  const tokens = wordTokens.map((entry) => entry.token)
  return {
    kind: 'phrase',
    raw: phraseDisplay,
    tokens,
    ftsExpr: escapeFtsPhrase(tokens.join(' ')),
  }
}

function formatFtsExpression(
  orBranches: readonly (readonly QueryClause[])[],
  excludeClauses: readonly QueryClause[],
  transformExpr: (ftsExpr: string) => string,
  includeExcludes: boolean,
): string {
  const activeExcludes = includeExcludes ? excludeClauses : []
  const branchExprs = orBranches.map((branch) => {
    const parts = branch.map((clause) => transformExpr(clause.ftsExpr))
    if (parts.length === 1) return parts[0]!
    if (orBranches.length > 1 || activeExcludes.length > 0) {
      return `(${parts.join(' AND ')})`
    }
    return parts.join(' AND ')
  })
  let positiveExpr =
    branchExprs.length === 1 ? branchExprs[0]! : branchExprs.join(' OR ')
  if (branchExprs.length > 1 && activeExcludes.length > 0) {
    positiveExpr = `(${positiveExpr})`
  }
  if (activeExcludes.length === 0) return positiveExpr
  return `${positiveExpr} ${activeExcludes.map((clause) => `NOT ${transformExpr(clause.ftsExpr)}`).join(' ')}`
}

/**
 * Validate and compile a user search query into a safe FTS5 MATCH expression.
 * Throws `InvalidSearchQueryError` when the input is invalid or empty.
 */
export function parseSearchQueryCore(rawQuery: string): ParsedSearchQuery {
  if (typeof rawQuery !== 'string') {
    throw new InvalidSearchQueryError('Search query must be text.')
  }
  if (rawQuery.includes('\0')) {
    throw new InvalidSearchQueryError(
      'Search query must not contain NUL bytes.',
    )
  }
  const normalizedQuery = rawQuery.trim().replace(/\s+/gu, ' ')
  if (normalizedQuery.length === 0) {
    throw new InvalidSearchQueryError(
      'Search query must contain non-whitespace text.',
    )
  }
  if (normalizedQuery.length > MAX_SEARCH_QUERY_LENGTH) {
    throw new InvalidSearchQueryError(
      `Search query exceeds maximum length of ${MAX_SEARCH_QUERY_LENGTH} characters.`,
    )
  }

  const orBranches: QueryClause[][] = []
  let currentBranch: QueryClause[] = []
  const excludeClauses: QueryClause[] = []
  const displayTerms: string[] = []
  const seenDisplay = new Set<string>()
  const input = sanitizeInput(normalizedQuery)
  let sawBareOr = false
  let index = 0

  const flushBranch = (): void => {
    if (currentBranch.length > 0) {
      orBranches.push(currentBranch)
      currentBranch = []
    }
  }

  while (index < input.length) {
    const ch = input[index]!
    if (isWhitespaceChar(ch)) {
      index += 1
      continue
    }

    const atWordStart = index === 0 || isWhitespaceChar(input[index - 1]!)

    if (ch === '"') {
      const closeIndex = input.indexOf('"', index + 1)
      if (closeIndex >= 0) {
        const phrase = makePhraseClause(input.slice(index + 1, closeIndex))
        if (phrase !== null) {
          currentBranch.push(phrase)
          pushUnique(displayTerms, seenDisplay, phrase.raw)
        }
        index = closeIndex + 1
        continue
      }
      // Unclosed quote: treat safely as whitespace.
      index += 1
      continue
    }

    if (ch === '-' && atWordStart) {
      const next = input[index + 1]
      if (next === '"') {
        const closeIndex = input.indexOf('"', index + 2)
        if (closeIndex >= 0) {
          const phrase = makePhraseClause(input.slice(index + 2, closeIndex))
          if (phrase !== null) excludeClauses.push(phrase)
          index = closeIndex + 1
          continue
        }
        // Unclosed excluded quote: treat safely as whitespace.
        index += 2
        continue
      }
      if (next !== undefined && !isWhitespaceChar(next)) {
        let end = index + 1
        while (
          end < input.length &&
          !isWhitespaceChar(input[end]!) &&
          input[end] !== '"'
        ) {
          end += 1
        }
        const rawExclude = input.slice(index + 1, end)
        const wordTokens = segmentWordTokens(rawExclude)
        if (wordTokens.length === 1) {
          excludeClauses.push(
            makeSingleTokenClause(wordTokens[0]!.raw, wordTokens[0]!.token),
          )
        } else if (wordTokens.length >= 2) {
          const tokens = wordTokens.map((entry) => entry.token)
          excludeClauses.push({
            kind: 'phrase',
            raw: rawExclude.trim(),
            tokens,
            ftsExpr: escapeFtsPhrase(tokens.join(' ')),
          })
        }
        index = end
        continue
      }
      // Isolated "-": ignore.
      index += 1
      continue
    }

    let end = index
    while (
      end < input.length &&
      !isWhitespaceChar(input[end]!) &&
      input[end] !== '"'
    ) {
      end += 1
    }
    const chunk = input.slice(index, end)
    const atWordEnd = end === input.length || isWhitespaceChar(input[end]!)
    if (chunk === 'OR' && atWordStart && atWordEnd) {
      sawBareOr = true
      flushBranch()
      index = end
      continue
    }

    for (const entry of segmentWordTokens(chunk)) {
      pushUnique(displayTerms, seenDisplay, entry.raw)
      currentBranch.push(makeSingleTokenClause(entry.raw, entry.token))
    }
    index = end
  }
  flushBranch()

  if (orBranches.length === 0 && sawBareOr) {
    orBranches.push([makeSingleTokenClause('OR', 'or')])
    pushUnique(displayTerms, seenDisplay, 'OR')
  }

  if (orBranches.length === 0) {
    if (excludeClauses.length > 0) {
      throw new InvalidSearchQueryError(
        'Search query must contain at least one positive searchable term.',
      )
    }
    throw new InvalidSearchQueryError(
      'Search query must contain at least one searchable term.',
    )
  }

  const clauses = orBranches.flat()
  const identity = (expr: string): string => expr
  const candidateFtsMatch = formatFtsExpression(
    orBranches,
    excludeClauses,
    identity,
    false,
  )
  const ftsMatch = formatFtsExpression(
    orBranches,
    excludeClauses,
    identity,
    true,
  )

  return {
    normalizedQuery,
    ftsMatch,
    candidateFtsMatch,
    displayTerms,
    clauses,
    orBranches,
    excludeClauses,
  }
}

/**
 * Return the unscoped FTS5 MATCH expression for a parsed query.
 */
export function buildFtsMatchQuery(parsedQuery: ParsedSearchQuery): string {
  return parsedQuery.ftsMatch
}

function normalizeBucketColumns(
  columns: readonly FtsBucketColumn[],
): FtsBucketColumn[] {
  const seen = new Set<FtsBucketColumn>()
  const out: FtsBucketColumn[] = []
  for (const col of columns) {
    if (!VALID_BUCKET_COLUMNS.has(col)) {
      throw new InvalidSearchQueryError(`Unknown FTS bucket column: ${col}`)
    }
    if (!seen.has(col)) {
      seen.add(col)
      out.push(col)
    }
  }
  if (out.length === 0) {
    throw new InvalidSearchQueryError(
      'At least one FTS bucket column is required.',
    )
  }
  return out
}

/**
 * Build a safe column-scoped FTS5 MATCH expression across the requested
 * logical bucket columns (`title_tokens`, `message_tokens`, `tool_call_tokens`,
 * `tool_result_tokens`).
 *
 * Each query clause must match at least one of the requested columns (OR across
 * columns, AND across clauses).
 */
export function buildBucketFtsMatchQuery(
  parsedQuery: ParsedSearchQuery,
  columns: readonly FtsBucketColumn[],
  options?: { includeExcludes?: boolean },
): string {
  const includeExcludes = options?.includeExcludes !== false
  const normalizedCols = normalizeBucketColumns(columns)
  if (normalizedCols.length === ALL_FTS_BUCKET_COLUMNS.length) {
    if (!includeExcludes && parsedQuery.candidateFtsMatch !== undefined) {
      return parsedQuery.candidateFtsMatch
    }
    if (
      !includeExcludes &&
      parsedQuery.orBranches &&
      parsedQuery.orBranches.length > 0
    ) {
      return formatFtsExpression(
        parsedQuery.orBranches,
        parsedQuery.excludeClauses ?? [],
        (expr) => expr,
        false,
      )
    }
    return parsedQuery.ftsMatch
  }

  const colFilter =
    normalizedCols.length === 1
      ? normalizedCols[0]
      : `{${normalizedCols.join(' ')}}`

  if (parsedQuery.orBranches && parsedQuery.orBranches.length > 0) {
    return formatFtsExpression(
      parsedQuery.orBranches,
      parsedQuery.excludeClauses ?? [],
      (expr) => `${colFilter} : ${expr}`,
      includeExcludes,
    )
  }

  const exprs =
    parsedQuery.clauses && parsedQuery.clauses.length > 0
      ? parsedQuery.clauses.map((c) => c.ftsExpr)
      : parsedQuery.ftsMatch
          .split(' AND ')
          .map((part) => part.trim())
          .filter(Boolean)

  if (exprs.length === 0) {
    throw new InvalidSearchQueryError(
      'Search query must contain at least one searchable term.',
    )
  }

  return exprs.map((expr) => `${colFilter} : ${expr}`).join(' AND ')
}

function containsTokenSequence(
  haystack: readonly string[],
  needle: readonly string[],
): boolean {
  if (needle.length === 0) return true
  if (needle.length > haystack.length) return false
  for (let i = 0; i <= haystack.length - needle.length; i += 1) {
    let matched = true
    for (let j = 0; j < needle.length; j += 1) {
      if (haystack[i + j] !== needle[j]) {
        matched = false
        break
      }
    }
    if (matched) return true
  }
  return false
}

function matchClause(
  clause: QueryClause,
  primary: readonly string[],
  allTokens: ReadonlySet<string>,
  lowerText: string,
): boolean {
  if (clause.kind === 'phrase') {
    const rawLower = clause.raw.trim().toLowerCase()
    return (
      containsTokenSequence(primary, clause.tokens) ||
      (rawLower.length > 0 && lowerText.includes(rawLower))
    )
  }
  if (clause.kind === 'prefix') {
    const target = clause.tokens[0] ?? clause.raw.toLowerCase()
    if (target.length === 0) return true
    for (const tok of allTokens) {
      if (tok.startsWith(target)) return true
    }
    return lowerText.includes(target)
  }
  const target = clause.tokens[0] ?? clause.raw.toLowerCase()
  if (target.length === 0) return true
  return allTokens.has(target)
}

/**
 * Return true when `text` matches any exclusion clause in `parsedQuery`.
 */
export function matchesExcludedClauses(
  text: string,
  parsedQuery: ParsedSearchQuery,
): boolean {
  const excludes = parsedQuery.excludeClauses
  if (!excludes || excludes.length === 0) return false
  if (typeof text !== 'string' || text.length === 0) return false
  const { primary, expansions } = segmentForIndex(text)
  if (primary.length === 0 && expansions.length === 0) return false
  const allTokens = new Set<string>(primary)
  for (const exp of expansions) allTokens.add(exp)
  const lowerText = sanitizeInput(text).toLowerCase()
  return excludes.some((clause) =>
    matchClause(clause, primary, allTokens, lowerText),
  )
}

/**
 * In-memory matching predicate consistent with `tokenizeForIndex` and FTS5
 * `parseSearchQuery` semantics, used by the Live Overlay and stage-2 filtering.
 */
export function matchTextWithParsedQuery(
  text: string,
  parsedQuery: ParsedSearchQuery,
): boolean {
  if (typeof text !== 'string' || text.length === 0) return false
  const { primary, expansions } = segmentForIndex(text)
  if (primary.length === 0 && expansions.length === 0) return false

  const allTokens = new Set<string>(primary)
  for (const exp of expansions) allTokens.add(exp)
  const lowerText = sanitizeInput(text).toLowerCase()

  const excludes = parsedQuery.excludeClauses
  if (
    excludes &&
    excludes.length > 0 &&
    excludes.some((clause) =>
      matchClause(clause, primary, allTokens, lowerText),
    )
  ) {
    return false
  }

  const orBranches = parsedQuery.orBranches
  if (orBranches && orBranches.length > 0) {
    return orBranches.some((branch) =>
      branch.every((clause) =>
        matchClause(clause, primary, allTokens, lowerText),
      ),
    )
  }

  const clauses = parsedQuery.clauses
  if (clauses && clauses.length > 0) {
    return clauses.every((clause) =>
      matchClause(clause, primary, allTokens, lowerText),
    )
  }

  if (parsedQuery.displayTerms.length === 0) return false
  for (const term of parsedQuery.displayTerms) {
    const lower = term.trim().toLowerCase()
    if (lower.length === 0) continue
    if (!allTokens.has(lower) && !lowerText.includes(lower)) return false
  }
  return true
}

function normalizeSnippetSource(text: string): string {
  return sanitizeInput(text).replace(/\s+/gu, ' ').trim()
}

function findFirstMatchCodePointIndex(
  cleanText: string,
  lowerTerms: readonly string[],
): number | null {
  if (cleanText.length === 0 || lowerTerms.length === 0) return null
  const lowerText = cleanText.toLowerCase()
  let bestUtf16Index: number | null = null
  for (const term of lowerTerms) {
    if (term.length === 0) continue
    const idx = lowerText.indexOf(term)
    if (idx >= 0 && (bestUtf16Index === null || idx < bestUtf16Index)) {
      bestUtf16Index = idx
    }
  }
  if (bestUtf16Index === null) return null
  return Array.from(cleanText.slice(0, bestUtf16Index)).length
}

function windowTextAroundCodePoint(
  cleanText: string,
  matchCpIndex: number,
  maxChars: number,
): string {
  const chars = Array.from(cleanText)
  if (chars.length <= maxChars) return cleanText
  if (maxChars <= 0) return ''
  if (maxChars === 1) return '…'
  const safeMatch = Math.min(Math.max(0, matchCpIndex), chars.length - 1)
  let start = Math.max(0, safeMatch - Math.floor(maxChars / 3))
  const prefix = start > 0 ? '…' : ''
  let suffix = '…'
  let contentLen = maxChars - prefix.length - suffix.length
  if (contentLen < 1) {
    start = safeMatch
    suffix = ''
    contentLen = maxChars - prefix.length
  } else if (safeMatch >= start + contentLen) {
    start = safeMatch - contentLen + 1
  }
  let end = Math.min(chars.length, start + contentLen)
  if (end === chars.length) {
    suffix = ''
    contentLen = maxChars - prefix.length
    start = Math.max(0, end - contentLen)
  }
  end = Math.min(chars.length, start + contentLen)
  return `${prefix}${chars.slice(start, end).join('')}${suffix}`
}

function truncateTail(cleanText: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  const chars = Array.from(cleanText)
  if (chars.length <= maxChars) return cleanText
  if (maxChars === 1) return '…'
  return `${chars.slice(0, maxChars - 1).join('')}…`
}

/**
 * Build a bounded plain-text excerpt from raw document text and session title,
 * preserving original wording (never returning tokenized text).
 */
export function buildSnippet(
  rawText: string,
  title: string,
  terms: readonly string[],
  maxChars = DEFAULT_SNIPPET_CHARS,
): BuiltSnippetCore {
  const cleanBody = normalizeSnippetSource(rawText)
  const cleanTitle = normalizeSnippetSource(title)
  const lowerTerms = terms
    .map((term) => term.trim().toLowerCase())
    .filter((term) => term.length > 0)

  const titleMatchCp = findFirstMatchCodePointIndex(cleanTitle, lowerTerms)
  const bodyMatchCp = findFirstMatchCodePointIndex(cleanBody, lowerTerms)

  const titleMatched = titleMatchCp !== null
  const bodyMatched = bodyMatchCp !== null

  let matchField: SearchMatchFieldCore
  if (titleMatched && bodyMatched) {
    matchField = 'both'
  } else if (titleMatched) {
    matchField = 'title'
  } else if (bodyMatched) {
    matchField = 'body'
  } else {
    matchField = cleanBody.length > 0 ? 'body' : 'title'
  }

  if (matchField === 'title') {
    if (cleanBody.length === 0) {
      return {
        snippet: windowTextAroundCodePoint(
          cleanTitle,
          titleMatchCp ?? 0,
          maxChars,
        ),
        matchField,
      }
    }
    const titleHeader = `[${cleanTitle}] — `
    const headerChars = Array.from(titleHeader)
    if (headerChars.length + 12 <= maxChars) {
      const remaining = maxChars - headerChars.length
      return {
        snippet: `${titleHeader}${truncateTail(cleanBody, remaining)}`,
        matchField,
      }
    }
    return {
      snippet: windowTextAroundCodePoint(
        cleanTitle,
        titleMatchCp ?? 0,
        maxChars,
      ),
      matchField,
    }
  }

  return {
    snippet: windowTextAroundCodePoint(cleanBody, bodyMatchCp ?? 0, maxChars),
    matchField,
  }
}
