import type { ReactNode } from 'react'
import { StateDot, type StateDotVariant } from './Badge.tsx'
import { Button } from './Button.tsx'

export type TaskStatus = 'running' | 'completed' | 'cancelled' | 'failed'

export interface ProgressBarProps {
  value: number
  total: number
  ariaLabel: string
  status?: TaskStatus
  /** Render an indeterminate animated track when the total is unknown. */
  indeterminate?: boolean
  className?: string
}

/**
 * Accessible progress bar. Values are clamped to the total; an indeterminate
 * bar omits `aria-valuenow` because no meaningful percentage exists.
 */
export function ProgressBar({
  value,
  total,
  ariaLabel,
  status = 'running',
  indeterminate = false,
  className,
}: ProgressBarProps) {
  const safeMax = Math.max(1, total)
  const hasKnownTotal = total > 0
  const clampedValue = hasKnownTotal ? Math.min(Math.max(0, value), total) : 0
  const percent = hasKnownTotal ? Math.round((clampedValue / total) * 100) : 0

  const trackClasses = [
    'dsm-progress-track',
    indeterminate ? 'dsm-progress-track--indeterminate' : undefined,
    className,
  ]
    .filter(Boolean)
    .join(' ')
  const fillClasses = [
    'dsm-progress-fill',
    `dsm-progress-fill--${status}`,
  ].join(' ')

  return (
    <div
      className={trackClasses}
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={safeMax}
      aria-valuenow={!indeterminate && hasKnownTotal ? clampedValue : undefined}
      aria-label={ariaLabel}
    >
      <div
        className={fillClasses}
        style={indeterminate ? undefined : { width: `${percent}%` }}
      />
    </div>
  )
}

export interface TaskCardProps {
  title: ReactNode
  badge?: ReactNode
  processed: number
  total: number
  progressText?: ReactNode
  currentItem?: ReactNode
  onCancel?: () => void
  cancelling?: boolean
  cancelLabel?: string
  /** Optional extra actions rendered beside the cancel button. */
  actions?: ReactNode
  status?: TaskStatus
  indeterminate?: boolean
  progressAriaLabel?: string
  regionAriaLabel?: string
  className?: string
}

function dotVariantForStatus(status: TaskStatus): StateDotVariant {
  switch (status) {
    case 'completed':
      return 'success'
    case 'cancelled':
      return 'warn'
    case 'failed':
      return 'danger'
    case 'running':
    default:
      return 'active'
  }
}

/**
 * Task status card combining a state dot, progress bar, current item, and an
 * optional cancel action that is only enabled while the task is running.
 */
export function TaskCard({
  title,
  badge,
  processed,
  total,
  progressText,
  currentItem,
  onCancel,
  cancelling = false,
  cancelLabel,
  actions,
  status = 'running',
  indeterminate = false,
  progressAriaLabel,
  regionAriaLabel,
  className,
}: TaskCardProps) {
  const percent =
    total > 0
      ? Math.round((Math.min(Math.max(0, processed), total) / total) * 100)
      : 0
  const resolvedProgressText =
    progressText !== undefined
      ? progressText
      : `${processed} / ${total} (${percent}%)`
  const resolvedProgressLabel =
    progressAriaLabel ?? (typeof title === 'string' ? title : 'Progress')
  const resolvedRegionLabel =
    regionAriaLabel ?? (typeof title === 'string' ? title : undefined)
  const cardClasses = ['dsm-task-card', className].filter(Boolean).join(' ')

  return (
    <div className={cardClasses} role="region" aria-label={resolvedRegionLabel}>
      <div className="dsm-task-head">
        <div className="dsm-task-info">
          <StateDot variant={dotVariantForStatus(status)} />
          <span className="dsm-task-title">{title}</span>
          {badge}
          <span className="dsm-task-meta">{resolvedProgressText}</span>
        </div>
        {(actions !== undefined && actions !== null) ||
        (onCancel !== undefined && cancelLabel !== undefined) ? (
          <div className="dsm-task-actions">
            {actions}
            {onCancel !== undefined && cancelLabel !== undefined ? (
              <Button
                variant="ghost"
                size="sm"
                disabled={cancelling || status !== 'running'}
                onClick={onCancel}
              >
                {cancelLabel}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
      <ProgressBar
        value={processed}
        total={total}
        status={status}
        indeterminate={indeterminate}
        ariaLabel={resolvedProgressLabel}
      />
      {currentItem !== undefined &&
      currentItem !== null &&
      currentItem !== '' ? (
        <div className="dsm-task-current">{currentItem}</div>
      ) : null}
    </div>
  )
}

export const progressBarStyles = `
.dsm-task-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 12px 16px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-layer-1);
}

.dsm-task-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 16px;
}

.dsm-task-info {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
  font-size: 13px;
  line-height: 20px;
}

.dsm-task-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex: none;
}

.dsm-task-title {
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}

.dsm-task-meta {
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
}

.dsm-task-current {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dsm-progress-track {
  width: 100%;
  height: 4px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-module-platform);
  overflow: hidden;
}

.dsm-progress-track--indeterminate .dsm-progress-fill {
  width: 40%;
  animation: dsm-progress-indeterminate 1.4s var(--ds-ease-in-out) infinite;
}

.dsm-progress-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--dsw-alias-state-business-primary);
  transition: width 240ms var(--ds-ease-in-out);
}

.dsm-progress-fill--completed {
  background: var(--dsw-alias-state-success-primary);
}

.dsm-progress-fill--cancelled {
  background: var(--dsw-alias-state-warn-primary);
}

.dsm-progress-fill--failed {
  background: var(--dsw-alias-state-error-primary);
}

@keyframes dsm-progress-indeterminate {
  0% {
    transform: translateX(-100%);
  }
  100% {
    transform: translateX(250%);
  }
}

@media (prefers-reduced-motion: reduce) {
  .dsm-progress-fill {
    transition: none;
  }
  .dsm-progress-track--indeterminate .dsm-progress-fill {
    animation: none;
    width: 100%;
  }
}
`
