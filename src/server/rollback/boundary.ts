/**
 * Pure rollback boundary resolution, subsession classification, and plan
 * hashing.
 *
 * Keeps all truncation rules deterministic and free of filesystem or Cordis
 * side effects so both inspection and post-lock physical verification share
 * the exact same logic.
 */
import { createHash } from 'node:crypto'
import type {
  RollbackConfirmationLevel,
  RollbackSubsessionSummary,
  SessionOrigin,
} from '../../types.ts'
import type { TreeSessionNode } from '../../shared/tree.ts'
import {
  RollbackInheritedPrefixError,
  RollbackInvalidCutError,
} from '../errors.ts'

/** Minimal physical session header shape needed for boundary resolution. */
export interface RawSessionHeader {
  id?: string
  version?: number
  createdAt?: number
  cwd?: string
  parentSession?: string
  isSeeded?: boolean
  origin?: SessionOrigin
  delegationDepth?: number
  agentPreset?: string
  [key: string]: unknown
}

/** Minimal physical session event shape needed for boundary resolution. */
export interface RawSessionEvent {
  type: string
  seq: number
  time?: number
  data?: Record<string, unknown>
  [key: string]: unknown
}

/** Resolved truncation plan for one ordinary user message cut point. */
export interface RollbackBoundaryResult {
  cutSeq: number
  cutEventTime: number | null
  truncateBeforeSeq: number
  inheritedEventCount: number
  rewritesInheritedPrefix: boolean
  appendsInheritedMarker: boolean
  newIsSeeded: boolean
  inheritedMarkerEvent: RawSessionEvent | null
  isFirstUserMessageReset: boolean
  appendsCancelSplice: boolean
  cancelSpliceEvent: RawSessionEvent | null
  messageId?: string
  recalledText: string
  messagePreview: string
  hasNonTextAttachments: boolean
  removedTurns: number
  removedMessages: number
  removedEvents: number
}

/** Tree node enriched with disk/runtime fields for rollback classification. */
export interface RollbackTreeNode extends TreeSessionNode {
  readonly sessionId: string
  readonly parentSessionId: string | null
  readonly origin: SessionOrigin | null
  readonly createdAt: number | null
  sizeBytes: number
}

/** Partitioned descendants for one rollback target. */
export interface RollbackSubsessionClassification {
  deletedSubagents: RollbackSubsessionSummary[]
  deletedSideSessions: RollbackSubsessionSummary[]
  preservedSubagents: RollbackSubsessionSummary[]
  preservedDerivedSessions: RollbackSubsessionSummary[]
}

/** Inputs to {@link classifyRollbackSubsessions}. */
export interface ClassifyRollbackSubsessionsInput {
  rootId: string
  rootEvents: readonly RawSessionEvent[]
  truncateBeforeSeq: number
  inheritedEventCount: number
  cutEventTime: number | null
  childrenByParent: ReadonlyMap<string, readonly RollbackTreeNode[]>
  toSummary: (
    node: RollbackTreeNode,
    parentId: string,
    rootId: string,
    depth: number,
  ) => RollbackSubsessionSummary
}

/** Inputs to {@link computeRollbackPlanHash}. */
export interface RollbackPlanHashInput {
  sessionId: string
  revision: string
  cutSeq: number
  truncateBeforeSeq: number
  rewritesInheritedPrefix: boolean
  appendsInheritedMarker: boolean
  newIsSeeded: boolean
  isFirstUserMessageReset: boolean
  appendsCancelSplice: boolean
  deletedSubagentIds: readonly string[]
  deletedSideIds: readonly string[]
}

const MESSAGE_PREVIEW_MAX_CHARS = 160

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined
  }
  return value as Record<string, unknown>
}

function isOrdinaryUserMessage(event: RawSessionEvent): boolean {
  if (event.type !== 'user/message') return false
  const source = asRecord(asRecord(event.data)?.source)
  return source?.kind === 'user'
}

