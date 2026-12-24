import test from 'node:test'
import assert from 'node:assert/strict'

import { createCompletionService, createPromptHandlers, isSubagent, isSubagentSession, shouldAcceptAgent } from '../lib/hooks.js'

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

async function waitUntil(predicate, timeoutMs = 1500, intervalMs = 2) {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitUntil timed out')
    await sleep(intervalMs)
  }
}

async function settle(promise, timeoutMs = 1500) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('hook settle timed out')), timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function makeAgent(sessionId = 's1', { subagent = false } = {}) {
  return {
    id: `agent-${sessionId}`,
    session: { id: sessionId, header: subagent ? { origin: 'subagent' } : {} },
    status: 'idle',
  }
}

function makeSenderStub() {
  const calls = []
  let impl = null
  let counter = 0
  const sender = {
    calls,
    setImpl(fn) {
      impl = fn
    },
    async notifyPrompt(input) {
      calls.push({ method: 'notifyPrompt', ...input })
      if (impl) return await impl('notifyPrompt', input, calls.length)
      return {
        ok: true,
        sent: true,
        replyEnabled: true,
        taskId: `task-${++counter}`,
        questionId: input.replyOptions?.questionId,
      }
    },
    async notifyCompletion(input) {
      calls.push({ method: 'notifyCompletion', ...input })
      if (impl) return await impl('notifyCompletion', input, calls.length)
      return { ok: true, sent: true, replyEnabled: true, taskId: `task-${++counter}` }
    },
    async notifyTool(input) {
      calls.push({ method: 'notifyTool', ...input })
      if (impl) return await impl('notifyTool', input, calls.length)
      return { ok: true, sent: true, replyEnabled: true, taskId: `task-${++counter}` }
    },
    closeTask(taskId) {
      calls.push({ method: 'closeTask', taskId })
    },
  }
  return sender
}

function makeRepliesStub() {
  const opens = []
  const handles = []
  const stops = []
  const cancels = []
  const bySession = new Map()
  return {
    opens,
    handles,
    stops,
    cancels,
    open(input) {
      const previous = bySession.get(input.sessionId)
      if (previous) previous.stop('replaced')
      const handle = {
        taskId: input.taskId,
        active: true,
        reason: null,
        stop(reason = 'stopped') {
          if (!handle.active) return false
          handle.active = false
          handle.reason = reason
          stops.push({ taskId: handle.taskId, reason })
          return true
        },
      }
      bySession.set(input.sessionId, handle)
      opens.push(input)
      handles.push(handle)
      return handle
    },
    cancelSession(sessionId, reason) {
      cancels.push({ sessionId, reason })
      const handle = bySession.get(sessionId)
      if (!handle) return false
      return handle.stop(reason)
    },
    cancelAll(reason) {
      cancels.push({ sessionId: '*', reason })
      let count = 0
      for (const handle of [...bySession.values()]) if (handle.stop(reason)) count++
      return count
    },
    activeCount() {
      return [...bySession.values()].filter(handle => handle.active).length
    },
  }
}

function makeInjectSpy() {
  const calls = []
  return {
    calls,
    fn(agent, text, meta) {
      calls.push({ agent, text, meta })
    },
  }
}

function makePromptHarness(settingsOverrides = {}, { sessionTitle } = {}) {
  const settings = {
    enabled: true,
    remoteDecisions: false,
    debounceMs: 10,
    ...settingsOverrides,
  }
  const sender = makeSenderStub()
  const replies = makeRepliesStub()
  const inject = makeInjectSpy()
  const logger = { debug() {}, info() {}, warn() {}, error() {} }
  const handlers = createPromptHandlers({
    config: settings,
    getSettings: async () => settings,
    sender,
    replies,
    injectText: inject.fn,
    logger,
    sessionTitle,
  })
  return { settings, sender, replies, inject, handlers }
}

function approvalRequest(agent, controller) {
  return {
    agent,
    toolName: 'bash',
    reason: 'Run a shell command',
    displayReason: { en: 'Run a shell command', zh: '运行 shell 命令' },
    signal: controller.signal,
  }
}

function questionRequest(agent, controller, questions) {
  return { agent, questions, signal: controller.signal }
}

function choice(questionId, selectedOptionIds, text = '') {
  return { questionId, selectedOptionIds, text, notifyOnCompletion: false }
}

test('shouldAcceptAgent accepts root agents and rejects subagent-origin sessions', () => {
  assert.equal(shouldAcceptAgent(makeAgent('s1')), true)
  assert.equal(shouldAcceptAgent(makeAgent('s1', { subagent: true })), false)
  assert.equal(shouldAcceptAgent(undefined), false)
  assert.equal(isSubagentSession({ header: { origin: 'subagent' } }), true)
  assert.equal(isSubagentSession({ origin: 'subagent' }), true)
  assert.equal(isSubagent({ origin: 'subagent' }), true)
  assert.equal(isSubagent({ session: { header: { origin: 'subagent' } } }), true)
  assert.equal(isSubagent(makeAgent('root')), false)
})

test('approval and question requests sourced from a subagent session bypass notifications even when the agent looks like a root', async () => {
  let notifyCalls = 0
  const prompts = createPromptHandlers({
    config: {},
    getSettings: () => Promise.resolve({
      enabled: true,
      remoteDecisions: true,
      replyPolicy: { approval: true, question: true, completion: false, goal: false, tool: false },
    }),
    sender: {
      async notifyPrompt() { notifyCalls++; return { ok: true, sent: true, replyEnabled: false } },
    },
    replies: { open() { throw new Error('must not open replies') } },
    injectText() {},
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  })
  let approvalNext = 0
  const approval = { agent: makeAgent('s1'), session: { header: { origin: 'subagent' } } }
  assert.equal(await prompts.onApproval(approval, async () => { approvalNext++; return 'host-approval' }), 'host-approval')
  let questionNext = 0
  const question = Object.assign(
    { agent: makeAgent('s1'), session: { origin: 'subagent' }, questions: [{ question: 'Q?', options: [{ label: 'A' }] }] },
    { signal: new AbortController().signal },
  )
  assert.deepEqual(await prompts.onQuestion(question, async () => { questionNext++; return { kind: 'host-question' } }), { kind: 'host-question' })
  assert.equal(approvalNext, 1)
  assert.equal(questionNext, 1)
  assert.equal(notifyCalls, 0)
})

// ---------------------------------------------------------------------------
// approval/request
// ---------------------------------------------------------------------------

test('remoteDecisions=false returns the host answer before debounce without notifying or rewriting signal', async () => {
  const h = makePromptHarness({ remoteDecisions: false, debounceMs: 30 })
  const controller = new AbortController()
  const original = controller.signal
  const req = approvalRequest(makeAgent(), controller)
  const result = await h.handlers.onApproval(req, () => Promise.resolve('allowed-once'))
  assert.equal(result, 'allowed-once')
  assert.equal(req.signal, original)
  await sleep(50)
  assert.equal(h.sender.calls.length, 0)
  assert.equal(h.replies.opens.length, 0)
})

