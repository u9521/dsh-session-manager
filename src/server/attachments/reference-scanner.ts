/**
 * Conservative superset reference scanner for unreferenced attachment
 * cleanup. References are only collected from structured `attachmentId`
 * properties and from the inbox projection row; never from arbitrary text.
 */
import { readdir, readFile, stat } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { zstdDecompress } from 'node:zlib'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type { SessionHandle } from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-storage-domain'
import type { UnreadableSessionWarning } from '../../types.ts'
import { errorMessage } from '../errors.ts'

/** Exact content-addressed attachment id pattern. */
export const ATTACHMENT_ID_PATTERN = /^sha256:([0-9a-f]{64})$/

/** Conservative line-level fallback for damaged JSONL rows. */
export const FALLBACK_LINE_REGEX =
  /"attachmentId"\s*:\s*"(sha256:[0-9a-f]{64})"/g

const MAX_SCAN_DEPTH = 64
const SCAN_CONCURRENCY = 4

const zstdDecompressAsync = promisify(zstdDecompress) as (
  input: Buffer,
) => Promise<Buffer>

const SESSION_LOG_FILENAME = /^session.*\.jsonl(?:\.zstd)?$/

interface ReferenceCacheEntry {
  mtimeMs: number
  size: number
  ids: ReadonlySet<string>
}

interface FileScanEntry {
  path: string
  sessionId: string
}

export interface ScanReferencesOptions {
  signal?: AbortSignal
  extraSessionRoots?: readonly string[]
  onProgress?: (progress: { completed: number; total: number }) => void
}

export interface ScanReferencesResult {
  referencedIds: Set<string>
  scannedSessions: number
  unreadableSessions: UnreadableSessionWarning[]
}

function abortError(signal?: AbortSignal): Error {
  const reason: unknown = signal?.reason
  if (reason instanceof Error) return reason
  const error = new Error('Attachment reference scan cancelled')
  error.name = 'AbortError'
  return error
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted === true) throw abortError(signal)
}

function isSessionLogFilename(name: string): boolean {
  return SESSION_LOG_FILENAME.test(name)
}

type OptionalServiceName = 'sessions' | 'storageDomain'

function optionalService<K extends OptionalServiceName>(
  ctx: Context,
  name: K,
): Context[K] | undefined {
  const getter = (ctx as { get?: (name: string) => unknown }).get
  if (typeof getter === 'function') {
    try {
      const value = getter.call(ctx, name)
      if (value !== undefined) return value as Context[K]
    } catch {
      // Optional host service lookup; fall through to direct property access.
    }
  }
  try {
    return (ctx as unknown as Record<string, unknown>)[name] as
      Context[K] | undefined
  } catch {
    return undefined
  }
}

interface CollectState {
  seen: WeakSet<object>
}

function collectValue(
  value: unknown,
  out: Set<string>,
  depth: number,
  state: CollectState,
): void {
  if (depth > MAX_SCAN_DEPTH) return
  if (typeof value !== 'object' || value === null) return
  if (state.seen.has(value)) return
  state.seen.add(value)
  if (Array.isArray(value)) {
    for (const item of value) collectValue(item, out, depth + 1, state)
    return
  }
  for (const key of Object.keys(value)) {
    const child = (value as Record<string, unknown>)[key]
    if (
      key === 'attachmentId' &&
      typeof child === 'string' &&
      ATTACHMENT_ID_PATTERN.test(child)
    ) {
      out.add(child)
    }
    collectValue(child, out, depth + 1, state)
  }
}

/**
 * Recursively collect structured `attachmentId` values from any JSON value.
 * Only a property literally named `attachmentId` whose value matches
 * {@link ATTACHMENT_ID_PATTERN} is accepted; free-form text is ignored.
 * @param value - parsed JSON value, session event list, or projection state.
 * @param out - set receiving every referenced attachment id.
 */
export function collectAttachmentIdsFromValue(
  value: unknown,
  out: Set<string>,
): void {
  collectValue(value, out, 0, { seen: new WeakSet<object>() })
}

/**
 * Scan JSONL text line by line. Lines without the literal `attachmentId`
 * token are skipped; damaged lines fall back to the conservative regex.
 * @param text - plaintext JSONL content.
 * @param out - set receiving every referenced attachment id.
 */
