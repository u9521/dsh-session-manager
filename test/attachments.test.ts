import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import {
  access,
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { zstdCompress } from 'node:zlib'
import type { Context } from '@deepseek-ai/cordis'
import {
  SESSION_FORMAT_VERSION,
  SessionId,
  SessionLogOffset,
} from '@deepseek-ai/dsh-session'
import type { SessionHeader } from '@deepseek-ai/dsh-session'
import { SessionPersistenceRevision } from '@deepseek-ai/dsh-session-persistence'
import type {
  SessionHandle,
  SessionPersistenceSnapshot,
} from '@deepseek-ai/dsh-session-persistence'
import {
  probeImageBuffer,
  probeImageFile,
} from '../src/server/attachments/image-probe.ts'
import {
  ATTACHMENT_ID_PATTERN,
  AttachmentReferenceScanner,
  FALLBACK_LINE_REGEX,
  collectAttachmentIdsFromJsonl,
  collectAttachmentIdsFromValue,
} from '../src/server/attachments/reference-scanner.ts'
import {
  AttachmentCleanupService,
  DEFAULT_GRACE_MINUTES,
  MAX_GRACE_MINUTES,
  normalizeGraceMinutes,
} from '../src/server/attachments/attachment-service.ts'
import {
  AttachmentCleanupInProgressError,
  AttachmentNotFoundError,
  SessionActiveError,
  SessionManagerError,
  UnreadableSessionsError,
  UnsupportedBackendError,
} from '../src/server/errors.ts'
import type { CleanAttachmentsRequest } from '../src/types.ts'

const zstdCompressAsync = promisify(zstdCompress) as (
  input: Buffer | string,
) => Promise<Buffer>

const NOW_MS = 1_700_000_000_000
const OLD_MS = NOW_MS - 2 * 60 * 60 * 1000
const RECENT_MS = NOW_MS - 10 * 60 * 1000

function attachmentId(hash: string): string {
  return `sha256:${hash}`
}

function hashOf(prefix: string, filler: string): string {
  return (prefix + filler.repeat(64)).slice(0, 64)
}

function makeHeader(
  id: string,
  extra: Partial<SessionHeader> = {},
): SessionHeader {
  return {
    version: SESSION_FORMAT_VERSION,
    id: SessionId(id),
    createdAt: 1000,
    isSeeded: false,
    ...extra,
  }
}

function makeSnapshot(
  id: string,
  options: {
    path?: string
    noLocation?: boolean
    formatStatus?: 'current' | 'migration-required'
    header?: Partial<SessionHeader>
  } = {},
): SessionPersistenceSnapshot {
  return {
    header: makeHeader(id, options.header),
    revision: SessionPersistenceRevision(`rev-${id}`),
    ...(options.formatStatus === undefined
      ? {}
      : { formatStatus: options.formatStatus }),
    ...(options.noLocation === true
      ? {}
      : {
          location: {
            kind: 'jsonl',
            path: options.path ?? `/data/${id}/session.v4.jsonl.zstd`,
          },
        }),
  }
}

function makeHandle(
  id: SessionId,
  header: SessionHeader,
  events: readonly unknown[],
  log: string[],
): SessionHandle {
  return {
    id,
    header,
    inheritedEventCount: SessionLogOffset(0),
    access: 'read',
    read: async () => {
      log.push(`read:${String(id)}`)
      return { eventState: 'detached', events: events as never }
    },
    append: async () => {},
    flush: async () => {},
    close: async () => {
      log.push(`close:${String(id)}`)
    },
    [Symbol.asyncDispose]: async () => {},
  }
}

type OpenImpl = (
  id: SessionId,
  access: 'read' | 'write',
  options?: { signal?: AbortSignal },
) => Promise<SessionHandle>
type ListImpl = (options?: {
  signal?: AbortSignal
}) => Promise<readonly SessionPersistenceSnapshot[]>

class FakePersistence {
  snapshots: SessionPersistenceSnapshot[]
  openImpl: OpenImpl | undefined
  listImpl: ListImpl | undefined
  calls: string[] = []

  constructor(snapshots: SessionPersistenceSnapshot[] = []) {
    this.snapshots = snapshots
  }

  async list(options?: {
    signal?: AbortSignal
  }): Promise<readonly SessionPersistenceSnapshot[]> {
    this.calls.push('list')
    if (this.listImpl !== undefined) return this.listImpl(options)
    return this.snapshots
  }

  async open(
    id: SessionId,
    access: 'read' | 'write',
    options?: { signal?: AbortSignal },
  ): Promise<SessionHandle> {
    this.calls.push(`open:${access}:${String(id)}`)
    if (this.openImpl !== undefined) return this.openImpl(id, access, options)
    throw new Error(`session ${String(id)} not found`)
  }
}

interface LiveSessionStub {
  id: string
  readEvents?: () => Promise<readonly unknown[]>
}

interface ScannerContextOptions {
  persistence?: FakePersistence
  liveSessions?: LiveSessionStub[]
  projcacheRows?: unknown[]
}

function makeScannerContext(options: ScannerContextOptions = {}): Context {
  const persistence = options.persistence ?? new FakePersistence()
  const liveSessions = options.liveSessions ?? []
  const projcacheRows = options.projcacheRows
  const ctx = {
    sessionPersistence: persistence,
    sessions: {
      get: () => undefined,
      list: () => liveSessions,
    },
    get(name: string) {
      if (name === 'sessions') return ctx.sessions
      if (name !== 'storageDomain' || projcacheRows === undefined) {
        return undefined
      }
      return {
        get(domainName: string) {
          if (domainName !== 'session_projcache') return undefined
          return {
            table(tableName: string) {
              if (tableName !== 'sessions') throw new Error('unknown table')
              return {
                entries: function* () {
                  for (
                    let index = 0;
                    index < projcacheRows.length;
                    index += 1
                  ) {
                    yield [`row-${index}`, projcacheRows[index]]
                  }
                },
              }
            },
          }
        },
      }
    },
  }
  return ctx as unknown as Context
}

interface ServiceContextOptions {
  persistence?: FakePersistence
  liveSessions?: LiveSessionStub[]
  runningAgents?: string[]
  idleAgents?: string[]
  attachmentsService?: unknown
  projcacheRows?: unknown[]
}

function makeServiceContext(options: ServiceContextOptions = {}): Context {
  const persistence = options.persistence ?? new FakePersistence()
  const liveSessions = options.liveSessions ?? []
  const runningAgents = options.runningAgents ?? []
  const idleAgents = options.idleAgents ?? []
  const projcacheRows = options.projcacheRows
  const ctx = {
    sessionPersistence: persistence,
    sessions: {
      get: () => undefined,
      list: () => liveSessions,
    },
    get(name: string) {
      if (name === 'sessions') return ctx.sessions
      if (name === 'attachments') return options.attachmentsService
      if (name === 'agents') {
        return {
          list: () => [
            ...runningAgents.map((id) => ({
              id: SessionId(id),
              status: 'running',
            })),
            ...idleAgents.map((id) => ({ id: SessionId(id), status: 'idle' })),
          ],
          get: (id: SessionId) =>
            runningAgents.includes(String(id))
              ? { status: 'running' }
              : undefined,
        }
      }
      if (name !== 'storageDomain' || projcacheRows === undefined) {
        return undefined
      }
      return {
        get(domainName: string) {
          if (domainName !== 'session_projcache') return undefined
          return {
            table(tableName: string) {
              if (tableName !== 'sessions') throw new Error('unknown table')
              return {
                entries: function* () {
                  for (
                    let index = 0;
                    index < projcacheRows.length;
                    index += 1
                  ) {
                    yield [`row-${index}`, projcacheRows[index]]
                  }
                },
              }
            },
          }
        },
      }
    },
  }
  return ctx as unknown as Context
}

function makePng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12, 'ascii')
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  buf[24] = 8
  buf[25] = 6
  return buf
}

