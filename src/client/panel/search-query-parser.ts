/**
 * Pure parser and syntax validator for the Session Manager search bar.
 *
 * Recognizes supported field prefixes (`workspace:`, `type:`, `session:`,
 * `title:`), negated exclusions (`-term`, `-"phrase"`), and
 * exact quoted phrases (`"exact phrase"`), returning removable chips and
 * inline syntax errors (unknown fields or unclosed quotes).
 */

export const SUPPORTED_SEARCH_FIELDS = [
  'workspace',
  'type',
  'session',
  'title',
] as const

export type SupportedSearchField = (typeof SUPPORTED_SEARCH_FIELDS)[number]

const SUPPORTED_FIELD_SET: ReadonlySet<string> = new Set(
  SUPPORTED_SEARCH_FIELDS,
)

export type ParsedQueryChipKind = 'field' | 'exclude' | 'phrase'

export interface ParsedQueryChip {
  id: string
  kind: ParsedQueryChipKind
  raw: string
  label: string
  value: string
  /** Start offset of the chip token in the original query string. */
  start: number
  /** Exclusive end offset of the chip token in the original query string. */
  end: number
  field?: SupportedSearchField
  negated?: boolean
}

export type SearchQuerySyntaxError =
  { kind: 'unknown_field'; field: string } | { kind: 'unclosed_quote' }

export interface ParsedSearchQueryResult {
  chips: ParsedQueryChip[]
  error: SearchQuerySyntaxError | null
}

const FIELD_PREFIX_RE = /^([a-zA-Z][a-zA-Z0-9_-]*):/

function isWhitespace(ch: string | undefined): boolean {
  return ch !== undefined && /\s/u.test(ch)
}

function readUntilBoundary(query: string, start: number): number {
  let index = start
  while (index < query.length) {
    const ch = query[index]
    if (isWhitespace(ch) || ch === '"') break
    index += 1
  }
  return index
}

function readUntilWhitespace(query: string, start: number): number {
  let index = start
  while (index < query.length && !isWhitespace(query[index])) {
    index += 1
  }
  return index
}

function hasAttachedFieldValue(query: string, colonEnd: number): boolean {
  const next = query[colonEnd]
  if (next === undefined || isWhitespace(next)) return false
  // Exclude URLs (http://, https://, file://), C++ scope (::), and Windows paths (C:\\).
  if (query.slice(colonEnd, colonEnd + 2) === '//') return false
  if (next === ':' || next === '\\') return false
  return true
}

interface FieldParseOutcome {
  nextIndex: number
  chip?: ParsedQueryChip
  error?: SearchQuerySyntaxError
}

function tryParseFieldExpression(
  query: string,
  fieldStart: number,
  tokenStart: number,
  negated: boolean,
): FieldParseOutcome | null {
  const match = FIELD_PREFIX_RE.exec(query.slice(fieldStart))
  if (match === null) return null
  const fieldRaw = match[1] ?? ''
  const colonEnd = fieldStart + fieldRaw.length + 1
  if (!hasAttachedFieldValue(query, colonEnd)) {
    if (query.slice(colonEnd, colonEnd + 2) === '//') {
      return { nextIndex: readUntilWhitespace(query, colonEnd) }
    }
    return null
  }

  let end: number
  let value: string
  if (query[colonEnd] === '"') {
    const closeIdx = query.indexOf('"', colonEnd + 1)
    if (closeIdx < 0) {
      return { nextIndex: query.length, error: { kind: 'unclosed_quote' } }
    }
    end = closeIdx + 1
    value = query.slice(colonEnd + 1, closeIdx)
  } else {
    end = readUntilBoundary(query, colonEnd)
    value = query.slice(colonEnd, end)
  }

  const fieldLower = fieldRaw.toLowerCase()
  if (!SUPPORTED_FIELD_SET.has(fieldLower)) {
    return {
      nextIndex: end,
      error: { kind: 'unknown_field', field: fieldRaw },
    }
  }

  const raw = query.slice(tokenStart, end)
  return {
    nextIndex: end,
    chip: {
      id: `field:${tokenStart}:${end}:${raw}`,
      kind: 'field',
      raw,
      label: raw,
      value,
      start: tokenStart,
      end,
      field: fieldLower as SupportedSearchField,
      ...(negated ? { negated: true } : {}),
    },
  }
}

