import { useVirtualizer } from '@tanstack/react-virtual'
import {
  useRef,
  type HTMLAttributes,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react'

/** Item count above which {@link VirtualList} switches from a plain list to virtualization. */
export const VIRTUAL_LIST_THRESHOLD = 200

export type ListVariant =
  'upgrade' | 'oldgen' | 'archive' | 'attachments' | 'search'

export type SubRowVariant = 'file' | 'event'

const INTERACTIVE_TARGET_SELECTOR =
  'input, button, a, label, select, textarea, [role="button"], [role="checkbox"], [role="link"]'

/**
 * Decide whether a row click should be ignored by the row's own selection
 * toggle.
 *
 * Returns true for clicks originating on interactive descendants (so nested
 * checkboxes/buttons keep their own behavior) and for clicks made while text
 * is selected (so drag-to-copy does not accidentally toggle selection).
 */
export function isInteractiveRowClick(
  event: Pick<MouseEvent | ReactMouseEvent, 'target'>,
): boolean {
  if (
    event.target instanceof Element &&
    event.target.closest(INTERACTIVE_TARGET_SELECTOR) !== null
  ) {
    return true
  }
  if (typeof window !== 'undefined') {
    const selection = window.getSelection()?.toString() ?? ''
    if (selection.length > 0) return true
  }
  return false
}

export interface ListShellProps extends HTMLAttributes<HTMLDivElement> {
  children: ReactNode
}

/** Rounded container that frames a header and one or more list rows. */
export function ListShell({ className, children, ...rest }: ListShellProps) {
  const classes = ['dsm-list-shell', className].filter(Boolean).join(' ')
  return (
    <div className={classes} {...rest}>
      {children}
    </div>
  )
}

export interface ListHeaderProps extends HTMLAttributes<HTMLDivElement> {
  variant?: ListVariant
  children: ReactNode
}

/**
 * Presentational column header for a {@link ListShell}. It is hidden from
 * assistive technology because each row exposes its own labels.
 */
export function ListHeader({
  variant = 'upgrade',
  className,
  children,
  ...rest
}: ListHeaderProps) {
  const classes = [
    'dsm-list-header',
    variant !== 'upgrade' ? `dsm-list-header--${variant}` : undefined,
    className,
  ]
    .filter(Boolean)
    .join(' ')
  return (
    <div className={classes} aria-hidden="true" {...rest}>
      {children}
    </div>
  )
}

export interface ListRowProps extends Omit<
  HTMLAttributes<HTMLDivElement>,
  'onToggle'
> {
  variant?: ListVariant
  selected?: boolean
  disabled?: boolean
  onToggle?: () => void
  children: ReactNode
}

/**
 * Selectable list row. A plain click anywhere outside interactive descendants
 * invokes `onToggle`; the row itself stays a non-button container so it can
 * host checkboxes and action buttons without nested-interactive violations.
 */
export function ListRow({
  variant = 'upgrade',
  selected = false,
  disabled = false,
  onToggle,
  onClick,
  className,
  children,
  ...rest
}: ListRowProps) {
  const classes = [
    'dsm-list-row',
    variant !== 'upgrade' ? `dsm-list-row--${variant}` : undefined,
    className,
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <div
      className={classes}
      data-selected={selected ? 'true' : 'false'}
      data-disabled={disabled ? 'true' : 'false'}
      onClick={(event) => {
        onClick?.(event)
        if (disabled || onToggle === undefined) return
        // Invariant: only clicks on the row chrome toggle selection. Nested
        // controls and text selection must never flip the row state.
        if (isInteractiveRowClick(event)) return
        onToggle()
      }}
      {...rest}
    >
      {children}
    </div>
  )
}

export interface SubRowProps extends HTMLAttributes<HTMLElement> {
  variant?: SubRowVariant
  as?: 'li' | 'div'
  children: ReactNode
}

/**
 * Compact secondary row for drawer contents (file or event details), rendered
 * as a list item by default or as a div when nested inside custom markup.
 */
export function SubRow({
  variant = 'file',
  as = 'li',
  className,
  children,
  ...rest
}: SubRowProps) {
  const classes = [
    'dsm-subrow',
    variant !== 'file' ? `dsm-subrow--${variant}` : undefined,
    className,
  ]
    .filter(Boolean)
    .join(' ')

  if (as === 'div') {
    return (
      <div className={classes} {...(rest as HTMLAttributes<HTMLDivElement>)}>
        {children}
      </div>
    )
  }
  return (
    <li className={classes} {...(rest as HTMLAttributes<HTMLLIElement>)}>
      {children}
    </li>
  )
}

export interface ListDrawerProps extends HTMLAttributes<HTMLDivElement> {
  open?: boolean
  keepMounted?: boolean
  footer?: ReactNode
  children: ReactNode
}

/**
 * Collapsible detail drawer attached below a row. `keepMounted` keeps the
 * subtree in the DOM (hidden) so stateful children are preserved while closed.
 */
export function ListDrawer({
  open = true,
  keepMounted = false,
  footer,
  className,
  children,
  ...rest
}: ListDrawerProps) {
  if (!open && !keepMounted) return null
  const classes = ['dsm-drawer', className].filter(Boolean).join(' ')

  return (
    <div className={classes} hidden={!open} {...rest}>
      {children}
      {footer !== undefined && footer !== null ? (
        <p className="dsm-drawer-foot">{footer}</p>
      ) : null}
    </div>
  )
}

export interface VirtualListProps<T> {
  items: readonly T[]
  estimateSize?: number
  overscan?: number
  maxHeight?: number | string
  threshold?: number
  getItemKey?: (item: T, index: number) => string | number
  renderItem: (item: T, index: number) => ReactNode
  className?: string
  listClassName?: string
  ariaLabel?: string
}

/**
 * Renders items as a plain list below `threshold` and as a windowed
 * virtualized list above it, keeping both modes on the same markup contract.
 */
export function VirtualList<T>({
  items,
  estimateSize = 40,
  overscan = 8,
  maxHeight = 480,
  threshold = VIRTUAL_LIST_THRESHOLD,
  getItemKey,
  renderItem,
  className,
  listClassName,
  ariaLabel,
}: VirtualListProps<T>) {
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const isVirtualized = items.length > threshold
  const initialHeight = typeof maxHeight === 'number' ? maxHeight : 480

  const virtualizer = useVirtualizer({
    // Pass zero items when not virtualized so the virtualizer does no work for
    // short lists.
    count: isVirtualized ? items.length : 0,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => estimateSize,
    overscan,
    // Seed a viewport size so the first paint renders rows before the scroll
    // container has been measured.
    initialRect: { width: 800, height: initialHeight },
    getItemKey: (index) => {
      const item = items[index]
      if (item !== undefined && getItemKey !== undefined) {
        return getItemKey(item, index)
      }
      return index
    },
  })

  if (!isVirtualized) {
    const listClasses = ['dsm-list', listClassName, className]
      .filter(Boolean)
      .join(' ')
    return (
      <ul className={listClasses} aria-label={ariaLabel}>
        {items.map((item, index) => (
          <li
            key={getItemKey !== undefined ? getItemKey(item, index) : index}
            className="dsm-list-item"
          >
            {renderItem(item, index)}
          </li>
        ))}
      </ul>
    )
  }

  const scrollClasses = ['dsm-virtual-scroll', className]
    .filter(Boolean)
    .join(' ')
  const listClasses = ['dsm-list', 'dsm-virtual-list', listClassName]
    .filter(Boolean)
    .join(' ')
  const resolvedMaxHeight =
    typeof maxHeight === 'number' ? `${maxHeight}px` : maxHeight

  return (
    <div
      ref={scrollRef}
      className={scrollClasses}
      style={{ maxHeight: resolvedMaxHeight }}
    >
      <ul
        className={listClasses}
        aria-label={ariaLabel}
        style={{
          height: `${virtualizer.getTotalSize()}px`,
          position: 'relative',
        }}
      >
        {virtualizer.getVirtualItems().map((virtualItem) => {
          const item = items[virtualItem.index]
          if (item === undefined) return null
          return (
            <li
              key={virtualItem.key}
              // Dynamic measurement: rows can expand (drawers, multi-line
              // snippets), so the virtualizer measures each rendered element.
              ref={virtualizer.measureElement}
              // TanStack Virtual reads the item index from this attribute when
              // measuring.
              data-index={virtualItem.index}
              className="dsm-list-item dsm-virtual-item"
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                width: '100%',
                transform: `translateY(${virtualItem.start}px)`,
              }}
            >
              {renderItem(item, virtualItem.index)}
            </li>
          )
        })}
      </ul>
    </div>
  )
}