function makeGif(
  version: '87a' | '89a',
  width: number,
  height: number,
): Buffer {
  const buf = Buffer.alloc(13)
  buf.write(`GIF${version}`, 0, 'ascii')
  buf.writeUInt16LE(width, 6)
  buf.writeUInt16LE(height, 8)
  return buf
}

function jpegSegment(marker: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(4)
  header[0] = 0xff
  header[1] = marker
  header.writeUInt16BE(payload.length + 2, 2)
  return Buffer.concat([header, payload])
}

function makeJpeg(width: number, height: number, sofMarker = 0xc0): Buffer {
  const sofPayload = Buffer.from([
    8,
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    1,
    1,
    0x11,
    0,
  ])
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    Buffer.from([0xff, 0x01]),
    jpegSegment(0xe0, Buffer.from('JFIF\0', 'ascii')),
    jpegSegment(0xc4, Buffer.alloc(20, 0x11)),
    Buffer.from([0xff, 0xd0]),
    Buffer.from([0xff]),
    jpegSegment(sofMarker, sofPayload),
    jpegSegment(0xda, Buffer.alloc(8)),
    Buffer.from([0xff, 0xd9]),
  ])
}

function makeWebpChunk(fourcc: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(12)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(4 + 8 + payload.length + (payload.length % 2), 4)
  header.write('WEBP', 8, 'ascii')
  const chunkHeader = Buffer.alloc(8)
  chunkHeader.write(fourcc, 0, 'ascii')
  chunkHeader.writeUInt32LE(payload.length, 4)
  const padding = payload.length % 2 === 1 ? Buffer.from([0]) : Buffer.alloc(0)
  return Buffer.concat([header, chunkHeader, payload, padding])
}

function makeWebpVp8(width: number, height: number): Buffer {
  const payload = Buffer.alloc(10)
  payload[0] = 0x30
  payload[1] = 0x01
  payload[2] = 0x00
  payload[3] = 0x9d
  payload[4] = 0x01
  payload[5] = 0x2a
  payload.writeUInt16LE(width & 0x3fff, 6)
  payload.writeUInt16LE(height & 0x3fff, 8)
  return makeWebpChunk('VP8 ', payload)
}

function makeWebpVp8l(width: number, height: number): Buffer {
  const payload = Buffer.alloc(5)
  payload[0] = 0x2f
  const bits = (((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14)) >>> 0
  payload.writeUInt32LE(bits, 1)
  return makeWebpChunk('VP8L', payload)
}

function makeWebpVp8x(width: number, height: number): Buffer {
  const payload = Buffer.alloc(10)
  payload.writeUIntLE(width - 1, 4, 3)
  payload.writeUIntLE(height - 1, 7, 3)
  return makeWebpChunk('VP8X', payload)
}

function userMessageEvent(id: string): Record<string, unknown> {
  return {
    seq: 1,
    type: 'user/message',
    data: {
      message: {
        id: 'message-1',
        role: 'user',
        content: [
          {
            type: 'image',
            attachment: {
              attachmentId: id,
              mediaType: 'image/png',
              bytes: 10,
              width: 1,
              height: 1,
            },
          },
        ],
      },
    },
  }
}

async function writeFixtureFile(
  path: string,
  content: string | Buffer,
  options: { mode?: number; mtimeMs?: number } = {},
): Promise<string> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, content)
  if (options.mtimeMs !== undefined) {
    const date = new Date(options.mtimeMs)
    await utimes(path, date, date)
  }
  if (options.mode !== undefined) await chmod(path, options.mode)
  return path
}

async function writeZstdFrames(
  path: string,
  frames: string[][],
): Promise<string> {
  await mkdir(dirname(path), { recursive: true })
  const compressed: Buffer[] = []
  for (const lines of frames) {
    const text = lines.join('\n') + '\n'
    compressed.push(await zstdCompressAsync(Buffer.from(text, 'utf8')))
  }
  await writeFile(path, Buffer.concat(compressed))
  return path
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function setTimes(path: string, mtimeMs: number): Promise<void> {
  const date = new Date(mtimeMs)
  await utimes(path, date, date)
}

test('probeImageBuffer detects PNG, GIF, JPEG, and WebP headers', () => {
  const png = probeImageBuffer(makePng(640, 480))
  assert.deepEqual(png, {
    mediaType: 'image/png',
    width: 640,
    height: 480,
  })
  assert.deepEqual(probeImageBuffer(makeGif('87a', 16, 24)), {
    mediaType: 'image/gif',
    width: 16,
    height: 24,
  })
  assert.deepEqual(probeImageBuffer(makeGif('89a', 300, 200)), {
    mediaType: 'image/gif',
    width: 300,
    height: 200,
  })
  assert.deepEqual(probeImageBuffer(makeJpeg(1024, 768)), {
    mediaType: 'image/jpeg',
    width: 1024,
    height: 768,
  })
  assert.deepEqual(probeImageBuffer(makeJpeg(320, 240, 0xc2)), {
    mediaType: 'image/jpeg',
    width: 320,
    height: 240,
  })
  assert.deepEqual(probeImageBuffer(makeWebpVp8(320, 200)), {
    mediaType: 'image/webp',
    width: 320,
    height: 200,
  })
  assert.deepEqual(probeImageBuffer(makeWebpVp8l(100, 50)), {
    mediaType: 'image/webp',
    width: 100,
    height: 50,
  })
  assert.deepEqual(probeImageBuffer(makeWebpVp8x(1000, 500)), {
    mediaType: 'image/webp',
    width: 1000,
    height: 500,
  })
})

test('probeImageBuffer returns safe null metadata for unknown or truncated data', () => {
  assert.deepEqual(probeImageBuffer(Buffer.alloc(0)), {
    mediaType: null,
    width: null,
    height: null,
  })
  assert.deepEqual(probeImageBuffer(Buffer.from('not an image')), {
    mediaType: null,
    width: null,
    height: null,
  })
  assert.deepEqual(
    probeImageBuffer(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    ),
    { mediaType: 'image/png', width: null, height: null },
  )
  assert.deepEqual(probeImageBuffer(Buffer.from('GIF89a')), {
    mediaType: 'image/gif',
    width: null,
    height: null,
  })
  assert.deepEqual(
    probeImageBuffer(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00])),
    {
      mediaType: 'image/jpeg',
      width: null,
      height: null,
    },
  )
  assert.deepEqual(
    probeImageBuffer(
      Buffer.concat([
        Buffer.from('RIFF'),
        Buffer.alloc(4),
        Buffer.from('WEBP'),
      ]),
    ),
    { mediaType: 'image/webp', width: null, height: null },
  )
})