function extractMessageContent(data: Record<string, unknown> | undefined): {
  recalledText: string
  messagePreview: string
  hasNonTextAttachments: boolean
} {
  const textParts: string[] = []
  let hasNonTextAttachments = false
  const rawContent = data?.content
  if (typeof rawContent === 'string') {
    textParts.push(rawContent)
  } else if (Array.isArray(rawContent)) {
    for (const block of rawContent) {
      const rec = asRecord(block)
      if (rec === undefined) continue
      if (rec.type === 'text' && typeof rec.text === 'string') {
        textParts.push(rec.text)
      } else if (typeof rec.type === 'string' && rec.type !== 'text') {
        hasNonTextAttachments = true
      }
    }
  }
  const recalledText = textParts.join('\n')
  const collapsed = recalledText.replace(/\s+/g, ' ').trim()
  const messagePreview =
    collapsed.length > MESSAGE_PREVIEW_MAX_CHARS
      ? `${collapsed.slice(0, MESSAGE_PREVIEW_MAX_CHARS - 1)}…`
      : collapsed
  return { recalledText, messagePreview, hasNonTextAttachments }
}

function findInheritedEventCount(
  header: RawSessionHeader,
  events: readonly RawSessionEvent[],
  hint?: number,
): { inheritedEventCount: number; hasMarker: boolean } {
  if (header.isSeeded !== true) {
    return { inheritedEventCount: 0, hasMarker: false }
  }
  let found = -1
  for (const event of events) {
    if (
      event.type === 'session/end-seed' &&
      asRecord(event.data)?.inherited === true
    ) {
      found = event.seq
    }
  }
  if (found >= 0) {
    return { inheritedEventCount: found, hasMarker: true }
  }
  if (typeof hint === 'number' && Number.isSafeInteger(hint) && hint >= 0) {
    return { inheritedEventCount: hint, hasMarker: true }
  }
  return { inheritedEventCount: 0, hasMarker: false }
}

function insertedContainsMessageId(
  inserted: unknown,
  messageId: string,
): { matched: boolean; length: number } {
  if (!Array.isArray(inserted)) return { matched: false, length: 0 }
  let matched = false
  for (const item of inserted) {
    const rec = asRecord(item)
    if (rec?.id === messageId) matched = true
  }
  return { matched, length: inserted.length }
}

function findQueueIndexBefore(
  events: readonly RawSessionEvent[],
  exclusiveEndSeq: number,
  messageId: string,
): number {
  const queues: Record<'next-turn' | 'next-step', Array<{ id?: unknown }>> = {
    'next-turn': [],
    'next-step': [],
  }
  const upper = Math.min(exclusiveEndSeq, events.length)
  for (let i = 0; i < upper; i += 1) {
    const event = events[i]
    if (event === undefined || event.type !== 'agent/inbox/spliced') continue
    const data = asRecord(event.data)
    if (data === undefined) continue
    const target =
      data.target === 'next-turn'
        ? 'next-turn'
        : data.target === 'next-step'
          ? 'next-step'
          : null
    if (target === null) continue
    const start = data.start
    const removedCount = data.removedCount === undefined ? 0 : data.removedCount
    const inserted = Array.isArray(data.inserted) ? data.inserted : []
    const queue = queues[target]
    if (
      typeof start !== 'number' ||
      !Number.isSafeInteger(start) ||
      start < 0 ||
      start > queue.length ||
      typeof removedCount !== 'number' ||
      !Number.isSafeInteger(removedCount) ||
      removedCount < 0 ||
      start + removedCount > queue.length
    ) {
      continue
    }
    const normalized = inserted.map((item) => asRecord(item) ?? {})
    queue.splice(start, removedCount, ...normalized)
  }
  return queues['next-turn'].findIndex((item) => item.id === messageId)
}

/**
 * Resolve the exact truncation boundary and metadata for rolling back to an
 * ordinary `user/message` event at `cutSeq`.
 */