test('remoteDecisions=false observes a still-pending approval as reminder-only, opens no replies, and never decides', async () => {
  const h = makePromptHarness({ remoteDecisions: false, debounceMs: 10 })
  const controller = new AbortController()
  const original = controller.signal
  const req = approvalRequest(makeAgent('s1'), controller)
  const host = deferred()
  let nextCalls = 0
  const promise = h.handlers.onApproval(req, () => {
    nextCalls++
    return host.promise
  })
  await waitUntil(() => h.sender.calls.length === 1)
  assert.equal(nextCalls, 1)
  const notification = h.sender.calls[0]
  assert.equal(notification.method, 'notifyPrompt')
  assert.equal(notification.kind, 'approval')
  assert.ok(notification.message.includes('电脑端'))
  assert.ok(!notification.message.includes('手机回复'))
  assert.ok(!notification.message.includes('请选择'))
  assert.equal(notification.expectReply, false)
  assert.equal(notification.replyOptions, undefined)
  assert.ok(notification.title.includes('bash'))
  await sleep(10)
  assert.equal(h.replies.opens.length, 0)
  assert.equal(h.inject.calls.length, 0)
  assert.equal(req.signal, original)

  host.resolve('allowed-once')
  assert.equal(await settle(promise), 'allowed-once')
  assert.equal(h.replies.opens.length, 0)
  assert.equal(h.inject.calls.length, 0)
})

test('remoteDecisions=false does not notify when the request is aborted during debounce', async () => {
  const h = makePromptHarness({ remoteDecisions: false, debounceMs: 30 })
  const controller = new AbortController()
  const host = deferred()
  const promise = h.handlers.onApproval(approvalRequest(makeAgent(), controller), () => host.promise)
  controller.abort()
  host.resolve('cancelled')
  assert.equal(await settle(promise), 'cancelled')
  await sleep(50)
  assert.equal(h.sender.calls.length, 0)
})

test('remoteDecisions=false sender failures never alter the host result', async () => {
  const h = makePromptHarness({ remoteDecisions: false, debounceMs: 10 })
  const host = deferred()
  h.sender.setImpl(async () => ({ ok: false, sent: false, reason: 'network' }))
  const promise = h.handlers.onApproval(approvalRequest(makeAgent(), new AbortController()), () => host.promise)
  await waitUntil(() => h.sender.calls.length === 1)
  await sleep(10)
  assert.equal(h.replies.opens.length, 0)
  host.resolve('rejected')
  assert.equal(await settle(promise), 'rejected')
})

test('a slow reminder never blocks the host answer, is aborted when the host settles, and has no reply task to close', async () => {
  const h = makePromptHarness({ remoteDecisions: false, debounceMs: 10 })
  const host = deferred()
  const senderDeferred = deferred()
  h.sender.setImpl(async (_method, input) => {
    assert.ok(input.signal instanceof AbortSignal)
    return await senderDeferred.promise
  })
  const promise = h.handlers.onApproval(approvalRequest(makeAgent(), new AbortController()), () => host.promise)
  await waitUntil(() => h.sender.calls.length === 1)
  const signal = h.sender.calls[0].signal
  host.resolve('allowed-once')
  assert.equal(await settle(promise), 'allowed-once')
  assert.equal(signal.aborted, true)
  senderDeferred.resolve({ ok: true, sent: true, replyEnabled: true, taskId: 'task-late' })
  await sleep(10)
  assert.equal(h.replies.opens.length, 0)
  assert.equal(h.sender.calls.some(call => call.method === 'closeTask'), false)
})

test('remoteDecisions=true with approval/question reply rules off observes only and never decides or opens replies', async () => {
  const approval = makePromptHarness({
    remoteDecisions: true, replyPolicy: { approval: false, question: true }, debounceMs: 10,
  })
  const approvalHost = deferred()
  const approvalPromise = approval.handlers.onApproval(
    approvalRequest(makeAgent(), new AbortController()),
    () => approvalHost.promise,
  )
  await waitUntil(() => approval.sender.calls.length === 1)
  assert.equal(approval.sender.calls[0].expectReply, false)
  assert.ok(approval.sender.calls[0].message.includes('电脑端'))
  assert.equal(approval.replies.opens.length, 0)
  approvalHost.resolve('allowed-once')
  assert.equal(await settle(approvalPromise), 'allowed-once')
  assert.equal(approval.replies.opens.length, 0)

  const question = makePromptHarness({
    remoteDecisions: true, replyPolicy: { approval: true, question: false }, debounceMs: 10,
  })
  const questionHost = deferred()
  const questionPromise = question.handlers.onQuestion(
    questionRequest(makeAgent(), new AbortController(), [{ id: 'q0', question: 'Q?' }]),
    () => questionHost.promise,
  )
  await waitUntil(() => question.sender.calls.length === 1)
  assert.equal(question.sender.calls[0].expectReply, false)
  assert.equal(question.sender.calls[0].replyOptions, undefined)
  assert.ok(question.sender.calls[0].message.includes('电脑端'))
  assert.equal(question.replies.opens.length, 0)
  questionHost.resolve({ answers: [] })
  assert.deepEqual(await settle(questionPromise), { answers: [] })
  assert.equal(question.replies.opens.length, 0)
})

test('remoteDecisions=true returns the host answer without waiting for a blocked notification', async () => {
  const h = makePromptHarness({ remoteDecisions: true, debounceMs: 10 })
  const host = deferred()
  const senderDeferred = deferred()
  h.sender.setImpl(async (_method, input) => {
    assert.ok(input.signal instanceof AbortSignal)
    return await senderDeferred.promise
  })
  const promise = h.handlers.onApproval(approvalRequest(makeAgent(), new AbortController()), () => host.promise)
  await waitUntil(() => h.sender.calls.length === 1)
  const signal = h.sender.calls[0].signal
  host.resolve('rejected')
  assert.equal(await settle(promise), 'rejected')
  assert.equal(signal.aborted, true)
  senderDeferred.resolve({ ok: true, sent: true, replyEnabled: true, taskId: 'task-late-2' })
  await sleep(10)
  assert.equal(h.replies.opens.length, 0)
})

test('user questions also return the host answer while their first notification is still blocked', async () => {
  const h = makePromptHarness({ remoteDecisions: true, debounceMs: 10 })
  const host = deferred()
  const senderDeferred = deferred()
  h.sender.setImpl(async () => await senderDeferred.promise)
  const hostAnswer = { answers: [{ id: 'q0', selected: [], custom: 'desktop' }] }
  const promise = h.handlers.onQuestion(
    questionRequest(makeAgent(), new AbortController(), [{ id: 'q0', question: 'Q?' }]),
    () => host.promise,
  )
  await waitUntil(() => h.sender.calls.length === 1)
  const signal = h.sender.calls[0].signal
  host.resolve(hostAnswer)
  assert.deepEqual(await settle(promise), hostAnswer)
  assert.equal(signal.aborted, true)
  senderDeferred.resolve({ ok: true, sent: true, replyEnabled: true, taskId: 'task-late-3' })
  await sleep(10)
  assert.equal(h.replies.opens.length, 0)
})

