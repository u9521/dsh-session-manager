import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  RollbackExecuteResult,
  RollbackInspectResult,
  RollbackScheduleNotice,
  RollbackSubsessionSummary,
} from '../../types.ts'
import {
  executeRollback,
  inspectRollback,
  SessionManagerApiError,
} from '../api.ts'
import { errorMessage } from '../errors.ts'
import { formatBytes, shortId } from '../format.ts'
import {
  toTranslator,
  type SessionManagerTranslate,
  type Translator,
} from '../locale/index.ts'
import { Badge } from '../ui/Badge.tsx'
import { Banner } from '../ui/Banner.tsx'
import { Button } from '../ui/Button.tsx'
import { ConfirmDialog, type ConfirmDangerLevel } from '../ui/ConfirmDialog.tsx'
import { IconRefresh, IconWarningTriangle } from '../ui/Icons.tsx'
import { Modal } from '../ui/Modal.tsx'
import type { DocumentPortalFactory } from '../ui/PortalContext.tsx'
import { SkeletonList } from '../ui/Skeleton.tsx'
import {
  restoreDraftAndReload,
  writeRollbackDraftToStorage,
} from './draft-restore.ts'

export interface RollbackConfirmModalProps {
  /** Session being rolled back in place. */
  sessionId: string
  /** `seq` of the durable user message selected for rollback. */
  cutSeq: number
  /** Optional durable message id used for secondary verification. */
  messageId?: string
  /** Namespace-bound translator; English is used when omitted. */
  t?: Translator | SessionManagerTranslate
  /** Optional host document portal factory when rendered outside PortalProvider. */
  useDocumentPortal?: DocumentPortalFactory
  /** Called to close the modal (ignored while execution is in flight). */
  onClose: () => void
  /** Optional draft-restore override (tests). */
  restoreDraft?: typeof restoreDraftAndReload
  /** Optional draft-writer override (tests). */
  writeDraft?: typeof writeRollbackDraftToStorage
  /** Optional reload override used by the fallback result view (tests). */
  reload?: () => void
}

interface RollbackResultView {
  readonly result: RollbackExecuteResult
  /** Non-null when writing the recalled draft failed. */
  readonly draftError: unknown | null
}

function SessionList({
  items,
  translate,
}: {
  items: readonly RollbackSubsessionSummary[]
  translate: Translator
}) {
  return (
    <ul className="dsm-rollback-list">
      {items.map((item) => {
        const label = item.title ?? shortId(item.sessionId)
        return (
          <li key={item.sessionId} className="dsm-rollback-item">
            <Badge variant="outline">
              {translate(`badge.origin.${item.origin}`)}
            </Badge>
            <span className="dsm-rollback-item-title" title={item.sessionId}>
              {label}
            </span>
            <span className="dsm-rollback-item-meta">
              {shortId(item.sessionId)} · {formatBytes(item.sizeBytes)}
            </span>
          </li>
        )
      })}
    </ul>
  )
}

function ScheduleList({
  items,
  translate,
}: {
  items: readonly RollbackScheduleNotice[]
  translate: Translator
}) {
  return (
    <ul className="dsm-rollback-list">
      {items.map((task) => (
        <li key={task.id} className="dsm-rollback-item">
          <span className="dsm-rollback-item-title">
            {task.title === '' ? shortId(task.id) : task.title}
          </span>
          <Badge variant="neutral">
            {translate(`delete.modal.schedules.status.${task.status}`)}
          </Badge>
          <Badge variant="outline">
            {translate(`delete.modal.schedules.relation.${task.relation}`)}
          </Badge>
        </li>
      ))}
    </ul>
  )
}

/**
 * L1/L2 rollback confirmation dialog backed by {@link ConfirmDialog}.
 *
 * Automatically inspects the rollback scope on open, disables confirmation
 * while hard blockers exist, and renders the recall fallback view when the
 * session was truncated but browser storage could not accept the draft.
 */
