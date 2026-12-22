import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  API_BASE,
  API_ENDPOINTS,
  API_ERROR_CODES,
  API_METHODS,
  PLUGIN_ID,
} from '../src/types.ts'

test('wire contract constants are stable', () => {
  assert.equal(PLUGIN_ID, 'dsh-session-manager')
  assert.equal(API_BASE, '/api/session-manager')
})

test('every endpoint has a method and lives under API_BASE', () => {
  for (const [key, path] of Object.entries(API_ENDPOINTS)) {
    assert.ok(
      path.startsWith(`${API_BASE}/`),
      `${key} must live under ${API_BASE}`,
    )
    assert.ok(key in API_METHODS, `${key} must declare a method`)
  }
  assert.deepEqual(
    Object.keys(API_METHODS).sort(),
    Object.keys(API_ENDPOINTS).sort(),
  )
})

test('API_METHODS only uses GET or POST', () => {
  for (const method of Object.values(API_METHODS)) {
    assert.ok(method === 'GET' || method === 'POST')
  }
})

test('error codes are unique and non-empty', () => {
  assert.equal(new Set(API_ERROR_CODES).size, API_ERROR_CODES.length)
  for (const code of API_ERROR_CODES) {
    assert.ok(code.length > 0)
  }
})
