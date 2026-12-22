import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react'

export type ButtonVariant =
  'primary' | 'secondary' | 'ghost' | 'danger' | 'danger-outline'

export type ButtonSize = 'sm' | 'md'

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant
  size?: ButtonSize
  icon?: ReactNode
  /**
   * Remaining fraction (0-100) rendered as a decorative bar along the bottom
   * edge; used by L1 confirmation countdowns.
   */
  countdownProgress?: number
  loading?: boolean
}

/**
 * Shared action button. `loading` forces the disabled state and sets
 * `aria-busy`; clicks are swallowed while disabled so pending actions cannot
 * be submitted twice.
 */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(
  function Button(
    {
      variant = 'secondary',
      size = 'md',
      icon,
      countdownProgress,
      loading = false,
      disabled,
      type = 'button',
      className,
      children,
      onClick,
      'aria-disabled': ariaDisabled,
      ...rest
    },
    ref,
  ) {
    const isDisabled = Boolean(disabled || loading)
    const hasCountdown = countdownProgress !== undefined
    const clampedProgress =
      countdownProgress === undefined
        ? 0
        : Math.min(100, Math.max(0, countdownProgress))

    const classes = [
      'dsm-btn',
      `dsm-btn--${size}`,
      `dsm-btn--${variant}`,
      hasCountdown ? 'dsm-btn--countdown' : undefined,
      className,
    ]
      .filter(Boolean)
      .join(' ')

    return (
      <button
        ref={ref}
        type={type}
        className={classes}
        disabled={isDisabled}
        aria-busy={loading || undefined}
        aria-disabled={ariaDisabled ?? (isDisabled ? true : undefined)}
        onClick={(event) => {
          if (isDisabled) {
            event.preventDefault()
            return
          }
          onClick?.(event)
        }}
        {...rest}
      >
        {icon !== undefined && icon !== null ? (
          <span className="dsm-btn-icon" aria-hidden="true">
            {icon}
          </span>
        ) : null}
        {children}
        {hasCountdown && clampedProgress > 0 ? (
          <span
            className="dsm-btn-countdown-bar"
            aria-hidden="true"
            style={{ transform: `scaleX(${clampedProgress / 100})` }}
          />
        ) : null}
      </button>
    )
  },
)

export const buttonStyles = `
.dsm-btn {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 32px;
  padding: 0 16px;
  border: 0;
  border-radius: var(--dsw-radius-md);
  font-family: inherit;
  font-size: 13px;
  font-weight: 500;
  line-height: 20px;
  white-space: nowrap;
  cursor: pointer;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  transition: background-color var(--ds-transition-duration-fast) var(--ds-ease-in-out),
    color var(--ds-transition-duration-fast) var(--ds-ease-in-out),
    opacity var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}

.dsm-btn-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
}

.dsm-btn--sm {
  height: 28px;
  padding: 0 12px;
  font-size: 12px;
  line-height: 18px;
  border-radius: var(--dsw-radius-sm);
}

.dsm-btn--md {
  height: 32px;
  padding: 0 16px;
  font-size: 13px;
  line-height: 20px;
  border-radius: var(--dsw-radius-md);
}

.dsm-btn--primary {
  background: var(--dsw-alias-button-primary-fill);
  color: var(--dsw-alias-label-primary-foreground);
}

@media (hover: hover) {
  .dsm-btn--primary:hover:not(:disabled) {
    background: var(--dsw-alias-button-primary-hover);
  }
}

.dsm-btn--secondary {
  background: transparent;
  color: var(--dsw-alias-label-primary);
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l4);
}

@media (hover: hover) {
  .dsm-btn--secondary:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}

.dsm-btn--secondary:active:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-active);
}

.dsm-btn--ghost {
  background: transparent;
  color: var(--dsw-alias-label-secondary);
}

@media (hover: hover) {
  .dsm-btn--ghost:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}

.dsm-btn--ghost:active:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-active);
}

.dsm-btn--danger {
  background: var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-label-primary-foreground);
}

@media (hover: hover) {
  .dsm-btn--danger:hover:not(:disabled) {
    opacity: 0.9;
  }
}

.dsm-btn--danger-outline {
  background: transparent;
  color: var(--dsw-alias-state-error-primary);
  box-shadow: inset 0 0 0 0.5px color-mix(in srgb, var(--dsw-alias-state-error-primary) 30%, transparent);
}

@media (hover: hover) {
  .dsm-btn--danger-outline:hover:not(:disabled) {
    background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent);
  }
}

.dsm-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.dsm-btn:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}

.dsm-btn--countdown {
  position: relative;
  overflow: hidden;
  font-variant-numeric: tabular-nums;
}

.dsm-btn-countdown-bar {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 2px;
  background: color-mix(in srgb, var(--dsw-alias-label-primary-foreground) 45%, transparent);
  transform-origin: left center;
  transition: transform 950ms linear;
}

@media (prefers-reduced-motion: reduce) {
  .dsm-btn,
  .dsm-btn-countdown-bar {
    transition: none;
  }
}
`
