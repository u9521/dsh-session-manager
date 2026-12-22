import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type {
  FormEvent,
  KeyboardEvent as ReactKeyboardEvent,
  ReactNode,
} from 'react'
import {
  UNGROUPED_WORKSPACE_ID,
  type AdvancedSearchEventHit,
  type AdvancedSearchEventsRequest,
  type AdvancedSearchSessionsRequest,
  type AdvancedSearchSessionsResult,
  type AdvancedSearchSessionHit,
  type CrossWorkspaceMode,
  type IndexTaskPhase,
  type SearchIndexStatusResult,
  type SearchToolPolicyStatusResult,
  type SearchToolWorkspacePolicy,
  type UpdateSearchToolPolicyRequest,
  type WorkspaceIndexSummary,
} from '../../types.ts'
import {
  cancelWorkspaceIndex,
  clearWorkspaceIndex,
  compactSearchIndex,
  getSearchIndexStatus,
  getSearchToolPolicy,
  rebuildWorkspaceIndex,
  searchEvents,
  searchSessions,
  SessionManagerApiError,
  updateSearchToolPolicy,
  updateWorkspaceIndex,
} from '../api.ts'
import { errorMessage } from '../errors.ts'
import { formatBytes, formatTimestamp, shortId } from '../format.ts'
import { toTranslator, type Translator } from '../locale/index.ts'
import { Badge, type BadgeVariant, type StateDotVariant } from '../ui/Badge.tsx'
import { Banner } from '../ui/Banner.tsx'
import { BatchBar } from '../ui/BatchBar.tsx'
import { Button } from '../ui/Button.tsx'
import { Checkbox } from '../ui/Checkbox.tsx'
import { EmptyState } from '../ui/EmptyState.tsx'
import { FilterChip } from '../ui/FilterChip.tsx'
import {
  IconChevronDown,
  IconChevronUp,
  IconInfo,
  IconRefresh,
  IconSearch,
  IconWarningTriangle,
} from '../ui/Icons.tsx'
import {
  ListDrawer,
  ListRow,
  ListShell,
  SubRow,
  VirtualList,
} from '../ui/ListRow.tsx'
import { MetricsStrip } from '../ui/MetricsStrip.tsx'
import { TaskCard, type TaskStatus } from '../ui/ProgressBar.tsx'
import { SearchInput } from '../ui/SearchInput.tsx'
import { SectionHeader } from '../ui/SectionHeader.tsx'
import { SkeletonList, SkeletonMetrics } from '../ui/Skeleton.tsx'
import { parseSearchQuery, removeQueryChip } from './search-query-parser.ts'
import { invertSelection } from './selection.ts'
import {
  getWorkspaceBatchTargets,
  pruneSelectedWorkspaceIds,
  resolveCancelledWorkspace,
  summarizeWorkspaceBatchResults,
} from './workspace-index-actions.ts'

type EventRange = 'messages' | 'all' | 'tools'
type MatchesPerSession = 1 | 3 | 5

const EVENT_RANGES: readonly EventRange[] = ['messages', 'all', 'tools']
const MATCHES_PER_SESSION_OPTIONS: readonly MatchesPerSession[] = [1, 3, 5]

const EVENT_RANGE_TYPES: Record<EventRange, readonly string[] | undefined> = {
  messages: ['user/message', 'assistant/message'],
  all: undefined,
  tools: ['tool/call', 'tool/result'],
}

const DEFAULT_WORKSPACE_TOOL_POLICY: SearchToolWorkspacePolicy = {
  toolDisabledOverride: false,
  allowCrossWorkspaceRead: true,
  crossWorkspaceEnabled: 'inherit',
  currentSessionSearchEnabled: 'inherit',
  updatedAt: 0,
}

const BACKSLASH = String.fromCharCode(92)
const REGEX_SPECIALS = new Set([
  BACKSLASH,
  '^',
  '$',
  '.',
  '*',
  '+',
  '?',
  '(',
  ')',
  '[',
  ']',
  '{',
  '}',
  '|',
])

interface EventPaneState {
  loading: boolean
  error: unknown
  items: AdvancedSearchEventHit[]
  nextCursor: string | null
  total: number
}

function emptyEventPane(): EventPaneState {
  return {
    loading: false,
    error: null,
    items: [],
    nextCursor: null,
    total: 0,
  }
}

function makeUngroupedSummary(): WorkspaceIndexSummary {
  return {
    workspaceId: UNGROUPED_WORKSPACE_ID,
    title: '',
    path: null,
    isUngrouped: true,
    enabled: false,
    includeToolResult: false,
    status: 'idle',
    totalSessions: 0,
    indexedSessions: 0,
    indexSizeBytes: 0,
    progressCompleted: 0,
    progressTotal: 0,
    lastFailed: 0,
    lastIndexedAt: null,
    lastError: null,
    updatedAt: 0,
  }
}

function taskPhaseBadgeVariant(phase: IndexTaskPhase): BadgeVariant {
  switch (phase) {
    case 'completed':
      return 'success'
    case 'failed':
      return 'danger'
    case 'cancelled':
      return 'warn'
    case 'queued':
      return 'neutral'
    case 'scanning':
    case 'indexing':
    case 'compacting':
    default:
      return 'info'
  }
}

function taskPhaseStatus(phase: IndexTaskPhase): TaskStatus {
  switch (phase) {
    case 'completed':
      return 'completed'
    case 'cancelled':
      return 'cancelled'
    case 'failed':
      return 'failed'
    default:
      return 'running'
  }
}

function eventsRangeTypes(range: EventRange): string[] | undefined {
  const types = EVENT_RANGE_TYPES[range]
  return types === undefined ? undefined : [...types]
}

function escapeRegExp(value: string): string {
  let escaped = ''
  for (const char of value) {
    escaped += REGEX_SPECIALS.has(char) ? BACKSLASH + char : char
  }
  return escaped
}

/**
 * Case-insensitive highlight of the query tokens inside a plain snippet.
 * Returns React text/mark nodes only — never HTML — so snippets stay inert.
 */
function highlightText(text: string, tokens: readonly string[]): ReactNode[] {
  const cleaned = tokens
    .map((token) => token.trim())
    .filter((token) => token.length > 0)
  if (cleaned.length === 0) return [text]
  const unique = [...new Set(cleaned)].sort((a, b) => b.length - a.length)
  let pattern: RegExp
  try {
    pattern = new RegExp(unique.map(escapeRegExp).join('|'), 'gi')
  } catch {
    // Defensive: if a token still produces an invalid pattern, skip
    // highlighting rather than breaking snippet rendering.
    return [text]
  }
  const nodes: ReactNode[] = []
  let last = 0
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0
    if (index > last) nodes.push(text.slice(last, index))
    nodes.push(
      <mark key={`${index}-${match[0]}`} className="dsm-search-mark">
        {match[0]}
      </mark>,
    )
    last = index + match[0].length
  }
  if (last < text.length) nodes.push(text.slice(last))
  return nodes.length > 0 ? nodes : [text]
}

interface ActiveFilterChipItem {
  id: string
  label: string
  onRemove: () => void
}

export interface SearchSectionProps {
  /** Namespace-bound translator; English is used when omitted. */
  t?: Translator
  /** Increment to trigger an index status refresh from the parent page. */
  refreshToken?: number
  /** Workspace id supplied by a workspace context-menu jump, when present. */
  focusedWorkspaceId?: string | null
  /** Called once the focused workspace id has been consumed. */
  onClearFocus?: () => void
  /** Best-effort host session opener; the open button is disabled when absent. */
  openHostSession?: (sessionId: string) => void
  /** Best-effort toast notification callback. */
  notify?: (text: string, success?: boolean) => void
  /** Reports database footprint and active indexing task to parent page header. */
  onIndexSummaryChange?: (summary: {
    dbSizeBytes: number
    reclaimableBytes: number
    activeTask: string | null
  }) => void
  /** Notifies the parent page header to refresh background index task polling. */
  onIndexTasksChanged?: () => void
  /** Wakes the page header unified background task center. */
  onTasksActivity?: () => void
}

/**
 * Search & Index tab: advanced full-text search with query syntax chips,
 * inline syntax validation, syntax help, keyboard shortcuts (`/` and `Esc`),
 * session & event hit inspection, and L3 per-workspace index management.
 */
