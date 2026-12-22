import type { ReactNode } from 'react'

export type MetricTone = 'default' | 'warn' | 'danger' | 'success'

export interface MetricItem {
  label: ReactNode
  value: ReactNode
  hint?: ReactNode
  tone?: MetricTone
}

export interface MetricsStripProps {
  items: readonly MetricItem[]
  columns?: 3 | 4
  ariaLabel?: string
  className?: string
}

/**
 * Compact grid of labelled metrics. Defaults to four columns, or three when
 * three items are supplied; item tones map to semantic status colors.
 */
export function MetricsStrip({
  items,
  columns,
  ariaLabel,
  className,
}: MetricsStripProps) {
  const resolvedColumns = columns ?? (items.length === 3 ? 3 : 4)
  const classes = [
    'dsm-metrics-strip',
    resolvedColumns === 3 ? 'dsm-metrics-strip--3' : undefined,
    className,
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <div className={classes} aria-label={ariaLabel}>
      {items.map((item, index) => {
        const tone = item.tone ?? 'default'
        const valueClass = [
          'dsm-metric-value',
          'dsm-num',
          tone !== 'default' ? `dsm-metric-value--${tone}` : undefined,
        ]
          .filter(Boolean)
          .join(' ')
        return (
          <div key={index} className="dsm-metric-cell">
            <span className="dsm-metric-label">{item.label}</span>
            <span className={valueClass}>{item.value}</span>
            {item.hint !== undefined &&
            item.hint !== null &&
            item.hint !== '' ? (
              <span className="dsm-metric-hint">{item.hint}</span>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}

export const metricsStripStyles = `
.dsm-metrics-strip {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-layer-1);
  overflow: hidden;
}

.dsm-metrics-strip--3 {
  grid-template-columns: repeat(3, minmax(0, 1fr));
}

.dsm-metric-cell {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 12px 16px;
  min-width: 0;
}

.dsm-metric-cell + .dsm-metric-cell {
  border-left: 0.5px solid var(--dsw-alias-border-l3);
}

.dsm-metric-label {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}

.dsm-metric-value {
  font-size: 16px;
  font-weight: 500;
  line-height: 24px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary);
}

.dsm-metric-hint {
  font-size: 12px;
  line-height: 18px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-tertiary);
}

.dsm-metric-value--warn {
  color: var(--dsw-alias-state-warn-primary);
}

.dsm-metric-value--danger {
  color: var(--dsw-alias-state-error-primary);
}

.dsm-metric-value--success {
  color: var(--dsw-alias-state-success-primary);
}

@media (max-width: 767px) {
  .dsm-metrics-strip,
  .dsm-metrics-strip--3 {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .dsm-metric-cell + .dsm-metric-cell {
    border-left: 0;
  }
  .dsm-metric-cell:nth-child(even) {
    border-left: 0.5px solid var(--dsw-alias-border-l3);
  }
  .dsm-metric-cell:nth-child(n + 3) {
    border-top: 0.5px solid var(--dsw-alias-border-l3);
  }
}
`
