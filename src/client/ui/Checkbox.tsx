import { useLayoutEffect, useRef } from 'react'
import { IconCheck } from './Icons.tsx'

export interface CheckboxProps {
  checked: boolean
  indeterminate?: boolean
  disabled?: boolean
  onChange: (checked: boolean) => void
  ariaLabel: string
  id?: string
  /** Stop click propagation so a checkbox inside a clickable row does not toggle the row. */
  stopPropagation?: boolean
  className?: string
}

/**
 * Accessible checkbox with an indeterminate state. The native input owns
 * state and focus; the check mark and dash are purely visual layers.
 */
export function Checkbox({
  checked,
  indeterminate = false,
  disabled = false,
  onChange,
  ariaLabel,
  id,
  stopPropagation = false,
  className,
}: CheckboxProps) {
  const inputRef = useRef<HTMLInputElement | null>(null)

  useLayoutEffect(() => {
    if (inputRef.current !== null) {
      // `indeterminate` exists only as a DOM property, so mirror it before
      // paint to keep the native and visual states in sync.
      inputRef.current.indeterminate = Boolean(indeterminate)
    }
  }, [indeterminate])

  const wrapClasses = ['dsm-checkbox-wrap', className].filter(Boolean).join(' ')

  return (
    <span
      className={wrapClasses}
      onClick={stopPropagation ? (event) => event.stopPropagation() : undefined}
    >
      <input
        ref={inputRef}
        id={id}
        type="checkbox"
        className="dsm-checkbox"
        checked={checked}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-checked={indeterminate ? 'mixed' : undefined}
        onChange={(event) => {
          onChange(event.target.checked)
        }}
        onClick={
          stopPropagation ? (event) => event.stopPropagation() : undefined
        }
      />
      <span className="dsm-checkbox-mark" aria-hidden="true">
        <IconCheck size={12} strokeWidth={1.8} />
      </span>
      <span className="dsm-checkbox-dash" aria-hidden="true" />
    </span>
  )
}

export const checkboxStyles = `
.dsm-checkbox-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 16px;
  height: 16px;
}

.dsm-checkbox {
  appearance: none;
  box-sizing: border-box;
  width: 16px;
  height: 16px;
  margin: 0;
  border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-bg-layer-1);
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease;
}

.dsm-checkbox:checked,
.dsm-checkbox:indeterminate {
  border-color: var(--dsw-alias-button-primary-fill);
  background: var(--dsw-alias-button-primary-fill);
}

.dsm-checkbox:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.dsm-checkbox:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}

.dsm-checkbox-mark,
.dsm-checkbox-dash {
  position: absolute;
  inset: 0;
  margin: auto;
  pointer-events: none;
  visibility: hidden;
  color: var(--dsw-alias-label-primary-foreground);
}

.dsm-checkbox-mark {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 12px;
  height: 12px;
}

.dsm-checkbox-dash {
  width: 8px;
  height: 2px;
  border-radius: 1px;
  background: var(--dsw-alias-label-primary-foreground);
}

.dsm-checkbox:checked:not(:indeterminate) + .dsm-checkbox-mark {
  visibility: visible;
}

.dsm-checkbox:indeterminate ~ .dsm-checkbox-dash {
  visibility: visible;
}

@media (prefers-reduced-motion: reduce) {
  .dsm-checkbox {
    transition: none;
  }
}
`
