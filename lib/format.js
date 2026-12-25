/**
 * Pure text formatting and MeoW payload budgeting helpers.
 *
 * MeoW limits: reply option labels are at most 160 UTF-16 units, at most 8
 * options are accepted, and the serialized replyOptions object must stay at
 * or below 1024 UTF-8 bytes. The push body is kept below 4000 UTF-8 bytes to
 * leave margin under the provider's size limit and avoid an HTTP 413.
 */

import { createHash, randomUUID } from 'node:crypto'

export const MAX_TITLE_UNITS = 200
export const MAX_MESSAGE_UNITS = 2000
export const MAX_OPTIONS = 8
export const MAX_LABEL_UNITS = 160
export const MAX_REPLY_OPTIONS_BYTES = 1024
export const MAX_PUSH_PAYLOAD_BYTES = 4000
export const DEFAULT_TITLE_PREFIX = '【DSH】'
export const TITLE_PREFIX_MAX_UNITS = 32
export const TASK_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/
export const OPTION_ID_PATTERN = /^[A-Za-z0-9_-]{1,16}$/

const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g
const CONTROL_CHAR = /[\u0000-\u001f\u007f-\u009f]/
const ALL_CONTROL_OR_SPACE = /[\s\u0000-\u001f\u007f-\u009f]+/g
// Used only to recognize a visually empty prefix. A prefix with visible
// content (including emoji ZWJ sequences) is returned without stripping these.
const INVISIBLE_PREFIX_CHARS = /[\s\u2800\p{Default_Ignorable_Code_Point}]+/gu

/**
 * Truncate by UTF-16 code units without leaving a dangling high surrogate.
 * @param {unknown} value - input value.
 * @param {number} maxUnits - maximum UTF-16 code units to keep.
 * @returns {string} the truncated string.
 */
export function truncateUtf16(value, maxUnits) {
  const str = value === undefined || value === null ? '' : String(value)
  const max = Number.isFinite(maxUnits) ? Math.max(0, Math.floor(maxUnits)) : 0
  if (str.length <= max) return str
  let out = str.slice(0, max)
  if (out.length > 0) {
    const last = out.charCodeAt(out.length - 1)
    if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1)
  }
  return out
}

/**
 * Coerce an arbitrary question id into MeoW's task/question id grammar.
 * @param {unknown} value - candidate id.
 * @returns {string} a non-empty valid id.
 */
export function toMeowId(value) {
  const raw = value === undefined || value === null ? '' : String(value).trim()
  const cleaned = raw
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 128)
  if (cleaned.length > 0) return cleaned
  return `q-${createHash('sha256').update(raw).digest('hex').slice(0, 32)}`
}

/** Collapse all whitespace and control characters into a single-line label. */
function cleanLabel(raw) {
  return String(raw ?? '').replace(ALL_CONTROL_OR_SPACE, ' ').trim()
}

/**
 * Build a MeoW `replyOptions` object from option strings or `{id,label}` items.
 * The returned `optionLabels` map ids back to the original, untruncated DSH
 * option labels so phone selections can be mapped to the original choice.
 * @param {Array<string|{id?: string, label?: string}>} options - display options.
 * @param {{questionId?: string, maxOptions?: number, maxLabelUnits?: number, maxBytes?: number, truncate?: (s: string, n: number) => string}} [opts] - limits.
 * @returns {{replyOptions?: {questionId: string, options: {id: string, label: string}[]}, optionLabels: Record<string, string>}}
 */
