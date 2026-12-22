import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  DeleteExecuteRequest,
  DeleteExecuteResult,
  DeleteInspectResult,
  DeleteScheduleBlocker,
  RewindDecision,
} from '../../types.ts'
import { executeDelete, inspectDelete } from '../api.ts'
import { errorMessage } from '../errors.ts'
import { formatBytes, shortId } from '../format.ts'
import { toTranslator, type Translator } from '../locale/index.ts'
import { Badge } from '../ui/Badge.tsx'
import { Banner } from '../ui/Banner.tsx'
import { Button } from '../ui/Button.tsx'
import { Checkbox } from '../ui/Checkbox.tsx'
import { ConfirmDialog, type ConfirmDangerLevel } from '../ui/ConfirmDialog.tsx'
import { IconRefresh } from '../ui/Icons.tsx'
import type { DocumentPortalFactory } from '../ui/PortalContext.tsx'
import { SkeletonList } from '../ui/Skeleton.tsx'

export interface DeleteConfirmModalProps {
  /** One or more archived session ids to inspect and permanently delete. */
  sessionIds: readonly string[]
  /** Optional display title hint shown while the initial inspect request runs. */
  titleHint?: string
  /** Namespace-bound translator; English is used when omitted. */
  t?: Translator
  /** Optional host document portal factory when rendered outside PortalProvider. */
  useDocumentPortal?: DocumentPortalFactory
  /** Called to close the modal (ignored while execution is in flight). */
  onClose: () => void
  /** Called once permanent deletion succeeds (before closing). */
  onDeleted?: (result: DeleteExecuteResult) => void
  /** Best-effort host session list refresh after deletion succeeds. */
  refreshHostSessions?: () => Promise<void>
  /** Wakes the page header unified background task center. */
  onTasksActivity?: () => void
}

/**
 * Shared L1/L2 archive deletion dialog backed by {@link ConfirmDialog}.
 *
 * Automatically classifies single-target deletions with zero cascade/deps as
 * **L2** (standard confirmation with safety boundary) and batch or
 * cascade/dependency deletions as **L1** (cascade inventory + irreversible strip
 * + 5-second countdown that resets when scope or dependencies change).
 */
