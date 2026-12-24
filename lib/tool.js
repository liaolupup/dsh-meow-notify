/**
 * The model-facing `meow_notify` tool. Uses DSH's defineTool when the Host
 * helper resolves, and otherwise registers an equivalent raw ToolDefinition
 * (same parameter schema, output schema, and render contract).
 */

import { randomUUID } from 'node:crypto'

import { buildReplyOptions, formatReplyForAgent } from './format.js'
import { createHistoryContext } from './history-context.js'
import { shouldAcceptAgent } from './hooks.js'
import { isScheduledAutomationTurn } from './automation-origin.js'

export const MEOW_NOTIFY_DESCRIPTION = [
  '由你决定何时向用户的手机发送一条 MeoW 通知。',
  '只在有值得让用户知道、且用户此刻可能不在电脑前的节点使用；不要用它刷进度。',
  '需要用户立即在 DSH 中确认的问题用 ask_user_question（插件会自动提醒，并按配置允许手机作答）。',
  '可期待用户在手机上文字回复，回复会作为手机消息回到本会话；但用户可在设置中关闭此类回复，若返回 replyEnabled=false 则不会收到手机回复。',
  '若当前有 DSH 客户端在前台聚焦且用户开启“DSH 在前台时不推送普通对话和系统通知”，普通对话中的本次调用会被跳过并返回 sent:false、reason:\'foreground\'（不会打开回复或记录历史）；由 DSH 定时自动化任务到期提醒启动的本轮不受前台抑制，仍会发送（继续受开关、静音、限频、去重与回复规则约束）。',
  '会自动限频：同一会话两次至少间隔约 90 秒、每小时最多 8 条，相同标题+正文 10 分钟内不重复。',
].join('')

const PARAMETER_SPEC = {
  title: {
    type: 'string',
    required: true,
    description: '通知标题，简短说明发生了什么。',
  },
  message: {
    type: 'string',
    required: true,
    description: '通知正文，说明需要用户知道的内容。',
  },
  expectReply: {
    type: 'boolean',
    description: '是否期待手机文字回复，默认 true；false 时发送后不轮询回复。',
  },
  options: {
    type: 'array',
    items: { type: 'string' },
    description: '可选快捷选项文案，最多 8 个（超出的忽略）；仅 expectReply 为 true 时有意义。',
  },
}

const OUTPUT_SPEC = {
  type: 'object',
  additionalProperties: false,
  properties: {
    sent: { type: 'boolean', required: true, description: '是否已交给 MeoW' },
    reason: { type: 'string', description: '未发送时的原因代码（如 foreground：前台静默跳过）' },
    replyEnabled: { type: 'boolean', description: '本次通知是否会接收回复' },
    retryAfterSec: { type: 'number', description: '被限频时建议的重试等待秒数' },
    status: { type: 'number', description: 'MeoW HTTP 状态（如有）' },
  },
}

/** Convert the author-facing schema spec to raw enforced JSON Schema. */
function toRawSchema(spec) {
  if (!spec || typeof spec !== 'object') return spec
  if (spec.type === 'array') {
    return {
      type: 'array',
      ...(spec.items === undefined ? {} : { items: toRawSchema(spec.items) }),
      ...(spec.description === undefined ? {} : { description: spec.description }),
    }
  }
  if (spec.type === 'object') {
    const properties = {}
    const required = []
    for (const [key, value] of Object.entries(spec.properties ?? {})) {
      if (value?.required === true) required.push(key)
      properties[key] = toRawSchema(value)
    }
    return {
      type: 'object',
      ...(spec.additionalProperties === undefined ? {} : { additionalProperties: spec.additionalProperties }),
      properties,
      ...(required.length === 0 ? {} : { required }),
    }
  }
  const { required: _required, ...rest } = spec
  return rest
}

function toRawParameters(spec) {
  const properties = {}
  const required = []
  for (const [key, value] of Object.entries(spec)) {
    if (value?.required === true) required.push(key)
    properties[key] = toRawSchema(value)
  }
  return { type: 'object', properties, ...(required.length === 0 ? {} : { required }) }
}

/**
 * @param {{runtime?: {defineTool?: Function}, sender: object, replies: object, injectText: Function, logger?: object}} deps - dependencies.
 * @returns {object} a ToolDefinition ready for ctx.tools.register().
 */