export function buildReplyOptions(options, opts = {}) {
  const {
    maxOptions = MAX_OPTIONS,
    maxLabelUnits = MAX_LABEL_UNITS,
    maxBytes = MAX_REPLY_OPTIONS_BYTES,
    truncate = truncateUtf16,
  } = opts
  const questionId = toMeowId(opts.questionId === undefined ? randomUUID() : opts.questionId)
  const source = Array.isArray(options) ? options : []
  const usedIds = new Set()
  const entries = []

  for (const item of source) {
    if (entries.length >= maxOptions) break
    let rawLabel
    let requestedId
    if (typeof item === 'string') {
      rawLabel = item
    } else if (item && typeof item === 'object') {
      rawLabel = item.label
      requestedId = item.id
    } else {
      continue
    }
    if (typeof rawLabel !== 'string') continue
    const original = rawLabel
    const display = cleanLabel(rawLabel)
    if (display.length === 0) continue
    let id
    if (typeof requestedId === 'string' && OPTION_ID_PATTERN.test(requestedId) && !usedIds.has(requestedId)) {
      id = requestedId
    } else {
      let n = entries.length
      id = `o${n}`
      while (usedIds.has(id)) {
        n++
        id = `o${n}`
      }
    }
    usedIds.add(id)
    entries.push({ id, label: truncate(display, maxLabelUnits), original })
  }

  const kept = []
  const optionLabels = {}
  for (const entry of entries) {
    kept.push({ id: entry.id, label: entry.label })
    optionLabels[entry.id] = entry.original
    const proposed = { questionId, options: kept }
    if (Buffer.byteLength(JSON.stringify(proposed), 'utf8') > maxBytes) {
      kept.pop()
      delete optionLabels[entry.id]
      continue
    }
  }

  if (kept.length === 0) return { replyOptions: undefined, optionLabels: {} }
  return { replyOptions: { questionId, options: kept }, optionLabels }
}

/** Normalize a notification title to one trimmed line. */
export function cleanTitle(value) {
  return String(value ?? '').replace(ALL_CONTROL_OR_SPACE, ' ').trim()
}

/**
 * Normalize a configurable notification title prefix. Non-strings, control
 * characters, and prefixes over 32 UTF-16 units are invalid (`undefined`); a
 * blank or visually empty string (whitespace/zero-width/format characters
 * only) is valid and means "no prefix".
 * @param {unknown} value - candidate prefix.
 * @returns {string|undefined} normalized prefix, '' for blank, or undefined.
 */
export function normalizeTitlePrefix(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) return ''
  if (trimmed.replace(INVISIBLE_PREFIX_CHARS, '').length === 0) return ''
  if (trimmed.length > TITLE_PREFIX_MAX_UNITS) return undefined
  if (CONTROL_CHAR.test(trimmed)) return undefined
  return trimmed.replace(/\s+/g, ' ')
}

/**
 * Add the configured prefix and exactly one ASCII space to a cleaned title.
 * An empty/blank/invalid prefix, or an empty title, returns the cleaned title
 * unchanged so a lone prefix is never emitted.
 * @param {unknown} title - notification title.
 * @param {unknown} [titlePrefix] - configured prefix; undefined uses the default.
 * @returns {string} the title to hand to the delivery payload builder.
 */
export function applyTitlePrefix(title, titlePrefix = DEFAULT_TITLE_PREFIX) {
  const safeTitle = cleanTitle(title)
  if (safeTitle.length === 0) return ''
  const prefix = normalizeTitlePrefix(titlePrefix)
  if (prefix === undefined || prefix.length === 0) return safeTitle
  return `${prefix} ${safeTitle}`
}

/** Normalize a notification body while keeping line breaks the user wrote. */
export function cleanMessage(value) {
  return String(value ?? '').replace(CONTROL_CHARS, ' ')
}

/**
 * Build the exact JSON body sent to MeoW, fitting title/message into the
 * payload budget while keeping valid surrogate pairs intact.
 * @param {{title?: unknown, message?: unknown, category?: string, taskId?: string, replyOptions?: object, maxBytes?: number}} input - notification fields.
 * @returns {{payload: object, title: string, message: string, replyOptions?: object}}
 */