/**
 * Split a search query into removable chips while collecting the first syntax
 * error. Parsing is total: it never throws, and offsets always refer to the
 * original query so chips can be removed precisely.
 */
export function parseSearchQuery(query: string): ParsedSearchQueryResult {
  const chips: ParsedQueryChip[] = []
  let error: SearchQuerySyntaxError | null = null

  const setFirstError = (nextError: SearchQuerySyntaxError): void => {
    if (error === null) error = nextError
  }

  let index = 0
  const len = query.length

  while (index < len) {
    if (isWhitespace(query[index])) {
      index += 1
      continue
    }

    const start = index
    const ch = query[index]

    if (ch === '"') {
      const closeIdx = query.indexOf('"', index + 1)
      if (closeIdx < 0) {
        setFirstError({ kind: 'unclosed_quote' })
        break
      }
      const end = closeIdx + 1
      const raw = query.slice(start, end)
      const inner = query.slice(index + 1, closeIdx).trim()
      if (inner.length > 0) {
        chips.push({
          id: `phrase:${start}:${end}:${raw}`,
          kind: 'phrase',
          raw,
          label: raw,
          value: inner,
          start,
          end,
        })
      }
      index = end
      continue
    }

    if (ch === '-' && index + 1 < len && !isWhitespace(query[index + 1])) {
      if (query[index + 1] === '"') {
        const closeIdx = query.indexOf('"', index + 2)
        if (closeIdx < 0) {
          setFirstError({ kind: 'unclosed_quote' })
          break
        }
        const end = closeIdx + 1
        const raw = query.slice(start, end)
        const inner = query.slice(index + 2, closeIdx).trim()
        if (inner.length > 0) {
          chips.push({
            id: `exclude:${start}:${end}:${raw}`,
            kind: 'exclude',
            raw,
            label: raw,
            value: inner,
            start,
            end,
            negated: true,
          })
        }
        index = end
        continue
      }

      const negatedField = tryParseFieldExpression(
        query,
        index + 1,
        start,
        true,
      )
      if (negatedField !== null) {
        if (negatedField.chip !== undefined) chips.push(negatedField.chip)
        if (negatedField.error !== undefined) setFirstError(negatedField.error)
        index = negatedField.nextIndex
        continue
      }

      const end = readUntilBoundary(query, index + 1)
      const term = query.slice(index + 1, end)
      // Bare separators such as `---` are noise, not negation tokens.
      if (term.length > 0 && !/^-+$/u.test(term)) {
        const raw = query.slice(start, end)
        chips.push({
          id: `exclude:${start}:${end}:${raw}`,
          kind: 'exclude',
          raw,
          label: raw,
          value: term,
          start,
          end,
          negated: true,
        })
      }
      index = end
      continue
    }

    const fieldOutcome = tryParseFieldExpression(query, index, start, false)
    if (fieldOutcome !== null) {
      if (fieldOutcome.chip !== undefined) chips.push(fieldOutcome.chip)
      if (fieldOutcome.error !== undefined) setFirstError(fieldOutcome.error)
      index = fieldOutcome.nextIndex
      continue
    }

    index = readUntilBoundary(query, index)
  }

  return { chips, error }
}

/**
 * Remove one chip span from the query, collapsing the surrounding whitespace.
 * Offsets are clamped defensively so stale chips from an edited query cannot
 * slice outside the string.
 */
export function removeQueryChip(
  query: string,
  chip: Pick<ParsedQueryChip, 'start' | 'end'>,
): string {
  const start = Math.max(0, Math.min(chip.start, query.length))
  const end = Math.max(start, Math.min(chip.end, query.length))
  if (start === end) return query
  const left = query.slice(0, start).replace(/\s+$/u, '')
  const right = query.slice(end).replace(/^\s+/u, '')
  if (left.length === 0) return right
  if (right.length === 0) return left
  return `${left} ${right}`
}
