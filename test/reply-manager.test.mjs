import test from 'node:test'
import assert from 'node:assert/strict'

import { createReplyManager } from '../lib/reply-manager.js'

const SETTINGS = { nickname: 'nick', apiKey: 'mw_abcdefghijklmnopqrstuv', enabled: true }
const getSettings = async () => SETTINGS

/** Deterministic fake clock with the timer API the manager accepts. */
function createClock(start = 1_000_000) {
  let now = start
  let nextId = 1
  const timers = new Map()
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const id = nextId++
      timers.set(id, { at: now + Math.max(0, Number(ms) || 0), fn })
      return id
    },
    clearTimeout(id) {
      timers.delete(id)
    },
    pendingDelays() {
      return [...timers.values()].map(timer => timer.at - now).sort((a, b) => a - b)
    },
    async advance(ms) {
      const target = now + ms
      for (;;) {
        let picked
        for (const [id, timer] of timers) {
          if (timer.at <= target && (!picked || timer.at < picked.timer.at)) picked = { id, timer }
        }
        if (!picked) break
        timers.delete(picked.id)
        now = Math.max(now, picked.timer.at)
        picked.timer.fn()
        await flushAsync()
      }
      if (target > now) now = target
      await flushAsync()
    },
  }
}

async function flushAsync() {
  for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve))
}

function makeManager(overrides = {}) {
  const clock = createClock(overrides.start ?? 1_000_000)
  const pullCalls = []
  const closeCalls = []
  const client = {
    async pull(input) {
      pullCalls.push({ ...input, at: clock.now() })
      if (typeof overrides.pull === 'function') return overrides.pull(input, pullCalls.length)
      return { kind: 'empty' }
    },
    async close(input) {
      closeCalls.push({ ...input, at: clock.now() })
      if (typeof overrides.close === 'function') return overrides.close(input)
      return { ok: true, closed: true }
    },
  }
  const manager = createReplyManager({
    client,
    getSettings: overrides.getSettings ?? getSettings,
    pollIntervalMs: overrides.pollIntervalMs ?? 60_000,
    replyWaitMs: overrides.replyWaitMs ?? 600_000,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    minPollIntervalMs: overrides.minPollIntervalMs,
    logger: overrides.logger ?? { warn() {}, info() {}, debug() {}, error() {} },
    history: overrides.history,
  })
  return { clock, manager, pullCalls, closeCalls, client }
}

const choiceText = JSON.stringify({
  kind: 'agent_choice',
  questionId: 'q-1',
  selectedOptionIds: ['o0'],
  text: '',
  notifyOnCompletion: false,
})

test('first pull waits the production floor and empty results keep polling without overlap', async () => {
  const { clock, manager, pullCalls } = makeManager({ pollIntervalMs: 1000, replyWaitMs: 10_000_000 })
  const handle = manager.open({ sessionId: 's1', agent: { id: 'a1' }, taskId: 't1', onReply: () => 'continue' })
  assert.equal(handle.taskId, 't1')
  assert.equal(manager.activeCount(), 1)
  assert.equal(clock.pendingDelays()[0], 50_000)
  await clock.advance(49_999)
  assert.equal(pullCalls.length, 0)
  await clock.advance(1)
  assert.equal(pullCalls.length, 1)
  assert.equal(pullCalls[0].taskId, 't1')
  assert.equal(pullCalls[0].nickname, 'nick')
  assert.equal(pullCalls[0].apiKey, SETTINGS.apiKey)
  await clock.advance(49_999)
  assert.equal(pullCalls.length, 1)
  await clock.advance(1)
  assert.equal(pullCalls.length, 2)
  assert.equal(pullCalls[1].at - pullCalls[0].at, 50_000)
  assert.equal(manager.activeCount(), 1)
  handle.stop('test-over')
  assert.equal(manager.activeCount(), 0)
})

