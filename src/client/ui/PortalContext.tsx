import {
  createContext,
  useContext,
  useEffect,
  type ComponentType,
  type ReactNode,
} from 'react'

export interface DocumentPortalProps {
  readonly children?: ReactNode
  readonly onKeyDown?: (event: KeyboardEvent) => void
  readonly onKeyDownCapture?: (event: KeyboardEvent) => void
}

export type DocumentPortalComponent = ComponentType<DocumentPortalProps>
export type DocumentPortalFactory = () => DocumentPortalComponent

/**
 * Inline mounting used when a modal renders without a PortalProvider (unit tests).
 * Forwards document keydown events like the host document portal does.
 */
const InlineDocumentPortal: DocumentPortalComponent = ({
  children,
  onKeyDown,
  onKeyDownCapture,
}) => {
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      onKeyDown?.(event)
    }
    const handleKeyDownCapture = (event: KeyboardEvent): void => {
      onKeyDownCapture?.(event)
    }
    document.addEventListener('keydown', handleKeyDown)
    if (onKeyDownCapture !== undefined) {
      document.addEventListener('keydown', handleKeyDownCapture, true)
    }
    return () => {
      document.removeEventListener('keydown', handleKeyDown)
      if (onKeyDownCapture !== undefined) {
        document.removeEventListener('keydown', handleKeyDownCapture, true)
      }
    }
  }, [onKeyDown, onKeyDownCapture])
  return <>{children}</>
}

const PortalComponentContext =
  createContext<DocumentPortalComponent>(InlineDocumentPortal)

export interface PortalProviderProps {
  /** Host-supplied portal factory injected by the slot renderer. */
  useDocumentPortal: DocumentPortalFactory
  children: ReactNode
}

/**
 * Supplies the host document portal to nested modals so they can mount above
 * host chrome with working pointer events and top-inset clearance.
 */
export function PortalProvider({
  useDocumentPortal,
  children,
}: PortalProviderProps) {
  const portalComponent = useDocumentPortal()
  return (
    <PortalComponentContext.Provider value={portalComponent}>
      {children}
    </PortalComponentContext.Provider>
  )
}

/** Read the portal component supplied by the nearest {@link PortalProvider}. */
export function useDocumentPortalComponent(): DocumentPortalComponent {
  return useContext(PortalComponentContext)
}
