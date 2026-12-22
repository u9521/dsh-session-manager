import { getStatus } from '../api.ts'

/** Payload supplied when opening the rollback confirmation dialog. */
export interface RollbackDialogPayload {
  sessionId: string
  /** `seq` of the target durable user message. */
  cutSeq: number
  /** Optional durable message id used for secondary verification. */
  messageId?: string
}

/** Immutable dialog state; `null` means closed. */
export interface RollbackDialogState {
  readonly open: true
  readonly sessionId: string
  readonly cutSeq: number
  readonly messageId?: string
}

/** Shared backend capability probe state for the rollback entry points. */
export type RollbackCapability = 'unknown' | 'available' | 'unavailable'

/** Lightweight subscription store consumed with `useSyncExternalStore`. */
export interface RollbackDialogStore {
  getSnapshot(): RollbackDialogState | null
  subscribe(listener: () => void): () => void
  open(payload: RollbackDialogPayload): void
  close(): void
  /** Current cached rollback capability; starts as `unknown`. */
  getCapability(): RollbackCapability
  /** Probe `GET /status` once and share the result across every message action. */
  ensureCapability(): Promise<RollbackCapability>
  /** Clear the cached capability probe (mainly for tests). */
  resetCapability(): void
}

/** Alias kept for callers that prefer the dialog-qualified name. */
export type RollbackStore = RollbackDialogStore

/** Optional overrides for the capability probe. */
export interface CreateRollbackStoreOptions {
  /** Return whether the backend supports rollback; defaults to `getStatus().capabilities.rollback`. */
  probeCapability?: () => boolean | Promise<boolean>
}

async function defaultProbeCapability(): Promise<boolean> {
  const status = await getStatus()
  return status.capabilities.rollback === true
}

/**
 * Create one plugin-scoped rollback dialog store.
 *
 * The store also owns the single cached capability probe: every mounted user
 * message action shares one `GET /status` request instead of issuing one per
 * message row.
 * @param options - optional capability probe override for tests.
 * @returns the rollback dialog store.
 */
export function createRollbackStore(
  options: CreateRollbackStoreOptions = {},
): RollbackDialogStore {
  let state: RollbackDialogState | null = null
  let capability: RollbackCapability = 'unknown'
  let capabilityPromise: Promise<RollbackCapability> | null = null
  const listeners = new Set<() => void>()

  const emit = (): void => {
    for (const listener of [...listeners]) listener()
  }

  const probe = options.probeCapability ?? defaultProbeCapability

  const runProbe = async (): Promise<RollbackCapability> => {
    try {
      const supported = await probe()
      capability = supported ? 'available' : 'unavailable'
    } catch {
      // Treat an unreachable status endpoint as unsupported so rollback
      // buttons stay hidden rather than offering a failing action.
      capability = 'unavailable'
    }
    emit()
    return capability
  }

  return {
    getSnapshot: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    open(payload) {
      state = {
        open: true,
        sessionId: payload.sessionId,
        cutSeq: payload.cutSeq,
        ...(payload.messageId === undefined
          ? {}
          : { messageId: payload.messageId }),
      }
      emit()
    },
    close() {
      if (state === null) return
      state = null
      emit()
    },
    getCapability: () => capability,
    ensureCapability() {
      if (capability !== 'unknown') return Promise.resolve(capability)
      if (capabilityPromise === null) {
        capabilityPromise = runProbe().finally(() => {
          capabilityPromise = null
        })
      }
      return capabilityPromise
    },
    resetCapability() {
      capability = 'unknown'
      capabilityPromise = null
      emit()
    },
  }
}

/** Alias matching the archive-delete store factory naming. */
export const createRollbackDialogStore = createRollbackStore
