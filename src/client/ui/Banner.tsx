import type { ReactNode } from 'react'
import {
  IconCheckCircle,
  IconInfo,
  IconWarning,
  IconWarningTriangle,
} from './Icons.tsx'

export type BannerVariant = 'info' | 'warn' | 'error' | 'success'

export interface BannerProps {
  variant?: BannerVariant
  title: ReactNode
  description?: ReactNode
  actions?: ReactNode
  children?: ReactNode
  icon?: ReactNode
  className?: string
}

function defaultBannerIcon(variant: BannerVariant): ReactNode {
  switch (variant) {
    case 'error':
      return <IconWarning />
    case 'warn':
      return <IconWarningTriangle />
    case 'success':
      return <IconCheckCircle />
    case 'info':
    default:
      return <IconInfo />
  }
}

/**
 * Inline message block with a variant icon, title, optional description and
 * action slot. Error banners announce via `role="alert"`; other variants use
 * the quieter `role="status"` so they do not interrupt screen readers.
 */
export function Banner({
  variant = 'info',
  title,
  description,
  actions,
  children,
  icon,
  className,
}: BannerProps) {
  const classes = ['dsm-banner', `dsm-banner--${variant}`, className]
    .filter(Boolean)
    .join(' ')
  const role = variant === 'error' ? 'alert' : 'status'

  return (
    <div className={classes} role={role}>
      <span className="dsm-banner-icon" aria-hidden="true">
        {icon ?? defaultBannerIcon(variant)}
      </span>
      <div className="dsm-banner-body">
        <div className="dsm-banner-head">
          <span className="dsm-banner-title">{title}</span>
          {actions !== undefined && actions !== null ? (
            <div className="dsm-banner-actions">{actions}</div>
          ) : null}
        </div>
        {description !== undefined &&
        description !== null &&
        description !== '' ? (
          <p className="dsm-banner-desc">{description}</p>
        ) : null}
        {children}
      </div>
    </div>
  )
}

export const bannerStyles = `
.dsm-banner {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 12px 16px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-layer-1);
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-primary);
}

.dsm-banner-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 16px;
  height: 20px;
}

.dsm-banner-body {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.dsm-banner-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px 12px;
}

.dsm-banner-title {
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}

.dsm-banner-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex: none;
}

.dsm-banner-desc {
  margin: 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-banner--error {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 24%, transparent);
  background: var(--dsw-alias-interactive-bg-hover-danger);
}

.dsm-banner--error .dsm-banner-icon {
  color: var(--dsw-alias-state-error-primary);
}

.dsm-banner--warn {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 28%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 8%, transparent);
}

.dsm-banner--warn .dsm-banner-icon {
  color: var(--dsw-alias-state-warn-primary);
}

.dsm-banner--info .dsm-banner-icon {
  color: var(--dsw-alias-state-business-primary);
}

.dsm-banner--success .dsm-banner-icon {
  color: var(--dsw-alias-state-success-primary);
}
`
