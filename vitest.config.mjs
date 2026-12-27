import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

// Minimal runtime stubs and source aliases for DSH 0.4.0-rc.1 client packages:
// - Published lib/client.js files of dsh-client-locale, dsh-client-ui-renderer,
//   and dsh-client-ui-slots are window.__ModuleLoader__ closure bundles rather
//   than ESM, so resolve aliases below point /client imports at their TypeScript
//   source entrypoints.
// - Those source entrypoints (and renderer's bind.ts) import packages that are
//   only devDependencies of the upstream packages and are not installed in this
//   plugin workspace: @deepseek-ai/dsh-client-ui-primitives and
//   use-sync-external-store/shim/with-selector.
// - @deepseek-ai/dsh-client-store's real engine imports zustand and immer, which
//   are likewise upstream devDependencies and unavailable here, so a minimal
//   defineStore stub preserving 0.4 whole-value JSON persistence is kept.
const STUB_MODULES = {
  '@deepseek-ai/dsh-client-ui-primitives/client':
    'export const IconChevronDownOutlineRegular = () => null; export const Menu = () => null;',
  '@deepseek-ai/dsh-client-store': [
    'const cloneDraft = (value) => {',
    '  if (value === null || typeof value !== "object") return value;',
    '  if (Array.isArray(value)) return value.map(cloneDraft);',
    '  if (value instanceof Set) return new Set(Array.from(value, cloneDraft));',
    '  if (value instanceof Map) return new Map(Array.from(value, ([k, v]) => [k, cloneDraft(v)]));',
    '  if (value instanceof Date) return new Date(value.getTime());',
    '  const out = {};',
    '  for (const key of Object.keys(value)) out[key] = cloneDraft(value[key]);',
    '  return out;',
    '};',
    'export const defineStore = (spec) => ({',
    '  spec,',
    '  create(scopeKey) {',
    '    const persistKey =',
    '      spec.persist === undefined',
    '        ? undefined',
    '        : scopeKey === undefined',
    '          ? spec.persist',
    '          : `${spec.persist}.${scopeKey}`;',
    '    let state = spec.init();',
    '    if (persistKey !== undefined && typeof localStorage !== "undefined") {',
    '      try {',
    '        const raw = localStorage.getItem(persistKey);',
    '        if (raw !== null) state = JSON.parse(raw);',
    '      } catch {}',
    '    }',
    '    const listeners = new Set();',
    '    const notify = () => {',
    '      for (const listener of [...listeners]) {',
    '        try {',
    '          listener();',
    '        } catch {}',
    '      }',
    '    };',
    '    const actions = {};',
    '    for (const key of Object.keys(spec.actions || {})) {',
    '      const mutator = spec.actions[key];',
    '      actions[key] = (...params) => {',
    '        const draft = cloneDraft(state);',
    '        mutator(draft, ...params);',
    '        state = draft;',
    '        if (persistKey !== undefined && typeof localStorage !== "undefined") {',
    '          try {',
    '            localStorage.setItem(persistKey, JSON.stringify(state));',
    '          } catch {}',
    '        }',
    '        notify();',
    '      };',
    '    }',
    '    return {',
    '      actions,',
    '      getSnapshot: () => state,',
    '      subscribe: (fn) => {',
    '        listeners.add(fn);',
    '        return () => {',
    '          listeners.delete(fn);',
    '        };',
    '      },',
    '      clearPersisted: () => {',
    '        if (persistKey === undefined || typeof localStorage === "undefined") return;',
    '        try {',
    '          localStorage.removeItem(persistKey);',
    '        } catch {}',
    '      },',
    '    };',
    '  },',
    '});',
  ].join('\n'),
  'use-sync-external-store/shim/with-selector': [
    'import * as React from "react";',
    'export function useSyncExternalStoreWithSelector(subscribe, getSnapshot, getServerSnapshot, selector, isEqual) {',
    '  const prev = React.useRef({ has: false, val: undefined });',
    '  return React.useSyncExternalStore(subscribe, () => {',
    '    const next = selector(getSnapshot());',
    '    if (prev.current.has && isEqual && isEqual(prev.current.val, next)) return prev.current.val;',
    '    prev.current = { has: true, val: next };',
    '    return next;',
    '  }, getServerSnapshot ? () => selector(getServerSnapshot()) : undefined);',
    '}',
  ].join('\n'),
}

const fromRoot = (relativePath) =>
  fileURLToPath(new URL(relativePath, import.meta.url))

function stubUninstalledDshDeps() {
  return {
    name: 'stub-uninstalled-dsh-deps',
    enforce: 'pre',
    resolveId(id) {
      if (id in STUB_MODULES) return `\0stub:${id}`
    },
    load(id) {
      if (id.startsWith('\0stub:')) {
        return STUB_MODULES[id.slice('\0stub:'.length)]
      }
    },
  }
}

export default defineConfig({
  plugins: [stubUninstalledDshDeps()],
  resolve: {
    // Upstream source entrypoints (see note above); lib/client.js is a
    // window.__ModuleLoader__ bundle that cannot be imported as ESM.
    alias: {
      '@deepseek-ai/dsh-client-ui-slots/client': fromRoot(
        './node_modules/@deepseek-ai/dsh-client-ui-slots/src/client/index.ts',
      ),
      '@deepseek-ai/dsh-client-ui-renderer/client': fromRoot(
        './node_modules/@deepseek-ai/dsh-client-ui-renderer/src/client/index.ts',
      ),
      '@deepseek-ai/dsh-client-locale/client': fromRoot(
        './node_modules/@deepseek-ai/dsh-client-locale/src/client/index.ts',
      ),
    },
  },
  test: {
    include: ['test/**/*.vitest.{ts,tsx}'],
    passWithNoTests: true,
  },
})