test('probeImageFile reads only the leading header of large files', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-attachment-probe-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const largePath = join(root, 'large.png')
  const png = makePng(12, 34)
  await writeFile(largePath, Buffer.concat([png, Buffer.alloc(200_000, 0x55)]))
  assert.deepEqual(await probeImageFile(largePath), {
    mediaType: 'image/png',
    width: 12,
    height: 34,
  })
  assert.deepEqual(await probeImageFile(join(root, 'missing.png')), {
    mediaType: null,
    width: null,
    height: null,
  })
})

test('collectAttachmentIdsFromValue extracts structured ids and ignores text', () => {
  const idUser = attachmentId(hashOf('11', 'a'))
  const idInbox = attachmentId(hashOf('22', 'b'))
  const idTool = attachmentId(hashOf('33', 'c'))
  const idPtc = attachmentId(hashOf('44', 'd'))
  const idHistory = attachmentId(hashOf('55', 'e'))
  const idCycle = attachmentId(hashOf('66', 'f'))
  const idDeep = attachmentId(hashOf('77', '0'))
  const idText = attachmentId(hashOf('88', '1'))
  const idArguments = attachmentId(hashOf('99', '2'))
  const idSystem = attachmentId(hashOf('aa', '3'))
  const value = {
    userMessage: userMessageEvent(idUser),
    inboxSpliced: {
      data: {
        inserted: [
          {
            content: [
              {
                type: 'file',
                attachment: { attachmentId: idInbox, name: 'a.txt' },
              },
            ],
          },
        ],
      },
    },
    toolResult: {
      data: { message: { content: [{ attachmentId: idTool }] } },
    },
    ptcDispatch: {
      data: { calls: [{ id: 'call-1', result: { attachmentId: idPtc } }] },
    },
    legacyV0: {
      type: 'user/message',
      version: 0,
      data: { attachmentId: idHistory },
    },
    badId: { attachmentId: 'sha256:not-hex' },
    upperId: { attachmentId: `sha256:${'A'.repeat(64)}` },
    numericId: { attachmentId: 42 },
    textOnly: { text: `attachmentId: ${idText}` },
    argumentsText: {
      arguments: JSON.stringify({ attachmentId: idArguments }),
    },
    systemSections: {
      sections: [{ text: `"attachmentId":"${idSystem}"` }],
    },
  }
  const out = new Set<string>()
  collectAttachmentIdsFromValue(value, out)
  assert.deepEqual(
    [...out].sort(),
    [idUser, idInbox, idTool, idPtc, idHistory].sort(),
  )
  const cyclic: Record<string, unknown> = { attachmentId: idCycle }
  cyclic.self = cyclic
  const cyclicOut = new Set<string>()
  collectAttachmentIdsFromValue(cyclic, cyclicOut)
  assert.deepEqual([...cyclicOut], [idCycle])
  let deep: unknown = { attachmentId: idDeep }
  for (let index = 0; index < 200; index += 1) deep = { next: deep }
  const deepOut = new Set<string>()
  collectAttachmentIdsFromValue(deep, deepOut)
  assert.equal(deepOut.size, 0)
})

test('collectAttachmentIdsFromJsonl scans structured lines and recovers damaged lines', () => {
  const idUser = attachmentId(hashOf('11', 'a'))
  const idInbox = attachmentId(hashOf('22', 'b'))
  const idTool = attachmentId(hashOf('33', 'c'))
  const idPtc = attachmentId(hashOf('44', 'd'))
  const idHistory = attachmentId(hashOf('55', 'e'))
  const idCorrupt = attachmentId(hashOf('66', 'f'))
  const idArgs = attachmentId(hashOf('77', '0'))
  const idPlainText = attachmentId(hashOf('88', '1'))
  const idV0 = attachmentId(hashOf('90', '4'))
  const idV1 = attachmentId(hashOf('91', '5'))
  const idV2 = attachmentId(hashOf('92', '6'))
  const idV3 = attachmentId(hashOf('93', '7'))
  const lines = [
    JSON.stringify(userMessageEvent(idUser)),
    JSON.stringify({
      type: 'agent/inbox/spliced',
      data: {
        target: 'next-turn',
        start: 0,
        inserted: [
          {
            content: [
              {
                type: 'file',
                attachment: { attachmentId: idInbox, name: 'doc.txt' },
              },
            ],
          },
        ],
      },
    }),
    JSON.stringify({
      type: 'tool/result',
      data: {
        message: {
          content: [{ type: 'image', attachment: { attachmentId: idTool } }],
        },
      },
    }),
    JSON.stringify({
      type: 'tool/ptc-dispatch',
      data: { calls: [{ args: { attachmentId: idPtc } }] },
    }),
    JSON.stringify({
      type: 'user/message',
      version: 1,
      data: { message: { content: [{ attachmentId: idHistory }] } },
    }),
    JSON.stringify({
      type: 'user/message',
      version: 0,
      data: { message: { content: [{ image: { attachmentId: idV0 } }] } },
    }),
    JSON.stringify({
      type: 'user/message',
      version: 1,
      data: { attachmentId: idV1 },
    }),
    JSON.stringify({
      type: 'user/message',
      version: 2,
      data: { content: [{ attachment: { attachmentId: idV2 } }] },
    }),
    JSON.stringify({
      type: 'user/message',
      version: 3,
      data: { parts: [{ attachmentId: idV3 }] },
    }),
    JSON.stringify({
      type: 'tool/call',
      data: { arguments: JSON.stringify({ attachmentId: idArgs }) },
    }),
    JSON.stringify({ type: 'system/message', data: { text: idPlainText } }),
    `{"type":"user/message","data":{"broken":"attachmentId": "${idCorrupt}"`,
    '{"type":"user/message","data":{"note":"no references here"}}',
  ]
  const out = new Set<string>()
  collectAttachmentIdsFromJsonl(lines.join('\n'), out)
  assert.deepEqual(
    [...out].sort(),
    [
      idUser,
      idInbox,
      idTool,
      idPtc,
      idHistory,
      idV0,
      idV1,
      idV2,
      idV3,
      idCorrupt,
    ].sort(),
  )
  assert.equal(out.has(idArgs), false)
  assert.equal(out.has(idPlainText), false)
  assert.equal(
    ATTACHMENT_ID_PATTERN.test(attachmentId(hashOf('ab', 'c'))),
    true,
  )
  assert.equal(ATTACHMENT_ID_PATTERN.test('sha256:abc'), false)
  FALLBACK_LINE_REGEX.lastIndex = 0
})

