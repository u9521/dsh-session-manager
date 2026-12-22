import { useRef, type KeyboardEvent as ReactKeyboardEvent } from 'react'

export interface TabItem<T extends string> {
  id: T
  label: string
}

export interface TabsProps<T extends string> {
  tabs: readonly TabItem<T>[]
  activeTab: T
  onChange: (tab: T) => void
  ariaLabel: string
  baseId: string
  className?: string
}

/**
 * Accessible tab list with roving tabindex and Arrow/Home/End keyboard
 * navigation. Only the selected tab is tabbable; arrow keys move selection and
 * focus together, matching the WAI-ARIA tabs pattern.
 */
export function Tabs<T extends string>({
  tabs,
  activeTab,
  onChange,
  ariaLabel,
  baseId,
  className,
}: TabsProps<T>) {
  const tabRefs = useRef<Partial<Record<T, HTMLButtonElement | null>>>({})

  const onTabKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    index: number,
  ): void => {
    if (tabs.length === 0) return
    let nextIndex: number | null = null
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length
    else if (event.key === 'ArrowLeft') {
      nextIndex = (index - 1 + tabs.length) % tabs.length
    } else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = tabs.length - 1
    if (nextIndex === null) return
    event.preventDefault()
    const nextTab = tabs[nextIndex]
    if (nextTab === undefined) return
    onChange(nextTab.id)
    tabRefs.current[nextTab.id]?.focus()
  }

  const classes = ['dsm-tabs', className].filter(Boolean).join(' ')

  return (
    <div className={classes} role="tablist" aria-label={ariaLabel}>
      {tabs.map((tab, index) => {
        const selected = activeTab === tab.id
        return (
          <button
            key={tab.id}
            ref={(node) => {
              tabRefs.current[tab.id] = node
            }}
            type="button"
            role="tab"
            id={`${baseId}-tab-${tab.id}`}
            aria-selected={selected}
            aria-controls={`${baseId}-panel-${tab.id}`}
            // Roving tabindex: the active tab is the single Tab stop.
            tabIndex={selected ? 0 : -1}
            className="dsm-tab"
            onClick={() => {
              onChange(tab.id)
            }}
            onKeyDown={(event) => {
              onTabKeyDown(event, index)
            }}
          >
            {tab.label}
          </button>
        )
      })}
    </div>
  )
}

export const tabsStyles = `
.dsm-tabs-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.dsm-tabs {
  position: relative;
  display: inline-grid;
  grid-auto-flow: column;
  grid-auto-columns: minmax(max-content, 1fr);
  padding: 4px;
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-module-platform);
  max-width: 100%;
  overflow-x: auto;
}

.dsm-tab {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 32px;
  padding: 0 16px;
  border: 0;
  border-radius: var(--dsw-radius-md);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-family: inherit;
  font-size: 13px;
  font-weight: 400;
  line-height: 20px;
  white-space: nowrap;
  cursor: pointer;
  transition: color 180ms ease, background-color 180ms ease;
}

.dsm-tab[aria-selected='true'] {
  background: var(--dsw-alias-bg-layer-3);
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l3);
}

@media (hover: hover) {
  .dsm-tab:hover:not([aria-selected='true']):not(:disabled) {
    color: var(--dsw-alias-label-primary);
  }
}

.dsm-tab:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: -2px;
}

@media (prefers-reduced-motion: reduce) {
  .dsm-tab {
    transition: none;
  }
}
`
