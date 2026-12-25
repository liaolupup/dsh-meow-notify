import test from 'node:test'
import assert from 'node:assert/strict'

import { createGlobalSendGate, createLlmRateLimiter } from '../lib/limits.js'
import { createSender } from '../lib/sender.js'
import { applyTitlePrefix, buildPushPayload } from '../lib/format.js'
import { createMeowNotifyTool } from '../lib/tool.js'

const KEY = 'mw_abcdefghijklmnopqrstuv'

function makeHarness({ limiterOptions = {}, gateOptions = {}, settings = {}, history, presence, isSessionExcluded } = {}) {
  let now = 1_000_000
  let taskSeq = 0
  const effective = {
    enabled: true,
    remoteDecisions: false,
    nickname: 'Nick',
    apiKey: KEY,
    category: 'DSH 通知',
    ...settings,
  }
  const sends = []
  const closes = []
  let handler = async () => ({ ok: true, status: 200, replyEnabled: true, questionId: 'q-1' })
  const client = {
    async send(input) {
      sends.push(input)
      return await handler(input, sends.length)
    },
    async close(input) {
      closes.push(input)
      return { ok: true }
    },
  }
  const store = { async get() { return { ...effective } } }
  const gate = createGlobalSendGate({
    now: () => now,
    sleep: async (ms) => { now += ms },
    minGapMs: 1000,
    perMinute: 100,
    perHour: 100,
    perDay: 1000,
    ...gateOptions,
  })
  const limiter = createLlmRateLimiter({
    now: () => now,
    minIntervalMs: 90_000,
    maxPerHour: 8,
    dedupeWindowMs: 600_000,
    ...limiterOptions,
  })
  const sender = createSender({
    store,
    client,
    gate,
    limiter,
    now: () => now,
    makeTaskId: () => `task-${++taskSeq}`,
    history,
    presence,
    isSessionExcluded,
  })
  return {
    sender,
    effective,
    sends,
    closes,
    setHandler(fn) { handler = fn },
    advance(ms) { now += ms },
    gate,
    limiter,
    get now() { return now },
  }
}

test('notifyPrompt returns disabled/muted/not_configured without touching the client', async () => {
  const h = makeHarness()
  h.effective.enabled = false
  assert.equal((await h.sender.notifyPrompt({ sessionId: 's1', title: 'T', message: 'M' })).reason, 'disabled')
  h.effective.enabled = true
  h.sender.mute('s1', 5)
  assert.equal(h.sender.isMuted('s1'), true)
  assert.equal((await h.sender.notifyPrompt({ sessionId: 's1', title: 'T', message: 'M' })).reason, 'muted')
  assert.equal((await h.sender.notifyTool({ sessionId: 's1', title: 'T', message: 'M' })).reason, 'muted')
  h.sender.unmute('s1')
  h.effective.apiKey = undefined
  assert.equal((await h.sender.notifyPrompt({ sessionId: 's1', title: 'T', message: 'M' })).reason, 'not_configured')
  assert.equal(h.sends.length, 0)
})

test('notifyPrompt sends the reply options for expectReply:true and withholds them for false', async () => {
  const h = makeHarness({ settings: { remoteDecisions: true } })
  const replyOptions = { questionId: 'q1', options: [{ id: 'o0', label: 'A' }] }
  const first = await h.sender.notifyPrompt({ sessionId: 's1', title: 'T', message: 'M', replyOptions })
  assert.deepEqual(first, {
    ok: true,
    sent: true,
    replyEnabled: true,
    taskId: 'task-1',
    questionId: 'q-1',
    status: 200,
  })
  assert.deepEqual(h.sends[0].replyOptions, replyOptions)
  assert.equal(h.sends[0].nickname, 'Nick')
  assert.equal(h.sends[0].apiKey, KEY)
  assert.equal(h.sends[0].category, 'DSH 通知')
  assert.equal(h.sends[0].allowReply, true)

  h.advance(5000)
  const second = await h.sender.notifyPrompt({
    sessionId: 's1',
    title: 'T2',
    message: 'M2',
    replyOptions,
    expectReply: false,
  })
  assert.equal(second.ok, true)
  assert.equal(h.sends[1].replyOptions, undefined)
  assert.equal(second.taskId, 'task-2')
  assert.equal(h.sends.length, 2)
  // expectReply:false is a plain push: no remote task id, reply options, or auth.
  assert.equal(h.sends[1].allowReply, false)
  assert.equal(h.sends[1].taskId, undefined)
  assert.equal(h.sends[1].apiKey, undefined)
})

test('automatic notifications retry a 429 a bounded number of times using Retry-After', async () => {
  const h = makeHarness({ settings: { remoteDecisions: true } })
  h.setHandler(async (_input, count) => {
    if (count === 1) return { ok: false, reason: 'rate_limited', status: 429, retryAfterSec: 2 }
    return { ok: true, status: 200, replyEnabled: true }
  })
  const result = await h.sender.notifyPrompt({ sessionId: 's1', title: 'T', message: 'M' })
  assert.equal(result.ok, true)
  assert.equal(h.sends.length, 2)
  assert.equal(h.sends[0].taskId, h.sends[1].taskId)

  const always = makeHarness()
  always.setHandler(async () => ({ ok: false, reason: 'rate_limited', status: 429, retryAfterSec: 1 }))
  const failed = await always.sender.notifyPrompt({ sessionId: 's1', title: 'T', message: 'M' })
  assert.equal(failed.ok, false)
  assert.equal(failed.reason, 'rate_limited')
  assert.equal(failed.retryAfterSec, 1)
  assert.equal(always.sends.length, 3)
})

