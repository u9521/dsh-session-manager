import {
  createContext,
  useContext,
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

const PortalComponentContext = createContext<DocumentPortalComponent | null>(
  null,
)

export interface PortalProviderProps {
  /** Host-supplied portal factory; when absent modals render in place. */
  useDocumentPortal?: DocumentPortalFactory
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
  const portalComponent = useDocumentPortal ? useDocumentPortal() : null
  return (
    <PortalComponentContext.Provider value={portalComponent}>
      {children}
    </PortalComponentContext.Provider>
  )
}

/** Read the portal component supplied by the nearest {@link PortalProvider}. */
export function useDocumentPortalComponent(): DocumentPortalComponent | null {
  return useContext(PortalComponentContext)
}
