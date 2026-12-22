/**
 * Local content-addressed attachment scanning, image preview, and manual
 * safe cleanup. Cleanup is deliberately conservative: references are
 * re-scanned right before deletion, running agents block the operation,
 * unreadable session logs require explicit acknowledgment, and recent
 * objects stay protected by a grace period.
 */
import {
  chmod,
  lstat,
  readdir,
  readFile,
  rmdir,
  unlink,
} from 'node:fs/promises'
import type { Dirent, Stats } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-attachment'
import type {
  AttachmentCleanError,
  AttachmentCleanResult,
  AttachmentKind,
  AttachmentScanResult,
  AttachmentSkip,
  CleanAttachmentsRequest,
  StartBackgroundTaskResult,
  StopGateBlocker,
  UnreferencedAttachmentItem,
} from '../../types.ts'
import {
  AttachmentCleanupInProgressError,
  AttachmentNotFoundError,
  SessionActiveError,
  SessionManagerError,
  UnreadableSessionsError,
  UnsupportedBackendError,
  errorMessage,
} from '../errors.ts'
import type { PluginTaskHub, TaskProgressPatch } from '../core/task-hub.ts'
import { probeImageBuffer, probeImageFile } from './image-probe.ts'
import {
  ATTACHMENT_ID_PATTERN,
  AttachmentReferenceScanner,
} from './reference-scanner.ts'

/** Default protection window for freshly written unreferenced objects. */
export const DEFAULT_GRACE_MINUTES = 60

/** Maximum configurable grace period (30 days). */
export const MAX_GRACE_MINUTES = 43200

const HEX2 = /^[0-9a-f]{2}$/
const HEX64 = /^[0-9a-f]{64}$/

const UNSUPPORTED_REASON =
  'The local content-addressed attachment store is not available in this host.'

export interface AttachmentCleanupServiceOptions {
  /** Explicit local attachment root (tests / custom deployments). */
  rootOverride?: string
  /** Additional session roots for disk-fallback reference discovery. */
  extraSessionRoots?: readonly string[]
  /** Clock override for deterministic grace-period checks. */
  now?: () => number
  /** Optional unified task hub for lock coordination and progress tracking. */
  taskHub?: PluginTaskHub
}

interface CachedAttachmentScan {
  result: AttachmentScanResult
  graceMinutes: number
  scannedAt: number
}

interface StoredAttachment {
  attachmentId: string
  kind: AttachmentKind
  sizeBytes: number
  modifiedAt: number
  path: string
  fileNames: string[]
  aliasPaths: string[]
}

interface AliasGroup {
  names: string[]
  paths: string[]
  mtimes: number[]
  sizes: number[]
}

interface ExistingFile {
  path: string
  sizeBytes: number
  mtimeMs: number
  inoKey: string
}

interface ExistingCollection {
  files: ExistingFile[]
  errors: Array<{ path: string; message: string }>
}

function abortError(signal?: AbortSignal): Error {
  const reason: unknown = signal?.reason
  if (reason instanceof Error) return reason
  const error = new Error('Attachment operation cancelled')
  error.name = 'AbortError'
  return error
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted === true) throw abortError(signal)
}

function isErrnoCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === code
  )
}

function optionalService(ctx: Context, name: string): unknown {
  const getter = (ctx as { get?: (name: string) => unknown }).get
  if (typeof getter === 'function') {
    try {
      const value = getter.call(ctx, name)
      if (value !== undefined) return value
    } catch {
      // Optional host service lookup; fall through to direct property access.
    }
  }
  try {
    return (ctx as unknown as Record<string, unknown>)[name]
  } catch {
    return undefined
  }
}

function isSafeLeafName(name: string): boolean {
  return (
    name.length > 0 &&
    name !== '.' &&
    name !== '..' &&
    !name.includes('/') &&
    !name.includes('\u0000')
  )
}

async function lstatOrNull(path: string): Promise<Stats | null> {
  try {
    return await lstat(path)
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT') || isErrnoCode(error, 'ENOTDIR')) {
      return null
    }
    throw error
  }
}