test('remoteDecisions=true phone allow and legacy explicit reject choices decide the approval and abort the host wait', async () => {
  for (const [optionId, expected] of [['allow', 'allowed-once'], ['reject', 'rejected']]) {
    const h = makePromptHarness({ remoteDecisions: true, debounceMs: 10 })
    const controller = new AbortController()
    const original = controller.signal
    const req = approvalRequest(makeAgent(), controller)
    const host = deferred()
    const promise = h.handlers.onApproval(req, () => host.promise)
    await waitUntil(() => h.replies.opens.length === 1)
    assert.notEqual(req.signal, original)
    assert.equal(req.signal.aborted, false)
    const notification = h.sender.calls[0]
    assert.deepEqual(notification.replyOptions.options.map(option => option.id), ['allow'])
    assert.deepEqual(notification.replyOptions.options.map(option => option.label), ['允许一次'])
    const open = h.replies.opens[0]
    assert.equal(open.questionId, notification.replyOptions.questionId)
    const decision = await open.onReply({ text: '', choice: choice(open.questionId, [optionId]) })
    assert.equal(decision, 'stop')
    assert.equal(await settle(promise), expected)
    assert.equal(req.signal.aborted, true)
    assert.equal(h.replies.handles[0].active, false)
    // A late host answer is swallowed after the phone result.
    host.resolve('cancelled')
    await sleep(5)
  }
})

test('remoteDecisions=true approval ignores allow+reject selected together and later accepts one valid choice', async () => {
  const h = makePromptHarness({ remoteDecisions: true, debounceMs: 10 })
  const controller = new AbortController()
  const req = approvalRequest(makeAgent(), controller)
  const host = deferred()
  const promise = h.handlers.onApproval(req, () => host.promise)
  await waitUntil(() => h.replies.opens.length === 1)
  const open = h.replies.opens[0]
  assert.ok(h.sender.calls[0].message.includes('请勾选“允许一次”并发送'))
  assert.ok(h.sender.calls[0].message.includes('不勾选时，在输入框回复“拒绝”并发送即为拒绝'))
  assert.ok(h.sender.calls[0].message.includes('只回复其他文字仅作补充'))

  const invalid = await open.onReply({
    text: '',
    choice: choice(open.questionId, ['allow', 'reject']),
  })
  assert.equal(invalid, 'continue')
  assert.equal(req.signal.aborted, false)
  assert.equal(h.replies.handles[0].active, true)
  assert.equal(h.inject.calls.length, 0)
  let settled = false
  promise.then(() => { settled = true }, () => { settled = true })
  await sleep(20)
  assert.equal(settled, false, 'selecting both approval options must not resolve the phone')

  const valid = await open.onReply({
    text: '',
    choice: choice(open.questionId, ['allow']),
  })
  assert.equal(valid, 'stop')
  assert.equal(await settle(promise), 'allowed-once')
  assert.equal(req.signal.aborted, true)
  assert.equal(h.replies.handles[0].active, false)
  host.resolve('rejected')
})

test('remoteDecisions=true approval accepts exact refusal text with no selected option and does not inject it', async () => {
  for (const text of ['拒绝', '  REJECT.  ', 'Deny！']) {
    const h = makePromptHarness({ remoteDecisions: true, debounceMs: 10 })
    const controller = new AbortController()
    const req = approvalRequest(makeAgent(), controller)
    const host = deferred()
    const promise = h.handlers.onApproval(req, () => host.promise)
    await waitUntil(() => h.replies.opens.length === 1)
    const open = h.replies.opens[0]
    const decision = await open.onReply({
      text: '',
      choice: choice(open.questionId, [], text),
    })
    assert.equal(decision, 'stop', text)
    assert.equal(await settle(promise), 'rejected', text)
    assert.equal(req.signal.aborted, true, text)
    assert.equal(h.replies.handles[0].active, false, text)
    assert.equal(h.inject.calls.length, 0, text)
    host.resolve('allowed-once')
    await sleep(5)
  }
})

test('remoteDecisions=true approval keeps other no-selection text as a supplement and accepts a later allow with a note', async () => {
  const h = makePromptHarness({ remoteDecisions: true, debounceMs: 10 })
  const controller = new AbortController()
  const req = approvalRequest(makeAgent(), controller)
  const host = deferred()
  const promise = h.handlers.onApproval(req, () => host.promise)
  await waitUntil(() => h.replies.opens.length === 1)
  const open = h.replies.opens[0]
  const supplement = await open.onReply({
    text: '',
    choice: choice(open.questionId, [], '其他说明'),
  })
  assert.equal(supplement, 'continue')
  assert.equal(h.inject.calls.length, 1)
  assert.ok(h.inject.calls[0].text.includes('其他说明'))
  assert.equal(req.signal.aborted, false)
  assert.equal(h.replies.handles[0].active, true)
  let settled = false
  promise.then(() => { settled = true }, () => { settled = true })
  await sleep(20)
  assert.equal(settled, false)

  const allowed = await open.onReply({
    text: '',
    choice: choice(open.questionId, ['allow'], '请继续'),
  })
  assert.equal(allowed, 'stop')
  assert.equal(await settle(promise), 'allowed-once')
  assert.equal(req.signal.aborted, true)
  assert.equal(h.replies.handles[0].active, false)
  assert.equal(h.inject.calls.length, 2)
  assert.ok(h.inject.calls[1].text.includes('所选：允许一次'))
  assert.ok(h.inject.calls[1].text.includes('请继续'))
})

test('a plain text refusal without an agent_choice stays a supplement and keeps waiting', async () => {
  const h = makePromptHarness({ remoteDecisions: true, debounceMs: 10 })
  const controller = new AbortController()
  const req = approvalRequest(makeAgent(), controller)
  const host = deferred()
  const promise = h.handlers.onApproval(req, () => host.promise)
  await waitUntil(() => h.replies.opens.length === 1)
  const open = h.replies.opens[0]
  const decision = await open.onReply({ text: '拒绝' })
  assert.equal(decision, 'continue')
  assert.equal(h.inject.calls.length, 1)
  assert.ok(h.inject.calls[0].text.includes('拒绝'))
  assert.equal(req.signal.aborted, false)
  assert.equal(h.replies.handles[0].active, true)
  host.resolve('allowed-once')
  assert.equal(await settle(promise), 'allowed-once')
})

test('remoteDecisions=true free text is injected but never authorizes; a later explicit choice does', async () => {
  const h = makePromptHarness({ remoteDecisions: true, debounceMs: 10 })
  const controller = new AbortController()
  const req = approvalRequest(makeAgent(), controller)
  const host = deferred()
  const promise = h.handlers.onApproval(req, () => host.promise)
  await waitUntil(() => h.replies.opens.length === 1)
  const open = h.replies.opens[0]
  const first = await open.onReply({ text: '我只是说一声' })
  assert.equal(first, 'continue')
  assert.equal(h.inject.calls.length, 1)
  assert.ok(h.inject.calls[0].text.includes('我只是说一声'))
  assert.equal(req.signal.aborted, false)
  let settled = false
  promise.then(() => { settled = true }, () => { settled = true })
  await sleep(20)
  assert.equal(settled, false)
  const second = await open.onReply({ text: '', choice: choice(open.questionId, ['allow']) })
  assert.equal(second, 'stop')
  assert.equal(await settle(promise), 'allowed-once')
  assert.equal(h.replies.opens.length, 1)
  assert.equal(h.sender.calls.length, 1)
  assert.equal(h.inject.calls.length, 1)
})

