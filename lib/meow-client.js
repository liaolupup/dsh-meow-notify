/**
 * Minimal MeoW HTTP client for push, reply pull, and task close.
 *
 * API source: the MeoW agent helper (`/tmp/meow_agent.py` at design time).
 * Push:  POST {baseUrl}/{encodeURIComponent(nickname)}
 * Pull:  POST {manageBaseUrl}/agent/replies/pull
 * Close: POST {manageBaseUrl}/agent/tasks/close
 * Reply/close requests carry `Authorization: Bearer <apiKey>`; plain push
 * (allowReply:false) omits the Authorization header by design. All request
 * bodies are JSON.
 */

import { buildPushPayload } from './format.js'

export const DEFAULT_BASE_URL = 'https://api.chuckfang.com'
export const DEFAULT_MANAGE_BASE_URL = 'https://api.chuckfang.com:12500'
export const TASK_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/
export const OPTION_ID_PATTERN = /^[A-Za-z0-9_-]{1,16}$/
export const API_KEY_PATTERN = /^mw_[A-Za-z0-9_-]{22}$/
export const MAX_CHOICE_OPTIONS = 8

const trimBase = (value) => String(value ?? '').replace(/\/+$/, '')

/**
 * Parse a Retry-After header (seconds or HTTP date) into whole seconds.
 * @param {unknown} value - raw header value.
 * @param {number} fallbackSec - provider default when the header is absent or invalid.
 * @param {() => number} [now] - clock used for HTTP dates.
 * @returns {number} seconds, at least 1.
 */
export function parseRetryAfter(value, fallbackSec, now = Date.now) {
  if (typeof value !== 'string' || value.trim().length === 0) return fallbackSec
  const trimmed = value.trim()
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed)
    return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallbackSec
  }
  const date = Date.parse(trimmed)
  if (Number.isFinite(date)) return Math.max(1, Math.ceil((date - now()) / 1000))
  return fallbackSec
}

/**
 * Strictly validate a MeoW `agent_choice` reply payload.
 * @param {unknown} raw - the reply text.
 * @returns {{questionId: string, selectedOptionIds: string[], text: string, notifyOnCompletion: boolean} | null}
 */
export function parseChoiceReply(raw) {
  if (typeof raw !== 'string' || !raw.startsWith('{')) return null
  let answer
  try {
    answer = JSON.parse(raw)
  } catch {
    return null
  }
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) return null
  if (answer.kind !== 'agent_choice') return null
  const { questionId, selectedOptionIds, text, notifyOnCompletion } = answer
  if (typeof questionId !== 'string' || !TASK_ID_PATTERN.test(questionId)) return null
  if (!Array.isArray(selectedOptionIds) || selectedOptionIds.length > MAX_CHOICE_OPTIONS) return null
  if (!selectedOptionIds.every(item => typeof item === 'string' && OPTION_ID_PATTERN.test(item))) return null
  if (new Set(selectedOptionIds).size !== selectedOptionIds.length) return null
  if (typeof text !== 'string' || typeof notifyOnCompletion !== 'boolean') return null
  if (selectedOptionIds.length === 0 && text.trim().length === 0) return null
  return { questionId, selectedOptionIds, text, notifyOnCompletion }
}

const MAX_RESPONSE_BYTES = 65_536

/**
 * Read a fetch Response body as a bounded JSON object, never throwing.
 * A declared Content-Length over 64 KiB short-circuits without reading the
 * body; otherwise the body stream is read chunk by chunk and cancelled as
 * soon as the byte budget is exceeded. A response without a web-stream body
 * keeps the old `response.text()` fallback with the same length check.
 */
async function readJson(response) {
  try {
    const lengthHeader = response.headers?.get?.('content-length')
    if (typeof lengthHeader === 'string' && lengthHeader.length > 0) {
      const declared = Number(lengthHeader)
      if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
        try {
          await response.body?.cancel?.()
        } catch {
          // ignore cancellation failures
        }
        return {}
      }
    }
    let text
    const body = response.body
    if (body && typeof body.getReader === 'function') {
      const reader = body.getReader()
      const decoder = new TextDecoder()
      let total = 0
      let result = ''
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          const chunk = value instanceof Uint8Array ? value : new TextEncoder().encode(String(value ?? ''))
          total += chunk.byteLength
          if (total > MAX_RESPONSE_BYTES) {
            try {
              await reader.cancel()
            } catch {
              // ignore
            }
            return {}
          }
          result += decoder.decode(chunk, { stream: true })
        }
        text = result + decoder.decode()
      } catch {
        try {
          await reader.cancel()
        } catch {
          // ignore
        }
        return {}
      }
    } else {
      text = await response.text()
      if (typeof text !== 'string' || text.length === 0
        || Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) return {}
    }
    if (!text) return {}
    try {
      const data = JSON.parse(text)
      return data && typeof data === 'object' && !Array.isArray(data) ? data : {}
    } catch {
      return {}
    }
  } catch {
    return {}
  }
}

export class MeowClient {
  /**
   * @param {{fetchImpl?: typeof fetch, now?: () => number, timeoutMs?: number, baseUrl?: string, manageBaseUrl?: string}} [options] - client options.
   */
  constructor({
    fetchImpl = globalThis.fetch,
    now = Date.now,
    timeoutMs = 15_000,
    baseUrl = DEFAULT_BASE_URL,
    manageBaseUrl = DEFAULT_MANAGE_BASE_URL,
  } = {}) {
    this.fetchImpl = fetchImpl
    this.now = now
    this.timeoutMs = timeoutMs
    this.baseUrl = trimBase(baseUrl) || DEFAULT_BASE_URL
    this.manageBaseUrl = trimBase(manageBaseUrl) || DEFAULT_MANAGE_BASE_URL
  }

