/**
 * Persistent, bounded notification history.
 *
 * Only successful sends are recorded. The store is intentionally independent
 * of the settings/credentials services: entries are a whitelist of display
 * fields and never include an API key, nickname, or request headers.
 *
 * Writes are debounced, serialized, and atomic (temporary file + rename).
 * File read/write failures degrade to an empty history or a skipped write and
 * never break a notification, a reply, or plugin activation.
 */

import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

import { resolveHistoryFile } from './config.js'
import { truncateUtf16 } from './format.js'

export const HISTORY_VERSION = 1
export const HISTORY_DEFAULT_MAX_ENTRIES = 500
export const HISTORY_MIN_ENTRIES = 50
export const HISTORY_MAX_ENTRIES = 5000
export const HISTORY_DEFAULT_LIST_LIMIT = 100
export const HISTORY_MAX_LIST_LIMIT = 500
export const HISTORY_DEBOUNCE_MS = 200
export const HISTORY_MAX_REPLY_TEXT_UNITS = 4096
export const HISTORY_MAX_REPLIES = 50

const REPLY_FILTERS = new Set(['replied', 'unreplied', 'no-reply'])
const ENTRY_KEYS = [
  'id', 'taskId', 'kind', 'title', 'message', 'category', 'replyEnabled', 'expectReply',
  'questionId', 'sentAt', 'sessionId', 'agentId', 'sessionTitle', 'workspacePath', 'workspaceName',
  'replied', 'repliedAt', 'replies', 'status', 'closedAt', 'closeReason',
]
const NOOP_LOGGER = { debug() {}, info() {}, warn() {}, error() {} }

/** Clamp a configured history limit to the supported 50..5000 range. */
export function clampHistoryMaxEntries(value, fallback = HISTORY_DEFAULT_MAX_ENTRIES) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(HISTORY_MAX_ENTRIES, Math.max(HISTORY_MIN_ENTRIES, Math.floor(value)))
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function basenameFromPath(value) {
  if (typeof value !== 'string' || value.trim().length === 0) return undefined
  const parts = value.trim().split(/[\\/]+/).filter(Boolean)
  return parts.length > 0 ? parts.at(-1) : undefined
}

function compareNewestFirst(a, b) {
  const aSent = Number.isFinite(a?.sentAt) ? a.sentAt : 0
  const bSent = Number.isFinite(b?.sentAt) ? b.sentAt : 0
  return bSent - aSent
}

function normalizeLimit(value, fallback = HISTORY_DEFAULT_LIST_LIMIT) {
  if (value === undefined || value === null || value === '') return fallback
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(HISTORY_MAX_LIST_LIMIT, Math.max(1, Math.floor(number)))
}

function normalizeOffset(value) {
  if (value === undefined || value === null || value === '') return 0
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number) || number < 0) return 0
  return Math.floor(number)
}

function normalizeType(value) {
  let items = []
  if (Array.isArray(value)) items = value
  else if (typeof value === 'string') items = value.split(',')
  return new Set(items
    .filter(item => typeof item === 'string')
    .map(item => item.trim())
    .filter(item => item.length > 0))
}

function normalizeListQuery(query) {
  const input = query && typeof query === 'object' ? query : {}
  return {
    limit: normalizeLimit(input.limit),
    offset: normalizeOffset(input.offset),
    types: normalizeType(input.type),
    reply: REPLY_FILTERS.has(input.reply) ? input.reply : undefined,
    search: typeof input.q === 'string' ? input.q.trim().toLowerCase() : '',
  }
}

function isReplied(entry) {
  return entry?.replied === true
}

function isNoReply(entry) {
  return !isReplied(entry) && (entry?.replyEnabled !== true || entry?.expectReply === false)
}

function matchesReplyFilter(entry, reply) {
  if (reply === 'replied') return isReplied(entry)
  if (reply === 'no-reply') return isNoReply(entry)
  if (reply === 'unreplied') return !isReplied(entry) && !isNoReply(entry)
  return true
}