async function readRealDirectoryEntries(
  dirPath: string,
): Promise<Dirent[] | null> {
  const info = await lstatOrNull(dirPath)
  if (info === null || !info.isDirectory() || info.isSymbolicLink()) {
    return null
  }
  try {
    return await readdir(dirPath, { withFileTypes: true })
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT') || isErrnoCode(error, 'ENOTDIR')) {
      return null
    }
    throw error
  }
}

function inodeKey(info: Stats, fallbackPath: string): string {
  return info.ino !== 0 ? `${info.dev}:${info.ino}` : fallbackPath
}

/**
 * Normalize an optional grace-period value in minutes.
 * @param value - caller-supplied value; undefined selects the 60 minute default.
 * @returns a finite non-negative number clamped to the 30 day maximum.
 */
export function normalizeGraceMinutes(value: unknown): number {
  if (value === undefined) return DEFAULT_GRACE_MINUTES
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new SessionManagerError(
      'invalid_request',
      'graceMinutes must be a non-negative finite number.',
    )
  }
  return Math.min(Math.max(0, value), MAX_GRACE_MINUTES)
}

function normalizeAttachmentIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new SessionManagerError(
      'invalid_request',
      'attachmentIds must be a non-empty array of non-empty strings.',
    )
  }
  const seen = new Set<string>()
  const ids: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new SessionManagerError(
        'invalid_request',
        'attachmentIds must be a non-empty array of non-empty strings.',
      )
    }
    if (seen.has(item)) continue
    seen.add(item)
    ids.push(item)
  }
  return ids
}

function compareAttachmentItems(
  a: UnreferencedAttachmentItem,
  b: UnreferencedAttachmentItem,
): number {
  if (a.sizeBytes !== b.sizeBytes) return b.sizeBytes - a.sizeBytes
  if (a.modifiedAt !== b.modifiedAt) return b.modifiedAt - a.modifiedAt
  return a.attachmentId < b.attachmentId
    ? -1
    : a.attachmentId > b.attachmentId
      ? 1
      : 0
}

function sumBytes(items: readonly UnreferencedAttachmentItem[]): number {
  let total = 0
  for (const item of items) total += item.sizeBytes
  return total
}

async function removeEmptyDirectories(
  root: string,
  hash: string,
): Promise<void> {
  const sub = hash.slice(0, 2)
  const dirs = [
    join(root, 'files', sub, hash),
    join(root, 'files', sub),
    join(root, 'file-objects', sub),
    join(root, 'objects', sub),
  ]
  for (const dir of dirs) {
    try {
      await rmdir(dir)
    } catch {
      // Best-effort pruning; non-empty or raced directories are left intact.
    }
  }
}

/**
 * Scan, preview, and safely clean unreferenced local attachments.
 *
 * Cleanup is intentionally conservative: running agents block the operation,
 * references are re-scanned immediately before deletion, unreadable session
 * logs require explicit opt-in, and objects modified within the grace period
 * are skipped. A per-instance `cleaning` flag and the hub's
 * `fs:attachments` write lock serialize destructive runs.
 */
export class AttachmentCleanupService {
  private readonly ctx: Context
  private readonly options: AttachmentCleanupServiceOptions
  private readonly scanner = new AttachmentReferenceScanner()
  private cleaning = false
  private lastScan: CachedAttachmentScan | null = null

  constructor(ctx: Context, options: AttachmentCleanupServiceOptions = {}) {
    this.ctx = ctx
    this.options = options
  }

  /** Return the cached scan result if available and matching `graceMinutes`. */
  getCachedScan(graceMinutes?: number): AttachmentScanResult | null {
    if (this.lastScan === null) return null
    if (graceMinutes !== undefined) {
      const normalized = normalizeGraceMinutes(graceMinutes)
      if (normalized !== this.lastScan.graceMinutes) return null
    }
    return {
      ...this.lastScan.result,
      fromCache: true,
    }
  }

  /** Clear the cached attachment scan result. */
  invalidateScanCache(): void {
    this.lastScan = null
  }