test('remoteDecisions=true injects the note and selected label when a choice carries text', async () => {
  const h = makePromptHarness({ remoteDecisions: true, debounceMs: 10 })
  const host = deferred()
  const promise = h.handlers.onApproval(approvalRequest(makeAgent(), new AbortController()), () => host.promise)
  await waitUntil(() => h.replies.opens.length === 1)
  const open = h.replies.opens[0]
  await open.onReply({
    text: '',
    choice: choice(open.questionId, ['reject'], '请先解释再执行'),
  })
  assert.equal(await settle(promise), 'rejected')
  assert.equal(h.inject.calls.length, 1)
  assert.ok(h.inject.calls[0].text.includes('所选：拒绝'))
  assert.ok(h.inject.calls[0].text.includes('请先解释再执行'))
  host.resolve('allowed-once')
})

test('remoteDecisions=true returns the host result when the desktop answers first and drops late phone replies', async () => {
  const h = makePromptHarness({ remoteDecisions: true, debounceMs: 10 })
  const host = deferred()
  const promise = h.handlers.onApproval(approvalRequest(makeAgent(), new AbortController()), () => host.promise)
  await waitUntil(() => h.replies.opens.length === 1)
  const open = h.replies.opens[0]
  host.resolve('allowed-once')
  assert.equal(await settle(promise), 'allowed-once')
  assert.equal(h.replies.handles[0].active, false)
  assert.equal(h.replies.handles[0].reason, 'host-settled')
  const late = await open.onReply({ text: '', choice: choice(open.questionId, ['reject']) })
  assert.equal(late, 'stop')
  assert.equal(h.inject.calls.length, 0)
})

test('remoteDecisions=true propagates a host rejection when the desktop answers first', async () => {
  const h = makePromptHarness({ remoteDecisions: true, debounceMs: 10 })
  const host = deferred()
  const promise = h.handlers.onApproval(approvalRequest(makeAgent(), new AbortController()), () => host.promise)
  await waitUntil(() => h.replies.opens.length === 1)
  const error = new Error('host rejected the request')
  host.reject(error)
  await assert.rejects(settle(promise), thrown => thrown === error)
  assert.equal(h.replies.handles[0].active, false)
})

test('remoteDecisions=true does not notify if the host answers during debounce, and send failures preserve host flow', async () => {
  const h = makePromptHarness({ remoteDecisions: true, debounceMs: 30 })
  const controller = new AbortController()
  const req = approvalRequest(makeAgent(), controller)
  const result = await h.handlers.onApproval(req, () => Promise.resolve('rejected'))
  assert.equal(result, 'rejected')
  await sleep(50)
  assert.equal(h.sender.calls.length, 0)
  assert.notEqual(req.signal, controller.signal)

  const h2 = makePromptHarness({ remoteDecisions: true, debounceMs: 10 })
  h2.sender.setImpl(async () => ({ ok: false, sent: false, reason: 'network' }))
  const host = deferred()
  const promise = h2.handlers.onApproval(approvalRequest(makeAgent(), new AbortController()), () => host.promise)
  await waitUntil(() => h2.sender.calls.length === 1)
  await sleep(10)
  assert.equal(h2.replies.opens.length, 0)
  host.resolve('allowed-once')
  assert.equal(await settle(promise), 'allowed-once')
})

// ---------------------------------------------------------------------------
// user-questions/request
// ---------------------------------------------------------------------------

function multiQuestions() {
  return [
    { id: 'q0', question: '单选问题', header: '选择', options: [{ label: 'A' }, { label: 'B' }] },
    { id: 'q1', question: '多选问题', multiSelect: true, options: [{ label: 'X' }, { label: 'Y' }] },
    { id: 'q2', question: '自由问题' },
  ]
}

test('remoteDecisions=false observes a user question as reminder-only, opens no replies, and returns the host answer', async () => {
  const h = makePromptHarness({ remoteDecisions: false, debounceMs: 10 })
  const questions = [{ id: 'q0', question: '在哪里继续？' }]
  const controller = new AbortController()
  const original = controller.signal
  const req = questionRequest(makeAgent(), controller, questions)
  const host = deferred()
  const promise = h.handlers.onQuestion(req, () => host.promise)
  await waitUntil(() => h.sender.calls.length === 1)
  const notification = h.sender.calls[0]
  assert.equal(notification.method, 'notifyPrompt')
  assert.ok(notification.message.includes('在哪里继续？'))
  assert.ok(notification.message.includes('电脑端'))
  assert.ok(!notification.message.includes('手机回复'))
  assert.equal(notification.expectReply, false)
  assert.equal(notification.replyOptions, undefined)
  await sleep(10)
  assert.equal(h.replies.opens.length, 0)
  assert.equal(req.signal, original)
  host.resolve({ answers: [{ id: 'q0', selected: [], custom: '电脑端' }] })
  assert.deepEqual(await settle(promise), { answers: [{ id: 'q0', selected: [], custom: '电脑端' }] })
  assert.equal(h.replies.opens.length, 0)
  assert.equal(h.inject.calls.length, 0)
})

test('remoteDecisions=true asks multiple questions in order and answers only after all are collected', async () => {
  const h = makePromptHarness({ remoteDecisions: true, debounceMs: 10 })
  const controller = new AbortController()
  const req = questionRequest(makeAgent('s2'), controller, multiQuestions())
  const host = deferred()
  const promise = h.handlers.onQuestion(req, () => host.promise)
  await waitUntil(() => h.replies.opens.length === 1)
  assert.equal(h.sender.calls.length, 1)
  const firstCall = h.sender.calls[0]
  assert.ok(firstCall.message.includes('单选问题'))
  assert.ok(firstCall.message.includes('请只选择一个选项（多选无效）'))
  assert.ok(firstCall.title.includes('1/3'))
  assert.deepEqual(firstCall.replyOptions.options.map(option => option.label), ['A', 'B'])
  assert.equal(firstCall.replyOptions.questionId, 'q0')
  const first = h.replies.opens[0]
  assert.equal(first.questionId, 'q0')

  // Single select + custom text keeps no selected labels.
  const d1 = await first.onReply({
    text: '',
    choice: choice('q0', ['o0'], '自定义改写'),
  })
  assert.equal(d1, 'stop')
  assert.equal(h.sender.calls.length, 2)
  assert.equal(h.replies.opens.length, 2)
  assert.ok(h.sender.calls[1].message.includes('多选问题'))
  assert.ok(h.sender.calls[1].message.includes('可选择多个选项'))
  assert.ok(h.sender.calls[1].title.includes('2/3'))
  assert.equal(h.sender.calls[1].replyOptions.questionId, 'q1')
  assert.equal(h.replies.handles[0].active, false)
  const second = h.replies.opens[1]
  assert.equal(second.questionId, 'q1')

  const d2 = await second.onReply({
    text: '',
    choice: choice('q1', ['o0', 'o1'], '补充说明'),
  })
  assert.equal(d2, 'stop')
  assert.equal(h.sender.calls.length, 3)
  assert.equal(h.replies.opens.length, 3)
  assert.ok(h.sender.calls[2].message.includes('自由问题'))
  assert.ok(h.sender.calls[2].message.includes('请直接回复文字作答。'))
  assert.ok(h.sender.calls[2].title.includes('3/3'))
  assert.equal(h.sender.calls[2].replyOptions, undefined)
  const third = h.replies.opens[2]
  assert.equal(third.questionId, 'q2')

  let settledEarly = false
  promise.then(() => { settledEarly = true }, () => { settledEarly = true })
  await sleep(15)
  assert.equal(settledEarly, false)

  const d3 = await third.onReply({ text: '手机自由文本' })
  assert.equal(d3, 'stop')
  const result = await settle(promise)
  assert.deepEqual(result, {
    answers: [
      { id: 'q0', selected: [], custom: '自定义改写' },
      { id: 'q1', selected: ['X', 'Y'], custom: '补充说明' },
      { id: 'q2', selected: [], custom: '手机自由文本' },
    ],
  })
  assert.equal(req.signal.aborted, true)
  assert.ok(h.replies.handles.every(handle => handle.active === false))
  host.resolve({ answers: [{ id: 'late-host', selected: [], custom: 'late' }] })
  await sleep(5)
  assert.equal(h.inject.calls.length, 0)
})