test('AttachmentReferenceScanner scans live, multi-frame zstd, and old-generation logs', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-attachment-scan-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const sessionsRoot = join(root, 'sessions')
  const project = join(sessionsRoot, '--project--')
  const sessionDir = join(project, 'session-a')
  const latestPath = join(sessionDir, 'session.v4.jsonl.zstd')
  const oldPath = join(sessionDir, 'session.v3.jsonl.zstd')
  const idUser = attachmentId(hashOf('11', 'a'))
  const idInbox = attachmentId(hashOf('22', 'b'))
  const idOld = attachmentId(hashOf('33', 'c'))
  const idArgs = attachmentId(hashOf('44', 'd'))
  await writeZstdFrames(latestPath, [
    [
      '{"type":"session","version":4,"id":"session-a","createdAt":1000,"isSeeded":false,"delegationDepth":0}',
    ],
    [
      JSON.stringify(userMessageEvent(idUser)),
      JSON.stringify({
        type: 'agent/inbox/spliced',
        data: {
          inserted: [{ content: [{ attachment: { attachmentId: idInbox } }] }],
        },
      }),
      JSON.stringify({
        type: 'tool/call',
        data: { arguments: JSON.stringify({ attachmentId: idArgs }) },
      }),
    ],
  ])
  await writeZstdFrames(oldPath, [[JSON.stringify(userMessageEvent(idOld))]])
  const persistence = new FakePersistence([
    makeSnapshot('session-a', { path: latestPath, formatStatus: 'current' }),
  ])
  const scanner = new AttachmentReferenceScanner()
  const result = await scanner.scanReferences(
    makeScannerContext({ persistence }),
  )
  assert.equal(result.referencedIds.has(idUser), true)
  assert.equal(result.referencedIds.has(idInbox), true)
  assert.equal(result.referencedIds.has(idOld), true)
  assert.equal(result.referencedIds.has(idArgs), false)
  assert.equal(result.scannedSessions, 1)
  assert.deepEqual(result.unreadableSessions, [])
})

test('AttachmentReferenceScanner caches by mtime and size and invalidates on change', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-attachment-cache-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const sessionsRoot = join(root, 'sessions')
  const sessionDir = join(sessionsRoot, '--project--', 'session-cache')
  const logPath = join(sessionDir, 'session.v4.jsonl')
  const idA = attachmentId(hashOf('aa', '1'))
  const idB = attachmentId(hashOf('bb', '2'))
  const idC = attachmentId(hashOf('cc', '3'))
  const fixedMtime = 1_700_000_000_000
  await writeFixtureFile(
    logPath,
    JSON.stringify(userMessageEvent(idA)) + '\n',
    {
      mtimeMs: fixedMtime,
    },
  )
  const persistence = new FakePersistence([
    makeSnapshot('session-cache', { path: logPath, formatStatus: 'current' }),
  ])
  const scanner = new AttachmentReferenceScanner()
  const ctx = makeScannerContext({ persistence })
  const first = await scanner.scanReferences(ctx)
  assert.equal(first.referencedIds.has(idA), true)
  assert.equal(first.referencedIds.has(idB), false)

  const contentB = JSON.stringify(userMessageEvent(idB)) + '\n'
  assert.equal(Buffer.byteLength(contentB), (await stat(logPath)).size)
  await writeFile(logPath, contentB)
  await setTimes(logPath, fixedMtime)
  const second = await scanner.scanReferences(ctx)
  assert.equal(second.referencedIds.has(idA), true)
  assert.equal(second.referencedIds.has(idB), false)

  await setTimes(logPath, fixedMtime + 1000)
  const third = await scanner.scanReferences(ctx)
  assert.equal(third.referencedIds.has(idA), false)
  assert.equal(third.referencedIds.has(idB), true)

  const contentC = JSON.stringify(userMessageEvent(idC)) + '\n'
  await writeFile(logPath, contentC + '\n')
  await setTimes(logPath, fixedMtime + 1000)
  const fourth = await scanner.scanReferences(ctx)
  assert.equal(fourth.referencedIds.has(idB), false)
  assert.equal(fourth.referencedIds.has(idC), true)
})

test('AttachmentReferenceScanner reports unreadable zstd logs and continues', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-attachment-bad-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const sessionsRoot = join(root, 'sessions')
  const badPath = join(
    sessionsRoot,
    '--project--',
    'bad',
    'session.v4.jsonl.zstd',
  )
  const goodPath = join(sessionsRoot, '--project--', 'good', 'session.v4.jsonl')
  const idGood = attachmentId(hashOf('11', 'a'))
  await writeFixtureFile(badPath, Buffer.from('definitely not zstd'))
  await writeFixtureFile(
    goodPath,
    JSON.stringify(userMessageEvent(idGood)) + '\n',
  )
  const persistence = new FakePersistence([
    makeSnapshot('bad', { path: badPath, formatStatus: 'current' }),
    makeSnapshot('good', { path: goodPath, formatStatus: 'current' }),
  ])
  const scanner = new AttachmentReferenceScanner()
  const result = await scanner.scanReferences(
    makeScannerContext({ persistence }),
  )
  assert.equal(result.referencedIds.has(idGood), true)
  assert.equal(result.unreadableSessions.length, 1)
  assert.equal(result.unreadableSessions[0]?.sessionId, 'bad')
  assert.equal(result.unreadableSessions[0]?.path, badPath)
  assert.equal(result.scannedSessions, 2)
})

