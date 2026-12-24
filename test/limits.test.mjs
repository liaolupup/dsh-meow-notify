import test from 'node:test'
import assert from 'node:assert/strict'

import { createGlobalSendGate, createLlmRateLimiter } from '../lib/limits.js'

test('LLM limiter enforces the per-session minimum interval with retryAfterSec', () => {
  let now = 1_000_000
  const limiter = createLlmRateLimiter({
    now: () => now,
    minIntervalMs: 90_000,
    maxPerHour: 8,
    dedupeWindowMs: 600_000,
  })
  assert.deepEqual(limiter.check({ sessionId: 's1', hash: 'h1' }), { allowed: true })
  limiter.record({ sessionId: 's1', hash: 'h1' })
  assert.deepEqual(limiter.check({ sessionId: 's1', hash: 'h1' }), {
    allowed: false,
    reason: 'interval',
    retryAfterSec: 90,
  })
  now += 89_999
  assert.deepEqual(limiter.check({ sessionId: 's1', hash: 'h1' }), {
    allowed: false,
    reason: 'interval',
    retryAfterSec: 1,
  })
  now += 1
  // Interval is now satisfied, but the same content is still inside the dedupe window.
  assert.deepEqual(limiter.check({ sessionId: 's1', hash: 'h1' }), {
    allowed: false,
    reason: 'duplicate',
    retryAfterSec: 510,
  })
  assert.deepEqual(limiter.check({ sessionId: 's1', hash: 'h2' }), { allowed: true })
  assert.deepEqual(limiter.check({ sessionId: 's2', hash: 'h1' }), { allowed: true })
})

test('LLM limiter enforces maxPerHour per session and recovers when the window slides', () => {
  let now = 0
  const limiter = createLlmRateLimiter({
    now: () => now,
    minIntervalMs: 0,
    maxPerHour: 3,
    dedupeWindowMs: 0,
  })
  for (let i = 0; i < 3; i++) {
    now = i * 1000
    assert.deepEqual(limiter.check({ sessionId: 's1', hash: `h${i}` }), { allowed: true })
    limiter.record({ sessionId: 's1', hash: `h${i}` })
  }
  now = 3000
  assert.deepEqual(limiter.check({ sessionId: 's1', hash: 'h-extra' }), {
    allowed: false,
    reason: 'hourly',
    retryAfterSec: 3597,
  })
  assert.deepEqual(limiter.check({ sessionId: 's2', hash: 'h-extra' }), { allowed: true })
  now = 3_600_000
  assert.deepEqual(limiter.check({ sessionId: 's1', hash: 'h-extra' }), { allowed: true })
})

test('LLM limiter computes a partial hourly retryAfterSec and expires duplicates', () => {
  let now = 0
  const limiter = createLlmRateLimiter({
    now: () => now,
    minIntervalMs: 0,
    maxPerHour: 2,
    dedupeWindowMs: 600_000,
  })
  for (let i = 0; i < 2; i++) {
    limiter.record({ sessionId: 's1', hash: `h${i}` })
  }
  now = 1_800_000
  assert.deepEqual(limiter.check({ sessionId: 's1', hash: 'h-new' }), {
    allowed: false,
    reason: 'hourly',
    retryAfterSec: 1800,
  })
  now = 3_600_000
  assert.deepEqual(limiter.check({ sessionId: 's1', hash: 'h0' }), { allowed: true })
  // h0 was recorded at t=0 so its dedupe window expired too.
  now = 3_600_000
  limiter.record({ sessionId: 's1', hash: 'h0' })
  assert.deepEqual(limiter.check({ sessionId: 's1', hash: 'h0' }), {
    allowed: false,
    reason: 'duplicate',
    retryAfterSec: 600,
  })
})