export function resolveRollbackBoundary(
  header: RawSessionHeader,
  events: readonly RawSessionEvent[],
  cutSeq: number,
  messageId?: string,
  options?: { inheritedEventCountHint?: number; now?: number },
): RollbackBoundaryResult {
  if (!Number.isSafeInteger(cutSeq) || cutSeq < 0 || cutSeq >= events.length) {
    throw new RollbackInvalidCutError(
      cutSeq,
      `cutSeq must be a non-negative integer less than event count (${events.length})`,
    )
  }
  const target = events[cutSeq]
  if (target === undefined || target.type !== 'user/message') {
    throw new RollbackInvalidCutError(
      cutSeq,
      'cutSeq must identify an ordinary user/message event',
    )
  }
  const targetData = asRecord(target.data)
  const actualMessageId =
    typeof targetData?.id === 'string' && targetData.id.length > 0
      ? targetData.id
      : undefined
  if (messageId !== undefined && actualMessageId !== messageId) {
    throw new RollbackInvalidCutError(
      cutSeq,
      `messageId "${messageId}" does not match event message id "${actualMessageId ?? ''}"`,
    )
  }
  const sourceKind = asRecord(targetData?.source)?.kind
  if (sourceKind !== 'user') {
    throw new RollbackInvalidCutError(
      cutSeq,
      'only user-authored messages (source.kind === "user") can be rolled back',
    )
  }

  const { inheritedEventCount, hasMarker } = findInheritedEventCount(
    header,
    events,
    options?.inheritedEventCountHint,
  )
  if (header.isSeeded === true && !hasMarker) {
    throw new RollbackInheritedPrefixError(cutSeq, 0)
  }
  const rewritesInheritedPrefix = hasMarker && cutSeq < inheritedEventCount

  // Reject mid-turn steering messages (step > 1 or queued for next-step).
  let turnStartSeq = -1
  let sawStepStart = false
  for (let i = cutSeq - 1; i >= 0; i -= 1) {
    const ev = events[i]
    if (ev === undefined) continue
    if (ev.type === 'turn/end') break
    if (!sawStepStart && ev.type === 'step/start') {
      sawStepStart = true
      const step = asRecord(ev.data)?.step
      if (typeof step === 'number' && step > 1) {
        throw new RollbackInvalidCutError(
          cutSeq,
          'mid-turn steering messages (step > 1) cannot be rolled back',
        )
      }
      continue
    }
    if (ev.type === 'turn/start') {
      turnStartSeq = ev.seq
      break
    }
  }

  if (actualMessageId !== undefined) {
    for (let i = cutSeq - 1; i >= 0; i -= 1) {
      const ev = events[i]
      if (ev === undefined || ev.type !== 'agent/inbox/spliced') continue
      const data = asRecord(ev.data)
      if (data?.target !== 'next-step') continue
      if (insertedContainsMessageId(data.inserted, actualMessageId).matched) {
        throw new RollbackInvalidCutError(
          cutSeq,
          'steering messages queued for next-step cannot be rolled back',
        )
      }
    }
  }

  const turnAnchor = turnStartSeq >= 0 ? turnStartSeq : cutSeq

  let hasPriorUserMessage = false
  for (let i = 0; i < cutSeq; i += 1) {
    const ev = events[i]
    if (ev !== undefined && isOrdinaryUserMessage(ev)) {
      hasPriorUserMessage = true
      break
    }
  }
  let hasPriorTurnStart = false
  for (let i = 0; i < turnAnchor; i += 1) {
    const ev = events[i]
    if (ev !== undefined && ev.type === 'turn/start') {
      hasPriorTurnStart = true
      break
    }
  }

  let isFirstUserMessageReset = false
  let truncateBeforeSeq = turnAnchor
  let appendsCancelSplice = false
  let cancelSpliceEvent: RawSessionEvent | null = null
  const now = options?.now ?? Date.now()

  if (!hasPriorUserMessage && !hasPriorTurnStart) {
    isFirstUserMessageReset = true
    truncateBeforeSeq = 0
  } else {
    let prevTurnEndSeq = -1
    for (let i = turnAnchor - 1; i >= 0; i -= 1) {
      const ev = events[i]
      if (ev !== undefined && ev.type === 'turn/end') {
        prevTurnEndSeq = ev.seq
        break
      }
    }

    let insertSpliceSeq = -1
    let insertSpliceCount = 0
    if (actualMessageId !== undefined) {
      for (let i = turnAnchor - 1; i >= 0; i -= 1) {
        const ev = events[i]
        if (ev === undefined || ev.type !== 'agent/inbox/spliced') continue
        const data = asRecord(ev.data)
        if (data?.target !== 'next-turn') continue
        const match = insertedContainsMessageId(data.inserted, actualMessageId)
        if (match.matched) {
          insertSpliceSeq = ev.seq
          insertSpliceCount = match.length
          break
        }
      }
    }

    const insideInheritedPrefix =
      !rewritesInheritedPrefix &&
      hasMarker &&
      insertSpliceSeq <= inheritedEventCount

    if (
      insertSpliceSeq !== -1 &&
      insertSpliceSeq > prevTurnEndSeq &&
      insertSpliceCount === 1 &&
      !insideInheritedPrefix
    ) {
      truncateBeforeSeq = insertSpliceSeq
    } else if (insertSpliceSeq !== -1 && actualMessageId !== undefined) {
      truncateBeforeSeq = turnAnchor
      const queueIndex = findQueueIndexBefore(
        events,
        truncateBeforeSeq,
        actualMessageId,
      )
      if (queueIndex >= 0) {
        appendsCancelSplice = true
        cancelSpliceEvent = {
          type: 'agent/inbox/spliced',
          seq: truncateBeforeSeq,
          time: now,
          data: {
            target: 'next-turn',
            start: queueIndex,
            removedCount: 1,
            inserted: [],
            outcome: 'canceled',
          },
        }
      }
    } else {
      truncateBeforeSeq = turnAnchor
    }
  }

  const newIsSeeded = isFirstUserMessageReset ? false : header.isSeeded === true
  const appendsInheritedMarker =
    rewritesInheritedPrefix && !isFirstUserMessageReset
  const inheritedMarkerEvent: RawSessionEvent | null = appendsInheritedMarker
    ? {
        type: 'session/end-seed',
        seq: truncateBeforeSeq,
        time: now,
        data: { inherited: true },
      }
    : null
  // Place the new inherited marker before any cancel splice so the splice
  // remains an own event of the forked session (`seq > inheritedEventCount`).
  if (
    appendsInheritedMarker &&
    appendsCancelSplice &&
    cancelSpliceEvent !== null
  ) {
    cancelSpliceEvent.seq = truncateBeforeSeq + 1
  }

  const { recalledText, messagePreview, hasNonTextAttachments } =
    extractMessageContent(targetData)

  let removedTurnStarts = 0
  let removedMessages = 0
  for (let i = truncateBeforeSeq; i < events.length; i += 1) {
    const ev = events[i]
    if (ev === undefined) continue
    if (ev.type === 'turn/start') removedTurnStarts += 1
    if (isOrdinaryUserMessage(ev) || ev.type === 'assistant/message') {
      removedMessages += 1
    }
  }
  const removedTurns = Math.max(1, removedTurnStarts)
  const removedEvents = events.length - truncateBeforeSeq
  const cutEventTime =
    typeof target.time === 'number' && Number.isFinite(target.time)
      ? target.time
      : null

  return {
    cutSeq,
    cutEventTime,
    truncateBeforeSeq,
    inheritedEventCount,
    rewritesInheritedPrefix,
    appendsInheritedMarker,
    newIsSeeded,
    inheritedMarkerEvent,
    isFirstUserMessageReset,
    appendsCancelSplice,
    cancelSpliceEvent,
    ...(actualMessageId === undefined ? {} : { messageId: actualMessageId }),
    recalledText,
    messagePreview,
    hasNonTextAttachments,
    removedTurns,
    removedMessages,
    removedEvents,
  }
}

