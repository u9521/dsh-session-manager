/**
 * Zero-dependency image header probing for the four normalized DSH image
 * formats (PNG, GIF, WebP, JPEG). Only the first 64 KiB of a file is read.
 */
import { open } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'

/** Probed image metadata; unknown fields stay null. */
export interface ImageProbeResult {
  mediaType: string | null
  width: number | null
  height: number | null
}

const UNKNOWN: ImageProbeResult = {
  mediaType: null,
  width: null,
  height: null,
}

const PROBE_BYTES = 65536

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const

function matchesBytes(
  buf: Uint8Array,
  offset: number,
  expected: readonly number[],
): boolean {
  if (offset < 0 || buf.length < offset + expected.length) return false
  for (let index = 0; index < expected.length; index += 1) {
    if (buf[offset + index] !== expected[index]) return false
  }
  return true
}

function matchesAscii(
  buf: Uint8Array,
  offset: number,
  expected: string,
): boolean {
  if (buf.length < offset + expected.length) return false
  for (let index = 0; index < expected.length; index += 1) {
    if (buf[offset + index] !== expected.charCodeAt(index)) return false
  }
  return true
}

function readU16BE(buf: Uint8Array, offset: number): number {
  return (buf[offset] << 8) | buf[offset + 1]
}

function readU16LE(buf: Uint8Array, offset: number): number {
  return buf[offset] | (buf[offset + 1] << 8)
}

function readU24LE(buf: Uint8Array, offset: number): number {
  return buf[offset] | (buf[offset + 1] << 8) | (buf[offset + 2] << 16)
}

function readU32BE(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset] << 24) |
      (buf[offset + 1] << 16) |
      (buf[offset + 2] << 8) |
      buf[offset + 3]) >>>
    0
  )
}

function readU32LE(buf: Uint8Array, offset: number): number {
  return (
    (buf[offset] |
      (buf[offset + 1] << 8) |
      (buf[offset + 2] << 16) |
      (buf[offset + 3] << 24)) >>>
    0
  )
}

function probePng(buf: Uint8Array): ImageProbeResult {
  if (buf.length < 24) {
    return { mediaType: 'image/png', width: null, height: null }
  }
  return {
    mediaType: 'image/png',
    width: readU32BE(buf, 16),
    height: readU32BE(buf, 20),
  }
}

function probeGif(buf: Uint8Array): ImageProbeResult {
  if (buf.length < 10) {
    return { mediaType: 'image/gif', width: null, height: null }
  }
  return {
    mediaType: 'image/gif',
    width: readU16LE(buf, 6),
    height: readU16LE(buf, 8),
  }
}

function probeWebp(buf: Uint8Array): ImageProbeResult {
  if (buf.length < 16) {
    return { mediaType: 'image/webp', width: null, height: null }
  }
  if (matchesAscii(buf, 12, 'VP8 ')) {
    let start = -1
    if (
      buf.length >= 30 &&
      buf[23] === 0x9d &&
      buf[24] === 0x01 &&
      buf[25] === 0x2a
    ) {
      start = 23
    } else {
      const limit = Math.min(buf.length - 7, 36)
      for (let index = 20; index <= limit; index += 1) {
        if (
          buf[index] === 0x9d &&
          buf[index + 1] === 0x01 &&
          buf[index + 2] === 0x2a
        ) {
          start = index
          break
        }
      }
    }
    if (start >= 0) {
      return {
        mediaType: 'image/webp',
        width: readU16LE(buf, start + 3) & 0x3fff,
        height: readU16LE(buf, start + 5) & 0x3fff,
      }
    }
    return { mediaType: 'image/webp', width: null, height: null }
  }
  if (matchesAscii(buf, 12, 'VP8L')) {
    if (buf.length >= 25 && buf[20] === 0x2f) {
      const bits = readU32LE(buf, 21)
      return {
        mediaType: 'image/webp',
        width: (bits & 0x3fff) + 1,
        height: ((bits >>> 14) & 0x3fff) + 1,
      }
    }
    return { mediaType: 'image/webp', width: null, height: null }
  }
  if (matchesAscii(buf, 12, 'VP8X')) {
    if (buf.length >= 30) {
      return {
        mediaType: 'image/webp',
        width: readU24LE(buf, 24) + 1,
        height: readU24LE(buf, 27) + 1,
      }
    }
    return { mediaType: 'image/webp', width: null, height: null }
  }
  return { mediaType: 'image/webp', width: null, height: null }
}

