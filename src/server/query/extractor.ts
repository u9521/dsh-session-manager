/**
 * Pure session event denoising, tool-call deduplication, and 4-bucket budget
 * extraction for Schema v1.
 *
 * Zero `@deepseek-ai/*` runtime dependencies so this runs directly inside the
 * isolated SQLite `worker_threads` worker.
 */
import { createHash } from 'node:crypto'
import { replaceControlChars } from './tokenizer-core.ts'

export const TITLE_BUCKET_MAX_BYTES = 1024
export const MESSAGE_ENTRY_MAX_BYTES = 16 * 1024
export const MESSAGE_BUCKET_MAX_BYTES = 256 * 1024
export const TOOL_CALL_ARGS_MAX_BYTES = 2 * 1024
export const TOOL_CALL_BUCKET_MAX_BYTES = 64 * 1024
export const TOOL_RESULT_ENTRY_MAX_BYTES = 4 * 1024
export const TOOL_RESULT_HEAD_BYTES = 3 * 1024
export const TOOL_RESULT_TAIL_BYTES = 1024
export const TOOL_RESULT_BUCKET_MAX_BYTES = 128 * 1024
export const NOISY_BLOB_MIN_LENGTH = 256
export const SESSION_ROW_OVERHEAD_BYTES = 256

const DATA_URI_BASE64_RE = /data:[a-z0-9/+.-]+;base64,[A-Za-z0-9+/=]{64,}/giu
const LONG_OPAQUE_BLOB_RE = /\S{256,}/gu
const ERROR_HINT_RE =
  /\b(error|exception|failed|failure|fatal|timeout|timed out|enoent|eacces|eperm|econnrefused|stderr|exit code [1-9]\d*|panic|traceback)\b/iu

export interface RawContentBlock {
  type: string
  text?: string
  id?: string
  callId?: string
  name?: string
  arguments?: unknown
}

export interface RawSessionEventInput {
  seq: number
  type: string
  time: number
  turn?: number | null
  /** Pre-extracted text convenience field for callers/tests. */
  text?: string | null
  /** Mark a message/event as a compaction checkpoint summary. */
  isCompactionCheckpoint?: boolean
  /** Message content blocks (e.g. from `user/message`, `assistant/message`, `tool/result`). */
  content?: RawContentBlock[]
  /** Tool call identifier (from `tool/call` or `tool-call` block). */
  callId?: string | null
  /** Tool name (from `tool/call`). */
  toolName?: string | null
  /** Tool arguments (from `tool/call`). */
  toolArgs?: unknown
  /** Error metadata (from `tool/result` or `turn/end`). */
  isError?: boolean
  errorName?: string | null
  errorCode?: string | null
  errorMessage?: string | null
  /** Raw DSH event `data` object when passed without pre-flattening. */
  data?: Record<string, unknown>
}

export interface RawSessionExtractInput {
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
  lastIndexedSeq?: number
  eventCount?: number
  events: RawSessionEventInput[]
}

export interface ExtractedSessionBuckets {
  title: string
  message: string
  toolCall: string
  toolResult: string
  toolResultIndexed: boolean
  lastIndexedSeq: number
  eventCount: number
  dedupedToolCallCount: number
  droppedNoisyChars: number
}

export interface BucketIndexSizeMeta {
  titleTokens?: string
  messageTokens?: string
  toolCallTokens?: string
  toolResultTokens?: string
  sessionId?: string
  title?: string
}

export interface DenoiseResult {
  text: string
  droppedChars: number
}

function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

/**
 * Truncate a UTF-8 string cleanly at a code-point boundary so its encoded
 * byte length does not exceed `maxBytes`.
 */
export function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return ''
  if (utf8ByteLength(text) <= maxBytes) return text
  let used = 0
  let endIndex = 0
  for (const ch of text) {
    const bytes = utf8ByteLength(ch)
    if (used + bytes > maxBytes) break
    used += bytes
    endIndex += ch.length
  }
  return text.slice(0, endIndex)
}

/**
 * Truncate a UTF-8 string from the end cleanly at a code-point boundary so
 * its encoded byte length does not exceed `maxBytes`.
 */
export function truncateUtf8TailBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return ''
  if (utf8ByteLength(text) <= maxBytes) return text
  const chars = Array.from(text)
  let used = 0
  let start = chars.length
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const ch = chars[i]
    const bytes = utf8ByteLength(ch)
    if (used + bytes > maxBytes) break
    used += bytes
    start = i
  }
  return chars.slice(start).join('')
}

