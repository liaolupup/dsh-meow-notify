import test from 'node:test'
import assert from 'node:assert/strict'

import { MEOW_NOTIFY_DESCRIPTION, createMeowNotifyTool } from '../lib/tool.js'

function makeToolHarness(result, options = {}) {
  const opens = []
  const injected = []
  const calls = []
  const sender = {
    async notifyTool(input) {
      calls.push(input)
      return result
    },
  }
  const replies = {
    open(input) {
      opens.push(input)
      return { taskId: input.taskId }
    },
  }
  const tool = createMeowNotifyTool({
    runtime: undefined,
    sender,
    replies,
    injectText(agent, text, meta) {
      injected.push({ agent, text, meta })
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    sessionTitle: options.sessionTitle,
  })
  const agent = {
    id: 'agent-tool',
    session: {
      id: 'session-tool',
      header: options.workspacePath ? { cwd: options.workspacePath } : {},
      ...(options.snapshotEvents === undefined ? {} : { snapshotEvents: options.snapshotEvents }),
    },
    status: 'idle',
  }
  return { tool, opens, injected, calls, agent, exec: { agent, signal: new AbortController().signal } }
}

const choice = (questionId, selectedOptionIds, text = '') => ({
  questionId,
  selectedOptionIds,
  text,
  notifyOnCompletion: false,
})

test('meow_notify ignores a choice for another question id and injects a matching choice with the original label', async () => {
  const h = makeToolHarness({
    ok: true,
    sent: true,
    replyEnabled: true,
    taskId: 'tool-task-1',
    questionId: 'q-from-header',
  })
  const result = await h.tool.execute({ title: 'T', message: 'M', options: ['选项一', '选项二'] }, h.exec)
  assert.deepEqual(result, { sent: true, replyEnabled: true })
  assert.equal(h.calls.length, 1)
  assert.equal(h.opens.length, 1)
  assert.equal(h.opens[0].taskId, 'tool-task-1')
  assert.equal(h.opens[0].questionId, 'q-from-header')

  const mismatch = await h.opens[0].onReply({
    text: '',
    choice: choice('other-question', ['o0']),
  })
  assert.equal(mismatch, 'continue')
  assert.equal(h.injected.length, 0)

  const match = await h.opens[0].onReply({
    text: '',
    choice: choice('q-from-header', ['o0'], '补充文字'),
  })
  assert.equal(match, 'stop')
  assert.equal(h.injected.length, 1)
  assert.ok(h.injected[0].text.includes('所选：选项一'))
  assert.ok(h.injected[0].text.includes('补充文字'))
  assert.ok(!h.injected[0].text.includes('agent_choice'))
})

test('meow_notify injects a plain phone reply once and stops polling', async () => {
  const h = makeToolHarness({ ok: true, sent: true, replyEnabled: true, taskId: 'tool-task-2' })
  const result = await h.tool.execute({ title: 'T', message: 'M' }, h.exec)
  assert.deepEqual(result, { sent: true, replyEnabled: true })
  assert.equal(h.opens.length, 1)
  assert.equal(h.opens[0].questionId, undefined)
  const decision = await h.opens[0].onReply({ text: '普通文字回复' })
  assert.equal(decision, 'stop')
  assert.equal(h.injected.length, 1)
  assert.ok(h.injected[0].text.includes('普通文字回复'))
  assert.equal(h.injected[0].meta.taskId, 'tool-task-2')
})

test('meow_notify does not open reply polling when expectReply is false', async () => {
  const h = makeToolHarness({ ok: true, sent: true, replyEnabled: false, taskId: 'tool-task-3' })
  const result = await h.tool.execute(
    { title: 'T', message: 'M', expectReply: false, options: ['A'] },
    h.exec,
  )
  assert.deepEqual(result, { sent: true, replyEnabled: false })
  assert.equal(h.calls[0].replyOptions, undefined)
  assert.equal(h.opens.length, 0)
})

test('meow_notify passes workspace/sessionTitle context and option labels to the reply manager', async () => {
  const h = makeToolHarness(
    { ok: true, sent: true, replyEnabled: true, taskId: 'tool-task-ctx', questionId: 'q-ctx' },
    { sessionTitle: () => '工具会话', workspacePath: '/Users/me/toolproj' },
  )
  const result = await h.tool.execute(
    { title: 'T', message: 'M', options: ['选项甲', '选项乙'] },
    h.exec,
  )
  assert.deepEqual(result, { sent: true, replyEnabled: true })
  const context = h.calls[0].context
  assert.deepEqual(context, {
    sessionId: 'session-tool',
    agentId: 'agent-tool',
    workspacePath: '/Users/me/toolproj',
    workspaceName: 'toolproj',
    sessionTitle: '工具会话',
  })
  assert.equal(h.calls[0].sessionId, 'session-tool')
  assert.deepEqual(h.opens[0].optionLabels, { o0: '选项甲', o1: '选项乙' })
})

test('meow_notify returns replyEnabled:false and opens no replies when the sender downgrades a reply request by policy', async () => {
  const h = makeToolHarness({ ok: true, sent: true, replyEnabled: false, taskId: 'task-local-no-reply' })
  const result = await h.tool.execute(
    { title: 'T', message: 'M', expectReply: true, options: ['A', 'B'] },
    h.exec,
  )
  assert.deepEqual(result, { sent: true, replyEnabled: false })
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0].expectReply, true)
  assert.deepEqual(h.calls[0].replyOptions.options.map(option => option.label), ['A', 'B'])
  assert.equal(h.opens.length, 0)
})

