import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type {
  ArchivedSessionItem,
  ArchivedSessionsListResult,
  DeleteExecuteResult,
} from '../../types.ts'
import { DeleteConfirmModal } from '../actions/DeleteConfirmModal.tsx'
import {
  listArchived,
  SessionManagerApiError,
  unarchiveArchived,
} from '../api.ts'
import { errorMessage } from '../errors.ts'
import { formatBytes, formatTimestamp, shortId } from '../format.ts'
import { toTranslator, type Translator } from '../locale/index.ts'
import { Badge } from '../ui/Badge.tsx'
import { Banner } from '../ui/Banner.tsx'
import { BatchBar } from '../ui/BatchBar.tsx'
import { Button } from '../ui/Button.tsx'
import { Checkbox } from '../ui/Checkbox.tsx'
import { EmptyState } from '../ui/EmptyState.tsx'
import { IconButton } from '../ui/IconButton.tsx'
import {
  IconArchive,
  IconChevronDown,
  IconChevronUp,
  IconRefresh,
  IconSearch,
  IconTrash,
  IconUnarchive,
} from '../ui/Icons.tsx'
import {
  ListDrawer,
  ListHeader,
  ListRow,
  ListShell,
  VirtualList,
} from '../ui/ListRow.tsx'
import { MetricsStrip, type MetricItem } from '../ui/MetricsStrip.tsx'
import { SearchInput } from '../ui/SearchInput.tsx'
import { SectionHeader } from '../ui/SectionHeader.tsx'
import { SkeletonList, SkeletonMetrics } from '../ui/Skeleton.tsx'
import { SortSelect, type SortOption } from '../ui/SortSelect.tsx'
import { compareNullableNumber, compareText, sortItems } from './list-sort.ts'
import { invertSelection } from './selection.ts'

type ArchiveSortKey =
  | 'size-desc'
  | 'size-asc'
  | 'created-desc'
  | 'created-asc'
  | 'title-asc'
  | 'title-desc'

/** Aggregate archived-session footprint reported to the page header summary bar. */
export interface ArchiveSummary {
  totalBytes: number
  reclaimableBytes: number
}

export interface ArchiveDeleteSectionProps {
  /** Namespace-bound translator; English is used when omitted. */
  t?: Translator
  /** Increment to trigger a rescan from the parent page. */
  refreshToken?: number
  /** True when the host backend cannot serve archive deletion writes. */
  writeDisabled?: boolean
  /** Best-effort host session list refresh after a successful deletion. */
  refreshHostSessions?: () => Promise<void>
  /** Host notification helper for completed deletions. */
  notify?: (text: string, success?: boolean) => void
  /** Summary callback for the page header global summary bar. */
  onSummaryChange?: (summary: ArchiveSummary) => void
  /** Wakes the page header unified background task center. */
  onTasksActivity?: () => void
}

function matchesFilter(session: ArchivedSessionItem, query: string): boolean {
  if (query === '') return true
  return [
    session.title ?? '',
    session.sessionId,
    session.workspaceTitle ?? '',
    session.workspaceId ?? '',
    session.cwd ?? '',
  ]
    .join('\n')
    .toLowerCase()
    .includes(query)
}

/**
 * Archive cleanup section: lists archived sessions sorted by size descending,
 * supports search and multi-select with {@link BatchBar}, and opens the shared
 * L1/L2 {@link DeleteConfirmModal} for single or batch physical deletion.
 */
