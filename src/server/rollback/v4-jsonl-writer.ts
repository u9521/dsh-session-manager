/**
 * Low-level v4 JSONL / multi-frame Zstandard reader and atomic rewriter.
 *
 * Matches `@deepseek-ai/dsh-session-persistence-jsonl` framing exactly:
 * - Zstd mode writes Frame 1 = checksummed header line (`headerLine + "\n"`),
 *   and Frame 2 = checksummed events body (`eventLines.join("\n") + "\n"`)
 *   only when `eventLines.length > 0` (0-event logs keep strictly 1 frame).
 * - Uncompressed `.jsonl` mode writes plain UTF-8 lines.
 * - Rewrites go through a hidden sibling temp file, read back and validate
 *   from disk, fsync temp file, atomically rename (rotating inode so the
 *   backend `coldLogMemo` invalidates automatically), and best-effort fsync
 *   the parent directory.
 */
import { randomUUID } from 'node:crypto'
import { open, readFile, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import {
  constants as zlibConstants,
  zstdCompress,
  zstdDecompress,
  type ZstdOptions,
} from 'node:zlib'
import type { RawSessionEvent, RawSessionHeader } from './boundary.ts'

const ZSTD_MAGIC = 0xfd2fb528

const zstdCompressAsync = promisify(zstdCompress) as (
  input: Buffer | string,
  options?: ZstdOptions,
) => Promise<Buffer>
const zstdDecompressAsync = promisify(zstdDecompress) as (
  input: Buffer,
) => Promise<Buffer>

const ZSTD_CHECKSUM_OPTIONS: ZstdOptions = {
  params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 },
}

/** Byte range occupied by one structurally complete Zstandard frame. */
export interface ZstdFrameRange {
  start: number
  end: number
}

/** Structural frame scan result for a concatenated Zstandard stream. */
export interface ZstdFrameScan {
  frames: ZstdFrameRange[]
  tornStart?: number
}

/** One raw JSONL event line paired with its parsed object. */
export interface V4JsonlEventLine {
  raw: string
  event: RawSessionEvent
}

/** Complete parsed v4 JSONL file retaining exact raw line strings. */
export interface V4JsonlDocument {
  filePath: string
  isZstd: boolean
  headerLine: string
  header: RawSessionHeader
  eventLines: V4JsonlEventLine[]
}

/** Options for {@link atomicRewriteV4Jsonl}. */
export interface AtomicRewriteOptions {
  /** Override automatic Zstd detection based on extension or magic bytes. */
  isZstd?: boolean
}

const IGNORABLE_DIR_SYNC_CODES = new Set([
  'EINVAL',
  'EPERM',
  'EBADF',
  'ENOTSUP',
  'EISDIR',
  'EACCES',
  'EROFS',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** True when the buffer starts with the 4-byte Zstandard frame magic. */
export function isZstdBuffer(buffer: Buffer): boolean {
  return buffer.length >= 4 && buffer.readUInt32LE(0) === ZSTD_MAGIC
}

/** True when the target path or existing bytes use Zstandard framing. */
export function isZstdTarget(filePath: string, rawBytes?: Buffer): boolean {
  return (
    filePath.endsWith('.zstd') ||
    (rawBytes !== undefined && isZstdBuffer(rawBytes))
  )
}

/**
 * Locate complete concatenated Zstandard frames without decompressing blocks.
 * Throws on corrupt frame headers or reserved block types; reports EOF inside
 * the trailing frame via `tornStart`.
 */
export function scanZstdFrames(buffer: Buffer): ZstdFrameScan {
  const frames: ZstdFrameRange[] = []
  let offset = 0

  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(
        `corrupt Zstandard session log: invalid frame magic at byte ${offset}`,
      )
    }
    offset += 4

    if (offset === buffer.length) return { frames, tornStart: start }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 0x18) !== 0) {
      throw new Error(
        `corrupt Zstandard session log: reserved frame-header bit at byte ${offset - 1}`,
      )
    }

    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictionaryFlag = descriptor & 0x03
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes =
      contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const remainingHeaderBytes =
      (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) {
      return { frames, tornStart: start }
    }
    offset += remainingHeaderBytes

    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 0x03
      const blockSize = blockHeader >>> 3
      if (blockType === 0x03) {
        throw new Error(
          `corrupt Zstandard session log: reserved block type at byte ${offset - 3}`,
        )
      }
      const payloadBytes = blockType === 0x01 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) {
        return { frames, tornStart: start }
      }
      offset += payloadBytes
      if (lastBlock) break
    }

    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({ start, end: offset })
  }

  return { frames }
}

