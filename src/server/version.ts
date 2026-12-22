import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGE_NAME = 'dsh-session-manager'

function readOwnVersion(): string {
  let directory = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 6; depth += 1) {
    try {
      const manifest = JSON.parse(
        readFileSync(join(directory, 'package.json'), 'utf8'),
      ) as { name?: unknown; version?: unknown }
      if (
        manifest.name === PACKAGE_NAME &&
        typeof manifest.version === 'string'
      ) {
        return manifest.version
      }
    } catch {
      // Unreadable or invalid manifest; keep walking up.
    }
    const parent = dirname(directory)
    if (parent === directory) break
    directory = parent
  }
  return '0.0.0'
}

/** Plugin package version, resolved from the nearest matching `package.json`. */
export const PLUGIN_VERSION = readOwnVersion()
