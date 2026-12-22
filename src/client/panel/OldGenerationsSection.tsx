import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type {
  OldGenerationCleanResult,
  OldGenerationScanResult,
  OldGenerationSessionItem,
  PluginTaskSnapshot,
} from '../../types.ts'
import {
  cleanOldGenerations,
  getCachedOldGenerationsScan,
  scanOldGenerations,
  SessionManagerApiError,
  startOldGenerationsScan,
} from '../api.ts'
import { errorMessage } from '../errors.ts'
import {
  formatBytes,
  formatTimestamp,
  formatVersion,
  shortId,
} from '../format.ts'
import { toTranslator, type Translator } from '../locale/index.ts'
import { Badge } from '../ui/Badge.tsx'
import { Banner } from '../ui/Banner.tsx'
import { BatchBar } from '../ui/BatchBar.tsx'
import { Button } from '../ui/Button.tsx'
import { Checkbox } from '../ui/Checkbox.tsx'
import { ConfirmDialog } from '../ui/ConfirmDialog.tsx'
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
  SubRow,
  VirtualList,
} from '../ui/ListRow.tsx'
import { MetricsStrip, type MetricItem } from '../ui/MetricsStrip.tsx'
import { SectionHeader } from '../ui/SectionHeader.tsx'
import { SkeletonList, SkeletonMetrics } from '../ui/Skeleton.tsx'
import { SortSelect, type SortOption } from '../ui/SortSelect.tsx'
import { compareText, sortItems } from './list-sort.ts'
import { invertSelection } from './selection.ts'

type ScopeFilter = 'all' | 'active' | 'archived'
type OldGenSortKey =
  | 'size-desc'
  | 'size-asc'
  | 'files-desc'
  | 'files-asc'
  | 'title-asc'
  | 'title-desc'

interface PendingClean {
  kind: 'selected' | 'all'
  sessionIds?: string[]
  sessions: OldGenerationSessionItem[]
  files: number
  bytes: number
  currentVersion: number
}

function currentVersionOf(
  sessions: readonly OldGenerationSessionItem[],
): number {
  let max = 0
  for (const session of sessions) {
    if (session.currentVersion > max) max = session.currentVersion
  }
  return max > 0 ? max : 4
}

export interface OldGenerationsSectionProps {
  /** Namespace-bound translator; English is used when omitted. */
  t?: Translator
  /** Increment to trigger a rescan from the parent page or an upgrade settling. */
  refreshToken?: number
  /** True when the host backend cannot serve cleanup writes. */
  writeDisabled?: boolean
  /** Host notification helper for completed cleanup. */
  notify?: (text: string, success?: boolean) => void
  /** Reclaimable byte count callback for the page global summary. */
  onReclaimableChange?: (bytes: number) => void
  /** Wakes the page header unified background task center. */
  onTasksActivity?: () => void
  /** Currently active background old-generation scan task, when any. */
  activeScanTask?: PluginTaskSnapshot | null
}

/**
 * Legacy generation cleanup section: lists sessions carrying `v0`-`v3`
 * files sorted by reclaimable bytes descending, expands `13/32` file details
 * in a drawer, and confirms L2 deletion via {@link ConfirmDialog}.
 */