function matchesSearch(entry, search) {
  if (!search) return true
  const replies = Array.isArray(entry?.replies) ? entry.replies : []
  const haystack = [
    entry?.title,
    entry?.message,
    entry?.workspaceName,
    entry?.workspacePath,
    entry?.sessionTitle,
    entry?.sessionId,
    ...replies.map(reply => reply?.text),
  ]
    .filter(value => typeof value === 'string')
    .join('\n')
    .toLowerCase()
  return haystack.includes(search)
}

function statusFromCloseReason(reason) {
  if (reason === 'timeout') return 'expired'
  if (reason === 'closed') return 'closed'
  if (reason === 'replaced') return 'replaced'
  if (reason === 'replied') return 'replied'
  return 'cancelled'
}

function sanitizeSelectionLabels(labels) {
  if (!Array.isArray(labels)) return []
  return labels
    .filter(label => typeof label === 'string')
    .slice(0, HISTORY_MAX_REPLIES)
    .map(label => truncateUtf16(label, HISTORY_MAX_REPLY_TEXT_UNITS))
}

function sanitizeReply(reply) {
  const source = reply && typeof reply === 'object' && !Array.isArray(reply) ? reply : {}
  return {
    at: typeof source.at === 'number' && Number.isFinite(source.at) ? source.at : null,
    text: truncateUtf16(typeof source.text === 'string' ? source.text : '', HISTORY_MAX_REPLY_TEXT_UNITS),
    selectionLabels: sanitizeSelectionLabels(source.selectionLabels),
  }
}

function sanitizeReplies(replies) {
  if (!Array.isArray(replies)) return []
  return replies
    .filter(reply => reply && typeof reply === 'object' && !Array.isArray(reply))
    .map(sanitizeReply)
    .slice(-HISTORY_MAX_REPLIES)
}

/**
 * Keep only known top-level display fields and deep-clean replies. This is
 * used for loaded entries and as a copy/normalisation step for merge input.
 */
function sanitizeLoadedEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
  const clean = {}
  for (const key of ENTRY_KEYS) {
    if (Object.prototype.hasOwnProperty.call(entry, key)) clean[key] = entry[key]
  }
  clean.replies = sanitizeReplies(clean.replies)
  if (typeof clean.taskId !== 'string' || clean.taskId.length === 0) return null
  return clean
}

function cloneReply(reply) {
  return {
    at: reply.at,
    text: reply.text,
    selectionLabels: [...reply.selectionLabels],
  }
}

function cloneEntry(entry) {
  return {
    ...entry,
    replies: Array.isArray(entry.replies) ? entry.replies.map(cloneReply) : [],
  }
}

function replyKey(reply) {
  return `${String(reply.at)}\u0000${reply.text}\u0000${reply.selectionLabels.join('\u0001')}`
}

function mergeReplies(first, second) {
  const seen = new Set()
  const combined = []
  for (const reply of [...(Array.isArray(first) ? first : []), ...(Array.isArray(second) ? second : [])]) {
    const clean = sanitizeReply(reply)
    const key = replyKey(clean)
    if (seen.has(key)) continue
    seen.add(key)
    combined.push(clean)
  }
  combined.sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
  return combined.slice(-HISTORY_MAX_REPLIES)
}

