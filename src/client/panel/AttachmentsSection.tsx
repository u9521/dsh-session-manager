import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type {
  AttachmentCleanResult,
  AttachmentScanResult,
  CleanAttachmentsRequest,
  PluginTaskSnapshot,
  UnreferencedAttachmentItem,
} from '../../types.ts'
import {
  attachmentPreviewUrl,
  cleanAttachments,
  getCachedAttachmentsScan,
  scanAttachments,
  SessionManagerApiError,
  startAttachmentsScan,
} from '../api.ts'
import { errorMessage } from '../errors.ts'
import { formatBytes, formatTimestamp, shortId } from '../format.ts'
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
  IconArchive,
  IconChevronDown,
  IconChevronUp,
  IconRefresh,
  IconSearch,
} from '../ui/Icons.tsx'
import { ListHeader, ListRow, ListShell, VirtualList } from '../ui/ListRow.tsx'
import { MetricsStrip } from '../ui/MetricsStrip.tsx'
import { Modal } from '../ui/Modal.tsx'
import { SearchInput } from '../ui/SearchInput.tsx'
import { SectionHeader } from '../ui/SectionHeader.tsx'
import { SkeletonList, SkeletonMetrics } from '../ui/Skeleton.tsx'
import { SortSelect, type SortOption } from '../ui/SortSelect.tsx'
import { Z_INDEX } from '../ui/z-index.ts'
import { compareText, sortItems } from './list-sort.ts'
import { invertSelection } from './selection.ts'

const GRACE_OPTIONS = [0, 15, 60, 1440, 10080] as const
const DEFAULT_GRACE_MINUTES = 60

type KindFilter = 'all' | 'image' | 'file'
type AttachmentSortKey =
  | 'size-desc'
  | 'size-asc'
  | 'modified-desc'
  | 'modified-asc'
  | 'title-asc'
  | 'title-desc'

const KIND_FILTERS: readonly { value: KindFilter; labelKey: string }[] = [
  { value: 'all', labelKey: 'attachments.filter.all' },
  { value: 'image', labelKey: 'attachments.filter.image' },
  { value: 'file', labelKey: 'attachments.filter.file' },
]

function shortAttachmentId(id: string): string {
  const colon = id.indexOf(':')
  if (colon >= 0) {
    const prefix = id.slice(0, colon + 1)
    const digest = id.slice(colon + 1)
    return `${prefix}${digest.slice(0, 8)}…`
  }
  return `${id.slice(0, 12)}…`
}

function basenameOf(path: string): string {
  const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return slash >= 0 && slash < path.length - 1 ? path.slice(slash + 1) : path
}

function mimeLabel(mediaType: string | null): string | null {
  if (mediaType === null || mediaType === '') return null
  const slash = mediaType.indexOf('/')
  return (slash >= 0 ? mediaType.slice(slash + 1) : mediaType).toUpperCase()
}

function attachmentTitle(item: UnreferencedAttachmentItem): string {
  if (item.kind === 'image') {
    const parts: string[] = []
    const mime = mimeLabel(item.mediaType)
    if (mime !== null) parts.push(mime)
    if (item.width !== null && item.height !== null) {
      parts.push(`${item.width} × ${item.height}`)
    }
    if (parts.length > 0) return parts.join(' · ')
    if (item.fileNames.length > 0) return item.fileNames.join(', ')
    return shortAttachmentId(item.attachmentId)
  }
  return item.fileNames.length > 0
    ? item.fileNames.join(', ')
    : shortAttachmentId(item.attachmentId)
}

function compareBySizeDesc(
  a: UnreferencedAttachmentItem,
  b: UnreferencedAttachmentItem,
): number {
  return (
    b.sizeBytes - a.sizeBytes ||
    b.modifiedAt - a.modifiedAt ||
    compareText(a.attachmentId, b.attachmentId)
  )
}

function compareAttachments(
  a: UnreferencedAttachmentItem,
  b: UnreferencedAttachmentItem,
  sortOrder: AttachmentSortKey,
): number {
  switch (sortOrder) {
    case 'size-asc':
      return (
        a.sizeBytes - b.sizeBytes ||
        b.modifiedAt - a.modifiedAt ||
        compareText(a.attachmentId, b.attachmentId)
      )
    case 'modified-desc':
      return (
        b.modifiedAt - a.modifiedAt ||
        compareText(a.attachmentId, b.attachmentId)
      )
    case 'modified-asc':
      return (
        a.modifiedAt - b.modifiedAt ||
        compareText(a.attachmentId, b.attachmentId)
      )
    case 'title-asc':
      return (
        compareText(attachmentTitle(a), attachmentTitle(b)) ||
        compareText(a.attachmentId, b.attachmentId)
      )
    case 'title-desc':
      return (
        compareText(attachmentTitle(b), attachmentTitle(a)) ||
        compareText(a.attachmentId, b.attachmentId)
      )
    case 'size-desc':
    default:
      return compareBySizeDesc(a, b)
  }
}

