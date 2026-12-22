import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Button } from './Button.tsx'
import { IconWarningTriangle } from './Icons.tsx'
import { Modal } from './Modal.tsx'
import type { DocumentPortalFactory } from './PortalContext.tsx'

export type ConfirmDangerLevel = 'L1' | 'L2'

export interface ConfirmDialogProps {
  /** L1 adds a countdown, warning icon, and irreversible strip; L2 confirms immediately. */
  level: ConfirmDangerLevel
  open: boolean
  title: ReactNode
  description?: ReactNode
  children?: ReactNode
  irreversibleText?: string
  cancelLabel: string
  confirmLabel: string
  /** Formats the remaining countdown seconds on the confirm button. */
  countdownLabel?: (seconds: number) => string
  /** Screen-reader announcement emitted once when the L1 countdown reaches zero. */
  countdownReadyAnnouncement?: string
  /** Countdown length for L1; defaults to 5 seconds. */
  countdownSeconds?: number
  /** Changing this key resets the countdown (for example, when the deletion scope changes). */
  countdownResetKey?: string | number
  confirmDisabled?: boolean
  busy?: boolean
  closeLabel: string
  onCancel: () => void
  onConfirm: () => void
  extraFooterActions?: ReactNode
  maxWidth?: number
  useDocumentPortal?: DocumentPortalFactory
  className?: string
}

/**
 * L1/L2 confirmation dialog built on {@link Modal}.
 *
 * L1 blocks the confirm button behind a countdown and announces readiness via
 * a polite live region; L2 confirms immediately. Cancel receives initial focus
 * so accidental Enter/Space never triggers a destructive action.
 */
export function ConfirmDialog({
  level,
  open,
  title,
  description,
  children,
  irreversibleText,
  cancelLabel,
  confirmLabel,
  countdownLabel,
  countdownReadyAnnouncement,
  countdownSeconds,
  countdownResetKey,
  confirmDisabled = false,
  busy = false,
  closeLabel,
  onCancel,
  onConfirm,
  extraFooterActions,
  maxWidth,
  useDocumentPortal,
  className,
}: ConfirmDialogProps) {
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null)
  const totalSeconds = level === 'L1' ? Math.max(0, countdownSeconds ?? 5) : 0
  const [remaining, setRemaining] = useState<number>(totalSeconds)
  const [announcement, setAnnouncement] = useState<string>('')
  const tickedToZeroRef = useRef(false)

  // Reset countdown and live-region text whenever the dialog opens or its
  // scope key changes, so a new scope always requires a fresh wait.
  useEffect(() => {
    tickedToZeroRef.current = false
    setRemaining(totalSeconds)
    setAnnouncement('')
  }, [open, totalSeconds, countdownResetKey])

  useEffect(() => {
    if (!open || remaining <= 0) return
    const timer = window.setInterval(() => {
      setRemaining((prev) => {
        if (prev <= 1) {
          // Mark that this run genuinely ticked down to zero; the announcement
          // effect below must not fire on an already-zero initial render.
          tickedToZeroRef.current = true
          return 0
        }
        return prev - 1
      })
    }, 1000)
    return () => {
      window.clearInterval(timer)
    }
    // Depend on the boolean `remaining > 0` rather than `remaining` so the
    // interval is created once per active countdown instead of being torn down
    // and recreated on every tick (which would drift and flicker).
  }, [open, remaining > 0, countdownResetKey])

  useEffect(() => {
    if (
      open &&
      level === 'L1' &&
      remaining === 0 &&
      tickedToZeroRef.current &&
      countdownReadyAnnouncement !== undefined &&
      countdownReadyAnnouncement !== ''
    ) {
      // Consume the flag immediately: this both prevents duplicate
      // aria-live announcements on re-renders and avoids announcing again
      // after a reset until the countdown reaches zero anew.
      tickedToZeroRef.current = false
      setAnnouncement(countdownReadyAnnouncement)
    }
  }, [open, level, remaining, countdownReadyAnnouncement])

  const isCountdownActive = remaining > 0
  const isConfirmBlocked = isCountdownActive || confirmDisabled || busy
  const resolvedConfirmLabel = isCountdownActive
    ? countdownLabel
      ? countdownLabel(remaining)
      : `${confirmLabel}（${remaining}）`
    : confirmLabel

  const countdownProgress =
    level === 'L1' && totalSeconds > 0 && isCountdownActive
      ? (remaining / totalSeconds) * 100
      : undefined

  return (
    <Modal
      open={open}
      onClose={onCancel}
      title={title}
      titleIcon={level === 'L1' ? <IconWarningTriangle /> : undefined}
      closeLabel={closeLabel}
      dismissible={!busy}
      initialFocusRef={cancelButtonRef}
      maxWidth={maxWidth}
      useDocumentPortal={useDocumentPortal}
      className={className}
      footer={
        <>
          {extraFooterActions}
          <Button
            ref={cancelButtonRef}
            variant="secondary"
            size="md"
            disabled={busy}
            onClick={onCancel}
          >
            {cancelLabel}
          </Button>
          <Button
            variant="danger"
            size="md"
            disabled={isConfirmBlocked}
            aria-disabled={isCountdownActive ? true : undefined}
            countdownProgress={countdownProgress}
            onClick={() => {
              if (isConfirmBlocked) return
              onConfirm()
            }}
          >
            {resolvedConfirmLabel}
          </Button>
        </>
      }
    >
      {description !== undefined &&
      description !== null &&
      description !== '' ? (
        <p className="dsm-modal-desc">{description}</p>
      ) : null}
      {children}
      {level === 'L1' &&
      irreversibleText !== undefined &&
      irreversibleText !== '' ? (
        <div className="dsm-irreversible-strip" role="note">
          <span className="dsm-irreversible-icon" aria-hidden="true">
            <IconWarningTriangle />
          </span>
          <span>{irreversibleText}</span>
        </div>
      ) : null}
      <div className="dsm-sr-only" aria-live="polite">
        {announcement}
      </div>
    </Modal>
  )
}

export const confirmDialogStyles = `
.dsm-cascade-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 16px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-layer-1);
}

.dsm-cascade-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.dsm-cascade-heading {
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}

.dsm-cascade-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: clamp(120px, 24vh, 220px);
  margin: 0;
  padding: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  list-style: none;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-primary);
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}

.dsm-cascade-item {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
}

.dsm-cascade-title {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dsm-cascade-meta {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.dsm-cascade-toggle {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
}

.dsm-irreversible-strip {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 12px;
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 26%, transparent);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-interactive-bg-hover-danger);
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-state-error-primary);
}

.dsm-irreversible-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 16px;
  height: 18px;
}
`
