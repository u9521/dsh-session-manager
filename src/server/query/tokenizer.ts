/**
 * CJK-aware tokenization, safe FTS5 query parsing, and raw-text snippet
 * generation built on Node's built-in `Intl.Segmenter('zh', { granularity: 'word' })`.
 */
import { SessionQueryError } from '@deepseek-ai/dsh-session-query'
import type { SearchMatchField } from '../../types.ts'
import {
  ALL_FTS_BUCKET_COLUMNS,
  DEFAULT_SNIPPET_CHARS,
  FTS_TOKENIZER_NAME,
  InvalidSearchQueryError,
  MAX_SEARCH_QUERY_LENGTH,
  TOKENIZER_VERSION,
  buildBucketFtsMatchQuery,
  buildFtsMatchQuery,
  buildSnippet as buildSnippetCore,
  matchTextWithParsedQuery,
  matchesExcludedClauses,
  parseSearchQueryCore,
  replaceControlChars,
  tokenizeForIndex,
  type FtsBucketColumn,
  type ParsedSearchQuery,
  type QueryClause,
} from './tokenizer-core.ts'

export {
  ALL_FTS_BUCKET_COLUMNS,
  DEFAULT_SNIPPET_CHARS,
  FTS_TOKENIZER_NAME,
  InvalidSearchQueryError,
  MAX_SEARCH_QUERY_LENGTH,
  TOKENIZER_VERSION,
  buildBucketFtsMatchQuery,
  buildFtsMatchQuery,
  matchTextWithParsedQuery,
  matchesExcludedClauses,
  replaceControlChars,
  tokenizeForIndex,
  type FtsBucketColumn,
  type ParsedSearchQuery,
  type QueryClause,
}

export interface BuiltSnippet {
  snippet: string
  matchField: SearchMatchField
}

/**
 * Validate and compile a user search query into a safe FTS5 MATCH expression.
 */
export function parseSearchQuery(rawQuery: string): ParsedSearchQuery {
  try {
    return parseSearchQueryCore(rawQuery)
  } catch (error) {
    if (error instanceof InvalidSearchQueryError) {
      throw new SessionQueryError(error.message, error.code)
    }
    throw error
  }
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
): BuiltSnippet {
  return buildSnippetCore(rawText, title, terms, maxChars)
}