test('a plain message calls onReply and continue schedules another pull', async () => {
  const replies = []
  let decisions = ['continue', 'stop']
  const { clock, manager, pullCalls, closeCalls } = makeManager({
    pull: async () => ({ kind: 'message', text: '来自手机', messageId: 'm1', expiresAt: 1 }),
  })
  manager.open({
    sessionId: 's1',
    agent: { id: 'a1' },
    taskId: 't1',
    onReply: async (reply) => {
      replies.push(reply)
      return decisions.shift()
    },
  })
  await clock.advance(60_000)
  assert.equal(replies.length, 1)
  assert.equal(replies[0].text, '来自手机')
  assert.equal(replies[0].choice, undefined)
  // 'continue' keeps the task alive and schedules another pull.
  await clock.advance(59_999)
  assert.equal(pullCalls.length, 1)
  await clock.advance(1)
  assert.equal(pullCalls.length, 2)
  assert.equal(replies.length, 2)
  // 'stop' ends the task and closes the remote task.
  assert.equal(manager.activeCount(), 0)
  await clock.advance(600_000)
  assert.equal(pullCalls.length, 2)
  assert.deepEqual(closeCalls.map(call => call.taskId), ['t1'])
})

test('agent_choice JSON is parsed into reply.choice and passed alongside the raw text', async () => {
  const replies = []
  const { clock, manager } = makeManager({
    pull: async () => ({ kind: 'message', text: choiceText, messageId: 'm1', expiresAt: 1 }),
  })
  manager.open({
    sessionId: 's1',
    agent: { id: 'a1' },
    taskId: 't1',
    onReply: (reply) => {
      replies.push(reply)
      return 'stop'
    },
  })
  await clock.advance(60_000)
  assert.equal(replies.length, 1)
  assert.equal(replies[0].text, choiceText)
  assert.deepEqual(replies[0].choice, {
    questionId: 'q-1',
    selectedOptionIds: ['o0'],
    text: '',
    notifyOnCompletion: false,
  })
})

test('opening a second task for the same session replaces and closes the first', async () => {
  const { clock, manager, pullCalls, closeCalls, client } = makeManager({ pollIntervalMs: 60_000 })
  const stopped = []
  const first = manager.open({
    sessionId: 's1',
    agent: { id: 'a1' },
    taskId: 't1',
    onReply: () => 'continue',
  })
  // Wrap stop to observe the replacement.
  const originalStop = first.stop
  first.stop = (reason) => {
    stopped.push(reason)
    return originalStop(reason)
  }
  const second = manager.open({ sessionId: 's1', agent: { id: 'a1' }, taskId: 't2', onReply: () => 'stop' })
  assert.equal(manager.activeCount(), 1)
  assert.equal(second.taskId, 't2')
  await flushAsync()
  assert.deepEqual(closeCalls.map(call => call.taskId), ['t1'])
  await clock.advance(60_000)
  assert.equal(pullCalls.length, 1)
  assert.equal(pullCalls[0].taskId, 't2')
  assert.equal(client.pull !== undefined, true)
})

test('tasks for different sessions can be active together; cancelAll stops them all', async () => {
  const { clock, manager, closeCalls } = makeManager()
  manager.open({ sessionId: 's1', agent: {}, taskId: 't1', onReply: () => 'continue' })
  manager.open({ sessionId: 's2', agent: {}, taskId: 't2', onReply: () => 'continue' })
  assert.equal(manager.activeCount(), 2)
  manager.cancelAll('disposed')
  assert.equal(manager.activeCount(), 0)
  await flushAsync()
  assert.deepEqual(closeCalls.map(call => call.taskId).sort(), ['t1', 't2'])
  await clock.advance(600_000)
  assert.equal(manager.activeCount(), 0)
})

