import test from 'node:test'
import assert from 'node:assert/strict'

import { handleMeowCommand } from '../lib/commands.js'
import { createCommandTestService, openTestReplyTask } from '../lib/test-reply.js'

test('openTestReplyTask injects a /meow test phone reply into the same session and stops polling', () => {
  const opens = []
  const injected = []
  const replies = {
    open(input) {
      opens.push(input)
      return { taskId: input.taskId }
    },
  }
  const agent = { session: { id: 'session-test' } }
  const result = { ok: true, sent: true, replyEnabled: true, taskId: 'test-task-1' }
  const handle = openTestReplyTask({
    agent,
    result,
    replies,
    injectText: (...args) => injected.push(args),
  })
  assert.equal(handle.taskId, 'test-task-1')
  assert.equal(opens.length, 1)
  assert.equal(opens[0].sessionId, 'session-test')
  assert.equal(opens[0].agent, agent)
  assert.equal(opens[0].taskId, 'test-task-1')

  const decision = opens[0].onReply({ text: '手机回复第一行\n第二行' })
  assert.equal(decision, 'stop')
  assert.equal(injected.length, 1)
  assert.equal(injected[0][0], agent)
  assert.ok(injected[0][1].startsWith('【来自 MeoW 的手机回复】'))
  assert.ok(injected[0][1].includes('手机回复第一行\n第二行'))
  assert.deepEqual(injected[0][2], { taskId: 'test-task-1' })
})

test('openTestReplyTask does not open polling without a reply-enabled successful result or a session id', () => {
  const opens = []
  const replies = { open(input) { opens.push(input); return {} } }
  const agent = { session: { id: 'session-test' } }
  for (const result of [
    { ok: false, sent: false, replyEnabled: true, taskId: 't' },
    { ok: true, sent: true, replyEnabled: false, taskId: 't' },
    { ok: true, sent: true, replyEnabled: true },
    { ok: true, sent: true, replyEnabled: true, taskId: '' },
  ]) {
    assert.equal(openTestReplyTask({ agent, result, replies, injectText() {} }), null)
  }
  assert.equal(
    openTestReplyTask({ agent: {}, result: { ok: true, sent: true, replyEnabled: true, taskId: 't' }, replies, injectText() {} }),
    null,
  )
  assert.equal(opens.length, 0)
})

test('/meow test passes the invoking agent to service.sendTest so replies can be opened', async () => {
  const agents = []
  const agent = { session: { id: 'session-cmd-test' } }
  const result = await handleMeowCommand(
    { agent, rawInput: ' test' },
    {
      async sendTest(passedAgent) {
        agents.push(passedAgent)
        return { ok: true, sent: true, replyEnabled: true }
      },
    },
  )
  assert.equal(result.kind, 'success')
  assert.ok(result.text.includes('已发送'))
  assert.ok(result.text.includes('回复'))
  assert.equal(agents.length, 1)
  assert.equal(agents[0], agent)
})

test('the /meow test command path opens reply polling and injects the phone reply after the command returns', async () => {
  const opens = []
  const injected = []
  const replies = {
    open(input) {
      opens.push(input)
      return { taskId: input.taskId }
    },
  }
  const senderOptions = []
  const sendTest = createCommandTestService({
    sender: {
      async sendTest(options) {
        senderOptions.push(options)
        return { ok: true, sent: true, replyEnabled: true, taskId: 'cmd-task-1' }
      },
    },
    replies,
    injectText: (...args) => injected.push(args),
    logger: {},
    sessionTitle: () => '命令会话',
  })
  const agent = {
    id: 'agent-cmd-flow',
    session: { id: 'session-cmd-flow', header: { cwd: '/Users/me/cmdproj' } },
  }
  const commandResult = await handleMeowCommand({ agent, rawInput: ' test' }, { sendTest })
  assert.equal(commandResult.kind, 'success')
  assert.ok(commandResult.text.includes('已发送'))
  assert.ok(commandResult.text.includes('回复'))
  assert.deepEqual(senderOptions, [{
    expectReply: true,
    mode: 'command',
    context: {
      sessionId: 'session-cmd-flow',
      agentId: 'agent-cmd-flow',
      workspacePath: '/Users/me/cmdproj',
      workspaceName: 'cmdproj',
      sessionTitle: '命令会话',
    },
    sessionId: 'session-cmd-flow',
    agentId: 'agent-cmd-flow',
  }])
  assert.equal(opens.length, 1)
  assert.equal(opens[0].sessionId, 'session-cmd-flow')
  assert.equal(opens[0].taskId, 'cmd-task-1')

  const decision = opens[0].onReply({ text: '来自 /meow test 的手机回复' })
  assert.equal(decision, 'stop')
  assert.equal(injected.length, 1)
  assert.equal(injected[0][0], agent)
  assert.ok(injected[0][1].includes('来自 /meow test 的手机回复'))
  assert.deepEqual(injected[0][2], { taskId: 'cmd-task-1' })
})

test('subagent sessions cannot run /meow test or open reply polling, while no-agent delivery behavior stays intact', async () => {
  let sends = 0
  const sendTest = createCommandTestService({
    sender: { async sendTest() { sends++; return { ok: true, sent: true, replyEnabled: true, taskId: 'should-not-send' } } },
    replies: { open() { throw new Error('must not open replies') } },
    injectText() {},
    logger: { warn() {} },
  })
  for (const agent of [
    { id: 'sub', session: { id: 's-sub', header: { origin: 'subagent' } } },
    { id: 'sub2', session: { id: 's-sub2', origin: 'subagent' } },
    { id: 'sub3', origin: 'subagent', session: { id: 's-sub3' } },
  ]) {
    assert.deepEqual(await sendTest(agent), { ok: false, sent: false, replyEnabled: false, reason: 'subagent_unsupported' })
    assert.equal(openTestReplyTask({ agent, result: { ok: true, sent: true, replyEnabled: true, taskId: 't' }, replies: { open() { throw new Error('must not open') } }, injectText() {} }), null)
  }
  assert.equal(sends, 0)
  const noAgent = await sendTest(undefined)
  assert.equal(noAgent.ok, true)
  assert.equal(sends, 1)
})