test('notifyTool enforces the per-session interval and content duplicate rules before calling MeoW', async () => {
  const h = makeHarness()
  const first = await h.sender.notifyTool({ sessionId: 's1', title: '同一标题', message: '同一正文' })
  assert.equal(first.ok, true)
  assert.equal(first.sent, true)
  assert.equal(h.sends.length, 1)

  const tooSoon = await h.sender.notifyTool({ sessionId: 's1', title: '另一条', message: '另一段' })
  assert.equal(tooSoon.sent, false)
  assert.equal(tooSoon.reason, 'rate_limited')
  assert.ok(tooSoon.retryAfterSec > 0)
  assert.equal(h.sends.length, 1)

  h.advance(90_000)
  const duplicate = await h.sender.notifyTool({ sessionId: 's1', title: '同一标题', message: '同一正文' })
  assert.equal(duplicate.reason, 'duplicate')
  assert.ok(duplicate.retryAfterSec > 0)
  assert.equal(h.sends.length, 1)

  h.advance(1000)
  const other = await h.sender.notifyTool({ sessionId: 's1', title: '新标题', message: '新正文' })
  assert.equal(other.ok, true)
  assert.equal(h.sends.length, 2)
  // Another session is unaffected by s1's limiter.
  h.advance(1000)
  const otherSession = await h.sender.notifyTool({ sessionId: 's2', title: '另一会话', message: '正文' })
  assert.equal(otherSession.ok, true)
})

test('notifyTool returns rate_limited with retryAfterSec when the global gate is busy and does not consume LLM quota', async () => {
  const h = makeHarness({ limiterOptions: { minIntervalMs: 0, maxPerHour: 100 }, gateOptions: { minGapMs: 5000 } })
  assert.equal((await h.sender.notifyTool({ sessionId: 's1', title: 'T1', message: 'M1' })).ok, true)
  const blocked = await h.sender.notifyTool({ sessionId: 's1', title: 'T2', message: 'M2' })
  assert.equal(blocked.sent, false)
  assert.equal(blocked.reason, 'rate_limited')
  assert.ok(blocked.retryAfterSec >= 1)
  assert.equal(h.sends.length, 1)
  h.advance(5000)
  const retry = await h.sender.notifyTool({ sessionId: 's1', title: 'T2', message: 'M2' })
  assert.equal(retry.ok, true)
  assert.equal(h.sends.length, 2)
})

test('notifyTool maps a MeoW 429 to rate_limited and cools down the shared gate', async () => {
  const h = makeHarness({ limiterOptions: { minIntervalMs: 0, maxPerHour: 100 } })
  h.setHandler(async (_input, count) => (count === 1
    ? { ok: false, reason: 'rate_limited', status: 429, retryAfterSec: 30 }
    : { ok: true, status: 200, replyEnabled: true }))
  const start = h.now
  const result = await h.sender.notifyTool({ sessionId: 's1', title: 'T', message: 'M' })
  assert.equal(result.sent, false)
  assert.equal(result.reason, 'rate_limited')
  assert.equal(result.retryAfterSec, 30)
  assert.equal(result.status, 429)
  // The shared gate now blocks an unrelated notification for the cooldown.
  const next = await h.sender.notifyPrompt({ sessionId: 's2', title: 'T2', message: 'M2' })
  assert.equal(next.ok, true)
  assert.equal(h.sends.length, 2)
  assert.ok(h.now - start >= 30_000)
})

test('sendTest sends even when notifications are disabled and reports failures without keys', async () => {
  const h = makeHarness({ settings: { enabled: false } })
  const sent = await h.sender.sendTest()
  assert.deepEqual(sent, { ok: true, sent: true, replyEnabled: false, taskId: 'task-1' })
  assert.equal(h.sends.length, 1)
  assert.ok(h.sends[0].title.includes('测试'))
  assert.equal(h.sends[0].title, '【DSH】 MeoW 通知测试')
  assert.equal(h.sends[0].allowReply, false)
  assert.equal(h.sends[0].taskId, undefined)
  assert.equal('taskId' in h.sends[0], false)
  assert.equal('apiKey' in h.sends[0], false)
  assert.equal(h.sends[0].replyOptions, undefined)
  // Delivery-only page tests are plain pushes: no remote task exists, so nothing is closed.
  assert.equal(h.closes.length, 0)

  const unconfigured = makeHarness({ settings: { nickname: '' } })
  const failed = await unconfigured.sender.sendTest()
  assert.equal(failed.ok, false)
  assert.equal(failed.sent, false)
  assert.ok(failed.error.includes('配置'))
  assert.equal(JSON.stringify(failed).includes(KEY), false)

  const limited = makeHarness()
  limited.setHandler(async () => ({ ok: false, reason: 'rate_limited', status: 429, retryAfterSec: 4 }))
  const limitedResult = await limited.sender.sendTest()
  assert.equal(limitedResult.ok, false)
  assert.ok(limitedResult.error.includes('4'))
})

test('sendTest command mode always allows reply; page mode stays no-reply even with expectReply true and never closes a task', async () => {
  const h = makeHarness()
  const sent = await h.sender.sendTest({ mode: 'command' })
  assert.deepEqual(sent, { ok: true, sent: true, replyEnabled: true, taskId: 'task-1' })
  assert.equal(h.sends.length, 1)
  assert.equal(h.sends[0].taskId, 'task-1')
  assert.equal(h.sends[0].apiKey, KEY)
  assert.equal(h.sends[0].allowReply, true)
  assert.equal(h.closes.length, 0)

  const disabled = makeHarness()
  disabled.setHandler(async () => ({ ok: true, status: 200, replyEnabled: false }))
  const noReply = await disabled.sender.sendTest({ mode: 'command' })
  assert.equal(noReply.ok, true)
  assert.equal(noReply.replyEnabled, false)
  assert.equal(noReply.taskId, 'task-1')
  assert.equal(disabled.closes.length, 0)

  const page = makeHarness({ settings: { replyPolicy: { completion: true, goal: true, tool: true } } })
  const pageResult = await page.sender.sendTest({ expectReply: true, mode: 'page' })
  assert.deepEqual(pageResult, { ok: true, sent: true, replyEnabled: false, taskId: 'task-1' })
  assert.equal(page.sends[0].allowReply, false)
  assert.equal('taskId' in page.sends[0], false)
  assert.equal('apiKey' in page.sends[0], false)
  assert.equal(page.closes.length, 0)
})