export function createMeowNotifyTool({ runtime, sender, replies, injectText, logger, sessionTitle } = {}) {
  const safeLog = (level, ...args) => {
    try {
      if (typeof logger?.[level] === 'function') logger[level](...args)
    } catch {
      // ignore logging failures
    }
  }

  const render = (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]

  const execute = async (args, exec) => {
    const agent = exec?.agent
    if (!agent || !agent.session) return { sent: false, reason: 'no_agent' }
    if (!shouldAcceptAgent(agent)) return { sent: false, reason: 'subagent_unsupported' }
    const sessionId = agent.session.id
    if (typeof sessionId !== 'string' || sessionId.length === 0) return { sent: false, reason: 'no_agent' }
    const context = createHistoryContext({ agent, sessionTitle })
    const title = typeof args?.title === 'string' ? args.title : ''
    const message = typeof args?.message === 'string' ? args.message : ''
    if (title.trim().length === 0 || message.trim().length === 0) {
      return { sent: false, reason: 'invalid_arguments' }
    }
    const expectReply = args?.expectReply !== false
    const options = Array.isArray(args?.options)
      ? args.options.filter(option => typeof option === 'string')
      : []
    let prepared
    if (expectReply && options.length > 0) {
      prepared = buildReplyOptions(options, { questionId: randomUUID() })
    }
    // Derived from the session log, never from model-supplied arguments.
    const automationOrigin = isScheduledAutomationTurn(agent.session)

    let result
    try {
      result = await sender.notifyTool({
        sessionId,
        title,
        message,
        replyOptions: prepared?.replyOptions,
        expectReply,
        context,
        automationOrigin,
      })
    } catch (error) {
      safeLog('warn', `[dsh-meow-notify] meow_notify 发送异常：${error instanceof Error ? error.name : 'error'}`)
      return { sent: false, reason: 'error' }
    }

    if (result?.ok && result.sent) {
      const replyEnabled = Boolean(expectReply && result.replyEnabled && result.taskId)
      if (replyEnabled) {
        const taskId = result.taskId
        const openedQuestionId = result.questionId ?? prepared?.replyOptions?.questionId
        try {
          const handle = replies.open({
            sessionId,
            agent,
            taskId,
            questionId: openedQuestionId,
            optionLabels: prepared?.optionLabels,
            onReply: (reply) => {
              try {
                const choice = reply?.choice
                let text = typeof reply?.text === 'string' ? reply.text : ''
                let selectionLabels
                if (choice) {
                  // A structured choice belongs to one specific question. A
                  // late choice for another question id must not be injected
                  // or stop this notification's reply window.
                  if (openedQuestionId === undefined || choice.questionId !== openedQuestionId) {
                    return 'continue'
                  }
                  selectionLabels = Array.isArray(choice.selectedOptionIds)
                    ? choice.selectedOptionIds
                      .map(id => prepared?.optionLabels?.[id])
                      .filter(label => typeof label === 'string' && label.length > 0)
                    : []
                  text = typeof choice.text === 'string' ? choice.text : ''
                }
                injectText(agent, formatReplyForAgent({ title, text, selectionLabels }), { taskId })
              } catch (error) {
                safeLog('warn', `[dsh-meow-notify] 注入工具回复失败：${error instanceof Error ? error.name : 'error'}`)
              }
              return 'stop'
            },
          })
          if (!handle) {
            try {
              await sender.closeTask?.(taskId, 'reply-open-failed')
            } catch {
              // ignore close failures
            }
          }
        } catch (error) {
          safeLog('warn', `[dsh-meow-notify] 注册工具回复失败：${error instanceof Error ? error.name : 'error'}`)
          try {
            await sender.closeTask?.(taskId, 'reply-open-failed')
          } catch {
            // ignore close failures
          }
        }
      }
      return { sent: true, replyEnabled }
    }

    const out = { sent: false, reason: result?.reason ?? 'error' }
    if (result?.retryAfterSec !== undefined) out.retryAfterSec = result.retryAfterSec
    if (result?.status !== undefined) out.status = result.status
    return out
  }

  if (typeof runtime?.defineTool === 'function') {
    return runtime.defineTool({
      name: 'meow_notify',
      host: 'independent',
      description: MEOW_NOTIFY_DESCRIPTION,
      parameters: PARAMETER_SPEC,
      output: { schema: OUTPUT_SPEC, render },
      execute,
    })
  }

  return {
    name: 'meow_notify',
    host: 'independent',
    description: MEOW_NOTIFY_DESCRIPTION,
    parameters: toRawParameters(PARAMETER_SPEC),
    output: { schema: toRawSchema(OUTPUT_SPEC), render },
    execute,
  }
}
