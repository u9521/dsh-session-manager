/**
 * Synchronous browser-storage handoff for an executed in-place rollback.
 *
 * The Host truncates the session log and disposes its live handle; the client
 * then writes the recalled text into the conversation draft storage and
 * reloads the page in the same synchronous stack. Nothing here awaits: the
 * reload must observe the already-written draft and must not race a pending
 * connection reconnect (which can trip RemoteJournalStream protocol checks).
 */

/** Keys owned by the host Conversation and Workspace navigation stores. */
const CONVERSATION_KEY_PREFIX = 'dsh.conversation.'
const CURRENT_SESSION_KEY = 'dsh.sessions.current'

/** Result shape shared by the draft writer and the restore-and-reload helper. */
export type DraftRestoreResult = { ok: true } | { ok: false; error: unknown }

/** Injectable browser dependencies used by tests and standalone previews. */
export interface DraftRestoreDeps {
  storage?: Storage
  reload?: () => void
}

function resolveStorage(storage?: Storage): Storage {
  if (storage !== undefined) return storage
  if (typeof window !== 'undefined') return window.localStorage
  return globalThis.localStorage
}

function parseObject(raw: string | null): Record<string, unknown> {
  if (raw === null) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed)
    ) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // Malformed or legacy values fall back to a fresh object.
  }
  return {}
}

/**
 * Overwrite one session's conversation draft while preserving its view state.
 *
 * Writes `dsh.conversation.<sessionId>` with `draft: { text, references: [] }`
 * (plus existing fields, with `view` / `viewRequest` defaulted to null), and
 * points `dsh.sessions.current` at the same session unless it already does.
 * Any storage exception is captured so the dialog can show its fallback view.
 * @param sessionId - session whose draft is being restored.
 * @param text - plain recalled message text to place in the composer.
 * @param storage - optional Storage override; defaults to `window.localStorage`.
 * @returns `{ ok: true }` after both writes, or `{ ok: false, error }`.
 */
export function writeRollbackDraftToStorage(
  sessionId: string,
  text: string,
  storage?: Storage,
): DraftRestoreResult {
  try {
    const target = resolveStorage(storage)
    const conversationKey = CONVERSATION_KEY_PREFIX + sessionId
    const existing = parseObject(target.getItem(conversationKey))
    const next: Record<string, unknown> = {
      ...existing,
      draft: { text, references: [] },
      view: existing.view ?? null,
      viewRequest: existing.viewRequest ?? null,
    }
    target.setItem(conversationKey, JSON.stringify(next))

    const currentRaw = target.getItem(CURRENT_SESSION_KEY)
    let currentMatches = false
    if (currentRaw !== null) {
      try {
        const parsed: unknown = JSON.parse(currentRaw)
        currentMatches =
          typeof parsed === 'object' &&
          parsed !== null &&
          !Array.isArray(parsed) &&
          (parsed as Record<string, unknown>).sessionId === sessionId
      } catch {
        // Malformed current-session marker: overwrite it below.
        currentMatches = false
      }
    }
    if (!currentMatches) {
      target.setItem(CURRENT_SESSION_KEY, JSON.stringify({ sessionId }))
    }
    return { ok: true }
  } catch (error) {
    return { ok: false, error }
  }
}

/**
 * Write the recalled draft and reload the page synchronously.
 *
 * When the storage write fails the page is intentionally left untouched so
 * the caller can render the selectable-text fallback; only a successful write
 * triggers `reload()` on the same synchronous call stack.
 * @param sessionId - session whose draft is being restored.
 * @param text - plain recalled message text to place in the composer.
 * @param deps - optional Storage and reload overrides (tests).
 * @returns `{ ok: true }` after reload was invoked, or `{ ok: false, error }`.
 */
export function restoreDraftAndReload(
  sessionId: string,
  text: string,
  deps?: DraftRestoreDeps,
): DraftRestoreResult {
  const written = writeRollbackDraftToStorage(sessionId, text, deps?.storage)
  if (!written.ok) return written
  const reload =
    deps?.reload ??
    ((): void => {
      window.location.reload()
    })
  try {
    reload()
  } catch (error) {
    return { ok: false, error }
  }
  return { ok: true }
}