test('remoteDecisions=true ignores a choice for another question id and keeps waiting', async () => {
  const h = makePromptHarness({ remoteDecisions: true, debounceMs: 10 })
  const questions = [{ id: 'q0', question: '单选题', options: [{ label: 'A' }, { label: 'B' }] }]
  const host = deferred()
  const promise = h.handlers.onQuestion(questionRequest(makeAgent(), new AbortController(), questions), () => host.promise)
  await waitUntil(() => h.replies.opens.length === 1)
  const open = h.replies.opens[0]
  const ignored = await open.onReply({ text: '', choice: choice('other-q', ['o0']) })
  assert.equal(ignored, 'continue')
  const stillWaiting = await Promise.race([promise.then(() => false), sleep(15).then(() => true)])
  assert.equal(stillWaiting, true)
  const answered = await open.onReply({ text: '', choice: choice('q0', ['o1']) })
  assert.equal(answered, 'stop')
  assert.deepEqual(await settle(promise), { answers: [{ id: 'q0', selected: ['B'] }] })
  host.resolve({ answers: [] })
})

test('remoteDecisions=true returns the host answer when the desktop answers mid-way and stops further questions', async () => {
  const h = makePromptHarness({ remoteDecisions: true, debounceMs: 10 })
  const host = deferred()
  const promise = h.handlers.onQuestion(
    questionRequest(makeAgent(), new AbortController(), multiQuestions()),
    () => host.promise,
  )
  await waitUntil(() => h.replies.opens.length === 1)
  await h.replies.opens[0].onReply({ text: '', choice: choice('q0', ['o0']) })
  assert.equal(h.replies.opens.length, 2)
  const hostAnswer = { answers: [{ id: 'q0', selected: ['A'] }] }
  host.resolve(hostAnswer)
  assert.deepEqual(await settle(promise), hostAnswer)
  assert.equal(h.replies.handles[1].active, false)
  const late = await h.replies.opens[1].onReply({ text: '迟到回答' })
  assert.equal(late, 'stop')
  assert.equal(h.sender.calls.length, 2)
})

test('remoteDecisions=true stops reply polling when the request signal aborts', async () => {
  const h = makePromptHarness({ remoteDecisions: true, debounceMs: 10 })
  const controller = new AbortController()
  const host = deferred()
  const promise = h.handlers.onQuestion(
    questionRequest(makeAgent(), controller, multiQuestions()),
    () => host.promise,
  )
  await waitUntil(() => h.replies.opens.length === 1)
  const open = h.replies.opens[0]
  controller.abort()
  await sleep(5)
  assert.equal(h.replies.handles[0].active, false)
  host.resolve({ answers: [{ id: 'host', selected: [], custom: 'host' }] })
  const result = await settle(promise)
  assert.deepEqual(result, { answers: [{ id: 'host', selected: [], custom: 'host' }] })
})

test('remoteDecisions=true falls back to the host when the notification cannot enable replies', async () => {
  const h = makePromptHarness({ remoteDecisions: true, debounceMs: 10 })
  h.sender.setImpl(async () => ({ ok: true, sent: true, replyEnabled: false, taskId: 't-no-reply' }))
  const host = deferred()
  const promise = h.handlers.onQuestion(
    questionRequest(makeAgent(), new AbortController(), [{ id: 'q0', question: 'Q?' }]),
    () => host.promise,
  )
  await waitUntil(() => h.sender.calls.length === 1)
  await sleep(10)
  assert.equal(h.replies.opens.length, 0)
  host.resolve({ answers: [{ id: 'q0', selected: [], custom: 'host' }] })
  assert.deepEqual(await settle(promise), { answers: [{ id: 'q0', selected: [], custom: 'host' }] })
})

test('remoteDecisions=true approval falls back to the host when the sender downgrades reply capability', async () => {
  const h = makePromptHarness({ remoteDecisions: true, debounceMs: 10 })
  h.sender.setImpl(async () => ({ ok: true, sent: true, replyEnabled: false, taskId: 't-approval-no-reply' }))
  const host = deferred()
  const promise = h.handlers.onApproval(
    approvalRequest(makeAgent(), new AbortController()),
    () => host.promise,
  )
  await waitUntil(() => h.sender.calls.length === 1)
  assert.equal(h.sender.calls[0].expectReply, true)
  let settled = false
  promise.then(() => { settled = true }, () => { settled = true })
  await sleep(20)
  assert.equal(settled, false, 'approval must wait for the host, not an impossible phone reply')
  assert.equal(h.replies.opens.length, 0)
  assert.equal(h.replies.handles.length, 0)
  host.resolve('rejected')
  assert.equal(await settle(promise), 'rejected')
  assert.equal(h.replies.opens.length, 0)
  assert.equal(h.replies.handles.length, 0)
})

test('suppressed approval and question notifications leave the host waiting without replies or closeTask', async () => {
  const approval = makePromptHarness({ remoteDecisions: true, debounceMs: 10 })
  approval.sender.setImpl(async () => ({ ok: true, sent: false, suppressed: true, reason: 'foreground' }))
  const approvalHost = deferred()
  const approvalPromise = approval.handlers.onApproval(
    approvalRequest(makeAgent(), new AbortController()),
    () => approvalHost.promise,
  )
  await waitUntil(() => approval.sender.calls.length === 1)
  let approvalSettled = false
  approvalPromise.then(() => { approvalSettled = true }, () => { approvalSettled = true })
  await sleep(20)
  assert.equal(approvalSettled, false)
  assert.equal(approval.replies.opens.length, 0)
  assert.equal(approval.sender.calls.some(call => call.method === 'closeTask'), false)
  approvalHost.resolve('allowed-once')
  assert.equal(await settle(approvalPromise), 'allowed-once')
  assert.equal(approval.replies.opens.length, 0)
  assert.equal(approval.sender.calls.some(call => call.method === 'closeTask'), false)

  const question = makePromptHarness({ remoteDecisions: true, debounceMs: 10 })
  question.sender.setImpl(async () => ({ ok: true, sent: false, suppressed: true, reason: 'foreground' }))
  const questionHost = deferred()
  const questionPromise = question.handlers.onQuestion(
    questionRequest(makeAgent(), new AbortController(), [{ id: 'q0', question: 'Q?' }]),
    () => questionHost.promise,
  )
  await waitUntil(() => question.sender.calls.length === 1)
  let questionSettled = false
  questionPromise.then(() => { questionSettled = true }, () => { questionSettled = true })
  await sleep(20)
  assert.equal(questionSettled, false)
  assert.equal(question.replies.opens.length, 0)
  assert.equal(question.sender.calls.some(call => call.method === 'closeTask'), false)
  questionHost.resolve({ answers: [] })
  assert.deepEqual(await settle(questionPromise), { answers: [] })
  assert.equal(question.replies.opens.length, 0)
  assert.equal(question.sender.calls.some(call => call.method === 'closeTask'), false)
})