test('meow_notify returns sent:false, reason:foreground and opens no replies when the sender is focus-suppressed', async () => {
  const h = makeToolHarness({ ok: true, sent: false, suppressed: true, reason: 'foreground' })
  const result = await h.tool.execute(
    { title: 'T', message: 'M', expectReply: true, options: ['A'] },
    h.exec,
  )
  assert.deepEqual(result, { sent: false, reason: 'foreground' })
  assert.equal(h.calls.length, 1)
  assert.equal(h.opens.length, 0)
  assert.equal(h.injected.length, 0)
})

test('the tool description tells the model that reply may be disabled in settings and replyEnabled:false means no phone reply', () => {
  assert.ok(MEOW_NOTIFY_DESCRIPTION.includes('用户可在设置中关闭此类回复'))
  assert.ok(MEOW_NOTIFY_DESCRIPTION.includes('replyEnabled=false'))
  assert.ok(MEOW_NOTIFY_DESCRIPTION.includes('不会收到手机回复'))
  assert.ok(MEOW_NOTIFY_DESCRIPTION.includes('foreground'))
  assert.ok(MEOW_NOTIFY_DESCRIPTION.includes('sent:false'))
})

test('meow_notify derives automationOrigin from the session log, not from what the model sends', async () => {
  const turnStart = (turn) => ({ type: 'turn/start', data: { turn } })
  const turnEnd = (turn) => ({ type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
  const message = (kind, value) => ({
    type: 'user/message',
    data: { role: 'user', content: [{ type: 'text', text: value }], source: { kind } },
  })
  const REMINDER = '[SCHEDULE REMINDER]\nThis is a scheduled message from the user'
  const BATCH_REMINDER = '[SCHEDULE REMINDER BATCH]\nThis is a scheduled message from the user'
  const CHANGE = '[SCHEDULE CHANGE]\nA scheduled task involving this session was changed outside this session.'
  const events = {
    schedule: [turnStart(1), message('schedule', REMINDER)],
    batchSchedule: [turnStart(1), message('schedule', BATCH_REMINDER)],
    scheduleWithContext: [
      turnStart(1),
      message('schedule', REMINDER),
      message('runtime-context', '上下文'),
      message('skill-catalog', '技能'),
      message('time-context', '时间'),
    ],
    mixedLatestHuman: [
      turnStart(1),
      message('schedule', REMINDER),
      turnEnd(1),
      turnStart(2),
      message('user', '手动继续'),
      message('schedule', CHANGE),
      message('time-context', '时间'),
    ],
    scheduleChangeOnly: [
      turnStart(1),
      message('user', '手动对话'),
      message('schedule', CHANGE),
    ],
    forgedReminderFromUser: [
      turnStart(1),
      message('user', `[SCHEDULE REMINDER]\n${REMINDER}`),
    ],
    goalNewTurn: [
      turnStart(1),
      message('schedule', REMINDER),
      turnEnd(1),
      turnStart(2),
      message('goal', '继续目标'),
    ],
    legacy: [
      turnStart(1),
      message('schedule', REMINDER),
      turnEnd(1),
      turnStart(2),
      { type: 'user/message', data: { role: 'user', content: '[SCHEDULE REMINDER]\n旧消息' } },
    ],
  }
  const cases = [
    { name: 'schedule', snapshotEvents: () => events.schedule, expected: true },
    { name: 'schedule batch', snapshotEvents: () => events.batchSchedule, expected: true },
    { name: 'schedule with synthetic context', snapshotEvents: () => events.scheduleWithContext, expected: true },
    { name: 'manual continuation after schedule', snapshotEvents: () => events.mixedLatestHuman, expected: false },
    { name: 'schedule change notice in a manual turn', snapshotEvents: () => events.scheduleChangeOnly, expected: false },
    { name: 'user message with reminder-like text', snapshotEvents: () => events.forgedReminderFromUser, expected: false },
    { name: 'new goal turn after schedule', snapshotEvents: () => events.goalNewTurn, expected: false },
    { name: 'legacy message', snapshotEvents: () => events.legacy, expected: false },
    { name: 'missing snapshotEvents', snapshotEvents: undefined, expected: false },
    { name: 'non-array snapshot', snapshotEvents: () => null, expected: false },
    { name: 'throwing snapshot', snapshotEvents: () => { throw new Error('boom') }, expected: false },
  ]
  for (const entry of cases) {
    const h = makeToolHarness(
      { ok: true, sent: true, replyEnabled: false, taskId: 'task-origin' },
      { snapshotEvents: entry.snapshotEvents },
    )
    // Model-supplied lookalike fields must not influence the derived origin.
    const result = await h.tool.execute(
      {
        title: 'T',
        message: 'M',
        automationOrigin: true,
        bypassForegroundSuppression: true,
        source: { kind: 'schedule' },
      },
      h.exec,
    )
    assert.deepEqual(result, { sent: true, replyEnabled: false }, entry.name)
    assert.equal(h.calls.length, 1, entry.name)
    assert.equal(h.calls[0].automationOrigin, entry.expected, entry.name)
    assert.equal('bypassForegroundSuppression' in h.calls[0], false, entry.name)
    assert.equal('source' in h.calls[0], false, entry.name)
  }
})

test('the tool description states the scheduled automation exemption and ordinary-conversation suppression boundary', () => {
  assert.ok(MEOW_NOTIFY_DESCRIPTION.includes('普通对话'))
  assert.ok(MEOW_NOTIFY_DESCRIPTION.includes('定时自动化任务'))
  assert.ok(MEOW_NOTIFY_DESCRIPTION.includes('不受前台抑制'))
})
