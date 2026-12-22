/**
 * tsdown config — the two DSH plugin artifacts, built locally.
 *
 * DSH plugins ship two halves:
 *
 *   1. `lib/index.js` — the host half. ESM, loaded by the node Loader from a
 *      real install, so every `@deepseek-ai/*` package stays an import.
 *   2. `lib/client.js` — the browser half. A CJS closure factory registered on
 *      `window.__ModuleLoader__.load({ id, factory })`; the shell's platform
 *      modules stay `require()` calls into the frozen module table and
 *      everything else is inlined.
 *
 * Upstream implements (2) as a large workspace preset (`packages/client/
 * tsdown.client.ts`) whose CSS-Modules, `?inline`, and bundle-input-isolation
 * machinery exists for plugin packages that own stylesheet files. This plugin
 * owns none — its CSS is a string injected from a plugin effect — so only the
 * artifact contract is restated here, plus a purity gate that fails the build
 * instead of silently inlining a module the shell already shares.
 */
import { isBuiltin } from 'node:module'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'tsdown'

const ID = 'dsh-session-manager'

/**
 * Module specifiers provided to client plugins through the frozen module table.
 *
 * This is the baseline table available to every client plugin; a specifier
 * missing here is INLINED unless listed in `dsh.client.external`, which is why
 * the purity gate below refuses unknown `@deepseek-ai/*` imports instead of
 * duplicating a runtime identity.
 *
 * In DSH 0.3.0-rc.x:
 * - `@deepseek-ai/dsh-client-web` (`getStaticModules()`) seeds
 *   `@deepseek-ai/cordis`, `zod`, and `@deepseek-ai/dsh-client-store`.
 * - `@deepseek-ai/dsh-client-ui-react` (an `immediately: true` composition row)
 *   provides `react`, `react/jsx-runtime`, `react-dom`, `react-dom/client`,
 *   and `@tanstack/react-virtual`.
 * - `@deepseek-ai/dsh-client-ui-slots` and the other injected client plugins are
 *   cordis services, NOT module-table entries: collaborate through `ctx` and
 *   keep imports type-only.
 *
 * Verified against DSH 0.3.0-rc.3 (`@deepseek-ai/dsh-web-frontend` +
 * `@deepseek-ai/dsh-client-ui-react` + `@deepseek-ai/dsh/docs/subsystems/client-modules.md`).
 */
const PLATFORM_MODULES = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  'zod',
  '@tanstack/react-virtual',
  '@deepseek-ai/dsh-client-store',
]

/** This package's own extra module-table requests (`dsh.client.external`). */
const REQUESTED_MODULES = (() => {
  const manifest = JSON.parse(
    readFileSync(
      fileURLToPath(new URL('./package.json', import.meta.url)),
      'utf8',
    ),
  )
  return manifest.dsh?.client?.external ?? []
})()

const CLIENT_EXTERNALS = new Set([...PLATFORM_MODULES, ...REQUESTED_MODULES])

const isPlatformModule = (specifier) => CLIENT_EXTERNALS.has(specifier)
const isDshPackage = (specifier) => specifier.startsWith('@deepseek-ai/')

/**
 * Peer dependencies that the host process already provides, and therefore must
 * NOT be inlined into the host artifact. `zod` is listed for symmetry with the
 * sibling plugins: a second copy would mean two class identities in one
 * process, and DSH decides routing and presentation with `instanceof`.
 */
const HOST_PEERS = ['zod']
const isHostPeer = (specifier) =>
  HOST_PEERS.includes(specifier) ||
  HOST_PEERS.some((peer) => specifier.startsWith(`${peer}/`))

/** Fail the build on a cross-plugin value import the module table cannot answer. */
const purityGate = {
  name: 'dsh-client-bundle-purity',
  resolveId(source) {
    if (!isDshPackage(source) || isPlatformModule(source)) return null
    throw new Error(
      `client bundle purity: "${source}" is neither a shell platform module nor ` +
        `${ID}'s dsh.client.external — a cross-plugin value import would inline a ` +
        'duplicate runtime instance. Collaborate through cordis services instead ' +
        '(type-only imports are erased and never reach this gate).',
    )
  },
}

/** The host half: ESM, every DSH package and host-provided peer external. */
const host = {
  name: ID,
  entry: { index: 'lib/types/index.js' },
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: false,
  deps: {
    neverBundle: (specifier) =>
      isDshPackage(specifier) || isHostPeer(specifier),
    alwaysBundle: (specifier) =>
      !isBuiltin(specifier) &&
      !isDshPackage(specifier) &&
      !isHostPeer(specifier),
  },
}

/** The subpath query backend (`dsh-session-manager/query`): ESM host plugin. */
const query = {
  name: `${ID}/query`,
  entry: { query: 'lib/types/query.js' },
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: false,
  deps: {
    neverBundle: (specifier) =>
      isDshPackage(specifier) || isHostPeer(specifier),
    alwaysBundle: (specifier) =>
      !isBuiltin(specifier) &&
      !isDshPackage(specifier) &&
      !isHostPeer(specifier),
  },
}

/** The browser half: the closure factory the shell's module loader materializes. */
const client = {
  name: `${ID}/client`,
  entry: { client: 'lib/types/client/index.js' },
  outDir: 'lib',
  format: 'cjs',
  platform: 'browser',
  inputOptions: { platform: 'browser' },
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  sourcemap: true,
  clean: false,
  deps: {
    neverBundle: isPlatformModule,
    alwaysBundle: (specifier) => !isPlatformModule(specifier),
  },
  plugins: [purityGate],
  outputOptions: {
    entryFileNames: 'client.js',
    sourcemapExcludeSources: false,
    banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(ID)}, factory: (require) => {`,
    footer: 'return module.exports; } });',
    intro: 'var module = { exports: {} }; var exports = module.exports;',
  },
}

/** Isolated SQLite worker thread: ESM, pure Node, zero `@deepseek-ai/*` deps. */
const queryWorker = {
  name: `${ID}/query-worker`,
  entry: { 'query-worker': 'lib/types/server/query/worker.js' },
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: false,
  deps: {
    neverBundle: (specifier) =>
      isDshPackage(specifier) || isHostPeer(specifier),
    alwaysBundle: (specifier) =>
      !isBuiltin(specifier) &&
      !isDshPackage(specifier) &&
      !isHostPeer(specifier),
  },
}

export default defineConfig([host, query, queryWorker, client])
