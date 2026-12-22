import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  type ReactNode,
  type RefObject,
} from 'react'
import { IconButton } from './IconButton.tsx'
import { IconClose } from './Icons.tsx'
import {
  useDocumentPortalComponent,
  type DocumentPortalFactory,
} from './PortalContext.tsx'
import { Z_INDEX } from './z-index.ts'

export type ModalVariant = 'dialog' | 'lightbox'

export interface ModalProps {
  open: boolean
  onClose: () => void
  title?: ReactNode
  titleIcon?: ReactNode
  closeLabel: string
  children: ReactNode
  footer?: ReactNode
  maxWidth?: number
  zIndex?: number
  /** `lightbox` widens the dialog for media previews. */
  variant?: ModalVariant
  /** When false, Escape, mask clicks, and the close button are inert. */
  dismissible?: boolean
  /** Element focused on open; falls back to the first focusable child. */
  initialFocusRef?: RefObject<HTMLElement | null>
  /** Host portal factory; overrides the one provided by PortalProvider. */
  useDocumentPortal?: DocumentPortalFactory
  className?: string
  /** Native capture-phase keydown hook forwarded to the portal or document. */
  onKeyDownCapture?: (event: KeyboardEvent) => void
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

// The same native keydown can be observed twice: once by the portal's
// document-level listener and again by the content's React handler (or the
// document listener used when no portal exists). Marking the event keeps the
// focus trap and Escape handling to exactly one run per keystroke without
// retaining events in memory.
const handledKeyEvents = new WeakSet<KeyboardEvent>()

function getFocusableElements(root: HTMLElement): HTMLElement[] {
  return Array.from(
    root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
  ).filter(
    (el) =>
      el.closest('[hidden]') === null &&
      el.getAttribute('aria-hidden') !== 'true',
  )
}

/**
 * Modal dialog primitive with an explicit focus trap, Escape-to-close,
 * focus restoration to the previously active element, and optional host
 * document portal mounting.
 */
export function Modal({
  open,
  onClose,
  title,
  titleIcon,
  closeLabel,
  children,
  footer,
  maxWidth,
  zIndex = Z_INDEX.MODAL,
  variant = 'dialog',
  dismissible = true,
  initialFocusRef,
  useDocumentPortal,
  className,
  onKeyDownCapture,
}: ModalProps) {
  const titleId = useId()
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const wasOpenRef = useRef(false)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const dismissibleRef = useRef(dismissible)
  dismissibleRef.current = dismissible
  const openRef = useRef(open)
  openRef.current = open

  const contextPortal = useDocumentPortalComponent()
  const localPortal = useDocumentPortal ? useDocumentPortal() : null
  const Portal = localPortal ?? contextPortal

  const handleDocumentKeyDown = useRef((event: KeyboardEvent): void => {
    if (!openRef.current || handledKeyEvents.has(event)) return
    handledKeyEvents.add(event)

    if (event.key === 'Escape') {
      if (dismissibleRef.current) {
        event.preventDefault()
        onCloseRef.current()
      }
      return
    }

    if (event.key !== 'Tab') return
    const root = dialogRef.current
    if (root === null) return
    const focusable = getFocusableElements(root)
    if (focusable.length === 0) {
      // Keep focus on the dialog itself rather than letting Tab escape to
      // background page controls.
      event.preventDefault()
      root.focus()
      return
    }
    const first = focusable[0]
    const last = focusable[focusable.length - 1]
    if (first === undefined || last === undefined) return
    const active = document.activeElement
    if (event.shiftKey) {
      // Wrap backward from the first control (or from outside the dialog)
      // onto the last one.
      if (
        active === first ||
        active === root ||
        active === null ||
        !root.contains(active)
      ) {
        event.preventDefault()
        last.focus()
      }
    } else if (active === last || active === null || !root.contains(active)) {
      // Wrap forward from the last control (or from outside the dialog) onto
      // the first one.
      event.preventDefault()
      first.focus()
    }
  }).current

  useLayoutEffect(() => {
    if (open && !wasOpenRef.current) {
      // Capture the trigger before moving focus so closing can return the user
      // to where they were; a layout effect runs before paint, avoiding a
      // visible focus jump.
      previousFocusRef.current =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null
      wasOpenRef.current = true
      const preferred = initialFocusRef?.current
      if (
        preferred !== undefined &&
        preferred !== null &&
        preferred.isConnected
      ) {
        preferred.focus()
      } else if (dialogRef.current !== null) {
        // Fall back to the first focusable control, or the dialog container
        // itself (tabIndex=-1) when the body has no interactive content.
        const focusable = getFocusableElements(dialogRef.current)
        const fallbackTarget = focusable[0] ?? dialogRef.current
        fallbackTarget.focus()
      }
      return
    }
    if (!open && wasOpenRef.current) {
      wasOpenRef.current = false
      const prev = previousFocusRef.current
      previousFocusRef.current = null
      // Only restore when the original trigger is still mounted; otherwise
      // leave focus where the browser placed it.
      if (prev !== null && prev.isConnected) {
        prev.focus()
      }
    }
  }, [open, initialFocusRef])

  useEffect(() => {
    return () => {
      // Restore focus if the modal unmounts while open (for example, its host
      // overlay is torn down) instead of leaving focus on a detached node.
      if (wasOpenRef.current) {
        wasOpenRef.current = false
        const prev = previousFocusRef.current
        previousFocusRef.current = null
        if (prev !== null && prev.isConnected) {
          prev.focus()
        }
      }
    }
  }, [])

  useEffect(() => {
    if (!open || Portal !== null) return
    // Non-portal fallback: listen on the document directly. The portal path
    // forwards the same handler through DocumentPortalProps, so only one of
    // the two paths is ever active.
    document.addEventListener('keydown', handleDocumentKeyDown)
    if (onKeyDownCapture !== undefined) {
      document.addEventListener('keydown', onKeyDownCapture, true)
    }
    return () => {
      document.removeEventListener('keydown', handleDocumentKeyDown)
      if (onKeyDownCapture !== undefined) {
        document.removeEventListener('keydown', onKeyDownCapture, true)
      }
    }
  }, [open, Portal, handleDocumentKeyDown, onKeyDownCapture])

  if (!open) return null

  const dialogClasses = [
    'dsm-modal-dialog',
    variant === 'lightbox' ? 'dsm-modal-dialog--lightbox' : undefined,
    className,
  ]
    .filter(Boolean)
    .join(' ')

  const hasHeader = title !== undefined || titleIcon !== undefined

  const content = (
    <div
      className="dsm-modal-root"
      role="presentation"
      style={zIndex !== Z_INDEX.MODAL ? { zIndex } : undefined}
      onKeyDown={(event) => {
        handleDocumentKeyDown(event.nativeEvent)
      }}
    >
      <div
        className="dsm-modal-mask"
        aria-hidden="true"
        onClick={() => {
          if (dismissible) onClose()
        }}
      />
      <div
        ref={dialogRef}
        tabIndex={-1}
        className={dialogClasses}
        role="dialog"
        aria-modal="true"
        aria-labelledby={title !== undefined ? titleId : undefined}
        style={
          maxWidth !== undefined
            ? { width: `min(${maxWidth}px, 100%)` }
            : undefined
        }
      >
        {hasHeader ? (
          <div className="dsm-modal-header">
            <h2 className="dsm-modal-title" id={titleId}>
              {titleIcon !== undefined && titleIcon !== null ? (
                <span className="dsm-modal-title-icon" aria-hidden="true">
                  {titleIcon}
                </span>
              ) : null}
              <span>{title}</span>
            </h2>
            <IconButton
              aria-label={closeLabel}
              disabled={!dismissible}
              onClick={() => {
                if (dismissible) onClose()
              }}
              icon={<IconClose />}
            />
          </div>
        ) : null}
        <div className="dsm-modal-body">{children}</div>
        {footer !== undefined && footer !== null ? (
          <div className="dsm-modal-footer">{footer}</div>
        ) : null}
      </div>
    </div>
  )

  if (Portal !== null) {
    return (
      <Portal
        onKeyDown={handleDocumentKeyDown}
        onKeyDownCapture={onKeyDownCapture}
      >
        {content}
      </Portal>
    )
  }

  // Without a portal the modal renders in place, so key events also arrive
  // through React bubbling; handledKeyEvents dedupes them with the document
  // listener installed above.
  return content
}

export const modalStyles = `
.dsm-modal-root {
  pointer-events: auto;
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: max(24px, var(--dsh-frame-overlay-top, 24px)) 24px;
}

.dsm-modal-mask {
  position: absolute;
  inset: 0;
  backdrop-filter: var(--dsw-mask-blur);
}

.dsm-modal-mask::after {
  content: '';
  position: absolute;
  inset: 0;
  background: var(--dsw-alias-bg-mask-1);
  animation: dsm-modal-enter var(--ds-transition-duration) var(--ds-ease-in-out);
}

.dsm-modal-dialog {
  position: relative;
  z-index: 1;
  display: flex;
  flex-direction: column;
  gap: 20px;
  width: min(480px, 100%);
  max-height: calc(100dvh - 48px);
  padding: 0 0 24px;
  overflow: hidden;
  border: 0;
  border-radius: var(--dsw-radius-panel);
  background: var(--dsw-alias-bg-layer-2);
  box-shadow: var(--dsw-elevation-prominent);
  animation: dsm-modal-enter var(--ds-transition-duration) var(--ds-ease-in-out);
}

.dsm-modal-dialog--lightbox {
  width: min(760px, 100%);
}

@keyframes dsm-modal-enter {
  from { opacity: 0; }
  to { opacity: 1; }
}

.dsm-modal-dialog:focus {
  outline: none;
}

.dsm-modal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex: none;
  padding: 24px 24px 0;
}

.dsm-modal-title {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin: 0;
  font-size: 16px;
  font-weight: 500;
  line-height: 24px;
  color: var(--dsw-alias-label-primary);
}

.dsm-modal-title-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 16px;
  height: 24px;
  color: var(--dsw-alias-state-error-primary);
}

.dsm-modal-body {
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-height: 0;
  padding: 0 24px;
  overflow-y: auto;
  overscroll-behavior: contain;
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}

.dsm-modal-desc {
  margin: 0;
  font-size: 14px;
  line-height: 22px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-modal-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  flex: none;
  padding: 0 24px;
}

.dsm-lightbox-body {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 120px;
  max-height: 60vh;
  padding: 12px;
  overflow: auto;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}

.dsm-lightbox-img {
  display: block;
  max-width: 100%;
  max-height: 56vh;
  object-fit: contain;
  border-radius: var(--dsw-radius-sm);
}

.dsm-lightbox-id {
  font-family: var(--ds-font-family-code);
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}

@media (prefers-reduced-motion: reduce) {
  .dsm-modal-mask::after,
  .dsm-modal-dialog {
    animation: none;
  }
}
`
