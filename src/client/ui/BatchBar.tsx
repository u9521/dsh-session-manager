import type { ReactNode } from 'react'
import { Button } from './Button.tsx'
import { Checkbox } from './Checkbox.tsx'

export interface BatchBarProps {
  selectedCount: number
  totalSelectable: number
  summaryText: string
  invertLabel: string
  selectAllLabel: string
  regionLabel: string
  onToggleAll: () => void
  onInvert: () => void
  actions: ReactNode
  disabled?: boolean
  className?: string
}

/**
 * Batch-action toolbar shown once at least one row is selected. The leading
 * checkbox reflects all/none/indeterminate state, and `actions` hosts the
 * bulk operation buttons.
 */
export function BatchBar({
  selectedCount,
  totalSelectable,
  summaryText,
  invertLabel,
  selectAllLabel,
  regionLabel,
  onToggleAll,
  onInvert,
  actions,
  disabled = false,
  className,
}: BatchBarProps) {
  if (selectedCount <= 0) return null

  const allSelected = totalSelectable > 0 && selectedCount >= totalSelectable
  const indeterminate = selectedCount > 0 && selectedCount < totalSelectable
  const classes = ['dsm-batch-bar', className].filter(Boolean).join(' ')

  return (
    <div className={classes} role="region" aria-label={regionLabel}>
      <div className="dsm-batch-left">
        <Checkbox
          checked={allSelected}
          indeterminate={indeterminate}
          disabled={disabled || totalSelectable <= 0}
          ariaLabel={selectAllLabel}
          onChange={() => {
            onToggleAll()
          }}
        />
        <span className="dsm-batch-count">{summaryText}</span>
        <Button
          variant="ghost"
          size="sm"
          disabled={disabled}
          onClick={onInvert}
        >
          {invertLabel}
        </Button>
      </div>
      <div className="dsm-batch-actions">{actions}</div>
    </div>
  )
}

export const batchBarStyles = `
.dsm-batch-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 16px;
  min-height: 40px;
  padding: 6px 12px;
  border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-2);
}

.dsm-batch-left {
  display: flex;
  align-items: center;
  gap: 12px;
}

.dsm-batch-count {
  font-size: 13px;
  font-weight: 500;
  line-height: 20px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary);
}

.dsm-batch-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
`
