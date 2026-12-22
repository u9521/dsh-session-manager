// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useState } from 'react'
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react'
import { createSessionManagerUiStore } from '../src/client/panel/ui-store.ts'
import { Modal } from '../src/client/ui/Modal.tsx'
import {
  PortalProvider,
  type DocumentPortalProps,
} from '../src/client/ui/PortalContext.tsx'
import { ConfirmDialog } from '../src/client/ui/ConfirmDialog.tsx'
import { ProgressBar } from '../src/client/ui/ProgressBar.tsx'
import { Banner, type BannerVariant } from '../src/client/ui/Banner.tsx'
import { BatchBar } from '../src/client/ui/BatchBar.tsx'
import { VirtualList } from '../src/client/ui/ListRow.tsx'
import { Tabs } from '../src/client/ui/Tabs.tsx'
import { Z_INDEX } from '../src/client/ui/z-index.ts'
import { SortSelect } from '../src/client/ui/SortSelect.tsx'
import { IconUnarchive } from '../src/client/ui/Icons.tsx'
import {
  compareNullableNumber,
  compareText,
  sortItems,
} from '../src/client/panel/list-sort.ts'
import { invertSelection } from '../src/client/panel/selection.ts'

function installMemoryStorage(): void {
  const data = new Map<string, string>()
  const storage: Storage = {
    get length() {
      return data.size
    },
    clear() {
      data.clear()
    },
    getItem(key) {
      return data.get(key) ?? null
    },
    key(index) {
      return [...data.keys()][index] ?? null
    },
    removeItem(key) {
      data.delete(key)
    },
    setItem(key, value) {
      data.set(key, String(value))
    },
  }
  vi.stubGlobal('localStorage', storage)
}

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

