/**
 * Per-session LLM-tool throttling and the global MeoW send gate.
 * All state is in-memory and read through the injected clock so tests never
 * need to wait for real windows.
 */

const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000
const MINUTE_MS = 60_000

/**
 * Per-session rate limiter for the `meow_notify` model tool.
 * @param {{now?: () => number, minIntervalMs?: number, maxPerHour?: number, dedupeWindowMs?: number}} [options] - limits.
 */
export function createLlmRateLimiter({
  now = Date.now,
  minIntervalMs = 90_000,
  maxPerHour = 8,
  dedupeWindowMs = 600_000,
} = {}) {
  /** @type {Map<string, {lastAt: number|undefined, sends: number[], hashes: Map<string, number>}>} */
  const sessions = new Map()

  const stateFor = (sessionId) => {
    let state = sessions.get(sessionId)
    if (!state) {
      state = { lastAt: undefined, sends: [], hashes: new Map() }
      sessions.set(sessionId, state)
    }
    return state
  }

  const prune = (state, t) => {
    const cutoff = t - HOUR_MS
    while (state.sends.length > 0 && state.sends[0] <= cutoff) state.sends.shift()
    for (const [hash, at] of state.hashes) {
      if (t - at >= dedupeWindowMs) state.hashes.delete(hash)
    }
  }

  return {
    /**
     * @param {{sessionId: string, hash?: string}} input - session and content hash.
     * @returns {{allowed: true} | {allowed: false, reason: 'interval'|'hourly'|'duplicate', retryAfterSec: number}}
     */
    check({ sessionId, hash }) {
      const t = now()
      const state = stateFor(sessionId)
      prune(state, t)
      if (state.lastAt !== undefined && t - state.lastAt < minIntervalMs) {
        return {
          allowed: false,
          reason: 'interval',
          retryAfterSec: Math.max(1, Math.ceil((state.lastAt + minIntervalMs - t) / 1000)),
        }
      }
      if (maxPerHour > 0 && state.sends.length >= maxPerHour) {
        const oldestRelevant = state.sends[state.sends.length - maxPerHour]
        return {
          allowed: false,
          reason: 'hourly',
          retryAfterSec: Math.max(1, Math.ceil((oldestRelevant + HOUR_MS - t) / 1000)),
        }
      }
      if (dedupeWindowMs > 0 && hash !== undefined) {
        const at = state.hashes.get(hash)
        if (at !== undefined && t - at < dedupeWindowMs) {
          return {
            allowed: false,
            reason: 'duplicate',
            retryAfterSec: Math.max(1, Math.ceil((at + dedupeWindowMs - t) / 1000)),
          }
        }
      }
      return { allowed: true }
    },

    /** Record one send attempt that passed `check()`. */
    record({ sessionId, hash }) {
      const t = now()
      const state = stateFor(sessionId)
      prune(state, t)
      state.lastAt = t
      state.sends.push(t)
      if (dedupeWindowMs > 0 && hash !== undefined) state.hashes.set(hash, t)
    },

    reset() {
      sessions.clear()
    },
  }
}

function defaultSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener?.('abort', done, { once: true })
  })
}

/**
 * Shared MeoW send budget: minimum gap, sliding windows, and 429 cooldown.
 * `tryAcquire` is non-blocking for the model tool; auto notifications call
 * `waitForSlot` to wait their turn.
 * @param {{now?: () => number, sleep?: (ms: number, signal?: AbortSignal) => Promise<void>, minGapMs?: number, perMinute?: number, perHour?: number, perDay?: number}} [options] - limits.
 */
export function createGlobalSendGate({
  now = Date.now,
  sleep = defaultSleep,
  minGapMs = 3000,
  perMinute = 15,
  perHour = 60,
  perDay = 1000,
} = {}) {
  /** @type {number[]} */
  const history = []
  let cooldownUntil = 0

  const prune = (t) => {
    while (history.length > 0 && t - history[0] >= DAY_MS) history.shift()
  }

  const computeWait = (t) => {
    let until = Math.max(t, cooldownUntil)
    if (history.length > 0) {
      const last = history[history.length - 1]
      if (t - last < minGapMs) until = Math.max(until, last + minGapMs)
    }
    const applyWindow = (windowMs, limit) => {
      if (!(limit > 0)) return
      let count = 0
      let oldestInWindow = -1
      for (let i = history.length - 1; i >= 0; i--) {
        if (t - history[i] < windowMs) {
          count++
          if (count === limit) oldestInWindow = history[i]
        } else {
          break
        }
      }
      if (oldestInWindow >= 0) until = Math.max(until, oldestInWindow + windowMs)
    }
    applyWindow(MINUTE_MS, perMinute)
    applyWindow(HOUR_MS, perHour)
    applyWindow(DAY_MS, perDay)
    return until
  }

  const gate = {
    /** @returns {{ok: true} | {ok: false, retryAfterSec: number}} */
    tryAcquire() {
      const t = now()
      prune(t)
      const until = computeWait(t)
      if (until > t) {
        return { ok: false, retryAfterSec: Math.max(1, Math.ceil((until - t) / 1000)) }
      }
      history.push(t)
      return { ok: true }
    },

    /**
     * Wait until a slot is acquired or the signal aborts.
     * @param {AbortSignal} [signal] - cancellation.
     * @returns {Promise<{ok: true} | {ok: false, aborted: true}>}
     */
    async waitForSlot(signal) {
      for (;;) {
        if (signal?.aborted) return { ok: false, aborted: true }
        const result = gate.tryAcquire()
        if (result.ok) return { ok: true }
        await sleep(result.retryAfterSec * 1000, signal)
        if (signal?.aborted) return { ok: false, aborted: true }
      }
    },

    /** Block new sends for `seconds` after a MeoW 429 Retry-After. */
    cooldown(seconds) {
      const n = Number(seconds)
      if (!Number.isFinite(n) || n <= 0) return
      cooldownUntil = Math.max(cooldownUntil, now() + n * 1000)
    },

    reset() {
      history.length = 0
      cooldownUntil = 0
    },
  }
  return gate
}