export function collectAttachmentIdsFromJsonl(
  text: string,
  out: Set<string>,
): void {
  for (const line of text.split('\n')) {
    if (!line.includes('attachmentId')) continue
    let parsed: unknown
    let validJson = true
    try {
      parsed = JSON.parse(line)
    } catch {
      validJson = false
    }
    if (validJson) {
      collectAttachmentIdsFromValue(parsed, out)
      continue
    }
    FALLBACK_LINE_REGEX.lastIndex = 0
    for (;;) {
      const match = FALLBACK_LINE_REGEX.exec(line)
      if (match === null) break
      if (match[1] !== undefined) out.add(match[1])
    }
    FALLBACK_LINE_REGEX.lastIndex = 0
  }
}

/**
 * Cached attachment reference scanner for live and persisted sessions.
 */
export class AttachmentReferenceScanner {
  private readonly cache = new Map<string, ReferenceCacheEntry>()

  /**
   * Scan every live session, persisted session artifact, disk-fallback
   * session directory, and the projection cache inbox rows.
   * @param ctx - host context providing sessions and persistence services.
   * @param options - cancellation and additional session root directories.
   * @returns referenced ids, inspected session count, and unreadable logs.
   */
  async scanReferences(
    ctx: Context,
    options: ScanReferencesOptions = {},
  ): Promise<ScanReferencesResult> {
    const signal = options.signal
    throwIfAborted(signal)
    const referencedIds = new Set<string>()
    const unreadableSessions: UnreadableSessionWarning[] = []
    const scannedSessionKeys = new Set<string>()

    await this.scanLiveSessions(
      ctx,
      referencedIds,
      unreadableSessions,
      scannedSessionKeys,
      signal,
    )

    const snapshots = await ctx.sessionPersistence.list({ signal })
    throwIfAborted(signal)
    const files = new Map<string, FileScanEntry>()
    const knownDirs = new Map<string, string>()
    const roots = new Set<string>()
    const addFile = (path: string, sessionId: string): void => {
      const key = resolve(path)
      if (!files.has(key)) files.set(key, { path, sessionId })
    }

    for (const snapshot of snapshots) {
      throwIfAborted(signal)
      const id = String(snapshot.header.id)
      scannedSessionKeys.add(id)
      const location = snapshot.location
      if (location?.kind === 'jsonl') {
        const dir = dirname(location.path)
        knownDirs.set(resolve(dir), id)
        addFile(location.path, id)
        roots.add(resolve(dirname(dirname(dirname(location.path)))))
        await this.enumerateSessionDirectory(dir, id, addFile)
      } else {
        await this.scanNonJsonlSnapshot(
          ctx,
          snapshot.header.id,
          location?.path ?? null,
          referencedIds,
          unreadableSessions,
          signal,
        )
      }
    }

    for (const root of options.extraSessionRoots ?? []) {
      if (typeof root === 'string' && root.length > 0) roots.add(resolve(root))
    }
    for (const root of roots) {
      throwIfAborted(signal)
      await this.discoverSessionRoot(
        root,
        knownDirs,
        addFile,
        scannedSessionKeys,
      )
    }

    const entries = [...files.values()]
    let completedEntries = 0
    options.onProgress?.({ completed: 0, total: entries.length })
    let nextIndex = 0
    const worker = async (): Promise<void> => {
      for (;;) {
        throwIfAborted(signal)
        const index = nextIndex
        nextIndex += 1
        if (index >= entries.length) return
        const entry = entries[index]
        if (entry !== undefined) {
          await this.scanJsonlFile(
            entry,
            referencedIds,
            unreadableSessions,
            signal,
          )
          completedEntries += 1
          options.onProgress?.({
            completed: completedEntries,
            total: entries.length,
          })
        }
      }
    }
    const workerCount = Math.min(SCAN_CONCURRENCY, entries.length)
    const results = await Promise.allSettled(
      Array.from({ length: workerCount }, () => worker()),
    )
    const rejected = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    )
    if (rejected !== undefined) throw rejected.reason

    const scannedPaths = new Set<string>()
    for (const entry of entries) scannedPaths.add(entry.path)
    for (const cachedPath of [...this.cache.keys()]) {
      // Drop cache entries for files no longer enumerated so deleted logs do
      // not pin memory forever.
      if (!scannedPaths.has(cachedPath)) this.cache.delete(cachedPath)
    }