/**
 * Partition descendants of `rootId` into deleted vs preserved groups for a
 * rollback cutting at `truncateBeforeSeq`.
 */
export function classifyRollbackSubsessions(
  input: ClassifyRollbackSubsessionsInput,
): RollbackSubsessionClassification {
  const catalogBeforeCut = new Set<string>()
  const catalogAfterCut = new Set<string>()
  const forkedBeforeCut = new Set<string>()
  const forkedAfterCut = new Set<string>()

  for (const event of input.rootEvents) {
    const data = asRecord(event.data)
    if (data === undefined) continue
    if (event.type === 'subagent/catalog') {
      if (event.seq < input.inheritedEventCount) continue
      if (typeof data.childId !== 'string' || data.childId.length === 0)
        continue
      if (event.seq >= input.truncateBeforeSeq) {
        catalogAfterCut.add(data.childId)
      } else {
        catalogBeforeCut.add(data.childId)
      }
    } else if (event.type === 'plugin:client-ui-sidechat/forked') {
      if (event.seq < input.inheritedEventCount) continue
      if (data.sourceId !== input.rootId) continue
      if (typeof data.childId !== 'string' || data.childId.length === 0)
        continue
      if (event.seq >= input.truncateBeforeSeq) {
        forkedAfterCut.add(data.childId)
      } else {
        forkedBeforeCut.add(data.childId)
      }
    }
  }

  const deletedSubagents: RollbackSubsessionSummary[] = []
  const deletedSideSessions: RollbackSubsessionSummary[] = []
  const preservedSubagents: RollbackSubsessionSummary[] = []
  const preservedDerivedSessions: RollbackSubsessionSummary[] = []
  const visited = new Set<string>([input.rootId])

  const collectSubtree = (
    node: RollbackTreeNode,
    parentId: string,
    depth: number,
    target: RollbackSubsessionSummary[],
  ): void => {
    if (visited.has(node.sessionId)) return
    visited.add(node.sessionId)
    target.push(input.toSummary(node, parentId, input.rootId, depth))
    const children = input.childrenByParent.get(node.sessionId) ?? []
    for (const child of children) {
      collectSubtree(child, node.sessionId, depth + 1, target)
    }
  }

  const directChildren = input.childrenByParent.get(input.rootId) ?? []
  for (const child of directChildren) {
    if (visited.has(child.sessionId)) continue
    const createdAfterCut =
      input.cutEventTime !== null &&
      child.createdAt !== null &&
      child.createdAt >= input.cutEventTime

    if (child.origin === 'subagent') {
      const deleteSubagent =
        catalogAfterCut.has(child.sessionId) ||
        (!catalogBeforeCut.has(child.sessionId) && createdAfterCut)
      collectSubtree(
        child,
        input.rootId,
        1,
        deleteSubagent ? deletedSubagents : preservedSubagents,
      )
    } else if (child.origin === 'side') {
      const deleteSide =
        forkedAfterCut.has(child.sessionId) ||
        (!forkedBeforeCut.has(child.sessionId) && createdAfterCut)
      collectSubtree(
        child,
        input.rootId,
        1,
        deleteSide ? deletedSideSessions : preservedDerivedSessions,
      )
    } else {
      visited.add(child.sessionId)
      preservedDerivedSessions.push(
        input.toSummary(child, input.rootId, input.rootId, 1),
      )
    }
  }

  return {
    deletedSubagents,
    deletedSideSessions,
    preservedSubagents,
    preservedDerivedSessions,
  }
}