test('429 honors Retry-After when it is longer than the poll interval', async () => {
  let call = 0
  const { clock, manager, pullCalls } = makeManager({
    pull: async () => {
      call++
      if (call === 1) return { kind: 'rate_limited', retryAfterSec: 120 }
      return { kind: 'empty' }
    },
  })
  manager.open({ sessionId: 's1', agent: {}, taskId: 't1', onReply: () => 'continue' })
  await clock.advance(60_000)
  assert.equal(pullCalls.length, 1)
  await clock.advance(60_000)
  assert.equal(pullCalls.length, 1)
  await clock.advance(60_000)
  assert.equal(pullCalls.length, 2)
  // A shorter Retry-After never drops below the poll interval.
  let call2 = 0
  const second = makeManager({
    pull: async () => {
      call2++
      if (call2 === 1) return { kind: 'rate_limited', retryAfterSec: 5 }
      return { kind: 'empty' }
    },
  })
  second.manager.open({ sessionId: 's1', agent: {}, taskId: 't1', onReply: () => 'continue' })
  await second.clock.advance(60_000)
  assert.equal(second.pullCalls.length, 1)
  await second.clock.advance(59_999)
  assert.equal(second.pullCalls.length, 1)
  await second.clock.advance(1)
  assert.equal(second.pullCalls.length, 2)
})

test('closed, unauthorized, and forbidden results stop polling', async () => {
  for (const [kind, response] of [
    ['closed', { kind: 'closed' }],
    ['unauthorized', { kind: 'unauthorized' }],
    ['forbidden', { kind: 'forbidden' }],
  ]) {
    let calls = 0
    const { clock, manager, closeCalls } = makeManager({
      pull: async () => {
        calls++
        return response
      },
    })
    manager.open({ sessionId: 's1', agent: {}, taskId: 't1', onReply: () => 'continue' })
    await clock.advance(60_000)
    assert.equal(calls, 1, kind)
    assert.equal(manager.activeCount(), 0, kind)
    await clock.advance(600_000)
    assert.equal(calls, 1, kind)
    if (kind === 'closed') assert.deepEqual(closeCalls, [])
  }
})

test('timeout closes the remote task, clears timers, and prevents further polling', async () => {
  const { clock, manager, pullCalls, closeCalls } = makeManager({ replyWaitMs: 120_000 })
  const handle = manager.open({ sessionId: 's1', agent: {}, taskId: 't1', onReply: () => 'continue' })
  await clock.advance(60_000)
  assert.equal(pullCalls.length, 1)
  await clock.advance(59_999)
  assert.equal(manager.activeCount(), 1)
  await clock.advance(1)
  assert.equal(manager.activeCount(), 0)
  await flushAsync()
  assert.deepEqual(closeCalls.map(call => call.taskId), ['t1'])
  await clock.advance(600_000)
  assert.equal(pullCalls.length, 1)
  assert.deepEqual(clock.pendingDelays(), [])
  handle.stop('late')
  await flushAsync()
  assert.equal(closeCalls.length, 1)
})

test('cancelSession drops an in-flight pull result and closes the task', async () => {
  let resolvePull
  const pending = new Promise(resolve => {
    resolvePull = resolve
  })
  const replies = []
  const { clock, manager, closeCalls } = makeManager({ pull: () => pending })
  manager.open({ sessionId: 's1', agent: {}, taskId: 't1', onReply: () => { replies.push('called'); return 'stop' } })
  await clock.advance(60_000)
  assert.equal(manager.activeCount(), 1)
  const cancelled = manager.cancelSession('s1', 'desktop-user-message')
  assert.equal(cancelled, true)
  assert.equal(manager.activeCount(), 0)
  await flushAsync()
  assert.deepEqual(closeCalls.map(call => call.taskId), ['t1'])
  resolvePull({ kind: 'message', text: 'late reply', messageId: 'm1', expiresAt: 1 })
  await flushAsync()
  await clock.advance(600_000)
  assert.deepEqual(replies, [])
  assert.equal(manager.cancelSession('s1'), false)
})

