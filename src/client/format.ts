/**
 * Pure formatting helpers shared by the Session Manager panel.
 *
 * Kept free of React, DOM, and locale dependencies so they are trivially
 * testable and safe to reuse across every management section.
 */

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'] as const

/**
 * Format a byte count with binary units (1 KB = 1024 B).
 * @param bytes - raw byte count; non-finite or non-positive values render as `0 B`.
 * @returns compact human-readable size such as `1.5 KB` or `2.25 MB`.
 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const exponent = Math.min(
    Math.floor(Math.log(bytes) / Math.log(1024)),
    BYTE_UNITS.length - 1,
  )
  const unit = BYTE_UNITS[exponent] ?? 'B'
  if (exponent === 0) return `${Math.round(bytes)} B`
  const value = bytes / 1024 ** exponent
  const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2
  const text = value
    .toFixed(digits)
    .replace(/\.0+$/, '')
    .replace(/(\.\d*?)0+$/, '$1')
  return `${text} ${unit}`
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value)
}

/**
 * Format epoch milliseconds as a compact local timestamp (`YYYY-MM-DD HH:mm`).
 * @param ms - epoch milliseconds, or null/undefined when unknown.
 * @returns the formatted timestamp, or an em dash when unavailable.
 */
export function formatTimestamp(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—'
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return '—'
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

/**
 * Abbreviate a session id for dense rows while keeping the full value in a title.
 * @param id - full session id.
 * @param maxLength - maximum characters kept; defaults to 8.
 * @returns the id itself when short enough, otherwise its leading characters.
 */
export function shortId(id: string, maxLength = 8): string {
  if (maxLength <= 0) return ''
  return id.length <= maxLength ? id : id.slice(0, maxLength)
}

/**
 * Render a format version as `vN`.
 * @param version - numeric generation, or null/undefined when unknown.
 * @returns the formatted version, or an em dash when unknown.
 */
export function formatVersion(version: number | null | undefined): string {
  if (version === null || version === undefined || !Number.isFinite(version)) {
    return '—'
  }
  return `v${version}`
}