export function DeleteConfirmModal({
  sessionIds,
  titleHint,
  t,
  useDocumentPortal,
  onClose,
  onDeleted,
  refreshHostSessions,
  onTasksActivity,
}: DeleteConfirmModalProps) {
  const translate = t ?? toTranslator(undefined)
  const [inspect, setInspect] = useState<DeleteInspectResult | null>(null)
  const [inspecting, setInspecting] = useState(true)
  const [inspectError, setInspectError] = useState<unknown>(null)
  const [executing, setExecuting] = useState(false)
  const [executeError, setExecuteError] = useState<unknown>(null)
  const [rewindDecisions, setRewindDecisions] = useState<
    Record<string, RewindDecision>
  >({})
  const [scheduleChecked, setScheduleChecked] = useState<Set<string>>(
    () => new Set(),
  )
  const [reinspectSeq, setReinspectSeq] = useState(0)
  // Bumped whenever the user changes a rewind or schedule decision so the L1
  // countdown restarts for the newly computed deletion scope.
  const [scopeRevision, setScopeRevision] = useState(0)

  const mountedRef = useRef(true)
  const inspectRequestRef = useRef(0)
  const executingRef = useRef(false)
  const onTasksActivityRef = useRef(onTasksActivity)
  onTasksActivityRef.current = onTasksActivity
  const sessionKey = sessionIds.join('\u0000')

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    executingRef.current = executing
  }, [executing])

  const runInspect = useCallback(
    async (deleteRewindIds: readonly string[], preserveChoices = false) => {
      const requestId = ++inspectRequestRef.current
      setInspecting(true)
      setInspectError(null)
      try {
        const result = await inspectDelete({
          sessionIds: [...sessionIds],
          ...(deleteRewindIds.length > 0
            ? { deleteRewindIds: [...deleteRewindIds] }
            : {}),
        })
        // Drop stale responses from superseded inspections (rapid rewind
        // toggles or repeated reinspect clicks).
        if (!mountedRef.current || requestId !== inspectRequestRef.current) {
          return
        }
        setInspect(result)
        setRewindDecisions((prev) => {
          const next: Record<string, RewindDecision> = {}
          for (const blocker of result.rewindBlockers) {
            const existing = prev[blocker.sessionId]
            if (existing !== undefined) next[blocker.sessionId] = existing
          }
          return next
        })
        setScheduleChecked((prev) => {
          const available = new Set(
            result.scheduleBlockers.map((task) => task.id),
          )
          const next = new Set<string>()
          for (const id of prev) {
            if (available.has(id)) next.add(id)
          }
          if (!preserveChoices) {
            // Required schedules default to checked only on the initial
            // inspection; a manual reinspect keeps the user's explicit choices.
            for (const task of result.scheduleBlockers) {
              if (task.required) next.add(task.id)
            }
          }
          return next
        })
      } catch (error) {
        if (!mountedRef.current || requestId !== inspectRequestRef.current) {
          return
        }
        setInspectError(error)
      } finally {
        if (mountedRef.current && requestId === inspectRequestRef.current) {
          setInspecting(false)
        }
      }
    },
    [sessionKey],
  )

  useEffect(() => {
    setInspect(null)
    setInspectError(null)
    setExecuteError(null)
    setRewindDecisions({})
    setScheduleChecked(new Set())
    setReinspectSeq(0)
    setScopeRevision(0)
    void runInspect([], false)
  }, [runInspect])

  const rewindBlockers = inspect?.rewindBlockers ?? []
  const scheduleBlockers = inspect?.scheduleBlockers ?? []
  const activeBlockers = inspect?.activeBlockers ?? []
  const targets = inspect?.targets ?? []
  const cascade = inspect?.cascade ?? []
  const idleLive = inspect?.idleLiveSessions ?? []

  const currentDeleteRewindIds = useMemo(
    () =>
      rewindBlockers
        .filter((blocker) => rewindDecisions[blocker.sessionId] === 'delete')
        .map((blocker) => blocker.sessionId),
    [rewindBlockers, rewindDecisions],
  )

  const requiredSchedules = useMemo(
    () => scheduleBlockers.filter((task) => task.required),
    [scheduleBlockers],
  )
  const optionalSchedules = useMemo(
    () => scheduleBlockers.filter((task) => !task.required),
    [scheduleBlockers],
  )

  const rewindIncomplete = rewindBlockers.some(
    (blocker) => rewindDecisions[blocker.sessionId] === undefined,
  )
  const requiredUnchecked = requiredSchedules.filter(
    (task) => !scheduleChecked.has(task.id),
  )

  const blockersPresent =
    inspect !== null &&
    (activeBlockers.length > 0 || !inspect.summary.canExecute)
  const previewReady = inspect !== null && !inspecting && inspectError === null
  const canExecute =
    inspect !== null &&
    previewReady &&
    !executing &&
    !blockersPresent &&
    !rewindIncomplete &&
    requiredUnchecked.length === 0

  const hasCascadeOrDeps =
    inspect !== null &&
    (cascade.length > 0 ||
      rewindBlockers.length > 0 ||
      scheduleBlockers.length > 0 ||
      inspect.summary.cascadeSubagentCount > 0 ||
      inspect.summary.cascadeSideCount > 0 ||
      inspect.summary.includedRewindCount > 0)

  const isL1 = sessionIds.length > 1 || hasCascadeOrDeps
  const level: ConfirmDangerLevel = isL1 ? 'L1' : 'L2'

  const requestClose = (): void => {
    if (executingRef.current) return
    onClose()
  }

  const reinspect = (): void => {
    if (executingRef.current) return
    setReinspectSeq((seq) => seq + 1)
    void runInspect(currentDeleteRewindIds, true)
  }

  const chooseRewind = (sessionId: string, decision: RewindDecision): void => {
    if (executingRef.current) return
    const nextDecisions: Record<string, RewindDecision> = {
      ...rewindDecisions,
      [sessionId]: decision,
    }
    setRewindDecisions(nextDecisions)
    setScopeRevision((rev) => rev + 1)
    const nextDeleteIds = rewindBlockers
      .filter((blocker) => nextDecisions[blocker.sessionId] === 'delete')
      .map((blocker) => blocker.sessionId)
    void runInspect(nextDeleteIds, true)
  }

  const toggleSchedule = (scheduleId: string, checked: boolean): void => {
    setScheduleChecked((prev) => {
      const next = new Set(prev)
      if (checked) next.add(scheduleId)
      else next.delete(scheduleId)
      return next
    })
    setScopeRevision((rev) => rev + 1)
  }

  const handleExecute = async (): Promise<void> => {
    if (!canExecute || inspect === null || executingRef.current) return
    executingRef.current = true
    setExecuting(true)
    setExecuteError(null)
    const rewindPayload: Record<string, RewindDecision> = {}
    for (const blocker of inspect.rewindBlockers) {
      const decision = rewindDecisions[blocker.sessionId]
      if (decision !== undefined) rewindPayload[blocker.sessionId] = decision
    }
    const deleteScheduleIds = inspect.scheduleBlockers
      .filter((task) => scheduleChecked.has(task.id))
      .map((task) => task.id)
    const body: DeleteExecuteRequest = {
      sessionIds: [...sessionIds],
      ...(inspect.rewindBlockers.length > 0
        ? { rewindDecisions: rewindPayload }
        : {}),
      ...(inspect.scheduleBlockers.length > 0 ? { deleteScheduleIds } : {}),
    }
    let result: DeleteExecuteResult
    onTasksActivityRef.current?.()
    try {
      result = await executeDelete(body)
    } catch (error) {
      onTasksActivityRef.current?.()
      if (!mountedRef.current) return
      executingRef.current = false
      setExecuteError(error)
      setExecuting(false)
      return
    }
    onTasksActivityRef.current?.()
    if (!mountedRef.current) return
    try {
      await refreshHostSessions?.()
    } catch {
      // Host refresh is best-effort; deletion already succeeded.
    }
    if (!mountedRef.current) return
    onDeleted?.(result)
    onClose()
  }

  const targetCount = inspect?.summary.totalDeleteCount ?? sessionIds.length
  const totalBytes = inspect?.summary.totalBytes ?? 0

  const dialogTitle =
    level === 'L1'
      ? translate('deleteModal.l1.title', { count: targetCount })
      : translate('deleteModal.l2.title')

  const dialogDescription =
    inspect !== null
      ? `${translate('delete.modal.facts.totalDelete')}: ${inspect.summary.totalDeleteCount} · ${translate('delete.modal.facts.reclaimable')}: ${formatBytes(totalBytes)}`
      : titleHint !== undefined && titleHint !== ''
        ? translate('delete.modal.targetHint', { title: titleHint })
        : translate('delete.modal.inspecting')

  const confirmLabel = executing
    ? translate('delete.modal.deleting')
    : level === 'L1'
      ? translate('deleteModal.l1.confirmAction', { count: targetCount })
      : translate('deleteModal.l2.confirmAction')

  const renderSchedule = (task: DeleteScheduleBlocker) => {
    const checked = scheduleChecked.has(task.id)
    return (
      <li
        key={task.id}
        className="dsm-schedule-card"
        data-checked={checked ? 'true' : 'false'}
        data-required={task.required ? 'true' : 'false'}
      >
        <label className="dsm-schedule-label">
          <Checkbox
            checked={checked}
            disabled={executing}
            ariaLabel={translate('delete.modal.schedules.checkbox', {
              title: task.title,
            })}
            onChange={(nextChecked) => {
              toggleSchedule(task.id, nextChecked)
            }}
          />
          <span className="dsm-schedule-main">
            <span className="dsm-schedule-title" title={task.title}>
              {task.title}
            </span>
            <span className="dsm-schedule-meta">
              <Badge variant="neutral">
                {translate(`delete.modal.schedules.status.${task.status}`)}
              </Badge>
              <Badge variant="outline">
                {translate(`delete.modal.schedules.relation.${task.relation}`)}
              </Badge>
              <Badge variant={task.required ? 'warn' : 'neutral'}>
                {task.required
                  ? translate('delete.modal.schedules.required')
                  : translate('delete.modal.schedules.optional')}
              </Badge>
            </span>
          </span>
        </label>
      </li>
    )
  }

  return (
    <ConfirmDialog
      level={level}
      open
      title={dialogTitle}
      description={dialogDescription}
      irreversibleText={
        level === 'L1' ? translate('deleteModal.l1.irreversible') : undefined
      }
      cancelLabel={translate('deleteModal.cancelLabel')}
      confirmLabel={confirmLabel}
      countdownLabel={(seconds) =>
        translate('deleteModal.l1.countdown', { seconds })
      }
      countdownReadyAnnouncement={translate('deleteModal.l1.countdownReady')}
      countdownSeconds={5}
      // Scope, reinspection, or decision changes must re-arm the countdown so
      // the user cannot confirm a scope they have not seen for five seconds.
      countdownResetKey={`${sessionKey}:${reinspectSeq}:${scopeRevision}`}
      confirmDisabled={!canExecute}
      busy={executing}
      closeLabel={translate('panel.closeDialog')}
      onCancel={requestClose}
      onConfirm={() => {
        void handleExecute()
      }}
      maxWidth={560}
      useDocumentPortal={useDocumentPortal}
    >
      {executeError ? (
        <Banner
          variant="error"
          title={translate('delete.modal.executeError', {
            message: errorMessage(executeError, translate),
          })}
          actions={
            <Button
              variant="secondary"
              size="sm"
              icon={<IconRefresh />}
              onClick={reinspect}
              disabled={executing}
            >
              {translate('deleteModal.reinspect')}
            </Button>
          }
        />
      ) : null}

      {inspect === null && inspecting ? (
        <SkeletonList
          rows={3}
          variant="secondary"
          ariaLabel={translate('delete.modal.inspecting')}
        />
      ) : null}

      {inspectError ? (
        <Banner
          variant="error"
          title={translate('delete.modal.inspectError', {
            message: errorMessage(inspectError, translate),
          })}
          actions={
            <Button
              variant="secondary"
              size="sm"
              icon={<IconRefresh />}
              onClick={reinspect}
              disabled={executing}
            >
              {translate('deleteModal.reinspect')}
            </Button>
          }
        />
      ) : null}

      {inspect !== null && inspectError === null ? (
        <>
          {blockersPresent ? (
            <section
              className="dsm-blocker-box"
              aria-label={translate('delete.modal.blockers.title')}
            >
              <div className="dsm-blocker-header">
                <span className="dsm-blocker-title">
                  {translate('delete.modal.blockers.title')}
                </span>
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<IconRefresh />}
                  onClick={reinspect}
                  disabled={inspecting || executing}
                >
                  {translate('deleteModal.reinspect')}
                </Button>
              </div>
              <p className="dsm-blocker-body">
                {translate('delete.modal.blockers.body')}
              </p>
              <ul className="dsm-blocker-list">
                {activeBlockers.map((blocker, index) => (
                  <li
                    key={`${blocker.sessionId}-${blocker.kind}-${index}`}
                    className="dsm-blocker-item"
                  >
                    <span className="dsm-blocker-session">
                      {blocker.sessionTitle ?? shortId(blocker.sessionId)}
                    </span>
                    <Badge variant="danger">
                      {translate(`delete.modal.blocker.kind.${blocker.kind}`)}
                    </Badge>
                    <span className="dsm-blocker-detail">{blocker.detail}</span>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {level === 'L2' && !blockersPresent ? (
            <>
              <Banner
                variant="info"
                title={translate('deleteModal.l2.safeBoundary')}
              />
              {idleLive.length > 0 ? (
                <p className="dsm-delete-section-body">
                  {translate('delete.modal.idleHint', {
                    count: idleLive.length,
                  })}
                </p>
              ) : null}
            </>
          ) : null}

          {level === 'L1' ? (
            <>
              <div
                className="dsm-cascade-box"
                aria-label={translate('delete.modal.cascade.title')}
              >
                <div className="dsm-cascade-head">
                  <span className="dsm-cascade-heading">
                    {translate('delete.modal.cascade.title')}
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    icon={<IconRefresh />}
                    onClick={reinspect}
                    disabled={inspecting || executing}
                  >
                    {translate('deleteModal.reinspect')}
                  </Button>
                </div>

                <ul className="dsm-cascade-list">
                  {targets.map((target) => {
                    const label = target.title ?? shortId(target.sessionId)
                    return (
                      <li key={target.sessionId} className="dsm-cascade-item">
                        <span className="dsm-cascade-title" title={label}>
                          {label}
                        </span>
                        {target.missingOnDisk ? (
                          <Badge variant="neutral">
                            {translate('archive.badge.missing')}
                          </Badge>
                        ) : target.live ? (
                          <Badge variant="info">
                            {translate('archive.badge.live')}
                          </Badge>
                        ) : null}
                        <span
                          className="dsm-cascade-meta"
                          title={target.sessionId}
                        >
                          {shortId(target.sessionId)} ·{' '}
                          {formatBytes(target.sizeBytes)}
                        </span>
                      </li>
                    )
                  })}

                  {cascade.map((item) => {
                    const label = item.title ?? shortId(item.sessionId)
                    return (
                      <li key={item.sessionId} className="dsm-cascade-item">
                        <Badge variant="outline">
                          {translate(`badge.origin.${item.origin}`)}
                        </Badge>
                        <span className="dsm-cascade-title" title={label}>
                          {label}
                        </span>
                        <span
                          className="dsm-cascade-meta"
                          title={item.sessionId}
                        >
                          {shortId(item.sessionId)} ·{' '}
                          {formatBytes(item.sizeBytes)}
                        </span>
                      </li>
                    )
                  })}
                </ul>

                {idleLive.length > 0 ? (
                  <p className="dsm-delete-section-body">
                    {translate('delete.modal.idleHint', {
                      count: idleLive.length,
                    })}
                  </p>
                ) : null}
              </div>

              {rewindBlockers.length > 0 ? (
                <section
                  className="dsm-delete-section"
                  aria-label={translate('delete.modal.rewind.title')}
                >
                  <h3 className="dsm-delete-section-title">
                    {translate('delete.modal.rewind.title')}
                  </h3>
                  <p className="dsm-delete-section-body">
                    {translate('delete.modal.rewind.body')}
                  </p>
                  <ul className="dsm-rewind-list">
                    {rewindBlockers.map((blocker) => {
                      const label = blocker.title ?? shortId(blocker.sessionId)
                      const decision = rewindDecisions[blocker.sessionId]
                      const radioName = `dsm-rewind-${blocker.sessionId}`
                      return (
                        <li
                          key={blocker.sessionId}
                          className="dsm-rewind-card"
                          data-decided={
                            decision !== undefined ? 'true' : 'false'
                          }
                        >
                          <div className="dsm-rewind-head">
                            <span className="dsm-rewind-title" title={label}>
                              {label}
                            </span>
                            <span className="dsm-cascade-meta">
                              {formatBytes(blocker.sizeBytes)}
                            </span>
                          </div>
                          <div className="dsm-rewind-options">
                            <label
                              className="dsm-radio-option"
                              data-checked={
                                decision === 'keep' ? 'true' : 'false'
                              }
                            >
                              <input
                                type="radio"
                                name={radioName}
                                checked={decision === 'keep'}
                                disabled={executing}
                                aria-label={translate(
                                  'delete.modal.rewind.keep',
                                )}
                                onChange={() => {
                                  chooseRewind(blocker.sessionId, 'keep')
                                }}
                              />
                              <span className="dsm-radio-text">
                                <span className="dsm-radio-label">
                                  {translate('delete.modal.rewind.keep')}
                                </span>
                                <span className="dsm-radio-hint">
                                  {translate('delete.modal.rewind.keepHint')}
                                </span>
                              </span>
                            </label>
                            <label
                              className="dsm-radio-option"
                              data-checked={
                                decision === 'delete' ? 'true' : 'false'
                              }
                            >
                              <input
                                type="radio"
                                name={radioName}
                                checked={decision === 'delete'}
                                disabled={executing}
                                aria-label={translate(
                                  'delete.modal.rewind.delete',
                                )}
                                onChange={() => {
                                  chooseRewind(blocker.sessionId, 'delete')
                                }}
                              />
                              <span className="dsm-radio-text">
                                <span className="dsm-radio-label">
                                  {translate('delete.modal.rewind.delete')}
                                </span>
                                <span className="dsm-radio-hint">
                                  {translate('delete.modal.rewind.deleteHint', {
                                    count: blocker.cascadeCount,
                                    bytes: formatBytes(blocker.cascadeBytes),
                                  })}
                                </span>
                              </span>
                            </label>
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                  {rewindIncomplete ? (
                    <div className="dsm-inline-warning" role="status">
                      {translate('delete.modal.rewindIncomplete')}
                    </div>
                  ) : null}
                </section>
              ) : null}

              {scheduleBlockers.length > 0 ? (
                <section
                  className="dsm-delete-section"
                  aria-label={translate('delete.modal.schedules.title')}
                >
                  <h3 className="dsm-delete-section-title">
                    {translate('delete.modal.schedules.title')}
                  </h3>
                  <p className="dsm-delete-section-body">
                    {translate('delete.modal.schedules.body')}
                  </p>
                  {requiredSchedules.length > 0 ? (
                    <div className="dsm-schedule-group">
                      <div className="dsm-schedule-group-title">
                        {translate('delete.modal.schedules.requiredGroup')}
                      </div>
                      <ul className="dsm-schedule-list">
                        {requiredSchedules.map(renderSchedule)}
                      </ul>
                    </div>
                  ) : null}
                  {optionalSchedules.length > 0 ? (
                    <div className="dsm-schedule-group">
                      <div className="dsm-schedule-group-title">
                        {translate('delete.modal.schedules.optionalGroup')}
                      </div>
                      <ul className="dsm-schedule-list">
                        {optionalSchedules.map(renderSchedule)}
                      </ul>
                    </div>
                  ) : null}
                  {requiredUnchecked.length > 0 ? (
                    <div className="dsm-inline-warning" role="status">
                      {translate(
                        'delete.modal.schedules.requiredSchedulesIncomplete',
                      )}
                    </div>
                  ) : null}
                </section>
              ) : null}
            </>
          ) : null}
        </>
      ) : null}
    </ConfirmDialog>
  )
}