    this.scanProjectionCache(ctx, referencedIds, signal)
    throwIfAborted(signal)

    unreadableSessions.sort((a, b) => {
      if (a.sessionId !== b.sessionId) return a.sessionId < b.sessionId ? -1 : 1
      const aPath = a.path ?? ''
      const bPath = b.path ?? ''
      if (aPath !== bPath) return aPath < bPath ? -1 : 1
      return a.message < b.message ? -1 : a.message > b.message ? 1 : 0
    })
    return {
      referencedIds,
      scannedSessions: scannedSessionKeys.size,
      unreadableSessions,
    }
  }

  private async scanLiveSessions(
    ctx: Context,
    referencedIds: Set<string>,
    unreadableSessions: UnreadableSessionWarning[],
    scannedSessionKeys: Set<string>,
    signal?: AbortSignal,
  ): Promise<void> {
    const sessions = optionalService(ctx, 'sessions')
    const listFn = (sessions as { list?: unknown } | undefined)?.list
    let liveSessions: Session[] = []
    if (typeof listFn === 'function') {
      try {
        const listed = (listFn as () => unknown).call(sessions)
        if (Array.isArray(listed)) liveSessions = listed as Session[]
      } catch (error) {
        if (signal?.aborted === true) throw abortError(signal)
        unreadableSessions.push({
          sessionId: 'sessions',
          path: null,
          message: errorMessage(error),
        })
        return
      }
    }
    for (const session of liveSessions) {
      throwIfAborted(signal)
      const id = String((session as { id?: unknown }).id ?? '')
      scannedSessionKeys.add(id)
      const readEvents = (session as { readEvents?: unknown }).readEvents
      if (typeof readEvents !== 'function') continue
      try {
        const events = await (readEvents as () => Promise<unknown>).call(
          session,
        )
        collectAttachmentIdsFromValue(events, referencedIds)
      } catch (error) {
        if (signal?.aborted === true) throw abortError(signal)
        unreadableSessions.push({
          sessionId: id,
          path: null,
          message: errorMessage(error),
        })
      }
    }
  }

  private async scanNonJsonlSnapshot(
    ctx: Context,
    id: string,
    path: string | null,
    referencedIds: Set<string>,
    unreadableSessions: UnreadableSessionWarning[],
    signal?: AbortSignal,
  ): Promise<void> {
    let handle: SessionHandle | undefined
    try {
      handle = await ctx.sessionPersistence.open(SessionId(id), 'read', {
        signal,
      })
      const result = await handle.read(0)
      collectAttachmentIdsFromValue(result.events, referencedIds)
    } catch (error) {
      if (signal?.aborted === true) throw abortError(signal)
      unreadableSessions.push({
        sessionId: id,
        path,
        message: errorMessage(error),
      })
    } finally {
      if (handle !== undefined) {
        try {
          await handle.close()
        } catch {
          // Best-effort close; the read result or error is already captured.
        }
      }
    }
  }

  private async enumerateSessionDirectory(
    dir: string,
    sessionId: string,
    addFile: (path: string, sessionId: string) => void,
  ): Promise<void> {
    let entries: Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      // Session directory may have disappeared; treat as no logs.
      return
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue
      if (!isSessionLogFilename(entry.name)) continue
      addFile(join(dir, entry.name), sessionId)
    }
  }

  private async discoverSessionRoot(
    root: string,
    knownDirs: ReadonlyMap<string, string>,
    addFile: (path: string, sessionId: string) => void,
    scannedSessionKeys: Set<string>,
  ): Promise<void> {
    let projects: Dirent[]
    try {
      projects = await readdir(root, { withFileTypes: true })
    } catch {
      // Root may be missing or unreadable; skip it.
      return
    }
    for (const project of projects) {
      if (!project.isDirectory()) continue
      const projectPath = join(root, project.name)
      let sessionDirs: Dirent[]
      try {
        sessionDirs = await readdir(projectPath, { withFileTypes: true })
      } catch {
        // Project directory may have disappeared; skip it.
        continue
      }
      for (const sessionEntry of sessionDirs) {
        if (!sessionEntry.isDirectory()) continue
        const dirPath = join(projectPath, sessionEntry.name)
        let entries: Dirent[]
        try {
          entries = await readdir(dirPath, { withFileTypes: true })
        } catch {
          // Session directory may have disappeared; skip it.
          continue
        }
        const logPaths: string[] = []
        for (const entry of entries) {
          if (!entry.isFile()) continue
          if (!isSessionLogFilename(entry.name)) continue
          logPaths.push(join(dirPath, entry.name))
        }
        if (logPaths.length === 0) continue
        const dirKey = resolve(dirPath)
        const knownId = knownDirs.get(dirKey)
        const fallbackId = basename(dirPath)
        if (knownId === undefined) scannedSessionKeys.add(fallbackId)
        for (const logPath of logPaths) addFile(logPath, knownId ?? fallbackId)
      }
    }
  }

  private async scanJsonlFile(
    entry: FileScanEntry,
    referencedIds: Set<string>,
    unreadableSessions: UnreadableSessionWarning[],
    signal?: AbortSignal,
  ): Promise<void> {
    const path = entry.path
    try {
      const info = await stat(path)
      const cached = this.cache.get(path)
      let ids: ReadonlySet<string>
      if (
        cached !== undefined &&
        cached.mtimeMs === info.mtimeMs &&
        cached.size === info.size
      ) {
        ids = cached.ids
      } else {
        const fresh = new Set<string>()
        if (path.endsWith('.zstd')) {
          const compressed =
            signal === undefined
              ? await readFile(path)
              : await readFile(path, { signal })
          const decompressed = await zstdDecompressAsync(compressed)
          collectAttachmentIdsFromJsonl(decompressed.toString('utf8'), fresh)
        } else {
          const text =
            signal === undefined
              ? await readFile(path, 'utf8')
              : await readFile(path, { encoding: 'utf8', signal })
          collectAttachmentIdsFromJsonl(text, fresh)
        }
        ids = fresh
        this.cache.set(path, {
          mtimeMs: info.mtimeMs,
          size: info.size,
          ids: fresh,
        })
      }
      for (const id of ids) referencedIds.add(id)
    } catch (error) {
      if (signal?.aborted === true) throw abortError(signal)
      this.cache.delete(path)
      unreadableSessions.push({
        sessionId: entry.sessionId,
        path,
        message: errorMessage(error),
      })
    }
  }

  private scanProjectionCache(
    ctx: Context,
    referencedIds: Set<string>,
    signal?: AbortSignal,
  ): void {
    const storageDomain = optionalService(ctx, 'storageDomain')
    if (storageDomain === undefined) return
    try {
      const getDomain = (storageDomain as { get?: unknown }).get
      if (typeof getDomain !== 'function') return
      const domain = (getDomain as (name: string) => unknown).call(
        storageDomain,
        'session_projcache',
      )
      if (typeof domain !== 'object' || domain === null) return
      const tableFn = (domain as { table?: unknown }).table
      if (typeof tableFn !== 'function') return
      const table = (tableFn as (name: string) => unknown).call(
        domain,
        'sessions',
      )
      if (typeof table !== 'object' || table === null) return
      const entriesFn = (table as { entries?: unknown }).entries
      if (typeof entriesFn !== 'function') return
      const iterator = (entriesFn as () => unknown).call(table)
      if (
        typeof iterator !== 'object' ||
        iterator === null ||
        typeof (iterator as { [Symbol.iterator]?: unknown })[
          Symbol.iterator
        ] !== 'function'
      ) {
        return
      }
      for (const pair of iterator as Iterable<unknown>) {
        throwIfAborted(signal)
        if (!Array.isArray(pair)) continue
        const value: unknown = pair[1]
        if (typeof value !== 'object' || value === null) continue
        const rows = (value as { rows?: unknown }).rows
        if (typeof rows !== 'object' || rows === null) continue
        const inbox = (rows as { inbox?: unknown }).inbox
        if (typeof inbox !== 'object' || inbox === null) continue
        const val = (inbox as { val?: unknown }).val
        if (val === undefined) continue
        collectAttachmentIdsFromValue(val, referencedIds)
      }
    } catch {
      if (signal?.aborted === true) throw abortError(signal)
      // The projection cache is supplementary; an unavailable cache must not
      // fail the scan.
    }
  }
}