test('remoteDecisions=true questions do not notify when the host wins during debounce', async () => {
  const h = makePromptHarness({ remoteDecisions: true, debounceMs: 30 })
  const hostAnswer = { answers: [{ id: 'q0', selected: [], custom: 'host' }] }
  const result = await h.handlers.onQuestion(
    questionRequest(makeAgent(), new AbortController(), [{ id: 'q0', question: 'Q?' }]),
    () => Promise.resolve(hostAnswer),
  )
  assert.deepEqual(result, hostAnswer)
  await sleep(50)
  assert.equal(h.sender.calls.length, 0)
})

// ---------------------------------------------------------------------------
// completion / goal / user messages
// ---------------------------------------------------------------------------

function makeCompletionHarness({ settings = {}, now = 1_000_000, completionDedupeMs = 60_000, sessionTitle } = {}) {
  let currentNow = now
  let threshold = {
    enabled: true,
    remoteDecisions: false,
    completionMinDurationSec: 600,
    ...settings,
  }
  const sender = makeSenderStub()
  const replies = makeRepliesStub()
  const inject = makeInjectSpy()
  const agents = { s1: makeAgent('s1') }
  const ownIds = new Set()
  const service = createCompletionService({
    config: threshold,
    getSettings: async () => threshold,
    sender,
    replies,
    injectText: inject.fn,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    now: () => currentNow,
    getAgent: (sessionId) => agents[sessionId],
    isOwnMessage: (id) => ownIds.has(id),
    sessionTitle,
    completionDedupeMs,
  })
  return {
    service,
    sender,
    replies,
    inject,
    agents,
    ownIds,
    settings: threshold,
    get now() { return currentNow },
    setNow(value) { currentNow = value },
    advance(ms) { currentNow += ms },
  }
}

function makeSession(id = 's1', { subagent = false, snapshot = [] } = {}) {
  return {
    id,
    header: subagent ? { origin: 'subagent' } : {},
    snapshotEvents: () => snapshot,
  }
}

function turnEvent(type, data, time) {
  return { type, seq: 1, time, data }
}

test('turn/end completed after the minimum duration sends a reminder without reply invitation or polling by default', async () => {
  const h = makeCompletionHarness()
  const session = makeSession()
  const agent = h.agents.s1
  await h.service.onSessionEvent(session, turnEvent('turn/start', { turn: 1 }, h.now))
  h.advance(600_000)
  await h.service.onSessionEvent(session, turnEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }, h.now))
  assert.equal(h.sender.calls.length, 1)
  const call = h.sender.calls[0]
  assert.equal(call.method, 'notifyCompletion')
  assert.equal(call.sessionId, 's1')
  assert.ok(call.title.includes('完成'))
  assert.ok(call.message.includes('10 分钟'))
  assert.equal(call.expectReply, false)
  assert.ok(!call.message.includes('回复此通知'))
  assert.equal(h.replies.opens.length, 0)
  assert.equal(h.inject.calls.length, 0)
})

test('turn/end completion allows phone reply with an invitation only when the completion policy is on', async () => {
  const h = makeCompletionHarness({ settings: { replyPolicy: { completion: true } } })
  const session = makeSession()
  const agent = h.agents.s1
  await h.service.onSessionEvent(session, turnEvent('turn/start', { turn: 1 }, h.now))
  h.advance(600_000)
  await h.service.onSessionEvent(session, turnEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }, h.now))
  assert.equal(h.sender.calls.length, 1)
  const call = h.sender.calls[0]
  assert.equal(call.method, 'notifyCompletion')
  assert.equal(call.expectReply, true)
  assert.ok(call.message.includes('本轮任务已完成'))
  assert.ok(call.message.includes('回复此通知可继续与该会话对话。'))
  assert.equal(h.replies.opens.length, 1)
  assert.equal(h.replies.opens[0].sessionId, 's1')
  assert.equal(h.replies.opens[0].taskId, 'task-1')

  const decision = await h.replies.opens[0].onReply({ text: '手机继续回复\n第二行' })
  assert.equal(decision, 'stop')
  assert.equal(h.inject.calls.length, 1)
  assert.ok(h.inject.calls[0].text.startsWith('【来自 MeoW 的手机回复】'))
  assert.ok(h.inject.calls[0].text.includes('手机继续回复\n第二行'))
  assert.equal(h.inject.calls[0].agent, agent)
})

test('turn/end is ignored when shorter than the threshold, non-completed, or no start is known', async () => {
  const h = makeCompletionHarness()
  const session = makeSession()
  await h.service.onSessionEvent(session, turnEvent('turn/start', { turn: 1 }, h.now))
  h.advance(599_999)
  await h.service.onSessionEvent(session, turnEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }, h.now))
  assert.equal(h.sender.calls.length, 0)

  for (const reason of [{ kind: 'error', error: {} }, { kind: 'aborted', reason: { kind: 'user' } }]) {
    await h.service.onSessionEvent(session, turnEvent('turn/start', { turn: 2 }, h.now))
    h.advance(700_000)
    await h.service.onSessionEvent(session, turnEvent('turn/end', { turn: 2, reason }, h.now))
    assert.equal(h.sender.calls.length, 0)
  }

  await h.service.onSessionEvent(session, turnEvent('turn/end', { turn: 3, reason: { kind: 'completed' } }, h.now))
  assert.equal(h.sender.calls.length, 0)
})

test('turn/end falls back to scanning snapshotEvents for the latest turn/start', async () => {
  const h = makeCompletionHarness({ now: 1_700_000 })
  const session = makeSession('s1', {
    snapshot: [
      { type: 'turn/start', time: 1_000_000, data: { turn: 1 } },
      { type: 'user/message', time: 1_000_100, data: {} },
      { type: 'turn/end', time: 1_300_000, data: {} },
      { type: 'turn/start', time: 1_100_000, data: { turn: 1 } },
    ],
  })
  await h.service.onSessionEvent(session, turnEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }, h.now))
  assert.equal(h.sender.calls.length, 1)

  const h2 = makeCompletionHarness({ now: 1_700_000 })
  await h2.service.onSessionEvent(
    makeSession('s1', { snapshot: [{ type: 'user/message', time: 1_000_000, data: {} }] }),
    turnEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }, h2.now),
  )
  assert.equal(h2.sender.calls.length, 0)
})