  /** Schedule a deduplicated background attachment scan through `PluginTaskHub`. */
  startBackgroundScan(
    taskHub: PluginTaskHub,
    options: { graceMinutes?: number; force?: boolean } = {},
  ): StartBackgroundTaskResult {
    const graceMinutes = normalizeGraceMinutes(options.graceMinutes)
    if (options.force === true) this.invalidateScanCache()
    const handle = taskHub.submit<AttachmentScanResult>({
      domain: 'attachments',
      kind: 'attachments_scan',
      title: 'Scan unreferenced attachments',
      cancellable: true,
      indeterminate: true,
      locks: [
        { resource: 'fs:attachments', mode: 'read' },
        { resource: 'fs:sessions', mode: 'read' },
      ],
      dedupeKey: 'attachments:scan',
      run: (taskCtx) =>
        this.scanAttachments({
          graceMinutes,
          signal: taskCtx.signal,
          onProgress: (patch) => taskCtx.updateProgress(patch),
        }),
      onSummary: (result) => ({
        unreferencedCount: result.unreferencedCount,
        reclaimableBytes: result.unreferencedBytes,
        protectedRecentCount: result.protectedRecentCount,
        totalObjects: result.totalObjects,
      }),
    })
    // Background scan failures are reported through the task hub, not here.
    handle.promise.catch(() => {})
    return { task: handle.task, reused: handle.reused }
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  /** Resolve the local content-addressed attachment root, when available. */
  resolveAttachmentRoot(): string | null {
    const override = this.options.rootOverride
    if (typeof override === 'string' && override.trim().length > 0) {
      return override
    }
    const attachments = optionalService(this.ctx, 'attachments')
    if (typeof attachments !== 'object' || attachments === null) return null
    const root = (attachments as { root?: unknown }).root
    if (typeof root === 'string' && root.trim().length > 0) return root
    return null
  }

  /** Whether this host exposes a local attachment store this service can manage. */
  isSupported(): boolean {
    return this.resolveAttachmentRoot() !== null
  }

  private listRunningAgents(): Array<{
    id?: unknown
    session?: { id?: unknown }
  }> {
    const agents = optionalService(this.ctx, 'agents')
    if (typeof agents !== 'object' || agents === null) return []
    const listFn = (agents as { list?: unknown }).list
    if (typeof listFn !== 'function') return []
    let listed: unknown
    try {
      listed = (listFn as () => unknown).call(agents)
    } catch {
      // Optional agent registry failed; continue without running-agent blockers.
      return []
    }
    if (!Array.isArray(listed)) return []
    const running: Array<{ id?: unknown; session?: { id?: unknown } }> = []
    for (const agent of listed) {
      if (typeof agent !== 'object' || agent === null) continue
      if ((agent as { status?: unknown }).status !== 'running') continue
      running.push(agent as { id?: unknown; session?: { id?: unknown } })
    }
    return running
  }

  private assertNoRunningAgents(): void {
    const running = this.listRunningAgents()
    if (running.length === 0) return
    const blockers: StopGateBlocker[] = running.map((agent) => {
      const id = String(agent.id ?? agent.session?.id ?? '')
      return {
        sessionId: id,
        sessionTitle: null,
        kind: 'agent_running',
        detail: `Session "${id}" has an agent that is currently running; wait for it to stop before cleaning attachments.`,
      }
    })
    throw new SessionActiveError(blockers)
  }

  /**
   * Scan local attachment objects and classify them by reference and age.
   * @param options - grace period and cancellation signal.
   * @returns the scan result, or an unsupported result when no local store exists.
   */
  async scanAttachments(
    options: {
      graceMinutes?: number
      signal?: AbortSignal
      onProgress?: (progress: TaskProgressPatch) => void
    } = {},
  ): Promise<AttachmentScanResult> {
    const gracePeriodMinutes = normalizeGraceMinutes(options.graceMinutes)
    const startedAt = this.now()
    throwIfAborted(options.signal)
    const root = this.resolveAttachmentRoot()
    const runningSessionCount = this.listRunningAgents().length
    if (root === null) {
      const finishedAt = this.now()
      const unsupported: AttachmentScanResult = {
        supported: false,
        unsupportedReason: UNSUPPORTED_REASON,
        rootPath: null,
        gracePeriodMinutes,
        totalObjects: 0,
        totalBytes: 0,
        referencedCount: 0,
        unreferenced: [],
        protectedRecent: [],
        unreferencedCount: 0,
        unreferencedBytes: 0,
        protectedRecentCount: 0,
        protectedRecentBytes: 0,
        scannedSessions: 0,
        runningSessionCount,
        unreadableSessions: [],
        durationMs: Math.max(0, finishedAt - startedAt),
        scannedAt: finishedAt,
      }
      this.lastScan = {
        result: unsupported,
        graceMinutes: gracePeriodMinutes,
        scannedAt: finishedAt,
      }
      return unsupported
    }
    let items: StoredAttachment[]
    let refs: Awaited<ReturnType<AttachmentReferenceScanner['scanReferences']>>
    if (options.onProgress !== undefined) {
      options.onProgress({
        stage: 'enumerating',
        completed: 0,
        total: 0,
        indeterminate: true,
      })
      items = await this.enumerateAttachments(root, options.signal)
      throwIfAborted(options.signal)
      options.onProgress({
        stage: 'scanning_refs',
        completed: 0,
        total: 0,
        indeterminate: true,
      })
      refs = await this.scanner.scanReferences(this.ctx, {
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(this.options.extraSessionRoots === undefined
          ? {}
          : { extraSessionRoots: this.options.extraSessionRoots }),
        onProgress: ({ completed, total }) => {
          options.onProgress?.({
            stage: 'scanning_refs',
            completed,
            total,
            indeterminate: total <= 0,
          })
        },
      })
    } else {
      ;[items, refs] = await Promise.all([
        this.enumerateAttachments(root, options.signal),
        this.scanner.scanReferences(this.ctx, {
          ...(options.signal === undefined ? {} : { signal: options.signal }),
          ...(this.options.extraSessionRoots === undefined
            ? {}
            : { extraSessionRoots: this.options.extraSessionRoots }),
        }),
      ])
    }
    throwIfAborted(options.signal)
    const graceMs = gracePeriodMinutes * 60_000
    const cutoff = startedAt - graceMs
    const unreferenced: UnreferencedAttachmentItem[] = []
    const protectedRecent: UnreferencedAttachmentItem[] = []
    let referencedCount = 0
    let totalBytes = 0
    for (const item of items) totalBytes += item.sizeBytes
    options.onProgress?.({
      stage: 'classifying',
      completed: 0,
      total: items.length,
      indeterminate: items.length === 0,
    })
    let processedCount = 0
    for (const item of items) {
      throwIfAborted(options.signal)
      if (refs.referencedIds.has(item.attachmentId)) {
        referencedCount += 1
        processedCount += 1
        options.onProgress?.({
          stage: 'classifying',
          completed: processedCount,
          total: items.length,
          indeterminate: false,
        })
        continue
      }
      const inGracePeriod = item.modifiedAt > cutoff
      const entry: UnreferencedAttachmentItem = {
        attachmentId: item.attachmentId,
        kind: item.kind,
        sizeBytes: item.sizeBytes,
        modifiedAt: item.modifiedAt,
        inGracePeriod,
        mediaType: null,
        width: null,
        height: null,
        fileNames: item.fileNames,
        path: item.path,
        previewable: false,
      }
      if (item.kind === 'image') {
        const probe = await probeImageFile(item.path)
        entry.mediaType = probe.mediaType
        entry.width = probe.width
        entry.height = probe.height
        entry.previewable = probe.mediaType !== null
      }
      if (inGracePeriod) protectedRecent.push(entry)
      else unreferenced.push(entry)
      processedCount += 1
      options.onProgress?.({
        stage: 'classifying',
        completed: processedCount,
        total: items.length,
        indeterminate: false,
      })
    }
    unreferenced.sort(compareAttachmentItems)
    protectedRecent.sort(compareAttachmentItems)
    const finishedAt = this.now()
    const result: AttachmentScanResult = {
      supported: true,
      unsupportedReason: null,
      rootPath: root,
      gracePeriodMinutes,
      totalObjects: items.length,
      totalBytes,
      referencedCount,
      unreferenced,
      protectedRecent,
      unreferencedCount: unreferenced.length,
      unreferencedBytes: sumBytes(unreferenced),
      protectedRecentCount: protectedRecent.length,
      protectedRecentBytes: sumBytes(protectedRecent),
      scannedSessions: refs.scannedSessions,
      runningSessionCount,
      unreadableSessions: refs.unreadableSessions,
      durationMs: Math.max(0, finishedAt - startedAt),
      scannedAt: finishedAt,
    }
    this.lastScan = {
      result,
      graceMinutes: gracePeriodMinutes,
      scannedAt: finishedAt,
    }
    return result
  }

  /**
   * Read one previewable image object's bytes and verified media type.
   * @param attachmentId - content-addressed image id.
   * @param signal - optional cancellation signal.
   * @returns the exact stored bytes and their probed media type.
   */
  async readPreview(
    attachmentId: string,
    signal?: AbortSignal,
  ): Promise<{ bytes: Uint8Array; mediaType: string }> {
    const root = this.resolveAttachmentRoot()
    if (root === null) {
      throw new UnsupportedBackendError(
        'Image preview is only supported for the local content-addressed attachment store.',
      )
    }
    const match =
      typeof attachmentId === 'string'
        ? ATTACHMENT_ID_PATTERN.exec(attachmentId)
        : null
    const hash = match?.[1]
    if (hash === undefined) {
      throw new SessionManagerError(
        'invalid_request',
        'attachment id must match "sha256:<64 lowercase hex characters>".',
        { attachmentId },
      )
    }
    throwIfAborted(signal)
    const path = join(root, 'objects', hash.slice(0, 2), hash)
    let info: Stats
    try {
      info = await lstat(path)
    } catch {
      if (signal?.aborted === true) throw abortError(signal)
      throw new AttachmentNotFoundError(attachmentId)
    }
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new AttachmentNotFoundError(attachmentId)
    }
    let bytes: Uint8Array
    try {
      const buffer =
        signal === undefined
          ? await readFile(path)
          : await readFile(path, { signal })
      bytes = new Uint8Array(buffer)
    } catch (error) {
      if (signal?.aborted === true) throw abortError(signal)
      if (
        isErrnoCode(error, 'ENOENT') ||
        isErrnoCode(error, 'ENOTDIR') ||
        isErrnoCode(error, 'EISDIR')
      ) {
        throw new AttachmentNotFoundError(attachmentId)
      }
      throw error
    }
    const probe = probeImageBuffer(bytes)
    if (probe.mediaType === null) {
      throw new AttachmentNotFoundError(
        attachmentId,
        `Attachment "${attachmentId}" is not a previewable image.`,
      )
    }
    return { bytes, mediaType: probe.mediaType }
  }

