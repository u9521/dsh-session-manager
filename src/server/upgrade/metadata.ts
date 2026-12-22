/**
 * Read-only metadata helpers shared by the upgrade and old-generation
 * services: backend detection, zero-file-I/O title lookup, and runtime flags.
 */
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionHeader } from '@deepseek-ai/dsh-session'
import type { SessionPersistenceSnapshot } from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-session-title'
import type {} from '@deepseek-ai/dsh-workspace'
import type { BackendKind } from '../../types.ts'

/** Backend classification plus the prose reason when unsupported. */
export interface BackendDetection {
  backend: BackendKind
  detail: string | null
}

/**
 * Inspect snapshots from `sessionPersistence.list()` to classify the backend.
 *
 * The JSONL backend attaches a `{ kind: "jsonl", path }` location to every
 * materialized session (pending, unmaterialized sessions have neither a
 * location nor an event count). SQLite attaches `eventCount` and no location,
 * and any non-`jsonl` location kind is unsupported. An empty store is treated
 * as JSONL so a fresh installation is usable.
 *
 * @param snapshots - one listing from `sessionPersistence.list()`.
 * @returns the backend kind and an unsupported detail, when applicable.
 */
export function detectBackend(
  snapshots: readonly SessionPersistenceSnapshot[],
): BackendDetection {
  for (const snapshot of snapshots) {
    const location = snapshot.location
    if (location !== undefined) {
      if (location.kind !== 'jsonl') {
        return {
          backend: 'unsupported',
          detail: `Persistence backend location kind "${location.kind}" is not supported; session management requires the JSONL backend.`,
        }
      }
      continue
    }
    if (snapshot.eventCount !== undefined) {
      return {
        backend: 'unsupported',
        detail:
          'The SQLite persistence backend does not keep per-session JSONL artifacts; format upgrade and old-generation cleanup require the JSONL backend.',
      }
    }
  }
  return { backend: 'jsonl', detail: null }
}

/** Backend kind only; see {@link detectBackend}. */
export function detectBackendKind(
  snapshots: readonly SessionPersistenceSnapshot[],
): BackendKind {
  return detectBackend(snapshots).backend
}

type OptionalServiceName = 'workspaceRegistry' | 'agents' | 'sessionTitle'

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

/** The registry-global archived session ids, as a fresh set. */
export function readArchivedSessionIds(ctx: Context): ReadonlySet<string> {
  const registry = optionalService(ctx, 'workspaceRegistry')
  return new Set<string>(registry?.archivedSessionIds ?? [])
}

/** Whether the session is live/resident in the host process. */
export function isSessionLive(ctx: Context, id: string): boolean {
  return ctx.sessions.get(SessionId(id)) !== undefined
}

/** Whether a live agent for the session is currently running. */
export function isSessionRunning(ctx: Context, id: string): boolean {
  return (
    optionalService(ctx, 'agents')?.get(SessionId(id))?.status === 'running'
  )
}

/** Runtime flags gathered for one stored session. */
export interface SessionRuntimeFlags {
  archived: boolean
  live: boolean
  running: boolean
}

/** Gather archived/live/running flags for one session. */
export function readSessionRuntime(
  ctx: Context,
  id: string,
  archivedIds?: ReadonlySet<string>,
): SessionRuntimeFlags {
  const archived = archivedIds ?? readArchivedSessionIds(ctx)
  return {
    archived: archived.has(id),
    live: isSessionLive(ctx, id),
    running: isSessionRunning(ctx, id),
  }
}

const TITLE_KEYS = ['title'] as const

/**
 * Read a session title without any file I/O.
 *
 * Live sessions read the title service first and fall back to the in-memory
 * `title` projection; cold sessions read only the persisted projection cache,
 * accepting records written under a lower format version.
 *
 * @param ctx - host context.
 * @param header - the session header (identity witness for the cold cache).
 * @returns the title text, or `null` when unknown.
 */
export function readSessionTitle(
  ctx: Context,
  header: SessionHeader,
): string | null {
  const liveSession = ctx.sessions.get(header.id)
  if (liveSession !== undefined) {
    const titleService = optionalService(ctx, 'sessionTitle')
    if (titleService !== undefined) {
      try {
        const title = titleService.get(liveSession)?.title
        if (typeof title === 'string' && title.length > 0) return title
      } catch {
        // Optional title service failed; fall back to the projection cache.
      }
    }
    try {
      const snapshot = ctx.sessionProjections.getProjections(
        liveSession,
        TITLE_KEYS,
      )
      const title = snapshot.values.title
      if (typeof title === 'string' && title.length > 0) return title
    } catch {
      // Projection read failed; report no title rather than failing metadata.
    }
    return null
  }
  try {
    const cached = ctx.sessionProjections.getProjectionsFromCache(
      header,
      TITLE_KEYS,
      { acceptLowerFormatVersion: true },
    )
    const title = cached?.values.title
    return typeof title === 'string' && title.length > 0 ? title : null
  } catch {
    // Cache read is best-effort; an unknown title is preferable to throwing.
    return null
  }
}