test('global gate enforces the minimum gap and returns retryAfterSec', () => {
  let now = 10_000
  const gate = createGlobalSendGate({
    now: () => now,
    sleep: async () => {},
    minGapMs: 3000,
    perMinute: 15,
    perHour: 60,
    perDay: 1000,
  })
  assert.deepEqual(gate.tryAcquire(), { ok: true })
  now = 10_999
  assert.deepEqual(gate.tryAcquire(), { ok: false, retryAfterSec: 3 })
  now = 12_999
  assert.deepEqual(gate.tryAcquire(), { ok: false, retryAfterSec: 1 })
  now = 13_000
  assert.deepEqual(gate.tryAcquire(), { ok: true })
})

test('global gate enforces sliding per-minute, per-hour and per-day windows', () => {
  let now = 0
  const minuteGate = createGlobalSendGate({
    now: () => now,
    minGapMs: 0,
    perMinute: 3,
    perHour: 100,
    perDay: 1000,
  })
  for (let i = 0; i < 3; i++) {
    now = i * 1000
    assert.deepEqual(minuteGate.tryAcquire(), { ok: true })
  }
  now = 3000
  assert.deepEqual(minuteGate.tryAcquire(), { ok: false, retryAfterSec: 57 })
  now = 60_000
  assert.deepEqual(minuteGate.tryAcquire(), { ok: true })
  assert.deepEqual(minuteGate.tryAcquire(), { ok: false, retryAfterSec: 1 })

  now = 0
  const hourGate = createGlobalSendGate({
    now: () => now,
    minGapMs: 0,
    perMinute: 100,
    perHour: 3,
    perDay: 1000,
  })
  for (let i = 0; i < 3; i++) {
    now = i
    assert.deepEqual(hourGate.tryAcquire(), { ok: true })
  }
  now = 3
  assert.deepEqual(hourGate.tryAcquire(), { ok: false, retryAfterSec: 3600 })
  now = 3_600_000
  assert.deepEqual(hourGate.tryAcquire(), { ok: true })

  now = 0
  const dayGate = createGlobalSendGate({
    now: () => now,
    minGapMs: 0,
    perMinute: 100,
    perHour: 100,
    perDay: 2,
  })
  for (let i = 0; i < 2; i++) {
    now = i
    assert.deepEqual(dayGate.tryAcquire(), { ok: true })
  }
  now = 2
  assert.deepEqual(dayGate.tryAcquire(), { ok: false, retryAfterSec: 86_400 })
  now = 86_400_000
  assert.deepEqual(dayGate.tryAcquire(), { ok: true })
})

test('global gate cooldown blocks sends until it expires', () => {
  let now = 0
  const gate = createGlobalSendGate({ now: () => now, minGapMs: 0, perMinute: 100, perHour: 100 })
  assert.deepEqual(gate.tryAcquire(), { ok: true })
  gate.cooldown(30)
  assert.deepEqual(gate.tryAcquire(), { ok: false, retryAfterSec: 30 })
  now = 29_999
  assert.deepEqual(gate.tryAcquire(), { ok: false, retryAfterSec: 1 })
  now = 30_000
  assert.deepEqual(gate.tryAcquire(), { ok: true })
})

test('global gate waitForSlot waits using the injected sleep and honors abort', async () => {
  let now = 0
  const sleeps = []
  const gate = createGlobalSendGate({
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms)
      now += ms
    },
    minGapMs: 3000,
    perMinute: 100,
    perHour: 100,
  })
  assert.deepEqual(gate.tryAcquire(), { ok: true })
  const result = await gate.waitForSlot()
  assert.deepEqual(result, { ok: true })
  assert.equal(sleeps.length, 1)
  assert.ok(sleeps[0] >= 3000 && sleeps[0] < 3100)
  assert.ok(now >= 3000)

  const controller = new AbortController()
  controller.abort()
  const aborted = await gate.waitForSlot(controller.signal)
  assert.deepEqual(aborted, { ok: false, aborted: true })
  assert.equal(sleeps.length, 1)
})
