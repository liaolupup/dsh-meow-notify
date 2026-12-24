/**
 * Host event wiring logic that is independent of a live DSH Context.
 *
 * - approval/request and user-questions/request hooks debounce notifications,
 *   optionally race an explicit phone choice against the desktop answerer,
 *   and never let a notification failure change the host flow.
 * - completion notifications cover long completed turns and completed goals.
 * - desktop user messages cancel pending reply tasks; this plugin's own
 *   injected messages do not.
 */

import { randomUUID } from 'node:crypto'

import {
  buildReplyOptions,
  formatReplyForAgent,
  summarizeQuestions,
  truncateUtf16,
} from './format.js'
import { createHistoryContext } from './history-context.js'
import { buildQuestionPlan, decideApprovalReply, isApprovalRejectText, mapQuestionReply } from './prompts.js'
import { allowsKindReply, resolveReplyPolicy } from './reply-policy.js'

const NOOP_LOGGER = { debug() {}, info() {}, warn() {}, error() {} }
const DEFAULT_TIMERS = { setTimeout, clearTimeout }

function safeLog(logger, level, ...args) {
  try {
    if (typeof logger?.[level] === 'function') logger[level](...args)
  } catch {
    // Logging must never break a host event chain.
  }
}

/** True when a session object is a subagent-origin session. */
export function isSubagentSession(session) {
  if (!session || typeof session !== 'object') return false
  return session.header?.origin === 'subagent' || session.origin === 'subagent'
}

/** True when the live agent belongs to a subagent-origin session. */
export function isSubagent(agent) {
  if (!agent || typeof agent !== 'object') return false
  return isSubagentSession(agent.session) || agent.origin === 'subagent'
}

/** Only ordinary main-agent sessions receive notifications. */
export function shouldAcceptAgent(agent) {
  return Boolean(agent) && !isSubagent(agent)
}

function sessionIdOf(agent) {
  const id = agent?.session?.id
  return typeof id === 'string' && id.length > 0 ? id : undefined
}

function readEffectiveSettings(getSettings, fallback) {
  if (typeof getSettings !== 'function') return Promise.resolve(fallback)
  return Promise.resolve()
    .then(() => getSettings())
    .then(value => (value && typeof value === 'object' ? value : fallback))
    .catch(() => fallback)
}

function startHost(next) {
  try {
    return Promise.resolve(next())
  } catch (error) {
    return Promise.reject(error)
  }
}

function unwrapHost(outcome) {
  if (outcome.kind === 'host') return outcome.value
  throw outcome.error
}

function describeReason(req) {
  const display = req?.displayReason
  if (display && typeof display === 'object') {
    if (typeof display.zh === 'string' && display.zh.trim().length > 0) return display.zh.trim()
    if (typeof display.en === 'string' && display.en.trim().length > 0) return display.en.trim()
    for (const value of Object.values(display)) {
      if (typeof value === 'string' && value.trim().length > 0) return value.trim()
    }
  }
  return typeof req?.reason === 'string' ? req.reason.trim() : ''
}

function approvalNotificationText(req, remote) {
  const toolName = typeof req?.toolName === 'string' && req.toolName.trim().length > 0
    ? req.toolName.trim()
    : '工具'
  const title = `需要授权：${truncateUtf16(toolName, 120)}`
  const lines = [`工具「${toolName}」请求你的授权。`]
  const reason = describeReason(req)
  if (reason) lines.push(`原因：${truncateUtf16(reason, 600)}`)
  if (remote) {
    lines.push('请勾选“允许一次”并发送；不勾选时，在输入框回复“拒绝”并发送即为拒绝。只回复其他文字仅作补充，不会授权或拒绝。')
  } else {
    lines.push('请在电脑端确认。')
  }
  return { title, message: lines.join('\n') }
}

function questionNotificationText(plan, index, total) {
  const question = plan.question ?? {}
  const header = typeof question.header === 'string' ? question.header.trim() : ''
  let title = header ? `需要你的回答：${header}` : '需要你的回答'
  if (total > 1) title += `（${index + 1}/${total}）`
  const lines = [String(question.question ?? '').trim() || '（无题目）']
  const detail = typeof question.detail === 'string' ? question.detail.trim() : ''
  if (detail) lines.push(truncateUtf16(detail, 1200))
  if (plan.meowOptions) {
    lines.push(question.multiSelect === true
      ? '可选择多个选项；也可直接回复文字自定义回答。'
      : '请只选择一个选项（多选无效）；也可直接回复文字自定义回答。')
  } else {
    lines.push('请直接回复文字作答。')
  }
  return { title: truncateUtf16(title, 160), message: lines.join('\n\n') }
}

