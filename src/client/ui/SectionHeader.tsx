import type { ReactNode } from 'react'

export interface SectionHeaderProps {
  title: ReactNode
  titleId?: string
  description?: ReactNode
  actions?: ReactNode
  className?: string
}

/**
 * Section heading row with optional description and right-aligned actions;
 * `titleId` lets the enclosing section reference the heading via
 * `aria-labelledby`.
 */
export function SectionHeader({
  title,
  titleId,
  description,
  actions,
  className,
}: SectionHeaderProps) {
  const classes = ['dsm-section-head', className].filter(Boolean).join(' ')

  return (
    <div className={classes}>
      <div className="dsm-section-heading">
        <h2 className="dsm-section-title" id={titleId}>
          {title}
        </h2>
        {description !== undefined &&
        description !== null &&
        description !== '' ? (
          <p className="dsm-section-desc">{description}</p>
        ) : null}
      </div>
      {actions !== undefined && actions !== null ? (
        <div className="dsm-section-actions">{actions}</div>
      ) : null}
    </div>
  )
}

export const sectionHeaderStyles = `
.dsm-section-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px 16px;
}

.dsm-section-heading {
  flex: 1 1 300px;
  min-width: 0;
}

.dsm-section-title {
  margin: 0;
  font-size: 16px;
  font-weight: 500;
  line-height: 24px;
  color: var(--dsw-alias-label-primary);
}

.dsm-section-desc {
  margin: 4px 0 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-section-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
}
`