function mergeTwoEntries(first, second) {
  const disk = sanitizeLoadedEntry(first)
  const memory = sanitizeLoadedEntry(second)
  if (!disk) return memory
  if (!memory) return disk
  const merged = { ...disk, ...memory }
  const replies = mergeReplies(disk.replies, memory.replies)
  const replied = disk.replied === true || memory.replied === true || replies.length > 0
  const repliedTimes = [disk.repliedAt, memory.repliedAt]
    .filter(value => typeof value === 'number' && Number.isFinite(value))
  let repliedAt = repliedTimes.length > 0 ? Math.min(...repliedTimes) : null
  if (repliedAt === null && replies.length > 0) {
    const replyTimes = replies
      .map(reply => reply.at)
      .filter(value => typeof value === 'number' && Number.isFinite(value))
    if (replyTimes.length > 0) repliedAt = Math.min(...replyTimes)
  }

  const closeDisk = typeof disk.closedAt === 'number' && Number.isFinite(disk.closedAt)
    ? { closedAt: disk.closedAt, closeReason: disk.closeReason, status: disk.status }
    : null
  const closeMemory = typeof memory.closedAt === 'number' && Number.isFinite(memory.closedAt)
    ? { closedAt: memory.closedAt, closeReason: memory.closeReason, status: memory.status }
    : null
  let chosenClose = null
  if (closeDisk && closeMemory) {
    chosenClose = closeMemory.closedAt <= closeDisk.closedAt ? closeMemory : closeDisk
  } else {
    chosenClose = closeMemory || closeDisk
  }

  const result = {
    ...merged,
    replied,
    repliedAt,
    replies,
    closedAt: chosenClose ? chosenClose.closedAt : null,
  }
  if (chosenClose && typeof chosenClose.closeReason === 'string' && chosenClose.closeReason.length > 0) {
    result.closeReason = chosenClose.closeReason
  } else {
    delete result.closeReason
  }
  if (replied) {
    result.status = 'replied'
  } else if (chosenClose) {
    if (typeof chosenClose.status === 'string'
      && chosenClose.status !== 'sent' && chosenClose.status !== 'replied') {
      result.status = chosenClose.status
    } else if (typeof chosenClose.closeReason === 'string' && chosenClose.closeReason.length > 0) {
      result.status = statusFromCloseReason(chosenClose.closeReason)
    } else {
      result.status = 'closed'
    }
  } else {
    const terminal = [memory.status, disk.status]
      .find(status => typeof status === 'string' && status !== 'sent' && status !== 'replied')
    result.status = terminal ?? 'sent'
  }
  return result
}

/** Merge two entry lists by taskId; monotonic fields never move backwards. */
function mergeEntries(diskEntries = [], memoryEntries = []) {
  const byTask = new Map()
  const add = (entry) => {
    const clean = sanitizeLoadedEntry(entry)
    if (!clean) return
    const existing = byTask.get(clean.taskId)
    byTask.set(clean.taskId, existing ? mergeTwoEntries(existing, clean) : cloneEntry(clean))
  }
  for (const entry of Array.isArray(diskEntries) ? diskEntries : []) add(entry)
  for (const entry of Array.isArray(memoryEntries) ? memoryEntries : []) add(entry)
  return [...byTask.values()].sort(compareNewestFirst)
}

/**
 * @param {{
 *   filePath?: string, config?: object, env?: object, homeDir?: string,
 *   maxEntries?: number, debounceMs?: number, now?: () => number, logger?: object,
 *   lockTimeoutMs?: number, lockRetryMs?: number, lockStaleMs?: number,
 * }} [options] - store options; filePath overrides config.historyFile.
 */