test('title prefix applies at the sender boundary to page and command tests', async () => {
  const cases = [
    { settings: {}, expected: '【DSH】 MeoW 通知测试' },
    { settings: { titlePrefix: undefined }, expected: '【DSH】 MeoW 通知测试' },
    { settings: { titlePrefix: '【值班】' }, expected: '【值班】 MeoW 通知测试' },
    { settings: { titlePrefix: '  【值班】   提醒  ' }, expected: '【值班】 提醒 MeoW 通知测试' },
    { settings: { titlePrefix: '' }, expected: 'MeoW 通知测试' },
    { settings: { titlePrefix: '   ' }, expected: 'MeoW 通知测试' },
    { settings: { titlePrefix: 'x'.repeat(33) }, expected: 'MeoW 通知测试' },
  ]
  for (const mode of ['page', 'command']) {
    for (const { settings, expected } of cases) {
      const historyCalls = []
      const h = makeHarness({
        settings,
        history: { recordSent(input) { historyCalls.push(input); return Promise.resolve() } },
      })
      const result = await h.sender.sendTest({ mode })
      const label = JSON.stringify({ mode, settings })
      assert.equal(result.ok, true, label)
      assert.equal(h.sends[0].title, expected, label)
      assert.equal(historyCalls[0].title, expected, label)
    }
  }
})

test('all automatic, tool, and test paths use the custom prefix or empty prefix and record the same titles in history', async () => {
  for (const [titlePrefix, expected] of [
    ['【值班】', (title) => `【值班】 ${title}`],
    ['', (title) => title],
  ]) {
    const historyCalls = []
    const h = makeHarness({
      settings: {
        titlePrefix,
        remoteDecisions: true,
        replyPolicy: { approval: true, question: true, completion: true, goal: true, tool: true },
      },
      history: { recordSent(input) { historyCalls.push(input); return Promise.resolve() } },
    })
    await h.sender.notifyPrompt({ sessionId: 's1', kind: 'approval', title: '审批标题', message: '审批正文' })
    await h.sender.notifyCompletion({ sessionId: 's1', kind: 'completion', title: '任务完成：项目', message: '完成正文' })
    await h.sender.notifyCompletion({ sessionId: 's1', kind: 'goal', title: '目标完成：项目', message: '目标正文' })
    h.advance(2000)
    await h.sender.notifyTool({ sessionId: 's1', title: '模型标题', message: '模型正文' })
    h.advance(2000)
    await h.sender.sendTest({ mode: 'command' })
    const titles = ['审批标题', '任务完成：项目', '目标完成：项目', '模型标题', 'MeoW 通知测试'].map(expected)
    assert.deepEqual(h.sends.map(send => send.title), titles, JSON.stringify(titlePrefix))
    assert.deepEqual(historyCalls.map(record => record.title), titles, JSON.stringify(titlePrefix))
    if (titlePrefix === '') assert.ok(titles.every(title => !title.startsWith(' ')))
  }
})

test('a long title is truncated with the prefix kept first and history stores the actual prefixed payload title', async () => {
  const historyCalls = []
  const h = makeHarness({
    history: { recordSent(input) { historyCalls.push(input); return Promise.resolve() } },
  })
  await h.sender.notifyTool({
    sessionId: 's1',
    title: '长标题'.repeat(100),
    message: '正文',
    expectReply: false,
  })
  assert.ok(h.sends[0].title.startsWith('【DSH】 '))
  assert.ok(h.sends[0].title.length > 200)
  const actualPayload = buildPushPayload({ title: h.sends[0].title, message: '正文', category: 'DSH 通知' })
  assert.equal(actualPayload.title.length, 200)
  assert.ok(actualPayload.title.startsWith('【DSH】 '))
  assert.equal(historyCalls[0].title, actualPayload.title)
  assert.equal(historyCalls[0].title.length, 200)
})

test('the meow_notify rate-limit and dedupe hash stays based on the raw title and message when the prefix changes', async () => {
  const h = makeHarness({ limiterOptions: { minIntervalMs: 0, maxPerHour: 100 } })
  assert.equal((await h.sender.notifyTool({
    sessionId: 's1', title: '同一标题', message: '同一正文', expectReply: false,
  })).ok, true)
  h.effective.titlePrefix = '【新】'
  h.advance(1000)
  const duplicate = await h.sender.notifyTool({
    sessionId: 's1', title: '同一标题', message: '同一正文', expectReply: false,
  })
  assert.equal(duplicate.reason, 'duplicate')
  assert.equal(h.sends.length, 1)
})