test('AttachmentReferenceScanner discovers skipped session dirs on disk and extra roots', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-attachment-fallback-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const sessionsRoot = join(root, 'sessions')
  const knownPath = join(
    sessionsRoot,
    '--project--',
    'known',
    'session.v4.jsonl',
  )
  const orphanPath = join(
    sessionsRoot,
    '--project--',
    'orphan',
    'session.v4.jsonl.zstd',
  )
  const extraRoot = join(root, 'extra-sessions')
  const extraPath = join(
    extraRoot,
    '--other--',
    'extra',
    'session.v4.jsonl.zstd',
  )
  const idKnown = attachmentId(hashOf('11', 'a'))
  const idOrphan = attachmentId(hashOf('22', 'b'))
  const idExtra = attachmentId(hashOf('33', 'c'))
  await writeFixtureFile(
    knownPath,
    JSON.stringify(userMessageEvent(idKnown)) + '\n',
  )
  await writeZstdFrames(orphanPath, [
    [JSON.stringify(userMessageEvent(idOrphan))],
  ])
  await writeZstdFrames(extraPath, [
    [JSON.stringify(userMessageEvent(idExtra))],
  ])
  const persistence = new FakePersistence([
    makeSnapshot('known', { path: knownPath, formatStatus: 'current' }),
  ])
  const scanner = new AttachmentReferenceScanner()
  const result = await scanner.scanReferences(
    makeScannerContext({ persistence }),
    { extraSessionRoots: [extraRoot] },
  )
  assert.equal(result.referencedIds.has(idKnown), true)
  assert.equal(result.referencedIds.has(idOrphan), true)
  assert.equal(result.referencedIds.has(idExtra), true)
  assert.equal(result.scannedSessions, 3)
})

test('AttachmentReferenceScanner reads live sessions, non-JSONL snapshots, and inbox rows only', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-attachment-sources-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const idLive = attachmentId(hashOf('11', 'a'))
  const idOpen = attachmentId(hashOf('22', 'b'))
  const idInbox = attachmentId(hashOf('33', 'c'))
  const idSystem = attachmentId(hashOf('44', 'd'))
  const idSystemProperty = attachmentId(hashOf('55', 'e'))
  const idBroken = attachmentId(hashOf('66', 'f'))
  const events: unknown[] = [userMessageEvent(idOpen)]
  const log: string[] = []
  const persistence = new FakePersistence([
    makeSnapshot('sqlite', { noLocation: true, formatStatus: 'current' }),
    makeSnapshot('broken', { noLocation: true, formatStatus: 'current' }),
  ])
  persistence.openImpl = async (id, _access) => {
    if (String(id) === 'broken') throw new Error('open failed')
    return makeHandle(id, makeHeader(String(id)), events, log)
  }
  const liveSessions: LiveSessionStub[] = [
    {
      id: 'live-1',
      readEvents: async () => [userMessageEvent(idLive)],
    },
  ]
  const projcacheRows: unknown[] = [
    {
      identity: {},
      rows: {
        inbox: {
          ver: 3,
          seq: 1,
          val: {
            queues: {
              'next-turn': [
                {
                  content: [
                    { type: 'image', attachment: { attachmentId: idInbox } },
                  ],
                },
              ],
              'next-step': [],
            },
            claim: { pending: [], interrupted: [] },
          },
        },
        systemSections: {
          ver: 4,
          seq: 1,
          val: {
            sections: [
              { text: `"attachmentId":"${idSystem}"` },
              { attachmentId: idSystemProperty },
            ],
          },
        },
      },
    },
  ]
  const scanner = new AttachmentReferenceScanner()
  const result = await scanner.scanReferences(
    makeScannerContext({ persistence, liveSessions, projcacheRows }),
  )
  assert.equal(result.referencedIds.has(idLive), true)
  assert.equal(result.referencedIds.has(idOpen), true)
  assert.equal(result.referencedIds.has(idInbox), true)
  assert.equal(result.referencedIds.has(idSystem), false)
  assert.equal(result.referencedIds.has(idSystemProperty), false)
  assert.equal(result.referencedIds.has(idBroken), false)
  assert.deepEqual(log, ['read:sqlite', 'close:sqlite'])
  assert.equal(result.unreadableSessions.length, 1)
  assert.equal(result.unreadableSessions[0]?.sessionId, 'broken')
  assert.equal(result.scannedSessions, 3)
})

test('normalizeGraceMinutes validates and clamps values', () => {
  assert.equal(normalizeGraceMinutes(undefined), DEFAULT_GRACE_MINUTES)
  assert.equal(normalizeGraceMinutes(0), 0)
  assert.equal(normalizeGraceMinutes(12.5), 12.5)
  assert.equal(
    normalizeGraceMinutes(MAX_GRACE_MINUTES + 100),
    MAX_GRACE_MINUTES,
  )
  for (const invalid of [-1, Number.NaN, Number.POSITIVE_INFINITY, '5', null]) {
    assert.throws(
      () => normalizeGraceMinutes(invalid),
      (error: unknown) =>
        error instanceof SessionManagerError &&
        error.code === 'invalid_request',
    )
  }
})

