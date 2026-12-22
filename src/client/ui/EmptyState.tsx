import type { ReactNode } from 'react'

export interface EmptyStateProps {
  icon?: ReactNode
  title: ReactNode
  description?: ReactNode
  action?: ReactNode
  className?: string
}

/**
 * Centered zero-state block with an optional decorative icon, title,
 * description, and action slot.
 */
export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
}: EmptyStateProps) {
  const classes = ['dsm-empty', className].filter(Boolean).join(' ')

  return (
    <div className={classes}>
      {icon !== undefined && icon !== null ? (
        <span className="dsm-empty-icon" aria-hidden="true">
          {icon}
        </span>
      ) : null}
      <h3 className="dsm-empty-title">{title}</h3>
      {description !== undefined &&
      description !== null &&
      description !== '' ? (
        <p className="dsm-empty-desc">{description}</p>
      ) : null}
      {action !== undefined && action !== null ? (
        <div className="dsm-empty-action">{action}</div>
      ) : null}
    </div>
  )
}

export const emptyStateStyles = `
.dsm-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 32px 16px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-layer-1);
  text-align: center;
}

.dsm-empty-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: var(--dsw-radius-md);
  border: 0.5px solid var(--dsw-alias-border-l3);
  color: var(--dsw-alias-label-tertiary);
}

.dsm-empty-title {
  margin: 0;
  font-size: 14px;
  font-weight: 500;
  line-height: 20px;
  color: var(--dsw-alias-label-primary);
}

.dsm-empty-desc {
  margin: 0;
  max-width: 440px;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-tertiary);
}

.dsm-empty-action {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  margin-top: 4px;
}
`
