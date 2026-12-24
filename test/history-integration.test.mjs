import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createHistoryStore } from '../lib/history-store.js'
import { createSender } from '../lib/sender.js'
import { createGlobalSendGate, createLlmRateLimiter } from '../lib/limits.js'
import { createPromptHandlers, createCompletionService } from '../lib/hooks.js'
import { createMeowNotifyTool } from '../lib/tool.js'
import { createCommandTestService } from '../lib/test-reply.js'
import { createReplyManager } from '../lib/reply-manager.js'

const KEY = 'mw_abcdefghijklmnopqrstuv'
const noopLogger = { debug() {}, info() {}, warn() {}, error() {} }

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function waitUntil(predicate, timeoutMs = 2000) {
  const started = Date.now()
  for (;;) {
    if (await predicate()) return
    if (Date.now() - started > timeoutMs) throw new Error('waitUntil timed out')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

function tempHistoryFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-meow-history-integration-'))
  return { dir, file: path.join(dir, 'meow-notify-history.json') }
}

function makeStore(file) {
  return createHistoryStore({ filePath: file, debounceMs: 0, logger: noopLogger })
}

function makeSenderHarness(history, { sendImpl } = {}) {
  let currentNow = 1_000_000
  let taskSeq = 0
  const effective = {
    enabled: true,
    remoteDecisions: false,
    nickname: 'Nick',
    apiKey: KEY,
    category: 'DSH 通知',
  }
  const sends = []
  const closes = []
  const client = {
    async send(input) {
      sends.push(input)
      if (sendImpl) return await sendImpl(input)
      return { ok: true, status: 200, replyEnabled: true, questionId: 'q-1' }
    },
    async close(input) {
      closes.push(input)
      return { ok: true }
    },
  }
  const settingsStore = { async get() { return { ...effective } } }
  const gate = createGlobalSendGate({
    now: () => currentNow,
    sleep: async (ms) => { currentNow += ms },
    minGapMs: 1000,
    perMinute: 100,
    perHour: 100,
    perDay: 1000,
  })
  const limiter = createLlmRateLimiter({
    now: () => currentNow,
    minIntervalMs: 90_000,
    maxPerHour: 8,
    dedupeWindowMs: 600_000,
  })
  const sender = createSender({
    store: settingsStore,
    client,
    gate,
    limiter,
    logger: noopLogger,
    now: () => currentNow,
    makeTaskId: () => `task-${++taskSeq}`,
    history,
  })
  return {
    sender,
    effective,
    sends,
    closes,
    get now() { return currentNow },
    advance(ms) { currentNow += ms },
  }
}

test('real store: sender.closeTask records closed history, and the settings-page test is a plain push that stays sent', async () => {
  const { dir, file } = tempHistoryFile()
  try {
    const store = makeStore(file)
    const h = makeSenderHarness(store)
    const result = await h.sender.notifyPrompt({
      sessionId: 's1', kind: 'approval', title: 'T', message: 'M',
    })
    assert.equal(result.ok, true)
    await store.flush()
    let entry = (await store.list()).entries[0]
    assert.equal(entry.status, 'sent')
    assert.equal(entry.closedAt, null)

    await h.sender.closeTask(result.taskId, 'host-settled')
    await store.flush()
    entry = (await store.list()).entries[0]
    assert.equal(entry.status, 'cancelled')
    assert.equal(entry.closeReason, 'host-settled')
    assert.equal(typeof entry.closedAt, 'number')
    assert.equal(h.closes.at(-1).taskId, result.taskId)

    const page = await h.sender.sendTest({ expectReply: false, mode: 'page' })
    await store.flush()
    const pageEntry = (await store.list()).entries.find(item => item.taskId === page.taskId)
    assert.equal(pageEntry.kind, 'test-page')
    assert.equal(pageEntry.expectReply, false)
    assert.equal(pageEntry.replyEnabled, false)
    assert.equal(pageEntry.status, 'sent')
    assert.equal(pageEntry.closeReason, undefined)
    assert.equal(pageEntry.closedAt, null)
    assert.equal(h.closes.some(call => call.taskId === page.taskId), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('real store: an approval observer whose reminder is in flight when the host settles stays sent/no-reply and closes nothing', async () => {
  const { dir, file } = tempHistoryFile()
  try {
    const store = makeStore(file)
    const sendStarted = deferred()
    const sendFinishes = deferred()
    const h = makeSenderHarness(store, {
      sendImpl: async () => {
        sendStarted.resolve()
        return await sendFinishes.promise
      },
    })
    let opens = 0
    const replies = {
      open() { opens++; return { stop() {} } },
      cancelSession() { return false },
      activeCount() { return 0 },
    }
    const handlers = createPromptHandlers({
      config: { debounceMs: 10 },
      getSettings: async () => h.effective,
      sender: h.sender,
      replies,
      injectText() {},
      logger: noopLogger,
      sessionTitle: () => '审批会话',
    })
    const agent = { id: 'agent-s1', session: { id: 's1', header: { cwd: '/w/proj' } }, status: 'idle' }
    const host = deferred()
    const req = {
      agent,
      toolName: 'bash',
      reason: 'run',
      displayReason: { en: 'run', zh: '运行' },
      signal: new AbortController().signal,
    }
    const promise = handlers.onApproval(req, () => host.promise)
    await sendStarted.promise
    host.resolve('allowed-once')
    assert.equal(await promise, 'allowed-once')
    sendFinishes.resolve({ ok: true, status: 200, replyEnabled: true, questionId: 'q-1' })
    await waitUntil(async () => {
      await store.flush()
      return (await store.list()).entries.length === 1
    })
    await store.flush()
    const entry = (await store.list()).entries.find(item => item.taskId === 'task-1')
    assert.equal(opens, 0)
    assert.equal(entry.kind, 'approval')
    assert.equal(entry.status, 'sent')
    assert.equal(entry.expectReply, false)
    assert.equal(entry.replyEnabled, false)
    assert.equal(entry.questionId, undefined)
    assert.equal(entry.closedAt, null)
    assert.equal(entry.closeReason, undefined)
    assert.equal(h.closes.length, 0)
    assert.equal(h.sends[0].allowReply, false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('real store: remoteDecisions true with the approval rule off observes only and never opens replies or closes a task', async () => {
  const { dir, file } = tempHistoryFile()
  try {
    const store = makeStore(file)
    const h = makeSenderHarness(store)
    h.effective.remoteDecisions = true
    h.effective.replyPolicy = { approval: false, question: true, completion: false, goal: false, tool: false }
    let opens = 0
    const handlers = createPromptHandlers({
      config: { debounceMs: 10, remoteDecisions: true },
      getSettings: async () => h.effective,
      sender: h.sender,
      replies: { open() { opens++; throw new Error('must not open replies') } },
      injectText() {},
      logger: noopLogger,
    })
    const agent = { id: 'agent-open', session: { id: 's-open', header: { cwd: '/w/open' } }, status: 'idle' }
    const host = deferred()
    const req = {
      agent,
      toolName: 'bash',
      reason: 'run',
      displayReason: { en: 'run', zh: '运行' },
      signal: new AbortController().signal,
    }
    const promise = handlers.onApproval(req, () => host.promise)
    await waitUntil(() => h.sends.length === 1)
    assert.equal(h.sends[0].allowReply, false)
    host.resolve('host-answer')
    assert.equal(await promise, 'host-answer')
    await waitUntil(async () => {
      await store.flush()
      return (await store.list()).entries.length === 1
    })
    await store.flush()
    const entry = (await store.list()).entries[0]
    assert.equal(opens, 0)
    assert.equal(entry.kind, 'approval')
    assert.equal(entry.status, 'sent')
    assert.equal(entry.expectReply, false)
    assert.equal(entry.replyEnabled, false)
    assert.equal(entry.closedAt, null)
    assert.equal(h.closes.length, 0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('real store: decideApproval host-settling while the notification is in flight closes the record as host-settled', async () => {
  const { dir, file } = tempHistoryFile()
  try {
    const store = makeStore(file)
    const sendStarted = deferred()
    const sendFinishes = deferred()
    const h = makeSenderHarness(store, {
      sendImpl: async () => {
        sendStarted.resolve()
        return await sendFinishes.promise
      },
    })
    h.effective.remoteDecisions = true
    let opens = 0
    const handlers = createPromptHandlers({
      config: { debounceMs: 10, remoteDecisions: true },
      getSettings: async () => ({ ...h.effective, remoteDecisions: true }),
      sender: h.sender,
      replies: { open() { opens++; return { stop() {} } }, cancelSession() { return false }, activeCount() { return 0 } },
      injectText() {},
      logger: noopLogger,
      sessionTitle: () => '决策审批会话',
    })
    const agent = { id: 'agent-decide', session: { id: 's-decide', header: { cwd: '/w/decide' } }, status: 'idle' }
    const host = deferred()
    const req = {
      agent,
      toolName: 'bash',
      reason: 'run',
      displayReason: { en: 'run', zh: '运行' },
      signal: new AbortController().signal,
    }
    const promise = handlers.onApproval(req, () => host.promise)
    await sendStarted.promise
    host.resolve('allowed-once')
    assert.equal(await promise, 'allowed-once')
    sendFinishes.resolve({ ok: true, status: 200, replyEnabled: true, questionId: 'q-1' })
    await waitUntil(() => h.closes.length === 1)
    await store.flush()
    const entry = (await store.list()).entries[0]
    assert.equal(opens, 0)
    assert.equal(entry.kind, 'approval')
    assert.equal(entry.status, 'cancelled')
    assert.equal(entry.closeReason, 'host-settled')
    assert.equal(typeof entry.closedAt, 'number')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('real store: a tool reply-open failure closes the record as reply-open-failed', async () => {
  const { dir, file } = tempHistoryFile()
  try {
    const store = makeStore(file)
    const h = makeSenderHarness(store)
    h.effective.replyPolicy = { approval: true, question: true, completion: false, goal: false, tool: true }
    const tool = createMeowNotifyTool({
      runtime: undefined,
      sender: h.sender,
      replies: { open() { throw new Error('open failed') } },
      injectText() {},
      logger: noopLogger,
      sessionTitle: () => '工具会话',
    })
    const agent = { id: 'agent-tool', session: { id: 'session-tool', header: { cwd: '/w/tool' } }, status: 'idle' }
    const result = await tool.execute(
      { title: 'T', message: 'M', options: ['A'] },
      { agent, signal: new AbortController().signal },
    )
    assert.deepEqual(result, { sent: true, replyEnabled: true })
    await waitUntil(() => h.closes.length === 1)
    await store.flush()
    const entry = (await store.list()).entries[0]
    assert.equal(entry.kind, 'tool')
    assert.equal(entry.status, 'cancelled')
    assert.equal(entry.closeReason, 'reply-open-failed')
    assert.equal(typeof entry.closedAt, 'number')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('real store: a completion without a live agent closes as no-agent instead of staying sent', async () => {
  const { dir, file } = tempHistoryFile()
  try {
    const store = makeStore(file)
    const h = makeSenderHarness(store)
    h.effective.replyPolicy = { approval: true, question: true, completion: true, goal: false, tool: false }
    const completion = createCompletionService({
      config: { completionMinDurationSec: 0, completionDedupeSec: 0 },
      getSettings: async () => h.effective,
      sender: h.sender,
      replies: { open() { throw new Error('must not open') } },
      injectText() {},
      logger: noopLogger,
      now: () => h.now,
      getAgent: () => undefined,
      sessionTitle: () => '完成会话',
    })
    const session = { id: 's1', header: { cwd: '/w/comp' }, snapshotEvents: () => [] }
    await completion.onSessionEvent(session, { type: 'turn/start', data: {}, time: h.now })
    await completion.onSessionEvent(session, { type: 'turn/end', data: { reason: { kind: 'completed' } }, time: h.now })
    await waitUntil(() => h.closes.length === 1)
    await store.flush()
    const entry = (await store.list()).entries[0]
    assert.equal(entry.kind, 'completion')
    assert.equal(entry.status, 'cancelled')
    assert.equal(entry.closeReason, 'no-agent')
    assert.equal(typeof entry.closedAt, 'number')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('real store: decideQuestions host-settling while the first notification is in flight closes the record as host-settled', async () => {
  const { dir, file } = tempHistoryFile()
  try {
    const store = makeStore(file)
    const sendStarted = deferred()
    const sendFinishes = deferred()
    const h = makeSenderHarness(store, {
      sendImpl: async () => {
        sendStarted.resolve()
        return await sendFinishes.promise
      },
    })
    h.effective.remoteDecisions = true
    let opens = 0
    const handlers = createPromptHandlers({
      config: { debounceMs: 10, remoteDecisions: true },
      getSettings: async () => ({ ...h.effective, remoteDecisions: true }),
      sender: h.sender,
      replies: { open() { opens++; return { stop() {} } }, cancelSession() { return false }, activeCount() { return 0 } },
      injectText() {},
      logger: noopLogger,
      sessionTitle: () => '决策问答会话',
    })
    const agent = { id: 'agent-dq', session: { id: 's-dq', header: { cwd: '/w/dq' } }, status: 'idle' }
    const host = deferred()
    const questions = [{ id: 'q0', question: 'Q?', options: [{ label: 'A' }, { label: 'B' }] }]
    const req = { agent, questions, signal: new AbortController().signal }
    const promise = handlers.onQuestion(req, () => host.promise)
    await sendStarted.promise
    host.resolve({ answers: [] })
    assert.deepEqual(await promise, { answers: [] })
    sendFinishes.resolve({ ok: true, status: 200, replyEnabled: true, questionId: 'q-1' })
    await waitUntil(() => h.closes.length === 1)
    await store.flush()
    const entry = (await store.list()).entries[0]
    assert.equal(opens, 0)
    assert.equal(entry.kind, 'question')
    assert.equal(entry.status, 'cancelled')
    assert.equal(entry.closeReason, 'host-settled')
    assert.equal(typeof entry.closedAt, 'number')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('real store: a completion whose replies.open throws closes as reply-open-failed', async () => {
  const { dir, file } = tempHistoryFile()
  try {
    const store = makeStore(file)
    const h = makeSenderHarness(store)
    h.effective.replyPolicy = { approval: true, question: true, completion: true, goal: false, tool: false }
    const agent = { id: 'agent-completion', session: { id: 's1', header: { cwd: '/w/comp' } } }
    const completion = createCompletionService({
      config: { completionMinDurationSec: 0, completionDedupeSec: 0 },
      getSettings: async () => h.effective,
      sender: h.sender,
      replies: { open() { throw new Error('completion open boom') } },
      injectText() {},
      logger: noopLogger,
      now: () => h.now,
      getAgent: () => agent,
      sessionTitle: () => '完成会话',
    })
    const session = { id: 's1', header: { cwd: '/w/comp' }, snapshotEvents: () => [] }
    await completion.onSessionEvent(session, { type: 'turn/start', data: {}, time: h.now })
    await completion.onSessionEvent(session, { type: 'turn/end', data: { reason: { kind: 'completed' } }, time: h.now })
    await waitUntil(() => h.closes.length === 1)
    await store.flush()
    const entry = (await store.list()).entries[0]
    assert.equal(entry.kind, 'completion')
    assert.equal(entry.status, 'cancelled')
    assert.equal(entry.closeReason, 'reply-open-failed')
    assert.equal(typeof entry.closedAt, 'number')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('real store: a command test whose reply polling cannot open is closed as reply-open-failed/no-agent', async () => {
  const { dir, file } = tempHistoryFile()
  try {
    const store = makeStore(file)
    const h = makeSenderHarness(store)
    const sendTest = createCommandTestService({
      sender: h.sender,
      replies: { open() { throw new Error('cannot open replies') } },
      injectText() {},
      logger: noopLogger,
      sessionTitle: () => '命令会话',
    })
    const agent = { id: 'agent-cmd', session: { id: 'session-cmd', header: { cwd: '/w/cmd' } } }
    const result = await sendTest(agent)
    assert.equal(result.ok, true)
    await waitUntil(() => h.closes.length === 1)
    await store.flush()
    let entry = (await store.list()).entries.find(item => item.taskId === result.taskId)
    assert.equal(entry.kind, 'test-command')
    assert.equal(entry.status, 'cancelled')
    assert.equal(entry.closeReason, 'reply-open-failed')

    const noAgent = await sendTest(undefined)
    assert.equal(noAgent.ok, true)
    await waitUntil(() => h.closes.length === 2)
    await store.flush()
    entry = (await store.list()).entries.find(item => item.taskId === noAgent.taskId)
    assert.equal(entry.kind, 'test-command')
    assert.equal(entry.status, 'cancelled')
    assert.equal(entry.closeReason, 'no-agent')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

function createClock(start = 1_000_000) {
  let now = start
  let nextId = 1
  const timers = new Map()
  const flushAsync = async () => {
    for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve))
  }
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const id = nextId++
      timers.set(id, { at: now + Math.max(0, Number(ms) || 0), fn })
      return id
    },
    clearTimeout(id) { timers.delete(id) },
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

test('real store: reply manager ignores a mismatched choice, records only the matching choice and then keeps replied', async () => {
  const { dir, file } = tempHistoryFile()
  try {
    const store = makeStore(file)
    await store.recordSent({
      taskId: 't-hist', kind: 'tool', title: 'T', message: 'M',
      replyEnabled: true, expectReply: true, questionId: 'q-1', sentAt: 100,
    })
    const clock = createClock(1000)
    const pulls = [
      {
        kind: 'message',
        text: JSON.stringify({
          kind: 'agent_choice', questionId: 'q-other', selectedOptionIds: ['o0'],
          text: '错题', notifyOnCompletion: false,
        }),
        messageId: 'm1', expiresAt: 1,
      },
      {
        kind: 'message',
        text: JSON.stringify({
          kind: 'agent_choice', questionId: 'q-1', selectedOptionIds: ['o0'],
          text: '', notifyOnCompletion: false,
        }),
        messageId: 'm2', expiresAt: 1,
      },
    ]
    let replyCalls = 0
    const manager = createReplyManager({
      client: {
        async pull() { return pulls.shift() },
        async close() { return { ok: true } },
      },
      getSettings: async () => ({ nickname: 'Nick', apiKey: KEY, enabled: true }),
      pollIntervalMs: 60_000,
      replyWaitMs: 600_000,
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      logger: noopLogger,
      history: store,
    })
    manager.open({
      sessionId: 's1',
      taskId: 't-hist',
      questionId: 'q-1',
      optionLabels: { o0: '匹配文案' },
      onReply: () => {
        replyCalls++
        return replyCalls === 1 ? 'continue' : 'stop'
      },
    })
    await clock.advance(60_000)
    await store.flush()
    let entry = (await store.list()).entries[0]
    assert.equal(replyCalls, 1)
    assert.equal(entry.replied, false)
    assert.equal(entry.replies.length, 0)
    assert.equal(entry.status, 'sent')

    await clock.advance(60_000)
    await store.flush()
    entry = (await store.list()).entries[0]
    assert.equal(replyCalls, 2)
    assert.equal(entry.replied, true)
    assert.equal(entry.status, 'replied')
    assert.equal(entry.replies.length, 1)
    assert.deepEqual(entry.replies[0].selectionLabels, ['匹配文案'])
    assert.equal(entry.closeReason, 'replied')
    assert.equal(typeof entry.closedAt, 'number')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
