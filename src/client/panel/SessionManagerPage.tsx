import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import type { PropsStore } from '@deepseek-ai/dsh-client-store'
import {
  type PluginTaskDomain,
  type PluginTaskPhase,
  type PluginTaskSnapshot,
  type PluginTasksStatusResult,
  type SessionManagerStatus,
} from '../../types.ts'
import { cancelTask, getStatus, getTasks, retryTasksWorker } from '../api.ts'
import { errorMessage } from '../errors.ts'
import { formatBytes } from '../format.ts'
import {
  toTranslator,
  type SessionManagerTranslate,
  type Translator,
} from '../locale/index.ts'
import { Badge, type BadgeVariant, type StateDotVariant } from '../ui/Badge.tsx'
import { Banner } from '../ui/Banner.tsx'
import { Button } from '../ui/Button.tsx'
import { IconChevronDown, IconChevronUp, IconRefresh } from '../ui/Icons.tsx'
import {
  PortalProvider,
  type DocumentPortalFactory,
} from '../ui/PortalContext.tsx'
import { TaskCard, type TaskStatus } from '../ui/ProgressBar.tsx'
import { Tabs, type TabItem } from '../ui/Tabs.tsx'
import {
  ArchiveDeleteSection,
  type ArchiveSummary,
} from './ArchiveDeleteSection.tsx'
import { AttachmentsSection } from './AttachmentsSection.tsx'
import { OldGenerationsSection } from './OldGenerationsSection.tsx'
import { SearchSection } from './SearchSection.tsx'
import { UpgradeSection, type UpgradeSummary } from './UpgradeSection.tsx'
import type { NavigationStore, SessionManagerTab } from './navigation-store.ts'
import type {
  createSessionManagerUiStore,
  SessionManagerUiState,
} from './ui-store.ts'

type UiStoreHandle = ReturnType<typeof createSessionManagerUiStore>

const TAB_KEYS: readonly SessionManagerTab[] = [
  'upgrade',
  'oldGenerations',
  'archive',
  'attachments',
  'search',
]

const TASKS_POLL_INTERVAL_MS = 750
const TASKS_ERROR_BACKOFF_MS = 3000

const DOMAIN_TAB: Record<PluginTaskDomain, SessionManagerTab | null> = {
  searchIndex: 'search',
  upgrade: 'upgrade',
  attachments: 'attachments',
  oldGenerations: 'oldGenerations',
  archiveDelete: 'archive',
  rollback: null,
}

function localizedOr(
  translate: Translator,
  key: string,
  fallback: string,
): string {
  const value = translate(key)
  return value === key ? fallback : value
}

function tasksNeedPolling(status: PluginTasksStatusResult | null): boolean {
  if (status === null) return false
  return (
    status.activeTasks.length > 0 ||
    status.queuedTasks.length > 0 ||
    status.alerts.length > 0
  )
}

function taskPhaseBadgeVariant(phase: PluginTaskPhase): BadgeVariant {
  switch (phase) {
    case 'completed':
      return 'success'
    case 'failed':
      return 'danger'
    case 'cancelled':
    case 'cancelling':
      return 'warn'
    case 'queued':
      return 'neutral'
    case 'running':
    default:
      return 'info'
  }
}

function taskPhaseDot(phase: PluginTaskPhase): StateDotVariant | undefined {
  switch (phase) {
    case 'completed':
      return 'success'
    case 'failed':
      return 'danger'
    case 'cancelled':
    case 'cancelling':
      return 'warn'
    case 'running':
      return 'active'
    case 'queued':
    default:
      return undefined
  }
}

