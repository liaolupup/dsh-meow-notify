/**
 * Notification sending policy shared by automatic prompts, completion
 * notifications, the model tool, and the settings test route.
 *
 * Auto notifications wait for a slot in the global MeoW send gate and retry
 * a 429 a bounded number of times. The model tool never waits: it checks the
 * per-session LLM limiter and the global gate without blocking and returns
 * `retryAfterSec` so the model can decide when to call again.
 */

import { createHash, randomUUID } from 'node:crypto'

import { applyTitlePrefix, buildPushPayload } from './format.js'
import { createHistoryRecorder } from './history-store.js'
import { allowsKindReply, resolveReplyPolicy } from './reply-policy.js'
import { normalizeExcludedWorkspaces } from './workspace-exclusion.js'

const NOOP_LOGGER = { debug() {}, info() {}, warn() {}, error() {} }
const MAX_AUTO_RETRIES = 2

/** Human-readable failure text that never contains key material. */
export function describeFailure(result) {
  const reason = result?.reason
  if (reason === 'not_configured') return '尚未配置 MeoW 昵称或 API Key，请在“设置 → MeoW 通知”中填写'
  if (reason === 'disabled') return 'MeoW 通知已在设置中关闭'
  if (reason === 'muted') return '当前会话已静音，请先发送 /meow unmute'
  if (reason === 'excluded_workspace') return '当前工作区已排除通知，请在“设置 → MeoW 通知”中调整'
  if (reason === 'rate_limited') {
    return Number.isFinite(result?.retryAfterSec)
      ? `MeoW 发送受限，请在约 ${Math.ceil(result.retryAfterSec)} 秒后重试`
      : 'MeoW 发送受限，请稍后重试'
  }
  if (reason === 'duplicate') return '相同标题与正文最近已发送，本次已去重'
  if (reason === 'unauthorized') return 'MeoW API Key 无效或已失效（401）'
  if (reason === 'forbidden') return 'MeoW 拒绝访问（403），请检查昵称与 API Key 是否匹配'
  if (reason === 'payload_too_large') return '通知内容过长（413），请缩短标题、正文或选项'
  if (reason === 'timeout') return '连接 MeoW 超时，请稍后重试'
  if (reason === 'network') return '无法连接 MeoW，请检查网络后重试'
  if (reason === 'redirect') return 'MeoW 返回了重定向，出于安全考虑未跟随'
  return '发送 MeoW 通知失败'
}

/**
 * @param {{
 *   store: {get: () => Promise<object>},
 *   client: {send: Function, close: Function},
 *   gate: {waitForSlot: Function, tryAcquire: Function, cooldown: Function},
 *   limiter: {check: Function, record: Function},
 *   presence?: {isFocused?: Function},
 *   logger?: object,
 *   history?: object,
 *   now?: () => number,
 *   makeTaskId?: () => string,
 * }} deps - injected dependencies.
 */