export function RollbackConfirmModal({
  sessionId,
  cutSeq,
  messageId,
  t,
  useDocumentPortal,
  onClose,
  restoreDraft = restoreDraftAndReload,
  writeDraft = writeRollbackDraftToStorage,
  reload,
}: RollbackConfirmModalProps) {
  const translate: Translator =
    t === undefined
      ? toTranslator(undefined)
      : (key, params) => t(key as never, params)
  const [preview, setPreview] = useState<RollbackInspectResult | null>(null)
  const [inspecting, setInspecting] = useState(true)
  const [inspectError, setInspectError] = useState<unknown>(null)
  const [executing, setExecuting] = useState(false)
  const [executeError, setExecuteError] = useState<unknown>(null)
  // Host reported that the inspected plan hash no longer matches; execution
  // stays blocked until the user rechecks.
  const [planStale, setPlanStale] = useState(false)
  const [reinspectSeq, setReinspectSeq] = useState(0)
  const [resultView, setResultView] = useState<RollbackResultView | null>(null)

  const mountedRef = useRef(true)
  // Guards against out-of-order inspect responses after rechecks.
  const inspectRequestRef = useRef(0)
  const executingRef = useRef(false)

  const targetKey = `${sessionId}:${cutSeq}:${messageId ?? ''}`

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    executingRef.current = executing
  }, [executing])

  const runInspect = useCallback(async () => {
    const requestId = ++inspectRequestRef.current
    setInspecting(true)
    setInspectError(null)
    setExecuteError(null)
    setPlanStale(false)
    try {
      const result = await inspectRollback({
        sessionId,
        cutSeq,
        ...(messageId === undefined ? {} : { messageId }),
      })
      if (!mountedRef.current || requestId !== inspectRequestRef.current) {
        return
      }
      setPreview(result)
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
  }, [sessionId, cutSeq, messageId])

  useEffect(() => {
    setPreview(null)
    setInspectError(null)
    setExecuteError(null)
    setPlanStale(false)
    setResultView(null)
    setReinspectSeq(0)
    void runInspect()
  }, [runInspect, targetKey])

  const requestClose = (): void => {
    if (executingRef.current) return
    onClose()
  }

  const reinspect = (): void => {
    if (executingRef.current) return
    setReinspectSeq((seq) => seq + 1)
    void runInspect()
  }

  const reloadPage = (): void => {
    if (resultView !== null && resultView.draftError === null) {
      writeDraft(resultView.result.sessionId, resultView.result.recalledText)
    }
    const action =
      reload ??
      ((): void => {
        window.location.reload()
      })
    try {
      action()
    } catch {
      // Navigation failure leaves the selectable fallback text in place.
    }
  }

  const blockersPresent =
    preview !== null &&
    (preview.blockers.length > 0 || preview.canExecute === false)
  const canExecute =
    preview !== null &&
    preview.canExecute &&
    preview.blockers.length === 0 &&
    inspectError === null &&
    !inspecting &&
    !executing &&
    !planStale &&
    resultView === null

  const handleExecute = async (): Promise<void> => {
    if (preview === null || !canExecute || executingRef.current) return
    executingRef.current = true
    setExecuting(true)
    setExecuteError(null)
    setPlanStale(false)
    let result: RollbackExecuteResult
    try {
      result = await executeRollback({
        sessionId,
        cutSeq,
        ...(messageId === undefined ? {} : { messageId }),
        expectedPlanHash: preview.planHash,
      })
    } catch (error) {
      if (!mountedRef.current) return
      executingRef.current = false
      setExecuting(false)
      if (
        error instanceof SessionManagerApiError &&
        error.code === 'rollback_plan_stale'
      ) {
        setPlanStale(true)
      }
      setExecuteError(error)
      return
    }
    if (!mountedRef.current) return

    const warnings = result.warnings ?? []
    if (warnings.length > 0) {
      // Reloading immediately would hide execution warnings; show the result
      // view (and keep the draft-restore fallback if storage failed).
      const written = writeDraft(result.sessionId, result.recalledText)
      executingRef.current = false
      setExecuting(false)
      setResultView({
        result,
        draftError: written.ok ? null : written.error,
      })
      return
    }

    const restored =
      reload === undefined
        ? restoreDraft(result.sessionId, result.recalledText)
        : restoreDraft(result.sessionId, result.recalledText, { reload })
    if (restored.ok) {
      // Reload was invoked synchronously; keep the busy state until unload.
      return
    }
    executingRef.current = false
    setExecuting(false)
    setResultView({ result, draftError: restored.error })
  }

  if (resultView !== null) {
    const draftFailed = resultView.draftError !== null
    const warnings = resultView.result.warnings ?? []
    const resultTitle = draftFailed
      ? translate('rollback.modal.fallbackTitle')
      : translate('rollback.modal.warningsTitle')
    return (
      <Modal
        open
        onClose={() => {}}
        title={resultTitle}
        closeLabel={translate('panel.closeDialog')}
        dismissible={false}
        maxWidth={560}
        useDocumentPortal={useDocumentPortal}
        footer={
          <Button variant="primary" size="md" onClick={reloadPage}>
            {translate('rollback.modal.reloadNow')}
          </Button>
        }
      >
        {draftFailed ? (
          <p className="dsm-modal-desc">
            {translate('rollback.modal.fallbackHint')}
          </p>
        ) : null}
        {warnings.length > 0 ? (
          <section
            className="dsm-delete-section"
            aria-label={translate('rollback.modal.warningsTitle')}
          >
            {draftFailed ? (
              <h3 className="dsm-delete-section-title">
                {translate('rollback.modal.warningsTitle')}
              </h3>
            ) : null}
            <ul className="dsm-rollback-list">
              {warnings.map((warning, index) => (
                <li key={`${index}-${warning}`} className="dsm-rollback-item">
                  <span className="dsm-rollback-item-title">{warning}</span>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        <label className="dsm-rollback-fallback-field">
          <span className="dsm-delete-section-title">
            {translate('rollback.modal.messageLabel')}
          </span>
          <textarea
            className="dsm-rollback-fallback-text"
            readOnly
            rows={6}
            value={resultView.result.recalledText}
          />
        </label>
      </Modal>
    )
  }

  const level: ConfirmDangerLevel = preview?.confirmationLevel ?? 'L2'
  const dialogTitle = preview?.isFirstUserMessageReset
    ? translate('rollback.modal.titleFirstReset')
    : translate('rollback.modal.title')
  const dialogDescription =
    preview === null
      ? undefined
      : translate('rollback.modal.subtitle', {
          title: preview.sessionTitle === '' ? sessionId : preview.sessionTitle,
        })
  const confirmLabel = executing
    ? translate('rollback.modal.confirming')
    : translate('rollback.modal.confirm')

  const executeErrorTitle = planStale
    ? translate('rollback.modal.planStaleError')
    : translate('rollback.modal.executeError', {
        message:
          executeError === null ? '' : errorMessage(executeError, translate),
      })

  return (
    <ConfirmDialog
      level={level}
      open
      title={dialogTitle}
      description={dialogDescription}
      irreversibleText={translate('rollback.modal.irreversible')}
      cancelLabel={translate('rollback.modal.cancel')}
      confirmLabel={confirmLabel}
      countdownSeconds={5}
      // A different target, recheck, or plan hash re-arms the L1 countdown.
      countdownResetKey={`${targetKey}:${reinspectSeq}:${preview?.planHash ?? ''}`}
      confirmDisabled={!canExecute}
      busy={executing}
      closeLabel={translate('panel.closeDialog')}
      onCancel={requestClose}
      onConfirm={() => {
        void handleExecute()
      }}
      extraFooterActions={
        preview !== null &&
        inspectError === null &&
        executeError === null &&
        !blockersPresent ? (
          <Button
            variant="ghost"
            size="sm"
            icon={<IconRefresh />}
            onClick={reinspect}
            disabled={inspecting || executing}
          >
            {translate('rollback.modal.recheck')}
          </Button>
        ) : undefined
      }
      maxWidth={560}
      useDocumentPortal={useDocumentPortal}
    >
      {executeError !== null ? (
        <Banner
          variant="error"
          title={executeErrorTitle}
          actions={
            <Button
              variant="secondary"
              size="sm"
              icon={<IconRefresh />}
              onClick={reinspect}
              disabled={executing}
            >
              {translate('rollback.modal.recheck')}
            </Button>
          }
        />
      ) : null}

      {preview === null && inspecting ? (
        <>
          <p className="dsm-rollback-loading">
            {translate('rollback.modal.loading')}
          </p>
          <SkeletonList
            rows={3}
            variant="secondary"
            ariaLabel={translate('rollback.modal.loading')}
          />
        </>
      ) : null}

      {inspectError !== null ? (
        <Banner
          variant="error"
          title={translate('rollback.modal.loadError', {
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
              {translate('rollback.modal.recheck')}
            </Button>
          }
        />
      ) : null}

      {preview !== null && inspectError === null ? (
        <>
          {blockersPresent ? (
            <section
              className="dsm-blocker-box"
              aria-label={translate('rollback.modal.blockersTitle')}
            >
              <div className="dsm-blocker-header">
                <span className="dsm-blocker-title">
                  {translate('rollback.modal.blockersTitle')}
                </span>
                {executeError === null ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    icon={<IconRefresh />}
                    onClick={reinspect}
                    disabled={inspecting || executing}
                  >
                    {translate('rollback.modal.recheck')}
                  </Button>
                ) : null}
              </div>
              <p className="dsm-blocker-body">
                {translate('rollback.modal.blockersHint')}
              </p>
              <ul className="dsm-blocker-list">
                {preview.blockers.map((blocker, index) => (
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
              {preview.blockers.some(
                (blocker) => blocker.kind === 'untracked_live_session',
              ) ? (
                <p className="dsm-blocker-body">
                  {translate('rollback.modal.untrackedHint')}
                </p>
              ) : null}
            </section>
          ) : null}

          <section
            className="dsm-delete-section"
            aria-label={translate('rollback.modal.messageLabel')}
          >
            <h3 className="dsm-delete-section-title">
              {translate('rollback.modal.messageLabel')}
            </h3>
            <div
              className="dsm-rollback-preview"
              data-empty={
                preview.messagePreview.trim() === '' ? 'true' : 'false'
              }
            >
              {preview.messagePreview.trim() === ''
                ? translate('rollback.modal.emptyText')
                : preview.messagePreview}
            </div>
          </section>

          <p className="dsm-rollback-stats">
            {translate('rollback.modal.statsSummary', {
              turns: preview.removedTurns,
              messages: preview.removedMessages,
              events: preview.removedEvents,
            })}
          </p>

          {preview.isFirstUserMessageReset ? (
            <Banner
              variant="warn"
              title={translate('rollback.modal.firstResetNotice')}
            />
          ) : null}

          {preview.rewritesInheritedPrefix ? (
            <Banner
              variant="info"
              title={translate('rollback.modal.inheritedNotice')}
            />
          ) : null}

          {preview.requiresUpgradeToV4 ? (
            <Banner
              variant="info"
              title={translate('rollback.modal.upgradeNotice')}
            />
          ) : null}

          {preview.hasNonTextAttachments ? (
            <Banner
              variant="warn"
              title={translate('rollback.modal.attachmentsNotice')}
            />
          ) : null}

          <Banner
            variant="warn"
            title={translate('rollback.modal.workspaceFilesWarning')}
          />

          {preview.deletedSubagents.length > 0 ? (
            <section
              className="dsm-delete-section"
              aria-label={translate('rollback.modal.deletedSubagentsTitle', {
                count: preview.deletedSubagents.length,
              })}
            >
              <h3 className="dsm-delete-section-title">
                {translate('rollback.modal.deletedSubagentsTitle', {
                  count: preview.deletedSubagents.length,
                })}
              </h3>
              <SessionList
                items={preview.deletedSubagents}
                translate={translate}
              />
            </section>
          ) : null}

          {preview.deletedSideSessions.length > 0 ? (
            <section
              className="dsm-delete-section"
              aria-label={translate('rollback.modal.deletedSideTitle', {
                count: preview.deletedSideSessions.length,
              })}
            >
              <h3 className="dsm-delete-section-title">
                {translate('rollback.modal.deletedSideTitle', {
                  count: preview.deletedSideSessions.length,
                })}
              </h3>
              <SessionList
                items={preview.deletedSideSessions}
                translate={translate}
              />
            </section>
          ) : null}

          {preview.preservedSubagents.length > 0 ? (
            <section
              className="dsm-delete-section"
              aria-label={translate('rollback.modal.preservedSubagentsTitle', {
                count: preview.preservedSubagents.length,
              })}
            >
              <h3 className="dsm-delete-section-title">
                {translate('rollback.modal.preservedSubagentsTitle', {
                  count: preview.preservedSubagents.length,
                })}
              </h3>
              <p className="dsm-delete-section-body">
                {translate('rollback.modal.preservedSubagentsHint')}
              </p>
              <SessionList
                items={preview.preservedSubagents}
                translate={translate}
              />
            </section>
          ) : null}

          {preview.preservedDerivedSessions.length > 0 ? (
            <section
              className="dsm-delete-section"
              aria-label={translate('rollback.modal.preservedDerivedTitle', {
                count: preview.preservedDerivedSessions.length,
              })}
            >
              <h3 className="dsm-delete-section-title">
                {translate('rollback.modal.preservedDerivedTitle', {
                  count: preview.preservedDerivedSessions.length,
                })}
              </h3>
              <SessionList
                items={preview.preservedDerivedSessions}
                translate={translate}
              />
            </section>
          ) : null}

          {preview.activeSchedules.length > 0 ? (
            <section
              className="dsm-delete-section"
              aria-label={translate('rollback.modal.schedulesTitle', {
                count: preview.activeSchedules.length,
              })}
            >
              <h3 className="dsm-delete-section-title">
                {translate('rollback.modal.schedulesTitle', {
                  count: preview.activeSchedules.length,
                })}
              </h3>
              <p className="dsm-delete-section-body">
                {translate('rollback.modal.schedulesHint')}
              </p>
              <ScheduleList
                items={preview.activeSchedules}
                translate={translate}
              />
            </section>
          ) : null}

          {level === 'L2' ? (
            <div className="dsm-irreversible-strip" role="note">
              <span className="dsm-irreversible-icon" aria-hidden="true">
                <IconWarningTriangle />
              </span>
              <span>{translate('rollback.modal.irreversible')}</span>
            </div>
          ) : null}
        </>
      ) : null}
    </ConfirmDialog>
  )
}

export const rollbackModalStyles = `
.dsm-rollback-loading {
  margin: 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-rollback-preview {
  margin: 0;
  padding: 10px 12px;
  max-height: clamp(96px, 20vh, 180px);
  overflow-y: auto;
  overscroll-behavior: contain;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 13px;
  line-height: 20px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}

.dsm-rollback-preview[data-empty='true'] {
  color: var(--dsw-alias-label-tertiary);
  font-style: italic;
}

.dsm-rollback-stats {
  margin: 0;
  font-size: 13px;
  line-height: 20px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary);
}

.dsm-rollback-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: clamp(120px, 22vh, 200px);
  margin: 0;
  padding: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  list-style: none;
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}

.dsm-rollback-item {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 8px;
  padding: 6px 8px;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-1);
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-rollback-item-title {
  flex: 1 1 140px;
  min-width: 0;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}

.dsm-rollback-item-meta {
  font-size: 12px;
  line-height: 18px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-tertiary);
  overflow-wrap: anywhere;
}

.dsm-rollback-fallback-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.dsm-rollback-fallback-text {
  box-sizing: border-box;
  width: 100%;
  min-height: 120px;
  max-height: 40vh;
  padding: 8px 10px;
  border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 13px;
  line-height: 20px;
  resize: vertical;
}

.dsm-rollback-fallback-text:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}
`
