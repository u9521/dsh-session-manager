/**
 * Pure reverse-parent tree helpers shared by archive listing, archive
 * deletion planning, and rollback.
 *
 * Lineage is derived strictly from each session header's `parentSession`
 * field. A fork inherits its source's `subagent/catalog` events in its log,
 * but those catalog entries name the source's children and must never be used
 * to cascade-delete unrelated sessions.
 */
import type { ArchivedDescendantSummary, SessionOrigin } from '../types.ts'

/** Minimal session metadata needed to build and traverse the reverse tree. */
export interface TreeSessionNode {
  readonly sessionId: string
  readonly parentSessionId?: string | null
  readonly origin?: SessionOrigin | null
  readonly createdAt?: number | null
  /** Directory size in bytes, used when summarizing a rewind blocker's cascade. */
  readonly sizeBytes?: number
}

/** Children of one parent, keyed by the parent's session id. */
export type ReverseParentTree<T extends TreeSessionNode = TreeSessionNode> =
  Map<string, T[]>

/** A reverse tree supplied either as a Map or as a plain record. */
export type ReverseTreeView<T extends TreeSessionNode = TreeSessionNode> =
  ReadonlyMap<string, readonly T[]> | Readonly<Record<string, readonly T[]>>

/** A node lookup supplied either as a Map or as a plain record. */
export type NodeLookupView<T extends TreeSessionNode = TreeSessionNode> =
  ReadonlyMap<string, T> | Readonly<Record<string, T>>

function isMapLike<T>(value: unknown): value is ReadonlyMap<string, T> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { get?: unknown }).get === 'function'
  )
}

function lookupNode<T extends TreeSessionNode>(
  nodesById: NodeLookupView<T>,
  id: string,
): T | undefined {
  if (isMapLike<T>(nodesById)) return nodesById.get(id)
  return (nodesById as Readonly<Record<string, T>>)[id]
}

function childrenOf<T extends TreeSessionNode>(
  childrenByParent: ReverseTreeView<T>,
  parentId: string,
): readonly T[] {
  if (isMapLike<T[]>(childrenByParent)) {
    return childrenByParent.get(parentId) ?? []
  }
  return (
    (childrenByParent as Readonly<Record<string, readonly T[]>>)[parentId] ?? []
  )
}

function parentOf(node: TreeSessionNode): string | null {
  return node.parentSessionId ?? null
}

function compareTreeNodes(a: TreeSessionNode, b: TreeSessionNode): number {
  const aCreated = a.createdAt ?? null
  const bCreated = b.createdAt ?? null
  if (aCreated !== null && bCreated !== null && aCreated !== bCreated) {
    return aCreated - bCreated
  }
  if (aCreated === null && bCreated !== null) return 1
  if (aCreated !== null && bCreated === null) return -1
  return a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0
}

/**
 * Build the reverse parent → children tree from a flat node list.
 *
 * Duplicate ids keep their first occurrence, self-parents and missing parents
 * are ignored, and an edge that would close a cycle is skipped. Children are
 * sorted deterministically by `createdAt` ascending (missing last), then id.
 */
export function buildReverseParentTree<T extends TreeSessionNode>(
  nodes: readonly T[],
): ReverseParentTree<T> {
  const byId = new Map<string, T>()
  for (const node of nodes) {
    if (!byId.has(node.sessionId)) byId.set(node.sessionId, node)
  }

  const createsCycle = (childId: string, parentId: string): boolean => {
    let current: string | null = parentId
    const seen = new Set<string>()
    while (current !== null) {
      if (current === childId) return true
      if (seen.has(current)) return false
      seen.add(current)
      const currentParent = byId.get(current)
      if (currentParent === undefined) return false
      const next = parentOf(currentParent)
      current = next === current ? null : next
    }
    return false
  }

  const childrenByParent: ReverseParentTree<T> = new Map()
  for (const node of byId.values()) {
    const parentId = parentOf(node)
    if (
      parentId === null ||
      parentId.length === 0 ||
      parentId === node.sessionId ||
      !byId.has(parentId)
    ) {
      continue
    }
    if (createsCycle(node.sessionId, parentId)) continue
    const children = childrenByParent.get(parentId)
    if (children === undefined) childrenByParent.set(parentId, [node])
    else children.push(node)
  }

  for (const children of childrenByParent.values()) {
    children.sort(compareTreeNodes)
  }
  return childrenByParent
}