/**
 * Remove control characters, base64 data URIs, and long non-whitespace opaque
 * blobs (>= 256 chars) from indexable text.
 */
export function denoiseText(input: string): DenoiseResult {
  if (typeof input !== 'string' || input.length === 0) {
    return { text: '', droppedChars: 0 }
  }
  let droppedChars = 0
  let cleaned = replaceControlChars(input, ' ')
  cleaned = cleaned.replace(DATA_URI_BASE64_RE, (match) => {
    droppedChars += match.length
    return ' '
  })
  cleaned = cleaned.replace(LONG_OPAQUE_BLOB_RE, (match) => {
    if (match.length >= NOISY_BLOB_MIN_LENGTH) {
      droppedChars += match.length
      return ' '
    }
    return match
  })
  cleaned = cleaned.replace(/\s+/gu, ' ').trim()
  return { text: cleaned, droppedChars }
}

function stringifyValue(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint'
  ) {
    return String(value)
  }
  try {
    return JSON.stringify(value)
  } catch {
    return ''
  }
}

function hashSignature(input: string): string {
  return createHash('sha256').update(input).digest('hex').slice(0, 16)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readTurn(event: RawSessionEventInput): number {
  if (typeof event.turn === 'number' && Number.isFinite(event.turn)) {
    return event.turn
  }
  if (isRecord(event.data) && typeof event.data.turn === 'number') {
    return event.data.turn
  }
  return -1
}

function readContentBlocks(value: unknown): RawContentBlock[] {
  if (!Array.isArray(value)) return []
  const out: RawContentBlock[] = []
  for (const item of value) {
    if (!isRecord(item) || typeof item.type !== 'string') continue
    out.push({
      type: item.type,
      ...(typeof item.text === 'string' ? { text: item.text } : {}),
      ...(typeof item.id === 'string' ? { id: item.id } : {}),
      ...(typeof item.callId === 'string' ? { callId: item.callId } : {}),
      ...(typeof item.name === 'string' ? { name: item.name } : {}),
      ...('arguments' in item ? { arguments: item.arguments } : {}),
    })
  }
  return out
}

function getEventContentBlocks(event: RawSessionEventInput): RawContentBlock[] {
  if (Array.isArray(event.content)) return event.content
  if (!isRecord(event.data)) return []
  if (Array.isArray(event.data.content)) {
    return readContentBlocks(event.data.content)
  }
  if (
    isRecord(event.data.message) &&
    Array.isArray(event.data.message.content)
  ) {
    return readContentBlocks(event.data.message.content)
  }
  return []
}

function isCompactionEvent(event: RawSessionEventInput): boolean {
  if (event.isCompactionCheckpoint === true) return true
  if (event.type === 'compaction/summary') return true
  if (isRecord(event.data)) {
    if (event.data.isCompactionCheckpoint === true) return true
    if (event.data.source === 'compaction') return true
    if (
      isRecord(event.data.source) &&
      event.data.source.kind === 'compaction'
    ) {
      return true
    }
  }
  return false
}

interface MessageEntry {
  seq: number
  turn: number
  isCheckpoint: boolean
  text: string
}

interface ToolCallEntry {
  seq: number
  turn: number
  name: string
  args: string
}

interface ToolResultEntry {
  seq: number
  turn: number
  isError: boolean
  text: string
}

function joinNonEmpty(parts: readonly string[]): string {
  return parts
    .map((p) => p.trim())
    .filter(Boolean)
    .join(' ')
}

function buildBoundedToolResultText(
  errorParts: readonly string[],
  bodyText: string,
): string {
  const errorHeader = joinNonEmpty(errorParts)
  if (errorHeader.length === 0) {
    if (utf8ByteLength(bodyText) <= TOOL_RESULT_ENTRY_MAX_BYTES) {
      return bodyText
    }
    const head = truncateUtf8Bytes(bodyText, TOOL_RESULT_HEAD_BYTES)
    const tail = truncateUtf8TailBytes(bodyText, TOOL_RESULT_TAIL_BYTES)
    return joinNonEmpty([head, tail])
  }

  const boundedErr = truncateUtf8Bytes(errorHeader, TOOL_RESULT_ENTRY_MAX_BYTES)
  const remaining = TOOL_RESULT_ENTRY_MAX_BYTES - utf8ByteLength(boundedErr) - 1
  if (remaining <= 0 || bodyText.length === 0) return boundedErr
  if (utf8ByteLength(bodyText) <= remaining) {
    return joinNonEmpty([boundedErr, bodyText])
  }
  const headBudget = Math.floor(remaining * 0.75)
  const tailBudget = Math.max(0, remaining - headBudget)
  const head = truncateUtf8Bytes(bodyText, headBudget)
  const tail = truncateUtf8TailBytes(bodyText, tailBudget)
  return joinNonEmpty([boundedErr, head, tail])
}

function formatToolCallEntry(entry: ToolCallEntry): string {
  const name = entry.name.trim()
  const args = entry.args.trim()
  if (args.length === 0) return name
  const boundedArgs = truncateUtf8Bytes(args, TOOL_CALL_ARGS_MAX_BYTES)
  return joinNonEmpty([name, boundedArgs])
}

function packWithBudget(
  entries: readonly string[],
  budgetBytes: number,
  allowPartialLast: boolean,
): { text: string; usedBytes: number } {
  const accepted: string[] = []
  let used = 0
  for (const raw of entries) {
    const item = raw.trim()
    if (item.length === 0) continue
    const sep = accepted.length > 0 ? 1 : 0
    const itemBytes = utf8ByteLength(item)
    if (used + sep + itemBytes <= budgetBytes) {
      accepted.push(item)
      used += sep + itemBytes
      continue
    }
    if (allowPartialLast && used + sep < budgetBytes) {
      const partial = truncateUtf8Bytes(item, budgetBytes - used - sep)
      if (partial.length > 0) {
        accepted.push(partial)
        used += sep + utf8ByteLength(partial)
      }
    }
    break
  }
  return { text: accepted.join('\n'), usedBytes: used }
}

function packMessages(messages: readonly MessageEntry[]): string {
  // Priority: 1) compaction checkpoint summaries, 2) newest turns backwards,
  // 3) head snippet of the next earlier turn if partial budget remains.
  const checkpoints = messages
    .filter((m) => m.isCheckpoint)
    .sort((a, b) => b.turn - a.turn || b.seq - a.seq)
  const regulars = messages
    .filter((m) => !m.isCheckpoint)
    .sort((a, b) => b.turn - a.turn || b.seq - a.seq)

  const ordered = [...checkpoints, ...regulars].map((m) => m.text)
  return packWithBudget(ordered, MESSAGE_BUCKET_MAX_BYTES, true).text
}

function packToolCalls(calls: readonly ToolCallEntry[]): string {
  // Newest turns first; tool name is always placed before truncated args.
  const sorted = [...calls].sort((a, b) => b.turn - a.turn || b.seq - a.seq)
  const accepted: string[] = []
  let used = 0
  for (const call of sorted) {
    const full = formatToolCallEntry(call)
    if (full.length === 0) continue
    const sep = accepted.length > 0 ? 1 : 0
    const fullBytes = utf8ByteLength(full)
    if (used + sep + fullBytes <= TOOL_CALL_BUCKET_MAX_BYTES) {
      accepted.push(full)
      used += sep + fullBytes
      continue
    }
    const nameOnly = call.name.trim()
    const nameBytes = utf8ByteLength(nameOnly)
    if (
      nameOnly.length > 0 &&
      used + sep + nameBytes <= TOOL_CALL_BUCKET_MAX_BYTES
    ) {
      const remaining = TOOL_CALL_BUCKET_MAX_BYTES - used - sep - nameBytes - 1
      if (remaining > 0 && call.args.length > 0) {
        const partialArgs = truncateUtf8Bytes(call.args, remaining)
        const combined = joinNonEmpty([nameOnly, partialArgs])
        accepted.push(combined)
        used += sep + utf8ByteLength(combined)
      } else {
        accepted.push(nameOnly)
        used += sep + nameBytes
      }
      continue
    }
    break
  }
  return accepted.join('\n')
}

function packToolResults(results: readonly ToolResultEntry[]): string {
  // Priority: error/failed results first (newest first), then non-error newest first.
  const errors = results
    .filter((r) => r.isError)
    .sort((a, b) => b.turn - a.turn || b.seq - a.seq)
  const normals = results
    .filter((r) => !r.isError)
    .sort((a, b) => b.turn - a.turn || b.seq - a.seq)
  const ordered = [...errors, ...normals].map((r) => r.text)
  return packWithBudget(ordered, TOOL_RESULT_BUCKET_MAX_BYTES, true).text
}

function readTurnEndText(data: Record<string, unknown> | undefined): string {
  if (!data || !isRecord(data.reason)) return ''
  const kind = data.reason.kind
  if (kind === 'error') {
    const err = isRecord(data.reason.error) ? data.reason.error : undefined
    const msg = typeof err?.message === 'string' ? err.message : ''
    return joinNonEmpty(['error', msg])
  }
  if (kind === 'aborted' || kind === 'max-tokens' || kind === 'interrupted') {
    return kind
  }
  return ''
}

/**
 * Extract, denoise, deduplicate, and budget-clip a session into the 4 logical
 * FTS5 buckets defined by Schema v1.
 */
export function extractSessionBuckets(
  input: RawSessionExtractInput,
  options: { includeToolResult?: boolean } = {},
): ExtractedSessionBuckets {
  const includeToolResult = options.includeToolResult === true
  let droppedNoisyChars = 0

  const denoise = (raw: string): string => {
    const res = denoiseText(raw)
    droppedNoisyChars += res.droppedChars
    return res.text
  }

  const title = truncateUtf8Bytes(denoise(input.title), TITLE_BUCKET_MAX_BYTES)

  const messages: MessageEntry[] = []
  const toolCalls: ToolCallEntry[] = []
  const toolCallIndexByKey = new Map<string, number>()
  const toolResults: ToolResultEntry[] = []

  let lastIndexedSeq =
    typeof input.lastIndexedSeq === 'number' ? input.lastIndexedSeq : -1
  let dedupedToolCallCount = 0

  const recordToolCall = (
    seq: number,
    turn: number,
    rawCallId: string | null | undefined,
    rawName: string | null | undefined,
    rawArgs: unknown,
  ): void => {
    const name = typeof rawName === 'string' ? denoise(rawName) : ''
    const argsRaw = stringifyValue(rawArgs)
    const args = denoise(argsRaw)
    if (name.length === 0 && args.length === 0) return

    const callId = typeof rawCallId === 'string' ? rawCallId.trim() : ''
    const key =
      callId.length > 0
        ? `id:${callId}`
        : `sig:${turn}:${name.toLowerCase()}:${hashSignature(args)}`

    const existingIdx = toolCallIndexByKey.get(key)
    if (existingIdx !== undefined) {
      dedupedToolCallCount += 1
      const existing = toolCalls[existingIdx]
      if (existing.args.length === 0 && args.length > 0) {
        existing.args = args
      }
      if (existing.name.length === 0 && name.length > 0) {
        existing.name = name
      }
      return
    }

    toolCallIndexByKey.set(key, toolCalls.length)
    toolCalls.push({ seq, turn, name, args })
  }

  let currentTurn = -1
  for (const event of input.events) {
    if (typeof event.seq === 'number' && event.seq > lastIndexedSeq) {
      lastIndexedSeq = event.seq
    }

    const explicitTurn = readTurn(event)
    if (explicitTurn >= 0) {
      currentTurn = explicitTurn
    } else if (event.type === 'turn/start') {
      currentTurn += 1
    }
    const turn = explicitTurn >= 0 ? explicitTurn : currentTurn

    switch (event.type) {
      case 'user/message':
      case 'assistant/message':
      case 'compaction/summary': {
        const isCheckpoint = isCompactionEvent(event)
        const textParts: string[] = []
        if (typeof event.text === 'string' && event.text.length > 0) {
          textParts.push(event.text)
        }
        const blocks = getEventContentBlocks(event)
        for (const block of blocks) {
          if (block.type === 'text' && typeof block.text === 'string') {
            textParts.push(block.text)
          } else if (block.type === 'tool-call') {
            recordToolCall(
              event.seq,
              turn,
              block.callId ?? block.id,
              block.name,
              block.arguments,
            )
          }
        }
        if (
          event.type === 'compaction/summary' &&
          textParts.length === 0 &&
          isRecord(event.data) &&
          typeof event.data.summary === 'string'
        ) {
          textParts.push(event.data.summary)
        }
        const cleaned = denoise(joinNonEmpty(textParts))
        if (cleaned.length > 0) {
          const bounded = truncateUtf8Bytes(cleaned, MESSAGE_ENTRY_MAX_BYTES)
          messages.push({ seq: event.seq, turn, isCheckpoint, text: bounded })
        }
        break
      }
      case 'tool/call': {
        const data = isRecord(event.data) ? event.data : undefined
        const callId =
          event.callId ??
          (typeof data?.callId === 'string'
            ? data.callId
            : typeof data?.id === 'string'
              ? data.id
              : null)
        const name =
          event.toolName ?? (typeof data?.name === 'string' ? data.name : null)
        const args =
          event.toolArgs !== undefined ? event.toolArgs : data?.arguments
        recordToolCall(event.seq, turn, callId, name, args)
        break
      }
      case 'tool/result': {
        if (!includeToolResult) break
        const data = isRecord(event.data) ? event.data : undefined
        const msg = data && isRecord(data.message) ? data.message : undefined
        const err = data && isRecord(data.error) ? data.error : undefined

        const errName =
          event.errorName ?? (typeof err?.name === 'string' ? err.name : '')
        const errCode =
          event.errorCode ?? (typeof err?.code === 'string' ? err.code : '')
        const errMessage =
          event.errorMessage ??
          (typeof err?.message === 'string' ? err.message : '')

        const textParts: string[] = []
        if (typeof event.text === 'string' && event.text.length > 0) {
          textParts.push(event.text)
        }
        for (const block of getEventContentBlocks(event)) {
          if (block.type === 'text' && typeof block.text === 'string') {
            textParts.push(block.text)
          }
        }

        const bodyText = denoise(joinNonEmpty(textParts))
        const errorParts = [
          denoise(errName),
          denoise(errCode),
          denoise(errMessage),
        ].filter(Boolean)
        const bounded = buildBoundedToolResultText(errorParts, bodyText)
        if (bounded.length > 0) {
          const isError =
            event.isError === true ||
            msg?.isError === true ||
            errorParts.length > 0 ||
            ERROR_HINT_RE.test(bounded)
          toolResults.push({ seq: event.seq, turn, isError, text: bounded })
        }
        break
      }
      case 'todo/write': {
        const data = isRecord(event.data) ? event.data : undefined
        const parts: string[] = []
        if (typeof event.text === 'string' && event.text.length > 0) {
          parts.push(event.text)
        } else if (data && Array.isArray(data.todos)) {
          for (const todo of data.todos) {
            if (!isRecord(todo)) continue
            if (typeof todo.status === 'string') parts.push(todo.status)
            if (typeof todo.content === 'string') parts.push(todo.content)
          }
        }
        const cleaned = denoise(joinNonEmpty(parts))
        if (cleaned.length > 0) {
          messages.push({
            seq: event.seq,
            turn,
            isCheckpoint: false,
            text: truncateUtf8Bytes(cleaned, MESSAGE_ENTRY_MAX_BYTES),
          })
        }
        break
      }
      case 'turn/end': {
        const raw =
          typeof event.text === 'string' && event.text.length > 0
            ? event.text
            : readTurnEndText(isRecord(event.data) ? event.data : undefined)
        const cleaned = denoise(raw)
        if (cleaned.length > 0) {
          messages.push({
            seq: event.seq,
            turn,
            isCheckpoint: false,
            text: truncateUtf8Bytes(cleaned, MESSAGE_ENTRY_MAX_BYTES),
          })
        }
        break
      }
      default:
        break
    }
  }

  const message = packMessages(messages)
  const toolCall = packToolCalls(toolCalls)
  const toolResult = includeToolResult ? packToolResults(toolResults) : ''
  const eventCount =
    typeof input.eventCount === 'number' && Number.isFinite(input.eventCount)
      ? input.eventCount
      : input.events.length

  return {
    title,
    message,
    toolCall,
    toolResult,
    toolResultIndexed: includeToolResult,
    lastIndexedSeq,
    eventCount,
    dedupedToolCallCount,
    droppedNoisyChars,
  }
}

/**
 * Estimate the logical index byte footprint of one session row plus its 4
 * tokenized FTS5 buckets.
 */
export function estimateBucketsIndexBytes(
  buckets: Pick<
    ExtractedSessionBuckets,
    'title' | 'message' | 'toolCall' | 'toolResult'
  >,
  meta: BucketIndexSizeMeta = {},
): number {
  const titleBytes = utf8ByteLength(meta.titleTokens ?? buckets.title)
  const messageBytes = utf8ByteLength(meta.messageTokens ?? buckets.message)
  const toolCallBytes = utf8ByteLength(meta.toolCallTokens ?? buckets.toolCall)
  const toolResultBytes = utf8ByteLength(
    meta.toolResultTokens ?? buckets.toolResult,
  )
  const metaBytes =
    utf8ByteLength(meta.sessionId ?? '') +
    utf8ByteLength(meta.title ?? buckets.title) +
    SESSION_ROW_OVERHEAD_BYTES
  return titleBytes + messageBytes + toolCallBytes + toolResultBytes + metaBytes
}