test('completion notifications skip subagent sessions', async () => {
  const h = makeCompletionHarness()
  const session = makeSession('s1', { subagent: true })
  await h.service.onSessionEvent(session, turnEvent('turn/start', { turn: 1 }, h.now))
  h.advance(700_000)
  await h.service.onSessionEvent(session, turnEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }, h.now))
  assert.equal(h.sender.calls.length, 0)

  const h2 = makeCompletionHarness()
  const originSession = { id: 's2', origin: 'subagent', snapshotEvents: () => [] }
  await h2.service.onSessionEvent(originSession, turnEvent('turn/start', { turn: 1 }, h2.now))
  h2.advance(700_000)
  await h2.service.onSessionEvent(originSession, turnEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }, h2.now))
  assert.equal(h2.sender.calls.length, 0)

  const h3 = makeCompletionHarness()
  await h3.service.onGoalChanged({ agent: makeAgent('s1', { subagent: true }), change: { operation: 'complete', goal: { objective: '子目标' } } })
  await h3.service.onGoalChanged({ agent: makeAgent('s1'), session: { header: { origin: 'subagent' } }, change: { operation: 'complete', goal: { objective: '子目标2' } } })
  assert.equal(h3.sender.calls.length, 0)
})

test('goal/changed sends a goal-complete notification for operation complete or phase complete', async () => {
  for (const change of [
    { operation: 'complete', goal: { phase: 'complete', objective: '交付 X' } },
    { operation: 'edit', goal: { phase: 'complete', objective: '交付 Y' } },
  ]) {
    const h = makeCompletionHarness()
    await h.service.onGoalChanged({ agent: h.agents.s1, change })
    assert.equal(h.sender.calls.length, 1)
    const call = h.sender.calls[0]
    assert.equal(call.method, 'notifyCompletion')
    assert.ok(call.title.includes('目标完成'))
    assert.ok(call.message.includes(change.goal.objective))
    assert.equal(call.expectReply, false)
    assert.ok(!call.message.includes('回复此通知'))
    assert.equal(h.replies.opens.length, 0)
  }
  const h = makeCompletionHarness()
  await h.service.onGoalChanged({ agent: h.agents.s1, change: { operation: 'create', goal: { phase: 'active', objective: '未完成' } } })
  assert.equal(h.sender.calls.length, 0)
})

test('goal completion invites and allows a phone reply only when the goal policy is on, not the completion policy', async () => {
  const off = makeCompletionHarness({ settings: { replyPolicy: { completion: true, goal: false } } })
  await off.service.onGoalChanged({
    agent: off.agents.s1,
    change: { operation: 'complete', goal: { phase: 'complete', objective: '目标正文' } },
  })
  assert.equal(off.sender.calls[0].expectReply, false)
  assert.ok(!off.sender.calls[0].message.includes('回复此通知'))
  assert.equal(off.replies.opens.length, 0)

  const h = makeCompletionHarness({ settings: { replyPolicy: { goal: true } } })
  await h.service.onGoalChanged({
    agent: h.agents.s1,
    change: { operation: 'complete', goal: { phase: 'complete', objective: '目标正文' } },
  })
  assert.equal(h.sender.calls[0].expectReply, true)
  assert.ok(h.sender.calls[0].message.includes('目标正文'))
  assert.ok(h.sender.calls[0].message.includes('回复此通知可继续与该会话对话。'))
  assert.equal(h.replies.opens.length, 1)
})

test('goal completion is deduped with a recent turn completion for the same session', async () => {
  const h = makeCompletionHarness()
  const session = makeSession()
  await h.service.onSessionEvent(session, turnEvent('turn/start', { turn: 1 }, h.now))
  h.advance(700_000)
  await h.service.onSessionEvent(session, turnEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }, h.now))
  assert.equal(h.sender.calls.length, 1)
  const change = { operation: 'complete', goal: { phase: 'complete', objective: '目标 Z' } }
  await h.service.onGoalChanged({ agent: h.agents.s1, change })
  assert.equal(h.sender.calls.length, 1)
  h.advance(59_999)
  await h.service.onGoalChanged({ agent: h.agents.s1, change })
  assert.equal(h.sender.calls.length, 1)
  h.advance(1)
  await h.service.onGoalChanged({ agent: h.agents.s1, change })
  assert.equal(h.sender.calls.length, 2)
})

test('user/message cancels a reply task only for real user input and ignores other source kinds', async () => {
  const h = makeCompletionHarness()
  const session = makeSession()
  const ignoredKinds = [
    'goal',
    'schedule',
    'subagent-settled',
    'session-auto-resume',
    'user-approval',
    'runtime-context',
    'meow-notify',
  ]
  for (const kind of ignoredKinds) {
    await h.service.onSessionEvent(session, {
      type: 'user/message',
      time: h.now,
      data: {
        id: `msg-${kind}`,
        role: 'user',
        content: [],
        source: kind === 'meow-notify' ? { kind, taskId: 't' } : { kind },
      },
    })
  }
  await h.service.onSessionEvent(session, {
    type: 'user/message',
    time: h.now,
    data: { id: 'no-source', role: 'user', content: [] },
  })
  assert.deepEqual(h.replies.cancels, [])

  await h.service.onSessionEvent(session, {
    type: 'user/message',
    time: h.now,
    data: { id: 'desktop-1', role: 'user', content: [], source: { kind: 'user' } },
  })
  assert.deepEqual(h.replies.cancels, [{ sessionId: 's1', reason: 'desktop-user-message' }])

  h.ownIds.add('injected-2')
  await h.service.onSessionEvent(session, {
    type: 'user/message',
    time: h.now,
    data: { id: 'injected-2', role: 'user', content: [], source: { kind: 'user' } },
  })
  assert.equal(h.replies.cancels.length, 1)
})

test('turn and goal completion titles include a short session title when available', async () => {
  const h = makeCompletionHarness({ sessionTitle: () => '我的项目' })
  const session = makeSession()
  await h.service.onSessionEvent(session, turnEvent('turn/start', { turn: 1 }, h.now))
  h.advance(700_000)
  await h.service.onSessionEvent(session, turnEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }, h.now))
  assert.equal(h.sender.calls[0].title, '任务完成：我的项目')

  const g = makeCompletionHarness({ sessionTitle: () => '我的项目' })
  await g.service.onGoalChanged({
    agent: g.agents.s1,
    change: { operation: 'complete', goal: { phase: 'complete', objective: '完成 X' } },
  })
  assert.equal(g.sender.calls[0].title, '目标完成：我的项目')
  assert.ok(g.sender.calls[0].message.includes('完成 X'))

  const long = '长'.repeat(200)
  const lt = makeCompletionHarness({ sessionTitle: () => long })
  await lt.service.onSessionEvent(session, turnEvent('turn/start', { turn: 1 }, lt.now))
  lt.advance(700_000)
  await lt.service.onSessionEvent(session, turnEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }, lt.now))
  assert.equal(lt.sender.calls[0].title, `任务完成：${'长'.repeat(80)}`)

  const lg = makeCompletionHarness({ sessionTitle: () => long })
  await lg.service.onGoalChanged({
    agent: lg.agents.s1,
    change: { operation: 'complete', goal: { phase: 'complete', objective: 'X' } },
  })
  assert.equal(lg.sender.calls[0].title, `目标完成：${'长'.repeat(80)}`)

  const noTitle = makeCompletionHarness({ sessionTitle: () => '' })
  await noTitle.service.onGoalChanged({
    agent: noTitle.agents.s1,
    change: { operation: 'complete', goal: { phase: 'complete', objective: '' } },
  })
  assert.equal(noTitle.sender.calls[0].title, '目标完成')
})