/** Compress one independently decodable, checksummed Zstandard frame. */
export async function compressZstdFrame(
  input: Buffer | string,
): Promise<Buffer> {
  return zstdCompressAsync(input, ZSTD_CHECKSUM_OPTIONS)
}

/** Decompress every complete frame of a concatenated Zstandard buffer. */
export async function decompressZstdFrames(
  buffer: Buffer,
): Promise<{ frames: Buffer[]; tornStart?: number }> {
  const scan = scanZstdFrames(buffer)
  const frames: Buffer[] = []
  for (const range of scan.frames) {
    frames.push(
      await zstdDecompressAsync(buffer.subarray(range.start, range.end)),
    )
  }
  return scan.tornStart === undefined
    ? { frames }
    : { frames, tornStart: scan.tornStart }
}

function splitJsonlLines(text: string): string[] {
  if (text.length === 0) return []
  const normalized = text.endsWith('\n') ? text.slice(0, -1) : text
  if (normalized.length === 0) return []
  return normalized.split('\n')
}

function parseHeaderLine(raw: string, filePath: string): RawSessionHeader {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(
      `invalid session header JSON in "${filePath}": ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (!isRecord(parsed) || parsed.type !== 'session') {
    throw new Error(`invalid session header record in "${filePath}"`)
  }
  return parsed as RawSessionHeader
}

/**
 * Return a serialized v4 session header line with `isSeeded` updated while
 * preserving every other field (`version`, `id`, `createdAt`, `cwd`,
 * `parentSession`, `origin`, `delegationDepth`, `agentPreset`, etc.).
 */
export function rewriteHeaderLineIsSeeded(
  headerLine: string,
  isSeeded: boolean,
): string {
  const parsed = parseHeaderLine(headerLine, '<header>')
  return JSON.stringify({ ...parsed, isSeeded })
}

function parseEventLine(
  raw: string,
  expectedSeq: number,
  filePath: string,
): RawSessionEvent {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(
      `invalid event JSON at seq ${expectedSeq} in "${filePath}": ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (!isRecord(parsed)) {
    throw new Error(
      `invalid event record at seq ${expectedSeq} in "${filePath}": expected JSON object`,
    )
  }
  if (typeof parsed.type !== 'string' || parsed.type.length === 0) {
    throw new Error(
      `invalid event record at seq ${expectedSeq} in "${filePath}": missing type`,
    )
  }
  if (typeof parsed.seq !== 'number' || !Number.isSafeInteger(parsed.seq)) {
    throw new Error(
      `invalid event record at seq ${expectedSeq} in "${filePath}": missing integer seq`,
    )
  }
  if (parsed.seq !== expectedSeq) {
    throw new Error(
      `non-contiguous event seq in "${filePath}": expected ${expectedSeq}, got ${parsed.seq}`,
    )
  }
  return parsed as RawSessionEvent
}

/**
 * Read and parse a v4 `.jsonl.zstd` (multi-frame) or uncompressed `.jsonl` file,
 * preserving exact raw JSON line strings for lossless rewriting.
 */
export async function readV4Jsonl(filePath: string): Promise<V4JsonlDocument> {
  const rawBytes = await readFile(filePath)
  const isZstd = isZstdTarget(filePath, rawBytes)
  let text: string
  if (isZstd) {
    const { frames, tornStart } = await decompressZstdFrames(rawBytes)
    if (tornStart !== undefined) {
      throw new Error(
        `cannot read session log "${filePath}": incomplete trailing Zstandard frame at byte ${tornStart}`,
      )
    }
    if (frames.length === 0) {
      throw new Error(
        `cannot read session log "${filePath}": empty Zstandard stream`,
      )
    }
    text = Buffer.concat(frames).toString('utf8')
  } else {
    text = rawBytes.toString('utf8')
  }
  const lines = splitJsonlLines(text)
  if (lines.length === 0) {
    throw new Error(`empty or header-less session log "${filePath}"`)
  }
  const headerLine = lines[0] as string
  const header = parseHeaderLine(headerLine, filePath)
  const eventLines: V4JsonlEventLine[] = []
  for (let i = 1; i < lines.length; i += 1) {
    const raw = lines[i] as string
    const event = parseEventLine(raw, i - 1, filePath)
    eventLines.push({ raw, event })
  }
  return { filePath, isZstd, headerLine, header, eventLines }
}

async function detectExistingZstd(filePath: string): Promise<boolean> {
  if (filePath.endsWith('.zstd')) return true
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(filePath, 'r')
    const magic = Buffer.allocUnsafe(4)
    const { bytesRead } = await handle.read(magic, 0, 4, 0)
    return bytesRead === 4 && isZstdBuffer(magic)
  } catch {
    return false
  } finally {
    await handle?.close().catch(() => {})
  }
}

