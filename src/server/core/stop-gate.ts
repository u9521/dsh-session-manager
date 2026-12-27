/**
 * Whole-tree stop gate shared by archive deletion and in-place rollback.
 *
 * Every session in the inspected set is checked for running agents, owned
 * background jobs, running terminals, and any activity reported through the
 * host's `workspace/session-activity` waterfall. Idle live sessions whose
 * dispose capability is tracked may be released automatically; live sessions
 * that predate this plugin are reported as an untracked hard blocker.
 */
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-jobs'
import type {} from '@deepseek-ai/dsh-api-terminal-controller'
import type { SessionActivity } from '@deepseek-ai/dsh-workspace'
import type {
  DeleteIdleLiveSession,
  SessionOrigin,
  StopGateBlocker,
} from '../../types.ts'
import type { AgentDisposeTracker } from './agent-tracker.ts'

export interface StopGateOptions {
  /** Session ids to inspect (deduplicated). */
  sessionIds: readonly string[]
  /** Tracks idle live sessions that can be disposed cleanly. */
  tracker?: AgentDisposeTracker
  /** Resolve a display title for blocker and idle-live entries. */
  resolveTitle?: (id: string) => string | null
  /** Resolve a session's origin for idle-live entries. */
  resolveOrigin?: (id: string) => SessionOrigin | null
  /**
   * Skip `schedule` activity: archive deletion handles schedules through its
   * own confirmation flow instead of blocking on them.
   */
  ignoreScheduleActivity?: boolean
  /**
   * Optional roots whose subagent catalogs should be consulted as a fallback
   * for session ids the reverse parent tree could not see.
   */
  includeSubagentCatalogRoots?: readonly string[]
  signal?: AbortSignal
}

export interface StopGateResult {
  blockers: StopGateBlocker[]
  idleLiveSessions: DeleteIdleLiveSession[]
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  if (reason instanceof Error) return reason
  const error = new Error('Stop-gate check cancelled')
  error.name = 'AbortError'
  return error
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw abortError(signal)
}

function agentOrigin(agent: unknown): SessionOrigin | null {
  const origin = (
    agent as { session?: { header?: { origin?: unknown } } } | undefined
  )?.session?.header?.origin
  return origin === 'subagent' || origin === 'side' || origin === 'rewind'
    ? origin
    : null
}

function makeBlockerKey(blocker: StopGateBlocker): string {
  return [
    blocker.sessionId,
    blocker.kind,
    blocker.activityKind ?? '',
    blocker.itemId ?? '',
  ].join('\u0000')
}

/**
 * Inspect every session in the tree and return hard blockers plus idle live
 * sessions that may be disposed before deletion or rollback.
 */
