import { SessionManagerApiError } from './api.ts'
import type { Translator } from './locale/index.ts'

/**
 * Turn a thrown client failure into localized copy.
 *
 * Typed {@link SessionManagerApiError} codes map to `error.<code>` keys in the
 * `sessionManager` namespace; anything else falls back to the error's own
 * message so host prose and test errors stay visible.
 */
export function errorMessage(error: unknown, t: Translator): string {
  if (error instanceof SessionManagerApiError) {
    const key = `error.${error.code}`
    const localized = t(key, { status: error.status, message: error.message })
    if (localized !== key) return localized
    return error.message || t('error.http_error', { status: error.status })
  }
  if (error instanceof Error) return error.message
  return String(error)
}