function verifySeededInvariant(
  header: RawSessionHeader,
  events: readonly RawSessionEvent[],
  tmpPath: string,
): void {
  const hasInheritedMarker = events.some(
    (event) =>
      event.type === 'session/end-seed' &&
      isRecord(event.data) &&
      event.data.inherited === true,
  )
  if (header.isSeeded === true && !hasInheritedMarker) {
    throw new Error(
      `verification failed: seeded session "${tmpPath}" must contain at least one session/end-seed { inherited: true } event`,
    )
  }
  if (header.isSeeded !== true && hasInheritedMarker) {
    throw new Error(
      `verification failed: non-seeded session "${tmpPath}" must not contain session/end-seed { inherited: true } events`,
    )
  }
}

async function verifyRewrittenFile(
  tmpPath: string,
  isZstd: boolean,
  expectedHeaderLine: string,
  expectedEventCount: number,
): Promise<void> {
  const rawBytes = await readFile(tmpPath)
  if (isZstd) {
    const { frames, tornStart } = await decompressZstdFrames(rawBytes)
    if (tornStart !== undefined) {
      throw new Error(
        `verification failed: incomplete trailing Zstandard frame at byte ${tornStart}`,
      )
    }
    const expectedFrameCount = expectedEventCount === 0 ? 1 : 2
    if (frames.length !== expectedFrameCount) {
      throw new Error(
        `verification failed: expected ${expectedFrameCount} Zstandard frame(s), got ${frames.length}`,
      )
    }
    const headerText = (frames[0] as Buffer).toString('utf8')
    const headerLines = splitJsonlLines(headerText)
    if (headerLines.length !== 1) {
      throw new Error(
        `verification failed: header frame must contain exactly 1 line, got ${headerLines.length}`,
      )
    }
    const verifiedHeaderLine = headerLines[0] as string
    if (verifiedHeaderLine !== expectedHeaderLine) {
      throw new Error(`verification failed: header frame mismatch`)
    }
    const parsedHeader = parseHeaderLine(verifiedHeaderLine, tmpPath)
    const parsedEvents: RawSessionEvent[] = []
    if (expectedEventCount > 0) {
      const eventsText = (frames[1] as Buffer).toString('utf8')
      const eventRows = splitJsonlLines(eventsText)
      if (eventRows.length !== expectedEventCount) {
        throw new Error(
          `verification failed: expected ${expectedEventCount} event line(s), got ${eventRows.length}`,
        )
      }
      for (let i = 0; i < eventRows.length; i += 1) {
        parsedEvents.push(parseEventLine(eventRows[i] as string, i, tmpPath))
      }
    }
    verifySeededInvariant(parsedHeader, parsedEvents, tmpPath)
    return
  }

  const text = rawBytes.toString('utf8')
  const lines = splitJsonlLines(text)
  if (lines.length !== 1 + expectedEventCount) {
    throw new Error(
      `verification failed: expected ${1 + expectedEventCount} JSONL line(s), got ${lines.length}`,
    )
  }
  const verifiedHeaderLine = lines[0] as string
  if (verifiedHeaderLine !== expectedHeaderLine) {
    throw new Error(`verification failed: header line mismatch`)
  }
  const parsedHeader = parseHeaderLine(verifiedHeaderLine, tmpPath)
  const parsedEvents: RawSessionEvent[] = []
  for (let i = 0; i < expectedEventCount; i += 1) {
    parsedEvents.push(parseEventLine(lines[i + 1] as string, i, tmpPath))
  }
  verifySeededInvariant(parsedHeader, parsedEvents, tmpPath)
}