beforeEach(() => {
  vi.restoreAllMocks()
  installMemoryStorage()
  localStorage.clear()
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('createSessionManagerUiStore', () => {
  it('persists only tab and focusedWorkspaceId under dsh.session-manager.tab.v1', () => {
    const definition = createSessionManagerUiStore()
    const store = definition.create()
    expect(store.getSnapshot()).toEqual({
      tab: 'upgrade',
      focusedWorkspaceId: null,
    })

    store.actions.setTab('archive')
    expect(
      JSON.parse(localStorage.getItem('dsh.session-manager.tab.v1') ?? 'null'),
    ).toEqual({ tab: 'archive', focusedWorkspaceId: null })

    store.actions.setFocusedWorkspace('ws-alpha')
    const raw = JSON.parse(
      localStorage.getItem('dsh.session-manager.tab.v1') ?? 'null',
    ) as Record<string, unknown>
    expect(raw).toEqual({ tab: 'archive', focusedWorkspaceId: 'ws-alpha' })
    expect(Object.keys(raw).sort()).toEqual(['focusedWorkspaceId', 'tab'])
    expect(Object.keys(store.getSnapshot()).sort()).toEqual([
      'focusedWorkspaceId',
      'tab',
    ])
  })

  it('notifies subscribers and restores the persisted state after a fresh store creation', () => {
    const listener = vi.fn()
    const store = createSessionManagerUiStore().create()
    const unsubscribe = store.subscribe(listener)
    store.actions.setTab('search')
    store.actions.setFocusedWorkspace('ws-beta')
    expect(listener).toHaveBeenCalledTimes(2)

    const remounted = createSessionManagerUiStore().create()
    expect(remounted.getSnapshot()).toEqual({
      tab: 'search',
      focusedWorkspaceId: 'ws-beta',
    })
    unsubscribe()
    store.actions.setTab('upgrade')
    expect(listener).toHaveBeenCalledTimes(2)
  })
})

describe('Modal', () => {
  it('mounts through the host document portal component instead of document.body', () => {
    const hostSpy = vi.fn()
    const useDocumentPortal = () => {
      return function HostPortal(props: DocumentPortalProps) {
        hostSpy(props)
        return (
          <div
            data-testid="host-portal"
            onKeyDown={(event) => props.onKeyDown?.(event.nativeEvent)}
            onKeyDownCapture={(event) =>
              props.onKeyDownCapture?.(event.nativeEvent)
            }
          >
            {props.children}
          </div>
        )
      }
    }
    render(
      <PortalProvider useDocumentPortal={useDocumentPortal}>
        <Modal
          open
          onClose={vi.fn()}
          title="Portal dialog"
          closeLabel="Close dialog"
        >
          <p>portal body</p>
        </Modal>
      </PortalProvider>,
    )
    expect(hostSpy).toHaveBeenCalled()
    const host = screen.getByTestId('host-portal')
    expect(within(host).getByRole('dialog')).toBeTruthy()
    expect(host.querySelector('.dsm-modal-root')).not.toBeNull()
    expect(document.body.querySelector(':scope > .dsm-modal-root')).toBeNull()
  })

  it('closes on Escape and traps Tab / Shift+Tab focus with focus restoration', () => {
    const outside = document.createElement('button')
    outside.textContent = 'opener'
    document.body.appendChild(outside)
    outside.focus()

    const onClose = vi.fn()
    const renderModal = (open: boolean) => (
      <Modal
        open={open}
        onClose={onClose}
        title="Focus dialog"
        closeLabel="Close dialog"
      >
        <button type="button">Alpha action</button>
        <button type="button">Beta action</button>
      </Modal>
    )
    const { rerender } = render(renderModal(false))
    rerender(renderModal(true))

    const dialog = screen.getByRole('dialog')
    const buttons = within(dialog).getAllByRole('button')
    const first = buttons[0] as HTMLButtonElement
    const last = buttons[buttons.length - 1] as HTMLButtonElement
    expect(document.activeElement).toBe(first)

    last.focus()
    fireEvent.keyDown(last, { key: 'Tab' })
    expect(document.activeElement).toBe(first)

    first.focus()
    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(last)

    fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)

    rerender(renderModal(false))
    expect(document.activeElement).toBe(outside)
    outside.remove()
  })

  it('exposes the shared z-index constants and applies a custom zIndex', () => {
    expect(Z_INDEX.MODAL).toBe(1000)
    expect(Z_INDEX.LIGHTBOX).toBe(1100)
    expect(Z_INDEX.TOAST).toBe(1200)

    render(
      <Modal
        open
        onClose={vi.fn()}
        title="Lightbox"
        closeLabel="Close dialog"
        zIndex={Z_INDEX.LIGHTBOX}
        variant="lightbox"
      >
        <p>lightbox</p>
      </Modal>,
    )
    const root = document.querySelector('.dsm-modal-root') as HTMLElement
    expect(root.style.zIndex).toBe('1100')
  })
})

describe('ConfirmDialog', () => {
  const baseProps = {
    title: 'Delete 3 archived sessions and cascade items',
    closeLabel: 'Close dialog',
    cancelLabel: 'Keep sessions',
    confirmLabel: 'Delete forever',
    onCancel: vi.fn(),
  }

  it('enforces the L1 five-second countdown, blocks clicks and Enter, and announces once', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const onConfirm = vi.fn()
    render(
      <ConfirmDialog
        {...baseProps}
        level="L1"
        open
        countdownSeconds={5}
        countdownLabel={(seconds) => 'Delete forever (' + seconds + ')'}
        countdownReadyAnnouncement="Countdown finished. Permanent deletion can now be confirmed."
        irreversibleText="This cannot be undone."
        onConfirm={onConfirm}
      />,
    )
    const dialog = await screen.findByRole('dialog')
    const confirm = () =>
      within(dialog).getByRole('button', {
        name: /^Delete forever/,
      }) as HTMLButtonElement

    expect(confirm().textContent).toBe('Delete forever (5)')
    expect(confirm().disabled).toBe(true)
    expect(confirm().getAttribute('aria-disabled')).toBe('true')
    expect(document.activeElement).toBe(
      within(dialog).getByRole('button', { name: 'Keep sessions' }),
    )
    expect(dialog.querySelector('.dsm-irreversible-strip')).not.toBeNull()
    expect(within(dialog).getByText('This cannot be undone.')).toBeTruthy()

    fireEvent.click(confirm())
    fireEvent.keyDown(confirm(), { key: 'Enter' })
    expect(onConfirm).not.toHaveBeenCalled()

    const live = dialog.querySelector(
      '.dsm-sr-only[aria-live="polite"]',
    ) as HTMLElement
    expect(live.textContent).toBe('')
    let announcements = 0
    let lastText = ''
    const observer = new MutationObserver(() => {
      const text = live.textContent ?? ''
      if (
        text.includes('Countdown finished') &&
        !lastText.includes('Countdown finished')
      ) {
        announcements += 1
      }
      lastText = text
    })
    observer.observe(live, {
      childList: true,
      characterData: true,
      subtree: true,
    })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
    expect(confirm().textContent).toBe('Delete forever (4)')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000)
    })
    expect(confirm().textContent).toBe('Delete forever')
    expect(confirm().disabled).toBe(false)
    expect(confirm().getAttribute('aria-disabled')).toBeNull()
    expect(live.textContent).toBe(
      'Countdown finished. Permanent deletion can now be confirmed.',
    )
    expect(announcements).toBe(1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })
    expect(announcements).toBe(1)
    observer.disconnect()

    fireEvent.click(confirm())
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('resets the countdown to 5 when countdownResetKey changes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const onConfirm = vi.fn()
    const make = (resetKey: string) => (
      <ConfirmDialog
        {...baseProps}
        level="L1"
        open
        countdownSeconds={5}
        countdownResetKey={resetKey}
        countdownLabel={(seconds) => 'Delete forever (' + seconds + ')'}
        onConfirm={onConfirm}
      />
    )
    const { rerender } = render(make('reset-a'))
    const dialog = await screen.findByRole('dialog')
    expect(
      within(dialog).getByRole('button', { name: 'Delete forever (5)' }),
    ).toBeTruthy()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })
    expect(
      within(dialog).getByRole('button', { name: 'Delete forever (3)' }),
    ).toBeTruthy()

    rerender(make('reset-b'))
    expect(
      within(dialog).getByRole('button', { name: 'Delete forever (5)' }),
    ).toBeTruthy()
  })

  it('renders L2 without a countdown or an aria-live announcement', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const onConfirm = vi.fn()
    render(
      <ConfirmDialog
        {...baseProps}
        level="L2"
        open
        countdownSeconds={5}
        countdownLabel={(seconds) => 'Delete forever (' + seconds + ')'}
        countdownReadyAnnouncement="Countdown finished. Permanent deletion can now be confirmed."
        onConfirm={onConfirm}
      />,
    )
    const dialog = await screen.findByRole('dialog')
    const confirm = within(dialog).getByRole('button', {
      name: 'Delete forever',
    }) as HTMLButtonElement
    expect(confirm.disabled).toBe(false)
    expect(confirm.getAttribute('aria-disabled')).toBeNull()
    expect(dialog.querySelector('.dsm-irreversible-strip')).toBeNull()

    const live = dialog.querySelector(
      '.dsm-sr-only[aria-live="polite"]',
    ) as HTMLElement
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000)
    })
    expect(live.textContent).toBe('')
    fireEvent.click(confirm)
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })
})