/**
 * Summarize the descendants relevant to archive cleanup for one session.
 *
 * Only `subagent` and `side` children are part of the cascading subtree and
 * traversal continues through them. A `rewind` child encountered anywhere in
 * that traversal is counted but not entered: a kept rewind's own descendants
 * stay untouched. Ordinary forks (`origin` absent) are blockers during
 * deletion but are not counted in this summary.
 */
export function countDescendantsByOrigin(
  rootId: string,
  childrenByParent: ReverseTreeView<TreeSessionNode>,
): ArchivedDescendantSummary {
  const summary: ArchivedDescendantSummary = {
    subagentCount: 0,
    sideCount: 0,
    rewindCount: 0,
  }
  const visited = new Set<string>([rootId])
  const stack: string[] = [rootId]
  while (stack.length > 0) {
    const current = stack.pop() as string
    for (const child of childrenOf(childrenByParent, current)) {
      if (visited.has(child.sessionId)) continue
      visited.add(child.sessionId)
      const origin = child.origin ?? null
      if (origin === 'subagent') {
        summary.subagentCount += 1
        stack.push(child.sessionId)
      } else if (origin === 'side') {
        summary.sideCount += 1
        stack.push(child.sessionId)
      } else if (origin === 'rewind') {
        summary.rewindCount += 1
      }
    }
  }
  return summary
}

/** One cascade-deleted descendant in an archive deletion plan. */
export interface CascadePlanItem {
  sessionId: string
  parentSessionId: string
  rootSessionId: string
  depth: number
}

/** One rewind (or ordinary fork) child that blocks deletion until decided. */
export interface RewindBlockerPlanItem {
  sessionId: string
  parentSessionId: string
  rootSessionId: string
  depth: number
  /** Subagent/side descendants that cascade if this rewind is deleted. */
  cascadeCount: number
  /** Physical bytes of those cascade descendants. */
  cascadeBytes: number
  /** True when the request selected this rewind for deletion. */
  selectedForDelete: boolean
}

/** Complete result of planning one archive deletion request. */
export interface ArchiveDeletionPlan {
  /** Deduplicated requested targets, in request order. */
  targets: string[]
  /** Subagent/side descendants deleted automatically. */
  cascade: CascadePlanItem[]
  /** Rewind/fork descendants that need an explicit keep/delete decision. */
  rewindBlockers: RewindBlockerPlanItem[]
  /** Every session that will be deleted (targets + cascade + selected rewinds). */
  deletionSet: Set<string>
}

interface CascadeStats {
  count: number
  bytes: number
}

function collectCascadeStats<T extends TreeSessionNode>(
  nodeId: string,
  nodesById: NodeLookupView<T>,
  childrenByParent: ReverseTreeView<T>,
): CascadeStats {
  const stats: CascadeStats = { count: 0, bytes: 0 }
  const visited = new Set<string>([nodeId])
  const stack: string[] = [nodeId]
  while (stack.length > 0) {
    const current = stack.pop() as string
    for (const rawChild of childrenOf(childrenByParent, current)) {
      if (visited.has(rawChild.sessionId)) continue
      visited.add(rawChild.sessionId)
      const child = lookupNode(nodesById, rawChild.sessionId) ?? rawChild
      const origin = child.origin ?? null
      if (origin === 'subagent' || origin === 'side') {
        stats.count += 1
        stats.bytes += child.sizeBytes ?? 0
        stack.push(child.sessionId)
      }
      // Rewind/fork children are blockers, not part of this cascade.
    }
  }
  return stats
}

/**
 * Plan the complete deletion set for one archive-deletion request.
 *
 * For every deduplicated target:
 * - `subagent` and `side` children cascade recursively and are added to
 *   `deletionSet`;
 * - `rewind` children and ordinary forks (any other child with a
 *   `parentSession`) become `rewindBlockers`. When selected through
 *   `deleteRewindIds` they are added to `deletionSet` and their own children
 *   are walked recursively (so nested rewind blockers are surfaced too);
 *   otherwise their subtree is left completely untouched.
 *
 * Any node that is itself a selected target is skipped during another
 * target's traversal, so selecting a parent and child together never counts
 * the child twice or misclassifies it as a rewind blocker.
 */