export function createHistoryStore({
  filePath,
  config = {},
  env,
  homeDir,
  maxEntries,
  debounceMs = HISTORY_DEBOUNCE_MS,
  now = Date.now,
  logger = NOOP_LOGGER,
  lockTimeoutMs = 750,
  lockRetryMs = 20,
  lockStaleMs = 10_000,
} = {}) {
  const log = logger && typeof logger === 'object' ? logger : NOOP_LOGGER
  const file = typeof filePath === 'string' && filePath.trim().length > 0
    ? filePath
    : resolveHistoryFile({ config, env, homeDir })
  const boundedMaxEntries = clampHistoryMaxEntries(
    typeof maxEntries === 'number' ? maxEntries : config?.historyMaxEntries,
  )
  const delay = typeof debounceMs === 'number' && Number.isFinite(debounceMs) && debounceMs >= 0
    ? Math.floor(debounceMs)
    : HISTORY_DEBOUNCE_MS
  const lockTimeout = typeof lockTimeoutMs === 'number' && Number.isFinite(lockTimeoutMs) && lockTimeoutMs >= 0
    ? lockTimeoutMs
    : 750
  const lockRetryDelay = typeof lockRetryMs === 'number' && Number.isFinite(lockRetryMs) && lockRetryMs > 0
    ? lockRetryMs
    : 20
  const lockStaleAfter = typeof lockStaleMs === 'number' && Number.isFinite(lockStaleMs) && lockStaleMs > 0
    ? lockStaleMs
    : 10_000

  let loadWarned = false
  let writeWarned = false
  const warn = (message) => {
    try {
      if (typeof log.warn === 'function') log.warn(message)
    } catch {
      // History failures must never break the host.
    }
  }
  const warnLoadOnce = () => {
    if (loadWarned) return
    loadWarned = true
    warn('[dsh-meow-notify] 通知历史文件无法读取或格式无效，已从空历史开始')
  }
  const warnWriteOnce = (error) => {
    if (writeWarned) return
    writeWarned = true
    const name = error && typeof error === 'object' && typeof error.name === 'string' ? error.name : 'Error'
    warn(`[dsh-meow-notify] 写入通知历史失败：${name}`)
  }

  /** @type {Array<object>} */
  let entries = []
  let dirty = false
  let timer = null
  let writeChain = Promise.resolve()

  const lockPath = `${file}.lock`
  const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

  const readDiskEntries = async () => {
    const raw = await fs.readFile(file, 'utf8')
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      return null
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
      || parsed.version !== HISTORY_VERSION || !Array.isArray(parsed.entries)) {
      return null
    }
    return parsed.entries
      .map(sanitizeLoadedEntry)
      .filter(Boolean)
      .sort(compareNewestFirst)
  }

  const acquireLock = async () => {
    const startedAt = Date.now()
    const token = randomUUID()
    let skipAcquire = false
    for (;;) {
      if (!skipAcquire) {
        try {
          const handle = await fs.open(lockPath, 'wx', 0o600)
          try {
            await handle.writeFile(JSON.stringify({ token, pid: process.pid, at: Date.now() }), 'utf8')
          } catch {
            // A lock without metadata is still a valid lock file.
          }
          try {
            await handle.close()
          } catch {
            // ignore
          }
          return async () => {
            await releaseHistoryLock(lockPath, token)
          }
        } catch (error) {
          if (error?.code !== 'EEXIST') throw error
          let retryImmediately = false
          try {
            const before = await fs.lstat(lockPath)
            if (Date.now() - before.mtimeMs > lockStaleAfter && before.isFile()) {
              const quarantinePath = `${lockPath}.stale-${process.pid}-${randomUUID()}`
              let renamed = false
              try {
                await fs.rename(lockPath, quarantinePath)
                renamed = true
              } catch (renameError) {
                if (renameError?.code === 'ENOENT') retryImmediately = true
              }
              if (renamed) {
                let after = null
                try {
                  after = await fs.lstat(quarantinePath)
                } catch {
                  after = null
                }
                const movedStaleLock = Boolean(after && after.isFile()
                  && after.ino === before.ino && after.dev === before.dev
                  && after.mtimeMs === before.mtimeMs)
                if (movedStaleLock) {
                  try {
                    await fs.unlink(quarantinePath)
                    retryImmediately = true
                  } catch (unlinkError) {
                    if (unlinkError?.code === 'ENOENT') retryImmediately = true
                    else skipAcquire = true
                  }
                } else {
                  // The lock was replaced between stat and rename. Never
                  // delete the newer owner's lock: restore it if the lock
                  // path is still free, otherwise leave the quarantine for
                  // diagnostics and treat this as a held lock.
                  try {
                    await fs.link(quarantinePath, lockPath)
                    try {
                      await fs.unlink(quarantinePath)
                    } catch {
                      // ignore
                    }
                  } catch {
                    skipAcquire = true
                  }
                }
              }
            }
          } catch (statError) {
            if (statError?.code === 'ENOENT') retryImmediately = true
          }
          if (retryImmediately) {
            if (Date.now() - startedAt >= lockTimeout) {
              const timeoutError = new Error('history store lock timeout')
              timeoutError.code = 'ELOCKED'
              throw timeoutError
            }
            continue
          }
        }
      }
      if (Date.now() - startedAt >= lockTimeout) {
        const timeoutError = new Error('history store lock timeout')
        timeoutError.code = 'ELOCKED'
        throw timeoutError
      }
      await sleep(lockRetryDelay)
    }
  }

  const load = async () => {
    try {
      const loaded = await readDiskEntries()
      if (loaded === null) {
        warnLoadOnce()
        entries = []
        return
      }
      entries = loaded.slice(0, boundedMaxEntries)
    } catch (error) {
      entries = []
      if (error?.code === 'ENOENT') return
      warnLoadOnce()
    }
  }

  const ready = load()

  const writeNow = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    if (!dirty) return writeChain
    dirty = false
    const run = async () => {
      let releaseLock = null
      try {
        await fs.mkdir(path.dirname(file), { recursive: true })
        releaseLock = await acquireLock()
        let diskEntries = []
        try {
          const disk = await readDiskEntries()
          if (disk === null) warnLoadOnce()
          else diskEntries = disk
        } catch (error) {
          if (error?.code !== 'ENOENT') warnLoadOnce()
        }
        const merged = mergeEntries(diskEntries, entries)
        if (merged.length > boundedMaxEntries) merged.length = boundedMaxEntries
        entries = merged
        const snapshot = JSON.stringify({ version: HISTORY_VERSION, entries: merged }, null, 2) + '\n'
        const tempPath = `${file}.${process.pid}.${randomUUID()}.tmp`
        try {
          await fs.writeFile(tempPath, snapshot, { encoding: 'utf8', mode: 0o600 })
          await fs.rename(tempPath, file)
        } catch (error) {
          try {
            await fs.unlink(tempPath)
          } catch {
            // ignore cleanup failures
          }
          throw error
        }
      } catch (error) {
        dirty = true
        warnWriteOnce(error)
      } finally {
        if (releaseLock) await releaseLock()
      }
    }
    writeChain = writeChain.then(run, run)
    return writeChain
  }

  const markDirty = () => {
    dirty = true
    if (timer !== null) return
    timer = setTimeout(() => {
      timer = null
      void writeNow()
    }, delay)
  }

  /**
   * Record one successful send. Unknown fields (for example an API key) are
   * never copied. A duplicate taskId is ignored.
   */
  const recordSent = async (input = {}) => {
    await ready
    if (!input || typeof input !== 'object') return null
    const taskId = nonEmptyString(input.taskId)
    if (!taskId) return null
    const existing = entries.find(entry => entry.taskId === taskId)
    if (existing) return existing
    const context = input.context && typeof input.context === 'object' ? input.context : {}
    const fromContext = (key) => nonEmptyString(input[key]) ?? nonEmptyString(context[key])
    const workspacePath = fromContext('workspacePath')
    const workspaceName = fromContext('workspaceName') ?? basenameFromPath(workspacePath)
    const questionId = nonEmptyString(input.questionId)
    const sessionId = fromContext('sessionId')
    const sentAt = typeof input.sentAt === 'number' && Number.isFinite(input.sentAt) ? input.sentAt : now()
    const entry = {
      id: randomUUID(),
      taskId,
      kind: nonEmptyString(input.kind) ?? 'tool',
      title: typeof input.title === 'string' ? input.title : '',
      message: typeof input.message === 'string' ? input.message : '',
      category: typeof input.category === 'string' ? input.category : '',
      replyEnabled: input.replyEnabled === true,
      expectReply: input.expectReply === true,
      ...(questionId !== undefined ? { questionId } : {}),
      sentAt,
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(fromContext('agentId') !== undefined ? { agentId: fromContext('agentId') } : {}),
      ...(fromContext('sessionTitle') !== undefined ? { sessionTitle: fromContext('sessionTitle') } : {}),
      ...(workspacePath !== undefined ? { workspacePath } : {}),
      ...(workspaceName !== undefined ? { workspaceName } : {}),
      replied: false,
      repliedAt: null,
      replies: [],
      status: 'sent',
      closedAt: null,
    }
    entries.unshift(entry)
    entries.sort(compareNewestFirst)
    if (entries.length > boundedMaxEntries) entries.length = boundedMaxEntries
    markDirty()
    return entry
  }

  /** Append one phone reply and mark the entry replied (first repliedAt wins). */
  const recordReply = async (taskId, reply = {}) => {
    await ready
    const entry = entries.find(item => item.taskId === taskId)
    if (!entry) return null
    const at = typeof reply?.at === 'number' && Number.isFinite(reply.at) ? reply.at : now()
    const cleanReply = sanitizeReply({ at, text: reply?.text, selectionLabels: reply?.selectionLabels })
    entry.replied = true
    if (entry.repliedAt === null || entry.repliedAt === undefined) entry.repliedAt = at
    if (!Array.isArray(entry.replies)) entry.replies = []
    entry.replies.push(cleanReply)
    if (entry.replies.length > HISTORY_MAX_REPLIES) entry.replies = entry.replies.slice(-HISTORY_MAX_REPLIES)
    entry.status = 'replied'
    markDirty()
    return entry
  }

  /** Record the first close of a task and derive its non-replied status. */
  const recordClosed = async (taskId, reason) => {
    await ready
    const entry = entries.find(item => item.taskId === taskId)
    if (!entry) return null
    if (entry.closedAt !== null && entry.closedAt !== undefined) return entry
    entry.closedAt = now()
    if (typeof reason === 'string' && reason.length > 0) entry.closeReason = reason
    if (isReplied(entry)) entry.status = 'replied'
    else entry.status = statusFromCloseReason(reason)
    markDirty()
    return entry
  }

  /**
   * List entries newest first with filtering and pagination.
   * `counts` is a summary of the entire history, independent of filters:
   * total = replied + unreplied + noReply.
   */
  const list = async (query = {}) => {
    await ready
    const normalized = normalizeListQuery(query)
    const filtered = entries.filter(entry => (
      (normalized.types.size === 0 || normalized.types.has(entry.kind))
      && matchesReplyFilter(entry, normalized.reply)
      && matchesSearch(entry, normalized.search)
    ))
    const total = filtered.length
    const page = filtered.slice(normalized.offset, normalized.offset + normalized.limit)
    let replied = 0
    let noReply = 0
    for (const entry of entries) {
      if (isReplied(entry)) replied++
      else if (isNoReply(entry)) noReply++
    }
    return {
      entries: page,
      total,
      offset: normalized.offset,
      limit: normalized.limit,
      hasMore: normalized.offset + page.length < total,
      counts: {
        total: entries.length,
        replied,
        unreplied: entries.length - replied - noReply,
        noReply,
      },
    }
  }

  /** Wait for pending mutations to be written and clear the debounce timer. */
  const flush = async () => {
    await ready
    await Promise.resolve()
    for (let attempt = 0; attempt < 3; attempt++) {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      if (dirty) await writeNow()
      await writeChain
      await Promise.resolve()
      if (!dirty && timer === null) return
    }
  }

  return {
    filePath: file,
    maxEntries: boundedMaxEntries,
    debounceMs: delay,
    recordSent,
    recordReply,
    recordClosed,
    list,
    flush,
  }
}