function matchesFilter(
  item: UnreferencedAttachmentItem,
  query: string,
): boolean {
  if (query === '') return true
  return [
    item.attachmentId,
    item.fileNames.join(' '),
    item.mediaType ?? '',
    item.path,
  ]
    .join('\n')
    .toLowerCase()
    .includes(query)
}

function matchesKind(
  item: UnreferencedAttachmentItem,
  kind: KindFilter,
): boolean {
  return kind === 'all' || item.kind === kind
}

export interface AttachmentsSectionProps {
  /** Namespace-bound translator; English is used when omitted. */
  t?: Translator
  /** Increment to trigger a rescan from the parent page. */
  refreshToken?: number
  /** Best-effort toast notification callback. */
  notify?: (text: string, success?: boolean) => void
  /** Reports latest unreferenced reclaimable bytes to the parent page header. */
  onReclaimableChange?: (bytes: number) => void
  /** Wakes the page header unified background task center. */
  onTasksActivity?: () => void
  /** Currently active background attachment scan task, when any. */
  activeScanTask?: PluginTaskSnapshot | null
}

/**
 * Unreferenced attachment cleanup section: scans the local content-addressed
 * attachment store, previews unreferenced images and files, supports grace-period
 * selection, search, type filtering, multi-select, and L2 confirmation.
 */
