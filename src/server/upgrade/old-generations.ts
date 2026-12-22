/**
 * Legacy generation-file scan and safe cleanup beside current JSONL artifacts.
 */
import { lstat, readdir, stat, unlink } from 'node:fs/promises'
import type { Dirent, Stats } from 'node:fs'
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionPersistenceSnapshot } from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {
  CleanOldGenerationsRequest,
  OldGenerationCleanResult,
  OldGenerationFile,
  OldGenerationScanResult,
  OldGenerationSessionItem,
  OldGenerationSkipReason,
  StartBackgroundTaskResult,
} from '../../types.ts'
import {
  CURRENT_FORMAT_VERSION,
  classifyUpgradeError,
  inferCompressionFromLogPath,
  parseGenerationFilename,
  type LogCompression,
} from '../../shared/format.ts'
import { UnsupportedBackendError, errorMessage } from '../errors.ts'
import type { PluginTaskHub, TaskProgressPatch } from '../core/task-hub.ts'
import {
  detectBackend,
  isSessionLive,
  isSessionRunning,
  readArchivedSessionIds,
  readSessionTitle,
} from './metadata.ts'

function isErrnoCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === code
  )
}

function isDirectChildOfDirectory(dir: string, path: string): boolean {
  const resolvedDir = resolve(dir)
  const resolvedPath = resolve(path)
  if (dirname(resolvedPath) !== resolvedDir) return false
  const rel = relative(resolvedDir, resolvedPath)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function abortError(signal?: AbortSignal): Error {
  const reason: unknown = signal?.reason
  if (reason instanceof Error) return reason
  const error = new Error('Old-generation cleanup cancelled')
  error.name = 'AbortError'
  return error
}

function normalizeRequestedIds(
  sessionIds: readonly string[] | undefined,
): string[] | null {
  if (sessionIds === undefined || sessionIds.length === 0) return null
  const seen = new Set<string>()
  const result: string[] = []
  for (const id of sessionIds) {
    if (seen.has(id)) continue
    seen.add(id)
    result.push(id)
  }
  return result
}

export interface OldGenerationServiceOptions {
  /** Optional unified task hub for lock coordination and progress tracking. */
  taskHub?: PluginTaskHub
}

/**
 * Scan and clean legacy generation files for the JSONL backend.
 *
 * Only sessions already at the current format are considered, and every unlink
 * re-validates that the path is a direct, regular, older-generation child of
 * the session directory (never `session.lock` or the canonical artifact).
 */
export class OldGenerationService {
  private readonly ctx: Context
  private readonly options: OldGenerationServiceOptions
  private lastScan: OldGenerationScanResult | null = null

  constructor(ctx: Context, options: OldGenerationServiceOptions = {}) {
    this.ctx = ctx
    this.options = options
  }

  /** Return the cached old-generation scan result, when available. */
  getCachedScan(): OldGenerationScanResult | null {
    if (this.lastScan === null) return null
    return { ...this.lastScan, fromCache: true }
  }

  /** Clear the cached old-generation scan result. */
  invalidateScanCache(): void {
    this.lastScan = null
  }

  /** Schedule a deduplicated background old-generation scan through `PluginTaskHub`. */
  startBackgroundScan(
    taskHub: PluginTaskHub,
    options: { force?: boolean } = {},
  ): StartBackgroundTaskResult {
    if (options.force === true) this.invalidateScanCache()
    const handle = taskHub.submit<OldGenerationScanResult>({
      domain: 'oldGenerations',
      kind: 'oldgen_scan',
      title: 'Scan old session generations',
      cancellable: true,
      indeterminate: true,
      locks: [{ resource: 'fs:sessions', mode: 'read' }],
      dedupeKey: 'oldgen:scan',
      run: (taskCtx) =>
        this.scanOldGenerations(taskCtx.signal, (patch) =>
          taskCtx.updateProgress(patch),
        ),
      onSummary: (result) => ({
        totalFiles: result.totalFiles,
        reclaimableBytes: result.totalBytes,
        sessionCount: result.sessions.length,
      }),
    })
    // Background scan failures are reported through the task hub, not here.
    handle.promise.catch(() => {})
    return { task: handle.task, reused: handle.reused }
  }

  /** Scan every current JSONL session directory for older generation files. */
  async scanOldGenerations(
    signal?: AbortSignal,
    onProgress?: (progress: TaskProgressPatch) => void,
  ): Promise<OldGenerationScanResult> {
    signal?.throwIfAborted()
    onProgress?.({
      stage: 'listing',
      completed: 0,
      total: 0,
      indeterminate: true,
    })
    const snapshots = await this.ctx.sessionPersistence.list({ signal })
    const result = await this.scanFromSnapshots(snapshots, signal, onProgress)
    this.lastScan = result
    return result
  }

  /**
   * Remove legacy generation files for the requested sessions (or every
   * session that currently has any).
   *
   * Each target is re-`stat`ed before any unlink to prove its canonical
   * artifact is still the current v4 generation; only canonical, older,
   * same-compression regular files directly inside that session directory are
   * ever removed.
   */
  async cleanOldGenerations(
    request: CleanOldGenerationsRequest = {},
    signal?: AbortSignal,
    taskHubOverride?: PluginTaskHub,
  ): Promise<OldGenerationCleanResult> {
    const hub = taskHubOverride ?? this.options.taskHub
    if (hub === undefined) {
      const result = await this.runClean(request, signal)
      this.invalidateScanCache()
      return result
    }
    const requested = normalizeRequestedIds(request.sessionIds)
    const handle = hub.submit<OldGenerationCleanResult>({
      domain: 'oldGenerations',
      kind: 'oldgen_clean',
      title: 'Clean old session generations',
      total: requested?.length ?? 0,
      indeterminate: requested === null,
      cancellable: true,
      locks: [{ resource: 'fs:sessions', mode: 'write' }],
      run: (taskCtx) =>
        this.runClean(request, taskCtx.signal, (patch) =>
          taskCtx.updateProgress(patch),
        ),
      onSummary: (result) => ({
        deletedFiles: result.deletedFiles,
        freedBytes: result.freedBytes,
        cleanedCount: result.cleanedSessionIds.length,
        errorCount: result.errors.length,
      }),
    })
    const onAbort = (): void => {
      // Task may already be settled; cancellation is best-effort.
      void hub.cancelTask(handle.task.taskId).catch(() => {})
    }
    if (signal?.aborted === true) {
      onAbort()
    } else {
      signal?.addEventListener('abort', onAbort, { once: true })
    }
    try {
      const result = await handle.promise
      this.invalidateScanCache()
      return result
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }

  private async runClean(
    request: CleanOldGenerationsRequest,
    signal?: AbortSignal,
    onProgress?: (progress: TaskProgressPatch) => void,
  ): Promise<OldGenerationCleanResult> {
    signal?.throwIfAborted()
    onProgress?.({
      stage: 'listing',
      completed: 0,
      total: 0,
      indeterminate: true,
    })
    const snapshots = await this.ctx.sessionPersistence.list({ signal })
    const { backend } = detectBackend(snapshots)
    if (backend !== 'jsonl') {
      throw new UnsupportedBackendError(
        'Old-generation cleanup is only supported on the JSONL persistence backend.',
      )
    }
    const requested = normalizeRequestedIds(request.sessionIds)
    let targets: string[]
    if (requested !== null) {
      targets = requested
    } else {
      const scan = await this.scanFromSnapshots(snapshots, signal)
      targets = scan.sessions.map((session) => session.sessionId)
    }
    const result: OldGenerationCleanResult = {
      deletedFiles: 0,
      freedBytes: 0,
      skipped: [],
      errors: [],
      cleanedSessionIds: [],
    }
    onProgress?.({
      stage: 'deleting',
      completed: 0,
      total: targets.length,
      indeterminate: targets.length === 0,
    })
    let processed = 0
    for (const id of targets) {
      if (signal?.aborted) throw abortError(signal)
      await this.cleanOne(id, result, signal)
      processed += 1
      onProgress?.({
        stage: 'deleting',
        scopeLabel: id,
        completed: processed,
        total: targets.length,
        indeterminate: false,
        failedCount: result.errors.length,
      })
    }
    return result
  }

  private async scanFromSnapshots(
    snapshots: readonly SessionPersistenceSnapshot[],
    signal?: AbortSignal,
    onProgress?: (progress: TaskProgressPatch) => void,
  ): Promise<OldGenerationScanResult> {
    const { backend } = detectBackend(snapshots)
    const scannedAt = Date.now()
    if (backend !== 'jsonl') {
      return { backend, sessions: [], totalFiles: 0, totalBytes: 0, scannedAt }
    }
    const archivedIds = readArchivedSessionIds(this.ctx)
    const sessions: OldGenerationSessionItem[] = []
    onProgress?.({
      stage: 'scanning',
      completed: 0,
      total: snapshots.length,
      indeterminate: snapshots.length === 0,
    })
    let scanned = 0
    for (const snapshot of snapshots) {
      if (signal?.aborted) throw abortError(signal)
      const item = await this.inspectSnapshot(snapshot, archivedIds)
      if (item !== null) sessions.push(item)
      scanned += 1
      onProgress?.({
        stage: 'scanning',
        completed: scanned,
        total: snapshots.length,
        indeterminate: false,
      })
    }
    sessions.sort((a, b) =>
      a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0,
    )
    let totalFiles = 0
    let totalBytes = 0
    for (const session of sessions) {
      totalFiles += session.fileCount
      totalBytes += session.totalBytes
    }
    return { backend, sessions, totalFiles, totalBytes, scannedAt }
  }

  private async inspectSnapshot(
    snapshot: SessionPersistenceSnapshot,
    archivedIds: ReadonlySet<string>,
  ): Promise<OldGenerationSessionItem | null> {
    if (snapshot.formatStatus !== 'current') return null
    const location = snapshot.location
    if (location?.kind !== 'jsonl') return null
    const compression = inferCompressionFromLogPath(location.path)
    if (compression === undefined) return null
    const currentVersion = parseGenerationFilename(
      basename(location.path),
      compression,
    )
    if (currentVersion !== CURRENT_FORMAT_VERSION) return null
    const files = await this.readOldGenerationFiles(
      location.path,
      compression,
      currentVersion,
    )
    if (files.length === 0) return null
    const id = String(snapshot.header.id)
    const totalBytes = files.reduce((sum, file) => sum + file.sizeBytes, 0)
    return {
      sessionId: id,
      title: readSessionTitle(this.ctx, snapshot.header),
      cwd: snapshot.header.cwd ?? null,
      archived: archivedIds.has(id),
      currentVersion,
      currentPath: location.path,
      files,
      fileCount: files.length,
      totalBytes,
    }
  }

  private async readOldGenerationFiles(
    currentPath: string,
    compression: LogCompression,
    currentVersion: number,
  ): Promise<OldGenerationFile[]> {
    const dir = dirname(currentPath)
    let entries: Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      // Session directory may be gone; treat as no legacy files.
      return []
    }
    const files: OldGenerationFile[] = []
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const version = parseGenerationFilename(entry.name, compression)
      if (version === undefined) continue
      if (version >= CURRENT_FORMAT_VERSION) continue
      if (version >= currentVersion) continue
      if (entry.name === 'session.lock') continue
      const path = join(dir, entry.name)
      if (!isDirectChildOfDirectory(dir, path)) continue
      if (resolve(path) === resolve(currentPath)) continue
      let info: Stats
      try {
        info = await stat(path)
      } catch {
        // Entry vanished between readdir and stat; skip it.
        continue
      }
      if (!info.isFile()) continue
      files.push({
        name: entry.name,
        path,
        version,
        sizeBytes: info.size,
      })
    }
    files.sort(
      (a, b) =>
        a.version - b.version ||
        (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
    )
    return files
  }

  private async cleanOne(
    id: string,
    result: OldGenerationCleanResult,
    signal?: AbortSignal,
  ): Promise<void> {
    const live = isSessionLive(this.ctx, id)
    const running = live ? false : isSessionRunning(this.ctx, id)
    if (live || running) {
      result.skipped.push({
        sessionId: id,
        path: null,
        reason: 'in_use',
        message: running
          ? 'Session is currently running; old generations were left untouched.'
          : 'Session is currently live in the host process; old generations were left untouched.',
      })
      return
    }

    let snapshot: SessionPersistenceSnapshot | undefined
    try {
      snapshot = await this.ctx.sessionPersistence.stat(SessionId(id), {
        signal,
      })
    } catch (error) {
      if (signal?.aborted) throw abortError(signal)
      const classified = classifyUpgradeError(error)
      if (classified.kind === 'aborted') throw abortError(signal)
      if (classified.kind === 'corrupt') {
        this.pushSkip(
          result,
          id,
          classified.path,
          'corrupt',
          classified.message,
        )
        return
      }
      if (classified.kind === 'not_found') {
        this.pushSkip(result, id, null, 'not_found', classified.message)
        return
      }
      if (classified.kind === 'unsupported') {
        this.pushSkip(
          result,
          id,
          classified.path,
          'not_current',
          classified.message,
        )
        return
      }
      result.errors.push({
        sessionId: id,
        path: classified.path,
        message: classified.message,
      })
      return
    }
    if (snapshot === undefined) {
      this.pushSkip(result, id, null, 'not_found', `session "${id}" not found`)
      return
    }
    const location = snapshot.location
    if (snapshot.formatStatus !== 'current' || location?.kind !== 'jsonl') {
      this.pushSkip(
        result,
        id,
        location?.path ?? null,
        'not_current',
        `Session is not at the current format (formatStatus=${snapshot.formatStatus ?? 'unknown'}, locationKind=${location?.kind ?? 'none'}).`,
      )
      return
    }
    const compression = inferCompressionFromLogPath(location.path)
    if (compression === undefined) {
      this.pushSkip(
        result,
        id,
        location.path,
        'not_current',
        'Current artifact path has an unrecognized JSONL encoding.',
      )
      return
    }
    const currentVersion = parseGenerationFilename(
      basename(location.path),
      compression,
    )
    if (currentVersion !== CURRENT_FORMAT_VERSION) {
      this.pushSkip(
        result,
        id,
        location.path,
        'not_current',
        `Current artifact is not a v${CURRENT_FORMAT_VERSION} generation.`,
      )
      return
    }
    const files = await this.readOldGenerationFiles(
      location.path,
      compression,
      currentVersion,
    )
    if (files.length === 0) {
      this.pushSkip(
        result,
        id,
        location.path,
        'nothing_to_clean',
        'No legacy generation files were found.',
      )
      return
    }
    const dir = dirname(location.path)
    let deletedForSession = false
    for (const file of files) {
      if (signal?.aborted) throw abortError(signal)
      if (!isDirectChildOfDirectory(dir, file.path)) continue
      if (resolve(file.path) === resolve(location.path)) continue
      if (basename(file.path) === 'session.lock') continue
      const version = parseGenerationFilename(basename(file.path), compression)
      if (
        version === undefined ||
        version >= CURRENT_FORMAT_VERSION ||
        version >= currentVersion
      ) {
        continue
      }
      try {
        const info = await lstat(file.path)
        if (!info.isFile()) continue
        await unlink(file.path)
        result.deletedFiles += 1
        result.freedBytes += info.size
        deletedForSession = true
      } catch (error) {
        // Another cleanup removed the file first; treat as done.
        if (isErrnoCode(error, 'ENOENT')) continue
        result.errors.push({
          sessionId: id,
          path: file.path,
          message: errorMessage(error),
        })
      }
    }
    if (deletedForSession) result.cleanedSessionIds.push(id)
  }

  private pushSkip(
    result: OldGenerationCleanResult,
    sessionId: string,
    path: string | null,
    reason: OldGenerationSkipReason,
    message: string,
  ): void {
    result.skipped.push({ sessionId, path, reason, message })
  }
}
