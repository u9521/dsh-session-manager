import type { ReactNode } from 'react'
import { IconClose } from './Icons.tsx'

export interface FilterChipProps {
  active?: boolean
  onClick?: () => void
  onRemove?: () => void
  removeLabel?: string
  disabled?: boolean
  children: ReactNode
  className?: string
  title?: string
}

/**
 * Toggleable filter chip. When `onRemove` is provided it renders a removable
 * chip with separate trigger and remove buttons so each action is independently
 * focusable and labelled.
 */
export function FilterChip({
  active = false,
  onClick,
  onRemove,
  removeLabel,
  disabled = false,
  children,
  className,
  title,
}: FilterChipProps) {
  if (onRemove !== undefined) {
    const classes = ['dsm-filter-chip', 'dsm-filter-chip--removable', className]
      .filter(Boolean)
      .join(' ')
    return (
      <span
        className={classes}
        data-active={active ? 'true' : undefined}
        title={title}
      >
        {onClick !== undefined ? (
          <button
            type="button"
            className="dsm-filter-chip-trigger"
            aria-pressed={active}
            disabled={disabled}
            onClick={onClick}
          >
            {children}
          </button>
        ) : (
          <span className="dsm-filter-chip-label">{children}</span>
        )}
        <button
          type="button"
          className="dsm-filter-chip-remove"
          aria-label={removeLabel ?? 'Remove'}
          disabled={disabled}
          onClick={onRemove}
        >
          <IconClose size={12} strokeWidth={1.5} />
        </button>
      </span>
    )
  }

  const classes = ['dsm-filter-chip', className].filter(Boolean).join(' ')
  return (
    <button
      type="button"
      className={classes}
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
      title={title}
    >
      {children}
    </button>
  )
}

export const filterChipStyles = `
.dsm-filter-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 24px;
  padding: 0 12px;
  border: 0;
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  font-family: inherit;
  font-size: 12px;
  font-weight: 400;
  line-height: 18px;
  white-space: nowrap;
  cursor: pointer;
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l3);
  transition: background-color var(--ds-transition-duration-fast) var(--ds-ease-in-out),
    color var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}

@media (hover: hover) {
  .dsm-filter-chip:hover:not([aria-pressed='true']):not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}

.dsm-filter-chip[aria-pressed='true'],
.dsm-filter-chip--removable[data-active='true'] {
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-button-ghost-active-fill);
  font-weight: 500;
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-button-ghost-active-border);
}

.dsm-filter-chip:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.dsm-filter-chip:focus-visible,
.dsm-filter-chip-trigger:focus-visible,
.dsm-filter-chip-remove:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}

.dsm-filter-chip--removable {
  padding: 0 6px 0 12px;
  gap: 4px;
  cursor: default;
}

.dsm-filter-chip-label {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.dsm-filter-chip-trigger {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
}

.dsm-filter-chip-remove {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
}

@media (hover: hover) {
  .dsm-filter-chip-remove:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}

.dsm-filter-chip-remove:disabled,
.dsm-filter-chip-trigger:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

@media (prefers-reduced-motion: reduce) {
  .dsm-filter-chip {
    transition: none;
  }
}
`
