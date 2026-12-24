/**
 * In-memory foreground presence tracker.
 *
 * Only clients that recently reported focused=true are kept. The tracker has
 * no timers: expired entries are removed lazily on report/isFocused/count, so
 * it never keeps a Node process alive.
 */

export const PRESENCE_TTL_MS = 30_000

const CLIENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/

function normalizePositiveInteger(value, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(1, Math.floor(value))
}

function normalizeTtl(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return PRESENCE_TTL_MS
  return Math.max(0, value)
}

/**
 * @param {{now?: () => number, ttlMs?: number, maxClients?: number}} [options]
 */
export function createPresenceTracker({
  now = Date.now,
  ttlMs = PRESENCE_TTL_MS,
  maxClients = 64,
} = {}) {
  const clients = new Map()
  const ttl = normalizeTtl(ttlMs)
  const max = normalizePositiveInteger(maxClients, 64)

  const readNow = () => {
    const value = typeof now === 'function' ? now() : Date.now()
    return typeof value === 'number' && Number.isFinite(value) ? value : Date.now()
  }

  const prune = (current = readNow()) => {
    for (const [clientId, entry] of clients) {
      if (current - entry.at > ttl) clients.delete(clientId)
    }
  }

  const report = (input) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return false
    const { clientId, focused } = input
    if (typeof clientId !== 'string' || !CLIENT_ID_PATTERN.test(clientId)) return false
    if (typeof focused !== 'boolean') return false
    const current = readNow()
    prune(current)
    if (focused) {
      // Delete first so an existing entry refreshes its Map insertion order
      // and is no longer evicted as the oldest client.
      clients.delete(clientId)
      clients.set(clientId, { at: current })
      while (clients.size > max) {
        const oldest = clients.keys().next().value
        clients.delete(oldest)
      }
    } else {
      clients.delete(clientId)
    }
    return true
  }

  const isFocused = () => {
    prune()
    return clients.size > 0
  }

  const count = () => {
    prune()
    return clients.size
  }

  return {
    report,
    isFocused,
    count,
    clear() {
      clients.clear()
    },
  }
}