function taskPhaseStatus(phase: PluginTaskPhase): TaskStatus {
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

function taskTitleOf(task: PluginTaskSnapshot, translate: Translator): string {
  const fallback = task.title !== '' ? task.title : task.kind
  return localizedOr(translate, `tasks.kind.${task.kind}`, fallback)
}

function taskProgressOf(
  task: PluginTaskSnapshot,
  translate: Translator,
): string {
  if (task.phase === 'queued') return ''
  if (task.indeterminate === true || task.total <= 0) {
    return translate('tasks.summary.indeterminate')
  }
  return `${task.completed}/${task.total}`
}

function taskHeadlineOf(
  task: PluginTaskSnapshot,
  translate: Translator,
): string {
  const title = taskTitleOf(task, translate)
  const progress = taskProgressOf(task, translate)
  return progress === '' ? title : `${title} (${progress})`
}

export interface SessionManagerPageProps extends Partial<
  PropsStore<UiStoreHandle>
> {
  /** Namespace-bound translate seat injected by the host slot. */
  t?: SessionManagerTranslate
  /** Host document portal factory injected by the slot renderer. */
  useDocumentPortal?: DocumentPortalFactory
  /** Best-effort host session list refresh injected by the client entry. */
  refreshHostSessions?: () => Promise<void>
  /** Navigation store shared with the workspace context-menu entry. */
  navigationStore?: NavigationStore
  /** Best-effort opener for a session hit in the host UI. */
  openHostSession?: (sessionId: string) => void
  /** Best-effort host toast notifier injected by the client entry. */
  notify?: (text: string, success?: boolean) => void
  /** Embedded inside the Plugin Manager detail page (hides duplicate heading). */
  embedded?: boolean
}

interface SessionManagerPageViewProps {
  t?: SessionManagerTranslate
  useDocumentPortal?: DocumentPortalFactory
  refreshHostSessions?: () => Promise<void>
  navigationStore?: NavigationStore
  openHostSession?: (sessionId: string) => void
  notify?: (text: string, success?: boolean) => void
  embedded?: boolean
  activeTab: SessionManagerTab
  focusedWorkspaceId: string | null
  setTab: (tab: SessionManagerTab) => void
  setFocusedWorkspace: (workspaceId: string | null) => void
}

/** Stateless presentation shell; the store-backed and local wrappers supply tab state. */
function SessionManagerPageView({
  t,
  useDocumentPortal,
  refreshHostSessions,
  navigationStore,
  openHostSession,
  notify,
  embedded = false,
  activeTab,
  focusedWorkspaceId,
  setTab,
  setFocusedWorkspace,
}: SessionManagerPageViewProps) {
  const translate: Translator = useMemo(() => toTranslator(t), [t])
  const [upgradeToken, setUpgradeToken] = useState(0)
  const [oldGenToken, setOldGenToken] = useState(0)
  const [archiveToken, setArchiveToken] = useState(0)
  const [attachmentsToken, setAttachmentsToken] = useState(0)
  const [searchToken, setSearchToken] = useState(0)
  const [tasksRefreshToken, setTasksRefreshToken] = useState(0)
  const [status, setStatus] = useState<SessionManagerStatus | null>(null)
  const [upgradeSummary, setUpgradeSummaryState] = useState<UpgradeSummary>({
    totalBytes: 0,
    runningTask: null,
  })
  const [oldGenReclaimableBytes, setOldGenReclaimableBytes] = useState(0)
  const [archiveSummary, setArchiveSummaryState] = useState<ArchiveSummary>({
    totalBytes: 0,
    reclaimableBytes: 0,
  })
  const [attachmentReclaimableBytes, setAttachmentReclaimableBytes] =
    useState(0)
  const [searchSummary, setSearchSummaryState] = useState<{
    dbSizeBytes: number
    reclaimableBytes: number
    activeTask: string | null
  }>({
    dbSizeBytes: 0,
    reclaimableBytes: 0,
    activeTask: null,
  })
  const [tasksStatus, setTasksStatus] =
    useState<PluginTasksStatusResult | null>(null)
  const [failedTaskNotices, setFailedTaskNotices] = useState<
    PluginTaskSnapshot[]
  >([])
  const [headerTasksExpanded, setHeaderTasksExpanded] = useState(false)
  const [hidden, setHidden] = useState<boolean>(() =>
    typeof document !== 'undefined' ? document.hidden : false,
  )
  const [cancellingTaskId, setCancellingTaskId] = useState<string | null>(null)
  const [retryingWorker, setRetryingWorker] = useState(false)
  const [taskActionError, setTaskActionError] = useState<unknown>(null)
  const mountedRef = useRef(true)
  const tasksStatusRef = useRef<PluginTasksStatusResult | null>(null)
  const previousPendingRef = useRef<Map<string, PluginTaskDomain>>(new Map())
  const seenRecentTaskIdsRef = useRef<Set<string>>(new Set())
  const dismissedFailedTaskIdsRef = useRef<Set<string>>(new Set())
  const failedTaskNoticesRef = useRef<PluginTaskSnapshot[]>([])
  const initializedTasksRef = useRef(false)

  const setUpgradeSummary = useCallback((next: UpgradeSummary): void => {
    setUpgradeSummaryState((prev) =>
      prev.totalBytes === next.totalBytes &&
      prev.runningTask === next.runningTask
        ? prev
        : next,
    )
  }, [])

  const setArchiveSummary = useCallback((next: ArchiveSummary): void => {
    setArchiveSummaryState((prev) =>
      prev.totalBytes === next.totalBytes &&
      prev.reclaimableBytes === next.reclaimableBytes
        ? prev
        : next,
    )
  }, [])

  const setSearchSummary = useCallback(
    (next: {
      dbSizeBytes: number
      reclaimableBytes: number
      activeTask: string | null
    }): void => {
      setSearchSummaryState((prev) =>
        prev.dbSizeBytes === next.dbSizeBytes &&
        prev.reclaimableBytes === next.reclaimableBytes &&
        prev.activeTask === next.activeTask
          ? prev
          : next,
      )
    },
    [],
  )
  const baseId = useId()

  const bumpDomains = useCallback(
    (domains: Iterable<PluginTaskDomain>): void => {
      for (const domain of domains) {
        switch (domain) {
          case 'searchIndex':
            setSearchToken((value) => value + 1)
            break
          case 'upgrade':
            setUpgradeToken((value) => value + 1)
            // Upgrading rewrites session files, which can remove or alter
            // legacy generation leftovers.
            setOldGenToken((value) => value + 1)
            break
          case 'attachments':
            setAttachmentsToken((value) => value + 1)
            break
          case 'oldGenerations':
            setOldGenToken((value) => value + 1)
            break
          case 'archiveDelete':
            setArchiveToken((value) => value + 1)
            // Deleting archived sessions cascades into attachments and legacy
            // generations, so those sections must rescan too.
            setAttachmentsToken((value) => value + 1)
            setOldGenToken((value) => value + 1)
            break
          case 'rollback':
          default:
            break
        }
      }
    },
    [],
  )

  const applyTasksStatus = useCallback(
    (next: PluginTasksStatusResult): void => {
      if (!mountedRef.current) return
      const prevPending = previousPendingRef.current
      const nextPending = new Map<string, PluginTaskDomain>()
      for (const task of next.activeTasks) {
        nextPending.set(task.taskId, task.domain)
      }
      for (const task of next.queuedTasks) {
        nextPending.set(task.taskId, task.domain)
      }
      const convergedDomains = new Set<PluginTaskDomain>()
      for (const [taskId, domain] of prevPending) {
        if (!nextPending.has(taskId)) convergedDomains.add(domain)
      }
      previousPendingRef.current = nextPending

      const seenRecent = seenRecentTaskIdsRef.current
      const newlySeenRecent: PluginTaskSnapshot[] = []
      for (const task of next.recentTasks) {
        if (!seenRecent.has(task.taskId)) {
          newlySeenRecent.push(task)
          seenRecent.add(task.taskId)
        }
      }
      if (initializedTasksRef.current) {
        // A task that appears directly in recentTasks (finished between polls)
        // still triggers a section refresh. The first poll only seeds the seen
        // set so pre-existing history does not cause a refresh storm.
        for (const task of newlySeenRecent) {
          convergedDomains.add(task.domain)
        }
      } else {
        initializedTasksRef.current = true
      }
      if (convergedDomains.size > 0) bumpDomains(convergedDomains)

      const newlyFailed = newlySeenRecent.filter(
        (task) =>
          task.phase === 'failed' &&
          !dismissedFailedTaskIdsRef.current.has(task.taskId),
      )
      if (newlyFailed.length > 0 || failedTaskNoticesRef.current.length > 0) {
        // Keep notices stable across polls: refresh error/update fields from
        // recentTasks while preserving dismissed state and insertion order.
        const recentById = new Map(
          next.recentTasks.map((task) => [task.taskId, task]),
        )
        const merged = new Map<string, PluginTaskSnapshot>()
        for (const notice of failedTaskNoticesRef.current) {
          if (!dismissedFailedTaskIdsRef.current.has(notice.taskId)) {
            merged.set(notice.taskId, notice)
          }
        }
        for (const task of newlyFailed) merged.set(task.taskId, task)
        for (const taskId of merged.keys()) {
          const latest = recentById.get(taskId)
          if (latest !== undefined && latest.phase === 'failed') {
            merged.set(taskId, latest)
          }
        }
        const nextNotices = [...merged.values()].filter((task) =>
          recentById.has(task.taskId),
        )
        const previousNotices = failedTaskNoticesRef.current
        const unchanged =
          previousNotices.length === nextNotices.length &&
          previousNotices.every((task, index) => {
            const other = nextNotices[index]
            return (
              other !== undefined &&
              other.taskId === task.taskId &&
              other.error === task.error &&
              other.updatedAt === task.updatedAt
            )
          })
        if (!unchanged) {
          failedTaskNoticesRef.current = nextNotices
          setFailedTaskNotices(nextNotices)
        }
      }
      tasksStatusRef.current = next
      setTasksStatus(next)
    },
    [bumpDomains],
  )

  const refreshAll = useCallback((): void => {
    setUpgradeToken((value) => value + 1)
    setOldGenToken((value) => value + 1)
    setArchiveToken((value) => value + 1)
    setAttachmentsToken((value) => value + 1)
    setSearchToken((value) => value + 1)
    setTasksRefreshToken((value) => value + 1)
    setTaskActionError(null)
  }, [])

  const handleTasksActivity = useCallback((): void => {
    setTasksRefreshToken((value) => value + 1)
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    const handleVisibilityChange = (): void => {
      const nextHidden = document.hidden
      setHidden(nextHidden)
      if (!nextHidden) {
        // Polling stops while the tab is hidden; refresh immediately on return
        // instead of waiting for the next scheduled tick.
        setTasksRefreshToken((value) => value + 1)
      }
    }
    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [])

  // Unified adaptive polling for the background task hub. Idle hubs (no
  // active/queued tasks and no alerts) schedule no timer at all; active work
  // polls at 750ms, falling back to 3s after a fetch error. Failures degrade
  // silently so an unavailable /tasks endpoint never breaks the page.
  useEffect(() => {
    if (hidden) return
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | null = null

    const schedule = (delay: number): void => {
      if (disposed) return
      timer = setTimeout(() => {
        void tick()
      }, delay)
    }

    const tick = async (): Promise<void> => {
      if (disposed) return
      let next: PluginTasksStatusResult
      try {
        next = await getTasks()
      } catch {
        // /tasks is best-effort; keep the last snapshot and back off only if
        // there is active work to keep watching.
        if (disposed) return
        if (tasksNeedPolling(tasksStatusRef.current)) {
          schedule(TASKS_ERROR_BACKOFF_MS)
        }
        return
      }
      if (disposed || !mountedRef.current) return
      applyTasksStatus(next)
      if (tasksNeedPolling(next)) schedule(TASKS_POLL_INTERVAL_MS)
    }

    void tick()
    return () => {
      disposed = true
      if (timer !== null) clearTimeout(timer)
    }
  }, [hidden, tasksRefreshToken, applyTasksStatus])

  const handleCancelHeaderTask = useCallback(
    async (taskId: string): Promise<void> => {
      setTaskActionError(null)
      setCancellingTaskId(taskId)
      try {
        await cancelTask(taskId)
        if (!mountedRef.current) return
        setTasksRefreshToken((value) => value + 1)
      } catch (error) {
        if (!mountedRef.current) return
        setTaskActionError(error)
      } finally {
        if (mountedRef.current) setCancellingTaskId(null)
      }
    },
    [],
  )

  const handleRetryWorker = useCallback(async (): Promise<void> => {
    setTaskActionError(null)
    setRetryingWorker(true)
    try {
      const next = await retryTasksWorker()
      if (!mountedRef.current) return
      applyTasksStatus(next)
      setTasksRefreshToken((value) => value + 1)
    } catch (error) {
      if (!mountedRef.current) return
      setTaskActionError(error)
    } finally {
      if (mountedRef.current) setRetryingWorker(false)
    }
  }, [applyTasksStatus])

  const dismissFailedTask = useCallback((taskId: string): void => {
    dismissedFailedTaskIdsRef.current.add(taskId)
    setFailedTaskNotices((prev) => {
      const next = prev.filter((task) => task.taskId !== taskId)
      failedTaskNoticesRef.current = next
      return next
    })
  }, [])

  const clearFocusedWorkspace = useCallback((): void => {
    setFocusedWorkspace(null)
  }, [setFocusedWorkspace])

  const navigation = useSyncExternalStore(
    useCallback(
      (listener: () => void) =>
        navigationStore?.subscribe(listener) ?? (() => {}),
      [navigationStore],
    ),
    useCallback(
      () => navigationStore?.getSnapshot() ?? null,
      [navigationStore],
    ),
  )

  useEffect(() => {
    if (navigation === null) return
    setTab(navigation.tab)
    setFocusedWorkspace(navigation.workspaceId ?? null)
    // Clear after consuming so the same context-menu request is applied once.
    navigationStore?.clear()
  }, [navigation, navigationStore, setTab, setFocusedWorkspace])

  const safeActiveTab: SessionManagerTab = TAB_KEYS.includes(activeTab)
    ? activeTab
    : 'upgrade'

  useEffect(() => {
    if (safeActiveTab === 'upgrade' || status !== null) return
    let cancelled = false
    void getStatus()
      .then((nextStatus) => {
        if (!cancelled) setStatus(nextStatus)
      })
      .catch(() => {
        // Status badges are best-effort; each section surfaces its own load errors.
      })
    return () => {
      cancelled = true
    }
  }, [safeActiveTab, status])

  const handleUpgradeSettled = useCallback((): void => {
    setOldGenToken((value) => value + 1)
  }, [])

  const tabs: readonly TabItem<SessionManagerTab>[] = useMemo(
    () =>
      TAB_KEYS.map((tab) => ({
        id: tab,
        label: translate(`tabs.${tab}`),
      })),
    [translate],
  )

  const allHeaderTasks = useMemo<PluginTaskSnapshot[]>(
    () =>
      tasksStatus === null
        ? []
        : [...tasksStatus.activeTasks, ...tasksStatus.queuedTasks],
    [tasksStatus],
  )
  const headerAlerts = tasksStatus?.alerts ?? []
  const primaryHeaderTask = allHeaderTasks[0] ?? null
  const remainingHeaderTasks = allHeaderTasks.slice(1)
  const activeAttachmentScanTask = useMemo(
    () =>
      allHeaderTasks.find(
        (task) =>
          task.domain === 'attachments' && task.kind === 'attachments_scan',
      ) ?? null,
    [allHeaderTasks],
  )
  const activeOldGenScanTask = useMemo(
    () =>
      allHeaderTasks.find(
        (task) =>
          task.domain === 'oldGenerations' && task.kind === 'oldgen_scan',
      ) ?? null,
    [allHeaderTasks],
  )

  const searchDbStats = tasksStatus?.searchDbStats ?? null
  const totalFootprintBytes =
    upgradeSummary.totalBytes +
    oldGenReclaimableBytes +
    archiveSummary.totalBytes +
    attachmentReclaimableBytes +
    (searchDbStats?.dbSizeBytes ?? searchSummary.dbSizeBytes)

  const totalReclaimableBytes =
    oldGenReclaimableBytes +
    archiveSummary.reclaimableBytes +
    attachmentReclaimableBytes +
    (searchDbStats?.reclaimableBytes ?? searchSummary.reclaimableBytes)

  const runningTaskLabel = useMemo((): string | null => {
    if (tasksStatus !== null) {
      if (primaryHeaderTask === null) return null
      const headline = taskHeadlineOf(primaryHeaderTask, translate)
      if (allHeaderTasks.length === 1) return headline
      return translate('tasks.summary.running', {
        count: allHeaderTasks.length,
        task: headline,
      })
    }
    return upgradeSummary.runningTask ?? searchSummary.activeTask
  }, [
    tasksStatus,
    primaryHeaderTask,
    allHeaderTasks,
    translate,
    upgradeSummary.runningTask,
    searchSummary.activeTask,
  ])

  const showHeaderTasks =
    headerAlerts.length > 0 ||
    primaryHeaderTask !== null ||
    failedTaskNotices.length > 0 ||
    taskActionError !== null

  const renderHeaderTaskCard = (task: PluginTaskSnapshot): ReactNode => {
    const title = taskTitleOf(task, translate)
    const domainLabel = localizedOr(
      translate,
      `tasks.domain.${task.domain}`,
      task.domain,
    )
    const phaseLabel = localizedOr(
      translate,
      `tasks.phase.${task.phase}`,
      task.phase,
    )
    const stageRaw = task.stage ?? ''
    const stageLabel =
      stageRaw !== ''
        ? localizedOr(translate, `tasks.stage.${stageRaw}`, stageRaw)
        : phaseLabel
    const scope = task.scopeLabel ?? ''
    const detailParts = [stageLabel]
    if (scope !== '' && scope !== stageLabel) detailParts.push(scope)
    const indeterminate =
      task.indeterminate === true ||
      (task.phase === 'running' && task.total <= 0)
    const progressText =
      task.phase === 'queued'
        ? phaseLabel
        : indeterminate
          ? translate('tasks.summary.indeterminate')
          : undefined
    const tab = DOMAIN_TAB[task.domain]
    const showJump = tab !== null && tab !== safeActiveTab
    const terminal =
      task.phase === 'completed' ||
      task.phase === 'cancelled' ||
      task.phase === 'failed'
    const cancelling =
      cancellingTaskId === task.taskId || task.phase === 'cancelling'
    return (
      <TaskCard
        key={task.taskId}
        className="dsm-task-card--compact"
        title={title}
        badge={
          <>
            <Badge variant="outline" className="dsm-task-domain">
              {domainLabel}
            </Badge>
            <Badge
              variant={taskPhaseBadgeVariant(task.phase)}
              dot={taskPhaseDot(task.phase)}
            >
              {phaseLabel}
            </Badge>
          </>
        }
        processed={task.completed}
        total={task.total}
        indeterminate={indeterminate}
        progressText={progressText}
        currentItem={detailParts.join(' · ')}
        status={taskPhaseStatus(task.phase)}
        onCancel={
          task.cancellable && !terminal
            ? () => {
                void handleCancelHeaderTask(task.taskId)
              }
            : undefined
        }
        cancelling={cancelling}
        cancelLabel={translate('search.tasks.cancel')}
        actions={
          showJump && tab !== null ? (
            <Button
              variant="ghost"
              size="sm"
              className="dsm-task-jump"
              onClick={() => {
                setTab(tab)
              }}
            >
              {translate('tasks.jumpToTab')}
            </Button>
          ) : undefined
        }
        progressAriaLabel={title}
        regionAriaLabel={title}
      />
    )
  }

  return (
    <PortalProvider useDocumentPortal={useDocumentPortal}>
      <main
        className={embedded ? 'dsm-page dsm-page--embedded' : 'dsm-page'}
        data-dsm-settings-root={embedded ? '' : undefined}
      >
        <div className="dsm-scroll">
          <div className="dsm-container">
            <header
              className={
                embedded
                  ? 'dsm-page-head dsm-page-head--embedded'
                  : 'dsm-page-head'
              }
            >
              <div className="dsm-page-heading">
                {!embedded ? (
                  <>
                    <h1 className="dsm-page-title">
                      {translate('panel.title')}
                    </h1>
                    <p className="dsm-page-subtitle">
                      {translate('panel.subtitle')}
                    </p>
                  </>
                ) : null}
                <div className="dsm-global-summary dsm-num">
                  <span className="dsm-summary-item">
                    {translate('panel.summary.totalSize', {
                      bytes: formatBytes(totalFootprintBytes),
                    })}
                  </span>
                  <span className="dsm-summary-sep" aria-hidden="true">
                    ·
                  </span>
                  <span className="dsm-summary-item">
                    {translate('panel.summary.reclaimable', {
                      bytes: formatBytes(totalReclaimableBytes),
                    })}
                  </span>
                  <span className="dsm-summary-sep" aria-hidden="true">
                    ·
                  </span>
                  <span className="dsm-summary-item">
                    {runningTaskLabel !== null
                      ? translate('panel.summary.runningTask', {
                          task: runningTaskLabel,
                        })
                      : translate('panel.summary.idleTask')}
                  </span>
                </div>
              </div>
              <div className="dsm-page-actions">
                {status !== null ? (
                  <>
                    <Badge
                      variant={status.backend === 'jsonl' ? 'neutral' : 'warn'}
                      title={translate('status.backend')}
                    >
                      {translate('status.backend')}:{' '}
                      {status.backend === 'jsonl'
                        ? translate('status.backend.jsonl')
                        : translate('status.backend.unsupported')}
                    </Badge>
                    <Badge variant="outline" className="dsm-num">
                      {translate('panel.version', { version: status.version })}
                    </Badge>
                  </>
                ) : null}
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<IconRefresh />}
                  onClick={refreshAll}
                >
                  {translate('panel.refresh')}
                </Button>
              </div>
            </header>

            {showHeaderTasks ? (
              <div className="dsm-page-tasks">
                {headerAlerts.map((alert) => (
                  <Banner
                    key={alert.id}
                    variant={alert.severity === 'error' ? 'error' : 'warn'}
                    title={translate(`tasks.alert.${alert.severity}`)}
                    description={alert.message}
                    actions={
                      alert.retryable === true ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          icon={<IconRefresh />}
                          loading={retryingWorker}
                          onClick={() => {
                            void handleRetryWorker()
                          }}
                        >
                          {translate('tasks.retry')}
                        </Button>
                      ) : undefined
                    }
                  />
                ))}
                {failedTaskNotices.map((task) => {
                  const taskTitle = taskTitleOf(task, translate)
                  const tab = DOMAIN_TAB[task.domain]
                  const errorText =
                    task.error !== undefined &&
                    task.error !== null &&
                    task.error !== ''
                      ? task.error
                      : translate('tasks.failed.unknownError')
                  return (
                    <Banner
                      key={`failed-${task.taskId}`}
                      variant="error"
                      title={translate('tasks.failed.title', {
                        task: taskTitle,
                      })}
                      description={errorText}
                      actions={
                        <>
                          {tab !== null && tab !== safeActiveTab ? (
                            <Button
                              variant="secondary"
                              size="sm"
                              className="dsm-task-jump"
                              onClick={() => {
                                setTab(tab)
                              }}
                            >
                              {translate('tasks.jumpToTab')}
                            </Button>
                          ) : null}
                          <Button
                            variant="ghost"
                            size="sm"
                            className="dsm-task-dismiss"
                            onClick={() => {
                              dismissFailedTask(task.taskId)
                            }}
                          >
                            {translate('tasks.dismiss')}
                          </Button>
                        </>
                      }
                    />
                  )
                })}
                {primaryHeaderTask !== null
                  ? renderHeaderTaskCard(primaryHeaderTask)
                  : null}
                {remainingHeaderTasks.length > 0 ? (
                  <>
                    <button
                      type="button"
                      className="dsm-task-fold"
                      aria-expanded={headerTasksExpanded}
                      onClick={() => {
                        setHeaderTasksExpanded((value) => !value)
                      }}
                    >
                      <span>
                        {headerTasksExpanded
                          ? translate('tasks.fold.less', {
                              count: remainingHeaderTasks.length,
                            })
                          : translate('tasks.fold.more', {
                              count: remainingHeaderTasks.length,
                            })}
                      </span>
                      {headerTasksExpanded ? (
                        <IconChevronUp size={14} />
                      ) : (
                        <IconChevronDown size={14} />
                      )}
                    </button>
                    {headerTasksExpanded ? (
                      <div className="dsm-task-fold-list">
                        {remainingHeaderTasks.map((task) =>
                          renderHeaderTaskCard(task),
                        )}
                      </div>
                    ) : null}
                  </>
                ) : null}
                {taskActionError !== null ? (
                  <Banner
                    variant="error"
                    title={translate('tasks.actionError', {
                      message: errorMessage(taskActionError, translate),
                    })}
                  />
                ) : null}
              </div>
            ) : null}

            {status?.backend === 'unsupported' ? (
              <Banner
                variant="warn"
                title={translate('status.unsupported.title')}
                description={translate('status.unsupported.writeDisabled')}
              />
            ) : null}

            <Tabs
              tabs={tabs}
              activeTab={safeActiveTab}
              onChange={setTab}
              ariaLabel={translate('tabs.label')}
              baseId={baseId}
            />

            <div
              role="tabpanel"
              id={`${baseId}-panel-${safeActiveTab}`}
              aria-labelledby={`${baseId}-tab-${safeActiveTab}`}
            >
              {safeActiveTab === 'upgrade' ? (
                <div className="dsm-stack">
                  <UpgradeSection
                    t={translate}
                    refreshToken={upgradeToken}
                    onStatus={setStatus}
                    onUpgradeSettled={handleUpgradeSettled}
                    notify={notify}
                    onSummaryChange={setUpgradeSummary}
                    onTasksActivity={handleTasksActivity}
                  />
                </div>
              ) : null}
              {safeActiveTab === 'oldGenerations' ? (
                <div className="dsm-stack">
                  <OldGenerationsSection
                    t={translate}
                    refreshToken={oldGenToken}
                    writeDisabled={status?.backend === 'unsupported'}
                    notify={notify}
                    onReclaimableChange={setOldGenReclaimableBytes}
                    onTasksActivity={handleTasksActivity}
                    activeScanTask={activeOldGenScanTask}
                  />
                </div>
              ) : null}
              {safeActiveTab === 'archive' ? (
                <div className="dsm-stack">
                  <ArchiveDeleteSection
                    t={translate}
                    refreshToken={archiveToken}
                    writeDisabled={status?.backend === 'unsupported'}
                    refreshHostSessions={refreshHostSessions}
                    notify={notify}
                    onSummaryChange={setArchiveSummary}
                    onTasksActivity={handleTasksActivity}
                  />
                </div>
              ) : null}
              {safeActiveTab === 'attachments' ? (
                <div className="dsm-stack">
                  <AttachmentsSection
                    t={translate}
                    refreshToken={attachmentsToken}
                    notify={notify}
                    onReclaimableChange={setAttachmentReclaimableBytes}
                    onTasksActivity={handleTasksActivity}
                    activeScanTask={activeAttachmentScanTask}
                  />
                </div>
              ) : null}
              {safeActiveTab === 'search' ? (
                <div className="dsm-stack">
                  <SearchSection
                    t={translate}
                    refreshToken={searchToken}
                    focusedWorkspaceId={focusedWorkspaceId}
                    onClearFocus={clearFocusedWorkspace}
                    openHostSession={openHostSession}
                    notify={notify}
                    onIndexSummaryChange={setSearchSummary}
                    onTasksActivity={handleTasksActivity}
                  />
                </div>
              ) : null}
            </div>
          </div>
        </div>
      </main>
    </PortalProvider>
  )
}