test('scanAttachments classifies objects, honors grace periods, and probes images', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-attachment-svc-scan-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const attachmentRoot = join(root, 'attachments')
  const sessionsRoot = join(root, 'sessions')
  const hashImgOld = hashOf('aa', '0')
  const hashImgRecent = hashOf('bb', '1')
  const hashImgRef = hashOf('cc', '2')
  const hashFileHard = hashOf('dd', '3')
  const hashFileOnly = hashOf('ee', '4')
  const hashSymlink = hashOf('ff', '5')
  const png = makePng(12, 34)
  await writeFixtureFile(
    join(attachmentRoot, 'objects', hashImgOld.slice(0, 2), hashImgOld),
    png,
    { mode: 0o400, mtimeMs: OLD_MS },
  )
  await writeFixtureFile(
    join(attachmentRoot, 'objects', hashImgRecent.slice(0, 2), hashImgRecent),
    png,
    { mtimeMs: RECENT_MS },
  )
  await writeFixtureFile(
    join(attachmentRoot, 'objects', hashImgRef.slice(0, 2), hashImgRef),
    png,
    { mtimeMs: OLD_MS },
  )
  const fileHardCanonical = join(
    attachmentRoot,
    'file-objects',
    hashFileHard.slice(0, 2),
    hashFileHard,
  )
  await writeFixtureFile(fileHardCanonical, 'x'.repeat(120), {
    mtimeMs: OLD_MS,
  })
  for (const aliasName of ['beta.txt', 'alpha.txt']) {
    const aliasPath = join(
      attachmentRoot,
      'files',
      hashFileHard.slice(0, 2),
      hashFileHard,
      aliasName,
    )
    await mkdir(dirname(aliasPath), { recursive: true })
    await link(fileHardCanonical, aliasPath)
  }
  await setTimes(fileHardCanonical, OLD_MS)
  await chmod(fileHardCanonical, 0o400)
  const fileOnlyAlias = join(
    attachmentRoot,
    'files',
    hashFileOnly.slice(0, 2),
    hashFileOnly,
    'only.txt',
  )
  await writeFixtureFile(fileOnlyAlias, 'y'.repeat(10), { mtimeMs: OLD_MS })
  await writeFixtureFile(join(attachmentRoot, 'tmp', 'staging-file'), 'tmp', {
    mtimeMs: OLD_MS,
  })
  const target = join(root, 'outside.png')
  await writeFixtureFile(target, png)
  const symlinkPath = join(
    attachmentRoot,
    'objects',
    hashSymlink.slice(0, 2),
    hashSymlink,
  )
  await mkdir(dirname(symlinkPath), { recursive: true })
  await symlink(target, symlinkPath)
  await writeFixtureFile(
    join(attachmentRoot, 'objects', 'aa', 'not-a-hash'),
    png,
    { mtimeMs: OLD_MS },
  )
  const refLog = join(
    sessionsRoot,
    '--project--',
    'session-ref',
    'session.v4.jsonl',
  )
  await writeFixtureFile(
    refLog,
    JSON.stringify(userMessageEvent(attachmentId(hashImgRef))) + '\n',
  )
  const persistence = new FakePersistence([
    makeSnapshot('session-ref', { path: refLog, formatStatus: 'current' }),
  ])
  const ctx = makeServiceContext({
    persistence,
    runningAgents: ['running-1'],
    idleAgents: ['idle-1'],
  })
  const service = new AttachmentCleanupService(ctx, {
    rootOverride: attachmentRoot,
    now: () => NOW_MS,
  })
  const result = await service.scanAttachments()
  assert.equal(result.supported, true)
  assert.equal(result.unsupportedReason, null)
  assert.equal(result.rootPath, attachmentRoot)
  assert.equal(result.gracePeriodMinutes, 60)
  assert.equal(result.totalObjects, 5)
  assert.equal(result.totalBytes, png.length * 3 + 120 + 10)
  assert.equal(result.referencedCount, 1)
  assert.equal(result.runningSessionCount, 1)
  assert.equal(result.scannedSessions, 1)
  assert.equal(result.durationMs, 0)
  assert.equal(result.scannedAt, NOW_MS)
  assert.deepEqual(result.unreadableSessions, [])
  assert.equal(result.unreferencedCount, 3)
  assert.equal(result.unreferencedBytes, 120 + png.length + 10)
  assert.deepEqual(
    result.unreferenced.map((item) => item.attachmentId),
    [
      attachmentId(hashFileHard),
      attachmentId(hashImgOld),
      attachmentId(hashFileOnly),
    ],
  )
  const fileHardItem = result.unreferenced[0]
  assert.equal(fileHardItem?.kind, 'file')
  assert.equal(fileHardItem?.sizeBytes, 120)
  assert.deepEqual(fileHardItem?.fileNames, ['alpha.txt', 'beta.txt'])
  assert.equal(fileHardItem?.previewable, false)
  assert.equal(fileHardItem?.mediaType, null)
  assert.equal(fileHardItem?.width, null)
  assert.equal(fileHardItem?.height, null)
  assert.equal(fileHardItem?.inGracePeriod, false)
  assert.equal(fileHardItem?.path, fileHardCanonical)
  const imageItem = result.unreferenced[1]
  assert.equal(imageItem?.kind, 'image')
  assert.equal(imageItem?.mediaType, 'image/png')
  assert.equal(imageItem?.width, 12)
  assert.equal(imageItem?.height, 34)
  assert.equal(imageItem?.previewable, true)
  const fileOnlyItem = result.unreferenced[2]
  assert.equal(fileOnlyItem?.kind, 'file')
  assert.deepEqual(fileOnlyItem?.fileNames, ['only.txt'])
  assert.equal(fileOnlyItem?.path, fileOnlyAlias)
  assert.equal(result.protectedRecentCount, 1)
  assert.equal(result.protectedRecentBytes, png.length)
  assert.equal(
    result.protectedRecent[0]?.attachmentId,
    attachmentId(hashImgRecent),
  )
  assert.equal(result.protectedRecent[0]?.inGracePeriod, true)
  assert.equal(result.protectedRecent[0]?.previewable, true)
  assert.equal(
    result.unreferenced.some(
      (item) => item.attachmentId === attachmentId(hashImgRef),
    ),
    false,
  )
  assert.equal(
    result.unreferenced.some(
      (item) => item.attachmentId === attachmentId(hashSymlink),
    ),
    false,
  )

  const shortGrace = await service.scanAttachments({ graceMinutes: 5 })
  assert.equal(shortGrace.protectedRecentCount, 0)
  assert.equal(shortGrace.unreferencedCount, 4)
  const zeroGrace = await service.scanAttachments({ graceMinutes: 0 })
  assert.equal(zeroGrace.gracePeriodMinutes, 0)
  assert.equal(zeroGrace.protectedRecentCount, 0)
  assert.equal(zeroGrace.unreferencedCount, 4)
})

test('scanAttachments degrades gracefully when no local attachment store exists', async () => {
  const ctx = makeServiceContext({})
  const unsupported = new AttachmentCleanupService(ctx)
  assert.equal(unsupported.isSupported(), false)
  assert.equal(unsupported.resolveAttachmentRoot(), null)
  const result = await unsupported.scanAttachments()
  assert.equal(result.supported, false)
  assert.equal(result.rootPath, null)
  assert.equal(typeof result.unsupportedReason, 'string')
  assert.equal(result.gracePeriodMinutes, 60)
  assert.equal(result.totalObjects, 0)
  assert.equal(result.totalBytes, 0)
  assert.equal(result.referencedCount, 0)
  assert.deepEqual(result.unreferenced, [])
  assert.deepEqual(result.protectedRecent, [])
  assert.equal(result.unreferencedCount, 0)
  assert.equal(result.protectedRecentCount, 0)
  assert.equal(result.scannedSessions, 0)
  assert.deepEqual(result.unreadableSessions, [])
  const badRoot = new AttachmentCleanupService(
    makeServiceContext({ attachmentsService: { root: '' } }),
  )
  assert.equal(badRoot.isSupported(), false)
  const nonStringRoot = new AttachmentCleanupService(
    makeServiceContext({ attachmentsService: { root: 42 } }),
  )
  assert.equal(nonStringRoot.isSupported(), false)
  const fromService = new AttachmentCleanupService(
    makeServiceContext({ attachmentsService: { root: '/from-service' } }),
  )
  assert.equal(fromService.resolveAttachmentRoot(), '/from-service')
  const overridden = new AttachmentCleanupService(
    makeServiceContext({ attachmentsService: { root: '/from-service' } }),
    { rootOverride: '/from-override' },
  )
  assert.equal(overridden.resolveAttachmentRoot(), '/from-override')
})

