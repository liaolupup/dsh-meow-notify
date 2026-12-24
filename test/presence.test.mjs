import test from 'node:test'
import assert from 'node:assert/strict'

import { PRESENCE_TTL_MS, createPresenceTracker } from '../lib/presence.js'
import { resolveConfig } from '../lib/config.js'

test('presence tracks focused clients: true adds, false removes, any focused client keeps it focused', () => {
  const tracker = createPresenceTracker({ now: () => 1000 })
  assert.equal(PRESENCE_TTL_MS, 30_000)
  assert.equal(tracker.isFocused(), false)
  assert.equal(tracker.report({ clientId: 'tab-a', focused: true }), true)
  assert.equal(tracker.isFocused(), true)
  assert.equal(tracker.count(), 1)
  assert.equal(tracker.report({ clientId: 'tab-b', focused: true }), true)
  assert.equal(tracker.isFocused(), true)
  assert.equal(tracker.count(), 2)
  assert.equal(tracker.report({ clientId: 'tab-a', focused: false }), true)
  assert.equal(tracker.count(), 1)
  assert.equal(tracker.isFocused(), true)
  assert.equal(tracker.report({ clientId: 'tab-b', focused: false }), true)
  assert.equal(tracker.isFocused(), false)
  assert.equal(tracker.count(), 0)
})

test('presence entries expire lazily after the strict TTL boundary', () => {
  let now = 10_000
  const tracker = createPresenceTracker({ now: () => now })
  assert.equal(tracker.report({ clientId: 'tab-ttl', focused: true }), true)
  now = 40_000 // exactly 30s: still fresh
  assert.equal(tracker.isFocused(), true)
  now = 40_001 // older than TTL
  assert.equal(tracker.isFocused(), false)
  assert.equal(tracker.count(), 0)
})

test('a focused heartbeat refreshes the same client instead of creating another', () => {
  let now = 0
  const tracker = createPresenceTracker({ now: () => now, ttlMs: 30_000 })
  assert.equal(tracker.report({ clientId: 'tab-refresh', focused: true }), true)
  now = 25_000
  assert.equal(tracker.report({ clientId: 'tab-refresh', focused: true }), true)
  assert.equal(tracker.count(), 1)
  now = 50_000
  assert.equal(tracker.isFocused(), true)
  now = 55_001
  assert.equal(tracker.isFocused(), false)
})

test('invalid client ids and focused values are ignored without throwing', () => {
  const tracker = createPresenceTracker({ now: () => 100 })
  for (const input of [
    undefined,
    null,
    'tab',
    [],
    {},
    { clientId: '', focused: true },
    { clientId: 'a'.repeat(129), focused: true },
    { clientId: 'bad id', focused: true },
    { clientId: 'bad/id', focused: true },
    { clientId: 123, focused: true },
    { clientId: 'tab-1', focused: 'true' },
    { clientId: 'tab-1', focused: 1 },
    { clientId: 'tab-1', focused: undefined },
  ]) {
    assert.equal(tracker.report(input), false, JSON.stringify(input))
  }
  assert.equal(tracker.count(), 0)
  assert.equal(tracker.isFocused(), false)
})

test('maxClients evicts the oldest entry and refreshes insertion order on heartbeat', () => {
  let now = 0
  const tracker = createPresenceTracker({ now: () => now, ttlMs: 10, maxClients: 2 })
  tracker.report({ clientId: 'c1', focused: true }) // 0
  now = 1
  tracker.report({ clientId: 'c2', focused: true }) // 1
  now = 2
  tracker.report({ clientId: 'c3', focused: true }) // c1 evicted
  assert.equal(tracker.count(), 2)
  now = 3
  tracker.report({ clientId: 'c2', focused: true }) // refreshed, order c3, c2
  now = 4
  tracker.report({ clientId: 'c4', focused: true }) // c3 evicted
  assert.equal(tracker.count(), 2)
  now = 13 // c2 at 3 diff 10 fresh, c4 at 4 diff 9 fresh
  assert.equal(tracker.count(), 2)
  now = 14 // c2 expires, c4 still fresh
  assert.equal(tracker.count(), 1)
})

test('clear removes all tracked clients', () => {
  const tracker = createPresenceTracker({ now: () => 5 })
  tracker.report({ clientId: 'tab-1', focused: true })
  assert.equal(tracker.count(), 1)
  tracker.clear()
  assert.equal(tracker.count(), 0)
  assert.equal(tracker.isFocused(), false)
})

test('config defaults suppressWhenFocused true and lets static config set false', () => {
  assert.equal(resolveConfig({}).suppressWhenFocused, true)
  assert.equal(resolveConfig({ suppressWhenFocused: false }).suppressWhenFocused, false)
  assert.equal(resolveConfig({ suppressWhenFocused: 'false' }).suppressWhenFocused, true)
  assert.equal(resolveConfig({ suppressWhenFocused: 0 }).suppressWhenFocused, true)
})