export function SearchSection({
  t,
  refreshToken = 0,
  focusedWorkspaceId = null,
  onClearFocus,
  openHostSession,
  notify,
  onIndexSummaryChange,
  onIndexTasksChanged,
  onTasksActivity,
}: SearchSectionProps) {
  const translate = t ?? toTranslator(undefined)
  const searchHeadingId = useId()
  const toolsHeadingId = useId()
  const indexHeadingId = useId()
  const syntaxHelpId = useId()
  const baseId = useId()
  const mountedRef = useRef(true)
  // Monotonic request ids: a slow response from an earlier refresh must not
  // overwrite newer status or policy state.
  const statusSeqRef = useRef(0)
  const toolPolicySeqRef = useRef(0)
  // Serialize tool-policy mutations so rapid checkbox toggles cannot race.
  const toolPolicySavingRef = useRef(false)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const onClearFocusRef = useRef(onClearFocus)
  onClearFocusRef.current = onClearFocus
  const notifyRef = useRef(notify)
  notifyRef.current = notify
  const onIndexSummaryChangeRef = useRef(onIndexSummaryChange)
  onIndexSummaryChangeRef.current = onIndexSummaryChange
  const onIndexTasksChangedRef = useRef(onIndexTasksChanged)
  onIndexTasksChangedRef.current = onIndexTasksChanged
  const onTasksActivityRef = useRef(onTasksActivity)
  onTasksActivityRef.current = onTasksActivity
  const translateRef = useRef(translate)
  translateRef.current = translate

  const notifyTasksActivity = useCallback((): void => {
    if (onTasksActivityRef.current !== undefined) {
      onTasksActivityRef.current()
    } else {
      onIndexTasksChangedRef.current?.()
    }
  }, [])

  const [indexStatus, setIndexStatus] =
    useState<SearchIndexStatusResult | null>(null)
  const [statusLoading, setStatusLoading] = useState(true)
  const [statusError, setStatusError] = useState<unknown>(null)
  const [toolPolicy, setToolPolicy] =
    useState<SearchToolPolicyStatusResult | null>(null)
  const [toolPolicyLoading, setToolPolicyLoading] = useState(true)
  const [toolPolicyError, setToolPolicyError] = useState<unknown>(null)
  const [toolPolicySaveError, setToolPolicySaveError] = useState<unknown>(null)
  const [toolPolicySaving, setToolPolicySaving] = useState(false)
  const [query, setQuery] = useState('')
  const [workspaceFilter, setWorkspaceFilter] = useState('')
  const [eventRange, setEventRange] = useState<EventRange>('messages')
  const [matchesPerSession, setMatchesPerSession] =
    useState<MatchesPerSession>(3)
  const [syntaxHelpOpen, setSyntaxHelpOpen] = useState(false)
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState<unknown>(null)
  const [searchResult, setSearchResult] =
    useState<AdvancedSearchSessionsResult | null>(null)
  const [submittedEventTypes, setSubmittedEventTypes] = useState<
    string[] | undefined
  >(undefined)
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const [eventPanes, setEventPanes] = useState<Record<string, EventPaneState>>(
    {},
  )
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set())
  const [selectedWorkspaceIds, setSelectedWorkspaceIds] = useState<Set<string>>(
    () => new Set(),
  )
  const [batchBusy, setBatchBusy] = useState(false)
  const [compactBusy, setCompactBusy] = useState(false)
  const [actionError, setActionError] = useState<unknown>(null)
  const [focusedHighlight, setFocusedHighlight] = useState<string | null>(null)
  const [pendingFocus, setPendingFocus] = useState<string | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const loadStatus = useCallback(async (): Promise<void> => {
    const seq = statusSeqRef.current + 1
    statusSeqRef.current = seq
    try {
      const next = await getSearchIndexStatus()
      if (!mountedRef.current || seq !== statusSeqRef.current) return
      setIndexStatus(next)
      setStatusError(null)
    } catch (error) {
      if (!mountedRef.current || seq !== statusSeqRef.current) return
      setStatusError(error)
    } finally {
      if (mountedRef.current && seq === statusSeqRef.current) {
        setStatusLoading(false)
      }
    }
  }, [])

  const loadToolPolicy = useCallback(async (): Promise<void> => {
    const seq = toolPolicySeqRef.current + 1
    toolPolicySeqRef.current = seq
    try {
      const next = await getSearchToolPolicy()
      if (!mountedRef.current || seq !== toolPolicySeqRef.current) return
      setToolPolicy(next)
      setToolPolicyError(null)
    } catch (error) {
      if (!mountedRef.current || seq !== toolPolicySeqRef.current) return
      setToolPolicyError(error)
    } finally {
      if (mountedRef.current && seq === toolPolicySeqRef.current) {
        setToolPolicyLoading(false)
      }
    }
  }, [])

  const runToolPolicyUpdate = useCallback(
    async (body: UpdateSearchToolPolicyRequest): Promise<void> => {
      if (toolPolicySavingRef.current) return
      toolPolicySavingRef.current = true
      setToolPolicySaving(true)
      setToolPolicySaveError(null)
      try {
        const next = await updateSearchToolPolicy(body)
        if (!mountedRef.current) return
        setToolPolicy(next)
        setToolPolicyError(null)
      } catch (error) {
        if (!mountedRef.current) return
        setToolPolicySaveError(error)
      } finally {
        toolPolicySavingRef.current = false
        if (mountedRef.current) setToolPolicySaving(false)
      }
    },
    [],
  )

  useEffect(() => {
    void loadStatus()
    void loadToolPolicy()
  }, [loadStatus, loadToolPolicy, refreshToken])

  const workspaces = useMemo<WorkspaceIndexSummary[]>(() => {
    const raw = indexStatus?.workspaces ?? []
    const grouped = raw.filter(
      (item) => item.workspaceId !== UNGROUPED_WORKSPACE_ID,
    )
    // The ungrouped pseudo-workspace always sorts last so real workspaces lead
    // the management list.
    const ungrouped =
      raw.find((item) => item.workspaceId === UNGROUPED_WORKSPACE_ID) ??
      makeUngroupedSummary()
    return [...grouped, ungrouped]
  }, [indexStatus])

  const enabledWorkspaces = useMemo(
    () => workspaces.filter((item) => item.enabled),
    [workspaces],
  )

  const toolPolicyByWorkspace = useMemo(() => {
    const map = new Map<
      string,
      SearchToolPolicyStatusResult['workspaces'][number]
    >()
    if (toolPolicy !== null) {
      for (const entry of toolPolicy.workspaces) {
        map.set(entry.workspaceId, entry)
      }
    }
    return map
  }, [toolPolicy])

  useEffect(() => {
    if (indexStatus === null) return
    setSelectedWorkspaceIds((prev) =>
      pruneSelectedWorkspaceIds(prev, workspaces),
    )
  }, [indexStatus, workspaces])

  const selectableWorkspaceIds = useMemo(
    () => workspaces.map((item) => item.workspaceId),
    [workspaces],
  )
  const batchTargets = useMemo(
    () => getWorkspaceBatchTargets(workspaces, selectedWorkspaceIds),
    [workspaces, selectedWorkspaceIds],
  )
  const selectedCount = selectedWorkspaceIds.size
  const totalSelectable = selectableWorkspaceIds.length

  useEffect(() => {
    if (indexStatus === null) return
    const indexingWs = indexStatus.workspaces.find(
      (item) => item.status === 'indexing',
    )
    const activeTask =
      indexingWs !== undefined
        ? translateRef.current('searchIndex.status.indexing', {
            completed: indexingWs.progressCompleted,
            total: indexingWs.progressTotal,
          })
        : null
    onIndexSummaryChangeRef.current?.({
      dbSizeBytes: indexStatus.dbStats.dbSizeBytes,
      reclaimableBytes: indexStatus.dbStats.reclaimableBytes,
      activeTask,
    })
  }, [indexStatus])

  // Global `/` shortcut focuses the search input outside text inputs/selects.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey) {
        return
      }
      const target = event.target
      if (target instanceof HTMLElement) {
        // Never steal `/` from a field where the user is typing a path or query.
        const tag = target.tagName
        if (
          tag === 'INPUT' ||
          tag === 'TEXTAREA' ||
          tag === 'SELECT' ||
          target.isContentEditable
        ) {
          return
        }
      }
      const input = searchInputRef.current
      if (input === null || input.disabled) return
      event.preventDefault()
      input.focus()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [])

  // Consume a workspace context-menu jump: remember the target and highlight
  // the row, then release the parent's one-shot focus state.
  useEffect(() => {
    if (
      focusedWorkspaceId === null ||
      focusedWorkspaceId === undefined ||
      focusedWorkspaceId === ''
    ) {
      return
    }
    setPendingFocus(focusedWorkspaceId)
    setFocusedHighlight(focusedWorkspaceId)
    onClearFocusRef.current?.()
  }, [focusedWorkspaceId])

  useEffect(() => {
    if (pendingFocus === null || indexStatus === null) return
    const target = workspaces.find((item) => item.workspaceId === pendingFocus)
    // Apply the filter only after status has loaded, when the workspace's
    // enabled flag is known; otherwise the stale-filter cleanup below would
    // immediately clear it.
    if (target !== undefined && target.enabled) setWorkspaceFilter(pendingFocus)
    setPendingFocus(null)
  }, [pendingFocus, indexStatus, workspaces])

  // Drop a stale workspace filter when its workspace becomes disabled.
  useEffect(() => {
    if (workspaceFilter === '' || indexStatus === null) return
    const stillEnabled = workspaces.some(
      (item) => item.workspaceId === workspaceFilter && item.enabled,
    )
    if (!stillEnabled) setWorkspaceFilter('')
  }, [workspaceFilter, workspaces, indexStatus])

  const parsedQuery = useMemo(() => parseSearchQuery(query), [query])

  const workspaceLabel = useCallback(
    (workspaceId: string, workspaceTitle: string | null): string => {
      if (workspaceId === UNGROUPED_WORKSPACE_ID) {
        return translateRef.current('search.workspace.ungrouped')
      }
      if (workspaceTitle !== null && workspaceTitle !== '')
        return workspaceTitle
      return shortId(workspaceId)
    },
    [],
  )

  const activeChips = useMemo<ActiveFilterChipItem[]>(() => {
    const list: ActiveFilterChipItem[] = []
    if (workspaceFilter !== '') {
      const ws = workspaces.find((item) => item.workspaceId === workspaceFilter)
      const wsText = workspaceLabel(workspaceFilter, ws?.title ?? null)
      list.push({
        id: `filter:workspace:${workspaceFilter}`,
        label: translate('search.chip.workspace', { value: wsText }),
        onRemove: () => {
          setWorkspaceFilter('')
        },
      })
    }
    if (eventRange !== 'messages') {
      list.push({
        id: `filter:range:${eventRange}`,
        label: translate('search.chip.range', {
          value: translate(`search.form.eventRange.${eventRange}`),
        }),
        onRemove: () => {
          setEventRange('messages')
        },
      })
    }
    for (const chip of parsedQuery.chips) {
      list.push({
        id: chip.id,
        label: chip.label,
        onRemove: () => {
          setQuery((prev) => removeQueryChip(prev, chip))
        },
      })
    }
    return list
  }, [
    workspaceFilter,
    workspaces,
    workspaceLabel,
    eventRange,
    parsedQuery.chips,
    translate,
  ])

  const runSearch = useCallback(
    async (options?: {
      cursor?: string
      append?: boolean
      matchesPerSession?: MatchesPerSession
    }): Promise<void> => {
      const trimmed = query.trim()
      if (trimmed === '' || parsedQuery.error !== null) return
      const eventTypes = eventsRangeTypes(eventRange)
      const body: AdvancedSearchSessionsRequest = {
        query: trimmed,
        matchesPerSession: options?.matchesPerSession ?? matchesPerSession,
      }
      if (workspaceFilter !== '') body.workspaceIds = [workspaceFilter]
      if (eventTypes !== undefined) body.eventTypes = eventTypes
      if (options?.cursor !== undefined) body.cursor = options.cursor
      setSearching(true)
      setSearchError(null)
      try {
        const result = await searchSessions(body)
        if (!mountedRef.current) return
        if (options?.append === true) {
          setSearchResult((prev) =>
            prev === null
              ? result
              : {
                  ...result,
                  items: [...prev.items, ...result.items],
                },
          )
        } else {
          // A fresh search invalidates expanded hit drawers and their cached
          // event pages from the previous result set.
          setSearchResult(result)
          setExpanded(new Set())
          setEventPanes({})
        }
        setSubmittedEventTypes(eventTypes)
      } catch (error) {
        if (!mountedRef.current) return
        setSearchError(error)
      } finally {
        if (mountedRef.current) setSearching(false)
      }
    },
    [query, parsedQuery.error, eventRange, workspaceFilter, matchesPerSession],
  )

  const loadEventHits = useCallback(
    async (sessionId: string, cursor?: string): Promise<void> => {
      if (searchResult === null) return
      const body: AdvancedSearchEventsRequest = {
        sessionId,
        query: searchResult.query,
      }
      if (submittedEventTypes !== undefined) {
        body.eventTypes = submittedEventTypes
      }
      if (cursor !== undefined) body.cursor = cursor
      setEventPanes((prev) => ({
        ...prev,
        [sessionId]: {
          ...(prev[sessionId] ?? emptyEventPane()),
          loading: true,
          error: null,
        },
      }))
      try {
        const result = await searchEvents(body)
        if (!mountedRef.current) return
        setEventPanes((prev) => {
          const existing = prev[sessionId] ?? emptyEventPane()
          return {
            ...prev,
            [sessionId]: {
              loading: false,
              error: null,
              items:
                cursor === undefined
                  ? result.items
                  : [...existing.items, ...result.items],
              nextCursor: result.nextCursor,
              total: result.totalMatchedEvents,
            },
          }
        })
      } catch (error) {
        if (!mountedRef.current) return
        setEventPanes((prev) => ({
          ...prev,
          [sessionId]: {
            ...(prev[sessionId] ?? emptyEventPane()),
            loading: false,
            error,
          },
        }))
      }
    },
    [searchResult, submittedEventTypes],
  )

  const toggleHitExpanded = (sessionId: string): void => {
    const wasOpen = expanded.has(sessionId)
    if (!wasOpen && eventPanes[sessionId] === undefined) {
      void loadEventHits(sessionId)
    }
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(sessionId)) next.delete(sessionId)
      else next.add(sessionId)
      return next
    })
  }

  const clearSearch = (): void => {
    setQuery('')
    setSearchResult(null)
    setSearchError(null)
    setExpanded(new Set())
    setEventPanes({})
  }

  const handleSearchInputKeyDown = (
    event: ReactKeyboardEvent<HTMLInputElement>,
  ): void => {
    if (event.key === 'Escape') {
      event.preventDefault()
      if (query !== '') {
        clearSearch()
      } else {
        searchInputRef.current?.blur()
      }
      return
    }
    if (
      event.key === 'Backspace' &&
      query === '' &&
      event.currentTarget.selectionStart === 0 &&
      event.currentTarget.selectionEnd === 0 &&
      activeChips.length > 0
    ) {
      // Backspace at the start of an empty query removes the trailing chip,
      // mirroring token-editor behavior.
      const lastChip = activeChips[activeChips.length - 1]
      if (lastChip !== undefined) {
        event.preventDefault()
        lastChip.onRemove()
      }
    }
  }

  const applySummary = useCallback((summary: WorkspaceIndexSummary): void => {
    setIndexStatus((prev) => {
      if (prev === null) return prev
      const nextWorkspaces = prev.workspaces.some(
        (item) => item.workspaceId === summary.workspaceId,
      )
        ? prev.workspaces.map((item) =>
            item.workspaceId === summary.workspaceId ? summary : item,
          )
        : [...prev.workspaces, summary]
      return {
        ...prev,
        workspaces: nextWorkspaces,
        enabledWorkspaceCount: nextWorkspaces.filter((item) => item.enabled)
          .length,
        totalIndexedSessions: nextWorkspaces.reduce(
          (sum, item) => sum + item.indexedSessions,
          0,
        ),
      }
    })
  }, [])

  const cancelWorkspaceTask = useCallback(
    async (
      workspace: WorkspaceIndexSummary,
      taskId?: string,
    ): Promise<WorkspaceIndexSummary> => {
      const result = await cancelWorkspaceIndex(
        taskId !== undefined
          ? { taskId }
          : { workspaceId: workspace.workspaceId },
      )
      return resolveCancelledWorkspace(result, workspace)
    },
    [],
  )

  const runWorkspaceAction = useCallback(
    async (
      workspaceId: string,
      action: () => Promise<WorkspaceIndexSummary>,
      notifyMessage?: string,
      options?: { refreshStatus?: boolean; refreshToolPolicy?: boolean },
    ): Promise<void> => {
      setActionError(null)
      setBusyIds((prev) => new Set(prev).add(workspaceId))
      try {
        const summary = await action()
        if (!mountedRef.current) return
        applySummary(summary)
        notifyTasksActivity()
        if (notifyMessage !== undefined) {
          notifyRef.current?.(notifyMessage, true)
        }
        if (options?.refreshStatus === true) {
          void loadStatus()
        }
        if (options?.refreshToolPolicy === true) {
          void loadToolPolicy()
        }
      } catch (error) {
        if (!mountedRef.current) return
        setActionError(error)
      } finally {
        if (mountedRef.current) {
          setBusyIds((prev) => {
            const next = new Set(prev)
            next.delete(workspaceId)
            return next
          })
        }
      }
    },
    [applySummary, loadStatus, loadToolPolicy, notifyTasksActivity],
  )

  const toggleSelectAllWorkspaces = useCallback((): void => {
    setSelectedWorkspaceIds((prev) => {
      if (
        selectableWorkspaceIds.length > 0 &&
        prev.size >= selectableWorkspaceIds.length
      ) {
        return new Set()
      }
      return new Set(selectableWorkspaceIds)
    })
  }, [selectableWorkspaceIds])

  const invertWorkspaceSelection = useCallback((): void => {
    setSelectedWorkspaceIds((prev) =>
      invertSelection(prev, selectableWorkspaceIds),
    )
  }, [selectableWorkspaceIds])

  const toggleWorkspaceSelected = useCallback(
    (workspaceId: string, checked: boolean): void => {
      setSelectedWorkspaceIds((prev) => {
        const next = new Set(prev)
        if (checked) next.add(workspaceId)
        else next.delete(workspaceId)
        return next
      })
    },
    [],
  )

  const runBatchAction = useCallback(
    async (
      targets: readonly WorkspaceIndexSummary[],
      action: (
        workspace: WorkspaceIndexSummary,
      ) => Promise<WorkspaceIndexSummary>,
    ): Promise<void> => {
      if (targets.length === 0) return
      const targetIds = targets.map((item) => item.workspaceId)
      const labelById = new Map(
        targets.map((item) => [
          item.workspaceId,
          workspaceLabel(item.workspaceId, item.title),
        ]),
      )
      setActionError(null)
      setBatchBusy(true)
      setBusyIds((prev) => {
        const next = new Set(prev)
        for (const id of targetIds) next.add(id)
        return next
      })
      try {
        // Run targets concurrently but settle each independently: one failed
        // workspace must not discard summaries already returned by others.
        const settled = await Promise.allSettled(
          targets.map(async (workspace) => {
            const summary = await action(workspace)
            if (mountedRef.current) applySummary(summary)
            return summary
          }),
        )
        if (!mountedRef.current) return
        const { summaries, failures } = summarizeWorkspaceBatchResults(
          targets,
          settled,
        )
        const succeeded = summaries.length
        const failed = failures.length
        if (failed > 0) {
          // Surface a single failure as-is; combine multiple failures with
          // workspace labels so the banner identifies every affected row.
          const firstFailure = failures[0]
          const combined =
            failed === 1 && firstFailure !== undefined
              ? firstFailure.error
              : new Error(
                  failures
                    .map(({ workspaceId, error }) => {
                      const label = labelById.get(workspaceId) ?? workspaceId
                      return `${label}: ${errorMessage(error, translateRef.current)}`
                    })
                    .join('; '),
                )
          setActionError(combined)
        }
        if (failed === 0 && succeeded > 0) {
          notifyRef.current?.(
            translateRef.current('searchIndex.batch.notifyDone', {
              count: succeeded,
            }),
            true,
          )
        } else if (succeeded > 0 && failed > 0) {
          notifyRef.current?.(
            translateRef.current('searchIndex.batch.notifyPartial', {
              succeeded,
              failed,
            }),
            false,
          )
        }
        void loadStatus()
        void loadToolPolicy()
        notifyTasksActivity()
      } finally {
        if (mountedRef.current) {
          setBatchBusy(false)
          setBusyIds((prev) => {
            const next = new Set(prev)
            for (const id of targetIds) next.delete(id)
            return next
          })
        }
      }
    },
    [
      applySummary,
      loadStatus,
      loadToolPolicy,
      workspaceLabel,
      notifyTasksActivity,
    ],
  )

  const handleCompact = useCallback(async (): Promise<void> => {
    setActionError(null)
    setCompactBusy(true)
    notifyTasksActivity()
    try {
      await compactSearchIndex()
      if (!mountedRef.current) return
      notifyRef.current?.(
        translateRef.current('searchIndex.notifyCompacted'),
        true,
      )
      notifyTasksActivity()
      void loadStatus()
    } catch (error) {
      if (!mountedRef.current) return
      setActionError(error)
    } finally {
      if (mountedRef.current) setCompactBusy(false)
    }
  }, [loadStatus, notifyTasksActivity])

  const staleCursor =
    searchError instanceof SessionManagerApiError &&
    searchError.code === 'stale_cursor'

  const searchUnavailable = indexStatus !== null && !indexStatus.available
  const noEnabledWorkspaces =
    indexStatus !== null && enabledWorkspaces.length === 0
  const searchBlocked = searchUnavailable || noEnabledWorkspaces
  const statusErrorMessage =
    statusError !== null ? errorMessage(statusError, translate) : ''
  const dbStats = indexStatus?.dbStats ?? null
  const activeCompactTask =
    indexStatus?.workerStatus.activeTask?.kind === 'db_compact'
      ? indexStatus.workerStatus.activeTask
      : (indexStatus?.workerStatus.queuedTasks.find(
          (task) => task.kind === 'db_compact',
        ) ?? null)
  const compacting = compactBusy || activeCompactTask !== null
  const canCompact =
    indexStatus !== null && !compacting && (dbStats?.reclaimableBytes ?? 0) > 0

  const toolsEnabledOptId = `${baseId}-tools-enabled`
  const onlyIndexedOptId = `${baseId}-tools-only-indexed`
  const allowCurrentSessionOptId = `${baseId}-tools-allow-current-session`
  const allowCrossDefaultOptId = `${baseId}-tools-allow-cross-default`
  const retryToolPolicy = (
    <Button
      variant="secondary"
      size="sm"
      onClick={() => {
        setToolPolicyLoading(true)
        void loadToolPolicy()
      }}
    >
      {translate('panel.retry')}
    </Button>
  )

  const renderHit = (
    hit: AdvancedSearchSessionHit,
    index: number,
  ): ReactNode => {
    const isOpen = expanded.has(hit.sessionId)
    const pane = eventPanes[hit.sessionId]
    const hitListId = `${baseId}-hits-${index}`
    const tokens = searchResult?.queryTokens ?? []
    const title =
      hit.title !== null && hit.title !== ''
        ? hit.title
        : translate('badge.untitled')
    const topMatches =
      hit.matches && hit.matches.length > 0 ? hit.matches : [hit.bestMatch]
    const primaryMatch = topMatches[0] ?? hit.bestMatch
    const showExpandButton = isOpen || hit.matchCount > topMatches.length
    return (
      <>
        <ListRow
          variant="search"
          onToggle={() => {
            toggleHitExpanded(hit.sessionId)
          }}
        >
          <div className="dsm-row-main dsm-search-hit">
            <div className="dsm-row-title-line">
              <span className="dsm-row-title" title={title}>
                {title}
              </span>
              {hit.liveOverlay === true ? (
                <Badge variant="warn">
                  {translate('search.badge.liveOverlay')}
                </Badge>
              ) : null}
              {hit.origin !== null ? (
                <Badge variant="outline">
                  {translate(`badge.origin.${hit.origin}`)}
                </Badge>
              ) : null}
              <Badge variant="info">
                {translate('search.badge.hits', { count: hit.matchCount })}
              </Badge>
              {topMatches.length === 1 ? (
                <Badge variant="outline">
                  {translate(`search.badge.match.${primaryMatch.matchField}`)}
                </Badge>
              ) : null}
              <Badge variant="neutral">
                {workspaceLabel(hit.workspaceId, hit.workspaceTitle)}
              </Badge>
            </div>
            {topMatches.length === 1 ? (
              <>
                <div className="dsm-search-hit-snippet">
                  {highlightText(primaryMatch.snippet, tokens)}
                </div>
                <div className="dsm-search-hit-meta">
                  <span>{primaryMatch.type}</span>
                  <span className="dsm-num">
                    {formatTimestamp(primaryMatch.time)}
                  </span>
                  <span className="dsm-search-hit-seq">
                    {translate('search.hit.seq', { seq: primaryMatch.seq })}
                  </span>
                </div>
              </>
            ) : (
              <ul className="dsm-search-hit-matches">
                {topMatches.map((match, matchIndex) => (
                  <li
                    key={`${match.seq}-${matchIndex}`}
                    className="dsm-search-hit-match"
                  >
                    <div className="dsm-search-hit-snippet">
                      {highlightText(match.snippet, tokens)}
                    </div>
                    <div className="dsm-search-hit-meta">
                      <Badge variant="outline">
                        {translate(`search.badge.match.${match.matchField}`)}
                      </Badge>
                      <span>{match.type}</span>
                      <span className="dsm-num">
                        {formatTimestamp(match.time)}
                      </span>
                      <span className="dsm-search-hit-seq">
                        {translate('search.hit.seq', { seq: match.seq })}
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="dsm-search-hit-actions">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                openHostSession?.(hit.sessionId)
              }}
              disabled={openHostSession === undefined}
              title={
                openHostSession === undefined
                  ? translate('search.openSessionUnavailable')
                  : undefined
              }
            >
              {translate('search.openSession')}
            </Button>
            {showExpandButton ? (
              <Button
                variant="ghost"
                size="sm"
                icon={isOpen ? <IconChevronUp /> : <IconChevronDown />}
                aria-expanded={isOpen}
                aria-controls={isOpen ? hitListId : undefined}
                onClick={() => {
                  toggleHitExpanded(hit.sessionId)
                }}
              >
                {isOpen
                  ? translate('search.collapseHits')
                  : translate('search.expandHits', { count: hit.matchCount })}
              </Button>
            ) : null}
          </div>
        </ListRow>
        <ListDrawer open={isOpen} id={hitListId}>
          <div className="dsm-drawer-meta">
            <div className="dsm-drawer-meta-row">
              <span className="dsm-drawer-meta-label">
                {translate('session.idLabel')}
              </span>
              <span className="dsm-drawer-meta-value dsm-mono">
                {hit.sessionId}
              </span>
            </div>
          </div>
          {pane === undefined || (pane.loading && pane.items.length === 0) ? (
            <SkeletonList
              rows={3}
              variant="secondary"
              ariaLabel={translate('search.events.loading')}
            />
          ) : null}
          {pane !== undefined && pane.error !== null ? (
            <Banner
              variant="error"
              title={
                pane.error instanceof SessionManagerApiError &&
                pane.error.code === 'workspace_index_disabled'
                  ? translate('error.workspace_index_disabled')
                  : translate('search.events.error', {
                      message: errorMessage(pane.error, translate),
                    })
              }
              actions={
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    void loadEventHits(hit.sessionId)
                  }}
                >
                  {translate('panel.retry')}
                </Button>
              }
            />
          ) : null}
          {pane !== undefined &&
          !pane.loading &&
          pane.error === null &&
          pane.items.length === 0 ? (
            <EmptyState title={translate('search.events.empty')} />
          ) : null}
          {pane !== undefined && pane.items.length > 0 ? (
            <ul className="dsm-sublist">
              {pane.items.map((event) => (
                <SubRow key={`${event.sessionId}-${event.seq}`} variant="event">
                  <span className="dsm-search-hit-seq">
                    {translate('search.hit.seq', { seq: event.seq })}
                  </span>
                  <div className="dsm-search-hit">
                    <div className="dsm-search-hit-meta">
                      <Badge variant="outline">{event.type}</Badge>
                      <Badge variant="neutral">
                        {translate(`search.surface.${event.surface}`)}
                      </Badge>
                    </div>
                    <div className="dsm-search-hit-snippet">
                      {highlightText(event.snippet, tokens)}
                    </div>
                  </div>
                  <span className="dsm-search-hit-time dsm-row-time">
                    {formatTimestamp(event.time)}
                  </span>
                </SubRow>
              ))}
            </ul>
          ) : null}
          {pane?.nextCursor !== null && pane?.nextCursor !== undefined ? (
            <Button
              variant="secondary"
              size="sm"
              className="dsm-search-load-more"
              loading={pane.loading}
              onClick={() => {
                void loadEventHits(hit.sessionId, pane.nextCursor ?? undefined)
              }}
            >
              {pane.loading
                ? translate('search.events.loading')
                : translate('search.loadMoreEvents')}
            </Button>
          ) : null}
        </ListDrawer>
      </>
    )
  }

  return (
    <div className="dsm-stack">
      <section className="dsm-section" aria-labelledby={searchHeadingId}>
        <SectionHeader
          title={translate('search.title')}
          titleId={searchHeadingId}
          description={translate('search.description')}
        />

        {searchUnavailable ? (
          <Banner
            variant="error"
            title={translate('search.unavailable.title')}
            description={
              <>
                {translate('search.unavailable.body')}
                {indexStatus?.unavailableReason !== null &&
                indexStatus?.unavailableReason !== undefined &&
                indexStatus.unavailableReason !== ''
                  ? ` (${translate('search.unavailable.reason', { reason: indexStatus.unavailableReason })})`
                  : ''}
              </>
            }
            actions={
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  setStatusLoading(true)
                  void loadStatus()
                }}
              >
                {translate('panel.retry')}
              </Button>
            }
          />
        ) : noEnabledWorkspaces ? (
          <Banner
            variant="info"
            title={translate('search.noWorkspace.title')}
            description={translate('search.noWorkspace.body')}
          />
        ) : null}

        <form
          className="dsm-search-form"
          onSubmit={(event: FormEvent<HTMLFormElement>) => {
            event.preventDefault()
            void runSearch()
          }}
        >
          <div className="dsm-search-query-row">
            <SearchInput
              ref={searchInputRef}
              size="lg"
              containerClassName="dsm-search-query-input"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value)
              }}
              onClear={clearSearch}
              onKeyDown={handleSearchInputKeyDown}
              placeholder={translate('search.form.placeholder')}
              aria-label={translate('search.form.label')}
              clearLabel={translate('search.form.clear')}
              disabled={searchBlocked}
            />
            <Button
              type="submit"
              variant="primary"
              size="md"
              loading={searching}
              disabled={
                searchBlocked ||
                query.trim() === '' ||
                parsedQuery.error !== null
              }
            >
              {searching
                ? translate('search.form.searching')
                : translate('search.form.submit')}
            </Button>
            <Button
              type="button"
              variant={syntaxHelpOpen ? 'secondary' : 'ghost'}
              size="md"
              icon={<IconInfo />}
              aria-expanded={syntaxHelpOpen}
              aria-controls={syntaxHelpOpen ? syntaxHelpId : undefined}
              onClick={() => {
                setSyntaxHelpOpen((value) => !value)
              }}
            >
              {translate('search.syntaxHelp.toggle')}
            </Button>
          </div>

          {parsedQuery.error !== null ? (
            <div className="dsm-syntax-error" role="alert">
              <IconWarningTriangle size={14} />
              <span>
                {parsedQuery.error.kind === 'unknown_field'
                  ? translate('search.syntaxError.unknownField', {
                      field: parsedQuery.error.field,
                    })
                  : translate('search.syntaxError.unclosedQuote')}
              </span>
              <button
                type="button"
                className="dsm-syntax-error-link"
                onClick={() => {
                  setSyntaxHelpOpen(true)
                }}
              >
                {translate('search.syntaxError.openHelp')}
              </button>
            </div>
          ) : null}

          {syntaxHelpOpen ? (
            <div id={syntaxHelpId} className="dsm-syntax-help">
              <strong>{translate('search.syntaxHelp.title')}</strong>
              <div className="dsm-syntax-help-grid">
                <div className="dsm-syntax-help-item">
                  <code className="dsm-syntax-code">"exact phrase"</code>
                  <span>{translate('search.syntaxHelp.phrase')}</span>
                </div>
                <div className="dsm-syntax-help-item">
                  <code className="dsm-syntax-code">AND / OR</code>
                  <span>{translate('search.syntaxHelp.boolean')}</span>
                </div>
                <div className="dsm-syntax-help-item">
                  <code className="dsm-syntax-code">-term</code>
                  <span>{translate('search.syntaxHelp.exclude')}</span>
                </div>
                <div className="dsm-syntax-help-item">
                  <code className="dsm-syntax-code">field:value</code>
                  <span>{translate('search.syntaxHelp.field')}</span>
                </div>
              </div>
            </div>
          ) : null}

          <div className="dsm-search-filters">
            <label className="dsm-search-field">
              <span>{translate('search.form.workspace.label')}</span>
              <select
                className="dsm-select"
                value={workspaceFilter}
                onChange={(event) => {
                  setWorkspaceFilter(event.target.value)
                }}
                disabled={searchBlocked}
              >
                <option value="">
                  {translate('search.form.workspace.all')}
                </option>
                {enabledWorkspaces.map((ws) => (
                  <option key={ws.workspaceId} value={ws.workspaceId}>
                    {workspaceLabel(ws.workspaceId, ws.title)}
                  </option>
                ))}
              </select>
            </label>
            <label className="dsm-search-field">
              <span>{translate('search.form.eventRange.label')}</span>
              <select
                className="dsm-select"
                value={eventRange}
                onChange={(event) => {
                  setEventRange(event.target.value as EventRange)
                }}
                disabled={searchBlocked}
              >
                {EVENT_RANGES.map((range) => (
                  <option key={range} value={range}>
                    {translate(`search.form.eventRange.${range}`)}
                  </option>
                ))}
              </select>
            </label>
            <label className="dsm-search-field">
              <span>{translate('search.form.matchesPerSession.label')}</span>
              <select
                className="dsm-select dsm-search-topn-select"
                value={matchesPerSession}
                onChange={(event) => {
                  const next = Number(event.target.value) as MatchesPerSession
                  setMatchesPerSession(next)
                  if (
                    query.trim() !== '' &&
                    parsedQuery.error === null &&
                    !searchBlocked
                  ) {
                    void runSearch({ matchesPerSession: next })
                  }
                }}
                disabled={searchBlocked}
              >
                {MATCHES_PER_SESSION_OPTIONS.map((count) => (
                  <option key={count} value={count}>
                    {count}
                  </option>
                ))}
              </select>
            </label>
            <span className="dsm-row-hint">
              {translate('search.shortcutHint')}
            </span>
          </div>

          {activeChips.length > 0 ? (
            <div className="dsm-search-chips">
              {activeChips.map((chip) => (
                <FilterChip
                  key={chip.id}
                  active
                  removeLabel={translate('search.chip.remove', {
                    label: chip.label,
                  })}
                  onRemove={chip.onRemove}
                >
                  {chip.label}
                </FilterChip>
              ))}
            </div>
          ) : null}
        </form>

        {staleCursor ? (
          <Banner
            variant="warn"
            title={translate('search.staleCursor.title')}
            description={translate('search.staleCursor.body')}
            actions={
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  void runSearch()
                }}
              >
                {translate('search.staleCursor.action')}
              </Button>
            }
          />
        ) : null}

        {searchError !== null && !staleCursor ? (
          <Banner
            variant="error"
            title={translate('search.error', {
              message: errorMessage(searchError, translate),
            })}
            actions={
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  void runSearch()
                }}
              >
                {translate('panel.retry')}
              </Button>
            }
          />
        ) : null}

        {searching && searchResult === null ? (
          <SkeletonList
            rows={5}
            variant="search"
            ariaLabel={translate('search.loadingAria')}
          />
        ) : searchResult === null ? (
          <EmptyState
            icon={<IconSearch />}
            title={translate('search.emptyGuideTitle')}
            description={translate('search.hint')}
          />
        ) : searchResult.items.length === 0 ? (
          <EmptyState
            icon={<IconSearch />}
            title={translate('search.emptyNoHitsTitle')}
            description={translate('search.empty')}
            action={
              <Button variant="secondary" size="sm" onClick={clearSearch}>
                {translate('search.form.clear')}
              </Button>
            }
          />
        ) : (
          <>
            <div className="dsm-search-summary" role="status">
              <span className="dsm-num">
                {translate('search.summary.sessions', {
                  count: searchResult.totalMatchedSessions,
                })}
              </span>
              <span aria-hidden="true">·</span>
              <span className="dsm-num">
                {translate('search.summary.took', {
                  ms: searchResult.tookMs,
                })}
              </span>
              {searchResult.queryTokens.length > 0 ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{translate('search.summary.tokens')}</span>
                  {searchResult.queryTokens.map((token, index) => (
                    <Badge key={`${token}-${index}`} variant="outline">
                      {token}
                    </Badge>
                  ))}
                </>
              ) : null}
            </div>
            <ListShell>
              <VirtualList
                items={searchResult.items}
                estimateSize={108}
                getItemKey={(hit, index) => `${hit.sessionId}-${index}`}
                ariaLabel={translate('search.title')}
                renderItem={(hit, index) => renderHit(hit, index)}
              />
            </ListShell>
            {searchResult.nextCursor !== null &&
            searchResult.nextCursor !== '' ? (
              <Button
                variant="secondary"
                size="sm"
                className="dsm-search-load-more"
                loading={searching}
                onClick={() => {
                  void runSearch({
                    cursor: searchResult.nextCursor ?? undefined,
                    append: true,
                  })
                }}
              >
                {searching
                  ? translate('search.form.searching')
                  : translate('search.loadMoreSessions')}
              </Button>
            ) : null}
          </>
        )}
      </section>

      <section className="dsm-section" aria-labelledby={toolsHeadingId}>
        <SectionHeader
          title={translate('search.tools.title')}
          titleId={toolsHeadingId}
          description={translate('search.tools.description')}
          actions={
            <>
              {toolPolicy !== null ? (
                <Badge
                  variant={toolPolicy.externalHostLinked ? 'info' : 'neutral'}
                >
                  {translate(
                    toolPolicy.externalHostLinked
                      ? 'search.tools.integration.linked'
                      : 'search.tools.integration.standalone',
                  )}
                </Badge>
              ) : null}
              {toolPolicySaving ? (
                <Badge variant="warn">{translate('search.tools.saving')}</Badge>
              ) : null}
              <Button
                variant="secondary"
                size="sm"
                icon={<IconRefresh />}
                loading={toolPolicyLoading}
                onClick={() => {
                  setToolPolicyLoading(true)
                  void loadToolPolicy()
                }}
              >
                {translate('search.tools.refresh')}
              </Button>
            </>
          }
        />

        {toolPolicySaveError !== null ? (
          <Banner
            variant="error"
            title={translate('search.tools.saveError', {
              message: errorMessage(toolPolicySaveError, translate),
            })}
            actions={
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setToolPolicySaveError(null)
                }}
              >
                {translate('panel.dismiss')}
              </Button>
            }
          />
        ) : null}

        {toolPolicyLoading && toolPolicy === null ? (
          <SkeletonList
            rows={2}
            variant="secondary"
            ariaLabel={translate('search.tools.loadingAria')}
          />
        ) : toolPolicy === null ? (
          toolPolicyError !== null ? (
            <Banner
              variant="info"
              title={translate('search.tools.loadError', {
                message: errorMessage(toolPolicyError, translate),
              })}
              description={translate('search.tools.loadErrorHint')}
              actions={retryToolPolicy}
            />
          ) : null
        ) : (
          <>
            {toolPolicyError !== null ? (
              <Banner
                variant="warn"
                title={translate('search.tools.loadError', {
                  message: errorMessage(toolPolicyError, translate),
                })}
                description={translate('search.tools.loadErrorHint')}
                actions={retryToolPolicy}
              />
            ) : null}

            <div className="dsm-tools-controls">
              <div className="dsm-tools-control">
                <Checkbox
                  id={toolsEnabledOptId}
                  checked={toolPolicy.global.toolsEnabled}
                  disabled={toolPolicySaving}
                  ariaLabel={translate('search.tools.enabled')}
                  onChange={(checked) => {
                    void runToolPolicyUpdate({
                      global: { toolsEnabled: checked },
                    })
                  }}
                />
                <div className="dsm-tools-control-body">
                  <div className="dsm-tools-control-head">
                    <label
                      className="dsm-tools-control-title"
                      htmlFor={toolsEnabledOptId}
                    >
                      {translate('search.tools.enabled')}
                    </label>
                    <Badge
                      variant={
                        toolPolicy.global.toolsEnabled ? 'success' : 'neutral'
                      }
                    >
                      {translate(
                        toolPolicy.global.toolsEnabled
                          ? 'search.tools.status.enabled'
                          : 'search.tools.status.disabled',
                      )}
                    </Badge>
                  </div>
                  <span className="dsm-tools-control-desc">
                    {translate('search.tools.enabledHint')}
                  </span>
                </div>
              </div>

              <div className="dsm-tools-control">
                <Checkbox
                  id={onlyIndexedOptId}
                  checked={toolPolicy.global.onlyIndexedWorkspaces}
                  disabled={toolPolicySaving}
                  ariaLabel={translate('search.tools.onlyIndexed')}
                  onChange={(checked) => {
                    void runToolPolicyUpdate({
                      global: { onlyIndexedWorkspaces: checked },
                    })
                  }}
                />
                <div className="dsm-tools-control-body">
                  <div className="dsm-tools-control-head">
                    <label
                      className="dsm-tools-control-title"
                      htmlFor={onlyIndexedOptId}
                    >
                      {translate('search.tools.onlyIndexed')}
                    </label>
                  </div>
                  <span className="dsm-tools-control-desc">
                    {translate('search.tools.onlyIndexedHint')}
                  </span>
                  {!toolPolicy.global.onlyIndexedWorkspaces ? (
                    <span className="dsm-tools-control-hint">
                      {translate('search.tools.onlyIndexedOffHint')}
                    </span>
                  ) : null}
                </div>
              </div>

              <div className="dsm-tools-control">
                <Checkbox
                  id={allowCurrentSessionOptId}
                  checked={toolPolicy.global.allowCurrentSessionSearch}
                  disabled={
                    toolPolicySaving || !toolPolicy.global.onlyIndexedWorkspaces
                  }
                  ariaLabel={translate('search.tools.allowCurrentSession')}
                  onChange={(checked) => {
                    void runToolPolicyUpdate({
                      global: { allowCurrentSessionSearch: checked },
                    })
                  }}
                />
                <div className="dsm-tools-control-body">
                  <div className="dsm-tools-control-head">
                    <label
                      className="dsm-tools-control-title"
                      htmlFor={allowCurrentSessionOptId}
                    >
                      {translate('search.tools.allowCurrentSession')}
                    </label>
                  </div>
                  <span className="dsm-tools-control-desc">
                    {translate('search.tools.allowCurrentSessionHint')}
                  </span>
                  {!toolPolicy.global.onlyIndexedWorkspaces ? (
                    <span className="dsm-tools-control-hint">
                      {translate('search.tools.allowCurrentSessionOffHint')}
                    </span>
                  ) : null}
                </div>
              </div>

              <div className="dsm-tools-control">
                <Checkbox
                  id={allowCrossDefaultOptId}
                  checked={toolPolicy.global.allowCrossWorkspaceByDefault}
                  disabled={toolPolicySaving}
                  ariaLabel={translate('search.tools.allowCrossDefault')}
                  onChange={(checked) => {
                    void runToolPolicyUpdate({
                      global: { allowCrossWorkspaceByDefault: checked },
                    })
                  }}
                />
                <div className="dsm-tools-control-body">
                  <div className="dsm-tools-control-head">
                    <label
                      className="dsm-tools-control-title"
                      htmlFor={allowCrossDefaultOptId}
                    >
                      {translate('search.tools.allowCrossDefault')}
                    </label>
                  </div>
                  <span className="dsm-tools-control-desc">
                    {translate('search.tools.allowCrossDefaultHint')}
                  </span>
                </div>
              </div>
            </div>

            <div
              className="dsm-tools-exposure"
              role="group"
              aria-label={translate('search.tools.exposureSummary', {
                active: toolPolicy.exposure.activeAgentCount,
                base: toolPolicy.exposure.baseVisibleCount,
                currentSessionOnly: toolPolicy.exposure.currentSessionOnlyCount,
                cross: toolPolicy.exposure.crossWorkspaceVisibleCount,
                hidden: toolPolicy.exposure.hiddenCount,
              })}
            >
              {(
                [
                  [
                    'search.tools.exposure.activeAgents',
                    toolPolicy.exposure.activeAgentCount,
                  ],
                  [
                    'search.tools.exposure.baseVisible',
                    toolPolicy.exposure.baseVisibleCount,
                  ],
                  [
                    'search.tools.exposure.currentSessionOnly',
                    toolPolicy.exposure.currentSessionOnlyCount,
                  ],
                  [
                    'search.tools.exposure.crossVisible',
                    toolPolicy.exposure.crossWorkspaceVisibleCount,
                  ],
                  [
                    'search.tools.exposure.hidden',
                    toolPolicy.exposure.hiddenCount,
                  ],
                ] as const
              ).map(([labelKey, value]) => (
                <div key={labelKey} className="dsm-tools-exposure-cell">
                  <span className="dsm-tools-exposure-label">
                    {translate(labelKey)}
                  </span>
                  <span className="dsm-tools-exposure-value dsm-num">
                    {value}
                  </span>
                </div>
              ))}
            </div>
          </>
        )}
      </section>

      <section className="dsm-section" aria-labelledby={indexHeadingId}>
        <SectionHeader
          title={translate('searchIndex.title')}
          titleId={indexHeadingId}
          description={translate('searchIndex.description')}
          actions={
            <>
              <Button
                variant="secondary"
                size="sm"
                disabled={!canCompact}
                loading={compactBusy}
                onClick={() => {
                  void handleCompact()
                }}
              >
                {compacting
                  ? translate('search.stats.compacting')
                  : translate('search.stats.compact')}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                icon={<IconRefresh />}
                loading={statusLoading}
                onClick={() => {
                  setStatusLoading(true)
                  void loadStatus()
                }}
              >
                {translate('searchIndex.refresh')}
              </Button>
            </>
          }
        />

        {statusError !== null ? (
          <Banner
            variant="error"
            title={translate('searchIndex.loadError', {
              message: statusErrorMessage,
            })}
            actions={
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  setStatusLoading(true)
                  void loadStatus()
                }}
              >
                {translate('panel.retry')}
              </Button>
            }
          />
        ) : null}

        {actionError !== null ? (
          <Banner
            variant="error"
            title={translate('searchIndex.error', {
              message: errorMessage(actionError, translate),
            })}
            actions={
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setActionError(null)
                }}
              >
                {translate('panel.dismiss')}
              </Button>
            }
          />
        ) : null}

        {statusLoading && indexStatus === null ? (
          <>
            <SkeletonMetrics
              columns={4}
              ariaLabel={translate('search.indexLoadingAria')}
            />
            <SkeletonList
              rows={3}
              variant="search"
              ariaLabel={translate('search.indexLoadingAria')}
            />
          </>
        ) : indexStatus === null ? null : (
          <>
            <MetricsStrip
              columns={4}
              items={[
                {
                  label: translate('searchIndex.metric.enabledWorkspaces'),
                  value: indexStatus.enabledWorkspaceCount,
                },
                {
                  label: translate('searchIndex.metric.indexedSessions'),
                  value: indexStatus.totalIndexedSessions,
                },
                {
                  label: translate('search.stats.dbSize'),
                  value: formatBytes(indexStatus.dbStats.dbSizeBytes),
                  hint: `${translate('search.stats.logicalSize')} ${formatBytes(indexStatus.dbStats.logicalIndexBytes)}`,
                },
                {
                  label: translate('search.stats.reclaimable'),
                  value: formatBytes(indexStatus.dbStats.reclaimableBytes),
                  tone:
                    indexStatus.dbStats.reclaimableBytes > 0
                      ? 'warn'
                      : 'default',
                },
              ]}
            />

            <BatchBar
              selectedCount={selectedCount}
              totalSelectable={totalSelectable}
              summaryText={translate('searchIndex.batch.selectedCount', {
                count: selectedCount,
              })}
              invertLabel={translate('selection.invertSelection')}
              selectAllLabel={translate('searchIndex.selectAllLabel')}
              regionLabel={translate('searchIndex.batchRegion')}
              disabled={batchBusy}
              onToggleAll={toggleSelectAllWorkspaces}
              onInvert={invertWorkspaceSelection}
              actions={
                <>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={batchBusy || batchTargets.enable.length === 0}
                    onClick={() => {
                      void runBatchAction(batchTargets.enable, (workspace) =>
                        updateWorkspaceIndex({
                          workspaceId: workspace.workspaceId,
                          enabled: true,
                        }),
                      )
                    }}
                  >
                    {translate('searchIndex.batch.enable')}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={batchBusy || batchTargets.disable.length === 0}
                    onClick={() => {
                      void runBatchAction(batchTargets.disable, (workspace) =>
                        updateWorkspaceIndex({
                          workspaceId: workspace.workspaceId,
                          enabled: false,
                          clearIndex: true,
                        }),
                      )
                    }}
                  >
                    {translate('searchIndex.batch.disable')}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={batchBusy || batchTargets.rebuild.length === 0}
                    onClick={() => {
                      void runBatchAction(batchTargets.rebuild, (workspace) =>
                        rebuildWorkspaceIndex(workspace.workspaceId),
                      )
                    }}
                  >
                    {translate('searchIndex.batch.rebuild')}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={batchBusy || batchTargets.clear.length === 0}
                    onClick={() => {
                      void runBatchAction(batchTargets.clear, (workspace) =>
                        clearWorkspaceIndex(workspace.workspaceId),
                      )
                    }}
                  >
                    {translate('searchIndex.batch.clear')}
                  </Button>
                  {batchTargets.cancel.length > 0 ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={batchBusy}
                      onClick={() => {
                        void runBatchAction(batchTargets.cancel, (workspace) =>
                          cancelWorkspaceTask(
                            workspace,
                            workspace.activeTask?.taskId,
                          ),
                        )
                      }}
                    >
                      {translate('searchIndex.batch.cancel')}
                    </Button>
                  ) : null}
                </>
              }
            />

            <ListShell>
              <ul className="dsm-list">
                {workspaces.map((workspace) => {
                  const busy = busyIds.has(workspace.workspaceId)
                  const isSelected = selectedWorkspaceIds.has(
                    workspace.workspaceId,
                  )
                  const isIndexing = workspace.status === 'indexing'
                  const isError = workspace.status === 'error'
                  const activeTask = workspace.activeTask ?? null
                  const showTask = isIndexing || activeTask !== null
                  const taskProcessed =
                    activeTask?.progressCompleted ?? workspace.progressCompleted
                  const taskTotal =
                    activeTask?.progressTotal ?? workspace.progressTotal
                  const taskCancellable = activeTask?.cancellable ?? true
                  const wsName = workspaceLabel(
                    workspace.workspaceId,
                    workspace.title,
                  )
                  const statusText = isIndexing
                    ? translate('searchIndex.status.indexing', {
                        completed: taskProcessed,
                        total: taskTotal,
                      })
                    : isError
                      ? translate('searchIndex.status.error')
                      : workspace.enabled
                        ? translate('searchIndex.status.enabled')
                        : translate('searchIndex.status.disabled')
                  const badgeVariant: BadgeVariant = isIndexing
                    ? 'info'
                    : isError
                      ? 'danger'
                      : workspace.enabled
                        ? 'success'
                        : 'neutral'
                  const dotVariant: StateDotVariant | undefined = isIndexing
                    ? 'active'
                    : isError
                      ? 'danger'
                      : workspace.enabled
                        ? 'success'
                        : undefined
                  const itemClass = [
                    'dsm-search-ws-item',
                    focusedHighlight === workspace.workspaceId
                      ? 'dsm-search-ws-focused'
                      : undefined,
                  ]
                    .filter(Boolean)
                    .join(' ')
                  const includeToolResultOptId = `${baseId}-ws-tool-result-${workspace.workspaceId}`
                  const toolEntry = toolPolicyByWorkspace.get(
                    workspace.workspaceId,
                  )
                  const wsToolPolicy =
                    toolEntry?.policy ?? DEFAULT_WORKSPACE_TOOL_POLICY
                  const toolDisabledOptId = `${baseId}-ws-tool-disabled-${workspace.workspaceId}`
                  const allowCrossReadOptId = `${baseId}-ws-cross-read-${workspace.workspaceId}`
                  const crossModeOptId = `${baseId}-ws-cross-mode-${workspace.workspaceId}`
                  const currentSessionModeOptId = `${baseId}-ws-current-session-${workspace.workspaceId}`
                  const toolControlsDisabled =
                    busy || batchBusy || toolPolicySaving
                  const wsIndexed = toolEntry?.indexEnabled ?? workspace.enabled
                  const onlyIndexedWorkspaces =
                    toolPolicy?.global.onlyIndexedWorkspaces ?? true
                  const wsFullToolsActive =
                    !wsToolPolicy.toolDisabledOverride &&
                    (!onlyIndexedWorkspaces || wsIndexed)
                  const currentSessionModeDisabled =
                    toolControlsDisabled ||
                    wsToolPolicy.toolDisabledOverride ||
                    wsFullToolsActive
                  const currentSessionModeHint =
                    wsToolPolicy.toolDisabledOverride
                      ? translate(
                          'search.workspace.currentSessionMode.toolsDisabledHint',
                        )
                      : wsFullToolsActive
                        ? translate(
                            'search.workspace.currentSessionMode.fullToolsHint',
                          )
                        : undefined

                  return (
                    <li key={workspace.workspaceId} className="dsm-list-item">
                      <div
                        className={itemClass}
                        data-selected={isSelected ? 'true' : undefined}
                      >
                        <div className="dsm-search-ws-head">
                          <div className="dsm-search-ws-head-main">
                            <Checkbox
                              checked={isSelected}
                              disabled={busy || batchBusy}
                              ariaLabel={translate(
                                'searchIndex.selectWorkspace',
                                { title: wsName },
                              )}
                              onChange={(checked) => {
                                toggleWorkspaceSelected(
                                  workspace.workspaceId,
                                  checked,
                                )
                              }}
                            />
                            <span className="dsm-search-ws-name">{wsName}</span>
                            {workspace.isUngrouped ? (
                              <span className="dsm-search-ws-desc">
                                {translate(
                                  'search.workspace.ungroupedDescription',
                                )}
                              </span>
                            ) : workspace.path !== null ? (
                              <span
                                className="dsm-search-ws-path"
                                title={workspace.path}
                              >
                                {workspace.path}
                              </span>
                            ) : null}
                          </div>
                          <span className="dsm-search-ws-badges">
                            <Badge variant={badgeVariant} dot={dotVariant}>
                              {statusText}
                            </Badge>
                            {workspace.needsTokenizerRebuild === true ? (
                              <Badge variant="warn">
                                {translate(
                                  'searchIndex.badge.needsTokenizerRebuild',
                                )}
                              </Badge>
                            ) : null}
                          </span>
                        </div>

                        <div className="dsm-search-ws-stats">
                          <span className="dsm-num">
                            {translate('searchIndex.stat.sessions', {
                              indexed: workspace.indexedSessions,
                              total: workspace.totalSessions,
                            })}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span className="dsm-num">
                            {translate('searchIndex.stat.logicalSize', {
                              size: formatBytes(workspace.indexSizeBytes),
                            })}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span className="dsm-num">
                            {translate('searchIndex.stat.lastIndexed', {
                              time: formatTimestamp(workspace.lastIndexedAt),
                            })}
                          </span>
                        </div>

                        {showTask ? (
                          <TaskCard
                            title={wsName}
                            badge={
                              activeTask !== null ? (
                                <Badge
                                  variant={taskPhaseBadgeVariant(
                                    activeTask.phase,
                                  )}
                                >
                                  {translate(
                                    `search.tasks.phase.${activeTask.phase}`,
                                  )}
                                </Badge>
                              ) : undefined
                            }
                            processed={taskProcessed}
                            total={taskTotal}
                            progressText={statusText}
                            status={
                              activeTask !== null
                                ? taskPhaseStatus(activeTask.phase)
                                : 'running'
                            }
                            cancelling={busy}
                            cancelLabel={translate('searchIndex.action.cancel')}
                            onCancel={
                              taskCancellable
                                ? () => {
                                    void runWorkspaceAction(
                                      workspace.workspaceId,
                                      () =>
                                        cancelWorkspaceTask(
                                          workspace,
                                          activeTask?.taskId,
                                        ),
                                      undefined,
                                      { refreshStatus: true },
                                    )
                                  }
                                : undefined
                            }
                          />
                        ) : null}

                        {workspace.lastError !== null &&
                        workspace.lastError !== '' ? (
                          <div className="dsm-search-ws-error">
                            {translate('searchIndex.lastError', {
                              message: workspace.lastError,
                            })}
                          </div>
                        ) : null}

                        <div className="dsm-search-ws-controls">
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={busy}
                            onClick={() => {
                              const disabling = workspace.enabled
                              void runWorkspaceAction(
                                workspace.workspaceId,
                                () =>
                                  updateWorkspaceIndex(
                                    disabling
                                      ? {
                                          workspaceId: workspace.workspaceId,
                                          enabled: false,
                                          clearIndex: true,
                                        }
                                      : {
                                          workspaceId: workspace.workspaceId,
                                          enabled: true,
                                        },
                                  ),
                                disabling
                                  ? translate('searchIndex.notifyDisabled', {
                                      title: wsName,
                                    })
                                  : translate('searchIndex.notifyUpdated', {
                                      workspace: wsName,
                                    }),
                                disabling
                                  ? {
                                      refreshStatus: true,
                                      refreshToolPolicy: true,
                                    }
                                  : { refreshToolPolicy: true },
                              )
                            }}
                          >
                            {workspace.enabled
                              ? translate('searchIndex.action.disable')
                              : translate('searchIndex.action.enable')}
                          </Button>
                          <div className="dsm-search-ws-options">
                            <label
                              className="dsm-search-ws-option"
                              htmlFor={includeToolResultOptId}
                            >
                              <Checkbox
                                id={includeToolResultOptId}
                                checked={workspace.includeToolResult}
                                disabled={busy}
                                ariaLabel={translate(
                                  'search.workspace.includeToolResult',
                                )}
                                onChange={(checked) => {
                                  void runWorkspaceAction(
                                    workspace.workspaceId,
                                    () =>
                                      updateWorkspaceIndex({
                                        workspaceId: workspace.workspaceId,
                                        includeToolResult: checked,
                                      }),
                                    translate('searchIndex.notifyUpdated', {
                                      workspace: wsName,
                                    }),
                                  )
                                }}
                              />
                              <span>
                                {translate(
                                  'search.workspace.includeToolResult',
                                )}
                              </span>
                            </label>
                            {toolPolicy !== null ? (
                              <>
                                <label
                                  className="dsm-search-ws-option"
                                  htmlFor={toolDisabledOptId}
                                  title={translate(
                                    'search.workspace.toolDisabledHint',
                                  )}
                                >
                                  <Checkbox
                                    id={toolDisabledOptId}
                                    checked={!wsToolPolicy.toolDisabledOverride}
                                    disabled={toolControlsDisabled}
                                    ariaLabel={translate(
                                      'search.workspace.toolDisabled',
                                    )}
                                    onChange={(checked) => {
                                      void runToolPolicyUpdate({
                                        workspace: {
                                          workspaceId: workspace.workspaceId,
                                          toolDisabledOverride: !checked,
                                        },
                                      })
                                    }}
                                  />
                                  <span>
                                    {translate('search.workspace.toolDisabled')}
                                  </span>
                                </label>
                                <label
                                  className="dsm-search-ws-option"
                                  htmlFor={allowCrossReadOptId}
                                  title={translate(
                                    'search.workspace.allowCrossReadHint',
                                  )}
                                >
                                  <Checkbox
                                    id={allowCrossReadOptId}
                                    checked={
                                      wsToolPolicy.allowCrossWorkspaceRead
                                    }
                                    disabled={toolControlsDisabled}
                                    ariaLabel={translate(
                                      'search.workspace.allowCrossRead',
                                    )}
                                    onChange={(checked) => {
                                      void runToolPolicyUpdate({
                                        workspace: {
                                          workspaceId: workspace.workspaceId,
                                          allowCrossWorkspaceRead: checked,
                                        },
                                      })
                                    }}
                                  />
                                  <span>
                                    {translate(
                                      'search.workspace.allowCrossRead',
                                    )}
                                  </span>
                                </label>
                                <label
                                  className="dsm-search-ws-field"
                                  htmlFor={crossModeOptId}
                                >
                                  <span>
                                    {translate(
                                      'search.workspace.crossMode.label',
                                    )}
                                  </span>
                                  <select
                                    id={crossModeOptId}
                                    className="dsm-select"
                                    value={wsToolPolicy.crossWorkspaceEnabled}
                                    disabled={toolControlsDisabled}
                                    onChange={(event) => {
                                      void runToolPolicyUpdate({
                                        workspace: {
                                          workspaceId: workspace.workspaceId,
                                          crossWorkspaceEnabled: event.target
                                            .value as CrossWorkspaceMode,
                                        },
                                      })
                                    }}
                                  >
                                    {(
                                      [
                                        'inherit',
                                        'enabled',
                                        'disabled',
                                      ] as const
                                    ).map((mode) => (
                                      <option key={mode} value={mode}>
                                        {translate(
                                          `search.workspace.crossMode.${mode}`,
                                        )}
                                      </option>
                                    ))}
                                  </select>
                                </label>
                                <label
                                  className="dsm-search-ws-field"
                                  htmlFor={currentSessionModeOptId}
                                  title={currentSessionModeHint}
                                >
                                  <span>
                                    {translate(
                                      'search.workspace.currentSessionMode.label',
                                    )}
                                  </span>
                                  <select
                                    id={currentSessionModeOptId}
                                    className="dsm-select"
                                    value={
                                      wsToolPolicy.currentSessionSearchEnabled
                                    }
                                    disabled={currentSessionModeDisabled}
                                    title={currentSessionModeHint}
                                    onChange={(event) => {
                                      void runToolPolicyUpdate({
                                        workspace: {
                                          workspaceId: workspace.workspaceId,
                                          currentSessionSearchEnabled: event
                                            .target.value as CrossWorkspaceMode,
                                        },
                                      })
                                    }}
                                  >
                                    {(
                                      [
                                        'inherit',
                                        'enabled',
                                        'disabled',
                                      ] as const
                                    ).map((mode) => (
                                      <option key={mode} value={mode}>
                                        {translate(
                                          `search.workspace.currentSessionMode.${mode}`,
                                        )}
                                      </option>
                                    ))}
                                  </select>
                                </label>
                              </>
                            ) : null}
                          </div>
                          <div className="dsm-search-ws-actions">
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={busy || !workspace.enabled}
                              onClick={() => {
                                void runWorkspaceAction(
                                  workspace.workspaceId,
                                  () =>
                                    rebuildWorkspaceIndex(
                                      workspace.workspaceId,
                                    ),
                                  translate('searchIndex.notifyRebuilt', {
                                    workspace: wsName,
                                  }),
                                )
                              }}
                            >
                              {translate('searchIndex.action.rebuild')}
                            </Button>
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={busy}
                              onClick={() => {
                                void runWorkspaceAction(
                                  workspace.workspaceId,
                                  () =>
                                    clearWorkspaceIndex(workspace.workspaceId),
                                  translate('searchIndex.notifyCleared', {
                                    workspace: wsName,
                                  }),
                                  { refreshStatus: true },
                                )
                              }}
                            >
                              {translate('searchIndex.action.clear')}
                            </Button>
                          </div>
                        </div>
                      </div>
                    </li>
                  )
                })}
              </ul>
            </ListShell>
          </>
        )}
      </section>
    </div>
  )
}
