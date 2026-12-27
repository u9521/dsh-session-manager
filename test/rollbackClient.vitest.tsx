// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ComponentProps, ReactNode } from 'react'
import type {
  ChatNodeStore,
  ChatSnapshot,
} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import {
  API_ENDPOINTS,
  type RollbackExecuteRequest,
  type RollbackExecuteResult,
  type RollbackInspectRequest,
  type RollbackInspectResult,
  type RollbackScheduleNotice,
  type RollbackSubsessionSummary,
  type StopGateBlocker,
} from '../src/types.ts'
import { createRollbackStore } from '../src/client/actions/rollback-store.ts'
import {
  restoreDraftAndReload,
  writeRollbackDraftToStorage,
} from '../src/client/actions/draft-restore.ts'
import {
  UserMessageRollbackAction,
  type UserMessageRollbackActionProps,
} from '../src/client/actions/UserMessageRollbackAction.tsx'
import { RollbackConfirmModal } from '../src/client/actions/RollbackConfirmModal.tsx'
import { RollbackOverlay } from '../src/client/actions/RollbackOverlay.tsx'
import { createTranslator } from '../src/client/locale/index.ts'
import { en } from '../src/client/locale/en.ts'

const enT = createTranslator(en)

const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(
  navigator,
  'clipboard',
)

function installClipboardSpy(): ReturnType<typeof vi.fn> {
  const writeText = vi.fn(async () => {})
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText },
    configurable: true,
  })
  return writeText
}

function installMemoryStorage(): void {
  const data = new Map<string, string>()
  const storage: Storage = {
    get length() {
      return data.size
    },
    clear() {
      data.clear()
    },
    getItem(key) {
      return data.get(key) ?? null
    },
    key(index) {
      return [...data.keys()][index] ?? null
    },
    removeItem(key) {
      data.delete(key)
    },
    setItem(key, value) {
      data.set(key, String(value))
    },
  }
  vi.stubGlobal('localStorage', storage)
}

function makeMemoryStorage(initial: Record<string, string> = {}) {
  const data = new Map<string, string>(Object.entries(initial))
  const storage: Storage = {
    get length() {
      return data.size
    },
    clear() {
      data.clear()
    },
    getItem(key) {
      return data.get(key) ?? null
    },
    key(index) {
      return [...data.keys()][index] ?? null
    },
    removeItem(key) {
      data.delete(key)
    },
    setItem(key, value) {
      data.set(key, String(value))
    },
  }
  return { storage, data }
}