/** Adapter that reads tab state from the host-injected store. */
function StoreBackedSessionManagerPage({
  useStore,
  actions,
  ...rest
}: SessionManagerPageProps & PropsStore<UiStoreHandle>) {
  const activeTab = useStore((state) => state.tab)
  const focusedWorkspaceId = useStore((state) => state.focusedWorkspaceId)
  return (
    <SessionManagerPageView
      {...rest}
      activeTab={activeTab}
      focusedWorkspaceId={focusedWorkspaceId}
      setTab={actions.setTab}
      setFocusedWorkspace={actions.setFocusedWorkspace}
    />
  )
}

/** Standalone fallback used when no host store is injected (tests, previews). */
function LocalBackedSessionManagerPage(props: SessionManagerPageProps) {
  const [state, setState] = useState<SessionManagerUiState>({
    tab: 'upgrade',
    focusedWorkspaceId: null,
  })
  const setTab = useCallback((tab: SessionManagerTab) => {
    setState((prev) => ({ ...prev, tab }))
  }, [])
  const setFocusedWorkspace = useCallback((workspaceId: string | null) => {
    setState((prev) => ({ ...prev, focusedWorkspaceId: workspaceId }))
  }, [])
  return (
    <SessionManagerPageView
      {...props}
      activeTab={state.tab}
      focusedWorkspaceId={state.focusedWorkspaceId}
      setTab={setTab}
      setFocusedWorkspace={setFocusedWorkspace}
    />
  )
}

/**
 * Unified Session Manager page rendered inside the `plugins.bundle.config` slot.
 *
 * Uses the slot-bound store (`dsh.session-manager.tab.v1`) when provided by
 * the host renderer and falls back to local component state in standalone tests.
 */
export function SessionManagerPage(props: SessionManagerPageProps) {
  if (props.useStore !== undefined && props.actions !== undefined) {
    return (
      <StoreBackedSessionManagerPage
        {...props}
        useStore={props.useStore}
        actions={props.actions}
      />
    )
  }
  return <LocalBackedSessionManagerPage {...props} />
}
