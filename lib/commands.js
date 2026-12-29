/**
 * `/meow status | test | mute [分钟] | unmute` slash command.
 */

const SOURCE_LABELS = {
  settings: '插件页设置',
  env: '环境变量',
  file: '密钥文件',
  config: '配置文件',
}

const USAGE = '用法：/meow status | test | mute [分钟] | unmute'

export async function handleMeowCommand(invocation, service) {
  const rawInput = typeof invocation?.rawInput === 'string' ? invocation.rawInput.trim() : ''
  const parts = rawInput.length === 0 ? [] : rawInput.split(/\s+/)
  const subcommand = (parts[0] ?? 'status').toLowerCase()
  const sessionId = invocation?.agent?.session?.id ?? invocation?.agent?.id

  try {
    if (subcommand === 'status') {
      const view = await service.getView()
      const configured = Boolean(view.nickname && view.hasApiKey)
      const sourceLabel = SOURCE_LABELS[view.source] ?? '未配置'
      const muted = typeof sessionId === 'string' ? service.isMuted(sessionId) : false
      const remaining = muted ? service.muteRemainingSec(sessionId) : 0
      const lines = [
        'MeoW 通知状态',
        `启用通知：${view.enabled ? '是' : '否'}`,
        `手机直接作答/授权：${view.remoteDecisions ? '开启' : '关闭'}`,
        `配置：${configured ? '已配置' : '未配置'}（来源：${sourceLabel}）`,
        `昵称：${view.nickname || '（未设置）'}`,
        `API Key：${view.hasApiKey ? '已保存' : '未设置'}`,
        `当前会话静音：${muted ? `是（剩余约 ${remaining} 秒）` : '否'}`,
        `等待回复的任务：${service.activeCount()} 个`,
      ]
      return { kind: 'success', text: lines.join('\n') }
    }

    if (subcommand === 'test') {
      const result = await service.sendTest(invocation?.agent)
      if (result?.ok && result.sent) {
        return {
          kind: 'success',
          text: `测试通知已发送${result.replyEnabled ? '（可直接在手机上回复，回复会回到当前会话）' : '（MeoW 未启用回复）'}`,
        }
      }
      return { kind: 'error', text: result?.error || '发送测试通知失败' }
    }

    if (subcommand === 'mute') {
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        return { kind: 'error', text: '无法确定当前会话，不能静音' }
      }
      const minutesRaw = parts[1]
      const minutes = minutesRaw === undefined ? 60 : Number(minutesRaw)
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080) {
        return { kind: 'error', text: '用法：/meow mute [分钟]（1–10080 的整数，默认 60）' }
      }
      service.mute(sessionId, minutes)
      return { kind: 'success', text: `已静音当前会话 ${minutes} 分钟（仅此会话；/meow unmute 可恢复）` }
    }

    if (subcommand === 'unmute') {
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        return { kind: 'error', text: '无法确定当前会话，不能取消静音' }
      }
      service.unmute(sessionId)
      return { kind: 'success', text: '已取消当前会话的 MeoW 静音' }
    }

    return { kind: 'error', text: USAGE }
  } catch (error) {
    const message = error instanceof Error && error.message ? error.message : '未知错误'
    return { kind: 'error', text: `MeoW 命令执行失败：${message}` }
  }
}

/**
 * Register the `/meow` command with the DSH commands service. The command
 * surface is optional, so registration waits for `commands` via ctx.inject
 * when available and otherwise falls back to ctx.commands directly.
 */
export function registerCommands({ ctx, service, logger } = {}) {
  const definition = {
    name: 'meow',
    description: 'MeoW 通知：查看状态、发送测试、静音当前会话或取消静音',
    input: { hint: 'status | test | mute [分钟] | unmute' },
    handler: (invocation) => handleMeowCommand(invocation, service),
  }
  const registerInto = (owner, commands) => {
    if (!commands || typeof commands.register !== 'function') return undefined
    if (typeof owner?.effect === 'function') {
      return owner.effect(() => commands.register(definition), 'dsh-meow-notify: /meow command')
    }
    try {
      return commands.register(definition)
    } catch (error) {
      try {
        logger?.warn?.(`[dsh-meow-notify] 注册 /meow 命令失败：${error instanceof Error ? error.name : 'error'}`)
      } catch {
        // ignore
      }
      return undefined
    }
  }
  if (typeof ctx?.inject === 'function') {
    return ctx.inject(['commands'], (child) => registerInto(child, child?.commands ?? child?.get?.('commands')))
  }
  return registerInto(ctx, ctx?.commands)
}