export function OldGenerationsSection({
  t,
  refreshToken = 0,
  writeDisabled = false,
  notify,
  onReclaimableChange,
  onTasksActivity,
  activeScanTask = null,
}: OldGenerationsSectionProps) {
  const translate = t ?? toTranslator(undefined)
  const headingId = useId()
  const [scan, setScan] = useState<OldGenerationScanResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [backgroundScanning, setBackgroundScanning] = useState(false)
  const [loadError, setLoadError] = useState<unknown>(null)
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>('all')
  const [sortOrder, setSortOrder] = useState<OldGenSortKey>('size-desc')
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set())
  const [pending, setPending] = useState<PendingClean | null>(null)
  const [cleaning, setCleaning] = useState(false)
  const [cleanError, setCleanError] = useState<unknown>(null)
  const [lastRequestedIds, setLastRequestedIds] = useState<
    string[] | undefined
  >(undefined)
  const [result, setResult] = useState<OldGenerationCleanResult | null>(null)

  const mountedRef = useRef(true)
  const scanStartedRef = useRef(false)
  const activeScanTaskRef = useRef(activeScanTask)
  activeScanTaskRef.current = activeScanTask
  const notifyRef = useRef(notify)
  const onReclaimableChangeRef = useRef(onReclaimableChange)
  const translateRef = useRef(translate)
  const onTasksActivityRef = useRef(onTasksActivity)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    notifyRef.current = notify
  }, [notify])

  useEffect(() => {
    onReclaimableChangeRef.current = onReclaimableChange
  }, [onReclaimableChange])

  useEffect(() => {
    translateRef.current = translate
  }, [translate])

  useEffect(() => {
    onTasksActivityRef.current = onTasksActivity
  }, [onTasksActivity])

  const applyScanResult = useCallback((next: OldGenerationScanResult): void => {
    setScan(next)
    setSelectedIds(
      (prev) =>
        new Set(
          [...prev].filter((id) =>
            next.sessions.some((session) => session.sessionId === id),
          ),
        ),
    )
    setExpandedIds(
      (prev) =>
        new Set(
          [...prev].filter((id) =>
            next.sessions.some((session) => session.sessionId === id),
          ),
        ),
    )
  }, [])

  const load = useCallback(
    async (
      isCancelled: () => boolean = () => false,
      options?: { force?: boolean },
    ): Promise<void> => {
      if (isCancelled() || !mountedRef.current) return
      setLoading(true)
      setLoadError(null)
      const isCurrent = (): boolean => !isCancelled() && mountedRef.current
      try {
        if (options?.force === true) {
          try {
            await startOldGenerationsScan({ force: true })
            if (!isCurrent()) return
            scanStartedRef.current = true
            setBackgroundScanning(true)
            setLoading(false)
            onTasksActivityRef.current?.()
            return
          } catch {
            // Legacy host or unit-test stub without /old-generations/scan/start.
            const next = await scanOldGenerations()
            if (!isCurrent()) return
            applyScanResult(next)
            scanStartedRef.current = false
            setBackgroundScanning(false)
            setLoading(false)
            return
          }
        }
        let cached: OldGenerationScanResult | null
        try {
          cached = await getCachedOldGenerationsScan()
        } catch {
          // Legacy host or unit-test stub without cached=only support.
          cached = await scanOldGenerations()
        }
        if (!isCurrent()) return
        if (cached !== null) {
          applyScanResult(cached)
          scanStartedRef.current = false
          setBackgroundScanning(false)
          setLoading(false)
          return
        }
        if (scanStartedRef.current) {
          // A previous background scan already converged without producing a
          // cached result (failed or cancelled). Do not auto-restart it; the
          // page header surfaces the failure and the manual rescan retries.
          setBackgroundScanning(activeScanTaskRef.current !== null)
          setLoading(false)
          return
        }
        try {
          await startOldGenerationsScan()
          if (!isCurrent()) return
          scanStartedRef.current = true
          setBackgroundScanning(true)
          setLoading(false)
          onTasksActivityRef.current?.()
        } catch {
          // Legacy host or unit-test stub without /old-generations/scan/start.
          const next = await scanOldGenerations()
          if (!isCurrent()) return
          applyScanResult(next)
          scanStartedRef.current = false
          setBackgroundScanning(false)
          setLoading(false)
        }
      } catch (error) {
        if (!isCurrent()) return
        setLoadError(error)
        setLoading(false)
      }
    },
    [applyScanResult],
  )

  useEffect(() => {
    let cancelled = false
    void load(() => cancelled)
    return () => {
      cancelled = true
    }
  }, [load, refreshToken])

  const sortedSessions = useMemo(() => {
    const raw = scan?.sessions ?? []
    return sortItems(raw, (a, b) => {
      switch (sortOrder) {
        case 'size-asc':
          return a.totalBytes - b.totalBytes
        case 'files-desc':
          return b.fileCount - a.fileCount
        case 'files-asc':
          return a.fileCount - b.fileCount
        case 'title-asc':
          return compareText(a.title || a.sessionId, b.title || b.sessionId)
        case 'title-desc':
          return compareText(b.title || b.sessionId, a.title || a.sessionId)
        case 'size-desc':
        default:
          return b.totalBytes - a.totalBytes
      }
    })
  }, [scan?.sessions, sortOrder])

  const sortOptions = useMemo<SortOption[]>(
    () => [
      { value: 'size-desc', label: translate('panel.sort.sizeDesc') },
      { value: 'size-asc', label: translate('panel.sort.sizeAsc') },
      { value: 'files-desc', label: translate('panel.sort.filesDesc') },
      { value: 'files-asc', label: translate('panel.sort.filesAsc') },
      { value: 'title-asc', label: translate('panel.sort.titleAsc') },
      { value: 'title-desc', label: translate('panel.sort.titleDesc') },
    ],
    [translate],
  )

  const activeCount = useMemo(
    () => sortedSessions.filter((session) => !session.archived).length,
    [sortedSessions],
  )
  const archivedCount = sortedSessions.length - activeCount

  const visibleSessions = useMemo(() => {
    if (scopeFilter === 'active') {
      return sortedSessions.filter((session) => !session.archived)
    }
    if (scopeFilter === 'archived') {
      return sortedSessions.filter((session) => session.archived)
    }
    return sortedSessions
  }, [sortedSessions, scopeFilter])

  useEffect(() => {
    const visibleSet = new Set(visibleSessions.map((s) => s.sessionId))
    setSelectedIds((prev) => {
      let changed = false
      const next = new Set<string>()
      for (const id of prev) {
        if (visibleSet.has(id)) next.add(id)
        else changed = true
      }
      return changed ? next : prev
    })
  }, [visibleSessions])

  const selectedSessions = useMemo(
    () =>
      visibleSessions.filter((session) => selectedIds.has(session.sessionId)),
    [visibleSessions, selectedIds],
  )
  const selectedFiles = selectedSessions.reduce(
    (sum, session) => sum + session.fileCount,
    0,
  )
  const selectedBytes = selectedSessions.reduce(
    (sum, session) => sum + session.totalBytes,
    0,
  )

  const localUnsupported =
    scan?.backend === 'unsupported' ||
    (loadError instanceof SessionManagerApiError &&
      loadError.code === 'unsupported_backend')
  const scanningBackground =
    backgroundScanning ||
    (activeScanTask !== undefined && activeScanTask !== null)
  const writeBlocked = writeDisabled || localUnsupported || cleaning
  const totalFiles = scan?.totalFiles ?? 0
  const totalBytes = scan?.totalBytes ?? 0

  useEffect(() => {
    onReclaimableChangeRef.current?.(totalBytes)
  }, [totalBytes])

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
    if (writeBlocked) return
    const allSelected =
      visibleSessions.length > 0 &&
      visibleSessions.every((session) => selectedIds.has(session.sessionId))
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (allSelected) {
        for (const session of visibleSessions) next.delete(session.sessionId)
      } else {
        for (const session of visibleSessions) next.add(session.sessionId)
      }
      return next
    })
  }

  const handleInvertSelection = (): void => {
    if (writeBlocked) return
    setSelectedIds((prev) =>
      invertSelection(
        prev,
        visibleSessions.map((session) => session.sessionId),
      ),
    )
  }

  const openSelectedConfirm = (): void => {
    if (selectedSessions.length === 0) return
    setCleanError(null)
    setPending({
      kind: 'selected',
      sessionIds: selectedSessions.map((session) => session.sessionId),
      sessions: selectedSessions,
      files: selectedFiles,
      bytes: selectedBytes,
      currentVersion: currentVersionOf(selectedSessions),
    })
  }

  const openAllConfirm = (): void => {
    if (sortedSessions.length === 0) return
    setCleanError(null)
    setPending({
      kind: 'all',
      sessions: sortedSessions,
      files: totalFiles,
      bytes: totalBytes,
      currentVersion: currentVersionOf(sortedSessions),
    })
  }

  const closeModal = (): void => {
    if (!cleaning) setPending(null)
  }

  const runClean = async (sessionIds?: string[]): Promise<void> => {
    if (cleaning) return
    setCleaning(true)
    setCleanError(null)
    setLastRequestedIds(sessionIds)
    try {
      const next = await cleanOldGenerations(sessionIds)
      if (!mountedRef.current) return
      setSelectedIds(new Set())
      setPending(null)
      if (next.errors.length === 0 && next.skipped.length === 0) {
        setResult(null)
        notifyRef.current?.(
          translateRef.current('oldGen.notifyDone', {
            files: next.deletedFiles,
            bytes: formatBytes(next.freedBytes),
          }),
          true,
        )
      } else {
        setResult(next)
        if (next.errors.length === 0) {
          notifyRef.current?.(
            translateRef.current('oldGen.notifyDone', {
              files: next.deletedFiles,
              bytes: formatBytes(next.freedBytes),
            }),
            true,
          )
        }
      }
      void load()
      onTasksActivityRef.current?.()
    } catch (error) {
      if (!mountedRef.current) return
      setPending(null)
      setCleanError(error)
    } finally {
      if (mountedRef.current) setCleaning(false)
    }
  }

  const confirmClean = async (): Promise<void> => {
    if (pending === null || cleaning) return
    const sessionIds =
      pending.kind === 'selected' ? pending.sessionIds : undefined
    await runClean(sessionIds)
  }

  const metricItems: MetricItem[] = scan
    ? [
        {
          label: translate('metrics.affectedSessions'),
          value: sortedSessions.length,
        },
        { label: translate('metrics.legacyFiles'), value: totalFiles },
        {
          label: translate('metrics.reclaimable'),
          value: formatBytes(totalBytes),
          tone: totalBytes > 0 ? 'warn' : 'default',
        },
      ]
    : []

  const failedSessionIds = useMemo(
    () =>
      Array.from(new Set((result?.errors ?? []).map((item) => item.sessionId))),
    [result?.errors],
  )

  return (
    <section className="dsm-section" aria-labelledby={headingId}>
      <SectionHeader
        title={translate('oldGen.title')}
        titleId={headingId}
        description={translate('oldGen.description')}
        actions={
          <>
            <Button
              variant="secondary"
              size="sm"
              icon={<IconRefresh />}
              onClick={() => {
                void load(() => false, { force: true })
              }}
              disabled={loading}
            >
              {loading
                ? translate('panel.loading')
                : translate('oldGen.refresh')}
            </Button>
            {sortedSessions.length > 0 ? (
              <Button
                variant="danger-outline"
                size="sm"
                onClick={openAllConfirm}
                disabled={writeBlocked}
              >
                {translate('oldGen.cleanAll', { count: sortedSessions.length })}
              </Button>
            ) : null}
          </>
        }
      />

      {loadError && !localUnsupported ? (
        <Banner
          variant="error"
          title={translate('oldGen.loadError', {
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
              {translate('panel.retry')}
            </Button>
          }
        />
      ) : null}

      {!localUnsupported && scanningBackground ? (
        <Banner variant="info" title={translate('oldGen.scanningBackground')} />
      ) : null}

      {cleanError ? (
        <Banner
          variant="error"
          title={translate('oldGen.cleanError', {
            message: errorMessage(cleanError, translate),
          })}
          actions={
            <Button
              variant="secondary"
              size="sm"
              icon={<IconRefresh />}
              onClick={() => {
                void runClean(lastRequestedIds)
              }}
              disabled={writeBlocked}
            >
              {translate('panel.retry')}
            </Button>
          }
        />
      ) : null}

      {result !== null ? (
        <Banner
          variant={result.errors.length > 0 ? 'error' : 'warn'}
          title={translate('oldGen.result.title')}
          description={translate('oldGen.result.summary', {
            files: result.deletedFiles,
            bytes: formatBytes(result.freedBytes),
          })}
          actions={
            <>
              {failedSessionIds.length > 0 ? (
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<IconRefresh />}
                  onClick={() => {
                    void runClean(failedSessionIds)
                  }}
                  disabled={writeBlocked}
                >
                  {translate('panel.retryFailed')}
                </Button>
              ) : null}
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setResult(null)
                }}
              >
                {translate('panel.dismiss')}
              </Button>
            </>
          }
        >
          {result.skipped.length > 0 ? (
            <div className="dsm-delete-section">
              <span className="dsm-delete-section-title">
                {translate('oldGen.result.skipped')}
              </span>
              <ul className="dsm-outcome-list">
                {result.skipped.map((skip, index) => (
                  <li
                    key={`${skip.sessionId}-${index}`}
                    className="dsm-outcome-row"
                  >
                    <span className="dsm-outcome-id" title={skip.sessionId}>
                      {shortId(skip.sessionId)}
                    </span>
                    <Badge variant="warn">
                      {translate(`oldGen.result.skip.${skip.reason}`)}
                    </Badge>
                    <span className="dsm-outcome-message">{skip.message}</span>
                    {skip.path !== null ? (
                      <span className="dsm-outcome-path" title={skip.path}>
                        {skip.path}
                      </span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {result.errors.length > 0 ? (
            <div className="dsm-delete-section">
              <span className="dsm-delete-section-title">
                {translate('oldGen.result.errors')}
              </span>
              <ul className="dsm-outcome-list">
                {result.errors.map((failure, index) => (
                  <li
                    key={`${failure.sessionId}-${index}`}
                    className="dsm-outcome-row"
                  >
                    <span className="dsm-outcome-id" title={failure.sessionId}>
                      {shortId(failure.sessionId)}
                    </span>
                    <span className="dsm-outcome-message">
                      {failure.message}
                    </span>
                    {failure.path !== null ? (
                      <span className="dsm-outcome-path" title={failure.path}>
                        {failure.path}
                      </span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </Banner>
      ) : null}

      {scan !== null ? (
        <MetricsStrip items={metricItems} columns={3} />
      ) : loading ? (
        <SkeletonMetrics
          columns={3}
          ariaLabel={translate('oldGen.loadingAria')}
        />
      ) : null}

      {scan !== null ? (
        <div className="dsm-search-summary">
          <span className="dsm-num">
            {translate('oldGen.scan.cachedAt', {
              time: formatTimestamp(scan.scannedAt),
            })}
          </span>
        </div>
      ) : null}

      {scan === null ? (
        loading ? (
          <SkeletonList
            rows={3}
            variant="oldgen"
            ariaLabel={translate('oldGen.loadingAria')}
          />
        ) : null
      ) : sortedSessions.length === 0 ? (
        <EmptyState
          icon={<IconCheckCircle size={20} />}
          title={translate('oldGen.emptyTitle')}
          description={translate('oldGen.empty')}
        />
      ) : (
        <>
          <div className="dsm-toolbar">
            <div
              className="dsm-toolbar-left"
              role="group"
              aria-label={translate('oldGen.title')}
            >
              <FilterChip
                active={scopeFilter === 'all'}
                onClick={() => setScopeFilter('all')}
              >
                {translate('filter.all')}{' '}
                <span className="dsm-num">{sortedSessions.length}</span>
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
                onChange={(value) => setSortOrder(value as OldGenSortKey)}
              />
            </div>
          </div>

          <BatchBar
            selectedCount={selectedSessions.length}
            totalSelectable={visibleSessions.length}
            summaryText={translate('selection.selectedCount', {
              selected: selectedSessions.length,
              total: visibleSessions.length,
            })}
            invertLabel={translate('selection.invertSelection')}
            selectAllLabel={translate('selection.selectAllOldGen')}
            regionLabel={translate('selection.batchRegion')}
            onToggleAll={toggleAllVisible}
            onInvert={handleInvertSelection}
            disabled={writeBlocked}
            actions={
              <Button
                variant="danger-outline"
                size="sm"
                onClick={openSelectedConfirm}
                disabled={writeBlocked || selectedSessions.length === 0}
              >
                {translate('oldGen.cleanSelected', {
                  count: selectedSessions.length,
                })}
              </Button>
            }
          />

          {visibleSessions.length === 0 ? (
            <EmptyState
              icon={<IconSearch size={20} />}
              title={translate('oldGen.emptyHiddenTitle')}
              description={
                scopeFilter === 'active' && archivedCount > 0
                  ? translate('oldGen.emptyArchivedHidden')
                  : translate('archive.emptyFiltered')
              }
              action={
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setScopeFilter('all')}
                >
                  {translate('panel.resetFilters')}
                </Button>
              }
            />
          ) : (
            <ListShell>
              <ListHeader variant="oldgen">
                <span />
                <span>{translate('list.col.session')}</span>
                <span className="dsm-col-right dsm-col-time">
                  {translate('list.col.files')}
                </span>
                <span className="dsm-col-right">
                  {translate('list.col.reclaimable')}
                </span>
                <span className="dsm-col-right">
                  {translate('list.col.action')}
                </span>
              </ListHeader>
              <VirtualList
                items={visibleSessions}
                estimateSize={48}
                getItemKey={(session) => session.sessionId}
                renderItem={(session, index) => {
                  const label = session.title ?? translate('badge.untitled')
                  const expanded = expandedIds.has(session.sessionId)
                  const selected = selectedIds.has(session.sessionId)
                  const drawerId = `${headingId}-files-${index}`
                  return (
                    <>
                      <ListRow
                        variant="oldgen"
                        selected={selected}
                        onToggle={() => toggleExpanded(session.sessionId)}
                      >
                        <Checkbox
                          checked={selected}
                          disabled={writeBlocked}
                          stopPropagation
                          ariaLabel={translate('selection.selectSession', {
                            id: shortId(session.sessionId),
                          })}
                          onChange={() => toggleSession(session.sessionId)}
                        />
                        <div className="dsm-row-main">
                          <div className="dsm-row-title-line">
                            <span className="dsm-row-title" title={label}>
                              {label}
                            </span>
                            <Badge
                              variant="neutral"
                              className="dsm-num"
                              title={session.currentPath}
                            >
                              {translate('oldGen.currentVersion', {
                                version: formatVersion(session.currentVersion),
                              })}
                            </Badge>
                            {session.archived ? (
                              <Badge variant="neutral">
                                {translate('badge.archived')}
                              </Badge>
                            ) : null}
                          </div>
                        </div>
                        <span className="dsm-row-time dsm-num">
                          {translate('oldGen.fileCount', {
                            count: session.fileCount,
                          })}
                        </span>
                        <span className="dsm-row-size">
                          {formatBytes(session.totalBytes)}
                        </span>
                        <span className="dsm-col-right">
                          <Button
                            variant="ghost"
                            size="sm"
                            aria-expanded={expanded}
                            aria-controls={drawerId}
                            aria-label={
                              expanded
                                ? translate('oldGen.hideFiles', { name: label })
                                : translate('oldGen.showFiles', { name: label })
                            }
                            onClick={() => toggleExpanded(session.sessionId)}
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
                      <ListDrawer
                        open={expanded}
                        id={drawerId}
                        footer={
                          <span className="dsm-mono">
                            {session.currentPath}
                          </span>
                        }
                      >
                        <div className="dsm-drawer-meta">
                          <div className="dsm-drawer-meta-row">
                            <span className="dsm-drawer-meta-label">
                              {translate('session.idLabel')}
                            </span>
                            <span className="dsm-drawer-meta-value dsm-mono">
                              {session.sessionId}
                            </span>
                          </div>
                        </div>
                        <ul
                          className="dsm-sublist"
                          aria-label={translate('list.col.files')}
                        >
                          {session.files.map((file) => (
                            <SubRow key={file.path} variant="file">
                              <span
                                className="dsm-subrow-name dsm-mono"
                                title={file.path}
                              >
                                {file.name}
                              </span>
                              <Badge variant="outline" className="dsm-num">
                                {translate('oldGen.legacyVersion', {
                                  version: formatVersion(file.version),
                                })}
                              </Badge>
                              <span className="dsm-subrow-size">
                                {formatBytes(file.sizeBytes)}
                              </span>
                            </SubRow>
                          ))}
                        </ul>
                      </ListDrawer>
                    </>
                  )
                }}
              />
            </ListShell>
          )}
        </>
      )}

      <ConfirmDialog
        level="L2"
        open={pending !== null}
        title={translate('oldGen.confirm.title')}
        description={
          pending !== null
            ? translate('oldGen.confirm.body', {
                files: pending.files,
                sessions: pending.sessions.length,
                bytes: formatBytes(pending.bytes),
              })
            : undefined
        }
        closeLabel={translate('panel.closeDialog')}
        cancelLabel={translate('oldGen.modal.cancelLabel')}
        confirmLabel={
          cleaning
            ? translate('oldGen.cleaning')
            : pending !== null
              ? translate('oldGen.modal.confirmLabel', { files: pending.files })
              : ''
        }
        busy={cleaning}
        onCancel={closeModal}
        onConfirm={() => {
          void confirmClean()
        }}
      >
        {pending !== null ? (
          <Banner
            variant="info"
            title={translate('oldGen.confirm.safety', {
              version: formatVersion(pending.currentVersion),
            })}
          />
        ) : null}
      </ConfirmDialog>
    </section>
  )
}