function mergeAbortSignals(original, controller) {
  if (!original) return controller.signal
  try {
    if (typeof AbortSignal.any === 'function') return AbortSignal.any([original, controller.signal])
  } catch {
    // fall through to forwarding
  }
  if (original.aborted) {
    try {
      controller.abort()
    } catch {
      // ignore
    }
  } else {
    original.addEventListener?.('abort', () => {
      try {
        controller.abort()
      } catch {
        // ignore
      }
    }, { once: true })
  }
  return controller.signal
}

/**
 * @param {{
 *   config?: object, getSettings?: () => Promise<object>,
 *   sender: object, replies: object, injectText: Function,
 *   logger?: object, now?: () => number, timers?: {setTimeout: Function, clearTimeout: Function},
 * }} deps - injected dependencies.
 */
export function createPromptHandlers({
  config = {},
  getSettings,
  sender,
  replies,
  injectText,
  logger = NOOP_LOGGER,
  timers = DEFAULT_TIMERS,
  sessionTitle,
} = {}) {
  const log = logger && typeof logger === 'object' ? logger : NOOP_LOGGER
  const timerApi = timers && typeof timers.setTimeout === 'function' ? timers : DEFAULT_TIMERS
  const contextFor = (agent) => createHistoryContext({ agent, sessionTitle })
  const closeEarlyTask = async (taskId, reason) => {
    try {
      await sender.closeTask?.(taskId, reason)
    } catch {
      // History/remote close failures must not change the host flow.
    }
  }

  const readSettings = () => readEffectiveSettings(getSettings, config)
  const debounceMsOf = (settings) => {
    const value = Number(settings?.debounceMs ?? config.debounceMs ?? 8000)
    return Number.isFinite(value) && value >= 0 ? value : 8000
  }

  const safeInject = (agent, input, taskId) => {
    try {
      injectText(agent, formatReplyForAgent(input), { taskId })
    } catch (error) {
      safeLog(log, 'warn', `[dsh-meow-notify] 注入手机回复失败：${error instanceof Error ? error.name : 'error'}`)
    }
  }

  /** A cancellable debounce wait with injected timers. */
  const beginDebounce = (ms, outerSignal) => {
    const controller = new AbortController()
    const onOuterAbort = () => {
      try {
        controller.abort()
      } catch {
        // ignore
      }
    }
    if (outerSignal) {
      if (outerSignal.aborted) controller.abort()
      else outerSignal.addEventListener?.('abort', onOuterAbort, { once: true })
    }
    const promise = new Promise((resolve) => {
      if (controller.signal.aborted) {
        resolve({ kind: 'aborted' })
        return
      }
      let done = false
      const finish = (value) => {
        if (done) return
        done = true
        timerApi.clearTimeout(timer)
        controller.signal.removeEventListener?.('abort', onAbort)
        resolve(value)
      }
      const onAbort = () => finish({ kind: 'aborted' })
      const timer = timerApi.setTimeout(() => finish({ kind: 'timer' }), Math.max(0, ms))
      controller.signal.addEventListener?.('abort', onAbort, { once: true })
    })
    const cancel = () => {
      try {
        controller.abort()
      } catch {
        // ignore
      }
      outerSignal?.removeEventListener?.('abort', onOuterAbort)
    }
    return { promise, cancel }
  }

  const observeApproval = async (req, next, settings, agent, sessionId) => {
    const context = contextFor(agent)
    const hostPromise = startHost(next)
    const hostOutcomeP = hostPromise.then(
      value => ({ kind: 'host', value }),
      error => ({ kind: 'hostError', error }),
    )
    const notifyAbort = new AbortController()
    const abortNotify = () => {
      try {
        notifyAbort.abort()
      } catch {
        // ignore
      }
    }
    hostPromise.then(abortNotify, abortNotify)
    const onAbort = () => abortNotify()
    req.signal?.addEventListener?.('abort', onAbort, { once: true })
    try {
      const debounce = beginDebounce(debounceMsOf(settings), req.signal)
      let first
      try {
        first = await Promise.race([hostOutcomeP, debounce.promise])
      } finally {
        debounce.cancel()
      }
      if (first.kind === 'timer' && !req.signal?.aborted) {
        const notification = approvalNotificationText(req, false)
        // Reminder-only mode: no reply capability, remote task, or polling.
        void (async () => {
          try {
            await sender.notifyPrompt({
              sessionId,
              agentId: agent.id,
              kind: 'approval',
              title: notification.title,
              message: notification.message,
              replyOptions: undefined,
              expectReply: false,
              signal: notifyAbort.signal,
              context,
            })
          } catch (error) {
            safeLog(log, 'warn', '[dsh-meow-notify] 发送授权提醒失败：' + (error instanceof Error ? error.name : 'error'))
          }
        })()
      }
    } catch (error) {
      safeLog(log, 'warn', '[dsh-meow-notify] 授权提醒逻辑异常：' + (error instanceof Error ? error.name : 'error'))
    }
    const outcome = await hostOutcomeP
    abortNotify()
    req.signal?.removeEventListener?.('abort', onAbort)
    return unwrapHost(outcome)
  }

  const observeQuestions = async (req, next, settings, agent, sessionId, questions) => {
    const context = contextFor(agent)
    const hostPromise = startHost(next)
    const hostOutcomeP = hostPromise.then(
      value => ({ kind: 'host', value }),
      error => ({ kind: 'hostError', error }),
    )
    const notifyAbort = new AbortController()
    const abortNotify = () => {
      try {
        notifyAbort.abort()
      } catch {
        // ignore
      }
    }
    hostPromise.then(abortNotify, abortNotify)
    const onAbort = () => abortNotify()
    req.signal?.addEventListener?.('abort', onAbort, { once: true })
    try {
      const debounce = beginDebounce(debounceMsOf(settings), req.signal)
      let first
      try {
        first = await Promise.race([hostOutcomeP, debounce.promise])
      } finally {
        debounce.cancel()
      }
      if (first.kind === 'timer' && !req.signal?.aborted) {
        const title = '需要你的回答'
        const message = `${summarizeQuestions(questions, 800)}\n\n请在电脑端回答。`
        // Reminder-only mode: no reply capability, remote task, or polling.
        void (async () => {
          try {
            await sender.notifyPrompt({
              sessionId,
              agentId: agent.id,
              kind: 'user-question',
              title,
              message,
              replyOptions: undefined,
              expectReply: false,
              signal: notifyAbort.signal,
              context,
            })
          } catch (error) {
            safeLog(log, 'warn', '[dsh-meow-notify] 发送提问提醒失败：' + (error instanceof Error ? error.name : 'error'))
          }
        })()
      }
    } catch (error) {
      safeLog(log, 'warn', '[dsh-meow-notify] 提问提醒逻辑异常：' + (error instanceof Error ? error.name : 'error'))
    }
    const outcome = await hostOutcomeP
    abortNotify()
    req.signal?.removeEventListener?.('abort', onAbort)
    return unwrapHost(outcome)
  }

  const decideApproval = async (req, next, settings, agent, sessionId) => {
    const context = contextFor(agent)
    const controller = new AbortController()
    const originalSignal = req.signal
    const mergedSignal = mergeAbortSignals(originalSignal, controller)
    try {
      req.signal = mergedSignal
    } catch {
      // A frozen request still races correctly, only without desktop-card retraction.
    }

    const hostPromise = startHost(next)
    let hostSettled = false
    hostPromise.then(() => {
      hostSettled = true
    }, () => {
      hostSettled = true
    })
    const hostOutcomeP = hostPromise.then(
      value => ({ kind: 'host', value }),
      error => ({ kind: 'hostError', error }),
    )
    const hostResult = async () => unwrapHost(await hostOutcomeP)
    const notifyAbort = new AbortController()
    const abortNotify = () => {
      try {
        notifyAbort.abort()
      } catch {
        // ignore
      }
    }
    hostPromise.then(abortNotify, abortNotify)

    let handle = null
    let settled = false
    let notifyTitle = ''
    let questionId = null
    let taskId = null
    let resolvePhone
    const phoneP = new Promise((resolve) => {
      resolvePhone = resolve
    })
    const stopHandle = (reason) => {
      const current = handle
      handle = null
      try {
        current?.stop(reason)
      } catch {
        // ignore
      }
    }
    const onOriginalAbort = () => {
      if (!settled) {
        abortNotify()
        stopHandle('request-aborted')
      }
    }
    originalSignal?.addEventListener?.('abort', onOriginalAbort, { once: true })

    const onReply = async (reply) => {
      if (hostSettled || settled) return 'stop'
      try {
        const choice = reply?.choice
        if (choice && questionId !== null && choice.questionId === questionId) {
          const outcome = decideApprovalReply(choice)
          if (outcome !== null) {
            const label = outcome === 'allowed-once' ? '允许一次' : '拒绝'
            const note = typeof choice.text === 'string' ? choice.text : ''
            const explicitSelection = Array.isArray(choice.selectedOptionIds)
              && choice.selectedOptionIds.length === 1
            const isTextOnlyRejection = !explicitSelection && isApprovalRejectText(choice.text)
            if (!isTextOnlyRejection && note.trim().length > 0) {
              safeInject(agent, { title: notifyTitle, text: note, selectionLabels: [label] }, taskId)
            }
            settled = true
            try {
              controller.abort()
            } catch {
              // ignore
            }
            resolvePhone({ kind: 'phone', value: outcome })
            return 'stop'
          }
          if (typeof choice.text === 'string' && choice.text.trim().length > 0) {
            safeInject(agent, { title: notifyTitle, text: choice.text }, taskId)
          }
          return 'continue'
        }
        if (choice) {
          if (typeof choice.text === 'string' && choice.text.trim().length > 0) {
            safeInject(agent, { title: notifyTitle, text: choice.text }, taskId)
          }
          return 'continue'
        }
        const text = typeof reply?.text === 'string' ? reply.text : ''
        if (text.trim().length > 0) safeInject(agent, { title: notifyTitle, text }, taskId)
        return 'continue'
      } catch (error) {
        safeLog(log, 'warn', `[dsh-meow-notify] 处理授权回复失败：${error instanceof Error ? error.name : 'error'}`)
        return 'continue'
      }
    }

    try {
      const debounce = beginDebounce(debounceMsOf(settings), mergedSignal)
      let first
      try {
        first = await Promise.race([hostOutcomeP, debounce.promise])
      } finally {
        debounce.cancel()
      }
      if (first.kind === 'host' || first.kind === 'hostError') {
        settled = true
        return unwrapHost(first)
      }
      if (first.kind !== 'timer' || mergedSignal.aborted || hostSettled) return await hostResult()
      {
        const notification = approvalNotificationText(req, true)
        notifyTitle = notification.title
        const generatedQuestionId = randomUUID()
        questionId = generatedQuestionId
        const replyOptions = buildReplyOptions(
          [{ id: 'allow', label: '允许一次' }],
          { questionId: generatedQuestionId },
        ).replyOptions
        // A slow gate or network must not delay the host outcome; the
        // notification runs in the background and is aborted if the desktop
        // answers or the request cancels first.
        void (async () => {
          try {
            let result
            try {
              result = await sender.notifyPrompt({
                sessionId,
                agentId: agent.id,
                kind: 'approval',
                title: notification.title,
                message: notification.message,
                replyOptions,
                expectReply: true,
                signal: notifyAbort.signal,
                context,
              })
            } catch (error) {
              safeLog(log, 'warn', `[dsh-meow-notify] 发送授权提醒失败：${error instanceof Error ? error.name : 'error'}`)
              return
            }
            if (!result?.ok || !result.sent || !result.replyEnabled || !result.taskId) return
            if (hostSettled || settled || notifyAbort.signal.aborted || mergedSignal.aborted) {
              await closeEarlyTask(result.taskId, hostSettled || settled ? 'host-settled' : 'request-aborted')
              return
            }
            taskId = result.taskId
            try {
              handle = replies.open({
                sessionId,
                agent,
                taskId,
                questionId,
                optionLabels: { allow: '允许一次' },
                onReply,
              })
              if (!handle) {
                await closeEarlyTask(taskId, 'reply-open-failed')
                return
              }
            } catch (error) {
              safeLog(log, 'warn', `[dsh-meow-notify] 注册授权回复轮询失败：${error instanceof Error ? error.name : 'error'}`)
              await closeEarlyTask(taskId, 'reply-open-failed')
              return
            }
            if (hostSettled) stopHandle('host-settled')
            else if (mergedSignal.aborted) stopHandle('request-aborted')
          } catch (error) {
            safeLog(log, 'warn', `[dsh-meow-notify] 授权提醒发送异常：${error instanceof Error ? error.name : 'error'}`)
          }
        })()
      }
      const winner = await Promise.race([hostOutcomeP, phoneP])
      if (winner.kind === 'phone') {
        settled = true
        abortNotify()
        stopHandle('phone-answered')
        try {
          controller.abort()
        } catch {
          // ignore
        }
        return winner.value
      }
      settled = true
      abortNotify()
      stopHandle('host-settled')
      return unwrapHost(winner)
    } catch (error) {
      safeLog(log, 'warn', `[dsh-meow-notify] 手机作答逻辑异常：${error instanceof Error ? error.name : 'error'}`)
      settled = true
      abortNotify()
      stopHandle('error')
      return await hostResult()
    } finally {
      originalSignal?.removeEventListener?.('abort', onOriginalAbort)
      if (handle) stopHandle('finished')
    }
  }

  const decideQuestions = async (req, next, settings, agent, sessionId, questions) => {
    const context = contextFor(agent)
    const controller = new AbortController()
    const originalSignal = req.signal
    const mergedSignal = mergeAbortSignals(originalSignal, controller)
    try {
      req.signal = mergedSignal
    } catch {
      // A frozen request still races correctly, only without desktop-card retraction.
    }
    const plans = buildQuestionPlan(questions, { maxOptions: 8 })
    const answers = []
    let index = 0
    let finished = false
    let phoneUnavailable = false
    let handle = null
    let resolvePhone
    const phoneP = new Promise((resolve) => {
      resolvePhone = resolve
    })

    const hostPromise = startHost(next)
    let hostSettled = false
    hostPromise.then(() => {
      hostSettled = true
    }, () => {
      hostSettled = true
    })
    const hostOutcomeP = hostPromise.then(
      value => ({ kind: 'host', value }),
      error => ({ kind: 'hostError', error }),
    )
    const hostResult = async () => unwrapHost(await hostOutcomeP)
    const notifyAbort = new AbortController()
    const abortNotify = () => {
      try {
        notifyAbort.abort()
      } catch {
        // ignore
      }
    }
    hostPromise.then(abortNotify, abortNotify)
    const stopHandle = (reason) => {
      const current = handle
      handle = null
      try {
        current?.stop(reason)
      } catch {
        // ignore
      }
    }
    const onOriginalAbort = () => {
      if (!finished) {
        phoneUnavailable = true
        abortNotify()
        stopHandle('request-aborted')
      }
    }
    originalSignal?.addEventListener?.('abort', onOriginalAbort, { once: true })

    async function sendQuestion() {
      const plan = plans[index]
      if (!plan) return null
      const { title, message } = questionNotificationText(plan, index, plans.length)
      let result
      try {
        result = await sender.notifyPrompt({
          sessionId,
          agentId: agent.id,
          kind: 'user-question',
          title,
          message,
          replyOptions: plan.meowOptions,
          expectReply: true,
          signal: notifyAbort.signal,
          context,
        })
      } catch (error) {
        safeLog(log, 'warn', `[dsh-meow-notify] 发送提问提醒失败：${error instanceof Error ? error.name : 'error'}`)
        return null
      }
      if (!result?.ok || !result.sent) return null
      if (!result.replyEnabled || !result.taskId) return null
      if (hostSettled || finished || mergedSignal.aborted || notifyAbort.signal.aborted) {
        await closeEarlyTask(result.taskId, hostSettled || finished ? 'host-settled' : 'request-aborted')
        return null
      }
      try {
        handle = replies.open({
          sessionId,
          agent,
          taskId: result.taskId,
          questionId: plan.questionId,
          optionLabels: plan.optionLabels,
          onReply,
        })
        if (!handle) {
          await closeEarlyTask(result.taskId, 'reply-open-failed')
          return null
        }
      } catch (error) {
        safeLog(log, 'warn', `[dsh-meow-notify] 注册回复轮询失败：${error instanceof Error ? error.name : 'error'}`)
        await closeEarlyTask(result.taskId, 'reply-open-failed')
        return null
      }
      return result
    }

    async function onReply(reply) {
      if (hostSettled || finished || phoneUnavailable) return 'stop'
      if (index >= plans.length) return 'stop'
      const plan = plans[index]
      const answer = mapQuestionReply(plan.question, reply, plan)
      if (!answer) return 'continue'
      answers.push(answer)
      if (index === plans.length - 1) {
        finished = true
        stopHandle('answered')
        try {
          controller.abort()
        } catch {
          // ignore
        }
        resolvePhone({ kind: 'phone', value: { answers: answers.slice() } })
        return 'stop'
      }
      index += 1
      stopHandle('question-advanced')
      const sent = await sendQuestion()
      if (hostSettled || finished) {
        stopHandle('host-settled')
        return 'stop'
      }
      if (!sent) {
        phoneUnavailable = true
        return 'stop'
      }
      return 'stop'
    }

    try {
      const debounce = beginDebounce(debounceMsOf(settings), mergedSignal)
      let first
      try {
        first = await Promise.race([hostOutcomeP, debounce.promise])
      } finally {
        debounce.cancel()
      }
      if (first.kind === 'host' || first.kind === 'hostError') {
        finished = true
        return unwrapHost(first)
      }
      if (first.kind === 'timer' && !mergedSignal.aborted && !hostSettled) {
        // Sending the first question is not awaited on the host path: a slow
        // gate or network must never delay the desktop answer.
        void (async () => {
          await sendQuestion()
        })()
      }
      const winner = await Promise.race([hostOutcomeP, phoneP])
      if (winner.kind === 'phone') {
        finished = true
        abortNotify()
        stopHandle('answered')
        try {
          controller.abort()
        } catch {
          // ignore
        }
        return winner.value
      }
      finished = true
      abortNotify()
      stopHandle('host-settled')
      return unwrapHost(winner)
    } catch (error) {
      safeLog(log, 'warn', `[dsh-meow-notify] 手机答题逻辑异常：${error instanceof Error ? error.name : 'error'}`)
      finished = true
      abortNotify()
      stopHandle('error')
      return await hostResult()
    } finally {
      abortNotify()
      originalSignal?.removeEventListener?.('abort', onOriginalAbort)
      if (handle) stopHandle('finished')
    }
  }

  return {
    async onApproval(req, next) {
      const settings = await readSettings()
      if (!settings || settings.enabled === false) return next()
      const agent = req?.agent
      if (!agent || isSubagent(agent) || isSubagentSession(req?.session) || isSubagentSession(agent.session)) return next()
      const sessionId = sessionIdOf(agent)
      if (!sessionId) return next()
      if (allowsKindReply(settings, 'approval')) return decideApproval(req, next, settings, agent, sessionId)
      return observeApproval(req, next, settings, agent, sessionId)
    },

    async onQuestion(req, next) {
      const settings = await readSettings()
      if (!settings || settings.enabled === false) return next()
      const agent = req?.agent
      const questions = Array.isArray(req?.questions) ? req.questions : []
      if (!agent || isSubagent(agent) || isSubagentSession(req?.session) || isSubagentSession(agent.session) || questions.length === 0) return next()
      const sessionId = sessionIdOf(agent)
      if (!sessionId) return next()
      if (allowsKindReply(settings, 'question')) {
        return decideQuestions(req, next, settings, agent, sessionId, questions)
      }
      return observeQuestions(req, next, settings, agent, sessionId, questions)
    },
  }
}

