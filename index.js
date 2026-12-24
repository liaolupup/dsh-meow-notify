/**
 * dsh-meow-notify — DeepSeek Harness plugin with a Host notification service and a Web settings client.
 *
 * Wires the pure modules in lib/ to DSH's event waterfall, tool registry,
 * slash commands, settings routes, and credential store.
 */

import { resolveConfig } from './lib/config.js'
import { createSettingsStore } from './lib/settings-store.js'
import { MeowClient } from './lib/meow-client.js'
import { createGlobalSendGate, createLlmRateLimiter } from './lib/limits.js'
import { createReplyManager } from './lib/reply-manager.js'
import { createSender } from './lib/sender.js'
import { createPromptHandlers, createCompletionService } from './lib/hooks.js'
import { createInjectText } from './lib/inject.js'
import { createMeowNotifyTool } from './lib/tool.js'
import { registerCommands } from './lib/commands.js'
import { registerRoutes } from './lib/routes.js'
import { loadDshRuntime } from './lib/runtime.js'
import { createSessionTitleResolver } from './lib/session-title.js'
import { createCommandTestService } from './lib/test-reply.js'
import { createHistoryStore } from './lib/history-store.js'
import { createPresenceTracker } from './lib/presence.js'
import { createWorkspaceExcluder } from './lib/workspace-exclusion.js'

export const name = 'dsh-meow-notify'
export const inject = ['tools']

/**
 * @param {object} ctx - Host plugin context with the `tools` service.
 * @param {object} [rawConfig] - optional static config from cordis.patch.yml.
 */
