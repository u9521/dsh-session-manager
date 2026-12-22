/**
 * Pure formatting, generation-filename, upgrade-ordering, and error-
 * classification helpers shared by the host upgrade/cleanup services and
 * their tests.
 */
import {
  SessionAlreadyOwnedError,
  SessionFormatUnsupportedError,
  SessionPersistenceCorruptionError,
  SessionPersistenceNotFoundError,
} from '@deepseek-ai/dsh-session-persistence'

/**
 * Current logical Session format version. Must equal `SESSION_FORMAT_VERSION`
 * from `@deepseek-ai/dsh-session` (asserted by `test/format.test.ts`).
 */
export const CURRENT_FORMAT_VERSION = 4

/** Physical encoding selected for JSONL session artifacts. */
export type LogCompression = 'zstd' | 'none'

const CANONICAL_GENERATION_FILENAME = /^session(?:\.v([1-9][0-9]*))?\.jsonl$/u

/**
 * Infer the physical JSONL encoding from an artifact path.
 *
 * @param path - canonical artifact path or basename.
 * @returns `'zstd'` for `.jsonl.zstd`, `'none'` for `.jsonl`, otherwise `undefined`.
 */
export function inferCompressionFromLogPath(
  path: string,
): LogCompression | undefined {
  if (path.endsWith('.jsonl.zstd')) return 'zstd'
  if (path.endsWith('.jsonl')) return 'none'
  return undefined
}

/**
 * Parse one canonical generation filename for the selected encoding.
 *
 * Version zero keeps the original `session.jsonl` name; later generations use
 * `session.vN.jsonl` with a lowercase, non-zero-padded decimal `N`. Temporary
 * files, `session.lock`, leading-zero versions, `session.v0.jsonl`, and files
 * of the opposite compression are rejected.
 *
 * @param filename - basename inside one session directory.
 * @param compression - configured physical encoding.
 * @returns the generation version, or `undefined` when the name is not canonical.
 */
export function parseGenerationFilename(
  filename: string,
  compression: LogCompression,
): number | undefined {
  let base = filename
  if (compression === 'zstd') {
    if (!base.endsWith('.zstd')) return undefined
    base = base.slice(0, -'.zstd'.length)
  }
  const match = CANONICAL_GENERATION_FILENAME.exec(base)
  if (match === null) return undefined
  if (match[1] === undefined) return 0
  const version = Number(match[1])
  return Number.isSafeInteger(version) ? version : undefined
}

/** Minimal shape needed to topologically order upgrade candidates. */
export interface UpgradeOrderItem {
  id: string
  parentSession?: string
  createdAt?: number
}

function compareUpgradeOrderItems(
  a: UpgradeOrderItem,
  b: UpgradeOrderItem,
): number {
  const aCreated = a.createdAt ?? 0
  const bCreated = b.createdAt ?? 0
  if (aCreated !== bCreated) return aCreated - bCreated
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/**
 * Sort upgrade candidates so children are upgraded before their parents.
 *
 * A child must be upgraded before its `parentSession` because migrating a
 * parent may read its children. Cycles are broken safely (each item appears
 * exactly once), and ties are resolved deterministically by `createdAt`
 * ascending and then `id` ascending.
 *
 * @param items - candidates to order.
 * @returns a new array in child-before-parent order.
 */
export function sortUpgradeOrder<T extends UpgradeOrderItem>(
  items: readonly T[],
): T[] {
  const byId = new Map<string, T>()
  for (const item of items) {
    if (!byId.has(item.id)) byId.set(item.id, item)
  }
  const ordered = [...byId.values()].sort(compareUpgradeOrderItems)
  const childrenByParent = new Map<string, T[]>()
  for (const item of ordered) {
    const parent = item.parentSession
    if (parent === undefined || parent === item.id || !byId.has(parent)) {
      continue
    }
    const children = childrenByParent.get(parent)
    if (children === undefined) childrenByParent.set(parent, [item])
    else children.push(item)
  }
  const result: T[] = []
  const visited = new Set<string>()
  const visiting = new Set<string>()
  const visit = (item: T): void => {
    if (visited.has(item.id) || visiting.has(item.id)) return
    visiting.add(item.id)
    for (const child of childrenByParent.get(item.id) ?? []) visit(child)
    visiting.delete(item.id)
    visited.add(item.id)
    result.push(item)
  }
  for (const item of ordered) visit(item)
  return result
}

/** Coarse classification of one upgrade failure. */
export type UpgradeErrorKind =
  | 'skipped_in_use'
  | 'unsupported'
  | 'corrupt'
  | 'not_found'
  | 'aborted'
  | 'error'

/** Result of {@link classifyUpgradeError}. */
export interface ClassifiedUpgradeError {
  kind: UpgradeErrorKind
  /** True when retrying the same operation once may succeed. */
  retryable: boolean
  message: string
  /** Raw artifact path carried by the failure, when known. */
  path: string | null
}

function errorNameOf(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'name' in error) {
    const name = (error as { name?: unknown }).name
    return typeof name === 'string' ? name : undefined
  }
  return undefined
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const message = (error as { message?: unknown }).message
    if (typeof message === 'string') return message
  }
  return String(error)
}

function errorLocationPathOf(error: unknown): string | null {
  if (typeof error === 'object' && error !== null) {
    const location = (error as { location?: unknown }).location
    if (typeof location === 'object' && location !== null) {
      const path = (location as { path?: unknown }).path
      if (typeof path === 'string') return path
    }
  }
  return null
}

function errorOwnPathOf(error: unknown): string | null {
  if (typeof error === 'object' && error !== null) {
    const path = (error as { path?: unknown }).path
    if (typeof path === 'string') return path
  }
  return null
}

/**
 * Classify one persistence failure into the upgrade vocabulary.
 *
 * Both `instanceof` against the host-provided error classes and the stable
 * `.name` fallback are checked: the plugin may load a second copy of
 * `@deepseek-ai/dsh-session-persistence`, in which case `instanceof` alone
 * would silently miss.
 *
 * @param error - rejection raised by `open`, `stat`, or `list`.
 * @returns the classification, retry flag, message, and raw artifact path.
 */
export function classifyUpgradeError(error: unknown): ClassifiedUpgradeError {
  const name = errorNameOf(error)
  const message = errorMessageOf(error)
  if (
    error instanceof SessionAlreadyOwnedError ||
    name === 'SessionAlreadyOwnedError'
  ) {
    return { kind: 'skipped_in_use', retryable: false, message, path: null }
  }
  if (
    error instanceof SessionFormatUnsupportedError ||
    name === 'SessionFormatUnsupportedError'
  ) {
    return {
      kind: 'unsupported',
      retryable: false,
      message,
      path: errorLocationPathOf(error),
    }
  }
  if (
    error instanceof SessionPersistenceCorruptionError ||
    name === 'SessionPersistenceCorruptionError'
  ) {
    return {
      kind: 'corrupt',
      retryable: false,
      message,
      path: errorLocationPathOf(error),
    }
  }
  if (
    error instanceof SessionPersistenceNotFoundError ||
    name === 'SessionPersistenceNotFoundError'
  ) {
    return { kind: 'not_found', retryable: false, message, path: null }
  }
  if (name === 'JsonlGenerationSourceChangedError') {
    return {
      kind: 'error',
      retryable: true,
      message,
      path: errorOwnPathOf(error),
    }
  }
  if (name === 'AbortError') {
    return { kind: 'aborted', retryable: false, message, path: null }
  }
  return {
    kind: 'error',
    retryable: false,
    message,
    path: errorLocationPathOf(error) ?? errorOwnPathOf(error),
  }
}
