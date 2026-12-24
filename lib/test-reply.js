/**
 * `/meow test` reply support: a test notification sent from a conversation
 * may be answered from the phone, and that reply is injected back into the
 * same conversation. The settings-page test route never calls this helper.
 */

import { formatReplyForAgent } from './format.js'
import { createHistoryContext } from './history-context.js'
import { isSubagent, isSubagentSession, shouldAcceptAgent } from './hooks.js'

const TEST_TITLE = 'MeoW 通知测试'

/**
 * Open the reply task for a successful, reply-enabled `/meow test` result.
 * @param {{
 *   agent: object,
 *   result: {ok?: boolean, sent?: boolean, replyEnabled?: boolean, taskId?: string},
 *   replies: {open: Function},
 *   injectText: Function,
 *   logger?: object,
 *   title?: string,
 * }} deps - resolved test result and live dependencies.
 * @returns {object|null} the reply task handle, or null when no polling is possible.
 */
export function openTestReplyTask({ agent, result, replies, injectText, logger, title = TEST_TITLE } = {}) {
  if (!shouldAcceptAgent(agent) || isSubagent(agent) || isSubagentSession(agent?.session)) return null
  if (!result?.ok || !result.sent || result.replyEnabled !== true
    || typeof result.taskId !== 'string' || result.taskId.length === 0) {
    return null
  }
  const sessionId = agent?.session?.id
  if (typeof sessionId !== 'string' || sessionId.length === 0) return null
  if (!replies || typeof replies.open !== 'function') return null
  try {
    return replies.open({
      sessionId,
      agent,
      taskId: result.taskId,
      onReply: (reply) => {
        try {
          const text = typeof reply?.text === 'string' ? reply.text : ''
          injectText(agent, formatReplyForAgent({ title, text }), { taskId: result.taskId })
        } catch (error) {
          try {
            logger?.warn?.(`[dsh-meow-notify] 注入测试通知回复失败：${error instanceof Error ? error.name : 'error'}`)
          } catch {
            // ignore
          }
        }
        return 'stop'
      },
    })
  } catch (error) {
    try {
      logger?.warn?.(`[dsh-meow-notify] 注册测试通知回复失败：${error instanceof Error ? error.name : 'error'}`)
    } catch {
      // ignore
    }
    return null
  }
}

/**
 * Build the `/meow test` command service: send with replies enabled and, if
 * MeoW returns reply capability plus a task id, poll that task so the next
 * phone reply is injected into the invoking conversation.
 */
export function createCommandTestService({ sender, replies, injectText, logger, sessionTitle } = {}) {
  return async function sendTestForCommand(agent) {
    if (agent && (!shouldAcceptAgent(agent) || isSubagent(agent) || isSubagentSession(agent?.session))) {
      return { ok: false, sent: false, replyEnabled: false, reason: 'subagent_unsupported' }
    }
    const context = createHistoryContext({ agent, sessionTitle })
    const result = await sender.sendTest({
      expectReply: true,
      mode: 'command',
      context,
      sessionId: context.sessionId,
      agentId: context.agentId,
    })
    const handle = openTestReplyTask({ agent, result, replies, injectText, logger })
    if (handle === null && result?.ok && result.sent && result.replyEnabled === true
      && typeof result.taskId === 'string' && result.taskId.length > 0) {
      const reason = agent?.session?.id ? 'reply-open-failed' : 'no-agent'
      try {
        await sender.closeTask?.(result.taskId, reason)
      } catch {
        // History/remote close failures must not change the command result.
      }
    }
    return result
  }
}