/**
 * Release a history lock only when the lock file still carries our token.
 * Empty, unreadable, or mismatched locks are left for their actual owner or
 * the stale-lock path instead of being deleted blindly.
 */
export async function releaseHistoryLock(lockPath, token) {
  try {
    let current
    try {
      current = JSON.parse(await fs.readFile(lockPath, 'utf8'))
    } catch {
      return false
    }
    if (!current || typeof current !== 'object' || typeof current.token !== 'string'
      || typeof token !== 'string' || current.token.length === 0 || current.token !== token) {
      return false
    }
    await fs.unlink(lockPath)
    return true
  } catch {
    return false
  }
}

/**
 * Wrap history mutators so synchronous throws and rejected promises are
 * swallowed (with one warning per recorder) and never delay or break callers.
 */
export function createHistoryRecorder(history, logger) {
  let warned = false
  const warnOnce = (error) => {
    if (warned) return
    warned = true
    try {
      if (logger && typeof logger.warn === 'function') {
        const name = error && typeof error === 'object' && typeof error.name === 'string'
          ? error.name
          : 'Error'
        logger.warn(`[dsh-meow-notify] 通知历史操作失败：${name}`)
      }
    } catch {
      // ignore
    }
  }
  return function recordHistory(method, ...args) {
    try {
      if (!history || typeof history !== 'object' && typeof history !== 'function') return
      const fn = history[method]
      if (typeof fn !== 'function') return
      const result = fn.apply(history, args)
      if (result && typeof result.then === 'function') {
        result.then(undefined, warnOnce)
      }
    } catch (error) {
      warnOnce(error)
    }
  }
}
