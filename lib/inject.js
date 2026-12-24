/**
 * Create the `injectText` function used by reply handlers: it builds a DSH
 * user message with the `meow-notify` source, steers a running agent, or
 * wakes an idle agent with a follow-up. Message ids created here are tracked
 * so the user/message watcher can ignore our own injected input.
 */

import { randomUUID } from 'node:crypto'

function fallbackCreateUserMessage({ content, source }) {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: structuredClone(content),
    source: structuredClone(source),
  })
}

/**
 * @param {{createUserMessage?: Function, logger?: object}} deps - runtime helper.
 * @returns {Function & {isOwnMessage: (id: string) => boolean}}
 */
export function createInjectText({ createUserMessage, logger } = {}) {
  const factory = typeof createUserMessage === 'function' ? createUserMessage : fallbackCreateUserMessage
  const ownIds = new Set()

  function injectText(agent, text, meta = {}) {
    const taskId = typeof meta?.taskId === 'string' && meta.taskId.length > 0 ? meta.taskId : undefined
    const message = factory({
      content: [{ type: 'text', text: String(text ?? '') }],
      source: { kind: 'meow-notify', ...(taskId === undefined ? {} : { taskId }) },
    })
    if (message?.id) {
      ownIds.add(message.id)
      if (ownIds.size > 2000) {
        const oldest = ownIds.values().next().value
        if (oldest !== undefined) ownIds.delete(oldest)
      }
    }
    try {
      if (agent?.status === 'running' && typeof agent.steer === 'function') {
        agent.steer(message)
      } else if (typeof agent?.followup === 'function') {
        agent.followup(message)
      } else if (typeof agent?.steer === 'function') {
        agent.steer(message)
      } else {
        throw new Error('agent has no steer() or followup()')
      }
    } catch (error) {
      try {
        logger?.warn?.(`[dsh-meow-notify] 注入手机回复失败：${error instanceof Error ? error.name : 'error'}`)
      } catch {
        // ignore
      }
      throw error
    }
    return message?.id
  }

  injectText.isOwnMessage = (id) => typeof id === 'string' && ownIds.has(id)
  return injectText
}
