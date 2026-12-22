import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react'

export interface IconButtonProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'aria-label'
> {
  'aria-label': string
  danger?: boolean
  icon?: ReactNode
}

/**
 * Square icon-only button. `aria-label` is required so the control stays
 * accessible; `danger` switches it to the error palette for destructive actions.
 */
export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(
  function IconButton(
    { danger = false, icon, children, type = 'button', className, ...rest },
    ref,
  ) {
    const classes = [
      'dsm-icon-btn',
      danger ? 'dsm-icon-btn--danger' : undefined,
      className,
    ]
      .filter(Boolean)
      .join(' ')

    return (
      <button ref={ref} type={type} className={classes} {...rest}>
        {icon ?? children}
      </button>
    )
  },
)

export const iconButtonStyles = `
.dsm-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
  transition: background-color var(--ds-transition-duration-fast) var(--ds-ease-in-out),
    color var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}

@media (hover: hover) {
  .dsm-icon-btn:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}

.dsm-icon-btn:active:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-active);
}

.dsm-icon-btn--danger {
  color: var(--dsw-alias-state-error-primary);
}

@media (hover: hover) {
  .dsm-icon-btn--danger:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover-danger);
    color: var(--dsw-alias-state-error-primary);
  }
}

.dsm-icon-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.dsm-icon-btn:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}

@media (prefers-reduced-motion: reduce) {
  .dsm-icon-btn {
    transition: none;
  }
}
`