export const listRowStyles = `
.dsm-list-shell {
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-base);
  overflow: hidden;
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}

.dsm-list-header {
  display: grid;
  grid-template-columns: 28px minmax(0, 1fr) 96px 88px 80px 72px;
  align-items: center;
  gap: 12px;
  min-height: 32px;
  padding: 0 12px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l3);
  background: var(--dsw-alias-bg-layer-1);
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}

.dsm-list-header--oldgen {
  grid-template-columns: 28px minmax(0, 1fr) 112px 88px 72px;
}

.dsm-list-header--archive {
  grid-template-columns: 28px minmax(0, 1fr) 96px 88px 104px;
}

.dsm-list-header--attachments {
  grid-template-columns: 28px minmax(0, 1fr) 96px 88px 72px;
}

.dsm-list-header--search {
  grid-template-columns: minmax(0, 1fr) 88px 80px;
}

.dsm-col-right {
  text-align: right;
  justify-self: end;
}

.dsm-list {
  margin: 0;
  padding: 0;
  list-style: none;
}

.dsm-virtual-scroll {
  overflow-y: auto;
  overscroll-behavior: contain;
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}

.dsm-virtual-list {
  width: 100%;
}

.dsm-list-item + .dsm-list-item {
  border-top: 0.5px solid var(--dsw-alias-border-l3);
}

.dsm-virtual-item {
  border-top: 0.5px solid var(--dsw-alias-border-l3);
}

.dsm-virtual-item[data-index='0'] {
  border-top: 0;
}

.dsm-list-row {
  display: grid;
  grid-template-columns: 28px minmax(0, 1fr) 96px 88px 80px 72px;
  align-items: center;
  gap: 12px;
  min-height: 40px;
  padding: 8px 12px;
  cursor: pointer;
  transition: background-color var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}

.dsm-list-row--oldgen {
  grid-template-columns: 28px minmax(0, 1fr) 112px 88px 72px;
}

.dsm-list-row--archive {
  grid-template-columns: 28px minmax(0, 1fr) 96px 88px 104px;
}

.dsm-list-row--attachments {
  grid-template-columns: 28px minmax(0, 1fr) 96px 88px 72px;
}

.dsm-list-row--search {
  grid-template-columns: minmax(0, 1fr) auto;
}

.dsm-list-row[data-disabled='true'] {
  cursor: default;
}

.dsm-list-row[data-selected='true'] {
  background: var(--dsw-alias-bg-multi-select);
}

@media (hover: hover) {
  .dsm-list-row:not([data-disabled='true']):not([data-selected='true']):hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}

.dsm-row-main {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.dsm-row-title-line {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.dsm-row-title {
  font-size: 14px;
  font-weight: 400;
  line-height: 20px;
  color: var(--dsw-alias-label-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dsm-row-id {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  white-space: nowrap;
}

.dsm-row-hint {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}

.dsm-row-version {
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.dsm-row-size {
  font-size: 13px;
  font-weight: 500;
  line-height: 20px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary);
  text-align: right;
  white-space: nowrap;
}

.dsm-row-time {
  font-size: 12px;
  line-height: 18px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-tertiary);
  text-align: right;
  white-space: nowrap;
}

.dsm-row-actions {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 4px;
}

.dsm-drawer {
  padding: 4px 12px 12px 48px;
  border-top: 0.5px solid var(--dsw-alias-border-l3);
  background: var(--dsw-alias-bg-layer-1);
}

.dsm-drawer-meta {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px 0;
}

.dsm-drawer-meta + .dsm-sublist,
.dsm-drawer-meta + .dsm-skeleton-list,
.dsm-drawer-meta + .dsm-banner,
.dsm-drawer-meta + .dsm-empty {
  margin-top: 4px;
  padding-top: 8px;
  border-top: 0.5px solid var(--dsw-alias-border-l3);
}

.dsm-drawer-meta-row {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
  font-size: 12px;
  line-height: 18px;
}

.dsm-drawer-meta-label {
  flex: none;
  color: var(--dsw-alias-label-tertiary);
}

.dsm-drawer-meta-value {
  min-width: 0;
  color: var(--dsw-alias-label-secondary);
  overflow-wrap: anywhere;
  user-select: text;
}

.dsm-sublist {
  margin: 0;
  padding: 0;
  list-style: none;
}

.dsm-subrow {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 88px 88px;
  align-items: center;
  gap: 12px;
  min-height: 32px;
  padding: 4px 0;
  font-size: 13px;
  line-height: 20px;
}

.dsm-subrow--event {
  grid-template-columns: 64px minmax(0, 1fr) 88px;
}

.dsm-subrow + .dsm-subrow {
  border-top: 0.5px solid var(--dsw-alias-border-l3);
}

.dsm-subrow-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-primary);
}

.dsm-subrow-size {
  text-align: right;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary);
}

.dsm-drawer-foot {
  margin: 8px 0 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@media (max-width: 767px) {
  .dsm-list-header,
  .dsm-list-row,
  .dsm-list-header--oldgen,
  .dsm-list-row--oldgen,
  .dsm-list-header--attachments,
  .dsm-list-row--attachments {
    grid-template-columns: 28px minmax(0, 1fr) 76px 64px;
  }
  .dsm-list-header--archive,
  .dsm-list-row--archive {
    grid-template-columns: 28px minmax(0, 1fr) 76px 104px;
  }
  .dsm-col-ver,
  .dsm-col-time,
  .dsm-row-version,
  .dsm-row-time {
    display: none;
  }
  .dsm-drawer {
    padding-left: 20px;
  }
  .dsm-subrow--event {
    grid-template-columns: 56px minmax(0, 1fr);
  }
}

@media (prefers-reduced-motion: reduce) {
  .dsm-list-row {
    transition: none;
  }
}
`
