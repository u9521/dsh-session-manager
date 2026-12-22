export interface SortOption {
  value: string
  label: string
}

export interface SortSelectProps {
  value: string
  options: readonly SortOption[]
  onChange: (value: string) => void
  ariaLabel: string
  disabled?: boolean
  className?: string
}

/**
 * Native select wrapper for choosing a sort order; options and their labels
 * are supplied by the caller so sorting stays localizable.
 */
export function SortSelect({
  value,
  options,
  onChange,
  ariaLabel,
  disabled = false,
  className,
}: SortSelectProps) {
  const wrapperClass = ['dsm-sort-select', className].filter(Boolean).join(' ')
  return (
    <div className={wrapperClass}>
      <select
        className="dsm-select"
        value={value}
        aria-label={ariaLabel}
        disabled={disabled}
        onChange={(event) => {
          onChange(event.target.value)
        }}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  )
}

export const sortSelectStyles = `
.dsm-sort-select {
  display: inline-flex;
  align-items: center;
}
`