test('network errors and malformed pull results keep polling on the next interval', async () => {
  let calls = 0
  const { clock, manager, pullCalls } = makeManager({
    pull: async () => {
      calls++
      if (calls === 1) throw new Error('network down')
      if (calls === 2) return { kind: 'error', status: 200 }
      return { kind: 'message', text: 'ok', messageId: 'm1', expiresAt: 1 }
    },
  })
  let replies = 0
  manager.open({ sessionId: 's1', agent: {}, taskId: 't1', onReply: () => { replies++; return 'stop' } })
  await clock.advance(60_000)
  assert.equal(pullCalls.length, 1)
  await clock.advance(60_000)
  assert.equal(pullCalls.length, 2)
  await clock.advance(60_000)
  assert.equal(pullCalls.length, 3)
  assert.equal(replies, 1)
  assert.equal(manager.activeCount(), 0)
})

function makeHistorySpy(options = {}) {
  const replies = []
  const closed = []
  return {
    replies,
    closed,
    recordReply(taskId, payload) {
      replies.push({ taskId, ...payload })
      if (options.throwReply) throw new Error('history reply failed')
    },
    recordClosed(taskId, reason) {
      closed.push({ taskId, reason })
      if (options.throwClosed) throw new Error('history close failed')
    },
  }
}

test('message pulls record plain text and mapped choice labels in history without affecting onReply', async () => {
  const history = makeHistorySpy()
  const replies = []
  let pullNumber = 0
  const { clock, manager } = makeManager({
    history,
    pull: async () => {
      pullNumber++
      return pullNumber === 1
        ? { kind: 'message', text: choiceText, messageId: 'm1', expiresAt: 1 }
        : { kind: 'message', text: '普通文字回复', messageId: 'm2', expiresAt: 1 }
    },
  })
  manager.open({
    sessionId: 's1',
    agent: { id: 'a1' },
    taskId: 't1',
    questionId: 'q-1',
    optionLabels: { o0: '允许一次', o1: '拒绝' },
    onReply: (reply) => {
      replies.push(reply)
      return pullNumber === 1 ? 'continue' : 'stop'
    },
  })
  await clock.advance(60_000)
  assert.equal(replies.length, 1)
  assert.deepEqual(replies[0].choice.selectedOptionIds, ['o0'])
  assert.equal(history.replies.length, 1)
  assert.deepEqual(history.replies[0], {
    taskId: 't1',
    at: clock.now(),
    text: '',
    selectionLabels: ['允许一次'],
  })
  assert.equal(history.closed.length, 0)

  await clock.advance(60_000)
  assert.equal(replies.length, 2)
  assert.equal(replies[1].text, '普通文字回复')
  assert.equal(history.replies.length, 2)
  assert.deepEqual(history.replies[1], {
    taskId: 't1',
    at: clock.now(),
    text: '普通文字回复',
    selectionLabels: [],
  })
  assert.deepEqual(history.closed, [{ taskId: 't1', reason: 'replied' }])
})

test('reply history failures never prevent onReply, continued polling, or closing', async () => {
  const history = makeHistorySpy({ throwReply: true, throwClosed: true })
  const replies = []
  let pullNumber = 0
  const { clock, manager, closeCalls } = makeManager({
    history,
    pull: async () => {
      pullNumber++
      return { kind: 'message', text: pullNumber === 1 ? '第一条' : '第二条', messageId: `m${pullNumber}`, expiresAt: 1 }
    },
  })
  manager.open({
    sessionId: 's1',
    agent: { id: 'a1' },
    taskId: 't1',
    onReply: (reply) => {
      replies.push(reply)
      return pullNumber === 1 ? 'continue' : 'stop'
    },
  })
  await clock.advance(60_000)
  assert.equal(replies.length, 1)
  assert.equal(manager.activeCount(), 1)
  await clock.advance(60_000)
  assert.equal(replies.length, 2)
  assert.equal(manager.activeCount(), 0)
  assert.deepEqual(closeCalls.map(call => call.taskId), ['t1'])
  assert.equal(history.replies.length, 2)
  assert.deepEqual(history.closed, [{ taskId: 't1', reason: 'replied' }])
})