function makeFailingStorage(): Storage {
  return {
    length: 0,
    clear() {},
    getItem() {
      return null
    },
    key() {
      return null
    },
    removeItem() {},
    setItem() {
      throw new Error('quota exceeded')
    },
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

type Route = (init?: RequestInit) => Response | Promise<Response>

function installFetch(routes: Partial<Record<string, Route>>) {
  const fetchMock = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const raw =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url
      const pathname = new URL(raw, 'http://localhost').pathname
      const handler = routes[pathname]
      if (handler === undefined) {
        throw new Error('Unexpected fetch URL: ' + pathname)
      }
      return handler(init)
    },
  )
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function makeSubsession(
  overrides: Partial<RollbackSubsessionSummary> = {},
): RollbackSubsessionSummary {
  return {
    sessionId: 'sub-1',
    title: 'Subagent child',
    origin: 'subagent',
    parentSessionId: 's1',
    rootSessionId: 's1',
    depth: 1,
    path: '/sessions/sub-1/session.v4.jsonl.zstd',
    sizeBytes: 1024,
    createdAt: 1_700_000_001_000,
    live: false,
    ...overrides,
  }
}

function makeScheduleNotice(
  overrides: Partial<RollbackScheduleNotice> = {},
): RollbackScheduleNotice {
  return {
    id: 'sched-1',
    title: 'Daily task',
    status: 'active',
    relation: 'direct',
    targetKind: 'session',
    targetSessionId: 's1',
    scheduledAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

function makeBlocker(
  overrides: Partial<StopGateBlocker> = {},
): StopGateBlocker {
  return {
    sessionId: 's1',
    sessionTitle: 'Session One',
    kind: 'agent_running',
    detail: 'Agent is still running step 3',
    ...overrides,
  }
}

function makeInspect(
  overrides: Partial<RollbackInspectResult> = {},
): RollbackInspectResult {
  return {
    sessionId: 's1',
    sessionTitle: 'Session One',
    origin: null,
    cutSeq: 5,
    truncateBeforeSeq: 3,
    isFirstUserMessageReset: false,
    rewritesInheritedPrefix: false,
    appendsInheritedMarker: false,
    appendsCancelSplice: false,
    messageId: 'm1',
    messagePreview: 'Hello preview',
    recalledText: 'Hello recalled',
    hasNonTextAttachments: false,
    removedTurns: 1,
    removedMessages: 1,
    removedEvents: 2,
    requiresUpgradeToV4: false,
    confirmationLevel: 'L2',
    deletedSubagents: [],
    deletedSideSessions: [],
    preservedSubagents: [],
    preservedDerivedSessions: [],
    activeSchedules: [],
    blockers: [],
    canExecute: true,
    planHash: 'plan-hash-1',
    ...overrides,
  }
}

function makeExecute(
  overrides: Partial<RollbackExecuteResult> = {},
): RollbackExecuteResult {
  return {
    sessionId: 's1',
    cutSeq: 5,
    truncateBeforeSeq: 3,
    isFirstUserMessageReset: false,
    upgradedToV4: false,
    removedEvents: 2,
    removedTurns: 1,
    remainingEvents: 3,
    recalledText: 'Hello recalled',
    deletedSubagentIds: [],
    deletedSideSessionIds: [],
    warnings: [],
    ...overrides,
  }
}

beforeEach(() => {
  vi.restoreAllMocks()
  installMemoryStorage()
  localStorage.clear()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  localStorage.clear()
  vi.unstubAllGlobals()
  if (originalClipboardDescriptor === undefined) {
    delete (navigator as unknown as { clipboard?: unknown }).clipboard
  } else {
    Object.defineProperty(navigator, 'clipboard', originalClipboardDescriptor)
  }
})

describe('rollback draft restore', () => {
  it('writes the recalled draft while preserving view state and updating the current session', () => {
    const { storage, data } = makeMemoryStorage({
      'dsh.conversation.s1': JSON.stringify({
        draft: { text: 'old draft', references: ['r1'] },
        view: { tab: 'chat' },
        viewRequest: { id: 7 },
        model: 'x',
        scroll: 12,
      }),
      'dsh.sessions.current': JSON.stringify({ sessionId: 'other' }),
    })
    const result = writeRollbackDraftToStorage('s1', 'recalled text', storage)
    expect(result).toEqual({ ok: true })
    expect(JSON.parse(data.get('dsh.conversation.s1') ?? 'null')).toEqual({
      draft: { text: 'recalled text', references: [] },
      view: { tab: 'chat' },
      viewRequest: { id: 7 },
      model: 'x',
      scroll: 12,
    })
    expect(JSON.parse(data.get('dsh.sessions.current') ?? 'null')).toEqual({
      sessionId: 's1',
    })
  })

  it('defaults missing view fields and keeps dsh.sessions.current when it already matches', () => {
    const { storage, data } = makeMemoryStorage({
      'dsh.conversation.s1': JSON.stringify({ other: 1 }),
      'dsh.sessions.current': JSON.stringify({
        sessionId: 's1',
        extra: 'keep',
      }),
    })
    expect(writeRollbackDraftToStorage('s1', 'hello', storage)).toEqual({
      ok: true,
    })
    expect(JSON.parse(data.get('dsh.conversation.s1') ?? 'null')).toEqual({
      draft: { text: 'hello', references: [] },
      view: null,
      viewRequest: null,
      other: 1,
    })
    expect(JSON.parse(data.get('dsh.sessions.current') ?? 'null')).toEqual({
      sessionId: 's1',
      extra: 'keep',
    })

    const malformed = makeMemoryStorage({ 'dsh.conversation.s1': '{not json' })
    expect(
      writeRollbackDraftToStorage('s1', 'fallback', malformed.storage),
    ).toEqual({ ok: true })
    expect(
      JSON.parse(malformed.data.get('dsh.conversation.s1') ?? 'null'),
    ).toEqual({
      draft: { text: 'fallback', references: [] },
      view: null,
      viewRequest: null,
    })
  })

  it('calls reload synchronously after a successful storage write', () => {
    const { storage, data } = makeMemoryStorage()
    const observed: Array<string | null> = []
    const reload = vi.fn(() => {
      observed.push(storage.getItem('dsh.conversation.s1'))
    })
    const result = restoreDraftAndReload('s1', 'recalled', {
      storage,
      reload,
    })
    expect(result).toEqual({ ok: true })
    expect(reload).toHaveBeenCalledTimes(1)
    expect(observed).toEqual([
      JSON.stringify({
        draft: { text: 'recalled', references: [] },
        view: null,
        viewRequest: null,
      }),
    ])
    expect(JSON.parse(data.get('dsh.sessions.current') ?? 'null')).toEqual({
      sessionId: 's1',
    })
  })

  it('returns ok false and does not reload when storage throws', () => {
    const reload = vi.fn()
    const result = restoreDraftAndReload('s1', 'recalled', {
      storage: makeFailingStorage(),
      reload,
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error).toBeInstanceOf(Error)
    }
    expect(reload).not.toHaveBeenCalled()
  })
})

type UseChat = UserMessageRollbackActionProps['useChat']
type UseSession = UserMessageRollbackActionProps['useSession']
type UseSessions = UserMessageRollbackActionProps['useSessions']
type UseWorkspaces = UserMessageRollbackActionProps['useWorkspaces']
type ActionMessageId = UserMessageRollbackActionProps['messageId']
type ActionSessionId = UserMessageRollbackActionProps['sessionId']

const MESSAGE_ID = 'm1' as ActionMessageId
const SESSION_ID = 's1' as ActionSessionId

const InlineTestPortal = ({ children }: { children?: ReactNode }) => (
  <>{children}</>
)
const useTestPortal = () => InlineTestPortal

const globalStandardProps = {
  useDocumentPortal: useTestPortal,
  useDocumentViewport: () => ({ width: 1024, height: 768 }),
  usePanelInfo: () => undefined,
  useContextMenu: () => ({ getTriggerProps: () => ({}) }),
  useSessionRetainInfo: () => undefined,
  useSessionAccess: () => true,
  useWorkspaceAccess: () => true,
} as unknown as Pick<
  UserMessageRollbackActionProps,
  | 'useDocumentPortal'
  | 'useDocumentViewport'
  | 'usePanelInfo'
  | 'useContextMenu'
  | 'useSessionRetainInfo'
  | 'useSessionAccess'
  | 'useWorkspaceAccess'
>

function makeHook<Snapshot>(snapshot: Snapshot) {
  return function hook<Selected>(
    selector: (value: Snapshot) => Selected,
  ): Selected {
    return selector(snapshot)
  }
}

interface TestChatNode {
  readonly key: string
  readonly id: string
  readonly kind: string
  readonly anchorSeq: number
  readonly data: { readonly messageId?: string; readonly seq?: number }
}

function makeChatSnapshot(nodes: readonly TestChatNode[]): ChatSnapshot {
  const nodeStore = {
    values: () => nodes,
    get: (key: string) => nodes.find((node) => node.key === key),
  } as unknown as ChatNodeStore
  return {
    order: nodes.map((node) => node.key),
    nodes: nodeStore,
  } as unknown as ChatSnapshot
}

function hooks(
  options: {
    chat?: ChatSnapshot
    session?: unknown
    sessions?: unknown
    workspaces?: unknown
  } = {},
) {
  return {
    ...globalStandardProps,
    useChat: makeHook(
      options.chat ?? makeChatSnapshot([]),
    ) as unknown as UseChat,
    useSession: makeHook(
      options.session ?? { running: false, pendingSubmissions: [] },
    ) as unknown as UseSession,
    useSessions: makeHook(
      options.sessions ?? { byId: {} },
    ) as unknown as UseSessions,
    useWorkspaces: makeHook(
      options.workspaces ?? { archivedSessionIds: [] },
    ) as unknown as UseWorkspaces,
    useProjection: (() =>
      undefined) as unknown as UserMessageRollbackActionProps['useProjection'],
    useAccess: (() =>
      true) as unknown as UserMessageRollbackActionProps['useAccess'],
  }
}

function chatWithUser(
  messageId: string,
  seq: number | undefined,
): ChatSnapshot {
  return makeChatSnapshot([
    {
      key: 'user-1',
      id: messageId,
      kind: 'user',
      anchorSeq: seq ?? 99,
      data: seq === undefined ? { messageId } : { messageId, seq },
    },
  ])
}

describe('UserMessageRollbackAction', () => {
  it('hides the action when the rollback capability probe reports unavailable', async () => {
    const probe = vi.fn(async () => false)
    const store = createRollbackStore({ probeCapability: probe })
    const { container } = render(
      <UserMessageRollbackAction
        messageId={MESSAGE_ID}
        sessionId={SESSION_ID}
        t={enT}
        rollbackStore={store}
        {...hooks({ chat: chatWithUser('m1', 5) })}
      />,
    )
    await waitFor(() => {
      expect(store.getCapability()).toBe('unavailable')
    })
    expect(probe).toHaveBeenCalledTimes(1)
    expect(container.querySelector('button')).toBeNull()
  })

  it('hides the action for subagent, side, archived, and invalid-seq messages', () => {
    const store = createRollbackStore({ probeCapability: () => true })
    const cases: Array<ReturnType<typeof hooks>> = [
      {
        ...hooks({
          chat: chatWithUser('m1', 5),
          sessions: { byId: { s1: { origin: 'subagent' } } },
        }),
      },
      {
        ...hooks({
          chat: chatWithUser('m1', 5),
          session: {
            running: false,
            pendingSubmissions: [],
            subagent: { id: 'sub-1' },
          },
        }),
      },
      {
        ...hooks({
          chat: chatWithUser('m1', 5),
          sessions: { byId: { s1: { origin: 'side' } } },
        }),
      },
      {
        ...hooks({
          chat: chatWithUser('m1', 5),
          workspaces: { archivedSessionIds: ['s1'] },
        }),
      },
      {
        ...hooks({ chat: chatWithUser('m1', undefined) }),
      },
      {
        ...hooks({ chat: makeChatSnapshot([]) }),
      },
    ]
    for (const overrides of cases) {
      const view = render(
        <UserMessageRollbackAction
          messageId={MESSAGE_ID}
          sessionId={SESSION_ID}
          t={enT}
          isSessionSupported={true}
          rollbackStore={store}
          {...overrides}
        />,
      )
      expect(view.container.querySelector('button')).toBeNull()
      view.unmount()
    }
  })

  it('keeps inherited-history messages rollbackable before the inherited divider', () => {
    const store = createRollbackStore({ probeCapability: () => true })
    const openSpy = vi.spyOn(store, 'open')
    const chat = makeChatSnapshot([
      {
        key: 'inherited-1',
        id: 'inherited-1',
        kind: 'inherited-history',
        anchorSeq: 5,
        data: {},
      },
      {
        key: 'user-1',
        id: 'm1',
        kind: 'user',
        anchorSeq: 3,
        data: { messageId: 'm1', seq: 3 },
      },
    ])
    render(
      <UserMessageRollbackAction
        messageId={MESSAGE_ID}
        sessionId={SESSION_ID}
        t={enT}
        isSessionSupported={true}
        rollbackStore={store}
        {...hooks({ chat })}
      />,
    )
    const button = screen.getByRole('button', {
      name: 'Roll back',
    }) as HTMLButtonElement
    expect(button.disabled).toBe(false)
    expect(button.getAttribute('aria-disabled')).toBeNull()
    expect(button.getAttribute('data-rollback-disabled')).toBeNull()
    expect(button.title).toBe(
      'Roll back this message and everything after it into the input box',
    )
    fireEvent.click(button)
    expect(openSpy).toHaveBeenCalledWith({
      sessionId: 's1',
      cutSeq: 3,
      messageId: 'm1',
    })
  })

  it('renders a disabled button with the running tooltip while the session is busy', () => {
    const store = createRollbackStore({ probeCapability: () => true })
    const chat = chatWithUser('m1', 5)
    const cases = [
      { running: true, pendingSubmissions: [] },
      { running: false, pendingSubmissions: [{}] },
    ]
    for (const session of cases) {
      const view = render(
        <UserMessageRollbackAction
          messageId={MESSAGE_ID}
          sessionId={SESSION_ID}
          t={enT}
          isSessionSupported={true}
          rollbackStore={store}
          {...hooks({ chat, session })}
        />,
      )
      const button = screen.getByRole('button', {
        name: 'Roll back',
      }) as HTMLButtonElement
      expect(button.disabled).toBe(true)
      expect(button.getAttribute('data-rollback-disabled')).toBe('running')
      expect(button.title).toBe('Stop the running session before rolling back')
      view.unmount()
    }
  })

  it('opens the rollback store with the message seq when clicked', async () => {
    const store = createRollbackStore({ probeCapability: async () => true })
    const openSpy = vi.spyOn(store, 'open')
    render(
      <UserMessageRollbackAction
        messageId={MESSAGE_ID}
        sessionId={SESSION_ID}
        t={enT}
        rollbackStore={store}
        {...hooks({ chat: chatWithUser('m1', 5) })}
      />,
    )
    const button = await screen.findByRole('button', { name: 'Roll back' })
    expect(store.getCapability()).toBe('available')
    expect(button.getAttribute('title')).toBe(
      'Roll back this message and everything after it into the input box',
    )
    expect((button as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(button)
    expect(openSpy).toHaveBeenCalledWith({
      sessionId: 's1',
      cutSeq: 5,
      messageId: 'm1',
    })
  })

  it('reads seq from ChatNodeStore values() and skips non-user or mismatched nodes', () => {
    const store = createRollbackStore({ probeCapability: () => true })
    const openSpy = vi.spyOn(store, 'open')
    const chat = makeChatSnapshot([
      {
        key: 'assistant-1',
        id: 'assistant-1',
        kind: 'assistant',
        anchorSeq: 8,
        data: { messageId: 'm1', seq: 8 },
      },
      {
        key: 'user-other',
        id: 'm2',
        kind: 'user',
        anchorSeq: 7,
        data: { messageId: 'm2', seq: 7 },
      },
      {
        key: 'user-1',
        id: 'm1',
        kind: 'user',
        anchorSeq: 6,
        data: { messageId: 'm1', seq: 9 },
      },
    ])
    render(
      <UserMessageRollbackAction
        messageId={MESSAGE_ID}
        sessionId={SESSION_ID}
        t={enT}
        isSessionSupported={true}
        rollbackStore={store}
        {...hooks({ chat })}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Roll back' }))
    expect(openSpy).toHaveBeenCalledWith({
      sessionId: 's1',
      cutSeq: 9,
      messageId: 'm1',
    })
  })
})

function renderModal(
  overrides: Partial<ComponentProps<typeof RollbackConfirmModal>> = {},
) {
  const onClose = vi.fn()
  const view = render(
    <RollbackConfirmModal
      sessionId="s1"
      cutSeq={5}
      messageId="m1"
      t={enT}
      onClose={onClose}
      {...overrides}
    />,
  )
  return { ...view, onClose }
}

function confirmButton(dialog: HTMLElement): HTMLButtonElement {
  return within(dialog).getByRole('button', {
    name: /Roll back now/,
  }) as HTMLButtonElement
}

describe('RollbackConfirmModal', () => {
  it('confirms an L2 rollback immediately without a countdown', async () => {
    const inspectBodies: RollbackInspectRequest[] = []
    const executeBodies: RollbackExecuteRequest[] = []
    installFetch({
      [API_ENDPOINTS.rollbackInspect]: (init) => {
        inspectBodies.push(
          JSON.parse(String(init?.body ?? '{}')) as RollbackInspectRequest,
        )
        return jsonResponse({
          ok: true,
          data: makeInspect({ confirmationLevel: 'L2' }),
        })
      },
      [API_ENDPOINTS.rollbackExecute]: (init) => {
        executeBodies.push(
          JSON.parse(String(init?.body ?? '{}')) as RollbackExecuteRequest,
        )
        return jsonResponse({ ok: true, data: makeExecute() })
      },
    })
    const writeText = installClipboardSpy()
    const restoreDraft = vi.fn(() => ({ ok: true as const }))
    renderModal({ restoreDraft })
    const dialog = await screen.findByRole('dialog')
    await within(dialog).findByText('Hello preview')
    const confirm = confirmButton(dialog)
    expect(confirm.textContent).toBe('Roll back now')
    expect(confirm.disabled).toBe(false)
    expect(dialog.querySelector('.dsm-btn--countdown')).toBeNull()
    fireEvent.click(confirm)
    await waitFor(() => {
      expect(executeBodies).toHaveLength(1)
    })
    expect(inspectBodies).toEqual([
      { sessionId: 's1', cutSeq: 5, messageId: 'm1' },
    ])
    expect(executeBodies[0]).toEqual({
      sessionId: 's1',
      cutSeq: 5,
      messageId: 'm1',
      expectedPlanHash: 'plan-hash-1',
    })
    expect(restoreDraft).toHaveBeenCalledWith('s1', 'Hello recalled')
    expect(writeText).not.toHaveBeenCalled()
  })

  it('uses a 5-second L1 countdown, lists cascades, unlocks at zero, and resets on Re-check', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let inspectCalls = 0
    let executeCalls = 0
    installFetch({
      [API_ENDPOINTS.rollbackInspect]: () => {
        inspectCalls += 1
        return jsonResponse({
          ok: true,
          data: makeInspect({
            confirmationLevel: 'L1',
            removedTurns: 2,
            deletedSubagents: [
              makeSubsession({ sessionId: 'sub-1', title: 'Subagent child' }),
            ],
            deletedSideSessions: [
              makeSubsession({
                sessionId: 'side-1',
                title: 'Side child',
                origin: 'side',
              }),
            ],
          }),
        })
      },
      [API_ENDPOINTS.rollbackExecute]: () => {
        executeCalls += 1
        return jsonResponse({
          ok: true,
          data: makeExecute({ removedTurns: 2 }),
        })
      },
    })
    const restoreDraft = vi.fn(() => ({ ok: true as const }))
    renderModal({ restoreDraft })
    const dialog = await screen.findByRole('dialog')
    await within(dialog).findByText(
      'Post-cut subagents to be permanently deleted (1)',
    )
    expect(within(dialog).getByText('Subagent child')).toBeTruthy()
    expect(within(dialog).getByText('Side child')).toBeTruthy()
    expect(
      within(dialog).getByText(
        'Post-cut side sessions to be permanently deleted (1)',
      ),
    ).toBeTruthy()
    expect(within(dialog).getByText('Subagent')).toBeTruthy()
    expect(within(dialog).getByText('Side')).toBeTruthy()
    const confirm = () => confirmButton(dialog)
    expect(confirm().textContent).toContain('5')
    expect(confirm().disabled).toBe(true)
    expect(confirm().getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(confirm())
    expect(executeCalls).toBe(0)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })
    expect(confirm().disabled).toBe(true)
    fireEvent.click(
      within(dialog).getByRole('button', {
        name: 'Re-check',
      }) as HTMLButtonElement,
    )
    await waitFor(() => {
      expect(inspectCalls).toBe(2)
    })
    await waitFor(() => {
      expect(confirm().textContent).toContain('5')
    })
    expect(confirm().disabled).toBe(true)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000)
    })
    await waitFor(() => {
      expect(confirm().disabled).toBe(false)
    })
    expect(confirm().textContent).toBe('Roll back now')
    expect(confirm().getAttribute('aria-disabled')).toBeNull()
    fireEvent.click(confirm())
    await waitFor(() => {
      expect(executeCalls).toBe(1)
    })
    expect(restoreDraft).toHaveBeenCalledWith('s1', 'Hello recalled')
  })

  it('hard-blocks confirmation on running blockers and unlocks after Re-check', async () => {
    let inspectCalls = 0
    installFetch({
      [API_ENDPOINTS.rollbackInspect]: () => {
        inspectCalls += 1
        const data =
          inspectCalls === 1
            ? makeInspect({
                canExecute: false,
                blockers: [makeBlocker()],
              })
            : makeInspect()
        return jsonResponse({ ok: true, data })
      },
      [API_ENDPOINTS.rollbackExecute]: () =>
        jsonResponse({ ok: true, data: makeExecute() }),
    })
    renderModal()
    const dialog = await screen.findByRole('dialog')
    await within(dialog).findByText('Blocked by active work — stop these first')
    expect(within(dialog).getByText('Agent running')).toBeTruthy()
    expect(
      within(dialog).getByText('Agent is still running step 3'),
    ).toBeTruthy()
    expect(within(dialog).getByText('Session One')).toBeTruthy()
    expect(confirmButton(dialog).disabled).toBe(true)
    fireEvent.click(
      within(dialog).getByRole('button', {
        name: 'Re-check',
      }) as HTMLButtonElement,
    )
    await waitFor(() => {
      expect(inspectCalls).toBe(2)
    })
    await waitFor(() => {
      expect(
        within(dialog).queryByText('Blocked by active work — stop these first'),
      ).toBeNull()
    })
    await waitFor(() => {
      expect(confirmButton(dialog).disabled).toBe(false)
    })
  })

  it('shows workspace, first-reset, upgrade, attachment, and schedule notices', async () => {
    installFetch({
      [API_ENDPOINTS.rollbackInspect]: () =>
        jsonResponse({
          ok: true,
          data: makeInspect({
            isFirstUserMessageReset: true,
            requiresUpgradeToV4: true,
            hasNonTextAttachments: true,
            removedTurns: 2,
            removedMessages: 3,
            removedEvents: 4,
            activeSchedules: [makeScheduleNotice()],
          }),
        }),
    })
    renderModal()
    const dialog = await screen.findByRole('dialog')
    await within(dialog).findByText('Hello preview')
    expect(
      within(dialog).getByText('Roll back first message and reset session?'),
    ).toBeTruthy()
    expect(
      within(dialog).getByText(
        'Note: Rollback only reverts conversation context, Goal, and Timeline. Local workspace file edits are not reverted.',
      ),
    ).toBeTruthy()
    expect(
      within(dialog).getByText(
        'Rolling back the first user message clears all events and reopens this session as a fresh blank session (session-level settings are kept).',
      ),
    ).toBeTruthy()
    expect(
      within(dialog).getByText(
        'This session uses an older JSONL format and will be upgraded to v4 automatically before truncation.',
      ),
    ).toBeTruthy()
    expect(
      within(dialog).getByText(
        'This message contains image/file attachments. Only plain text is restored to the input box; re-attach files manually if needed.',
      ),
    ).toBeTruthy()
    expect(
      within(dialog).getByText('Active schedules bound to this session (1)'),
    ).toBeTruthy()
    expect(within(dialog).getByText('Daily task')).toBeTruthy()
    expect(within(dialog).getByText('Running')).toBeTruthy()
    expect(within(dialog).getByText('Direct target')).toBeTruthy()
    expect(
      within(dialog).getByText(
        'Removes 2 turn(s), 3 message(s) (4 event(s) total).',
      ),
    ).toBeTruthy()
  })

  it('shows only the inherited notice when rolling back into the inherited prefix with earlier turns', async () => {
    installFetch({
      [API_ENDPOINTS.rollbackInspect]: () =>
        jsonResponse({
          ok: true,
          data: makeInspect({
            rewritesInheritedPrefix: true,
            appendsInheritedMarker: true,
          }),
        }),
    })
    renderModal()
    const dialog = await screen.findByRole('dialog')
    await within(dialog).findByText('Hello preview')
    expect(
      within(dialog).getByText(
        'This message is in inherited history. Rolling back rewrites only this forked session’s inherited boundary and leaves the source session untouched.',
      ),
    ).toBeTruthy()
    expect(
      within(dialog).queryByText(
        'Rolling back the first user message clears all events and reopens this session as a fresh blank session (session-level settings are kept).',
      ),
    ).toBeNull()
  })

  it('shows both inherited and first-reset notices when rolling back the first inherited message', async () => {
    installFetch({
      [API_ENDPOINTS.rollbackInspect]: () =>
        jsonResponse({
          ok: true,
          data: makeInspect({
            isFirstUserMessageReset: true,
            rewritesInheritedPrefix: true,
            appendsInheritedMarker: false,
          }),
        }),
    })
    renderModal()
    const dialog = await screen.findByRole('dialog')
    await within(dialog).findByText('Hello preview')
    expect(
      within(dialog).getByText(
        'Rolling back the first user message clears all events and reopens this session as a fresh blank session (session-level settings are kept).',
      ),
    ).toBeTruthy()
    expect(
      within(dialog).getByText(
        'This message is in inherited history. Rolling back rewrites only this forked session’s inherited boundary and leaves the source session untouched.',
      ),
    ).toBeTruthy()
  })

  it('restores the recalled draft through restoreDraftAndReload without touching the clipboard', async () => {
    installFetch({
      [API_ENDPOINTS.rollbackInspect]: () =>
        jsonResponse({ ok: true, data: makeInspect() }),
      [API_ENDPOINTS.rollbackExecute]: () =>
        jsonResponse({ ok: true, data: makeExecute() }),
    })
    const writeText = installClipboardSpy()
    const reload = vi.fn()
    renderModal({ reload })
    const dialog = await screen.findByRole('dialog')
    await within(dialog).findByText('Hello preview')
    fireEvent.click(confirmButton(dialog))
    await waitFor(() => {
      expect(reload).toHaveBeenCalledTimes(1)
    })
    expect(
      JSON.parse(localStorage.getItem('dsh.conversation.s1') ?? 'null'),
    ).toEqual({
      draft: { text: 'Hello recalled', references: [] },
      view: null,
      viewRequest: null,
    })
    expect(
      JSON.parse(localStorage.getItem('dsh.sessions.current') ?? 'null'),
    ).toEqual({ sessionId: 's1' })
    expect(writeText).not.toHaveBeenCalled()
  })

  it('shows a selectable read-only textarea fallback and reload button when draft storage fails', async () => {
    installFetch({
      [API_ENDPOINTS.rollbackInspect]: () =>
        jsonResponse({ ok: true, data: makeInspect() }),
      [API_ENDPOINTS.rollbackExecute]: () =>
        jsonResponse({ ok: true, data: makeExecute() }),
    })
    const restoreDraft = vi.fn(() => ({
      ok: false as const,
      error: new Error('quota exceeded'),
    }))
    const reload = vi.fn()
    renderModal({ restoreDraft, reload })
    const dialog = await screen.findByRole('dialog')
    await within(dialog).findByText('Hello preview')
    fireEvent.click(confirmButton(dialog))
    await screen.findByText('Rollback completed, but restoring draft failed')
    const fallbackDialog = screen.getByRole('dialog')
    expect(
      within(fallbackDialog).getByText(
        'The session log was truncated, but browser storage blocked auto-filling the input box. Save the text below, then reload the page.',
      ),
    ).toBeTruthy()
    const textarea = fallbackDialog.querySelector(
      'textarea',
    ) as HTMLTextAreaElement | null
    expect(textarea).not.toBeNull()
    expect(textarea?.readOnly).toBe(true)
    expect(textarea?.value).toBe('Hello recalled')
    fireEvent.click(
      within(fallbackDialog).getByRole('button', {
        name: 'Reload page now',
      }),
    )
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('writes the draft and shows the warnings result view when execution has non-fatal warnings', async () => {
    installFetch({
      [API_ENDPOINTS.rollbackInspect]: () =>
        jsonResponse({ ok: true, data: makeInspect() }),
      [API_ENDPOINTS.rollbackExecute]: () =>
        jsonResponse({
          ok: true,
          data: makeExecute({
            warnings: ['Failed to reindex rolled-back session'],
          }),
        }),
    })
    const writeDraft = vi.fn(() => ({ ok: true as const }))
    const restoreDraft = vi.fn(() => ({ ok: true as const }))
    const reload = vi.fn()
    renderModal({ writeDraft, restoreDraft, reload })
    const dialog = await screen.findByRole('dialog')
    await within(dialog).findByText('Hello preview')
    fireEvent.click(confirmButton(dialog))
    await screen.findByText('Non-fatal warnings')
    const resultDialog = screen.getByRole('dialog')
    expect(writeDraft).toHaveBeenCalledWith('s1', 'Hello recalled')
    expect(restoreDraft).not.toHaveBeenCalled()
    expect(
      within(resultDialog).getByText('Failed to reindex rolled-back session'),
    ).toBeTruthy()
    const textarea = resultDialog.querySelector(
      'textarea',
    ) as HTMLTextAreaElement | null
    expect(textarea?.readOnly).toBe(true)
    expect(textarea?.value).toBe('Hello recalled')
    fireEvent.click(
      within(resultDialog).getByRole('button', { name: 'Reload page now' }),
    )
    expect(reload).toHaveBeenCalledTimes(1)
    expect(writeDraft).toHaveBeenCalledTimes(2)
  })

  it('shows the plan-stale error and lets Re-check refresh the plan', async () => {
    let inspectCalls = 0
    let executeCalls = 0
    installFetch({
      [API_ENDPOINTS.rollbackInspect]: () => {
        inspectCalls += 1
        return jsonResponse({
          ok: true,
          data: makeInspect({
            planHash: inspectCalls === 1 ? 'plan-hash-1' : 'plan-hash-2',
          }),
        })
      },
      [API_ENDPOINTS.rollbackExecute]: () => {
        executeCalls += 1
        if (executeCalls === 1) {
          return jsonResponse(
            {
              ok: false,
              code: 'rollback_plan_stale',
              error:
                'The rollback plan is stale because the session changed after inspection; inspect again before executing.',
              details: {
                expectedPlanHash: 'plan-hash-1',
                actualPlanHash: 'plan-hash-2',
              },
            },
            409,
          )
        }
        return jsonResponse({ ok: true, data: makeExecute() })
      },
    })
    renderModal()
    const dialog = await screen.findByRole('dialog')
    await within(dialog).findByText('Hello preview')
    fireEvent.click(confirmButton(dialog))
    await waitFor(() => {
      expect(executeCalls).toBe(1)
    })
    await within(dialog).findByText(
      'The session changed since preview. Click Re-check to refresh the rollback plan.',
    )
    expect(dialog.querySelector('.dsm-banner--error')).not.toBeNull()
    fireEvent.click(
      within(dialog).getByRole('button', {
        name: 'Re-check',
      }) as HTMLButtonElement,
    )
    await waitFor(() => {
      expect(inspectCalls).toBe(2)
    })
    await waitFor(() => {
      expect(
        within(dialog).queryByText(
          'The session changed since preview. Click Re-check to refresh the rollback plan.',
        ),
      ).toBeNull()
    })
    await waitFor(() => {
      expect(confirmButton(dialog).disabled).toBe(false)
    })
  })
})

describe('RollbackOverlay', () => {
  it('opens from the rollback store, inspects, and closes through the store', async () => {
    const inspectBodies: RollbackInspectRequest[] = []
    installFetch({
      [API_ENDPOINTS.rollbackInspect]: (init) => {
        inspectBodies.push(
          JSON.parse(String(init?.body ?? '{}')) as RollbackInspectRequest,
        )
        return jsonResponse({ ok: true, data: makeInspect() })
      },
    })
    const store = createRollbackStore({ probeCapability: () => true })
    render(
      <RollbackOverlay
        rollbackStore={store}
        t={enT}
        useDocumentPortal={useTestPortal}
      />,
    )
    expect(screen.queryByRole('dialog')).toBeNull()
    act(() => {
      store.open({ sessionId: 's1', cutSeq: 5, messageId: 'm1' })
    })
    const dialog = await screen.findByRole('dialog')
    await within(dialog).findByText('Hello preview')
    expect(inspectBodies).toEqual([
      { sessionId: 's1', cutSeq: 5, messageId: 'm1' },
    ])
    fireEvent.click(
      within(dialog).getByRole('button', {
        name: 'Cancel',
      }) as HTMLButtonElement,
    )
    await waitFor(() => {
      expect(store.getSnapshot()).toBeNull()
    })
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
