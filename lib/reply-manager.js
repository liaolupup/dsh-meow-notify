/**
 * Per-session MeoW reply task polling.
 *
 * Every task owns one MeoW taskId; opening a new task for a session stops and
 * best-effort closes the previous one. Polling always waits at least 50
 * seconds between requests (MeoW's pull limit), stops on terminal results,
 * and never invokes onReply after the task was stopped.
 */

import { parseChoiceReply } from './meow-client.js'
import { createHistoryRecorder } from './history-store.js'

export const MIN_POLL_INTERVAL_MS = 50_000

const NOOP_LOGGER = { debug() {}, info() {}, warn() {}, error() {} }

/**
 * @param {{
 *   client: {pull: Function, close: Function},
 *   getSettings?: () => Promise<object>,
 *   getCredentials?: () => Promise<object>,
 *   pollIntervalMs?: number,
 *   replyWaitMs?: number,
 *   now?: () => number,
 *   setTimeout?: Function,
 *   clearTimeout?: Function,
 *   minPollIntervalMs?: number,
 *   logger?: object,
 *   history?: object,
 * }} deps - injected dependencies.
 */
export function createReplyManager({
  client,
  getSettings,
  getCredentials,
  pollIntervalMs = 60_000,
  replyWaitMs = 3_600_000,
  now = Date.now,
  setTimeout: setTimer = setTimeout,
  clearTimeout: clearTimer = clearTimeout,
  minPollIntervalMs = MIN_POLL_INTERVAL_MS,
  logger = NOOP_LOGGER,
  history,
} = {}) {
  if (!client || typeof client.pull !== 'function') {
    throw new TypeError('createReplyManager requires a client with pull()')
  }
  if (typeof getSettings !== 'function') {
    if (typeof getCredentials === 'function') getSettings = getCredentials
    else throw new TypeError('createReplyManager requires getSettings()')
  }
  const log = logger && typeof logger === 'object' ? logger : NOOP_LOGGER
  const effectiveInterval = Math.max(
    Number.isFinite(minPollIntervalMs) ? minPollIntervalMs : MIN_POLL_INTERVAL_MS,
    Number.isFinite(pollIntervalMs) && pollIntervalMs > 0 ? pollIntervalMs : MIN_POLL_INTERVAL_MS,
  )
  const waitMs = Number.isFinite(replyWaitMs) && replyWaitMs > 0 ? replyWaitMs : 0

  /** @type {Map<string, object>} */
  const active = new Map()

  const safeLog = (level, ...args) => {
    try {
      if (typeof log[level] === 'function') log[level](...args)
    } catch {
      // Logging must never break a reply task.
    }
  }
  const recordHistory = createHistoryRecorder(history, log)

  const readSettings = async () => {
    try {
      return await getSettings()
    } catch (error) {
      safeLog('warn', `[dsh-meow-notify] 读取设置失败：${error instanceof Error ? error.name : 'error'}`)
      return undefined
    }
  }

  const stopTask = (task, reason, { close = true } = {}) => {
    if (task.stopped) return false
    task.stopped = true
    task.stopReason = reason
    if (task.timer !== null) {
      clearTimer(task.timer)
      task.timer = null
    }
    if (task.expiryTimer !== null) {
      clearTimer(task.expiryTimer)
      task.expiryTimer = null
    }
    if (active.get(task.sessionId) === task) active.delete(task.sessionId)
    recordHistory('recordClosed', task.taskId, reason)
    if (close) {
      task.closing = (async () => {
        const settings = await readSettings()
        if (!settings?.nickname || !settings?.apiKey) return
        try {
          await client.close({ nickname: settings.nickname, apiKey: settings.apiKey, taskId: task.taskId })
        } catch (error) {
          safeLog('debug', `[dsh-meow-notify] 关闭 MeoW 任务失败：${error instanceof Error ? error.name : 'error'}`)
        }
      })()
    }
    return true
  }

  const schedulePoll = (task, delay) => {
    if (task.stopped) return
    let ms = Math.max(0, Number.isFinite(delay) ? delay : effectiveInterval)
    if (task.expiresAt !== undefined) {
      const remaining = task.expiresAt - now()
      if (remaining <= 0 || ms >= remaining) return
    }
    task.timer = setTimer(() => {
      task.timer = null
      void poll(task)
    }, ms)
  }

  const poll = async (task) => {
    if (task.stopped || task.polling) return
    task.polling = true
    try {
      const settings = await readSettings()
      if (task.stopped) return
      if (!settings?.nickname || !settings?.apiKey) {
        stopTask(task, 'not_configured', { close: false })
        return
      }
      let result
      try {
        result = await client.pull({
          nickname: settings.nickname,
          apiKey: settings.apiKey,
          taskId: task.taskId,
        })
      } catch (error) {
        safeLog('warn', `[dsh-meow-notify] 拉取 MeoW 回复失败：${error instanceof Error ? error.name : 'error'}`)
        result = { kind: 'error' }
      }
      if (task.stopped) return
      if (!result || typeof result !== 'object') result = { kind: 'error' }

      if (result.kind === 'message') {
        const text = typeof result.text === 'string' ? result.text : ''
        if (text.length === 0) {
          schedulePoll(task, effectiveInterval)
          return
        }
        const choice = parseChoiceReply(text)
        const reply = {
          text,
          ...(choice ? { choice } : {}),
          ...(typeof result.messageId === 'string' ? { messageId: result.messageId } : {}),
        }
        const choiceMatchesTaskQuestion = !choice
          || (typeof task.questionId === 'string' && task.questionId.length > 0
            && choice.questionId === task.questionId)
        if (choiceMatchesTaskQuestion) {
          const selectionLabels = choice && Array.isArray(choice.selectedOptionIds)
            ? choice.selectedOptionIds
              .map(id => task.optionLabels?.[id])
              .filter(label => typeof label === 'string' && label.length > 0)
            : []
          recordHistory('recordReply', task.taskId, {
            at: now(),
            text: choice
              ? (typeof choice.text === 'string' ? choice.text : '')
              : text,
            selectionLabels,
          })
        }
        let decision
        try {
          decision = await task.onReply(reply)
        } catch (error) {
          safeLog('warn', `[dsh-meow-notify] 处理 MeoW 回复失败：${error instanceof Error ? error.name : 'error'}`)
          stopTask(task, 'reply-error')
          return
        }
        if (task.stopped) return
        if (decision === 'stop') {
          stopTask(task, 'replied')
          return
        }
        schedulePoll(task, effectiveInterval)
        return
      }
      if (result.kind === 'closed') {
        stopTask(task, 'closed', { close: false })
        return
      }
      if (result.kind === 'unauthorized' || result.kind === 'forbidden') {
        stopTask(task, result.kind, { close: false })
        return
      }
      if (result.kind === 'rate_limited') {
        const retrySec = Number(result.retryAfterSec)
        const delay = Number.isFinite(retrySec) && retrySec > 0
          ? Math.max(effectiveInterval, retrySec * 1000)
          : effectiveInterval
        schedulePoll(task, delay)
        return
      }
      schedulePoll(task, effectiveInterval)
    } catch (error) {
      // Defensive containment: a programming error in this loop must not
      // become an unhandled rejection in the Host event chain.
      safeLog('warn', `[dsh-meow-notify] 回复轮询异常：${error instanceof Error ? error.name : 'error'}`)
      if (!task.stopped) schedulePoll(task, effectiveInterval)
    } finally {
      task.polling = false
    }
  }

  const manager = {
    /**
     * Open (or replace) the single active reply task of a session.
     * @param {{sessionId: string, agent?: object, taskId: string, questionId?: string, optionLabels?: object, onReply: Function}} input - task.
     */
    open({ sessionId, agent, taskId, questionId, optionLabels, onReply }) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new TypeError('open() requires a sessionId')
      }
      if (typeof taskId !== 'string' || taskId.length === 0) {
        throw new TypeError('open() requires a taskId')
      }
      if (typeof onReply !== 'function') {
        throw new TypeError('open() requires an onReply function')
      }
      const previous = active.get(sessionId)
      if (previous) stopTask(previous, 'replaced')

      const task = {
        sessionId,
        agent,
        taskId,
        questionId,
        optionLabels,
        onReply,
        stopped: false,
        polling: false,
        timer: null,
        expiryTimer: null,
        expiresAt: waitMs > 0 ? now() + waitMs : undefined,
        stopReason: undefined,
        closing: undefined,
      }
      active.set(sessionId, task)
      const handle = {
        taskId,
        questionId,
        get active() {
          return !task.stopped
        },
        stop(reason = 'stopped') {
          return stopTask(task, reason)
        },
      }
      if (task.expiresAt !== undefined) {
        task.expiryTimer = setTimer(() => {
          task.expiryTimer = null
          stopTask(task, 'timeout')
        }, waitMs)
      }
      schedulePoll(task, effectiveInterval)
      return handle
    },

    /** Stop the active reply task of one session, if any. */
    cancelSession(sessionId, reason = 'cancelled') {
      const task = active.get(sessionId)
      if (!task) return false
      return stopTask(task, reason)
    },

    /** Stop every active reply task. */
    cancelAll(reason = 'disposed') {
      let count = 0
      for (const task of [...active.values()]) {
        if (stopTask(task, reason)) count++
      }
      return count
    },

    activeCount() {
      return active.size
    },

    /** Effective polling interval after the 50 second floor. */
    pollIntervalMs: effectiveInterval,
  }
  return manager
}