test('cleanAttachments validates requests, skips invalid or missing ids, and rejects unsupported backends', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-attachment-svc-validate-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const service = new AttachmentCleanupService(makeServiceContext({}), {
    rootOverride: root,
    now: () => NOW_MS,
  })
  const badRequests: unknown[] = [
    {},
    { attachmentIds: [] },
    { attachmentIds: 'sha256:abc' },
    { attachmentIds: [''] },
    { attachmentIds: ['   '] },
    { attachmentIds: [123] },
    { attachmentIds: [attachmentId(hashOf('aa', '0'))], graceMinutes: -1 },
    {
      attachmentIds: [attachmentId(hashOf('aa', '0'))],
      graceMinutes: Number.NaN,
    },
    {
      attachmentIds: [attachmentId(hashOf('aa', '0'))],
      graceMinutes: Number.POSITIVE_INFINITY,
    },
  ]
  for (const request of badRequests) {
    await assert.rejects(
      () => service.cleanAttachments(request as CleanAttachmentsRequest),
      (error: unknown) => {
        assert.ok(error instanceof SessionManagerError)
        assert.equal(error.code, 'invalid_request')
        return true
      },
    )
  }
  const missingId = attachmentId(hashOf('ab', '1'))
  const result = await service.cleanAttachments({
    attachmentIds: ['not-a-sha', missingId, missingId],
  })
  assert.deepEqual(result.deletedIds, [])
  assert.equal(result.deletedFiles, 0)
  assert.equal(result.freedBytes, 0)
  assert.deepEqual(
    result.skipped.map((skip) => skip.reason),
    ['invalid_id', 'not_found'],
  )
  assert.equal(result.skipped[0]?.attachmentId, 'not-a-sha')
  assert.equal(result.skipped[1]?.attachmentId, missingId)
  assert.deepEqual(result.errors, [])

  const unsupported = new AttachmentCleanupService(makeServiceContext({}))
  await assert.rejects(
    () => unsupported.cleanAttachments({ attachmentIds: [missingId] }),
    (error: unknown) => error instanceof UnsupportedBackendError,
  )
  await assert.rejects(
    () => unsupported.readPreview(missingId),
    (error: unknown) => error instanceof UnsupportedBackendError,
  )
})

test('cleanAttachments blocks while an agent is running', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-attachment-svc-running-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const hash = hashOf('aa', '0')
  const path = join(root, 'objects', hash.slice(0, 2), hash)
  await writeFixtureFile(path, makePng(4, 4), { mtimeMs: OLD_MS })
  const service = new AttachmentCleanupService(
    makeServiceContext({
      runningAgents: ['busy-session'],
      idleAgents: ['idle'],
    }),
    { rootOverride: root, now: () => NOW_MS },
  )
  await assert.rejects(
    () => service.cleanAttachments({ attachmentIds: [attachmentId(hash)] }),
    (error: unknown) => {
      assert.ok(error instanceof SessionActiveError)
      assert.equal(error.code, 'session_active')
      const blockers = error.details?.blockers as
        Array<{ kind: string; sessionId: string }> | undefined
      assert.equal(blockers?.length, 1)
      assert.equal(blockers?.[0]?.kind, 'agent_running')
      assert.equal(blockers?.[0]?.sessionId, 'busy-session')
      return true
    },
  )
  assert.equal(await exists(path), true)
})

test('cleanAttachments re-checks fresh references and protects grace-period objects', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-attachment-svc-fresh-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const attachmentRoot = join(root, 'attachments')
  const hashFresh = hashOf('aa', '0')
  const hashRecent = hashOf('bb', '1')
  const freshPath = join(
    attachmentRoot,
    'objects',
    hashFresh.slice(0, 2),
    hashFresh,
  )
  const recentPath = join(
    attachmentRoot,
    'objects',
    hashRecent.slice(0, 2),
    hashRecent,
  )
  await writeFixtureFile(freshPath, makePng(6, 7), { mtimeMs: OLD_MS })
  await writeFixtureFile(recentPath, makePng(8, 9), { mtimeMs: RECENT_MS })
  const liveSessions: LiveSessionStub[] = []
  const service = new AttachmentCleanupService(
    makeServiceContext({ liveSessions }),
    { rootOverride: attachmentRoot, now: () => NOW_MS },
  )
  const before = await service.scanAttachments()
  assert.equal(before.referencedCount, 0)
  liveSessions.push({
    id: 'live-new-ref',
    readEvents: async () => [userMessageEvent(attachmentId(hashFresh))],
  })
  const result = await service.cleanAttachments({
    attachmentIds: [attachmentId(hashFresh), attachmentId(hashRecent)],
  })
  assert.deepEqual(result.deletedIds, [])
  assert.equal(result.deletedFiles, 0)
  assert.equal(result.freedBytes, 0)
  assert.deepEqual(
    result.skipped.map((skip) => skip.reason),
    ['referenced', 'in_grace_period'],
  )
  assert.equal(await exists(freshPath), true)
  assert.equal(await exists(recentPath), true)
  const zeroGrace = await service.cleanAttachments({
    attachmentIds: [attachmentId(hashRecent)],
    graceMinutes: 0,
  })
  assert.deepEqual(zeroGrace.deletedIds, [attachmentId(hashRecent)])
  assert.equal(await exists(recentPath), false)
})

test('cleanAttachments requires explicit acknowledgment for unreadable sessions', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-attachment-svc-unreadable-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const attachmentRoot = join(root, 'attachments')
  const sessionsRoot = join(root, 'sessions')
  const hash = hashOf('aa', '0')
  const objectPath = join(attachmentRoot, 'objects', hash.slice(0, 2), hash)
  await writeFixtureFile(objectPath, makePng(5, 5), { mtimeMs: OLD_MS })
  const badPath = join(
    sessionsRoot,
    '--project--',
    'bad',
    'session.v4.jsonl.zstd',
  )
  await writeFixtureFile(badPath, Buffer.from('broken zstd payload'))
  const persistence = new FakePersistence([
    makeSnapshot('bad', { path: badPath, formatStatus: 'current' }),
  ])
  const service = new AttachmentCleanupService(
    makeServiceContext({ persistence }),
    { rootOverride: attachmentRoot, now: () => NOW_MS },
  )
  await assert.rejects(
    () =>
      service.cleanAttachments({
        attachmentIds: [attachmentId(hash)],
      }),
    (error: unknown) => {
      assert.ok(error instanceof UnreadableSessionsError)
      assert.equal(error.code, 'unreadable_sessions')
      const warnings = error.details?.unreadableSessions as
        Array<{ sessionId: string; path: string | null }> | undefined
      assert.equal(warnings?.length, 1)
      assert.equal(warnings?.[0]?.sessionId, 'bad')
      assert.equal(warnings?.[0]?.path, badPath)
      return true
    },
  )
  assert.equal(await exists(objectPath), true)
  const allowed = await service.cleanAttachments({
    attachmentIds: [attachmentId(hash)],
    allowUnreadableSessions: true,
  })
  assert.deepEqual(allowed.deletedIds, [attachmentId(hash)])
  assert.equal(await exists(objectPath), false)
})

