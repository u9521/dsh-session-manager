import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type {
  SessionManagerStatus,
  UpgradeCandidate,
  UpgradeJobSnapshot,
  UpgradeJobSummary,
  UpgradeOutcomeKind,
  UpgradeScanResult,
} from '../../types.ts'
import {
  cancelUpgrade,
  getStatus,
  getUpgradeJob,
  scanUpgrade,
  startUpgrade,
  SessionManagerApiError,
} from '../api.ts'
import { errorMessage } from '../errors.ts'
import {
  formatBytes,
  formatTimestamp,
  formatVersion,
  shortId,
} from '../format.ts'
import { toTranslator, type Translator } from '../locale/index.ts'
import { Badge, type BadgeVariant } from '../ui/Badge.tsx'
import { Banner } from '../ui/Banner.tsx'
import { BatchBar } from '../ui/BatchBar.tsx'
import { Button } from '../ui/Button.tsx'
import { Checkbox } from '../ui/Checkbox.tsx'
import { EmptyState } from '../ui/EmptyState.tsx'
import { FilterChip } from '../ui/FilterChip.tsx'
import {
  IconCheckCircle,
  IconChevronDown,
  IconChevronUp,
  IconRefresh,
  IconSearch,
} from '../ui/Icons.tsx'
import {
  ListDrawer,
  ListHeader,
  ListRow,
  ListShell,
  VirtualList,
} from '../ui/ListRow.tsx'
import { MetricsStrip, type MetricItem } from '../ui/MetricsStrip.tsx'
import { TaskCard, type TaskStatus } from '../ui/ProgressBar.tsx'
import { SearchInput } from '../ui/SearchInput.tsx'
import { SectionHeader } from '../ui/SectionHeader.tsx'
import { SkeletonList, SkeletonMetrics } from '../ui/Skeleton.tsx'
import { SortSelect, type SortOption } from '../ui/SortSelect.tsx'
import { compareNullableNumber, compareText, sortItems } from './list-sort.ts'
import { invertSelection } from './selection.ts'

/** How often a running upgrade job is polled while its status is `running`. */
export const UPGRADE_POLL_INTERVAL_MS = 500

type UpgradeSortKey =
  | 'size-desc'
  | 'size-asc'
  | 'created-desc'
  | 'created-asc'
  | 'title-asc'
  | 'title-desc'

type ScopeFilter = 'all' | 'active' | 'archived'

const OUTCOME_ORDER: readonly UpgradeOutcomeKind[] = [
  'upgraded',
  'skipped_in_use',
  'unsupported',
  'corrupt',
  'not_found',
  'already_current',
  'error',
]

function isFailedOutcome(outcome: UpgradeOutcomeKind): boolean {
  return (
    outcome !== 'upgraded' &&
    outcome !== 'skipped_in_use' &&
    outcome !== 'already_current'
  )
}

function snapshotFromSummary(summary: UpgradeJobSummary): UpgradeJobSnapshot {
  return {
    ...summary,
    requestedIds: null,
    results: [],
    cancelRequested: false,
    error: null,
  }
}

function fileBasename(path: string): string {
  const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return slash >= 0 && slash < path.length - 1 ? path.slice(slash + 1) : path
}

function matchesSearch(candidate: UpgradeCandidate, query: string): boolean {
  if (query === '') return true
  return [
    candidate.title ?? '',
    candidate.sessionId,
    candidate.cwd ?? '',
    candidate.path,
  ]
    .join('\n')
    .toLowerCase()
    .includes(query)
}

function jobStatusBadgeVariant(
  status: UpgradeJobSnapshot['status'],
): BadgeVariant {
  switch (status) {
    case 'completed':
      return 'success'
    case 'cancelled':
      return 'warn'
    case 'failed':
      return 'danger'
    case 'running':
      return 'info'
    default:
      return 'neutral'
  }
}

function toTaskStatus(status: UpgradeJobSnapshot['status']): TaskStatus {
  switch (status) {
    case 'completed':
    case 'cancelled':
    case 'failed':
      return status
    default:
      return 'running'
  }
}