export function createSender({
  store,
  client,
  gate,
  limiter,
  logger = NOOP_LOGGER,
  now = Date.now,
  makeTaskId = randomUUID,
  history,
  presence,
  isSessionExcluded = () => false,
} = {}) {
  const log = logger && typeof logger === 'object' ? logger : NOOP_LOGGER
  const safeLog = (level, ...args) => {
    try {
      if (typeof log[level] === 'function') log[level](...args)
    } catch {
      // never break the event chain for logging
    }
  }
  const recordHistory = createHistoryRecorder(history, log)
  const suppressForFocus = (effective) => {
    if (!effective || effective.suppressWhenFocused === false) return false
    try {
      return Boolean(presence && typeof presence.isFocused === 'function' && presence.isFocused() === true)
    } catch {
      return false
    }
  }
  const normalizeContext = (context, sessionId, agentId) => {
    const result = context && typeof context === 'object' && !Array.isArray(context) ? { ...context } : {}
    if (typeof sessionId === 'string' && sessionId.length > 0 && !result.sessionId) result.sessionId = sessionId
    if (typeof agentId === 'string' && agentId.length > 0 && !result.agentId) result.agentId = agentId
    return result
  }
  /**
   * Record a successful send. Everything here is best-effort: a formatting or
   * history failure must never alter the send result or throw to the caller.
   */
  const recordSentHistory = ({
    kind, taskId, title, message, replyOptions, expectReply, response, effective, context,
  }) => {
    try {
      const payload = expectReply === true
        ? buildPushPayload({
          title,
          message,
          category: effective.category,
          taskId,
          replyOptions,
        })
        : buildPushPayload({ title, message, category: effective.category })
      recordHistory('recordSent', {
        kind,
        taskId,
        title: payload.title,
        message: payload.message,
        category: effective.category,
        replyEnabled: expectReply === true && response.replyEnabled === true,
        expectReply: expectReply === true,
        ...(expectReply === true && typeof response.questionId === 'string' ? { questionId: response.questionId } : {}),
        ...context,
      })
    } catch {
      // Never let history preparation affect delivery or the returned value.
    }
  }
  const isExcluded = async (effective, sessionId, context) => {
    const excluded = normalizeExcludedWorkspaces(effective?.excludedWorkspaces)
    if (excluded.length === 0) return false
    if (typeof isSessionExcluded !== 'function') return false
    try {
      return Boolean(await isSessionExcluded({
        sessionId,
        workspacePath: context && typeof context === 'object' ? context.workspacePath : undefined,
        excludedWorkspaces: excluded,
      }))
    } catch {
      return false
    }
  }
  /** @type {Map<string, number>} */
  const mutedUntil = new Map()

  const readEffective = async () => {
    try {
      return await store.get()
    } catch (error) {
      safeLog('warn', `[dsh-meow-notify] 读取设置失败：${error instanceof Error ? error.name : 'error'}`)
      return undefined
    }
  }

  const pruneMute = (sessionId) => {
    const until = mutedUntil.get(sessionId)
    if (until === undefined) return undefined
    if (now() >= until) {
      mutedUntil.delete(sessionId)
      return undefined
    }
    return until
  }

  const isMuted = (sessionId) => pruneMute(sessionId) !== undefined

  const successResult = (response, taskId, allowReply) => ({
    ok: true,
    sent: true,
    replyEnabled: allowReply === true && response.replyEnabled === true,
    taskId,
    ...(allowReply === true && typeof response.questionId === 'string' ? { questionId: response.questionId } : {}),
    ...(response.status !== undefined ? { status: response.status } : {}),
  })

  const failureResult = (response, fallbackReason = 'error') => ({
    ok: false,
    sent: false,
    reason: response.reason ?? fallbackReason,
    ...(response.retryAfterSec !== undefined ? { retryAfterSec: response.retryAfterSec } : {}),
    ...(response.status !== undefined ? { status: response.status } : {}),
  })

  const sendAuto = async (effective, { title, message, replyOptions, allowReply = false, signal, historyMeta }) => {
    const taskId = makeTaskId()
    const prefixedTitle = applyTitlePrefix(title, effective.titlePrefix)
    for (let attempt = 0; attempt <= MAX_AUTO_RETRIES; attempt++) {
      if (signal?.aborted) return { ok: false, sent: false, reason: 'cancelled' }
      const slot = await gate.waitForSlot(signal)
      if (!slot?.ok) return { ok: false, sent: false, reason: 'cancelled' }
      if (signal?.aborted) return { ok: false, sent: false, reason: 'cancelled' }
      let response
      try {
        const clientInput = {
          nickname: effective.nickname,
          title: prefixedTitle,
          message,
          category: effective.category,
          allowReply: allowReply === true,
        }
        if (allowReply === true) {
          clientInput.apiKey = effective.apiKey
          clientInput.taskId = taskId
          if (replyOptions !== undefined) clientInput.replyOptions = replyOptions
        }
        response = await client.send(clientInput)
      } catch (error) {
        response = { ok: false, reason: 'network' }
      }
      if (response.ok) {
        const result = successResult(response, taskId, allowReply)
        if (historyMeta) {
          recordSentHistory({
            ...historyMeta,
            taskId,
            title: prefixedTitle,
            message,
            replyOptions,
            expectReply: allowReply,
            response,
            effective,
          })
        }
        return result
      }
      if (response.reason === 'rate_limited') {
        const retry = Number.isFinite(response.retryAfterSec) ? Math.max(1, response.retryAfterSec) : 60
        gate.cooldown(retry)
        if (attempt < MAX_AUTO_RETRIES) continue
        return { ok: false, sent: false, reason: 'rate_limited', retryAfterSec: retry, status: response.status }
      }
      if (response.reason !== 'cancelled') {
        safeLog('warn', `[dsh-meow-notify] MeoW 通知发送失败：${response.reason ?? 'error'}`)
      }
      return failureResult(response)
    }
    return { ok: false, sent: false, reason: 'error' }
  }

  const notifyPrompt = async ({
    sessionId, kind, title, message, replyOptions, expectReply = true, signal, context,
  } = {}) => {
    const effective = await readEffective()
    if (!effective) return { ok: false, sent: false, reason: 'error' }
    if (!effective.enabled) return { ok: false, sent: false, reason: 'disabled' }
    if (await isExcluded(effective, sessionId, context)) return { ok: false, sent: false, reason: 'excluded_workspace' }
    if (isMuted(sessionId)) return { ok: false, sent: false, reason: 'muted' }
    if (!effective.nickname || !effective.apiKey) return { ok: false, sent: false, reason: 'not_configured' }
    if (suppressForFocus(effective)) {
      return { ok: true, sent: false, suppressed: true, reason: 'foreground' }
    }
    const historyKind = kind === 'approval' ? 'approval' : 'question'
    const allowReply = expectReply === true && allowsKindReply(effective, historyKind)
    return await sendAuto(effective, {
      title,
      message,
      replyOptions: allowReply ? replyOptions : undefined,
      allowReply,
      signal,
      historyMeta: {
        kind: historyKind,
        context: normalizeContext(context, sessionId),
      },
    })
  }

  const notifyCompletion = async ({ sessionId, kind, title, message, expectReply = true, signal, context } = {}) => {
    const effective = await readEffective()
    if (!effective) return { ok: false, sent: false, reason: 'error' }
    if (!effective.enabled) return { ok: false, sent: false, reason: 'disabled' }
    if (await isExcluded(effective, sessionId, context)) return { ok: false, sent: false, reason: 'excluded_workspace' }
    if (isMuted(sessionId)) return { ok: false, sent: false, reason: 'muted' }
    if (!effective.nickname || !effective.apiKey) return { ok: false, sent: false, reason: 'not_configured' }
    if (suppressForFocus(effective)) {
      return { ok: true, sent: false, suppressed: true, reason: 'foreground' }
    }
    const historyKind = kind === 'goal' ? 'goal' : 'completion'
    const allowReply = expectReply === true && resolveReplyPolicy(effective)[historyKind] === true
    return await sendAuto(effective, {
      title,
      message,
      allowReply,
      signal,
      historyMeta: {
        kind: historyKind,
        context: normalizeContext(context, sessionId),
      },
    })
  }

  const notifyTool = async ({
    sessionId, title, message, replyOptions, expectReply = true, context, automationOrigin = false,
  } = {}) => {
    const effective = await readEffective()
    if (!effective) return { ok: false, sent: false, reason: 'error' }
    if (!effective.enabled) return { ok: false, sent: false, reason: 'disabled' }
    if (await isExcluded(effective, sessionId, context)) return { ok: false, sent: false, reason: 'excluded_workspace' }
    if (isMuted(sessionId)) return { ok: false, sent: false, reason: 'muted' }
    if (!effective.nickname || !effective.apiKey) return { ok: false, sent: false, reason: 'not_configured' }
    // Only a scheduled automation turn's tool call (derived by lib/tool.js from
    // the session log) bypasses foreground suppression. Every other meow_notify
    // call and all automatic notifications stay suppressed as before.
    if (automationOrigin !== true && suppressForFocus(effective)) {
      return { ok: true, sent: false, suppressed: true, reason: 'foreground' }
    }
    const allowReply = expectReply === true && resolveReplyPolicy(effective).tool === true
    const prefixedTitle = applyTitlePrefix(title, effective.titlePrefix)
    const hash = createHash('sha256').update(`${String(title)}\u0000${String(message)}`).digest('hex')
    const limit = limiter.check({ sessionId, hash })
    if (!limit.allowed) {
      return {
        ok: false,
        sent: false,
        reason: limit.reason === 'duplicate' ? 'duplicate' : 'rate_limited',
        retryAfterSec: limit.retryAfterSec,
      }
    }
    const slot = gate.tryAcquire()
    if (!slot.ok) {
      return { ok: false, sent: false, reason: 'rate_limited', retryAfterSec: slot.retryAfterSec }
    }
    // A send attempt consumes LLM quota even if MeoW then rejects it, so a
    // failing endpoint cannot be hammered by the model on every step.
    limiter.record({ sessionId, hash })
    const taskId = makeTaskId()
    let response
    try {
      const clientInput = {
        nickname: effective.nickname,
        title: prefixedTitle,
        message,
        category: effective.category,
        allowReply,
      }
      if (allowReply) {
        clientInput.apiKey = effective.apiKey
        clientInput.taskId = taskId
        if (replyOptions !== undefined) clientInput.replyOptions = replyOptions
      }
      response = await client.send(clientInput)
    } catch {
      response = { ok: false, reason: 'network' }
    }
    if (response.ok) {
      const result = successResult(response, taskId, allowReply)
      recordSentHistory({
        kind: 'tool',
        taskId,
        title: prefixedTitle,
        message,
        replyOptions,
        expectReply: allowReply,
        response,
        effective,
        context: normalizeContext(context, sessionId),
      })
      return result
    }
    if (response.reason === 'rate_limited') {
      const retry = Number.isFinite(response.retryAfterSec) ? Math.max(1, response.retryAfterSec) : 60
      gate.cooldown(retry)
      return { ok: false, sent: false, reason: 'rate_limited', retryAfterSec: retry, status: response.status }
    }
    return failureResult(response)
  }

  const sendTest = async ({ expectReply = false, mode = 'page', context, sessionId, agentId } = {}) => {
    const allowReply = mode === 'command'
    const testTitle = 'MeoW 通知测试'
    const testMessage = '这是一条来自 DeepSeek Harness 的测试通知。收到说明 MeoW 通知配置正确。'
    const effective = await readEffective()
    if (!effective) {
      return { ok: false, sent: false, replyEnabled: false, error: '读取 MeoW 设置失败，请稍后重试' }
    }
    if (!effective.nickname || !effective.apiKey) {
      return {
        ok: false,
        sent: false,
        replyEnabled: false,
        reason: 'not_configured',
        error: '尚未配置 MeoW 昵称或 API Key，请先在“设置 → MeoW 通知”中填写',
      }
    }
    if (await isExcluded(effective, sessionId, context)) {
      const excludedResult = { ok: false, sent: false, replyEnabled: false, reason: 'excluded_workspace' }
      return { ...excludedResult, error: describeFailure(excludedResult) }
    }
    const result = await sendAuto(effective, {
      title: testTitle,
      message: testMessage,
      allowReply,
      historyMeta: {
        kind: mode === 'command' ? 'test-command' : 'test-page',
        context: normalizeContext(context, sessionId, agentId),
      },
    })
    if (!result.ok) {
      return {
        ok: false,
        sent: false,
        replyEnabled: false,
        reason: result.reason,
        ...(result.retryAfterSec !== undefined ? { retryAfterSec: result.retryAfterSec } : {}),
        error: describeFailure(result),
      }
    }
    return {
      ok: true,
      sent: true,
      replyEnabled: result.replyEnabled === true,
      taskId: result.taskId,
    }
  }

  const closeTask = async (taskId, reason = 'closed') => {
    if (typeof taskId === 'string' && taskId.length > 0) {
      // A sender-side early close (host settled before reply polling opened,
      // a delivery-only test, etc.) is as terminal as a reply-manager stop.
      // The history store makes recordClosed idempotent per taskId.
      recordHistory('recordClosed', taskId, reason)
    }
    try {
      const effective = await readEffective()
      if (!effective?.nickname || !effective?.apiKey) return
      await client.close({ nickname: effective.nickname, apiKey: effective.apiKey, taskId })
    } catch (error) {
      safeLog('debug', `[dsh-meow-notify] 关闭 MeoW 任务失败：${error instanceof Error ? error.name : 'error'}`)
    }
  }

  return {
    notifyPrompt,
    notifyCompletion,
    notifyTool,
    sendTest,
    closeTask,
    isMuted,
    mute(sessionId, minutes) {
      mutedUntil.set(sessionId, now() + minutes * 60_000)
    },
    unmute(sessionId) {
      mutedUntil.delete(sessionId)
    },
    /** Remaining mute time in seconds, 0 when not muted. */
    muteRemainingSec(sessionId) {
      const until = pruneMute(sessionId)
      if (until === undefined) return 0
      return Math.max(1, Math.ceil((until - now()) / 1000))
    },
  }
}