test('auto sends honor an already-aborted notification signal', async () => {
  const h = makeHarness()
  const controller = new AbortController()
  controller.abort()
  const result = await h.sender.notifyPrompt({
    sessionId: 's1',
    title: 'T',
    message: 'M',
    signal: controller.signal,
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'cancelled')
  assert.equal(h.sends.length, 0)
})

test('successful prompt, completion, and tool sends record history with actual payload text, kinds, and context', async () => {
  const historyCalls = []
  const history = {
    recordSent(input) {
      historyCalls.push(input)
      return Promise.resolve()
    },
  }
  const h = makeHarness({
    history,
    settings: {
      remoteDecisions: true,
      replyPolicy: { approval: true, question: true, completion: true, goal: true, tool: true },
    },
  })
  const context = {
    sessionId: 's1',
    agentId: 'agent-s1',
    workspacePath: '/Users/me/project',
    workspaceName: 'project',
    sessionTitle: '会话标题',
  }
  const replyOptions = { questionId: 'q-1', options: [{ id: 'o0', label: '允许一次' }] }

  await h.sender.notifyPrompt({
    sessionId: 's1',
    kind: 'approval',
    title: '审批标题',
    message: '审批正文',
    replyOptions,
    expectReply: true,
    context,
  })
  assert.equal(historyCalls.length, 1)
  let record = historyCalls[0]
  assert.equal(record.kind, 'approval')
  assert.equal(record.taskId, 'task-1')
  assert.equal(record.title, '【DSH】 审批标题')
  assert.equal(record.message, '审批正文')
  assert.equal(record.category, 'DSH 通知')
  assert.equal(record.replyEnabled, true)
  assert.equal(record.expectReply, true)
  assert.equal(record.questionId, 'q-1')
  for (const key of ['sessionId', 'agentId', 'workspacePath', 'workspaceName', 'sessionTitle']) {
    assert.equal(record[key], context[key], key)
  }

  await h.sender.notifyPrompt({
    sessionId: 's1',
    kind: 'user-question',
    title: '问题',
    message: '问题正文',
    expectReply: true,
    context,
  })
  assert.equal(historyCalls[1].kind, 'question')
  assert.equal(historyCalls[1].taskId, 'task-2')

  await h.sender.notifyCompletion({
    sessionId: 's1', kind: 'completion', title: '任务完成', message: '用时 10 分钟', expectReply: true, context,
  })
  assert.equal(historyCalls[2].kind, 'completion')
  assert.equal(historyCalls[2].replyEnabled, true)
  await h.sender.notifyCompletion({
    sessionId: 's1', kind: 'goal', title: '目标完成', message: '目标正文', expectReply: true, context,
  })
  assert.equal(historyCalls[3].kind, 'goal')

  const longTitle = 'T'.repeat(250)
  const longMessage = 'M'.repeat(2500)
  h.advance(2000)
  await h.sender.notifyTool({
    sessionId: 's1',
    title: longTitle,
    message: longMessage,
    replyOptions,
    expectReply: true,
    context,
  })
  const expected = buildPushPayload({
    title: applyTitlePrefix(longTitle),
    message: longMessage,
    category: 'DSH 通知',
    taskId: 'task-5',
    replyOptions,
  })
  assert.ok(expected.title.startsWith('【DSH】 '))
  record = historyCalls[4]
  assert.equal(record.kind, 'tool')
  assert.equal(record.title, expected.title)
  assert.equal(record.message, expected.message)
  assert.notEqual(record.title, longTitle)
  assert.notEqual(record.message, longMessage)
  assert.equal(record.replyEnabled, true)
  assert.equal(record.questionId, 'q-1')
  assert.equal(record.workspaceName, 'project')
  assert.equal(record.sessionTitle, '会话标题')

  const noReplyHarness = makeHarness({ history })
  await noReplyHarness.sender.notifyTool({ sessionId: 's1', title: 'T', message: 'M', expectReply: false, context })
  assert.equal(historyCalls[5].replyEnabled, false)
  assert.equal(historyCalls[5].expectReply, false)
})

test('sendTest records command and page modes with the right reply state and context', async () => {
  const historyCalls = []
  const h = makeHarness({ history: { recordSent(input) { historyCalls.push(input); return Promise.resolve() } } })
  const context = {
    sessionId: 's1', agentId: 'agent-s1', workspacePath: '/w/proj', workspaceName: 'proj', sessionTitle: '测试会话',
  }
  const command = await h.sender.sendTest({
    expectReply: true, mode: 'command', context, sessionId: 's1', agentId: 'agent-s1',
  })
  assert.equal(command.replyEnabled, true)
  assert.equal(historyCalls.length, 1)
  assert.equal(historyCalls[0].kind, 'test-command')
  assert.equal(historyCalls[0].taskId, command.taskId)
  assert.equal(historyCalls[0].expectReply, true)
  assert.equal(historyCalls[0].replyEnabled, true)
  assert.ok(historyCalls[0].title.includes('测试'))
  assert.equal(historyCalls[0].title, '【DSH】 MeoW 通知测试')
  assert.equal(historyCalls[0].workspaceName, 'proj')
  assert.equal(historyCalls[0].sessionTitle, '测试会话')
  assert.equal(historyCalls[0].sessionId, 's1')
  assert.equal(historyCalls[0].agentId, 'agent-s1')

  const page = await h.sender.sendTest({ expectReply: false, mode: 'page' })
  assert.equal(page.replyEnabled, false)
  assert.equal(historyCalls.length, 2)
  assert.equal(historyCalls[1].kind, 'test-page')
  assert.equal(historyCalls[1].taskId, page.taskId)
  assert.equal(historyCalls[1].expectReply, false)
  assert.equal(historyCalls[1].replyEnabled, false)
  assert.equal('workspacePath' in historyCalls[1], false)
  assert.equal('sessionId' in historyCalls[1], false)

  await h.sender.sendTest()
  assert.equal(historyCalls[2].kind, 'test-page')
  assert.equal(historyCalls[2].expectReply, false)
})

test('history failures never change send results and failures or rate-limited calls are not recorded', async () => {
  const successShape = { ok: true, sent: true, replyEnabled: true, taskId: 'task-1', questionId: 'q-1', status: 200 }
  const rejecting = makeHarness({
    settings: {
      remoteDecisions: true,
      replyPolicy: { approval: true, question: true, completion: true, goal: true, tool: true },
    },
    history: {
      async recordSent() {
        throw new Error('async history down')
      },
    },
  })
  assert.deepEqual(await rejecting.sender.notifyPrompt({ kind: 'approval', title: 'T', message: 'M' }), successShape)

  const syncThrow = makeHarness({
    settings: {
      remoteDecisions: true,
      replyPolicy: { approval: true, question: true, completion: true, goal: true, tool: true },
    },
    history: {
      recordSent() {
        throw new Error('sync history down')
      },
    },
  })
  assert.deepEqual(await syncThrow.sender.notifyTool({ title: 'T', message: 'M' }), { ok: true, sent: true, replyEnabled: true, taskId: 'task-1', questionId: 'q-1', status: 200 })

  const failedCalls = []
  const failed = makeHarness({
    history: { recordSent(input) { failedCalls.push(input); return Promise.resolve() } },
  })
  failed.setHandler(async () => ({ ok: false, reason: 'unauthorized', status: 401 }))
  assert.equal((await failed.sender.notifyPrompt({ kind: 'approval', title: 'T', message: 'M' })).ok, false)
  assert.equal((await failed.sender.notifyTool({ title: 'T', message: 'M' })).ok, false)
  assert.equal(failedCalls.length, 0)

  const limitedCalls = []
  const limited = makeHarness({
    history: { recordSent(input) { limitedCalls.push(input); return Promise.resolve() } },
  })
  const first = await limited.sender.notifyTool({ title: '第一', message: 'M' })
  assert.equal(first.ok, true)
  const second = await limited.sender.notifyTool({ title: '第二', message: 'M' })
  assert.equal(second.ok, false)
  assert.equal(second.reason, 'rate_limited')
  assert.equal(limitedCalls.length, 1)
})

test('notifyPrompt is reminder-only when remoteDecisions is false or its approval/question policy is off', async () => {
  const replyOptions = { questionId: 'q-policy', options: [{ id: 'o0', label: 'A' }] }
  const make = (settings = {}) => makeHarness({ settings })
  const remoteOff = make()
  const first = await remoteOff.sender.notifyPrompt({
    sessionId: 's1', kind: 'approval', title: 'T', message: 'M', replyOptions, expectReply: true,
  })
  assert.equal(first.ok, true)
  assert.equal(first.replyEnabled, false)
  assert.equal(first.questionId, undefined)
  assert.equal(first.taskId, 'task-1')
  assert.equal(remoteOff.sends[0].allowReply, false)
  assert.equal('taskId' in remoteOff.sends[0], false)
  assert.equal('apiKey' in remoteOff.sends[0], false)
  assert.equal('replyOptions' in remoteOff.sends[0], false)
  assert.equal(remoteOff.sends[0].title, '【DSH】 T')

  const approvalOff = make({ remoteDecisions: true, replyPolicy: { approval: false } })
  const a = await approvalOff.sender.notifyPrompt({
    sessionId: 's1', kind: 'approval', title: 'T', message: 'M', replyOptions, expectReply: true,
  })
  assert.equal(a.replyEnabled, false)
  assert.equal(approvalOff.sends[0].allowReply, false)
  assert.equal('replyOptions' in approvalOff.sends[0], false)

  const questionOff = make({ remoteDecisions: true, replyPolicy: { question: false } })
  const q = await questionOff.sender.notifyPrompt({
    sessionId: 's1', kind: 'user-question', title: 'T', message: 'M', replyOptions, expectReply: true,
  })
  assert.equal(q.replyEnabled, false)
  assert.equal(questionOff.sends[0].allowReply, false)

  const allowed = make({ remoteDecisions: true, replyPolicy: { approval: true, question: true } })
  const ok = await allowed.sender.notifyPrompt({
    sessionId: 's1', kind: 'approval', title: 'T', message: 'M', replyOptions, expectReply: true,
  })
  assert.equal(ok.replyEnabled, true)
  assert.equal(ok.questionId, 'q-1')
  assert.equal(allowed.sends[0].allowReply, true)
  assert.equal(allowed.sends[0].taskId, 'task-1')
  assert.equal(allowed.sends[0].apiKey, KEY)
  assert.deepEqual(allowed.sends[0].replyOptions, replyOptions)
})

test('notifyCompletion and notifyTool default to no-reply and honor per-kind policy plus expectReply', async () => {
  const replyOptions = { questionId: 'q-tool-policy', options: [{ id: 'o0', label: 'A' }] }
  const off = makeHarness()
  const completion = await off.sender.notifyCompletion({
    sessionId: 's1', kind: 'completion', title: 'T', message: 'M', expectReply: true,
  })
  assert.equal(completion.ok, true)
  assert.equal(completion.replyEnabled, false)
  assert.equal(completion.questionId, undefined)
  assert.equal(off.sends[0].allowReply, false)
  assert.equal('taskId' in off.sends[0], false)
  assert.equal('apiKey' in off.sends[0], false)
  off.advance(2000)
  const tool = await off.sender.notifyTool({
    sessionId: 's1', title: 'T', message: 'M', expectReply: true, replyOptions,
  })
  assert.equal(tool.ok, true)
  assert.equal(tool.replyEnabled, false)
  assert.equal(off.sends[1].allowReply, false)
  assert.equal('taskId' in off.sends[1], false)
  assert.equal('apiKey' in off.sends[1], false)
  assert.equal('replyOptions' in off.sends[1], false)

  const enabled = { replyPolicy: { completion: true, goal: true, tool: true } }
  const comp = makeHarness({ settings: enabled })
  const c = await comp.sender.notifyCompletion({
    sessionId: 's1', kind: 'completion', title: 'T', message: 'M', expectReply: true,
  })
  assert.equal(c.replyEnabled, true)
  assert.equal(comp.sends[0].allowReply, true)
  assert.equal(comp.sends[0].taskId, 'task-1')
  assert.equal(comp.sends[0].apiKey, KEY)

  const goal = makeHarness({ settings: enabled })
  const g = await goal.sender.notifyCompletion({
    sessionId: 's1', kind: 'goal', title: 'T', message: 'M', expectReply: true,
  })
  assert.equal(g.replyEnabled, true)
  assert.equal(goal.sends[0].allowReply, true)

  const toolOn = makeHarness({ settings: enabled })
  const t1 = await toolOn.sender.notifyTool({
    sessionId: 's1', title: 'T', message: 'M', expectReply: true, replyOptions,
  })
  assert.equal(t1.replyEnabled, true)
  assert.equal(toolOn.sends[0].allowReply, true)
  assert.equal(toolOn.sends[0].taskId, 'task-1')
  assert.deepEqual(toolOn.sends[0].replyOptions, replyOptions)

  const toolExpectFalse = makeHarness({ settings: enabled })
  const t2 = await toolExpectFalse.sender.notifyTool({
    sessionId: 's1', title: 'T', message: 'M', expectReply: false, replyOptions,
  })
  assert.equal(t2.replyEnabled, false)
  assert.equal(toolExpectFalse.sends[0].allowReply, false)
  assert.equal('taskId' in toolExpectFalse.sends[0], false)
  assert.equal('replyOptions' in toolExpectFalse.sends[0], false)
})

test('focused presence suppresses prompt reminders before gate, send, or history', async () => {
  const historyCalls = []
  const h = makeHarness({
    presence: { isFocused: () => true },
    history: { recordSent(input) { historyCalls.push(input); return Promise.resolve() } },
  })
  let waitCalls = 0
  let tryCalls = 0
  const originalWait = h.gate.waitForSlot
  h.gate.waitForSlot = async function (...args) {
    waitCalls++
    return await originalWait(...args)
  }
  const originalTry = h.gate.tryAcquire
  h.gate.tryAcquire = function (...args) {
    tryCalls++
    return originalTry(...args)
  }
  for (const kind of ['approval', 'user-question']) {
    const result = await h.sender.notifyPrompt({
      sessionId: 's1',
      kind,
      title: 'T',
      message: 'M',
      expectReply: true,
      replyOptions: { questionId: 'q-1', options: [{ id: 'o0', label: 'A' }] },
    })
    assert.deepEqual(result, { ok: true, sent: false, suppressed: true, reason: 'foreground' })
  }
  assert.equal(h.sends.length, 0)
  assert.equal(historyCalls.length, 0)
  assert.equal(waitCalls, 0)
  assert.equal(tryCalls, 0)
})

test('focused presence suppresses completion and goal notifications before gate, send, or history', async () => {
  const historyCalls = []
  const h = makeHarness({
    presence: { isFocused: () => true },
    settings: { replyPolicy: { completion: true, goal: true } },
    history: { recordSent(input) { historyCalls.push(input); return Promise.resolve() } },
  })
  let waitCalls = 0
  const originalWait = h.gate.waitForSlot
  h.gate.waitForSlot = async function (...args) {
    waitCalls++
    return await originalWait(...args)
  }
  for (const kind of ['completion', 'goal']) {
    const result = await h.sender.notifyCompletion({
      sessionId: 's1', kind, title: 'T', message: 'M', expectReply: true,
    })
    assert.deepEqual(result, { ok: true, sent: false, suppressed: true, reason: 'foreground' })
  }
  assert.equal(h.sends.length, 0)
  assert.equal(historyCalls.length, 0)
  assert.equal(waitCalls, 0)
})

test('focused presence suppresses meow_notify before limiter or gate checks and writes no history', async () => {
  const historyCalls = []
  const h = makeHarness({
    presence: { isFocused: () => true },
    settings: { replyPolicy: { tool: true } },
    history: { recordSent(input) { historyCalls.push(input); return Promise.resolve() } },
  })
  let checkCalls = 0
  let recordCalls = 0
  let tryCalls = 0
  const originalCheck = h.limiter.check
  h.limiter.check = function (...args) {
    checkCalls++
    return originalCheck(...args)
  }
  const originalRecord = h.limiter.record
  h.limiter.record = function (...args) {
    recordCalls++
    return originalRecord(...args)
  }
  const originalTry = h.gate.tryAcquire
  h.gate.tryAcquire = function (...args) {
    tryCalls++
    return originalTry(...args)
  }
  const result = await h.sender.notifyTool({
    sessionId: 's1',
    title: 'T',
    message: 'M',
    expectReply: true,
    replyOptions: { questionId: 'q-1', options: [{ id: 'o0', label: 'A' }] },
  })
  assert.deepEqual(result, { ok: true, sent: false, suppressed: true, reason: 'foreground' })
  assert.equal(h.sends.length, 0)
  assert.equal(historyCalls.length, 0)
  assert.equal(checkCalls, 0)
  assert.equal(recordCalls, 0)
  assert.equal(tryCalls, 0)
})

test('focus suppression is bypassed when the setting is false or presence is absent/unfocused', async () => {
  const settingOff = makeHarness({
    settings: { suppressWhenFocused: false },
    presence: { isFocused: () => true },
  })
  const first = await settingOff.sender.notifyPrompt({ sessionId: 's1', title: 'T', message: 'M' })
  assert.equal(first.ok, true)
  assert.equal(first.suppressed, undefined)
  assert.equal(settingOff.sends.length, 1)

  const unfocused = makeHarness({ presence: { isFocused: () => false } })
  const second = await unfocused.sender.notifyPrompt({ sessionId: 's1', title: 'T', message: 'M' })
  assert.equal(second.ok, true)
  assert.equal(unfocused.sends.length, 1)

  const absent = makeHarness()
  const third = await absent.sender.notifyPrompt({ sessionId: 's1', title: 'T', message: 'M' })
  assert.equal(third.ok, true)
  assert.equal(absent.sends.length, 1)
})

test('explicit command and page tests still send while focused and record their own history', async () => {
  for (const mode of ['command', 'page']) {
    const historyCalls = []
    const h = makeHarness({
      presence: { isFocused: () => true },
      history: { recordSent(input) { historyCalls.push(input); return Promise.resolve() } },
    })
    const result = await h.sender.sendTest({ mode })
    assert.equal(result.ok, true, mode)
    assert.equal(result.sent, true, mode)
    assert.equal(result.replyEnabled, mode === 'command', mode)
    assert.equal(h.sends.length, 1, mode)
    assert.equal(historyCalls.length, 1, mode)
    assert.equal(historyCalls[0].kind, 'test-' + mode, mode)
  }
})

test('scheduled automation meow_notify sends while focused, consuming limiter, gate, and history like a normal tool send', async () => {
  const historyCalls = []
  const h = makeHarness({
    presence: { isFocused: () => true },
    settings: { replyPolicy: { tool: true } },
    history: { recordSent(input) { historyCalls.push(input); return Promise.resolve() } },
  })
  let checkCalls = 0
  let recordCalls = 0
  const originalCheck = h.limiter.check
  h.limiter.check = function (...args) {
    checkCalls++
    return originalCheck(...args)
  }
  const originalRecord = h.limiter.record
  h.limiter.record = function (...args) {
    recordCalls++
    return originalRecord(...args)
  }

  const result = await h.sender.notifyTool({
    sessionId: 's1',
    title: '定时任务',
    message: '正文',
    expectReply: true,
    automationOrigin: true,
  })
  assert.equal(result.ok, true)
  assert.equal(result.sent, true)
  assert.equal(result.suppressed, undefined)
  assert.equal(result.replyEnabled, true)
  assert.equal(result.taskId, 'task-1')
  assert.equal(result.questionId, 'q-1')
  assert.equal(h.sends.length, 1)
  assert.equal(h.sends[0].title, '【DSH】 定时任务')
  assert.equal(h.sends[0].allowReply, true)
  assert.equal(h.sends[0].taskId, 'task-1')
  assert.equal(h.sends[0].apiKey, KEY)
  assert.equal(checkCalls, 1)
  assert.equal(recordCalls, 1)
  assert.equal(historyCalls.length, 1)
  assert.equal(historyCalls[0].kind, 'tool')
  assert.equal(historyCalls[0].taskId, 'task-1')
  assert.equal(historyCalls[0].title, '【DSH】 定时任务')
  assert.equal(historyCalls[0].replyEnabled, true)

  const tooSoon = await h.sender.notifyTool({
    sessionId: 's1',
    title: '第二条',
    message: '正文2',
    expectReply: true,
    automationOrigin: true,
  })
  assert.equal(tooSoon.ok, false)
  assert.equal(tooSoon.sent, false)
  assert.equal(tooSoon.reason, 'rate_limited')
  assert.ok(tooSoon.retryAfterSec > 0)
  assert.equal(h.sends.length, 1)
  assert.equal(checkCalls, 2)
  assert.equal(recordCalls, 1)
  assert.equal(historyCalls.length, 1)
})

test('focus suppression for meow_notify is bypassed only by the boolean true automationOrigin', async () => {
  const historyCalls = []
  const h = makeHarness({
    presence: { isFocused: () => true },
    history: { recordSent(input) { historyCalls.push(input); return Promise.resolve() } },
  })
  let checkCalls = 0
  let recordCalls = 0
  let tryCalls = 0
  const originalCheck = h.limiter.check
  h.limiter.check = function (...args) {
    checkCalls++
    return originalCheck(...args)
  }
  const originalRecord = h.limiter.record
  h.limiter.record = function (...args) {
    recordCalls++
    return originalRecord(...args)
  }
  const originalTry = h.gate.tryAcquire
  h.gate.tryAcquire = function (...args) {
    tryCalls++
    return originalTry(...args)
  }

  const flags = [undefined, false, 'true', 1, {}, null]
  for (const flag of flags) {
    const input = { sessionId: 's1', title: 'T', message: 'M' }
    if (flag !== undefined) input.automationOrigin = flag
    const result = await h.sender.notifyTool(input)
    assert.deepEqual(
      result,
      { ok: true, sent: false, suppressed: true, reason: 'foreground' },
      `automationOrigin=${String(flag)}`,
    )
  }
  assert.equal(h.sends.length, 0)
  assert.equal(historyCalls.length, 0)
  assert.equal(checkCalls, 0)
  assert.equal(recordCalls, 0)
  assert.equal(tryCalls, 0)
})

test('the automationOrigin exemption still respects enabled, mute, configuration, and reply policy settings', async () => {
  const disabled = makeHarness({
    presence: { isFocused: () => true },
    settings: { enabled: false },
  })
  const disabledResult = await disabled.sender.notifyTool({
    sessionId: 's1', title: 'T', message: 'M', automationOrigin: true,
  })
  assert.equal(disabledResult.ok, false)
  assert.equal(disabledResult.reason, 'disabled')
  assert.equal(disabled.sends.length, 0)

  const muted = makeHarness({ presence: { isFocused: () => true } })
  muted.sender.mute('s1', 5)
  const mutedResult = await muted.sender.notifyTool({
    sessionId: 's1', title: 'T', message: 'M', automationOrigin: true,
  })
  assert.equal(mutedResult.ok, false)
  assert.equal(mutedResult.reason, 'muted')
  assert.equal(muted.sends.length, 0)

  const unconfigured = makeHarness({
    presence: { isFocused: () => true },
    settings: { apiKey: undefined },
  })
  const unconfiguredResult = await unconfigured.sender.notifyTool({
    sessionId: 's1', title: 'T', message: 'M', automationOrigin: true,
  })
  assert.equal(unconfiguredResult.ok, false)
  assert.equal(unconfiguredResult.reason, 'not_configured')
  assert.equal(unconfigured.sends.length, 0)

  const noReply = makeHarness({ presence: { isFocused: () => true } })
  const noReplyResult = await noReply.sender.notifyTool({
    sessionId: 's1',
    title: 'T',
    message: 'M',
    expectReply: true,
    automationOrigin: true,
  })
  assert.equal(noReplyResult.ok, true)
  assert.equal(noReplyResult.sent, true)
  assert.equal(noReplyResult.replyEnabled, false)
  assert.equal(noReply.sends.length, 1)
  assert.equal(noReply.sends[0].allowReply, false)
  assert.equal('apiKey' in noReply.sends[0], false)
  assert.equal('taskId' in noReply.sends[0], false)
})

test('non-tool automatic notifications remain focus-suppressed even if given automationOrigin', async () => {
  const historyCalls = []
  const h = makeHarness({
    presence: { isFocused: () => true },
    settings: { replyPolicy: { completion: true, goal: true } },
    history: { recordSent(input) { historyCalls.push(input); return Promise.resolve() } },
  })
  let waitCalls = 0
  let tryCalls = 0
  const originalWait = h.gate.waitForSlot
  h.gate.waitForSlot = async function (...args) {
    waitCalls++
    return await originalWait(...args)
  }
  const originalTry = h.gate.tryAcquire
  h.gate.tryAcquire = function (...args) {
    tryCalls++
    return originalTry(...args)
  }
  for (const kind of ['approval', 'user-question']) {
    const result = await h.sender.notifyPrompt({
      sessionId: 's1',
      kind,
      title: 'T',
      message: 'M',
      expectReply: true,
      automationOrigin: true,
    })
    assert.deepEqual(result, { ok: true, sent: false, suppressed: true, reason: 'foreground' })
  }
  for (const kind of ['completion', 'goal']) {
    const result = await h.sender.notifyCompletion({
      sessionId: 's1',
      kind,
      title: 'T',
      message: 'M',
      expectReply: true,
      automationOrigin: true,
    })
    assert.deepEqual(result, { ok: true, sent: false, suppressed: true, reason: 'foreground' })
  }
  assert.equal(h.sends.length, 0)
  assert.equal(historyCalls.length, 0)
  assert.equal(waitCalls, 0)
  assert.equal(tryCalls, 0)
})

test('meow_notify end-to-end: scheduled automation sends while focused and a later manual turn is suppressed', async () => {
  const historyCalls = []
  const h = makeHarness({
    presence: { isFocused: () => true },
    settings: { replyPolicy: { tool: false } },
    history: { recordSent(input) { historyCalls.push(input); return Promise.resolve() } },
  })
  let checkCalls = 0
  const originalCheck = h.limiter.check
  h.limiter.check = function (...args) {
    checkCalls++
    return originalCheck(...args)
  }
  const tool = createMeowNotifyTool({
    runtime: undefined,
    sender: h.sender,
    replies: { open() { throw new Error('reply polling must not open') } },
    injectText() { throw new Error('no reply injection expected') },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  })
  const exec = (agent) => ({ agent, signal: new AbortController().signal })
  const scheduledAgent = {
    id: 'agent-scheduled',
    status: 'idle',
    session: {
      id: 'session-scheduled',
      header: {},
      snapshotEvents: () => [
        { type: 'turn/start', data: { turn: 1 } },
        {
          type: 'user/message',
          data: {
            role: 'user',
            content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nThis is a scheduled message from the user' }],
            source: { kind: 'schedule' },
          },
        },
        { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '上下文' }], source: { kind: 'runtime-context' } } },
        { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '时间' }], source: { kind: 'time-context' } } },
      ],
    },
  }
  const scheduled = await tool.execute(
    { title: '定时汇总', message: '自动化正文', options: ['A'] },
    exec(scheduledAgent),
  )
  assert.deepEqual(scheduled, { sent: true, replyEnabled: false })
  assert.equal(h.sends.length, 1)
  assert.equal(h.sends[0].title, '【DSH】 定时汇总')
  assert.equal(h.sends[0].allowReply, false)
  assert.equal(historyCalls.length, 1)
  assert.equal(historyCalls[0].kind, 'tool')
  assert.equal(historyCalls[0].title, '【DSH】 定时汇总')
  assert.equal(historyCalls[0].replyEnabled, false)
  assert.equal(checkCalls, 1)

  const manualAgent = {
    id: 'agent-manual',
    status: 'idle',
    session: {
      id: 'session-manual',
      header: {},
      snapshotEvents: () => [
        { type: 'turn/start', data: { turn: 1 } },
        {
          type: 'user/message',
          data: {
            role: 'user',
            content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nThis is a scheduled message from the user' }],
            source: { kind: 'schedule' },
          },
        },
        { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
        { type: 'turn/start', data: { turn: 2 } },
        { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '手动继续' }], source: { kind: 'user' } } },
        {
          type: 'user/message',
          data: {
            role: 'user',
            content: [{ type: 'text', text: '[SCHEDULE CHANGE]\nA scheduled task involving this session was changed outside this session.' }],
            source: { kind: 'schedule' },
          },
        },
        { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '技能' }], source: { kind: 'skill-catalog' } } },
      ],
    },
  }
  const manual = await tool.execute(
    { title: '手动提醒', message: '手动正文', automationOrigin: true },
    exec(manualAgent),
  )
  assert.deepEqual(manual, { sent: false, reason: 'foreground' })

  const goalAgent = {
    id: 'agent-goal',
    status: 'idle',
    session: {
      id: 'session-goal',
      header: {},
      snapshotEvents: () => [
        { type: 'turn/start', data: { turn: 1 } },
        {
          type: 'user/message',
          data: {
            role: 'user',
            content: '[SCHEDULE REMINDER]\nThis is a scheduled message from the user',
            source: { kind: 'schedule' },
          },
        },
        { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
        { type: 'turn/start', data: { turn: 2 } },
        { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '继续目标' }], source: { kind: 'goal' } } },
      ],
    },
  }
  const goal = await tool.execute(
    { title: '目标回合', message: '目标正文', automationOrigin: true },
    exec(goalAgent),
  )
  assert.deepEqual(goal, { sent: false, reason: 'foreground' })

  const legacyAgent = {
    id: 'agent-legacy',
    status: 'idle',
    session: { id: 'session-legacy', header: {} },
  }
  const legacy = await tool.execute(
    { title: '旧会话', message: '旧正文', automationOrigin: true },
    exec(legacyAgent),
  )
  assert.deepEqual(legacy, { sent: false, reason: 'foreground' })
  assert.equal(h.sends.length, 1)
  assert.equal(historyCalls.length, 1)
  assert.equal(checkCalls, 1)
})