export async function checkStopGate(
  ctx: Context,
  options: StopGateOptions,
): Promise<StopGateResult> {
  throwIfAborted(options.signal)
  const checkIds: string[] = []
  const seenIds = new Set<string>()
  const addId = (id: string): void => {
    if (seenIds.has(id)) return
    seenIds.add(id)
    checkIds.push(id)
  }
  for (const id of options.sessionIds) addId(String(id))

  if (
    options.includeSubagentCatalogRoots !== undefined &&
    options.includeSubagentCatalogRoots.length > 0
  ) {
    const subagents = ctx.get('subagents')
    if (subagents !== undefined) {
      for (const root of options.includeSubagentCatalogRoots) {
        throwIfAborted(options.signal)
        try {
          const entries = await subagents.listDescendants(
            SessionId(root),
            options.signal,
          )
          for (const entry of entries) {
            if (entry.kind === 'child') addId(String(entry.id))
          }
        } catch {
          if (options.signal?.aborted === true) {
            throw abortError(options.signal)
          }
          // Catalogs are only a fallback; unreadable or missing catalogs are
          // ignored so the reverse parent tree remains authoritative.
        }
      }
    }
  }

  const blockers: StopGateBlocker[] = []
  const blockerKeys = new Set<string>()
  const pushBlocker = (blocker: StopGateBlocker): void => {
    const key = makeBlockerKey(blocker)
    if (blockerKeys.has(key)) return
    blockerKeys.add(key)
    blockers.push(blocker)
  }
  const idleLiveSessions: DeleteIdleLiveSession[] = []
  const idleSeen = new Set<string>()

  const agents = ctx.get('agents')
  const jobs = ctx.get('jobs')
  const terminalController = ctx.get('terminalController')
  const sessions = ctx.get('sessions')

  for (const id of checkIds) {
    throwIfAborted(options.signal)
    const title = options.resolveTitle?.(id) ?? null
    const agent = agents?.get(SessionId(id))
    const agentRunning = agent?.status === 'running'

    if (agentRunning) {
      pushBlocker({
        sessionId: id,
        sessionTitle: title,
        kind: 'agent_running',
        detail: `Session "${id}" has an agent that is currently running.`,
      })
    }

    const hitJobIds = new Set<string>()
    if (jobs !== undefined) {
      let jobList: ReturnType<typeof jobs.list> = []
      try {
        jobList = jobs.list(SessionId(id)) ?? []
      } catch {
        // Optional jobs lookup failed; rely on the activity waterfall instead.
      }
      for (const job of jobList) {
        if (String(job.owner ?? '') !== id) continue
        if (job.status !== 'running' && job.status !== 'stopping') continue
        const jobId = String(job.id)
        hitJobIds.add(jobId)
        pushBlocker({
          sessionId: id,
          sessionTitle: title,
          kind: 'job_running',
          itemId: jobId,
          label: job.label,
          detail: `Background job "${job.label}" (${jobId}) is ${job.status}.`,
        })
      }
    }

    if (terminalController !== undefined) {
      let terminals: ReturnType<typeof terminalController.list> = []
      try {
        terminals = terminalController.list(SessionId(id)) ?? []
      } catch {
        // Optional terminal lookup failed; other checks still apply.
      }
      for (const terminal of terminals) {
        // The terminal controller exposes lifecycle as `state`, not `status`.
        if (terminal.state !== 'running') continue
        const terminalId = String(terminal.id)
        pushBlocker({
          sessionId: id,
          sessionTitle: title,
          kind: 'terminal_running',
          itemId: terminalId,
          label: terminal.title,
          detail: `Terminal "${terminal.title}" (${terminalId}) is still running.`,
        })
      }
    }

    {
      let activities: readonly SessionActivity[] = []
      try {
        activities = await ctx.waterfall(
          'workspace/session-activity',
          { sessionId: SessionId(id) },
          async () => [],
        )
      } catch {
        if (options.signal?.aborted === true) {
          throw abortError(options.signal)
        }
        // Activity waterfall failed; fall back to direct agent/job/terminal checks.
        activities = []
      }

      for (const activity of activities) {
        const kind = String(activity.kind)
        if (kind === 'schedule' && options.ignoreScheduleActivity === true) {
          continue
        }
        if (kind === 'turn' && agentRunning) continue
        const items = activity.items ?? []
        if (kind === 'job') {
          if (items.length === 0) {
            if (hitJobIds.size > 0) continue
            pushBlocker({
              sessionId: id,
              sessionTitle: title,
              kind: 'session_activity',
              activityKind: kind,
              detail: `Session has active ${kind} activity.`,
            })
            continue
          }
          for (const item of items) {
            const itemId = item.id === undefined ? undefined : String(item.id)
            if (itemId !== undefined && hitJobIds.has(itemId)) continue
            const label = item.label
            const labelText = label ?? itemId
            pushBlocker({
              sessionId: id,
              sessionTitle: title,
              kind: 'session_activity',
              activityKind: kind,
              ...(itemId === undefined ? {} : { itemId }),
              ...(label === undefined ? {} : { label }),
              detail:
                labelText === undefined
                  ? `Session has active ${kind} activity.`
                  : `Session has active ${kind} activity: ${labelText}.`,
            })
          }
          continue
        }

        if (items.length === 0) {
          pushBlocker({
            sessionId: id,
            sessionTitle: title,
            kind: 'session_activity',
            activityKind: kind,
            detail: `Session has active ${kind} activity.`,
          })
          continue
        }
        for (const item of items) {
          const itemId = item.id === undefined ? undefined : String(item.id)
          const label = item.label
          const labelText = label ?? itemId
          pushBlocker({
            sessionId: id,
            sessionTitle: title,
            kind: 'session_activity',
            activityKind: kind,
            ...(itemId === undefined ? {} : { itemId }),
            ...(label === undefined ? {} : { label }),
            detail:
              labelText === undefined
                ? `Session has active ${kind} activity.`
                : `Session has active ${kind} activity: ${labelText}.`,
          })
        }
      }
    }

    const sessionLive = sessions?.get(SessionId(id)) !== undefined
    const live = sessionLive || agent !== undefined
    if (live && !agentRunning) {
      if (options.tracker?.has(id) === true) {
        if (!idleSeen.has(id)) {
          idleSeen.add(id)
          idleLiveSessions.push({
            sessionId: id,
            title,
            origin: options.resolveOrigin?.(id) ?? agentOrigin(agent) ?? null,
          })
        }
      } else {
        pushBlocker({
          sessionId: id,
          sessionTitle: title,
          kind: 'untracked_live_session',
          detail: `Session "${id}" is live in memory but was not created through this plugin's agent tracker (it was resident before the plugin loaded). Restart \`dsh web\` once to release its resident handle.`,
        })
      }
    }
  }

  return { blockers, idleLiveSessions }
}