test('cleanAttachments deletes read-only objects and hardlink aliases and removes empty dirs', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-attachment-svc-delete-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const hashImage = hashOf('aa', '0')
  const hashFile = hashOf('bb', '1')
  const hashAliasOnly = hashOf('cc', '2')
  const imageBytes = makePng(10, 20)
  const imagePath = join(root, 'objects', hashImage.slice(0, 2), hashImage)
  const fileCanonical = join(
    root,
    'file-objects',
    hashFile.slice(0, 2),
    hashFile,
  )
  const aliasOnlyPath = join(
    root,
    'files',
    hashAliasOnly.slice(0, 2),
    hashAliasOnly,
    'only.bin',
  )
  await writeFixtureFile(imagePath, imageBytes, { mtimeMs: OLD_MS })
  await writeFixtureFile(fileCanonical, 'f'.repeat(70), { mtimeMs: OLD_MS })
  const aliasA = join(root, 'files', hashFile.slice(0, 2), hashFile, 'a.txt')
  const aliasB = join(root, 'files', hashFile.slice(0, 2), hashFile, 'b.txt')
  await mkdir(dirname(aliasA), { recursive: true })
  await link(fileCanonical, aliasA)
  await link(fileCanonical, aliasB)
  await setTimes(fileCanonical, OLD_MS)
  await writeFixtureFile(aliasOnlyPath, 'g'.repeat(15), { mtimeMs: OLD_MS })
  await chmod(imagePath, 0o400)
  await chmod(fileCanonical, 0o400)
  await chmod(aliasOnlyPath, 0o400)
  const service = new AttachmentCleanupService(makeServiceContext({}), {
    rootOverride: root,
    now: () => NOW_MS,
  })
  const result = await service.cleanAttachments({
    attachmentIds: [
      attachmentId(hashImage),
      attachmentId(hashFile),
      attachmentId(hashAliasOnly),
    ],
  })
  assert.deepEqual(result.deletedIds, [
    attachmentId(hashImage),
    attachmentId(hashFile),
    attachmentId(hashAliasOnly),
  ])
  assert.equal(result.deletedFiles, 5)
  assert.equal(result.freedBytes, imageBytes.length + 70 + 15)
  assert.deepEqual(result.skipped, [])
  assert.deepEqual(result.errors, [])
  for (const path of [
    imagePath,
    fileCanonical,
    aliasA,
    aliasB,
    aliasOnlyPath,
  ]) {
    assert.equal(await exists(path), false, path)
  }
  for (const dir of [
    join(root, 'objects', hashImage.slice(0, 2)),
    join(root, 'file-objects', hashFile.slice(0, 2)),
    join(root, 'files', hashFile.slice(0, 2), hashFile),
    join(root, 'files', hashFile.slice(0, 2)),
    join(root, 'files', hashAliasOnly.slice(0, 2), hashAliasOnly),
    join(root, 'files', hashAliasOnly.slice(0, 2)),
  ]) {
    assert.equal(await exists(dir), false, dir)
  }
})

test('cleanAttachments rejects concurrent runs and releases the lock afterwards', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-attachment-svc-busy-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const hash = hashOf('aa', '0')
  const path = join(root, 'objects', hash.slice(0, 2), hash)
  await writeFixtureFile(path, makePng(3, 3), { mtimeMs: OLD_MS })
  let releaseList!: () => void
  const listGate = new Promise<void>((resolve) => {
    releaseList = resolve
  })
  let listStartedResolve!: () => void
  const listStarted = new Promise<void>((resolve) => {
    listStartedResolve = resolve
  })
  const persistence = new FakePersistence([])
  persistence.listImpl = async () => {
    listStartedResolve()
    await listGate
    return []
  }
  const service = new AttachmentCleanupService(
    makeServiceContext({ persistence }),
    { rootOverride: root, now: () => NOW_MS },
  )
  const first = service.cleanAttachments({
    attachmentIds: [attachmentId(hash)],
  })
  await listStarted
  await assert.rejects(
    () => service.cleanAttachments({ attachmentIds: [attachmentId(hash)] }),
    (error: unknown) => error instanceof AttachmentCleanupInProgressError,
  )
  releaseList()
  const firstResult = await first
  assert.deepEqual(firstResult.deletedIds, [attachmentId(hash)])
  assert.equal(await exists(path), false)
  const after = await service.cleanAttachments({
    attachmentIds: [attachmentId(hashOf('bb', '1'))],
  })
  assert.equal(after.skipped[0]?.reason, 'not_found')
})

test('readPreview returns image bytes and rejects invalid, missing, or non-image objects', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-attachment-svc-preview-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const hashImage = hashOf('aa', '0')
  const hashText = hashOf('bb', '1')
  const hashMissing = hashOf('cc', '2')
  const hashSymlink = hashOf('dd', '3')
  const png = makePng(24, 25)
  const imagePath = join(root, 'objects', hashImage.slice(0, 2), hashImage)
  await writeFixtureFile(imagePath, png)
  await writeFixtureFile(
    join(root, 'objects', hashText.slice(0, 2), hashText),
    'plain text',
  )
  const target = join(root, 'target.png')
  await writeFixtureFile(target, png)
  const symlinkPath = join(
    root,
    'objects',
    hashSymlink.slice(0, 2),
    hashSymlink,
  )
  await mkdir(dirname(symlinkPath), { recursive: true })
  await symlink(target, symlinkPath)
  const service = new AttachmentCleanupService(makeServiceContext({}), {
    rootOverride: root,
    now: () => NOW_MS,
  })
  const preview = await service.readPreview(attachmentId(hashImage))
  assert.equal(preview.mediaType, 'image/png')
  assert.deepEqual(Buffer.from(preview.bytes), png)
  for (const invalid of [
    '',
    'sha256:short',
    `sha256:${'A'.repeat(64)}`,
    '../etc/passwd',
    `sha256:${'../'.repeat(22)}`,
  ]) {
    await assert.rejects(
      () => service.readPreview(invalid),
      (error: unknown) => {
        assert.ok(error instanceof SessionManagerError)
        assert.equal(error.code, 'invalid_request')
        return true
      },
    )
  }
  for (const id of [
    attachmentId(hashMissing),
    attachmentId(hashText),
    attachmentId(hashSymlink),
  ]) {
    await assert.rejects(
      () => service.readPreview(id),
      (error: unknown) => {
        assert.ok(error instanceof AttachmentNotFoundError)
        assert.equal(error.code, 'attachment_not_found')
        return true
      },
    )
  }
  const readBytes = await readFile(imagePath)
  assert.deepEqual(readBytes, png)
})