  /**
   * Delete explicitly selected unreferenced attachment objects after a fresh
   * reference check.
   * @param request - selected attachment ids, grace period, and unreadable-log opt-in.
   * @param signal - optional cancellation signal.
   * @returns deletion, skip, and error details.
   */
  async cleanAttachments(
    request: CleanAttachmentsRequest,
    signal?: AbortSignal,
    taskHubOverride?: PluginTaskHub,
  ): Promise<AttachmentCleanResult> {
    if (this.cleaning) throw new AttachmentCleanupInProgressError()
    this.cleaning = true
    const hub = taskHubOverride ?? this.options.taskHub
    try {
      if (hub === undefined) {
        const result = await this.runClean(request, signal)
        this.invalidateScanCache()
        return result
      }
      const total =
        typeof request === 'object' &&
        request !== null &&
        Array.isArray(request.attachmentIds)
          ? request.attachmentIds.length
          : 0
      const handle = hub.submit<AttachmentCleanResult>({
        domain: 'attachments',
        kind: 'attachments_clean',
        title: 'Clean unreferenced attachments',
        total,
        cancellable: true,
        locks: [
          { resource: 'fs:attachments', mode: 'write' },
          { resource: 'fs:sessions', mode: 'read' },
        ],
        run: (taskCtx) =>
          this.runClean(request, taskCtx.signal, (patch) =>
            taskCtx.updateProgress(patch),
          ),
        onSummary: (result) => ({
          deletedCount: result.deletedIds.length,
          freedBytes: result.freedBytes,
          skippedCount: result.skipped.length,
          errorCount: result.errors.length,
        }),
      })
      const onAbort = (): void => {
        // Cancellation is best-effort; the task hub may already have finished.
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
    } finally {
      this.cleaning = false
    }
  }

  private async runClean(
    request: CleanAttachmentsRequest,
    signal?: AbortSignal,
    onProgress?: (progress: TaskProgressPatch) => void,
  ): Promise<AttachmentCleanResult> {
    const root = this.resolveAttachmentRoot()
    if (root === null) {
      throw new UnsupportedBackendError(
        'Attachment cleanup is only supported for the local content-addressed attachment store.',
      )
    }
    if (typeof request !== 'object' || request === null) {
      throw new SessionManagerError(
        'invalid_request',
        'A cleanup request body is required.',
      )
    }
    const attachmentIds = normalizeAttachmentIds(
      (request as { attachmentIds?: unknown }).attachmentIds,
    )
    const graceMinutes = normalizeGraceMinutes(request.graceMinutes)
    const graceMs = graceMinutes * 60_000
    throwIfAborted(signal)
    // Fail before scanning if any agent is running: a concurrent turn could
    // write new references after the scan below.
    this.assertNoRunningAgents()
    onProgress?.({
      stage: 'verifying_refs',
      completed: 0,
      total: attachmentIds.length,
      indeterminate: true,
    })
    // Re-scan references immediately before deletion so a stale scan result can
    // never delete an object that is now referenced.
    const refs = await this.scanner.scanReferences(this.ctx, {
      ...(signal === undefined ? {} : { signal }),
      ...(this.options.extraSessionRoots === undefined
        ? {}
        : { extraSessionRoots: this.options.extraSessionRoots }),
    })
    throwIfAborted(signal)
    if (
      refs.unreadableSessions.length > 0 &&
      request.allowUnreadableSessions !== true
    ) {
      // Unreadable logs may hide references; require explicit opt-in.
      throw new UnreadableSessionsError(refs.unreadableSessions)
    }
    const result: AttachmentCleanResult = {
      deletedIds: [],
      deletedFiles: 0,
      freedBytes: 0,
      skipped: [],
      errors: [],
    }
    let processedCount = 0
    const reportProgress = (): void => {
      processedCount += 1
      onProgress?.({
        stage: 'deleting',
        completed: processedCount,
        total: attachmentIds.length,
        indeterminate: false,
        failedCount: result.errors.length,
      })
    }
    onProgress?.({
      stage: 'deleting',
      completed: 0,
      total: attachmentIds.length,
      indeterminate: attachmentIds.length === 0,
    })
    for (const attachmentId of attachmentIds) {
      throwIfAborted(signal)
      const match = ATTACHMENT_ID_PATTERN.exec(attachmentId)
      const hash = match?.[1]
      if (hash === undefined) {
        result.skipped.push({
          attachmentId,
          reason: 'invalid_id',
          message:
            'Attachment id must match "sha256:<64 lowercase hex characters>".',
        })
        reportProgress()
        continue
      }
      if (refs.referencedIds.has(attachmentId)) {
        result.skipped.push({
          attachmentId,
          reason: 'referenced',
          message: 'Attachment is still referenced by a session.',
        })
        reportProgress()
        continue
      }
      const existing = await this.collectExistingFiles(root, hash)
      if (existing.errors.length > 0) {
        for (const error of existing.errors) {
          const entry: AttachmentCleanError = {
            attachmentId,
            path: error.path,
            message: error.message,
          }
          result.errors.push(entry)
        }
        reportProgress()
        continue
      }
      if (existing.files.length === 0) {
        result.skipped.push({
          attachmentId,
          reason: 'not_found',
          message: 'Attachment object was not found on disk.',
        })
        reportProgress()
        continue
      }
      let newestMtimeMs = 0
      const seenInodes = new Set<string>()
      let canonicalBytes = 0
      for (const file of existing.files) {
        if (file.mtimeMs > newestMtimeMs) newestMtimeMs = file.mtimeMs
        if (!seenInodes.has(file.inoKey)) {
          seenInodes.add(file.inoKey)
          canonicalBytes += file.sizeBytes
        }
      }
      if (graceMs > 0 && newestMtimeMs > this.now() - graceMs) {
        // Protect freshly written objects that a session may not have persisted
        // its reference to yet.
        const skip: AttachmentSkip = {
          attachmentId,
          reason: 'in_grace_period',
          message: `Attachment was modified within the last ${graceMinutes} minute(s) and is protected.`,
        }
        result.skipped.push(skip)
        reportProgress()
        continue
      }
      let removed = 0
      let failed = false
      for (const file of existing.files) {
        throwIfAborted(signal)
        try {
          // Tighten permissions best-effort before unlink; ENOENT below means a
          // concurrent cleaner already removed the object.
          await chmod(file.path, 0o600).catch(() => {})
          await unlink(file.path)
          removed += 1
          result.deletedFiles += 1
        } catch (error) {
          if (isErrnoCode(error, 'ENOENT')) continue
          failed = true
          result.errors.push({
            attachmentId,
            path: file.path,
            message: errorMessage(error),
          })
        }
      }
      await removeEmptyDirectories(root, hash)
      if (!failed && removed > 0) {
        result.deletedIds.push(attachmentId)
        result.freedBytes += canonicalBytes
      }
      reportProgress()
    }
    return result
  }

  private async enumerateAttachments(
    root: string,
    signal?: AbortSignal,
  ): Promise<StoredAttachment[]> {
    const images = await this.enumerateCanonicalObjects(
      root,
      'objects',
      'image',
      signal,
    )
    const files = await this.enumerateCanonicalObjects(
      root,
      'file-objects',
      'file',
      signal,
    )
    const aliases = await this.enumerateFileAliases(root, signal)
    const fileByHash = new Map<string, StoredAttachment>()
    for (const item of files) {
      fileByHash.set(item.attachmentId.slice('sha256:'.length), item)
    }
    for (const [hash, group] of aliases) {
      if (group.names.length === 0) continue
      const order = group.names
        .map((_name, index) => index)
        .sort((a, b) => {
          const aName = group.names[a]
          const bName = group.names[b]
          if (aName === undefined || bName === undefined) return 0
          return aName < bName ? -1 : aName > bName ? 1 : 0
        })
      const names: string[] = []
      const paths: string[] = []
      let maxMtime = 0
      for (const index of order) {
        const name = group.names[index]
        const path = group.paths[index]
        const mtime = group.mtimes[index]
        if (name === undefined || path === undefined || mtime === undefined) {
          continue
        }
        names.push(name)
        paths.push(path)
        if (mtime > maxMtime) maxMtime = mtime
      }
      if (paths.length === 0) continue
      let item = fileByHash.get(hash)
      if (item === undefined) {
        const firstIndex = order[0]
        const firstPath =
          firstIndex === undefined ? undefined : group.paths[firstIndex]
        const firstSize =
          firstIndex === undefined ? undefined : group.sizes[firstIndex]
        if (firstPath === undefined || firstSize === undefined) continue
        item = {
          attachmentId: `sha256:${hash}`,
          kind: 'file',
          sizeBytes: firstSize,
          modifiedAt: Math.trunc(maxMtime),
          path: firstPath,
          fileNames: [],
          aliasPaths: [],
        }
        fileByHash.set(hash, item)
      } else {
        item.modifiedAt = Math.max(item.modifiedAt, Math.trunc(maxMtime))
      }
      item.fileNames = names
      item.aliasPaths = paths
    }
    return [...images, ...fileByHash.values()]
  }

  private async enumerateCanonicalObjects(
    root: string,
    topName: 'objects' | 'file-objects',
    kind: AttachmentKind,
    signal?: AbortSignal,
  ): Promise<StoredAttachment[]> {
    const topPath = join(root, topName)
    const subdirs = await readRealDirectoryEntries(topPath)
    if (subdirs === null) return []
    const items: StoredAttachment[] = []
    for (const sub of subdirs) {
      throwIfAborted(signal)
      if (!sub.isDirectory() || !HEX2.test(sub.name)) continue
      const subPath = join(topPath, sub.name)
      const entries = await readRealDirectoryEntries(subPath)
      if (entries === null) continue
      for (const entry of entries) {
        throwIfAborted(signal)
        const name = entry.name
        if (!HEX64.test(name) || !name.startsWith(sub.name)) continue
        const path = join(subPath, name)
        const info = await lstatOrNull(path)
        if (info === null || !info.isFile() || info.isSymbolicLink()) continue
        items.push({
          attachmentId: `sha256:${name}`,
          kind,
          sizeBytes: info.size,
          modifiedAt: Math.trunc(info.mtimeMs),
          path,
          fileNames: [],
          aliasPaths: [],
        })
      }
    }
    return items
  }

  private async enumerateFileAliases(
    root: string,
    signal?: AbortSignal,
  ): Promise<Map<string, AliasGroup>> {
    const groups = new Map<string, AliasGroup>()
    const topPath = join(root, 'files')
    const subdirs = await readRealDirectoryEntries(topPath)
    if (subdirs === null) return groups
    for (const sub of subdirs) {
      throwIfAborted(signal)
      if (!sub.isDirectory() || !HEX2.test(sub.name)) continue
      const subPath = join(topPath, sub.name)
      const hashDirs = await readRealDirectoryEntries(subPath)
      if (hashDirs === null) continue
      for (const hashEntry of hashDirs) {
        throwIfAborted(signal)
        const hash = hashEntry.name
        if (
          !hashEntry.isDirectory() ||
          !HEX64.test(hash) ||
          !hash.startsWith(sub.name)
        ) {
          continue
        }
        const hashDir = join(subPath, hash)
        const entries = await readRealDirectoryEntries(hashDir)
        if (entries === null) continue
        let group = groups.get(hash)
        if (group === undefined) {
          group = { names: [], paths: [], mtimes: [], sizes: [] }
          groups.set(hash, group)
        }
        for (const entry of entries) {
          if (!isSafeLeafName(entry.name)) continue
          const aliasPath = join(hashDir, entry.name)
          if (resolve(dirname(aliasPath)) !== resolve(hashDir)) continue
          const info = await lstatOrNull(aliasPath)
          if (info === null || !info.isFile() || info.isSymbolicLink()) continue
          group.names.push(entry.name)
          group.paths.push(aliasPath)
          group.mtimes.push(info.mtimeMs)
          group.sizes.push(info.size)
        }
      }
    }
    return groups
  }

  private async collectExistingFiles(
    root: string,
    hash: string,
  ): Promise<ExistingCollection> {
    const sub = hash.slice(0, 2)
    const files: ExistingFile[] = []
    const errors: Array<{ path: string; message: string }> = []
    const candidates = [
      join(root, 'objects', sub, hash),
      join(root, 'file-objects', sub, hash),
    ]
    for (const candidate of candidates) {
      try {
        const info = await lstat(candidate)
        if (!info.isFile() || info.isSymbolicLink()) continue
        files.push({
          path: candidate,
          sizeBytes: info.size,
          mtimeMs: info.mtimeMs,
          inoKey: inodeKey(info, candidate),
        })
      } catch (error) {
        if (isErrnoCode(error, 'ENOENT') || isErrnoCode(error, 'ENOTDIR')) {
          continue
        }
        errors.push({ path: candidate, message: errorMessage(error) })
      }
    }
    const aliasHashDir = join(root, 'files', sub, hash)
    try {
      const subInfo = await lstatOrNull(join(root, 'files', sub))
      if (
        subInfo !== null &&
        subInfo.isDirectory() &&
        !subInfo.isSymbolicLink()
      ) {
        const hashInfo = await lstatOrNull(aliasHashDir)
        if (
          hashInfo !== null &&
          hashInfo.isDirectory() &&
          !hashInfo.isSymbolicLink()
        ) {
          const entries = await readdir(aliasHashDir, { withFileTypes: true })
          for (const entry of entries) {
            if (!isSafeLeafName(entry.name)) continue
            const aliasPath = join(aliasHashDir, entry.name)
            if (resolve(dirname(aliasPath)) !== resolve(aliasHashDir)) continue
            try {
              const info = await lstat(aliasPath)
              if (!info.isFile() || info.isSymbolicLink()) continue
              files.push({
                path: aliasPath,
                sizeBytes: info.size,
                mtimeMs: info.mtimeMs,
                inoKey: inodeKey(info, aliasPath),
              })
            } catch (error) {
              if (
                isErrnoCode(error, 'ENOENT') ||
                isErrnoCode(error, 'ENOTDIR')
              ) {
                continue
              }
              errors.push({ path: aliasPath, message: errorMessage(error) })
            }
          }
        }
      }
    } catch (error) {
      if (!isErrnoCode(error, 'ENOENT') && !isErrnoCode(error, 'ENOTDIR')) {
        errors.push({ path: aliasHashDir, message: errorMessage(error) })
      }
    }
    return { files, errors }
  }
}