async function syncDirBestEffort(dir: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(dir, 'r')
    await handle.sync()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code === undefined || !IGNORABLE_DIR_SYNC_CODES.has(code)) {
      throw error
    }
  } finally {
    await handle?.close().catch(() => {})
  }
}

/**
 * Atomically rewrite a v4 JSONL or multi-frame `.jsonl.zstd` file.
 *
 * On any validation, write, sync, or rename error the temporary file is
 * removed and the original file remains completely untouched.
 */
export async function atomicRewriteV4Jsonl(
  filePath: string,
  headerLine: string,
  eventLines: readonly string[],
  options: AtomicRewriteOptions = {},
): Promise<void> {
  if (headerLine.includes('\n') || headerLine.includes('\r')) {
    throw new Error('headerLine must be a single line without CR/LF')
  }
  parseHeaderLine(headerLine, filePath)
  for (let i = 0; i < eventLines.length; i += 1) {
    const line = eventLines[i] as string
    if (line.includes('\n') || line.includes('\r')) {
      throw new Error(`eventLine at seq ${i} must not contain CR/LF`)
    }
    parseEventLine(line, i, filePath)
  }

  const isZstd =
    options.isZstd !== undefined
      ? options.isZstd
      : await detectExistingZstd(filePath)

  let payload: Buffer
  if (isZstd) {
    const headerFrame = await compressZstdFrame(headerLine + '\n')
    if (eventLines.length > 0) {
      const eventsFrame = await compressZstdFrame(eventLines.join('\n') + '\n')
      payload = Buffer.concat([headerFrame, eventsFrame])
    } else {
      payload = headerFrame
    }
  } else {
    const body =
      headerLine +
      '\n' +
      (eventLines.length > 0 ? eventLines.join('\n') + '\n' : '')
    payload = Buffer.from(body, 'utf8')
  }

  const dir = dirname(filePath)
  const tmpPath = join(dir, `.rollback-${randomUUID()}.tmp`)
  let tmpHandle: Awaited<ReturnType<typeof open>> | undefined
  try {
    tmpHandle = await open(tmpPath, 'wx', 0o600)
    await tmpHandle.writeFile(payload)
    await tmpHandle.sync()
    await tmpHandle.close()
    tmpHandle = undefined

    await verifyRewrittenFile(tmpPath, isZstd, headerLine, eventLines.length)

    await rename(tmpPath, filePath)
    await syncDirBestEffort(dir)
  } catch (error) {
    if (tmpHandle !== undefined) {
      await tmpHandle.close().catch(() => {})
    }
    await rm(tmpPath, { force: true }).catch(() => {})
    throw error
  }
}