describe('ProgressBar', () => {
  it('never exposes aria-valuemax="0" when total is zero', () => {
    render(<ProgressBar value={0} total={0} ariaLabel="Upgrade progress" />)
    const bar = screen.getByRole('progressbar', { name: 'Upgrade progress' })
    expect(bar.getAttribute('aria-valuemax')).toBe('1')
    expect(bar.getAttribute('aria-valuemax')).not.toBe('0')
    expect(bar.getAttribute('aria-valuenow')).toBeNull()
  })

  it('exposes a valid aria-valuenow for normal progress', () => {
    render(<ProgressBar value={3} total={10} ariaLabel="Upgrade progress" />)
    const bar = screen.getByRole('progressbar', { name: 'Upgrade progress' })
    expect(bar.getAttribute('aria-valuemin')).toBe('0')
    expect(bar.getAttribute('aria-valuemax')).toBe('10')
    expect(bar.getAttribute('aria-valuenow')).toBe('3')
  })
})

describe('Banner', () => {
  it('sets role="alert" for error and role="status" for the other variants', () => {
    const cases: readonly [BannerVariant, 'alert' | 'status'][] = [
      ['error', 'alert'],
      ['info', 'status'],
      ['warn', 'status'],
      ['success', 'status'],
    ]
    for (const [variant, role] of cases) {
      const view = render(
        <Banner variant={variant} title={'Banner ' + variant} />,
      )
      expect(screen.getByRole(role).textContent).toContain('Banner ' + variant)
      view.unmount()
    }
  })
})