export function planArchiveDeletion<T extends TreeSessionNode>(
  targetIds: readonly string[],
  nodesById: NodeLookupView<T>,
  childrenByParent: ReverseTreeView<T>,
  deleteRewindIds: ReadonlySet<string> = new Set(),
): ArchiveDeletionPlan {
  const targets: string[] = []
  const targetSet = new Set<string>()
  for (const id of targetIds) {
    if (targetSet.has(id)) continue
    targetSet.add(id)
    targets.push(id)
  }

  const cascade: CascadePlanItem[] = []
  const rewindBlockers: RewindBlockerPlanItem[] = []
  const deletionSet = new Set<string>(targets)
  const visited = new Set<string>()

  const walk = (parentId: string, rootId: string, depth: number): void => {
    for (const rawChild of childrenOf(childrenByParent, parentId)) {
      const childId = rawChild.sessionId
      if (targetSet.has(childId) || visited.has(childId)) continue
      const child = lookupNode(nodesById, childId) ?? rawChild
      const origin = child.origin ?? null
      const childDepth = depth + 1
      if (origin === 'subagent' || origin === 'side') {
        visited.add(childId)
        cascade.push({
          sessionId: childId,
          parentSessionId: parentId,
          rootSessionId: rootId,
          depth: childDepth,
        })
        deletionSet.add(childId)
        walk(childId, rootId, childDepth)
      } else {
        visited.add(childId)
        const stats = collectCascadeStats(childId, nodesById, childrenByParent)
        const selectedForDelete = deleteRewindIds.has(childId)
        rewindBlockers.push({
          sessionId: childId,
          parentSessionId: parentId,
          rootSessionId: rootId,
          depth: childDepth,
          cascadeCount: stats.count,
          cascadeBytes: stats.bytes,
          selectedForDelete,
        })
        if (selectedForDelete) {
          deletionSet.add(childId)
          walk(childId, rootId, childDepth)
        }
      }
    }
  }

  for (const rootId of targets) walk(rootId, rootId, 0)
  return { targets, cascade, rewindBlockers, deletionSet }
}

/**
 * Deterministically order sessions from leaves to roots (children before
 * parents). The result contains every distinct input id exactly once, even
 * when the lineage contains a cycle.
 */
export function sortLeafToRoot<T extends TreeSessionNode>(
  sessionIds: readonly string[],
  nodesById: NodeLookupView<T>,
): string[] {
  const unique: string[] = []
  const idSet = new Set<string>()
  for (const id of sessionIds) {
    if (idSet.has(id)) continue
    idSet.add(id)
    unique.push(id)
  }

  const createdAtOf = (id: string): number | null => {
    const node = lookupNode(nodesById, id)
    return node?.createdAt ?? null
  }
  const ordered = [...unique].sort((a, b) => {
    const aCreated = createdAtOf(a)
    const bCreated = createdAtOf(b)
    if (aCreated !== null && bCreated !== null && aCreated !== bCreated) {
      return aCreated - bCreated
    }
    if (aCreated === null && bCreated !== null) return 1
    if (aCreated !== null && bCreated === null) return -1
    return a < b ? -1 : a > b ? 1 : 0
  })

  const childrenByParent = new Map<string, string[]>()
  for (const id of ordered) {
    const parentId = parentOf(lookupNode(nodesById, id) ?? { sessionId: id })
    if (parentId === null || parentId === id || !idSet.has(parentId)) {
      continue
    }
    const children = childrenByParent.get(parentId)
    if (children === undefined) childrenByParent.set(parentId, [id])
    else children.push(id)
  }

  const result: string[] = []
  const visited = new Set<string>()
  const visiting = new Set<string>()
  const visit = (id: string): void => {
    if (visited.has(id) || visiting.has(id)) return
    visiting.add(id)
    for (const child of childrenByParent.get(id) ?? []) visit(child)
    visiting.delete(id)
    visited.add(id)
    result.push(id)
  }
  for (const id of ordered) visit(id)
  return result
}