  /**
   * One POST with optional bearer auth, no redirect following, and a hard timeout.
   * @param {string} url - absolute endpoint.
   * @param {string|undefined} apiKey - MeoW API key; a missing/empty key omits Authorization.
   * @param {object} body - JSON body.
   * @returns {Promise<{status: number, headers: Headers, data: object} | {network: true, reason: 'timeout'|'network'}>}
   */
  async post(url, apiKey, body) {
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, this.timeoutMs)
    try {
      const headers = { 'Content-Type': 'application/json' }
      if (typeof apiKey === 'string' && apiKey.trim().length > 0) {
        headers.Authorization = `Bearer ${apiKey}`
      }
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        redirect: 'manual',
        signal: controller.signal,
      })
      const data = await readJson(response)
      return { status: response.status, headers: response.headers, data }
    } catch {
      return { network: true, reason: timedOut ? 'timeout' : 'network' }
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Send one notification.
   * @param {{nickname: string, apiKey?: string, title: string, message: string, category?: string, taskId?: string, replyOptions?: object, allowReply?: boolean}} input - notification.
   */
  async send({ nickname, apiKey, title, message, category = 'Agent通知', taskId, replyOptions, allowReply = true }) {
    const wantsReply = allowReply === true
    const { payload } = wantsReply
      ? buildPushPayload({ title, message, category, taskId, replyOptions })
      : buildPushPayload({ title, message, category })
    const url = `${this.baseUrl}/${encodeURIComponent(nickname)}`
    const result = await this.post(url, wantsReply ? apiKey : undefined, payload)
    if (result.network) return { ok: false, reason: result.reason }
    const { status, headers, data } = result
    if (status === 401) return { ok: false, reason: 'unauthorized', status }
    if (status === 403 || data.status === 403) return { ok: false, reason: 'forbidden', status: status === 403 ? status : 403 }
    if (status === 413 || data.status === 413) return { ok: false, reason: 'payload_too_large', status: 413 }
    if (status === 429 || data.status === 429) {
      return {
        ok: false,
        reason: 'rate_limited',
        status: 429,
        retryAfterSec: parseRetryAfter(headers?.get?.('retry-after'), 60, this.now),
      }
    }
    if (status >= 300 && status < 400) return { ok: false, reason: 'redirect', status }
    if (status === 200 && data.data === true) {
      const replyEnabled = wantsReply
        && String(headers?.get?.('x-meow-reply-enabled') ?? '').trim().toLowerCase() === 'true'
      const rawQuestionId = headers?.get?.('x-meow-reply-question-id') ?? ''
      const questionId = replyEnabled && TASK_ID_PATTERN.test(rawQuestionId) ? rawQuestionId : undefined
      const out = { ok: true, status, replyEnabled }
      if (questionId !== undefined) out.questionId = questionId
      return out
    }
    if (status === 200) return { ok: false, reason: 'rejected', status }
    return { ok: false, reason: 'http_error', status }
  }

  /**
   * Pull one pending reply for a task.
   * @param {{nickname: string, apiKey: string, taskId: string}} input - task identity.
   */
  async pull({ nickname, apiKey, taskId }) {
    const result = await this.post(`${this.manageBaseUrl}/agent/replies/pull`, apiKey, { taskId, nickname })
    if (result.network) return { kind: 'error', reason: result.reason }
    const { status, headers, data } = result
    if (status === 401 || data.status === 401) return { kind: 'unauthorized' }
    if (status === 403 || data.status === 403) return { kind: 'forbidden' }
    if (status === 410 || data.status === 410) return { kind: 'closed' }
    if (status === 429 || data.status === 429) {
      return {
        kind: 'rate_limited',
        retryAfterSec: parseRetryAfter(headers?.get?.('retry-after'), 50, this.now),
      }
    }
    if (status === 204) return { kind: 'empty' }
    if (status === 200) {
      const { messageId, text, expiresAt } = data
      if (typeof messageId === 'string' && messageId.length > 0
        && typeof text === 'string' && text.length > 0
        && typeof expiresAt === 'number' && Number.isInteger(expiresAt)) {
        return { kind: 'message', messageId, text, expiresAt }
      }
      return { kind: 'error', status }
    }
    return { kind: 'error', status }
  }

  /**
   * Best-effort close of a MeoW task so its reply polling stops.
   * @param {{nickname: string, apiKey: string, taskId: string}} input - task identity.
   */
  async close({ nickname, apiKey, taskId }) {
    const result = await this.post(`${this.manageBaseUrl}/agent/tasks/close`, apiKey, { taskId, nickname })
    if (result.network) return { ok: false, reason: result.reason }
    const { status, headers, data } = result
    if (status === 401 || data.status === 401) return { ok: false, reason: 'unauthorized', status }
    if (status === 403 || data.status === 403) return { ok: false, reason: 'forbidden', status }
    if (status === 429 || data.status === 429) {
      return {
        ok: false,
        reason: 'rate_limited',
        status: 429,
        retryAfterSec: parseRetryAfter(headers?.get?.('retry-after'), 60, this.now),
      }
    }
    if (status === 204 || status === 410) return { ok: true, closed: true, status }
    if (status >= 200 && status < 300) return { ok: true, closed: true, status }
    return { ok: false, reason: 'http_error', status }
  }
}