describe('BatchBar', () => {
  const noop = () => {}

  it('does not render when selectedCount is zero', () => {
    const { container } = render(
      <BatchBar
        selectedCount={0}
        totalSelectable={3}
        summaryText="0 of 3 selected"
        invertLabel="Invert selection"
        selectAllLabel="Select all archived sessions"
        regionLabel="Batch actions"
        onToggleAll={noop}
        onInvert={noop}
        actions={<button type="button">Act</button>}
      />,
    )
    expect(container.firstChild).toBeNull()
    expect(screen.queryByRole('region')).toBeNull()
  })

  it('renders a region with the three-state checkbox and invert selection', () => {
    const onToggleAll = vi.fn()
    const onInvert = vi.fn()
    render(
      <BatchBar
        selectedCount={1}
        totalSelectable={3}
        summaryText="1 of 3 selected"
        invertLabel="Invert selection"
        selectAllLabel="Select all archived sessions"
        regionLabel="Batch actions"
        onToggleAll={onToggleAll}
        onInvert={onInvert}
        actions={<button type="button">Act</button>}
      />,
    )
    expect(screen.getByRole('region', { name: 'Batch actions' })).toBeTruthy()
    const checkbox = screen.getByLabelText(
      'Select all archived sessions',
    ) as HTMLInputElement
    expect(checkbox.indeterminate).toBe(true)
    expect(checkbox.checked).toBe(false)
    expect(checkbox.getAttribute('aria-checked')).toBe('mixed')
    fireEvent.click(checkbox)
    expect(onToggleAll).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Invert selection' }))
    expect(onInvert).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Act' })).toBeTruthy()
  })

  it('shows a checked select-all checkbox when everything is selected', () => {
    render(
      <BatchBar
        selectedCount={3}
        totalSelectable={3}
        summaryText="3 of 3 selected"
        invertLabel="Invert selection"
        selectAllLabel="Select all archived sessions"
        regionLabel="Batch actions"
        onToggleAll={noop}
        onInvert={noop}
        actions={null}
      />,
    )
    const checkbox = screen.getByLabelText(
      'Select all archived sessions',
    ) as HTMLInputElement
    expect(checkbox.checked).toBe(true)
    expect(checkbox.indeterminate).toBe(false)
  })

  it('disables the tri-state select-all and invert buttons when disabled', () => {
    const onToggleAll = vi.fn()
    const onInvert = vi.fn()
    render(
      <BatchBar
        selectedCount={1}
        totalSelectable={3}
        summaryText="1 of 3 selected"
        invertLabel="Invert selection"
        selectAllLabel="Select all archived sessions"
        regionLabel="Batch actions"
        onToggleAll={onToggleAll}
        onInvert={onInvert}
        actions={<button type="button">Act</button>}
        disabled
      />,
    )
    const checkbox = screen.getByLabelText(
      'Select all archived sessions',
    ) as HTMLInputElement
    const invert = screen.getByRole('button', {
      name: 'Invert selection',
    }) as HTMLButtonElement
    expect(checkbox.disabled).toBe(true)
    expect(invert.disabled).toBe(true)
    fireEvent.click(invert)
    expect(onInvert).not.toHaveBeenCalled()
    expect(onToggleAll).not.toHaveBeenCalled()
  })
})

describe('SortSelect', () => {
  it('renders options and reports the selected value through onChange', () => {
    const onChange = vi.fn()
    const options = [
      { value: 'size-desc', label: 'Sorted by size (desc)' },
      { value: 'title-asc', label: 'Title (A–Z)' },
      { value: 'title-desc', label: 'Title (Z–A)' },
    ] as const
    render(
      <SortSelect
        value="size-desc"
        options={options}
        ariaLabel="Sort list"
        onChange={onChange}
      />,
    )
    const select = screen.getByRole('combobox', {
      name: 'Sort list',
    }) as HTMLSelectElement
    expect(select.value).toBe('size-desc')
    expect(
      Array.from(select.options).map((option) => [
        option.value,
        option.textContent,
      ]),
    ).toEqual([
      ['size-desc', 'Sorted by size (desc)'],
      ['title-asc', 'Title (A–Z)'],
      ['title-desc', 'Title (Z–A)'],
    ])
    fireEvent.change(select, { target: { value: 'title-asc' } })
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith('title-asc')
  })

  it('forwards the disabled state to the select element', () => {
    render(
      <SortSelect
        value="size-desc"
        options={[{ value: 'size-desc', label: 'Sorted by size (desc)' }]}
        ariaLabel="Sort list"
        onChange={vi.fn()}
        disabled
      />,
    )
    const select = screen.getByRole('combobox', {
      name: 'Sort list',
    }) as HTMLSelectElement
    expect(select.disabled).toBe(true)
  })
})

describe('list-sort helpers', () => {
  it('compares display text deterministically', () => {
    expect(compareText('Alpha', 'Beta')).toBeLessThan(0)
    expect(compareText('Beta', 'Alpha')).toBeGreaterThan(0)
    expect(compareText('Alpha', 'Alpha')).toBe(0)
  })

  it('places null and undefined after concrete numbers in both directions', () => {
    expect(compareNullableNumber(1, 2, 'asc')).toBeLessThan(0)
    expect(compareNullableNumber(1, 2, 'desc')).toBeGreaterThan(0)
    expect(compareNullableNumber(null, 2, 'asc')).toBeGreaterThan(0)
    expect(compareNullableNumber(null, 2, 'desc')).toBeGreaterThan(0)
    expect(compareNullableNumber(2, undefined, 'asc')).toBeLessThan(0)
    expect(compareNullableNumber(2, undefined, 'desc')).toBeLessThan(0)
    expect(compareNullableNumber(null, undefined, 'asc')).toBe(0)
    expect(compareNullableNumber(undefined, null, 'desc')).toBe(0)
  })

  it('sorts a shallow copy without mutating the input array', () => {
    const items = [3, 1, 2]
    const sorted = sortItems(items, (a, b) => a - b)
    expect(sorted).toEqual([1, 2, 3])
    expect(items).toEqual([3, 1, 2])
    expect(sorted).not.toBe(items)
  })
})