export async function apply(ctx, rawConfig = {}) {
  const config = resolveConfig(rawConfig)

  const logger = {
    debug(...args) {
      try {
        ctx.logger?.debug?.(...args)
      } catch {
        // ignore
      }
    },
    info(...args) {
      try {
        ctx.logger?.info?.(...args)
      } catch {
        // ignore
      }
    },
    warn(...args) {
      try {
        ctx.logger?.warn?.(...args)
      } catch {
        // ignore
      }
    },
    error(...args) {
      try {
        ctx.logger?.error?.(...args)
      } catch {
        // ignore
      }
    },
  }

  // The credentials service may mount after this plugin. A thin proxy keeps
  // the store valid and resolves the live service on every read/write.
  const getCredentials = () => {
    try {
      return ctx.get?.('credentials')
    } catch {
      return undefined
    }
  }
  const credentials = {
    readRecord(key) {
      const service = getCredentials()
      if (typeof service?.readRecord !== 'function') return Promise.resolve(undefined)
      return service.readRecord(key)
    },
    modifyRecord(key, mutate) {
      const service = getCredentials()
      if (typeof service?.modifyRecord !== 'function') {
        return Promise.reject(new Error('凭据服务不可用，暂时无法保存设置'))
      }
      return service.modifyRecord(key, mutate)
    },
    deleteRecord(key) {
      const service = getCredentials()
      if (typeof service?.deleteRecord !== 'function') {
        return Promise.reject(new Error('凭据服务不可用，暂时无法保存设置'))
      }
      return service.deleteRecord(key)
    },
  }

  let runtime = { defineTool: undefined, createUserMessage: undefined }
  try {
    runtime = await loadDshRuntime()
  } catch (error) {
    logger.debug(`[dsh-meow-notify] DSH 运行时辅助加载失败，使用兼容实现：${error instanceof Error ? error.name : 'error'}`)
  }

  const store = createSettingsStore({ credentials, config, logger })
  let history
  try {
    history = createHistoryStore({ config, logger })
  } catch (error) {
    logger.warn(`[dsh-meow-notify] 通知历史初始化失败，本次运行不记录历史：${error instanceof Error ? error.name : 'error'}`)
  }
  const client = new MeowClient({ baseUrl: config.baseUrl, manageBaseUrl: config.manageBaseUrl })
  const presence = createPresenceTracker({ now: Date.now })
  const gate = createGlobalSendGate({ now: Date.now, minGapMs: 3000, perMinute: 15, perHour: 60, perDay: 1000 })
  const limiter = createLlmRateLimiter({
    now: Date.now,
    minIntervalMs: config.llmMinIntervalSec * 1000,
    maxPerHour: config.llmMaxPerHour,
    dedupeWindowMs: config.dedupeWindowSec * 1000,
  })
  const isSessionExcluded = createWorkspaceExcluder({ ctx })
  const sender = createSender({ store, client, gate, limiter, logger, history, presence, isSessionExcluded })
  const injectText = createInjectText({ createUserMessage: runtime.createUserMessage, logger })
  const replies = createReplyManager({
    client,
    getSettings: () => store.get(),
    pollIntervalMs: config.pollIntervalMs,
    replyWaitMs: config.replyWaitMinutes * 60_000,
    logger,
    history,
  })

  const getAgent = (sessionId) => {
    try {
      return ctx.get?.('agents')?.get?.(sessionId)
    } catch {
      return undefined
    }
  }

  const sessionTitle = createSessionTitleResolver(ctx)
  const prompts = createPromptHandlers({
    config,
    getSettings: () => store.get(),
    sender,
    replies,
    injectText,
    logger,
    sessionTitle,
  })
  const completion = createCompletionService({
    config,
    getSettings: () => store.get(),
    sender,
    replies,
    injectText,
    logger,
    getAgent,
    isOwnMessage: injectText.isOwnMessage,
    sessionTitle,
    completionDedupeMs: config.completionDedupeSec * 1000,
  })

  ctx.on('approval/request', prompts.onApproval, { prepend: true })
  ctx.on('user-questions/request', prompts.onQuestion, { prepend: true })
  ctx.on('session/event', (session, event) => {
    void completion.onSessionEvent(session, event)
  })
  ctx.on('goal/changed', (payload) => {
    void completion.onGoalChanged(payload)
  })
  ctx.on('agent/disposed', (payload) => {
    const agent = payload?.agent
    const sessionId = agent?.session?.id ?? agent?.id
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      try {
        replies.cancelSession(sessionId, 'agent-disposed')
      } catch {
        // ignore
      }
    }
  })

  ctx.tools.register(createMeowNotifyTool({
    runtime,
    sender,
    replies,
    injectText,
    logger,
    sessionTitle,
  }))

  registerCommands({
    ctx,
    service: {
      getView: () => store.getView(),
      sendTest: createCommandTestService({ sender, replies, injectText, logger, sessionTitle }),
      mute: (sessionId, minutes) => sender.mute(sessionId, minutes),
      unmute: (sessionId) => sender.unmute(sessionId),
      isMuted: (sessionId) => sender.isMuted(sessionId),
      muteRemainingSec: (sessionId) => sender.muteRemainingSec(sessionId),
      activeCount: () => replies.activeCount(),
    },
    logger,
  })

  registerRoutes({
    ctx,
    store,
    service: { sendTest: () => sender.sendTest({ expectReply: false }) },
    history,
    presence,
    logger,
  })

  ctx.effect(() => () => {
    try {
      presence.clear?.()
    } catch {
      // ignore cleanup failures
    }
    try {
      replies.cancelAll('plugin-unloaded')
    } catch {
      // ignore cleanup failures
    }
    if (history && typeof history.flush === 'function') {
      try {
        return Promise.resolve()
          .then(() => history.flush())
          .catch((error) => {
            logger.debug(`[dsh-meow-notify] 通知历史清理失败：${error instanceof Error ? error.name : 'error'}`)
          })
      } catch (error) {
        logger.debug(`[dsh-meow-notify] 通知历史清理失败：${error instanceof Error ? error.name : 'error'}`)
      }
    }
    return undefined
  }, 'dsh-meow-notify: reply tasks')
}
