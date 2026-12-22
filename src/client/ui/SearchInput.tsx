import { forwardRef, type InputHTMLAttributes } from 'react'
import { IconClose, IconSearch } from './Icons.tsx'

export type SearchInputSize = 'sm' | 'md' | 'lg'

export interface SearchInputProps extends Omit<
  InputHTMLAttributes<HTMLInputElement>,
  'size' | 'type'
> {
  size?: SearchInputSize
  onClear?: () => void
  clearLabel?: string
  containerClassName?: string
}

/**
 * Search input with a leading icon and an optional clear button that appears
 * only when a value is present and `onClear` is supplied.
 */
export const SearchInput = forwardRef<HTMLInputElement, SearchInputProps>(
  function SearchInput(
    {
      size = 'md',
      value,
      onClear,
      clearLabel,
      className,
      containerClassName,
      ...rest
    },
    ref,
  ) {
    const hasValue = typeof value === 'string' && value.length > 0
    const showClear = hasValue && onClear !== undefined

    const boxClasses = ['dsm-search-box', containerClassName]
      .filter(Boolean)
      .join(' ')

    const inputClasses = [
      'dsm-input',
      'dsm-input--search',
      size !== 'md' ? `dsm-input--${size}` : undefined,
      showClear ? 'dsm-input--clearable' : undefined,
      className,
    ]
      .filter(Boolean)
      .join(' ')

    return (
      <div className={boxClasses}>
        <span className="dsm-search-icon" aria-hidden="true">
          <IconSearch size={16} />
        </span>
        <input
          ref={ref}
          type="search"
          className={inputClasses}
          value={value}
          {...rest}
        />
        {showClear ? (
          <button
            type="button"
            className="dsm-search-clear"
            aria-label={clearLabel ?? 'Clear'}
            onClick={onClear}
          >
            <IconClose size={12} strokeWidth={1.5} />
          </button>
        ) : null}
      </div>
    )
  },
)

export const searchInputStyles = `
.dsm-search-box {
  position: relative;
  display: inline-flex;
  align-items: center;
  width: 240px;
  max-width: 100%;
}

.dsm-search-icon {
  position: absolute;
  left: 12px;
  color: var(--dsw-alias-label-tertiary);
  pointer-events: none;
  display: inline-flex;
}

.dsm-input {
  width: 100%;
  height: 32px;
  padding: 0 12px;
  border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 13px;
  line-height: 20px;
}

.dsm-input::-webkit-search-cancel-button {
  -webkit-appearance: none;
  appearance: none;
}

.dsm-input--sm {
  height: 28px;
  font-size: 12px;
  line-height: 18px;
  border-radius: var(--dsw-radius-sm);
}

.dsm-input--lg {
  height: 40px;
  padding: 0 12px;
  font-size: 14px;
  line-height: 20px;
}

.dsm-input--search {
  padding-left: 32px;
}

.dsm-input--clearable {
  padding-right: 32px;
}

.dsm-input::placeholder {
  color: var(--dsw-alias-label-tertiary);
}

.dsm-input:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}

.dsm-search-clear {
  position: absolute;
  right: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
}

@media (hover: hover) {
  .dsm-search-clear:hover {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}

.dsm-search-clear:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}

@media (max-width: 767px) {
  .dsm-search-box {
    width: 100%;
  }
}

@media (pointer: coarse) {
  .dsm-input {
    font-size: 16px;
  }
}
`