describe('invertSelection', () => {
  it('returns the complement of the selection over selectable ids only', () => {
    const selected = new Set(['a', 'hidden'])
    const next = invertSelection(selected, ['a', 'b', 'c'])
    expect([...next]).toEqual(['b', 'c'])
    expect(next.has('hidden')).toBe(false)
  })

  it('selects every selectable id when nothing is selected and clears when all are selected', () => {
    expect([...invertSelection(new Set(), ['a', 'b'])]).toEqual(['a', 'b'])
    expect([...invertSelection(new Set(['a', 'b']), ['a', 'b'])]).toEqual([])
    expect([...invertSelection(new Set(['a']), [])]).toEqual([])
  })
})

describe('IconUnarchive', () => {
  it('renders an accessible decorative SVG with the unarchive arrow', () => {
    const { container } = render(<IconUnarchive />)
    const svg = container.querySelector('svg')
    expect(svg).not.toBeNull()
    expect(svg?.getAttribute('viewBox')).toBe('0 0 16 16')
    expect(svg?.getAttribute('width')).toBe('16')
    expect(svg?.getAttribute('height')).toBe('16')
    expect(svg?.getAttribute('stroke')).toBe('currentColor')
    expect(svg?.getAttribute('aria-hidden')).toBe('true')
    expect(svg?.querySelectorAll('path')).toHaveLength(4)
    expect(svg?.querySelector('path[d="M8 12.2V7.6"]')).not.toBeNull()
    expect(
      svg?.querySelector('path[d="M5.8 9.6L8 7.4L10.2 9.6"]'),
    ).not.toBeNull()
  })
})

describe('VirtualList', () => {
  it('renders at most 200 items normally without a virtual scroll container', () => {
    const items = Array.from({ length: 200 }, (_, index) => 'item-' + index)
    render(<VirtualList items={items} renderItem={(item) => item} />)
    expect(document.querySelector('.dsm-virtual-scroll')).toBeNull()
    expect(document.querySelectorAll('.dsm-list-item')).toHaveLength(200)
  })

  it('virtualizes more than 200 items in a .dsm-virtual-scroll container', () => {
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(800)
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(480)
    const items = Array.from({ length: 250 }, (_, index) => 'item-' + index)
    render(<VirtualList items={items} renderItem={(item) => item} />)
    expect(document.querySelector('.dsm-virtual-scroll')).not.toBeNull()
    const mounted = document.querySelectorAll('.dsm-virtual-item').length
    expect(mounted).toBeGreaterThan(0)
    expect(mounted).toBeLessThan(250)
    expect(screen.queryByText('item-249')).toBeNull()
  })
})

describe('Tabs', () => {
  function TabsHarness() {
    const [active, setActive] = useState('one')
    return (
      <Tabs
        tabs={[
          { id: 'one', label: 'One' },
          { id: 'two', label: 'Two' },
          { id: 'three', label: 'Three' },
        ]}
        activeTab={active}
        onChange={setActive}
        ariaLabel="Sections"
        baseId="sections"
      />
    )
  }

  it('switches tabs with ArrowRight, ArrowLeft, Home, and End', () => {
    render(<TabsHarness />)
    const tab = (name: string) =>
      screen.getByRole('tab', { name }) as HTMLButtonElement

    expect(tab('One').getAttribute('aria-selected')).toBe('true')
    tab('One').focus()
    fireEvent.keyDown(tab('One'), { key: 'ArrowRight' })
    expect(tab('Two').getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(tab('Two'))

    fireEvent.keyDown(tab('Two'), { key: 'ArrowRight' })
    expect(tab('Three').getAttribute('aria-selected')).toBe('true')

    fireEvent.keyDown(tab('Three'), { key: 'ArrowLeft' })
    expect(tab('Two').getAttribute('aria-selected')).toBe('true')

    fireEvent.keyDown(tab('Two'), { key: 'End' })
    expect(tab('Three').getAttribute('aria-selected')).toBe('true')

    fireEvent.keyDown(tab('Three'), { key: 'Home' })
    expect(tab('One').getAttribute('aria-selected')).toBe('true')
  })
})