export function ArchiveDeleteSection({
  t,
  refreshToken = 0,
  writeDisabled = false,
  refreshHostSessions,
  notify,
  onSummaryChange,
  onTasksActivity,
}: ArchiveDeleteSectionProps) {
  const translate = t ?? toTranslator(undefined)
  const headingId = useId()
  const [scan, setScan] = useState<ArchivedSessionsListResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<unknown>(null)
  const [filter, setFilter] = useState('')
  const [sortOrder, setSortOrder] = useState<ArchiveSortKey>('size-desc')
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set())
  const [unarchiving, setUnarchiving] = useState(false)
  const [pendingIds, setPendingIds] = useState<string[] | null>(null)
  const [pendingTitle, setPendingTitle] = useState<string | undefined>(
    undefined,
  )
  const [result, setResult] = useState<DeleteExecuteResult | null>(null)

  const mountedRef = useRef(true)
  const notifyRef = useRef(notify)
  const onSummaryChangeRef = useRef(onSummaryChange)
  const onTasksActivityRef = useRef(onTasksActivity)
  const translateRef = useRef(translate)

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
    onSummaryChangeRef.current = onSummaryChange
  }, [onSummaryChange])

  useEffect(() => {
    translateRef.current = translate
  }, [translate])

  useEffect(() => {
    onTasksActivityRef.current = onTasksActivity
  }, [onTasksActivity])

  const load = useCallback(
    async (isCancelled: () => boolean = () => false): Promise<void> => {
      if (isCancelled() || !mountedRef.current) return
      setLoading(true)
      setLoadError(null)
      try {
        const next = await listArchived()
        if (isCancelled() || !mountedRef.current) return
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
      } catch (error) {
        if (isCancelled() || !mountedRef.current) return
        setLoadError(error)
      } finally {
        if (!isCancelled() && mountedRef.current) setLoading(false)
      }
    },
    [],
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
  }, [scan?.sessions, sortOrder])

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

  const normalizedFilter = filter.trim().toLowerCase()
  const visibleSessions = useMemo(
    () =>
      sortedSessions.filter((session) =>
        matchesFilter(session, normalizedFilter),
      ),
    [sortedSessions, normalizedFilter],
  )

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

  const totalBytes = scan?.totalBytes ?? 0
  useEffect(() => {
    onSummaryChangeRef.current?.({
      totalBytes,
      reclaimableBytes: totalBytes,
    })
  }, [totalBytes])

  const selectedSessions = useMemo(
    () =>
      visibleSessions.filter((session) => selectedIds.has(session.sessionId)),
    [visibleSessions, selectedIds],
  )

  const localUnsupported =
    scan?.backend === 'unsupported' ||
    (loadError instanceof SessionManagerApiError &&
      loadError.code === 'unsupported_backend')
  const writeBlocked = writeDisabled || localUnsupported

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

  const handleUnarchive = async (sessionIds: string[]): Promise<void> => {
    if (writeBlocked || unarchiving || sessionIds.length === 0) return
    setUnarchiving(true)
    try {
      const next = await unarchiveArchived({ sessionIds })
      if (!mountedRef.current) return
      const removedSet = new Set([
        ...next.unarchivedSessionIds,
        ...next.skippedSessionIds,
      ])
      if (removedSet.size > 0) {
        setSelectedIds(
          (prev) => new Set([...prev].filter((id) => !removedSet.has(id))),
        )
      }
      if (next.errors.length > 0) {
        if (next.unarchivedSessionIds.length > 0) {
          notifyRef.current?.(
            translateRef.current('archive.notifyUnarchivedPartial', {
              unarchived: next.unarchivedSessionIds.length,
              failed: next.errors.length,
            }),
            false,
          )
        } else {
          const detail = next.errors.map((item) => item.message).join('; ')
          notifyRef.current?.(
            translateRef.current('archive.unarchiveFailed', {
              error: detail,
            }),
            false,
          )
        }
      } else if (
        next.unarchivedSessionIds.length === 0 &&
        next.skippedSessionIds.length > 0
      ) {
        notifyRef.current?.(
          translateRef.current('archive.notifyUnarchivedSkipped', {
            skipped: next.skippedSessionIds.length,
          }),
          true,
        )
      } else {
        notifyRef.current?.(
          translateRef.current('archive.notifyUnarchived', {
            count: next.unarchivedSessionIds.length,
          }),
          true,
        )
      }
      onTasksActivityRef.current?.()
      void load()
      if (next.unarchivedSessionIds.length > 0) {
        void refreshHostSessions?.()
      }
    } catch (error) {
      if (!mountedRef.current) return
      notifyRef.current?.(
        translateRef.current('archive.unarchiveFailed', {
          error: errorMessage(error, translateRef.current),
        }),
        false,
      )
    } finally {
      if (mountedRef.current) setUnarchiving(false)
    }
  }

  const openSingleDelete = (session: ArchivedSessionItem): void => {
    if (writeBlocked) return
    setPendingIds([session.sessionId])
    setPendingTitle(session.title ?? undefined)
  }

  const openBatchDelete = (): void => {
    if (writeBlocked || selectedSessions.length === 0) return
    setPendingIds(selectedSessions.map((session) => session.sessionId))
    setPendingTitle(
      selectedSessions.length === 1
        ? (selectedSessions[0]?.title ?? undefined)
        : undefined,
    )
  }

  const handleDeleted = (next: DeleteExecuteResult): void => {
    const deletedSet = new Set(
      next.deletedSessions.map((item) => item.sessionId),
    )
    setSelectedIds(
      (prev) => new Set([...prev].filter((id) => !deletedSet.has(id))),
    )
    if (next.errors.length === 0) {
      setResult(null)
      notifyRef.current?.(
        translateRef.current('archive.notifyDone', {
          count: next.deletedSessions.length,
          bytes: formatBytes(next.freedBytes),
        }),
        true,
      )
    } else {
      setResult(next)
    }
    void load()
    void refreshHostSessions?.()
  }

  const domainEntries = Object.entries(result?.cleanedDomains ?? {})

  const metricItems: MetricItem[] = scan
    ? [
        {
          label: translate('archive.metric.archived'),
          value: scan.totalArchived,
        },
        {
          label: translate('archive.metric.cascade'),
          value: scan.totalCascadeDescendants,
        },
        {
          label: translate('archive.metric.reclaimable'),
          value: formatBytes(scan.totalBytes),
          tone: scan.totalBytes > 0 ? 'warn' : 'default',
        },
        {
          label: translate('archive.metric.live'),
          value: scan.liveCount,
          tone: scan.liveCount > 0 ? 'warn' : 'default',
        },
      ]
    : []

  return (
    <section className="dsm-section" aria-labelledby={headingId}>
      <SectionHeader
        title={translate('archive.title')}
        titleId={headingId}
        description={translate('archive.description')}
        actions={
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
              : translate('archive.refresh')}
          </Button>
        }
      />

      {localUnsupported ? (
        <Banner
          variant="warn"
          title={translate('status.unsupported.title')}
          description={translate('archive.unsupported')}
        />
      ) : null}

      {loadError && !localUnsupported ? (
        <Banner
          variant="error"
          title={translate('archive.loadError', {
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

      {result !== null ? (
        <Banner
          variant={result.errors.length > 0 ? 'error' : 'info'}
          title={translate('archive.result.title')}
          description={translate('archive.result.summary', {
            deleted: result.deletedSessions.length,
            bytes: formatBytes(result.freedBytes),
            live: result.releasedLiveIds.length,
            kept: result.keptRewindIds.length,
            schedules: result.deletedScheduleIds.length,
          })}
          actions={
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setResult(null)
              }}
            >
              {translate('panel.dismiss')}
            </Button>
          }
        >
          {domainEntries.length > 0 ? (
            <div className="dsm-delete-section">
              <span className="dsm-delete-section-title">
                {translate('archive.result.domains')}
              </span>
              <div className="dsm-result-domains">
                {domainEntries.map(([domain, count]) => (
                  <Badge key={domain} variant="outline" className="dsm-num">
                    {translate('archive.result.domainItem', { domain, count })}
                  </Badge>
                ))}
              </div>
            </div>
          ) : null}
          {result.errors.length > 0 ? (
            <div className="dsm-delete-section">
              <span className="dsm-delete-section-title">
                {translate('archive.result.errors')}
              </span>
              <ul className="dsm-outcome-list">
                {result.errors.map((failure, index) => (
                  <li
                    key={`${failure.sessionId ?? failure.scheduleId ?? failure.code}-${index}`}
                    className="dsm-outcome-row"
                  >
                    <Badge variant="danger">{failure.code}</Badge>
                    {failure.sessionId !== undefined ? (
                      <span
                        className="dsm-outcome-id"
                        title={failure.sessionId}
                      >
                        {shortId(failure.sessionId)}
                      </span>
                    ) : null}
                    <span className="dsm-outcome-message">
                      {failure.message}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </Banner>
      ) : null}

      {scan !== null ? (
        <MetricsStrip items={metricItems} columns={4} />
      ) : loading ? (
        <SkeletonMetrics
          columns={4}
          ariaLabel={translate('archive.loadingAria')}
        />
      ) : null}

      {scan === null ? (
        loading ? (
          <SkeletonList
            rows={5}
            variant="archive"
            ariaLabel={translate('archive.loadingAria')}
          />
        ) : null
      ) : sortedSessions.length === 0 ? (
        <EmptyState
          icon={<IconArchive size={20} />}
          title={translate('archive.emptyTitle')}
          description={translate('archive.empty')}
        />
      ) : (
        <>
          <div className="dsm-toolbar">
            <div className="dsm-toolbar-left" />
            <div className="dsm-toolbar-right">
              <SortSelect
                value={sortOrder}
                options={sortOptions}
                ariaLabel={translate('panel.sort.ariaLabel')}
                onChange={(value) => setSortOrder(value as ArchiveSortKey)}
              />
              <SearchInput
                value={filter}
                onChange={(event) => {
                  setFilter(event.target.value)
                }}
                onClear={() => setFilter('')}
                clearLabel={translate('search.form.clear')}
                placeholder={translate('archive.search.placeholder')}
                aria-label={translate('archive.search.label')}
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
            selectAllLabel={translate('selection.selectAllArchived')}
            regionLabel={translate('selection.batchRegion')}
            onToggleAll={toggleAllVisible}
            onInvert={handleInvertSelection}
            disabled={writeBlocked || unarchiving}
            actions={
              <>
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<IconUnarchive />}
                  onClick={() => {
                    void handleUnarchive(
                      selectedSessions.map((session) => session.sessionId),
                    )
                  }}
                  disabled={
                    writeBlocked || unarchiving || selectedSessions.length === 0
                  }
                >
                  {unarchiving
                    ? translate('archive.unarchiving')
                    : translate('archive.unarchiveSelected', {
                        count: selectedIds.size,
                      })}
                </Button>
                <Button
                  variant="danger"
                  size="sm"
                  icon={<IconTrash />}
                  onClick={openBatchDelete}
                  disabled={
                    writeBlocked || unarchiving || selectedSessions.length === 0
                  }
                >
                  {translate('archive.deleteSelected', {
                    count: selectedSessions.length,
                  })}
                </Button>
              </>
            }
          />

          {visibleSessions.length === 0 ? (
            <EmptyState
              icon={<IconSearch size={20} />}
              title={translate('archive.emptyFilteredTitle')}
              description={translate('archive.emptyFiltered')}
              action={
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setFilter('')}
                >
                  {translate('panel.resetFilters')}
                </Button>
              }
            />
          ) : (
            <ListShell>
              <ListHeader variant="archive">
                <span />
                <span>{translate('list.col.session')}</span>
                <span className="dsm-col-right dsm-col-time">
                  {translate('list.col.createdAt')}
                </span>
                <span className="dsm-col-right">
                  {translate('list.col.size')}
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
                  const selected = selectedIds.has(session.sessionId)
                  const expanded = expandedIds.has(session.sessionId)
                  const drawerId = `${headingId}-details-${index}`
                  return (
                    <>
                      <ListRow
                        variant="archive"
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
                            {session.workspaceTitle !== null &&
                            session.workspaceTitle !== '' ? (
                              <Badge variant="outline">
                                {session.workspaceTitle}
                              </Badge>
                            ) : null}
                            {session.running ? (
                              <Badge variant="warn" dot="warn">
                                {translate('badge.running')}
                              </Badge>
                            ) : session.live ? (
                              <Badge variant="info">
                                {translate('archive.badge.live')}
                              </Badge>
                            ) : null}
                            {session.missingOnDisk ? (
                              <Badge variant="neutral">
                                {translate('archive.badge.missing')}
                              </Badge>
                            ) : null}
                            {session.descendants.subagentCount > 0 ? (
                              <Badge variant="outline" className="dsm-num">
                                {translate('archive.badge.subagent', {
                                  count: session.descendants.subagentCount,
                                })}
                              </Badge>
                            ) : null}
                            {session.descendants.sideCount > 0 ? (
                              <Badge variant="outline" className="dsm-num">
                                {translate('archive.badge.side', {
                                  count: session.descendants.sideCount,
                                })}
                              </Badge>
                            ) : null}
                            {session.descendants.rewindCount > 0 ? (
                              <Badge variant="outline" className="dsm-num">
                                {translate('archive.badge.rewind', {
                                  count: session.descendants.rewindCount,
                                })}
                              </Badge>
                            ) : null}
                          </div>
                          {session.cwd !== null && session.cwd !== '' ? (
                            <span
                              className="dsm-row-hint dsm-mono"
                              title={session.cwd}
                            >
                              {session.cwd}
                            </span>
                          ) : null}
                        </div>
                        <span className="dsm-row-time">
                          {formatTimestamp(session.createdAt)}
                        </span>
                        <span className="dsm-row-size">
                          {formatBytes(session.sizeBytes)}
                        </span>
                        <span className="dsm-col-right dsm-row-actions">
                          <IconButton
                            icon={
                              expanded ? <IconChevronUp /> : <IconChevronDown />
                            }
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
                            title={
                              expanded
                                ? translate('oldGen.hideShort')
                                : translate('oldGen.showShort')
                            }
                            onClick={() => toggleExpanded(session.sessionId)}
                          />
                          <IconButton
                            icon={<IconUnarchive />}
                            aria-label={translate('archive.unarchiveOneLabel', {
                              title: label,
                            })}
                            title={translate('archive.unarchive')}
                            disabled={writeBlocked || unarchiving}
                            onClick={() => {
                              void handleUnarchive([session.sessionId])
                            }}
                          />
                          <IconButton
                            danger
                            icon={<IconTrash />}
                            aria-label={translate('archive.deleteOneLabel', {
                              name: label,
                            })}
                            disabled={writeBlocked || unarchiving}
                            onClick={() => {
                              openSingleDelete(session)
                            }}
                          />
                        </span>
                      </ListRow>
                      <ListDrawer open={expanded} id={drawerId}>
                        <div className="dsm-drawer-meta">
                          <div className="dsm-drawer-meta-row">
                            <span className="dsm-drawer-meta-label">
                              {translate('session.idLabel')}
                            </span>
                            <span className="dsm-drawer-meta-value dsm-mono">
                              {session.sessionId}
                            </span>
                          </div>
                          {session.path !== null && session.path !== '' ? (
                            <div className="dsm-drawer-meta-row">
                              <span className="dsm-drawer-meta-label">
                                {translate('oldGen.filePath')}
                              </span>
                              <span className="dsm-drawer-meta-value dsm-mono">
                                {session.path}
                              </span>
                            </div>
                          ) : null}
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

      {pendingIds !== null ? (
        <DeleteConfirmModal
          sessionIds={pendingIds}
          titleHint={pendingTitle}
          t={translate}
          onClose={() => {
            setPendingIds(null)
            setPendingTitle(undefined)
          }}
          onDeleted={handleDeleted}
          refreshHostSessions={refreshHostSessions}
          onTasksActivity={onTasksActivity}
        />
      ) : null}
    </section>
  )
}