test('prompt handlers pass workspace and session context plus approval option labels', async () => {
  const h = makePromptHarness(
    { remoteDecisions: true, debounceMs: 10 },
    { sessionTitle: () => '审批会话' },
  )
  const agent = makeAgent('s1')
  agent.session.header.cwd = '/Users/me/project'
  const host = deferred()
  const promise = h.handlers.onApproval(approvalRequest(agent, new AbortController()), () => host.promise)
  await waitUntil(() => h.sender.calls.length === 1)
  const notification = h.sender.calls[0]
  assert.equal(notification.kind, 'approval')
  assert.equal(notification.context.sessionId, 's1')
  assert.equal(notification.context.agentId, 'agent-s1')
  assert.equal(notification.context.workspacePath, '/Users/me/project')
  assert.equal(notification.context.workspaceName, 'project')
  assert.equal(notification.context.sessionTitle, '审批会话')
  await waitUntil(() => h.replies.opens.length === 1)
  assert.deepEqual(h.replies.opens[0].optionLabels, { allow: '允许一次' })
  host.resolve('allowed-once')
  assert.equal(await settle(promise), 'allowed-once')
})

test('remote question notifications pass workspace/session context and the plan option labels', async () => {
  const h = makePromptHarness(
    { remoteDecisions: true, debounceMs: 10 },
    { sessionTitle: () => '问答会话' },
  )
  const agent = makeAgent('s2')
  agent.session.header.cwd = '/Users/me/qproj'
  const host = deferred()
  const questions = [{ id: 'q0', question: 'Q?', options: [{ label: 'A' }, { label: 'B' }] }]
  const promise = h.handlers.onQuestion(
    questionRequest(agent, new AbortController(), questions),
    () => host.promise,
  )
  await waitUntil(() => h.replies.opens.length === 1)
  const notification = h.sender.calls[0]
  assert.equal(notification.kind, 'user-question')
  assert.equal(notification.context.sessionId, 's2')
  assert.equal(notification.context.agentId, 'agent-s2')
  assert.equal(notification.context.workspacePath, '/Users/me/qproj')
  assert.equal(notification.context.workspaceName, 'qproj')
  assert.equal(notification.context.sessionTitle, '问答会话')
  assert.deepEqual(h.replies.opens[0].optionLabels, { o0: 'A', o1: 'B' })
  host.resolve({ answers: [] })
  await settle(promise)
})

test('completion notifications carry kind and workspace/session context', async () => {
  const h = makeCompletionHarness({ sessionTitle: () => '我的项目' })
  const session = makeSession()
  session.header.cwd = '/Users/me/project'
  await h.service.onSessionEvent(session, turnEvent('turn/start', { turn: 1 }, h.now))
  h.advance(700_000)
  await h.service.onSessionEvent(session, turnEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }, h.now))
  const completion = h.sender.calls[0]
  assert.equal(completion.kind, 'completion')
  assert.equal(completion.context.sessionId, 's1')
  assert.equal(completion.context.agentId, 'agent-s1')
  assert.equal(completion.context.workspacePath, '/Users/me/project')
  assert.equal(completion.context.workspaceName, 'project')
  assert.equal(completion.context.sessionTitle, '我的项目')

  const g = makeCompletionHarness({ sessionTitle: () => '目标项目' })
  g.agents.s1.session.header.cwd = '/Users/me/goalproj'
  await g.service.onGoalChanged({
    agent: g.agents.s1,
    change: { operation: 'complete', goal: { phase: 'complete', objective: '目标' } },
  })
  const goal = g.sender.calls[0]
  assert.equal(goal.kind, 'goal')
  assert.equal(goal.context.sessionId, 's1')
  assert.equal(goal.context.agentId, 'agent-s1')
  assert.equal(goal.context.workspacePath, '/Users/me/goalproj')
  assert.equal(goal.context.workspaceName, 'goalproj')
  assert.equal(goal.context.sessionTitle, '目标项目')
})

test('completion notification failures are contained and cancelForSession forwards to the reply manager', async () => {
  const h = makeCompletionHarness()
  h.sender.setImpl(async () => ({ ok: false, sent: false, reason: 'network' }))
  await h.service.onSessionEvent(makeSession(), turnEvent('turn/start', { turn: 1 }, h.now))
  h.advance(700_000)
  await h.service.onSessionEvent(makeSession(), turnEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }, h.now))
  assert.equal(h.sender.calls.length, 1)
  assert.equal(h.replies.opens.length, 0)
  h.service.cancelForSession('s1')
  assert.deepEqual(h.replies.cancels[0], { sessionId: 's1', reason: 'completion-cancelled' })
})

test('a focus-suppressed completion rolls back its dedupe claim so a later completion can send', async () => {
  const h = makeCompletionHarness({
    settings: { completionMinDurationSec: 0, replyPolicy: { completion: true } },
    completionDedupeMs: 60_000,
  })
  let calls = 0
  h.sender.setImpl(async () => {
    calls++
    if (calls === 1) return { ok: true, sent: false, suppressed: true, reason: 'foreground' }
    return { ok: true, sent: true, replyEnabled: false, taskId: 'task-after-focus' }
  })
  await h.service.onSessionEvent(makeSession(), turnEvent('turn/start', { turn: 1 }, h.now))
  await h.service.onSessionEvent(makeSession(), turnEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }, h.now))
  assert.equal(h.sender.calls.length, 1)
  assert.equal(h.replies.opens.length, 0)
  assert.equal(h.sender.calls.some(call => call.method === 'closeTask'), false)

  // Still inside the 60s dedupe window, but the suppressed attempt rolled
  // back its claim and the next completion must be allowed to send.
  h.advance(30_000)
  const goal = {
    operation: 'complete',
    goal: { phase: 'complete', objective: '聚焦清除后的目标' },
  }
  await h.service.onGoalChanged({ agent: h.agents.s1, change: goal })
  assert.equal(h.sender.calls.length, 2)
  assert.equal(h.sender.calls[1].kind, 'goal')
  assert.equal(h.replies.opens.length, 0)

  // A successful send still starts a fresh normal dedupe window.
  h.advance(1_000)
  await h.service.onGoalChanged({ agent: h.agents.s1, change: goal })
  assert.equal(h.sender.calls.length, 2)
})

test('a non-suppressed completion failure still consumes the completion dedupe window', async () => {
  const h = makeCompletionHarness({ settings: { completionMinDurationSec: 0 }, completionDedupeMs: 60_000 })
  h.sender.setImpl(async () => ({ ok: false, sent: false, reason: 'network' }))
  await h.service.onSessionEvent(makeSession(), turnEvent('turn/start', { turn: 1 }, h.now))
  await h.service.onSessionEvent(makeSession(), turnEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }, h.now))
  assert.equal(h.sender.calls.length, 1)
  h.advance(30_000)
  await h.service.onGoalChanged({
    agent: h.agents.s1,
    change: { operation: 'complete', goal: { phase: 'complete', objective: '仍受去重限制' } },
  })
  assert.equal(h.sender.calls.length, 1)
})
