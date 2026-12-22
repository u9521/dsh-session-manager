import type { Translate } from '@deepseek-ai/dsh-client-ui-slots/client'
import { en, type SessionManagerLocaleKey } from './en.ts'

export { en, type SessionManagerLocaleKey } from './en.ts'
export { zh } from './zh.ts'

/** Dictionary namespace owned by this plugin. */
export const NS = 'sessionManager'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Copy owned by the Session Manager panel. */
    sessionManager: SessionManagerLocaleKey
  }
}

/** Typed translate seat the slot renderer injects for {@link NS}. */
export type SessionManagerTranslate = Translate<SessionManagerLocaleKey>

/**
 * Loose translate shape used by the panel components and tests.
 *
 * Component copy is looked up with computed keys (`badge.origin.${origin}`,
 * `error.${code}`), which the closed key union cannot express; the seat is
 * widened once at the component boundary instead of at every lookup.
 */
export type Translator = (
  key: string,
  params?: Record<string, unknown>,
) => string

function interpolate(
  template: string,
  params: Record<string, unknown> | undefined,
): string {
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in params ? String(params[name]) : match,
  )
}

/** Build a standalone translator over a flat dictionary (used outside the slot renderer). */
export function createTranslator(
  dictionary: Record<string, string>,
): Translator {
  return (key, params) => interpolate(dictionary[key] ?? key, params)
}

const fallbackTranslator: Translator = createTranslator(en)

/**
 * Widen the framework-injected typed seat to {@link Translator}.
 * Falls back to the English dictionary when a component is rendered directly
 * (tests, standalone previews) without the slot renderer's locale seat.
 */
export function toTranslator(
  t: SessionManagerTranslate | undefined,
): Translator {
  if (t === undefined) return fallbackTranslator
  return (key, params) => t(key as SessionManagerLocaleKey, params)
}