test('stopTask records exactly one close for manual, replaced, cancelled, and timeout paths', async () => {
  const history = makeHistorySpy()
  const { clock, manager } = makeManager({ history, replyWaitMs: 10_000_000 })
  const handle = manager.open({ sessionId: 's1', taskId: 't-stop', onReply: () => 'continue' })
  handle.stop('cancelled')
  handle.stop('again')
  assert.deepEqual(history.closed, [{ taskId: 't-stop', reason: 'cancelled' }])

  manager.open({ sessionId: 's1', taskId: 't-old', onReply: () => 'continue' })
  manager.open({ sessionId: 's1', taskId: 't-new', onReply: () => 'continue' })
  assert.deepEqual(history.closed.slice(-1), [{ taskId: 't-old', reason: 'replaced' }])
  assert.equal(history.closed.length, 2)
  manager.cancelSession('s1', 'desktop-user-message')
  assert.deepEqual(history.closed.slice(-1), [{ taskId: 't-new', reason: 'desktop-user-message' }])
  assert.equal(history.closed.length, 3)
  await clock.advance(600_000)

  const timeoutHistory = makeHistorySpy()
  const timed = makeManager({ history: timeoutHistory, replyWaitMs: 60_000 })
  timed.manager.open({ sessionId: 's1', taskId: 't-timeout', onReply: () => 'continue' })
  await timed.clock.advance(60_000)
  await flushAsync()
  assert.deepEqual(timeoutHistory.closed, [{ taskId: 't-timeout', reason: 'timeout' }])
})

test('a choice for another questionId, or a choice on a task without questionId, is not recorded into history', async () => {
  const history = makeHistorySpy()
  const mismatchChoice = JSON.stringify({
    kind: 'agent_choice',
    questionId: 'q-other',
    selectedOptionIds: ['o0'],
    text: 'wrong question',
    notifyOnCompletion: false,
  })
  const pulls = [
    { kind: 'message', text: mismatchChoice, messageId: 'm1', expiresAt: 1 },
    { kind: 'message', text: choiceText, messageId: 'm2', expiresAt: 1 },
    { kind: 'message', text: 'plain reply', messageId: 'm3', expiresAt: 1 },
  ]
  let pullNumber = 0
  const seen = []
  const { clock, manager } = makeManager({
    history,
    pull: async () => pulls[pullNumber++],
  })
  manager.open({
    sessionId: 's1',
    taskId: 't1',
    questionId: 'q-1',
    optionLabels: { o0: '当前选项文案' },
    onReply: (reply) => {
      seen.push(reply)
      return pullNumber === 3 ? 'stop' : 'continue'
    },
  })
  await clock.advance(60_000)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].choice.questionId, 'q-other')
  assert.equal(history.replies.length, 0)
  assert.equal(manager.activeCount(), 1)

  await clock.advance(60_000)
  assert.equal(seen.length, 2)
  assert.equal(history.replies.length, 1)
  assert.equal(history.replies[0].taskId, 't1')
  assert.equal(history.replies[0].text, '')
  assert.deepEqual(history.replies[0].selectionLabels, ['当前选项文案'])

  await clock.advance(60_000)
  assert.equal(history.replies.length, 2)
  assert.equal(history.replies[1].text, 'plain reply')
  assert.deepEqual(history.replies[1].selectionLabels, [])
  assert.deepEqual(history.closed, [{ taskId: 't1', reason: 'replied' }])

  const noQuestionHistory = makeHistorySpy()
  const noQuestionSeen = []
  const noQuestion = makeManager({
    history: noQuestionHistory,
    pull: async () => ({ kind: 'message', text: choiceText, messageId: 'm1', expiresAt: 1 }),
  })
  const handle = noQuestion.manager.open({
    sessionId: 's2',
    taskId: 't2',
    optionLabels: { o0: '当前选项文案' },
    onReply: (reply) => {
      noQuestionSeen.push(reply)
      return 'continue'
    },
  })
  await noQuestion.clock.advance(60_000)
  assert.equal(noQuestionSeen.length, 1)
  assert.equal(noQuestionSeen[0].choice.questionId, 'q-1')
  assert.equal(noQuestionHistory.replies.length, 0)
  assert.equal(noQuestion.manager.activeCount(), 1)
  handle.stop('cancelled')
  await flushAsync()
})
