import type { HTMLAttributes, ReactNode } from 'react'

export type BadgeVariant =
  'neutral' | 'outline' | 'info' | 'warn' | 'danger' | 'success'

export type StateDotVariant = 'active' | 'warn' | 'success' | 'danger'

export interface StateDotProps extends HTMLAttributes<HTMLSpanElement> {
  variant?: StateDotVariant
}

/**
 * Small status dot rendered before badge or row text.
 *
 * Decorative only: the adjacent text (or the row's accessible name) carries
 * the meaning, so the dot is hidden from assistive technology.
 */
export function StateDot({
  variant = 'active',
  className,
  ...rest
}: StateDotProps) {
  const classes = ['dsm-dot', `dsm-dot--${variant}`, className]
    .filter(Boolean)
    .join(' ')
  return <span className={classes} aria-hidden="true" {...rest} />
}

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  variant?: BadgeVariant
  dot?: StateDotVariant
  children: ReactNode
}

/**
 * Compact status or metadata pill. Use the semantic `variant` for tone and
 * the optional `dot` for live/health state; keep the label meaningful on its
 * own since the dot is decorative.
 */
export function Badge({
  variant = 'neutral',
  dot,
  className,
  children,
  ...rest
}: BadgeProps) {
  const classes = ['dsm-badge', `dsm-badge--${variant}`, className]
    .filter(Boolean)
    .join(' ')
  return (
    <span className={classes} {...rest}>
      {dot !== undefined ? <StateDot variant={dot} /> : null}
      {children}
    </span>
  )
}

export const badgeStyles = `
.dsm-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
  white-space: nowrap;
}

.dsm-badge--neutral {
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
}

.dsm-badge--outline {
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l4);
  color: var(--dsw-alias-label-tertiary);
}

.dsm-badge--info {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent);
  color: var(--dsw-alias-state-business-primary);
}

.dsm-badge--warn {
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 14%, transparent);
  color: color-mix(in srgb, var(--dsw-alias-state-warn-label) 45%, var(--dsw-alias-label-primary));
}

.dsm-badge--danger {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent);
  color: var(--dsw-alias-state-error-primary);
}

.dsm-badge--success {
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent);
  color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 65%, var(--dsw-alias-label-primary));
}

.dsm-dot {
  display: inline-block;
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
}

.dsm-dot--active {
  background: var(--dsw-alias-state-business-primary);
  animation: dsm-pulse 1.8s ease-in-out infinite;
}

.dsm-dot--warn {
  background: var(--dsw-alias-state-warn-primary);
}

.dsm-dot--success {
  background: var(--dsw-alias-state-success-primary);
}

.dsm-dot--danger {
  background: var(--dsw-alias-state-error-primary);
}

@keyframes dsm-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.4; }
}

@media (prefers-reduced-motion: reduce) {
  .dsm-dot--active {
    animation: none;
  }
}
`