function isJpegStandaloneMarker(marker: number): boolean {
  return marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)
}

function isJpegSofMarker(marker: number): boolean {
  return (
    marker >= 0xc0 &&
    marker <= 0xcf &&
    marker !== 0xc4 &&
    marker !== 0xc8 &&
    marker !== 0xcc
  )
}

function probeJpeg(buf: Uint8Array): ImageProbeResult {
  const length = buf.length
  let position = 2
  while (position + 1 < length) {
    if (buf[position] !== 0xff) {
      position += 1
      continue
    }
    let markerPosition = position + 1
    while (markerPosition < length && buf[markerPosition] === 0xff) {
      markerPosition += 1
    }
    if (markerPosition >= length) break
    const marker = buf[markerPosition]
    if (marker === 0x00) {
      position = markerPosition + 1
      continue
    }
    if (marker === 0xd9 || marker === 0xda) break
    if (isJpegStandaloneMarker(marker)) {
      position = markerPosition + 1
      continue
    }
    if (markerPosition + 2 >= length) break
    const segmentLength = readU16BE(buf, markerPosition + 1)
    if (segmentLength < 2) break
    if (isJpegSofMarker(marker)) {
      if (segmentLength < 7 || markerPosition + 7 >= length) {
        return { mediaType: 'image/jpeg', width: null, height: null }
      }
      return {
        mediaType: 'image/jpeg',
        height: readU16BE(buf, markerPosition + 4),
        width: readU16BE(buf, markerPosition + 6),
      }
    }
    position = markerPosition + 1 + segmentLength
  }
  return { mediaType: 'image/jpeg', width: null, height: null }
}

/**
 * Probe one encoded image buffer without decoding pixels.
 * @param buf - complete encoded bytes, or at least the leading header bytes.
 * @returns the detected media type and intrinsic dimensions when readable.
 */
export function probeImageBuffer(buf: Uint8Array): ImageProbeResult {
  if (buf.length === 0) return UNKNOWN
  if (matchesBytes(buf, 0, PNG_SIGNATURE)) return probePng(buf)
  if (matchesAscii(buf, 0, 'GIF87a') || matchesAscii(buf, 0, 'GIF89a')) {
    return probeGif(buf)
  }
  if (matchesAscii(buf, 0, 'RIFF') && matchesAscii(buf, 8, 'WEBP')) {
    return probeWebp(buf)
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xd8) {
    return probeJpeg(buf)
  }
  return UNKNOWN
}

/**
 * Probe one image file by reading at most its first 64 KiB.
 * @param filePath - absolute host path of the object file.
 * @returns probed metadata; unreadable files yield all-null metadata.
 */
export async function probeImageFile(
  filePath: string,
): Promise<ImageProbeResult> {
  let handle: FileHandle | undefined
  try {
    handle = await open(filePath, 'r')
    const buffer = Buffer.allocUnsafe(PROBE_BYTES)
    let total = 0
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        total,
        buffer.length - total,
        total,
      )
      if (bytesRead <= 0) break
      total += bytesRead
    }
    return probeImageBuffer(buffer.subarray(0, total))
  } catch {
    // Missing or unreadable files yield unknown metadata instead of throwing.
    return UNKNOWN
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close()
      } catch {
        // Best-effort close; the probe result is already determined.
      }
    }
  }
}