export function AttachmentsSection({
  t,
  refreshToken = 0,
  notify,
  onReclaimableChange,
  onTasksActivity,
  activeScanTask = null,
}: AttachmentsSectionProps) {
  const translate = t ?? toTranslator(undefined)
  const headingId = useId()
  const ackCheckboxId = useId()
  const [scan, setScan] = useState<AttachmentScanResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [backgroundScanning, setBackgroundScanning] = useState(false)
  const [loadError, setLoadError] = useState<unknown>(null)
  const [graceMinutes, setGraceMinutes] = useState<number>(
    DEFAULT_GRACE_MINUTES,
  )
  const [filter, setFilter] = useState('')
  const [kindFilter, setKindFilter] = useState<KindFilter>('all')
  const [sortOrder, setSortOrder] = useState<AttachmentSortKey>('size-desc')
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [protectedExpanded, setProtectedExpanded] = useState(false)
  const [pending, setPending] = useState<{
    items: UnreferencedAttachmentItem[]
  } | null>(null)
  const [lastTargets, setLastTargets] = useState<UnreferencedAttachmentItem[]>(
    [],
  )
  const [ackUnreadable, setAckUnreadable] = useState(false)
  const [cleaning, setCleaning] = useState(false)
  const [cleanError, setCleanError] = useState<unknown>(null)
  const [result, setResult] = useState<AttachmentCleanResult | null>(null)
  const [lightbox, setLightbox] = useState<UnreferencedAttachmentItem | null>(
    null,
  )
  const [thumbErrors, setThumbErrors] = useState<Set<string>>(() => new Set())
  const mountedRef = useRef(true)
  const loadSeqRef = useRef(0)
  const scanStartedRef = useRef(false)
  const activeScanTaskRef = useRef(activeScanTask)
  activeScanTaskRef.current = activeScanTask
  const notifyRef = useRef(notify)
  notifyRef.current = notify
  const onReclaimableChangeRef = useRef(onReclaimableChange)
  onReclaimableChangeRef.current = onReclaimableChange
  const onTasksActivityRef = useRef(onTasksActivity)
  onTasksActivityRef.current = onTasksActivity

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const applyScanResult = useCallback((next: AttachmentScanResult): void => {
    setScan(next)
    setThumbErrors(new Set())
    setSelectedIds(
      (prev) =>
        new Set(
          [...prev].filter((id) =>
            next.unreferenced.some((item) => item.attachmentId === id),
          ),
        ),
    )
  }, [])

  const load = useCallback(
    async (grace: number, options?: { force?: boolean }): Promise<void> => {
      const seq = loadSeqRef.current + 1
      loadSeqRef.current = seq
      if (!mountedRef.current) return
      setLoading(true)
      setLoadError(null)
      const isCurrent = (): boolean =>
        mountedRef.current && seq === loadSeqRef.current
      try {
        if (options?.force === true) {
          try {
            await startAttachmentsScan({ graceMinutes: grace, force: true })
            if (!isCurrent()) return
            scanStartedRef.current = true
            setBackgroundScanning(true)
            setLoading(false)
            onTasksActivityRef.current?.()
            return
          } catch {
            // Legacy host or unit-test stub without /attachments/scan/start.
            const next = await scanAttachments(grace)
            if (!isCurrent()) return
            applyScanResult(next)
            scanStartedRef.current = false
            setBackgroundScanning(false)
            setLoading(false)
            return
          }
        }
        let cached: AttachmentScanResult | null
        try {
          cached = await getCachedAttachmentsScan(grace)
        } catch {
          // Legacy host or unit-test stub without cached=only support.
          cached = await scanAttachments(grace)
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
          await startAttachmentsScan({ graceMinutes: grace })
          if (!isCurrent()) return
          scanStartedRef.current = true
          setBackgroundScanning(true)
          setLoading(false)
          onTasksActivityRef.current?.()
        } catch {
          // Legacy host or unit-test stub without /attachments/scan/start.
          const next = await scanAttachments(grace)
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
    void load(graceMinutes)
  }, [load, graceMinutes, refreshToken])

  useEffect(() => {
    onReclaimableChangeRef.current?.(
      scan !== null && scan.supported ? scan.unreferencedBytes : 0,
    )
  }, [scan])

  const items = useMemo(
    () =>
      sortItems(scan?.unreferenced ?? [], (a, b) =>
        compareAttachments(a, b, sortOrder),
      ),
    [scan, sortOrder],
  )
  const protectedItems = useMemo(
    () =>
      sortItems(scan?.protectedRecent ?? [], (a, b) =>
        compareAttachments(a, b, sortOrder),
      ),
    [scan, sortOrder],
  )
  const sortOptions = useMemo<SortOption[]>(
    () => [
      { value: 'size-desc', label: translate('panel.sort.sizeDesc') },
      { value: 'size-asc', label: translate('panel.sort.sizeAsc') },
      { value: 'modified-desc', label: translate('panel.sort.modifiedDesc') },
      { value: 'modified-asc', label: translate('panel.sort.modifiedAsc') },
      { value: 'title-asc', label: translate('panel.sort.titleAsc') },
      { value: 'title-desc', label: translate('panel.sort.titleDesc') },
    ],
    [translate],
  )
  const normalizedFilter = filter.trim().toLowerCase()
  const visibleItems = useMemo(
    () =>
      items.filter(
        (item) =>
          matchesKind(item, kindFilter) &&
          matchesFilter(item, normalizedFilter),
      ),
    [items, kindFilter, normalizedFilter],
  )
  useEffect(() => {
    const visibleSet = new Set(visibleItems.map((item) => item.attachmentId))
    setSelectedIds((prev) => {
      let changed = false
      const next = new Set<string>()
      for (const id of prev) {
        if (visibleSet.has(id)) next.add(id)
        else changed = true
      }
      return changed ? next : prev
    })
  }, [visibleItems])

  const allVisibleSelected =
    visibleItems.length > 0 &&
    visibleItems.every((item) => selectedIds.has(item.attachmentId))
  const selectedItems = useMemo(
    () => visibleItems.filter((item) => selectedIds.has(item.attachmentId)),
    [visibleItems, selectedIds],
  )
  const localUnsupported =
    scan?.supported === false ||
    (loadError instanceof SessionManagerApiError &&
      loadError.code === 'unsupported_backend')
  const scanningBackground =
    backgroundScanning ||
    (activeScanTask !== undefined && activeScanTask !== null)
  const writeBlocked = localUnsupported || cleaning
  const unreadableSessions = scan?.unreadableSessions ?? []
  const pendingItems = pending?.items ?? []
  const pendingBytes = pendingItems.reduce(
    (sum, item) => sum + item.sizeBytes,
    0,
  )
  const pendingImages = pendingItems.filter(
    (item) => item.kind === 'image',
  ).length
  const pendingFiles = pendingItems.filter(
    (item) => item.kind === 'file',
  ).length
  const protectedCount = Math.max(
    scan?.protectedRecentCount ?? 0,
    protectedItems.length,
  )
  const protectedListId = `${headingId}-protected`
  const hasActiveFilter = normalizedFilter !== '' || kindFilter !== 'all'

  const toggleItem = (attachmentId: string): void => {
    if (writeBlocked) return
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(attachmentId)) next.delete(attachmentId)
      else next.add(attachmentId)
      return next
    })
  }

  const toggleAllVisible = (): void => {
    if (writeBlocked) return
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (allVisibleSelected) {
        for (const item of visibleItems) next.delete(item.attachmentId)
      } else {
        for (const item of visibleItems) next.add(item.attachmentId)
      }
      return next
    })
  }

  const handleInvertSelection = (): void => {
    if (writeBlocked) return
    setSelectedIds((prev) =>
      invertSelection(
        prev,
        visibleItems.map((item) => item.attachmentId),
      ),
    )
  }

  const markThumbError = (attachmentId: string): void => {
    setThumbErrors((prev) => {
      if (prev.has(attachmentId)) return prev
      const next = new Set(prev)
      next.add(attachmentId)
      return next
    })
  }

  const openConfirm = (
    targets: readonly UnreferencedAttachmentItem[],
  ): void => {
    if (writeBlocked || targets.length === 0) return
    setCleanError(null)
    setAckUnreadable(false)
    setPending({ items: [...targets] })
  }

  const closeModal = (): void => {
    if (!cleaning) setPending(null)
  }

  const closeLightbox = (): void => {
    setLightbox(null)
  }

  const confirmClean = async (): Promise<void> => {
    if (pending === null || cleaning) return
    if (unreadableSessions.length > 0 && !ackUnreadable) return
    setCleaning(true)
    setCleanError(null)
    setLastTargets(pending.items)
    try {
      const body: CleanAttachmentsRequest = {
        attachmentIds: pending.items.map((item) => item.attachmentId),
        graceMinutes,
      }
      if (unreadableSessions.length > 0 && ackUnreadable) {
        body.allowUnreadableSessions = true
      }
      const next = await cleanAttachments(body)
      if (!mountedRef.current) return
      setResult(next)
      setPending(null)
      setAckUnreadable(false)
      setSelectedIds(new Set())
      if (next.errors.length === 0) {
        notifyRef.current?.(
          translate('attachments.notifyDone', {
            count: next.deletedIds.length,
            bytes: formatBytes(next.freedBytes),
          }),
          true,
        )
      }
      onTasksActivityRef.current?.()
      void load(graceMinutes)
    } catch (error) {
      if (!mountedRef.current) return
      setCleanError(error)
    } finally {
      if (mountedRef.current) setCleaning(false)
    }
  }

  const retryFailedCleanup = (): void => {
    if (result === null) return
    const failedIds = new Set(result.errors.map((err) => err.attachmentId))
    const failedFromScan = items.filter((item) =>
      failedIds.has(item.attachmentId),
    )
    const targets =
      failedFromScan.length > 0
        ? failedFromScan
        : lastTargets.filter((item) => failedIds.has(item.attachmentId))
    if (targets.length > 0) {
      openConfirm(targets)
    } else {
      void load(graceMinutes)
    }
  }

  const unsupportedReason =
    scan?.unsupportedReason ??
    (loadError !== null && localUnsupported
      ? errorMessage(loadError, translate)
      : null) ??
    translate('attachments.unsupported.defaultReason')

  return (
    <section className="dsm-section" aria-labelledby={headingId}>
      <SectionHeader
        title={translate('attachments.title')}
        titleId={headingId}
        description={translate('attachments.description')}
        actions={
          <Button
            variant="secondary"
            size="sm"
            icon={<IconRefresh />}
            loading={loading}
            onClick={() => {
              void load(graceMinutes, { force: true })
            }}
          >
            {translate('attachments.refresh')}
          </Button>
        }
      />

      <div className="dsm-toolbar">
        <div
          className="dsm-toolbar-left"
          role="group"
          aria-label={translate('attachments.grace.label')}
        >
          <span className="dsm-att-grace">
            {translate('attachments.grace.label')}
          </span>
          {GRACE_OPTIONS.map((minutes) => (
            <FilterChip
              key={minutes}
              active={graceMinutes === minutes}
              disabled={loading || cleaning || scanningBackground}
              onClick={() => {
                setGraceMinutes(minutes)
              }}
            >
              {translate(`attachments.grace.${minutes}`)}
            </FilterChip>
          ))}
        </div>
      </div>

      {localUnsupported ? (
        <Banner
          variant="warn"
          title={translate('attachments.unsupported')}
          description={unsupportedReason}
        />
      ) : null}

      {!localUnsupported && loadError !== null ? (
        <Banner
          variant="error"
          title={translate('attachments.loadError', {
            message: errorMessage(loadError, translate),
          })}
          actions={
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                void load(graceMinutes)
              }}
            >
              {translate('panel.retryScan')}
            </Button>
          }
        />
      ) : null}

      {!localUnsupported && scanningBackground ? (
        <Banner
          variant="info"
          title={translate('attachments.scanningBackground')}
        />
      ) : null}

      {cleanError !== null && pending === null ? (
        <Banner
          variant="error"
          title={translate('attachments.cleanError', {
            message: errorMessage(cleanError, translate),
          })}
          actions={
            <>
              {lastTargets.length > 0 ? (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    openConfirm(lastTargets)
                  }}
                >
                  {translate('panel.retry')}
                </Button>
              ) : null}
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setCleanError(null)
                }}
              >
                {translate('panel.dismiss')}
              </Button>
            </>
          }
        />
      ) : null}

      {result !== null ? (
        <Banner
          variant={
            result.errors.length > 0
              ? 'error'
              : result.skipped.length > 0
                ? 'warn'
                : 'success'
          }
          title={translate('attachments.result.title')}
          description={translate('attachments.result.summary', {
            deleted: result.deletedIds.length,
            files: result.deletedFiles,
            bytes: formatBytes(result.freedBytes),
          })}
          actions={
            <>
              {result.errors.length > 0 ? (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={retryFailedCleanup}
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
                {translate('attachments.result.skipped')}
              </span>
              <ul className="dsm-outcome-list">
                {result.skipped.map((entry, index) => (
                  <li
                    key={`${entry.attachmentId}-${index}`}
                    className="dsm-outcome-row"
                  >
                    <span className="dsm-outcome-id" title={entry.attachmentId}>
                      {shortAttachmentId(entry.attachmentId)}
                    </span>
                    <Badge variant="warn">
                      {translate(`attachments.skip.${entry.reason}`)}
                    </Badge>
                    <span className="dsm-outcome-message">{entry.message}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {result.errors.length > 0 ? (
            <div className="dsm-delete-section">
              <span className="dsm-delete-section-title">
                {translate('attachments.result.errors')}
              </span>
              <ul className="dsm-outcome-list">
                {result.errors.map((entry, index) => (
                  <li
                    key={`${entry.attachmentId}-${index}`}
                    className="dsm-outcome-row"
                  >
                    <span className="dsm-outcome-id" title={entry.attachmentId}>
                      {shortAttachmentId(entry.attachmentId)}
                    </span>
                    <span className="dsm-outcome-message">{entry.message}</span>
                    {entry.path !== null ? (
                      <span className="dsm-outcome-path" title={entry.path}>
                        {entry.path}
                      </span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </Banner>
      ) : null}

      {loading && scan === null && loadError === null ? (
        <>
          <SkeletonMetrics
            columns={4}
            ariaLabel={translate('attachments.loadingAria')}
          />
          <SkeletonList
            rows={5}
            variant="attachments"
            ariaLabel={translate('attachments.loadingAria')}
          />
        </>
      ) : null}

      {scan !== null && !localUnsupported ? (
        <>
          <MetricsStrip
            columns={4}
            items={[
              {
                label: translate('attachments.metric.total'),
                value: scan.totalObjects,
              },
              {
                label: translate('attachments.metric.unreferenced'),
                value: scan.unreferencedCount,
              },
              {
                label: translate('attachments.metric.reclaimable'),
                value: formatBytes(scan.unreferencedBytes),
                tone: scan.unreferencedBytes > 0 ? 'warn' : 'default',
              },
              {
                label: translate('attachments.metric.protected'),
                value: scan.protectedRecentCount,
              },
            ]}
          />

          <div className="dsm-search-summary">
            <span>
              {translate('attachments.meta.sessions', {
                count: scan.scannedSessions,
              })}
            </span>
            <span aria-hidden="true">·</span>
            <span>
              {translate('attachments.meta.referenced', {
                count: scan.referencedCount,
              })}
            </span>
            <span aria-hidden="true">·</span>
            <span className="dsm-num">
              {translate('attachments.meta.duration', {
                ms: scan.durationMs,
              })}
            </span>
            <span aria-hidden="true">·</span>
            <span className="dsm-num">
              {translate('attachments.scan.cachedAt', {
                time: formatTimestamp(scan.scannedAt),
              })}
            </span>
          </div>

          {scan.runningSessionCount > 0 ? (
            <Banner
              variant="warn"
              title={translate('attachments.runningWarning', {
                count: scan.runningSessionCount,
              })}
              description={translate('attachments.runningWarningBody')}
            />
          ) : null}

          {unreadableSessions.length > 0 ? (
            <Banner
              variant="warn"
              title={translate('attachments.unreadableWarning', {
                count: unreadableSessions.length,
              })}
              description={translate('attachments.unreadableWarningBody')}
            >
              <ul className="dsm-outcome-list">
                {unreadableSessions.map((warning, index) => (
                  <li
                    key={`${warning.sessionId}-${index}`}
                    className="dsm-outcome-row"
                  >
                    <span className="dsm-outcome-id" title={warning.sessionId}>
                      {shortId(warning.sessionId)}
                    </span>
                    <span className="dsm-outcome-message">
                      {warning.message}
                    </span>
                    {warning.path !== null ? (
                      <span className="dsm-outcome-path" title={warning.path}>
                        {warning.path}
                      </span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </Banner>
          ) : null}

          <div className="dsm-toolbar">
            <div
              className="dsm-toolbar-left"
              role="group"
              aria-label={translate('attachments.filter.label')}
            >
              {KIND_FILTERS.map((option) => (
                <FilterChip
                  key={option.value}
                  active={kindFilter === option.value}
                  onClick={() => {
                    setKindFilter(option.value)
                  }}
                >
                  {translate(option.labelKey)}
                </FilterChip>
              ))}
            </div>
            <div className="dsm-toolbar-right">
              <SortSelect
                value={sortOrder}
                options={sortOptions}
                ariaLabel={translate('panel.sort.ariaLabel')}
                onChange={(value) => setSortOrder(value as AttachmentSortKey)}
              />
              <SearchInput
                size="md"
                value={filter}
                placeholder={translate('attachments.search.placeholder')}
                aria-label={translate('attachments.search.label')}
                clearLabel={translate('search.form.clear')}
                onChange={(event) => {
                  setFilter(event.target.value)
                }}
                onClear={() => {
                  setFilter('')
                }}
              />
            </div>
          </div>

          <BatchBar
            selectedCount={selectedItems.length}
            totalSelectable={visibleItems.length}
            summaryText={translate('selection.selectedCount', {
              selected: selectedItems.length,
              total: visibleItems.length,
            })}
            invertLabel={translate('selection.invertSelection')}
            selectAllLabel={translate('attachments.selectAll')}
            regionLabel={translate('selection.batchRegion')}
            onToggleAll={toggleAllVisible}
            onInvert={handleInvertSelection}
            disabled={writeBlocked}
            actions={
              <Button
                variant="danger-outline"
                size="sm"
                disabled={writeBlocked || selectedItems.length === 0}
                onClick={() => {
                  openConfirm(selectedItems)
                }}
              >
                {translate('attachments.cleanSelected', {
                  count: selectedItems.length,
                })}
              </Button>
            }
          />

          {items.length === 0 ? (
            <EmptyState
              icon={<IconArchive />}
              title={translate('attachments.emptyTitle')}
              description={translate('attachments.empty')}
            />
          ) : visibleItems.length === 0 ? (
            <EmptyState
              icon={<IconSearch />}
              title={translate('attachments.emptyFilteredTitle')}
              description={translate('attachments.emptyFiltered')}
              action={
                hasActiveFilter ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setFilter('')
                      setKindFilter('all')
                    }}
                  >
                    {translate('panel.resetFilters')}
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <ListShell>
              <ListHeader variant="attachments">
                <span />
                <span>{translate('list.col.attachment')}</span>
                <span className="dsm-col-ver">
                  {translate('list.col.type')}
                </span>
                <span className="dsm-col-right">
                  {translate('list.col.size')}
                </span>
                <span className="dsm-col-right">
                  {translate('list.col.action')}
                </span>
              </ListHeader>
              <VirtualList
                items={visibleItems}
                estimateSize={56}
                getItemKey={(item) => item.attachmentId}
                ariaLabel={translate('attachments.title')}
                renderItem={(item) => {
                  const selected = selectedIds.has(item.attachmentId)
                  const title = attachmentTitle(item)
                  const showPreview =
                    item.kind === 'image' &&
                    item.previewable &&
                    !thumbErrors.has(item.attachmentId)
                  return (
                    <ListRow
                      variant="attachments"
                      selected={selected}
                      disabled={writeBlocked}
                      onToggle={() => {
                        toggleItem(item.attachmentId)
                      }}
                    >
                      <Checkbox
                        checked={selected}
                        disabled={writeBlocked}
                        stopPropagation
                        ariaLabel={translate('attachments.selectItem', {
                          name: title,
                        })}
                        onChange={() => {
                          toggleItem(item.attachmentId)
                        }}
                      />
                      <div className="dsm-att-row-main">
                        {showPreview ? (
                          <button
                            type="button"
                            className="dsm-att-thumb"
                            aria-label={translate('attachments.preview.open', {
                              name: title,
                            })}
                            onClick={(event) => {
                              event.stopPropagation()
                              setLightbox(item)
                            }}
                          >
                            <img
                              className="dsm-att-thumb-img"
                              src={attachmentPreviewUrl(item.attachmentId)}
                              alt={translate('attachments.thumbAlt', {
                                name: title,
                              })}
                              loading="lazy"
                              onError={() => {
                                markThumbError(item.attachmentId)
                              }}
                            />
                          </button>
                        ) : (
                          <span className="dsm-att-thumb" aria-hidden="true">
                            {item.kind === 'image'
                              ? translate('attachments.kind.imageShort')
                              : translate('attachments.kind.fileShort')}
                          </span>
                        )}
                        <div className="dsm-row-main">
                          <div className="dsm-row-title-line">
                            <span className="dsm-row-title" title={title}>
                              {title}
                            </span>
                            <span
                              className="dsm-row-id dsm-mono"
                              title={item.attachmentId}
                            >
                              {shortAttachmentId(item.attachmentId)}
                            </span>
                          </div>
                          <div className="dsm-row-hint">
                            <span
                              title={translate('attachments.modifiedAtTitle')}
                            >
                              {formatTimestamp(item.modifiedAt)}
                            </span>
                            <span aria-hidden="true"> · </span>
                            <span className="dsm-mono" title={item.path}>
                              {basenameOf(item.path)}
                            </span>
                          </div>
                        </div>
                      </div>
                      <span className="dsm-row-version">
                        <Badge
                          variant={item.kind === 'image' ? 'info' : 'neutral'}
                        >
                          {translate(`attachments.kind.${item.kind}`)}
                        </Badge>
                      </span>
                      <span className="dsm-row-size">
                        {formatBytes(item.sizeBytes)}
                      </span>
                      <span className="dsm-col-right">
                        <Button
                          variant="danger-outline"
                          size="sm"
                          disabled={writeBlocked}
                          aria-label={translate('attachments.cleanOneLabel', {
                            name: title,
                          })}
                          onClick={(event) => {
                            event.stopPropagation()
                            openConfirm([item])
                          }}
                        >
                          {translate('attachments.cleanOne')}
                        </Button>
                      </span>
                    </ListRow>
                  )
                }}
              />
            </ListShell>
          )}

          {protectedCount > 0 ? (
            <div className="dsm-att-protected">
              <div className="dsm-att-protected-head">
                <span className="dsm-att-protected-summary">
                  {translate('attachments.protected.summary', {
                    count: protectedCount,
                  })}
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  icon={
                    protectedExpanded ? <IconChevronUp /> : <IconChevronDown />
                  }
                  aria-expanded={protectedExpanded}
                  aria-controls={
                    protectedExpanded ? protectedListId : undefined
                  }
                  aria-label={
                    protectedExpanded
                      ? translate('attachments.protected.toggleHide')
                      : translate('attachments.protected.toggleShow')
                  }
                  onClick={() => {
                    setProtectedExpanded((value) => !value)
                  }}
                >
                  {translate('attachments.protected.toggle', {
                    count: protectedCount,
                  })}
                </Button>
              </div>
              <span className="dsm-att-protected-note">
                {translate('attachments.protected.heading')}{' '}
                {translate('attachments.protected.note')}
              </span>
              {protectedExpanded && protectedItems.length > 0 ? (
                <ul className="dsm-att-protected-list" id={protectedListId}>
                  {protectedItems.map((item) => {
                    const name = attachmentTitle(item)
                    return (
                      <li
                        key={item.attachmentId}
                        className="dsm-att-protected-item"
                      >
                        <Badge
                          variant={item.kind === 'image' ? 'info' : 'neutral'}
                        >
                          {translate(`attachments.kind.${item.kind}`)}
                        </Badge>
                        <span className="dsm-att-protected-name" title={name}>
                          {name}
                        </span>
                        <span
                          className="dsm-row-id dsm-mono"
                          title={item.attachmentId}
                        >
                          {shortAttachmentId(item.attachmentId)}
                        </span>
                        <span className="dsm-row-size">
                          {formatBytes(item.sizeBytes)}
                        </span>
                        <span className="dsm-row-time">
                          {formatTimestamp(item.modifiedAt)}
                        </span>
                      </li>
                    )
                  })}
                </ul>
              ) : null}
            </div>
          ) : null}
        </>
      ) : null}

      <ConfirmDialog
        level="L2"
        open={pending !== null}
        title={translate('attachments.confirm.title')}
        description={translate('attachments.confirm.body', {
          count: pendingItems.length,
          bytes: formatBytes(pendingBytes),
        })}
        cancelLabel={translate('attachments.modal.cancelLabel')}
        confirmLabel={translate('attachments.modal.confirmLabel', {
          count: pendingItems.length,
        })}
        closeLabel={translate('attachments.confirm.close')}
        busy={cleaning}
        confirmDisabled={unreadableSessions.length > 0 && !ackUnreadable}
        onCancel={closeModal}
        onConfirm={() => {
          void confirmClean()
        }}
      >
        <div className="dsm-cascade-box">
          <ul className="dsm-cascade-list">
            <li className="dsm-cascade-item">
              <span className="dsm-cascade-title">
                {translate('attachments.confirm.facts.count')}
              </span>
              <span className="dsm-cascade-meta">{pendingItems.length}</span>
            </li>
            <li className="dsm-cascade-item">
              <span className="dsm-cascade-title">
                {translate('attachments.metric.reclaimable')}
              </span>
              <span className="dsm-cascade-meta">
                {formatBytes(pendingBytes)}
              </span>
            </li>
            <li className="dsm-cascade-item">
              <span className="dsm-cascade-title">
                {translate('attachments.confirm.facts.images')}
              </span>
              <span className="dsm-cascade-meta">{pendingImages}</span>
            </li>
            <li className="dsm-cascade-item">
              <span className="dsm-cascade-title">
                {translate('attachments.confirm.facts.files')}
              </span>
              <span className="dsm-cascade-meta">{pendingFiles}</span>
            </li>
          </ul>
        </div>

        <p className="dsm-inline-warning">
          {translate('attachments.confirm.irreversible')}
        </p>

        {unreadableSessions.length > 0 ? (
          <div className="dsm-att-unreadable-box" role="alert">
            <span className="dsm-att-unreadable-title">
              {translate('attachments.confirm.unreadableTitle', {
                count: unreadableSessions.length,
              })}
            </span>
            <ul className="dsm-outcome-list">
              {unreadableSessions.map((warning, index) => (
                <li
                  key={`${warning.sessionId}-${index}`}
                  className="dsm-outcome-row"
                >
                  <span className="dsm-outcome-id" title={warning.sessionId}>
                    {shortId(warning.sessionId)}
                  </span>
                  <span className="dsm-outcome-message">{warning.message}</span>
                  {warning.path !== null ? (
                    <span className="dsm-outcome-path" title={warning.path}>
                      {warning.path}
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
            <label className="dsm-att-ack" htmlFor={ackCheckboxId}>
              <Checkbox
                id={ackCheckboxId}
                checked={ackUnreadable}
                onChange={setAckUnreadable}
                ariaLabel={translate('attachments.confirm.unreadableAck', {
                  count: unreadableSessions.length,
                })}
              />
              <span>
                {translate('attachments.confirm.unreadableAck', {
                  count: unreadableSessions.length,
                })}
              </span>
            </label>
          </div>
        ) : null}

        {cleanError !== null ? (
          <Banner
            variant="error"
            title={translate('attachments.cleanError', {
              message: errorMessage(cleanError, translate),
            })}
          />
        ) : null}
      </ConfirmDialog>

      <Modal
        open={lightbox !== null}
        onClose={closeLightbox}
        variant="lightbox"
        zIndex={Z_INDEX.LIGHTBOX}
        title={translate('attachments.lightbox.title')}
        closeLabel={translate('attachments.lightbox.closeLabel')}
      >
        {lightbox !== null ? (
          <>
            <div className="dsm-lightbox-body">
              <img
                className="dsm-lightbox-img"
                src={attachmentPreviewUrl(lightbox.attachmentId)}
                alt={translate('attachments.thumbAlt', {
                  name: attachmentTitle(lightbox),
                })}
              />
            </div>
            <div className="dsm-cascade-box">
              <ul className="dsm-cascade-list">
                <li className="dsm-cascade-item">
                  <span className="dsm-cascade-title">
                    {translate('attachments.lightbox.id')}
                  </span>
                  <span className="dsm-cascade-meta dsm-lightbox-id">
                    {lightbox.attachmentId}
                  </span>
                </li>
                <li className="dsm-cascade-item">
                  <span className="dsm-cascade-title">
                    {translate('attachments.lightbox.mime')}
                  </span>
                  <span className="dsm-cascade-meta">
                    {lightbox.mediaType ?? '—'}
                  </span>
                </li>
                <li className="dsm-cascade-item">
                  <span className="dsm-cascade-title">
                    {translate('attachments.lightbox.dimensions')}
                  </span>
                  <span className="dsm-cascade-meta">
                    {lightbox.width !== null && lightbox.height !== null
                      ? `${lightbox.width} × ${lightbox.height}`
                      : '—'}
                  </span>
                </li>
                <li className="dsm-cascade-item">
                  <span className="dsm-cascade-title">
                    {translate('attachments.lightbox.size')}
                  </span>
                  <span className="dsm-cascade-meta">
                    {formatBytes(lightbox.sizeBytes)}
                  </span>
                </li>
                <li className="dsm-cascade-item">
                  <span className="dsm-cascade-title">
                    {translate('attachments.lightbox.modified')}
                  </span>
                  <span className="dsm-cascade-meta">
                    {formatTimestamp(lightbox.modifiedAt)}
                  </span>
                </li>
              </ul>
            </div>
          </>
        ) : null}
      </Modal>
    </section>
  )
}