/** Compute confirmation strength (`L2` for simple single-turn, else `L1`). */
export function computeConfirmationLevel(
  removedTurns: number,
  deletedSubagents: readonly unknown[],
  deletedSideSessions: readonly unknown[],
): RollbackConfirmationLevel {
  return removedTurns === 1 &&
    deletedSubagents.length === 0 &&
    deletedSideSessions.length === 0
    ? 'L2'
    : 'L1'
}

/** Compute a stable SHA-256 hex digest guarding execute against drift. */
export function computeRollbackPlanHash(input: RollbackPlanHashInput): string {
  const payload = JSON.stringify({
    sessionId: input.sessionId,
    revision: input.revision,
    cutSeq: input.cutSeq,
    truncateBeforeSeq: input.truncateBeforeSeq,
    rewritesInheritedPrefix: input.rewritesInheritedPrefix,
    appendsInheritedMarker: input.appendsInheritedMarker,
    newIsSeeded: input.newIsSeeded,
    isFirstUserMessageReset: input.isFirstUserMessageReset,
    appendsCancelSplice: input.appendsCancelSplice,
    deletedSubagentIds: [...input.deletedSubagentIds].sort(),
    deletedSideIds: [...input.deletedSideIds].sort(),
  })
  return createHash('sha256').update(payload).digest('hex')
}
