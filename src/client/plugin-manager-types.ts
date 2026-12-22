/**
 * Type-only ambient declarations matching upstream DSH 0.3.0-rc.3
 * `@deepseek-ai/dsh-client-ui-plugin-manager/client`.
 *
 * Kept local so the plugin keeps strict typing without adding an uninstalled
 * devDependency or altering `pnpm-lock.yaml`.
 */

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotMap {
    /**
     * Per-bundle configuration/settings view rendered inside the Plugin Manager
     * detail page (`<section data-plugin-config>`).
     */
    'plugins.bundle.config': {
      kind: 'keyed'
      scope: 'root'
      owner: { readonly view: 'summary' | 'page' }
    }
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Optional navigation service exposed by the host Plugin Manager. */
    pluginNavigation?: {
      openBundle(packageName: string): void
      openItem(id: string): void
      openList(): void
    }
  }
}

export {}