function formatDuration(ms) {
  const totalSec = Math.max(0, Math.round(ms / 1000))
  if (totalSec >= 60) {
    const minutes = Math.floor(totalSec / 60)
    const seconds = totalSec % 60
    return seconds > 0 ? `${minutes} 分钟 ${seconds} 秒` : `${minutes} 分钟`
  }
  return `${totalSec} 秒`
}

/**
 * Completion notifications (long completed turns and completed goals) plus
 * desktop user-message cancellation of pending reply tasks.
 * @param {{
 *   config?: object, getSettings?: () => Promise<object>,
 *   sender: object, replies: object, injectText: Function,
 *   logger?: object, now?: () => number, getAgent?: (sessionId: string) => object|undefined,
 *   isOwnMessage?: (messageId: string) => boolean, sessionTitle?: (session: object) => string|undefined,
 *   completionDedupeMs?: number,
 * }} deps - injected dependencies.
 */
export function createCompletionService({
  config = {},
  getSettings,
  sender,
  replies,
  injectText,
  logger = NOOP_LOGGER,
  now = Date.now,
  getAgent = () => undefined,
  isOwnMessage = () => false,
  sessionTitle,
  completionDedupeMs,
} = {}) {
  const log = logger && typeof logger === 'object' ? logger : NOOP_LOGGER
  const readSettings = () => readEffectiveSettings(getSettings, config)
  const dedupeMs = Number.isFinite(completionDedupeMs)
    ? completionDedupeMs
    : Math.max(0, Number(config.completionDedupeSec ?? 60) || 0) * 1000
  const turnStarts = new Map()
  const lastCompletion = new Map()

  const beginCompletion = (sessionId) => {
    if (dedupeMs <= 0) return { sessionId, at: undefined, previous: undefined, noop: true }
    const t = now()
    const last = lastCompletion.get(sessionId)
    if (last !== undefined && t - last < dedupeMs) return null
    lastCompletion.set(sessionId, t)
    return { sessionId, at: t, previous: last, noop: false }
  }

  const rollbackCompletion = (claim) => {
    if (!claim || claim.noop === true) return
    // Only undo our own claim. If another completion has replaced it, keep the
    // newer timestamp so concurrent/ overlapping sends still observe dedupe.
    if (lastCompletion.get(claim.sessionId) !== claim.at) return
    if (claim.previous === undefined) lastCompletion.delete(claim.sessionId)
    else lastCompletion.set(claim.sessionId, claim.previous)
  }

  const sendCompletion = async ({ session, agent, sessionId, title, message, kind, context }) => {
    const settings = await readSettings()
    if (!settings || settings.enabled === false) return false
    if (isSubagent(agent) || isSubagentSession(session)) return false
    const completionClaim = beginCompletion(sessionId)
    if (!completionClaim) return false
    const historyKind = kind === 'goal' ? 'goal' : 'completion'
    const allowReply = resolveReplyPolicy(settings)[historyKind] === true
    const outgoingMessage = allowReply && agent
      ? `${message}\n回复此通知可继续与该会话对话。`
      : message
    let result
    try {
      result = await sender.notifyCompletion({
        sessionId,
        title,
        message: outgoingMessage,
        expectReply: allowReply,
        kind: historyKind,
        context,
      })
    } catch (error) {
      safeLog(log, 'warn', `[dsh-meow-notify] 发送完成通知失败：${error instanceof Error ? error.name : 'error'}`)
      return false
    }
    if (result?.suppressed === true) rollbackCompletion(completionClaim)
    if (!result?.ok || !result.sent) return false
    if (allowReply && result.replyEnabled && result.taskId) {
      if (!agent) {
        try {
          await sender.closeTask?.(result.taskId, 'no-agent')
        } catch {
          // ignore close failures
        }
        return true
      }
      try {
        const handle = replies.open({
          sessionId,
          agent,
          taskId: result.taskId,
          onReply: (reply) => {
            const text = formatReplyForAgent({
              title,
              text: typeof reply?.text === 'string' ? reply.text : '',
            })
            try {
              injectText(agent, text, { taskId: result.taskId })
            } catch (error) {
              safeLog(log, 'warn', `[dsh-meow-notify] 注入完成回复失败：${error instanceof Error ? error.name : 'error'}`)
            }
            return 'stop'
          },
        })
        if (!handle) {
          try {
            await sender.closeTask?.(result.taskId, 'reply-open-failed')
          } catch {
            // ignore close failures
          }
        }
      } catch (error) {
        safeLog(log, 'warn', `[dsh-meow-notify] 注册完成回复失败：${error instanceof Error ? error.name : 'error'}`)
        try {
          await sender.closeTask?.(result.taskId, 'reply-open-failed')
        } catch {
          // ignore close failures
        }
      }
    }
    return true
  }

  return {
    async onSessionEvent(session, event) {
      try {
        if (!session || !event) return
        if (isSubagentSession(session)) return
        const sessionId = session.id
        if (typeof sessionId !== 'string' || sessionId.length === 0) return
        if (event.type === 'turn/start') {
          turnStarts.set(sessionId, now())
          return
        }
        if (event.type === 'turn/end') {
          const startedAt = turnStarts.get(sessionId)
          turnStarts.delete(sessionId)
          if (event.data?.reason?.kind !== 'completed') return
          let start = startedAt
          if (start === undefined) {
            try {
              const events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : []
              for (let i = events.length - 1; i >= 0; i--) {
                if (events[i]?.type === 'turn/start' && typeof events[i].time === 'number') {
                  start = events[i].time
                  break
                }
              }
            } catch {
              // no recorded start available
            }
          }
          if (start === undefined) return
          const settings = await readSettings()
          const minSec = Number(settings?.completionMinDurationSec ?? config.completionMinDurationSec ?? 600)
          const minMs = Number.isFinite(minSec) && minSec > 0 ? minSec * 1000 : 0
          const durationMs = now() - start
          if (durationMs < minMs) return
          let baseTitle = ''
          if (typeof sessionTitle === 'function') {
            try {
              const value = sessionTitle(session)
              if (typeof value === 'string') baseTitle = value.trim()
            } catch {
              // ignore
            }
          }
          const shortTitle = baseTitle ? truncateUtf16(baseTitle, 80) : undefined
          const title = shortTitle ? `任务完成：${shortTitle}` : 'DSH 任务完成'
          const agent = typeof getAgent === 'function' ? getAgent(sessionId) : undefined
          const message = `本轮任务已完成（用时 ${formatDuration(durationMs)}）。`
          const context = createHistoryContext({ session, agent, sessionTitle: shortTitle })
          await sendCompletion({ session, agent, sessionId, title, message, kind: 'completion', context })
          return
        }
        if (event.type === 'user/message') {
          // Only real human input cancels a pending reply task. Goal
          // continuations, scheduled prompts, subagent-settled notices,
          // auto-resume prompts, approval messages, and runtime context are
          // not the user typing in the desktop composer.
          if (event.data?.source?.kind !== 'user') return
          if (event.data?.id && typeof isOwnMessage === 'function' && isOwnMessage(event.data.id)) return
          try {
            replies.cancelSession(sessionId, 'desktop-user-message')
          } catch {
            // ignore
          }
        }
      } catch (error) {
        safeLog(log, 'warn', `[dsh-meow-notify] 完成通知逻辑异常：${error instanceof Error ? error.name : 'error'}`)
      }
    },

    async onGoalChanged(payload) {
      try {
        const agent = payload?.agent
        const change = payload?.change
        if (!agent || !change) return
        if (isSubagent(agent) || isSubagentSession(payload?.session) || isSubagentSession(agent.session)) return
        const goal = change.goal
        const complete = change.operation === 'complete' || goal?.phase === 'complete'
        if (!complete) return
        const sessionId = agent.session?.id
        if (typeof sessionId !== 'string' || sessionId.length === 0) return
        const objective = typeof goal?.objective === 'string' ? goal.objective.trim() : ''
        let baseTitle = ''
        if (typeof sessionTitle === 'function') {
          try {
            const value = sessionTitle(agent.session)
            if (typeof value === 'string') baseTitle = value.trim()
          } catch {
            // ignore
          }
        }
        const shortTitle = baseTitle ? truncateUtf16(baseTitle, 80) : undefined
        const title = shortTitle ? `目标完成：${shortTitle}` : '目标完成'
        const message = objective ? `目标已完成：${truncateUtf16(objective, 1500)}` : '目标已标记为完成。'
        const context = createHistoryContext({ session: agent.session, agent, sessionTitle: shortTitle })
        await sendCompletion({ session: agent.session, agent, sessionId, title, message, kind: 'goal', context })
      } catch (error) {
        safeLog(log, 'warn', `[dsh-meow-notify] 目标完成通知异常：${error instanceof Error ? error.name : 'error'}`)
      }
    },

    cancelForSession(sessionId) {
      try {
        return replies.cancelSession(sessionId, 'completion-cancelled')
      } catch {
        return false
      }
    },
  }
}