export function buildPushPayload({
  title,
  message,
  category = 'Agent通知',
  taskId,
  replyOptions,
  maxBytes = MAX_PUSH_PAYLOAD_BYTES,
} = {}) {
  let safeTitle = truncateUtf16(cleanTitle(title), MAX_TITLE_UNITS)
  let safeMessage = truncateUtf16(cleanMessage(message), MAX_MESSAGE_UNITS)
  const hasTaskId = typeof taskId === 'string' && taskId.length > 0

  let safeReplyOptions
  if (hasTaskId && replyOptions && typeof replyOptions === 'object' && !Array.isArray(replyOptions)) {
    const validShape = typeof replyOptions.questionId === 'string'
      && TASK_ID_PATTERN.test(replyOptions.questionId)
      && Array.isArray(replyOptions.options)
      && replyOptions.options.length <= MAX_OPTIONS
      && replyOptions.options.every(option => option && typeof option.id === 'string'
        && OPTION_ID_PATTERN.test(option.id)
        && typeof option.label === 'string')
    if (validShape
      && Buffer.byteLength(JSON.stringify(replyOptions), 'utf8') <= MAX_REPLY_OPTIONS_BYTES) {
      safeReplyOptions = replyOptions
    }
  }

  const makePayload = (t, m) => ({
    ...(hasTaskId ? { taskId } : {}),
    title: t,
    msg: m,
    category,
    ...(safeReplyOptions === undefined ? {} : { replyOptions: safeReplyOptions }),
  })
  const bytesOf = (t, m) => Buffer.byteLength(JSON.stringify(makePayload(t, m)), 'utf8')

  if (bytesOf(safeTitle, safeMessage) > maxBytes) {
    // First make the title fit on its own, then spend the remaining budget on
    // the body. Binary search by UTF-16 length because bytes are not uniform.
    if (bytesOf(safeTitle, '') > maxBytes) {
      let lo = 0
      let hi = safeTitle.length
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2)
        if (bytesOf(truncateUtf16(safeTitle, mid), '') <= maxBytes) lo = mid
        else hi = mid - 1
      }
      safeTitle = truncateUtf16(safeTitle, lo)
    }
    if (bytesOf(safeTitle, safeMessage) > maxBytes) {
      let lo = 0
      let hi = safeMessage.length
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2)
        if (bytesOf(safeTitle, truncateUtf16(safeMessage, mid)) <= maxBytes) lo = mid
        else hi = mid - 1
      }
      safeMessage = truncateUtf16(safeMessage, lo)
    }
  }

  const payload = makePayload(safeTitle, safeMessage)
  const out = { payload, title: safeTitle, message: safeMessage }
  if (safeReplyOptions !== undefined) out.replyOptions = safeReplyOptions
  return out
}

/**
 * Render a phone reply into the text prefix injected into the agent session.
 * @param {{title?: string, text?: string, selectionLabels?: string[]}} input - reply content.
 * @returns {string} text for createUserMessage.
 */
export function formatReplyForAgent({ title, text, selectionLabels } = {}) {
  const lines = ['【来自 MeoW 的手机回复】']
  const safeTitle = title === undefined || title === null ? '' : cleanTitle(title)
  if (safeTitle) lines.push(`关于：${truncateUtf16(safeTitle, 120)}`)
  const labels = Array.isArray(selectionLabels)
    ? selectionLabels.filter(label => typeof label === 'string' && label.length > 0)
    : []
  if (labels.length > 0) lines.push(`所选：${labels.join('、')}`)
  const body = text === undefined || text === null ? '' : String(text)
  if (body.trim().length > 0) lines.push(body)
  return lines.join('\n')
}

/**
 * One-line-ish summary of DSH questions for a notification body.
 * @param {Array<{question?: string}>} questions - DSH questions.
 * @param {number} [maxUnits] - maximum UTF-16 units.
 * @returns {string} summary text.
 */
export function summarizeQuestions(questions, maxUnits = 800) {
  const list = Array.isArray(questions) ? questions : []
  const parts = list.map((item, index) => {
    const question = String(item?.question ?? '').trim() || '（无题目）'
    return list.length > 1 ? `${index + 1}. ${question}` : question
  })
  return truncateUtf16(parts.join('\n'), maxUnits)
}
