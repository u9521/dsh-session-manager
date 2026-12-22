export type SkeletonVariant =
  'upgrade' | 'oldgen' | 'archive' | 'attachments' | 'search' | 'secondary'

export interface SkeletonListProps {
  rows?: number
  variant?: SkeletonVariant
  ariaLabel: string
  className?: string
}

/**
 * Busy placeholder that mirrors the column layout of a list variant. Exposed
 * as one `aria-busy` region with a label so screen readers announce loading
 * instead of reading decorative bars.
 */
export function SkeletonList({
  rows = 5,
  variant = 'upgrade',
  ariaLabel,
  className,
}: SkeletonListProps) {
  const classes = ['dsm-list-shell', className].filter(Boolean).join(' ')
  const rowClass =
    variant === 'upgrade'
      ? 'dsm-skeleton-row'
      : `dsm-skeleton-row dsm-skeleton-row--${variant}`

  return (
    <div className={classes} aria-busy="true" aria-label={ariaLabel}>
      {Array.from({ length: Math.max(1, rows) }, (_, index) => {
        // Vary title widths so the shimmer reads as content rather than a grid.
        const short = index % 2 === 1
        const titleClass = short
          ? 'dsm-skeleton-fill dsm-sk-title dsm-sk-title--short'
          : 'dsm-skeleton-fill dsm-sk-title'

        if (variant === 'secondary') {
          return (
            <div key={index} className={rowClass}>
              <span className={titleClass} />
              <span className="dsm-skeleton-fill dsm-sk-ver" />
              <span className="dsm-skeleton-fill dsm-sk-size" />
            </div>
          )
        }

        if (variant === 'search') {
          return (
            <div key={index} className={rowClass}>
              <span className={titleClass} />
              <span className="dsm-skeleton-fill dsm-sk-size" />
              <span className="dsm-skeleton-fill dsm-sk-time" />
            </div>
          )
        }

        return (
          <div key={index} className={rowClass}>
            <span className="dsm-skeleton-fill dsm-sk-box" />
            <span className={titleClass} />
            <span className="dsm-skeleton-fill dsm-sk-ver" />
            <span className="dsm-skeleton-fill dsm-sk-size" />
            <span className="dsm-skeleton-fill dsm-sk-time" />
          </div>
        )
      })}
    </div>
  )
}

export interface SkeletonMetricsProps {
  columns?: 3 | 4
  ariaLabel?: string
  className?: string
}

/** Metric-card placeholders matching {@link MetricsStrip}'s 3/4 column grid. */
export function SkeletonMetrics({
  columns = 4,
  ariaLabel,
  className,
}: SkeletonMetricsProps) {
  const classes = [
    'dsm-metrics-strip',
    columns === 3 ? 'dsm-metrics-strip--3' : undefined,
    className,
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <div className={classes} aria-busy="true" aria-label={ariaLabel}>
      {Array.from({ length: columns }, (_, index) => (
        <div key={index} className="dsm-metric-cell">
          <span className="dsm-skeleton-fill dsm-sk-metric-label" />
          <span className="dsm-skeleton-fill dsm-sk-metric-value" />
        </div>
      ))}
    </div>
  )
}

export const skeletonStyles = `
.dsm-skeleton-fill {
  display: block;
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-bg-skeleton);
  animation: dsm-skeleton-pulse 2s cubic-bezier(0.36, 0, 0.64, 1) infinite;
}

@keyframes dsm-skeleton-pulse {
  0% { opacity: 1; }
  40% { opacity: 0.55; }
  80%, 100% { opacity: 1; }
}

.dsm-skeleton-row {
  display: grid;
  grid-template-columns: 28px minmax(0, 1fr) 96px 88px 80px;
  align-items: center;
  gap: 12px;
  min-height: 40px;
  padding: 8px 12px;
}

.dsm-skeleton-row--oldgen {
  grid-template-columns: 28px minmax(0, 1fr) 112px 88px 72px;
}

.dsm-skeleton-row--archive,
.dsm-skeleton-row--attachments {
  grid-template-columns: 28px minmax(0, 1fr) 96px 88px 72px;
}

.dsm-skeleton-row--search {
  grid-template-columns: minmax(0, 1fr) 88px 80px;
}

.dsm-skeleton-row--secondary {
  grid-template-columns: minmax(0, 1fr) 88px 88px;
  min-height: 32px;
  padding: 4px 12px;
}

.dsm-skeleton-row + .dsm-skeleton-row {
  border-top: 0.5px solid var(--dsw-alias-border-l3);
}

.dsm-sk-box { width: 16px; height: 16px; }
.dsm-sk-title { width: 62%; height: 16px; }
.dsm-sk-title--short { width: 46%; }
.dsm-sk-ver { width: 56px; height: 12px; }
.dsm-sk-size { width: 64px; height: 16px; justify-self: end; }
.dsm-sk-time { width: 48px; height: 12px; justify-self: end; }
.dsm-sk-metric-label { width: 56%; height: 12px; }
.dsm-sk-metric-value { width: 42%; height: 24px; }

@media (max-width: 767px) {
  .dsm-skeleton-row {
    grid-template-columns: 28px minmax(0, 1fr) 76px;
  }
  .dsm-skeleton-row--oldgen,
  .dsm-skeleton-row--archive,
  .dsm-skeleton-row--attachments {
    grid-template-columns: 28px minmax(0, 1fr) 76px 64px;
  }
  .dsm-skeleton-row--search {
    grid-template-columns: minmax(0, 1fr) 76px;
  }
  .dsm-sk-ver,
  .dsm-sk-time {
    display: none;
  }
}

@media (prefers-reduced-motion: reduce) {
  .dsm-skeleton-fill {
    animation: none;
  }
}
`