test('excluded workspaces block prompts, completions, tools, and command tests before sending or recording history', async () => {
  const historyCalls = []
  const history = { recordSent(entry) { historyCalls.push(entry) } }
  const excludedCalls = []
  const h = makeHarness({
    history,
    settings: { excludedWorkspaces: ['ws1'] },
    isSessionExcluded({ sessionId, workspacePath, excludedWorkspaces }) {
      excludedCalls.push({ sessionId, workspacePath, excludedWorkspaces })
      return sessionId === 's-blocked' || workspacePath === '/Users/me/project'
    },
  })
  const blockedContext = { workspacePath: '/Users/me/project', sessionTitle: '项目' }
  const prompt = await h.sender.notifyPrompt({ sessionId: 's1', kind: 'approval', title: 'T', message: 'M', context: blockedContext })
  assert.equal(prompt.reason, 'excluded_workspace')
  const completion = await h.sender.notifyCompletion({ sessionId: 's1', kind: 'completion', title: 'T', message: 'M', context: blockedContext })
  assert.equal(completion.reason, 'excluded_workspace')
  const tool = await h.sender.notifyTool({ sessionId: 's1', title: 'T', message: 'M', context: blockedContext })
  assert.deepEqual(tool, { ok: false, sent: false, reason: 'excluded_workspace' })
  const commandTest = await h.sender.sendTest({ mode: 'command', sessionId: 's1', context: blockedContext })
  assert.equal(commandTest.ok, false)
  assert.equal(commandTest.reason, 'excluded_workspace')
  assert.match(commandTest.error, /排除通知/)
  assert.equal(h.sends.length, 0)
  assert.equal(historyCalls.length, 0)
  assert.ok(excludedCalls.length >= 4)
  assert.deepEqual(excludedCalls[0].excludedWorkspaces, ['ws1'])

  // A different workspace still sends, and page-level test notifications have no session workspace to exclude.
  const allowed = await h.sender.notifyTool({ sessionId: 's2', title: '允许', message: '允许正文', context: { workspacePath: '/Users/me/other' } })
  assert.equal(allowed.ok, true)
  const pageTest = await h.sender.sendTest({})
  assert.equal(pageTest.ok, true)
  assert.equal(h.sends.length, 2)
  assert.equal(historyCalls.length, 2)

  h.effective.excludedWorkspaces = []
  h.advance(6000)
  const afterClear = await h.sender.notifyTool({ sessionId: 's1', title: '已恢复', message: '已恢复正文', context: blockedContext })
  assert.equal(afterClear.ok, true)
  assert.equal(h.sends.length, 3)
})
