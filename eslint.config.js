import js from '@eslint/js'
import globals from 'globals'
import ts from 'typescript-eslint'
import { defineConfig } from 'eslint/config'

/**
 * Flat ESLint config for the two halves, the tests, and the build scripts.
 *
 * The halves run in different worlds: `src/client/**` is a browser closure
 * handed to `window.__ModuleLoader__`, while `src/server/**` is an ordinary
 * Node cordis plugin. Declaring the globals per directory is what lets a
 * stray `process.env` in the client, or a stray `document` in the server,
 * fail here instead of at runtime. Both `.ts` and `.tsx` are covered.
 *
 * Rules follow the project's TypeScript ESLint baseline with three local
 * relaxations: empty catches are deliberate best-effort cleanups, `any` is
 * warned rather than failed so a first introduction does not block on existing
 * code, and `console` is product behaviour (plugin diagnostics), not debris.
 * Type-only imports must be marked `type`; inline qualifiers are preferred so
 * mixed value/type imports stay in one declaration.
 */
export default defineConfig(
  {
    ignores: ['lib/**', 'node_modules/**', '*.d.ts'],
  },
  js.configs.recommended,
  ...ts.configs.recommended,
  {
    files: ['src/client/**/*.{ts,tsx}'],
    languageOptions: {
      globals: { ...globals.browser },
    },
  },
  {
    files: [
      'src/server/**/*.{ts,tsx}',
      'src/index.ts',
      'src/query.ts',
      'test/**/*.{ts,tsx}',
      'scripts/**/*.mjs',
      '*.mjs',
      '*.js',
    ],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.node },
    },
  },
  {
    files: [
      'src/**/*.{ts,tsx}',
      'test/**/*.{ts,tsx}',
      'scripts/**/*.mjs',
      '*.mjs',
      '*.js',
    ],
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-console': 'off',
    },
  },
  {
    files: ['src/**/*.{ts,tsx}', 'test/**/*.{ts,tsx}'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'inline-type-imports' },
      ],
    },
  },
)