/** Aggregate upgrade footprint reported to the page header summary bar. */
export interface UpgradeSummary {
  totalBytes: number
  runningTask: string | null
}

export interface UpgradeSectionProps {
  /** Namespace-bound translator; English is used when omitted. */
  t?: Translator
  /** Increment to trigger a rescan from the parent page. */
  refreshToken?: number
  /** Called whenever the host status loads, so the page can share backend state. */
  onStatus?: (status: SessionManagerStatus) => void
  /** Called once an upgrade job reaches a terminal state. */
  onUpgradeSettled?: () => void
  /** Host notification helper for completed tasks. */
  notify?: (text: string, success?: boolean) => void
  /** Summary callback for the page header global summary bar. */
  onSummaryChange?: (summary: UpgradeSummary) => void
  /** Wakes the page header unified background task center. */
  onTasksActivity?: () => void
}

/**
 * Format-upgrade section: scans `migration-required` sessions, selects and
 * starts L3 upgrade jobs without modal confirmation, polls running jobs, and
 * keeps itemised errors in-place with targeted retry.
 */
export function UpgradeSection({
  t,
  refreshToken = 0,
  onStatus,
  onUpgradeSettled,
  notify,
  onSummaryChange,
  onTasksActivity,
}: UpgradeSectionProps) {
  const translate = t ?? toTranslator(undefined)
  const headingId = useId()
  const [status, setStatus] = useState<SessionManagerStatus | null>(null)
  const [scan, setScan] = useState<UpgradeScanResult | null>(null)
  const [job, setJob] = useState<UpgradeJobSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<unknown>(null)
  const [actionError, setActionError] = useState<unknown>(null)
  const [pollError, setPollError] = useState<unknown>(null)
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>('all')
  const [query, setQuery] = useState('')
  const [sortOrder, setSortOrder] = useState<UpgradeSortKey>('size-desc')
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set())
  const [starting, setStarting] = useState(false)
  const [cancelling, setCancelling] = useState(false)

  const mountedRef = useRef(true)
  const onStatusRef = useRef(onStatus)
  const onUpgradeSettledRef = useRef(onUpgradeSettled)
  const notifyRef = useRef(notify)
  const onSummaryChangeRef = useRef(onSummaryChange)
  const onTasksActivityRef = useRef(onTasksActivity)
  const activeJobTrackedRef = useRef(false)
  const jobRef = useRef<UpgradeJobSnapshot | null>(null)
  const translateRef = useRef(translate)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    onStatusRef.current = onStatus
  }, [onStatus])

  useEffect(() => {
    onUpgradeSettledRef.current = onUpgradeSettled
  }, [onUpgradeSettled])

  useEffect(() => {
    notifyRef.current = notify
  }, [notify])

  useEffect(() => {
    onSummaryChangeRef.current = onSummaryChange
  }, [onSummaryChange])

  useEffect(() => {
    onTasksActivityRef.current = onTasksActivity
  }, [onTasksActivity])

  useEffect(() => {
    translateRef.current = translate
  }, [translate])

  useEffect(() => {
    jobRef.current = job
  }, [job])

  const load = useCallback(
    async (
      isCancelled: () => boolean = () => false,
      options?: { refreshJob?: boolean },
    ): Promise<void> => {
      if (isCancelled() || !mountedRef.current) return
      setLoading(true)
      setLoadError(null)
      const [statusResult, scanResult] = await Promise.allSettled([
        getStatus(),
        scanUpgrade(),
      ])
      if (isCancelled() || !mountedRef.current) return

      let failure: unknown = null
      let nextStatus: SessionManagerStatus | null = null
      if (statusResult.status === 'fulfilled') {
        nextStatus = statusResult.value
        setStatus(nextStatus)
        onStatusRef.current?.(nextStatus)
      } else {
        const reason = statusResult.reason
        if (!(
          reason instanceof SessionManagerApiError &&
          reason.code === 'unsupported_backend'
        )) {
          failure = reason
        }
      }

      if (scanResult.status === 'fulfilled') {
        const nextScan = scanResult.value
        setScan(nextScan)
        setSelectedIds(
          (prev) =>
            new Set(
              [...prev].filter((id) =>
                nextScan.candidates.some(
                  (candidate) => candidate.sessionId === id && !candidate.inUse,
                ),
              ),
            ),
        )
        setExpandedIds(
          (prev) =>
            new Set(
              [...prev].filter((id) =>
                nextScan.candidates.some(
                  (candidate) => candidate.sessionId === id,
                ),
              ),
            ),
        )
      } else {
        const reason = scanResult.reason
        const unsupported =
          nextStatus?.backend === 'unsupported' ||
          (reason instanceof SessionManagerApiError &&
            reason.code === 'unsupported_backend')
        if (!unsupported && failure === null) failure = reason
      }

      const summary = nextStatus?.upgradeJob
      if (summary != null) {
        if (summary.status === 'running') {
          activeJobTrackedRef.current = true
        }
        try {
          const snapshot = await getUpgradeJob()
          if (isCancelled() || !mountedRef.current) return
          if (snapshot.status === 'running') {
            activeJobTrackedRef.current = true
          }
          setJob(snapshot)
        } catch {
          // Job-detail fetch failed; fall back to the summary embedded in the
          // status response so progress remains visible.
          if (isCancelled() || !mountedRef.current) return
          setJob((prev) => {
            if (
              prev !== null &&
              prev.startedAt === summary.startedAt &&
              prev.status === summary.status
            ) {
              return prev
            }
            return snapshotFromSummary(summary)
          })
        }
      } else if (options?.refreshJob === true && jobRef.current !== null) {
        try {
          const snapshot = await getUpgradeJob()
          if (isCancelled() || !mountedRef.current) return
          if (snapshot.status === 'running') {
            activeJobTrackedRef.current = true
          }
          setJob(snapshot)
        } catch {
          // Keep the last known job detail when the refresh request fails.
        }
      } else if (statusResult.status === 'fulfilled') {
        setJob(null)
      }

      if (isCancelled() || !mountedRef.current) return
      setLoadError(failure)
      setLoading(false)
    },
    [],
  )

  const loadRef = useRef(load)
  useEffect(() => {
    loadRef.current = load
  }, [load])

  const lastRefreshTokenRef = useRef(refreshToken)
  useEffect(() => {
    let cancelled = false
    const refreshJob = lastRefreshTokenRef.current !== refreshToken
    lastRefreshTokenRef.current = refreshToken
    void load(() => cancelled, refreshJob ? { refreshJob: true } : undefined)
    return () => {
      cancelled = true
    }
  }, [load, refreshToken])

  const handleJobTerminal = useCallback(
    (snapshot: UpgradeJobSnapshot): void => {
      const wasTracked = activeJobTrackedRef.current
      activeJobTrackedRef.current = false
      setSelectedIds(new Set())
      if (
        wasTracked &&
        snapshot.status === 'completed' &&
        snapshot.failed === 0 &&
        snapshot.error === null
      ) {
        notifyRef.current?.(
          translateRef.current('upgrade.notifyDone', {
            upgraded: snapshot.succeeded,
          }),
          true,
        )
      }
      onUpgradeSettledRef.current?.()
      void loadRef.current()
    },
    [],
  )

  const jobStatus = job?.status
  useEffect(() => {
    if (jobStatus !== 'running') return
    activeJobTrackedRef.current = true
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async (): Promise<void> => {
      try {
        const next = await getUpgradeJob()
        if (cancelled) return
        setPollError(null)
        setJob(next)
        if (next.status === 'running') {
          timer = setTimeout(() => {
            void poll()
          }, UPGRADE_POLL_INTERVAL_MS)
          return
        }
        handleJobTerminal(next)
      } catch (error) {
        if (cancelled) return
        setPollError(error)
        timer = setTimeout(() => {
          void poll()
        }, UPGRADE_POLL_INTERVAL_MS)
      }
    }
    timer = setTimeout(() => {
      void poll()
    }, UPGRADE_POLL_INTERVAL_MS)
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [jobStatus, handleJobTerminal])

  const start = useCallback(
    async (sessionIds?: readonly string[]): Promise<void> => {
      setActionError(null)
      setPollError(null)
      setStarting(true)
      activeJobTrackedRef.current = true
      try {
        const snapshot = await startUpgrade(sessionIds)
        if (!mountedRef.current) return
        setJob(snapshot)
        setSelectedIds(new Set())
        onTasksActivityRef.current?.()
        if (snapshot.status !== 'running') {
          handleJobTerminal(snapshot)
        }
      } catch (error) {
        activeJobTrackedRef.current = false
        if (mountedRef.current) setActionError(error)
      } finally {
        if (mountedRef.current) setStarting(false)
      }
    },
    [handleJobTerminal],
  )

  const cancel = useCallback(async (): Promise<void> => {
    setActionError(null)
    setCancelling(true)
    try {
      const snapshot = await cancelUpgrade()
      if (!mountedRef.current) return
      setJob(snapshot)
      onTasksActivityRef.current?.()
      if (snapshot.status !== 'running') {
        handleJobTerminal(snapshot)
      }
    } catch (error) {
      if (mountedRef.current) setActionError(error)
    } finally {
      if (mountedRef.current) setCancelling(false)
    }
  }, [handleJobTerminal])

  const backendUnsupported =
    status?.backend === 'unsupported' || scan?.backend === 'unsupported'

  const sortedCandidates = useMemo(() => {
    const raw = scan?.candidates ?? []
    return sortItems(raw, (a, b) => {
      switch (sortOrder) {
        case 'size-asc':
          return a.sizeBytes - b.sizeBytes
        case 'created-desc':
          return compareNullableNumber(a.createdAt, b.createdAt, 'desc')
        case 'created-asc':
          return compareNullableNumber(a.createdAt, b.createdAt, 'asc')
        case 'title-asc':
          return compareText(a.title || a.sessionId, b.title || b.sessionId)
        case 'title-desc':
          return compareText(b.title || b.sessionId, a.title || a.sessionId)
        case 'size-desc':
        default:
          return b.sizeBytes - a.sizeBytes
      }
    })
  }, [scan?.candidates, sortOrder])

  const sortOptions = useMemo<SortOption[]>(
    () => [
      { value: 'size-desc', label: translate('panel.sort.sizeDesc') },
      { value: 'size-asc', label: translate('panel.sort.sizeAsc') },
      { value: 'created-desc', label: translate('panel.sort.createdDesc') },
      { value: 'created-asc', label: translate('panel.sort.createdAsc') },
      { value: 'title-asc', label: translate('panel.sort.titleAsc') },
      { value: 'title-desc', label: translate('panel.sort.titleDesc') },
    ],
    [translate],
  )

  const activeCount = useMemo(
    () => sortedCandidates.filter((c) => !c.archived).length,
    [sortedCandidates],
  )
  const archivedCount = sortedCandidates.length - activeCount
  const normalizedQuery = query.trim().toLowerCase()

  const visibleCandidates = useMemo(() => {
    return sortedCandidates.filter((candidate) => {
      if (scopeFilter === 'active' && candidate.archived) return false
      if (scopeFilter === 'archived' && !candidate.archived) return false
      return matchesSearch(candidate, normalizedQuery)
    })
  }, [sortedCandidates, scopeFilter, normalizedQuery])

  const selectableAll = useMemo(
    () => sortedCandidates.filter((candidate) => !candidate.inUse),
    [sortedCandidates],
  )

  const selectableVisible = useMemo(
    () => visibleCandidates.filter((candidate) => !candidate.inUse),
    [visibleCandidates],
  )

  useEffect(() => {
    const visibleSelectableSet = new Set(
      selectableVisible.map((candidate) => candidate.sessionId),
    )
    setSelectedIds((prev) => {
      let changed = false
      const next = new Set<string>()
      for (const id of prev) {
        if (visibleSelectableSet.has(id)) next.add(id)
        else changed = true
      }
      return changed ? next : prev
    })
  }, [selectableVisible])

  const selectedCount = selectedIds.size
  const jobRunning = job?.status === 'running'
  const actionsDisabled = backendUnsupported || starting || jobRunning
  const targetVersion =
    scan?.targetVersion ?? sortedCandidates[0]?.targetVersion

  const totalCandidateBytes = useMemo(
    () => sortedCandidates.reduce((sum, item) => sum + item.sizeBytes, 0),
    [sortedCandidates],
  )

  const total = job?.total ?? 0
  const completed = job?.completed ?? 0
  const percent =
    total > 0
      ? Math.min(100, Math.round((completed / total) * 100))
      : job?.status === 'completed'
        ? 100
        : 0

  useEffect(() => {
    const runningTask =
      job?.status === 'running'
        ? translateRef.current('upgrade.taskSummary', { completed, total })
        : null
    onSummaryChangeRef.current?.({
      totalBytes: totalCandidateBytes,
      runningTask,
    })
  }, [job?.status, completed, total, totalCandidateBytes])

  const failedOutcomes = useMemo(
    () => (job?.results ?? []).filter((item) => isFailedOutcome(item.outcome)),
    [job?.results],
  )
  const failedSessionIds = useMemo(
    () => Array.from(new Set(failedOutcomes.map((item) => item.sessionId))),
    [failedOutcomes],
  )

  const outcomeCounts = useMemo(() => {
    const counts = new Map<UpgradeOutcomeKind, number>()
    for (const result of job?.results ?? []) {
      counts.set(result.outcome, (counts.get(result.outcome) ?? 0) + 1)
    }
    return OUTCOME_ORDER.flatMap((kind) => {
      const count = counts.get(kind) ?? 0
      return count > 0 ? [{ kind, count }] : []
    })
  }, [job?.results])

  const toggleSession = (sessionId: string): void => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(sessionId)) next.delete(sessionId)
      else next.add(sessionId)
      return next
    })
  }

  const toggleExpanded = (sessionId: string): void => {
    setExpandedIds((prev) => {
      const next = new Set(prev)
      if (next.has(sessionId)) next.delete(sessionId)
      else next.add(sessionId)
      return next
    })
  }

  const toggleAllVisible = (): void => {
    if (actionsDisabled) return
    const allSelected =
      selectableVisible.length > 0 &&
      selectableVisible.every((candidate) =>
        selectedIds.has(candidate.sessionId),
      )
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (allSelected) {
        for (const candidate of selectableVisible) {
          next.delete(candidate.sessionId)
        }
      } else {
        for (const candidate of selectableVisible) {
          next.add(candidate.sessionId)
        }
      }
      return next
    })
  }

  const handleInvertSelection = (): void => {
    if (actionsDisabled) return
    setSelectedIds((prev) =>
      invertSelection(
        prev,
        selectableVisible.map((candidate) => candidate.sessionId),
      ),
    )
  }

  const metricItems: MetricItem[] = scan
    ? [
        {
          label: translate('metrics.totalSessions'),
          value: scan.totalSessions,
        },
        {
          label: translate('metrics.currentSessions'),
          value: scan.currentSessions,
        },
        {
          label: translate('metrics.upgradeCandidates'),
          value: sortedCandidates.length,
          tone: sortedCandidates.length > 0 ? 'warn' : 'default',
        },
        {
          label: translate('metrics.inUse'),
          value: scan.inUseCount,
          tone: scan.inUseCount > 0 ? 'warn' : 'default',
        },
      ]
    : []

  const hasJobFailures =
    job !== null &&
    job.status !== 'running' &&
    (job.status === 'failed' || job.failed > 0 || failedOutcomes.length > 0)

  const showToolbar = scan !== null && sortedCandidates.length > 0

  return (
    <section className="dsm-section" aria-labelledby={headingId}>
      <SectionHeader
        title={translate('upgrade.title')}
        titleId={headingId}
        description={
          targetVersion !== undefined
            ? translate('upgrade.description', { target: targetVersion })
            : translate('upgrade.descriptionGeneric')
        }
        actions={
          <>
            <Button
              variant="secondary"
              size="sm"
              icon={<IconRefresh />}
              onClick={() => {
                void load()
              }}
              disabled={loading}
            >
              {loading
                ? translate('panel.loading')
                : translate('upgrade.refresh')}
            </Button>
            {selectableAll.length > 0 ? (
              <Button
                variant="primary"
                size="sm"
                onClick={() => {
                  void start()
                }}
                disabled={actionsDisabled}
              >
                {starting
                  ? translate('upgrade.starting')
                  : translate('upgrade.upgradeAll', {
                      count: selectableAll.length,
                    })}
              </Button>
            ) : null}
          </>
        }
      />

      {backendUnsupported ? (
        <Banner
          variant="warn"
          title={translate('status.unsupported.title')}
          description={translate('status.unsupported.body', {
            detail:
              status?.backendDetail ??
              translate('status.unsupported.defaultDetail'),
          })}
        />
      ) : null}

      {loadError && !backendUnsupported ? (
        <Banner
          variant="error"
          title={translate('upgrade.loadError', {
            message: errorMessage(loadError, translate),
          })}
          actions={
            <Button
              variant="secondary"
              size="sm"
              icon={<IconRefresh />}
              onClick={() => {
                void load()
              }}
            >
              {translate('panel.retryScan')}
            </Button>
          }
        />
      ) : null}

      {actionError ? (
        <Banner
          variant="error"
          title={translate('upgrade.actionError', {
            message: errorMessage(actionError, translate),
          })}
        />
      ) : null}

      {pollError ? (
        <Banner
          variant="warn"
          title={translate('job.pollError', {
            message: errorMessage(pollError, translate),
          })}
        />
      ) : null}

      {scan !== null ? (
        <MetricsStrip items={metricItems} columns={4} />
      ) : loading ? (
        <SkeletonMetrics
          columns={4}
          ariaLabel={translate('upgrade.loadingAria')}
        />
      ) : null}

      {job !== null ? (
        <TaskCard
          title={translate('job.title')}
          badge={
            <Badge variant={jobStatusBadgeVariant(job.status)}>
              {translate(`job.status.${job.status}`)}
              {job.status === 'running' && job.cancelRequested
                ? ` · ${translate('job.cancelling')}`
                : ''}
            </Badge>
          }
          processed={completed}
          total={total}
          progressText={`${translate('job.progress', { completed, total })} (${percent}%)`}
          currentItem={
            job.status === 'running' && job.currentId !== null
              ? translate('job.current', { id: shortId(job.currentId) })
              : translate('job.summary', {
                  succeeded: job.succeeded,
                  skipped: job.skipped,
                  failed: job.failed,
                })
          }
          onCancel={
            job.status === 'running'
              ? () => {
                  void cancel()
                }
              : undefined
          }
          cancelling={cancelling || job.cancelRequested || backendUnsupported}
          cancelLabel={
            cancelling || job.cancelRequested
              ? translate('job.cancellingButton')
              : translate('job.cancel')
          }
          status={toTaskStatus(job.status)}
          progressAriaLabel={translate('job.title')}
        />
      ) : null}

      {hasJobFailures && job !== null ? (
        <Banner
          variant="error"
          title={
            job.error !== null
              ? translate('job.error', { message: job.error })
              : translate('job.summary', {
                  succeeded: job.succeeded,
                  skipped: job.skipped,
                  failed: job.failed,
                })
          }
          actions={
            failedSessionIds.length > 0 ? (
              <Button
                variant="secondary"
                size="sm"
                icon={<IconRefresh />}
                onClick={() => {
                  void start(failedSessionIds)
                }}
                disabled={actionsDisabled}
              >
                {translate('panel.retryFailed')}
              </Button>
            ) : undefined
          }
        >
          {outcomeCounts.length > 0 ? (
            <div className="dsm-outcome-counts">
              {outcomeCounts.map(({ kind, count }) => (
                <Badge
                  key={kind}
                  variant={isFailedOutcome(kind) ? 'danger' : 'neutral'}
                  className="dsm-num"
                >
                  {translate(`outcome.${kind}`)}: {count}
                </Badge>
              ))}
            </div>
          ) : null}
          {failedOutcomes.length > 0 ? (
            <ul
              className="dsm-outcome-list"
              aria-label={translate('job.results')}
            >
              {failedOutcomes.map((item, index) => (
                <li
                  key={`${item.sessionId}-${index}`}
                  className="dsm-outcome-row"
                >
                  <span className="dsm-outcome-id" title={item.sessionId}>
                    {shortId(item.sessionId)}
                  </span>
                  <Badge variant="danger">
                    {translate(`outcome.${item.outcome}`)}
                  </Badge>
                  {item.message !== null ? (
                    <span className="dsm-outcome-message">{item.message}</span>
                  ) : null}
                  {item.path !== null ? (
                    <span className="dsm-outcome-path" title={item.path}>
                      {fileBasename(item.path)}
                    </span>
                  ) : null}
                  <span className="dsm-outcome-message dsm-num">
                    {translate('panel.durationMs', { ms: item.durationMs })}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
        </Banner>
      ) : null}

      {scan === null ? (
        loading ? (
          <SkeletonList
            rows={5}
            variant="upgrade"
            ariaLabel={translate('upgrade.loadingAria')}
          />
        ) : null
      ) : sortedCandidates.length === 0 ? (
        <EmptyState
          icon={<IconCheckCircle size={20} />}
          title={translate('upgrade.emptyTitle')}
          description={translate('upgrade.empty')}
        />
      ) : (
        <>
          {showToolbar ? (
            <div className="dsm-toolbar">
              <div
                className="dsm-toolbar-left"
                role="group"
                aria-label={translate('tabs.upgrade')}
              >
                <FilterChip
                  active={scopeFilter === 'all'}
                  onClick={() => setScopeFilter('all')}
                >
                  {translate('filter.all')}{' '}
                  <span className="dsm-num">{sortedCandidates.length}</span>
                </FilterChip>
                <FilterChip
                  active={scopeFilter === 'active'}
                  onClick={() => setScopeFilter('active')}
                >
                  {translate('filter.activeOnly')}{' '}
                  <span className="dsm-num">{activeCount}</span>
                </FilterChip>
                <FilterChip
                  active={scopeFilter === 'archived'}
                  onClick={() => setScopeFilter('archived')}
                >
                  {translate('filter.archivedOnly')}{' '}
                  <span className="dsm-num">{archivedCount}</span>
                </FilterChip>
              </div>
              <div className="dsm-toolbar-right">
                <SortSelect
                  value={sortOrder}
                  options={sortOptions}
                  ariaLabel={translate('panel.sort.ariaLabel')}
                  onChange={(value) => setSortOrder(value as UpgradeSortKey)}
                />
                <SearchInput
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onClear={() => setQuery('')}
                  clearLabel={translate('search.form.clear')}
                  placeholder={translate('filter.searchPlaceholder')}
                  aria-label={translate('filter.searchPlaceholder')}
                />
              </div>
            </div>
          ) : null}

          <BatchBar
            selectedCount={selectedCount}
            totalSelectable={selectableVisible.length}
            summaryText={translate('selection.selectedCount', {
              selected: selectedCount,
              total: selectableVisible.length,
            })}
            invertLabel={translate('selection.invertSelection')}
            selectAllLabel={translate('selection.selectAllUpgrade')}
            regionLabel={translate('selection.batchRegion')}
            onToggleAll={toggleAllVisible}
            onInvert={handleInvertSelection}
            disabled={actionsDisabled}
            actions={
              <Button
                variant="primary"
                size="sm"
                onClick={() => {
                  void start([...selectedIds])
                }}
                disabled={actionsDisabled || selectedCount === 0}
              >
                {starting
                  ? translate('upgrade.starting')
                  : translate('upgrade.upgradeSelected', {
                      count: selectedCount,
                    })}
              </Button>
            }
          />

          {visibleCandidates.length === 0 ? (
            <EmptyState
              icon={<IconSearch size={20} />}
              title={translate('upgrade.emptyHiddenTitle')}
              description={
                scopeFilter === 'active' &&
                archivedCount > 0 &&
                normalizedQuery === ''
                  ? translate('upgrade.emptyArchivedHidden')
                  : translate('archive.emptyFiltered')
              }
              action={
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setScopeFilter('all')
                    setQuery('')
                  }}
                >
                  {translate('panel.resetFilters')}
                </Button>
              }
            />
          ) : (
            <ListShell>
              <ListHeader>
                <span />
                <span>{translate('list.col.session')}</span>
                <span className="dsm-col-ver">
                  {translate('list.col.version')}
                </span>
                <span className="dsm-col-right">
                  {translate('list.col.size')}
                </span>
                <span className="dsm-col-right dsm-col-time">
                  {translate('list.col.time')}
                </span>
                <span className="dsm-col-right">
                  {translate('list.col.action')}
                </span>
              </ListHeader>
              <VirtualList
                items={visibleCandidates}
                estimateSize={48}
                getItemKey={(candidate) => candidate.sessionId}
                renderItem={(candidate, index) => {
                  const label = candidate.title ?? translate('badge.untitled')
                  const rowDisabled = actionsDisabled || candidate.inUse
                  const selected = selectedIds.has(candidate.sessionId)
                  const expanded = expandedIds.has(candidate.sessionId)
                  const drawerId = `${headingId}-details-${index}`
                  const versionLabel = `${formatVersion(candidate.storedVersion)} → ${formatVersion(candidate.targetVersion)}`
                  return (
                    <>
                      <ListRow
                        selected={selected}
                        onToggle={() => toggleExpanded(candidate.sessionId)}
                      >
                        <Checkbox
                          checked={selected}
                          disabled={rowDisabled}
                          stopPropagation
                          ariaLabel={translate('selection.selectSession', {
                            id: shortId(candidate.sessionId),
                          })}
                          onChange={() => toggleSession(candidate.sessionId)}
                        />
                        <div className="dsm-row-main">
                          <div className="dsm-row-title-line">
                            <span className="dsm-row-title" title={label}>
                              {label}
                            </span>
                            {candidate.inUse ? (
                              <Badge variant="warn" dot="warn">
                                {translate('badge.inUse')}
                              </Badge>
                            ) : null}
                            {candidate.archived ? (
                              <Badge variant="neutral">
                                {translate('badge.archived')}
                              </Badge>
                            ) : null}
                            {candidate.origin !== null ? (
                              <Badge variant="outline">
                                {translate(`badge.origin.${candidate.origin}`)}
                              </Badge>
                            ) : null}
                          </div>
                          {candidate.inUse ? (
                            <span className="dsm-row-hint">
                              {translate('upgrade.inUseHint')}
                            </span>
                          ) : null}
                        </div>
                        <span className="dsm-row-version dsm-col-ver dsm-num">
                          {versionLabel}
                        </span>
                        <span className="dsm-row-size">
                          {formatBytes(candidate.sizeBytes)}
                        </span>
                        <span className="dsm-row-time dsm-col-time">
                          {formatTimestamp(candidate.createdAt)}
                        </span>
                        <span className="dsm-col-right">
                          <Button
                            variant="ghost"
                            size="sm"
                            aria-expanded={expanded}
                            aria-controls={drawerId}
                            aria-label={
                              expanded
                                ? translate('session.hideDetails', {
                                    name: label,
                                  })
                                : translate('session.showDetails', {
                                    name: label,
                                  })
                            }
                            onClick={() => toggleExpanded(candidate.sessionId)}
                          >
                            {expanded
                              ? translate('oldGen.hideShort')
                              : translate('oldGen.showShort')}
                            {expanded ? (
                              <IconChevronUp size={14} />
                            ) : (
                              <IconChevronDown size={14} />
                            )}
                          </Button>
                        </span>
                      </ListRow>
                      <ListDrawer open={expanded} id={drawerId}>
                        <div className="dsm-drawer-meta">
                          <div className="dsm-drawer-meta-row">
                            <span className="dsm-drawer-meta-label">
                              {translate('session.idLabel')}
                            </span>
                            <span className="dsm-drawer-meta-value dsm-mono">
                              {candidate.sessionId}
                            </span>
                          </div>
                          <div className="dsm-drawer-meta-row">
                            <span className="dsm-drawer-meta-label">
                              {translate('oldGen.filePath')}
                            </span>
                            <span className="dsm-drawer-meta-value dsm-mono">
                              {candidate.path}
                            </span>
                          </div>
                        </div>
                      </ListDrawer>
                    </>
                  )
                }}
              />
            </ListShell>
          )}
        </>
      )}
    </section>
  )
}
