import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { resolveConfig, resolveHistoryFile } from '../lib/config.js'
import { createHistoryRecorder, createHistoryStore, releaseHistoryLock } from '../lib/history-store.js'

function tempHistoryFile(name = 'meow-notify-history.json') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-meow-history-'))
  return { dir, file: path.join(dir, name) }
}

function makeStore(file, options = {}) {
  const warnings = []
  const store = createHistoryStore({
    filePath: file,
    debounceMs: options.debounceMs ?? 0,
    logger: { debug() {}, info() {}, warn: (...args) => warnings.push(args.join(' ')), error() {} },
    ...options,
  })
  return { store, warnings }
}

const cleanup = dir => fs.rmSync(dir, { recursive: true, force: true })

const baseSent = {
  kind: 'tool',
  title: '标题',
  message: '正文',
}

test('recordSent stores the full bounded record, derives workspaceName, and round-trips through disk', async () => {
  const { dir, file } = tempHistoryFile()
  try {
    const { store } = makeStore(file, { now: () => 123_456_789 })
    await store.recordSent({
      ...baseSent,
      taskId: 'task-1',
      kind: 'approval',
      title: '审批标题',
      message: '审批正文',
      category: 'DSH 通知',
      replyEnabled: true,
      expectReply: true,
      questionId: 'q-1',
      sessionId: 'session-1',
      agentId: 'agent-1',
      sessionTitle: '会话标题',
      workspacePath: '/Users/me/project',
      apiKey: 'mw_must_never_be_stored',
    })
    const listed = await store.list()
    assert.equal(listed.total, 1)
    const entry = listed.entries[0]
    assert.equal(typeof entry.id, 'string')
    assert.ok(entry.id.length > 0)
    assert.equal(entry.taskId, 'task-1')
    assert.equal(entry.kind, 'approval')
    assert.equal(entry.title, '审批标题')
    assert.equal(entry.message, '审批正文')
    assert.equal(entry.category, 'DSH 通知')
    assert.equal(entry.replyEnabled, true)
    assert.equal(entry.expectReply, true)
    assert.equal(entry.questionId, 'q-1')
    assert.equal(entry.sentAt, 123_456_789)
    assert.equal(entry.sessionId, 'session-1')
    assert.equal(entry.agentId, 'agent-1')
    assert.equal(entry.sessionTitle, '会话标题')
    assert.equal(entry.workspacePath, '/Users/me/project')
    assert.equal(entry.workspaceName, 'project')
    assert.equal(entry.replied, false)
    assert.equal(entry.repliedAt, null)
    assert.deepEqual(entry.replies, [])
    assert.equal(entry.status, 'sent')
    assert.equal(entry.closedAt, null)
    assert.equal('apiKey' in entry, false)
    assert.equal(JSON.stringify(entry).includes('mw_'), false)

    await store.flush()
    const saved = JSON.parse(await fsp.readFile(file, 'utf8'))
    assert.equal(saved.version, 1)
    assert.equal(saved.entries.length, 1)
    assert.equal(saved.entries[0].taskId, 'task-1')
    assert.equal(fs.readdirSync(dir).filter(name => name.includes('.tmp')).length, 0)
    const stat = await fsp.stat(file)
    assert.equal(stat.mode & 0o777, 0o600)

    const reopened = makeStore(file).store
    const again = await reopened.list()
    assert.equal(again.total, 1)
    assert.equal(again.entries[0].title, '审批标题')
    assert.equal(again.entries[0].workspaceName, 'project')
    await reopened.flush()
  } finally {
    cleanup(dir)
  }
})

test('recordSent uses safe defaults for optional fields', async () => {
  const { dir, file } = tempHistoryFile()
  try {
    const { store } = makeStore(file, { now: () => 10 })
    await store.recordSent({ taskId: 't-default', kind: 'tool', title: 'T', message: 'M' })
    const entry = (await store.list()).entries[0]
    assert.equal(entry.replyEnabled, false)
    assert.equal(entry.expectReply, false)
    assert.equal(entry.replied, false)
    assert.equal(entry.repliedAt, null)
    assert.deepEqual(entry.replies, [])
    assert.equal(entry.status, 'sent')
    assert.equal(entry.closedAt, null)
    assert.equal('questionId' in entry, false)
    assert.equal('sessionId' in entry, false)
    assert.equal('workspaceName' in entry, false)
    await store.flush()
  } finally {
    cleanup(dir)
  }
})

test('recordReply appends every message, keeps the first repliedAt, and marks the task replied', async () => {
  const { dir, file } = tempHistoryFile()
  try {
    const { store } = makeStore(file)
    await store.recordSent({ ...baseSent, taskId: 't-reply', replyEnabled: true, expectReply: true })
    await store.recordReply('t-reply', { at: 100, text: '第一行\n第二行', selectionLabels: [] })
    await store.recordReply('t-reply', { at: 200, text: '补充', selectionLabels: ['允许一次'] })
    const entry = (await store.list()).entries[0]
    assert.equal(entry.replied, true)
    assert.equal(entry.repliedAt, 100)
    assert.equal(entry.status, 'replied')
    assert.equal(entry.replies.length, 2)
    assert.deepEqual(entry.replies[0], { at: 100, text: '第一行\n第二行', selectionLabels: [] })
    assert.deepEqual(entry.replies[1], { at: 200, text: '补充', selectionLabels: ['允许一次'] })

    await store.recordReply('missing-task', { at: 300, text: '不能新建记录' })
    const afterMissing = await store.list()
    assert.equal(afterMissing.total, 1)
    assert.equal(afterMissing.entries[0].replies.length, 2)

    await store.recordClosed('t-reply', 'closed')
    const closedEntry = (await store.list()).entries[0]
    assert.equal(closedEntry.replied, true)
    assert.equal(closedEntry.status, 'replied')
    assert.equal(closedEntry.closeReason, 'closed')
    assert.equal(typeof closedEntry.closedAt, 'number')
    await store.flush()
  } finally {
    cleanup(dir)
  }
})

test('recordClosed maps stop reasons without overriding a replied status', async () => {
  const { dir, file } = tempHistoryFile()
  try {
    const { store } = makeStore(file)
    const cases = [
      ['t-timeout', 'timeout', 'expired'],
      ['t-closed', 'closed', 'closed'],
      ['t-replaced', 'replaced', 'replaced'],
      ['t-host', 'host-settled', 'cancelled'],
      ['t-desktop', 'desktop-user-message', 'cancelled'],
      ['t-unknown', 'something-else', 'cancelled'],
      ['t-replied-reason', 'replied', 'replied'],
    ]
    for (const [taskId] of cases) {
      await store.recordSent({ ...baseSent, taskId, replyEnabled: true, expectReply: true })
    }
    for (const [taskId, reason] of cases) await store.recordClosed(taskId, reason)
    await store.recordSent({ ...baseSent, taskId: 't-replied', replyEnabled: true, expectReply: true })
    await store.recordReply('t-replied', { at: 50, text: '手机上已答' })
    await store.recordClosed('t-replied', 'closed')

    const byTask = new Map((await store.list({ limit: 100 })).entries.map(entry => [entry.taskId, entry]))
    for (const [taskId, reason, expected] of cases) {
      const entry = byTask.get(taskId)
      assert.equal(entry.status, expected, `${taskId} ${reason}`)
      assert.equal(entry.closeReason, reason)
      assert.equal(typeof entry.closedAt, 'number')
    }
    assert.equal(byTask.get('t-replied').replied, true)
    assert.equal(byTask.get('t-replied').status, 'replied')
    assert.equal(byTask.get('t-replied').closeReason, 'closed')
    await store.flush()
  } finally {
    cleanup(dir)
  }
})

test('trim keeps the newest maxEntries and historyMaxEntries is clamped to 50..5000', async () => {
  const { dir, file } = tempHistoryFile()
  try {
    const { store } = makeStore(file, { maxEntries: 10 })
    assert.equal(store.maxEntries, 50)
    for (let i = 1; i <= 55; i++) {
      await store.recordSent({ ...baseSent, taskId: `t-${i}`, title: `T${i}`, sentAt: i * 1000 })
    }
    const listed = await store.list({ limit: 500 })
    assert.equal(listed.total, 50)
    assert.equal(listed.entries[0].taskId, 't-55')
    assert.equal(listed.entries[49].taskId, 't-6')
    assert.equal(listed.entries.some(entry => entry.taskId === 't-5'), false)
    await store.flush()
    const saved = JSON.parse(await fsp.readFile(file, 'utf8'))
    assert.equal(saved.entries.length, 50)
    assert.equal(saved.entries[0].taskId, 't-55')

    const defaults = makeStore(path.join(dir, 'default.json')).store
    assert.equal(defaults.maxEntries, 500)
    assert.equal(makeStore(path.join(dir, 'big.json'), { maxEntries: 99999 }).store.maxEntries, 5000)

    assert.equal(resolveConfig({}).historyMaxEntries, 500)
    assert.equal(resolveConfig({ historyMaxEntries: 10 }).historyMaxEntries, 50)
    assert.equal(resolveConfig({ historyMaxEntries: 5001 }).historyMaxEntries, 5000)
    assert.equal(resolveConfig({ historyMaxEntries: 123.9 }).historyMaxEntries, 123)
    assert.equal(resolveConfig({ historyMaxEntries: '300' }).historyMaxEntries, 500)
  } finally {
    cleanup(dir)
  }
})

test('list sorts newest first, filters type/reply/q, paginates, and reports global counts', async () => {
  const { dir, file } = tempHistoryFile()
  try {
    const { store } = makeStore(file)
    const sent = entry => store.recordSent({
      ...baseSent,
      replyEnabled: true,
      expectReply: true,
      ...entry,
    })
    await sent({
      taskId: 'a', kind: 'approval', title: 'Alpha approval', message: 'approve me',
      workspacePath: '/w/ProjectOne', workspaceName: 'ProjectOne', sessionTitle: '季度报告', sentAt: 100,
    })
    await sent({
      taskId: 'b', kind: 'tool', title: 'Beta tool', message: 'BODY-BETA',
      workspacePath: '/w/Other', workspaceName: 'Other', sessionId: 'SESS-UNIQUE-XYZ', sentAt: 200,
      replyEnabled: false, expectReply: false,
    })
    await sent({
      taskId: 'c', kind: 'question', title: 'Gamma question', message: 'Question?',
      workspacePath: '/w/Third', workspaceName: 'Third', sentAt: 300,
    })
    await sent({
      taskId: 'd', kind: 'completion', title: 'Delta done', message: 'finished',
      workspacePath: '/w/Fourth', workspaceName: 'Fourth', sentAt: 400,
    })
    await sent({
      taskId: 'e', kind: 'tool', title: 'Epsilon', message: 'note',
      workspacePath: '/w/ProjectOne', workspaceName: 'ProjectOne', sentAt: 500,
      replyEnabled: false, expectReply: true,
    })
    await store.recordReply('c', { at: 350, text: '手机回复：projectone', selectionLabels: ['选项 A'] })

    const all = await store.list()
    assert.deepEqual(all.entries.map(entry => entry.taskId), ['e', 'd', 'c', 'b', 'a'])
    assert.equal(all.total, 5)
    assert.equal(all.limit, 100)
    assert.equal(all.offset, 0)
    assert.equal(all.hasMore, false)
    assert.deepEqual(all.counts, { total: 5, replied: 1, unreplied: 2, noReply: 2 })

    assert.deepEqual((await store.list({ type: 'approval,tool' })).entries.map(entry => entry.taskId), ['e', 'b', 'a'])
    assert.equal((await store.list({ type: ['approval'] })).total, 1)
    assert.deepEqual((await store.list({ reply: 'replied' })).entries.map(entry => entry.taskId), ['c'])
    assert.deepEqual((await store.list({ reply: 'unreplied' })).entries.map(entry => entry.taskId), ['d', 'a'])
    assert.deepEqual((await store.list({ reply: 'no-reply' })).entries.map(entry => entry.taskId), ['e', 'b'])
    assert.deepEqual((await store.list({ q: 'projectone' })).entries.map(entry => entry.taskId), ['e', 'c', 'a'])
    assert.deepEqual((await store.list({ q: 'BODY-beta' })).entries.map(entry => entry.taskId), ['b'])
    assert.deepEqual((await store.list({ q: '季度' })).entries.map(entry => entry.taskId), ['a'])
    assert.deepEqual((await store.list({ q: 'sess-unique' })).entries.map(entry => entry.taskId), ['b'])

    const page1 = await store.list({ limit: 2, offset: 0 })
    assert.deepEqual(page1.entries.map(entry => entry.taskId), ['e', 'd'])
    assert.equal(page1.total, 5)
    assert.equal(page1.hasMore, true)
    assert.equal(page1.limit, 2)
    const lastPage = await store.list({ limit: 2, offset: 4 })
    assert.deepEqual(lastPage.entries.map(entry => entry.taskId), ['a'])
    assert.equal(lastPage.hasMore, false)

    const clamped = await store.list({ limit: 99999, offset: -5 })
    assert.equal(clamped.limit, 500)
    assert.equal(clamped.offset, 0)
    const invalid = await store.list({ limit: 'abc', offset: 'oops', reply: 'bogus', type: '', q: '' })
    assert.equal(invalid.limit, 100)
    assert.equal(invalid.total, 5)
    assert.equal(invalid.entries.length, 5)
    await store.flush()
  } finally {
    cleanup(dir)
  }
})

test('a damaged history file starts empty, warns once, and is not deleted', async () => {
  const { dir, file } = tempHistoryFile()
  try {
    const raw = '{not valid json'
    await fsp.writeFile(file, raw, 'utf8')
    const { store, warnings } = makeStore(file)
    const first = await store.list()
    assert.equal(first.total, 0)
    assert.deepEqual(first.entries, [])
    await store.list()
    assert.equal(warnings.length, 1)
    assert.equal(await fsp.readFile(file, 'utf8'), raw)

    await store.recordSent({ ...baseSent, taskId: 'after-damage' })
    assert.equal((await store.list()).total, 1)
    assert.equal(warnings.length, 1)
    await store.flush()

    const badShape = path.join(dir, 'bad-shape.json')
    await fsp.writeFile(badShape, JSON.stringify({ version: 1, entries: 'nope' }), 'utf8')
    const bad = makeStore(badShape)
    assert.equal((await bad.store.list()).total, 0)
    assert.equal(bad.warnings.length, 1)

    const missing = makeStore(path.join(dir, 'missing.json'))
    assert.equal((await missing.store.list()).total, 0)
    assert.equal(missing.warnings.length, 0)
    await missing.store.flush()
  } finally {
    cleanup(dir)
  }
})

test('loaded entries are limited to known display fields so injected secrets are never exposed', async () => {
  const { dir, file } = tempHistoryFile()
  try {
    await fsp.writeFile(file, JSON.stringify({
      version: 1,
      entries: [{
        id: 'loaded-1',
        taskId: 'loaded-task',
        kind: 'tool',
        title: 'Loaded title',
        message: 'Loaded message',
        sentAt: 100,
        apiKey: 'mw_secret_value_must_not_be_returned',
        unknownField: 'should not be returned',
      }],
    }), 'utf8')
    const { store } = makeStore(file)
    const listed = await store.list()
    assert.equal(listed.total, 1)
    const entry = listed.entries[0]
    assert.equal(entry.title, 'Loaded title')
    assert.equal('apiKey' in entry, false)
    assert.equal('unknownField' in entry, false)
    assert.equal(JSON.stringify(listed).includes('mw_secret'), false)
  } finally {
    cleanup(dir)
  }
})

test('writes are debounced, flushed on demand, and concurrent records persist as valid JSON', async () => {
  const { dir, file } = tempHistoryFile()
  try {
    const { store } = makeStore(file, { debounceMs: 20 })
    await Promise.all(Array.from({ length: 20 }, (_, i) => store.recordSent({
      ...baseSent,
      taskId: `c-${i}`,
      title: `T${i}`,
      sentAt: i * 1000,
    })))
    await store.flush()
    let saved = JSON.parse(await fsp.readFile(file, 'utf8'))
    assert.equal(saved.entries.length, 20)
    assert.equal(saved.entries[0].taskId, 'c-19')
    assert.equal(fs.readdirSync(dir).filter(name => name.includes('.tmp')).length, 0)

    await store.recordSent({ ...baseSent, taskId: 'late', sentAt: 999_999 })
    const waitStarted = Date.now()
    for (;;) {
      try {
        saved = JSON.parse(await fsp.readFile(file, 'utf8'))
      } catch {
        saved = null
      }
      if (saved && saved.entries.length === 21) break
      if (Date.now() - waitStarted > 2000) break
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(saved.entries.length, 21)
    assert.equal(saved.entries[0].taskId, 'late')
    await store.flush()
    assert.equal(JSON.parse(await fsp.readFile(file, 'utf8')).entries.length, 21)
  } finally {
    cleanup(dir)
  }
})

test('createHistoryRecorder swallows sync and async history failures and warns once', async () => {
  let calls = 0
  const warnings = []
  const history = {
    recordClosed() {
      calls++
      throw new Error('sync boom')
    },
    recordReply() {
      calls++
      return Promise.reject(new Error('async boom'))
    },
  }
  const record = createHistoryRecorder(history, { warn: (...args) => warnings.push(args.join(' ')) })
  record('recordClosed', 't1', 'closed')
  record('recordClosed', 't2', 'closed')
  record('recordReply', 't1', { at: 1, text: 'x' })
  record('missingMethod', 't1')
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(calls, 3)
  assert.equal(warnings.length, 1)
  const none = createHistoryRecorder(undefined, {})
  none('recordSent', {})
})

test('historyFile defaults to $DSH_HOME and accepts an absolute, relative, or ~ override', () => {
  assert.equal(
    resolveHistoryFile({ config: {}, env: { DSH_HOME: '/x/dsh' }, homeDir: '/home/me' }),
    path.join('/x/dsh', 'meow-notify-history.json'),
  )
  assert.equal(
    resolveHistoryFile({ config: {}, env: {}, homeDir: '/home/me' }),
    path.join('/home/me', '.dsh', 'meow-notify-history.json'),
  )
  assert.equal(
    resolveHistoryFile({ config: { historyFile: '/tmp/custom.json' }, env: {}, homeDir: '/home/me' }),
    '/tmp/custom.json',
  )
  assert.equal(
    resolveHistoryFile({ config: { historyFile: '~/custom.json' }, env: {}, homeDir: '/home/me' }),
    '/home/me/custom.json',
  )
  assert.equal(
    resolveHistoryFile({ config: { historyFile: 'histories/my.json' }, env: {}, homeDir: '/home/me' }),
    path.resolve('/home/me', 'histories/my.json'),
  )
  assert.equal(resolveConfig({}).historyFile, undefined)
  assert.equal(resolveConfig({ historyFile: '  /tmp/a.json  ' }).historyFile, '/tmp/a.json')
})

test('replies are deeply sanitized and capped on load and when appended', async () => {
  const { dir, file } = tempHistoryFile()
  try {
    const loadedReplies = Array.from({ length: 60 }, (_, i) => ({
      at: i,
      text: i === 59 ? 'y'.repeat(5000) : `r${i}`,
      selectionLabels: ['A', { nested: true }, 7],
      secret: `secret-${i}`,
      extra: { deep: true },
    }))
    await fsp.writeFile(file, JSON.stringify({
      version: 1,
      entries: [{
        id: 'e-replies', taskId: 't-replies', kind: 'tool', title: 'T', message: 'M', sentAt: 1,
        replied: true, status: 'replied', replies: loadedReplies,
      }],
    }), 'utf8')
    const { store } = makeStore(file)
    let entry = (await store.list()).entries[0]
    assert.equal(entry.replies.length, 50)
    for (const reply of entry.replies) {
      assert.deepEqual(Object.keys(reply).sort(), ['at', 'selectionLabels', 'text'])
      assert.equal(typeof reply.text, 'string')
      assert.equal(reply.selectionLabels.every(label => typeof label === 'string'), true)
      assert.equal(reply.secret, undefined)
      assert.equal(reply.extra, undefined)
    }
    assert.equal(entry.replies.at(-1).text.length, 4096)
    assert.equal(JSON.stringify(entry).includes('secret-'), false)

    await store.recordReply('t-replies', {
      at: 9999,
      text: 'z'.repeat(6000),
      selectionLabels: ['B', { bad: true }, 12, 'C'],
      secret: 'must-not-appear',
    })
    entry = (await store.list()).entries[0]
    assert.equal(entry.replies.length, 50)
    const last = entry.replies.at(-1)
    assert.deepEqual(Object.keys(last).sort(), ['at', 'selectionLabels', 'text'])
    assert.equal(last.at, 9999)
    assert.equal(last.text.length, 4096)
    assert.deepEqual(last.selectionLabels, ['B', 'C'])
    assert.equal(JSON.stringify(entry).includes('must-not-appear'), false)
    await store.flush()
  } finally {
    cleanup(dir)
  }
})

test('two store instances writing the same file merge distinct taskIds and later writes keep the other instance data', async () => {
  const { dir, file } = tempHistoryFile()
  try {
    const a = makeStore(file, { now: () => 100 }).store
    const b = makeStore(file, { now: () => 200 }).store
    await a.recordSent({ ...baseSent, taskId: 'a1', sentAt: 100 })
    await b.recordSent({ ...baseSent, taskId: 'b1', sentAt: 200 })
    await Promise.all([a.flush(), b.flush()])

    const reopened = makeStore(file).store
    assert.deepEqual((await reopened.list()).entries.map(entry => entry.taskId), ['b1', 'a1'])
    await reopened.flush()

    await a.recordSent({ ...baseSent, taskId: 'a2', sentAt: 300 })
    await a.flush()
    const afterLaterWrite = await makeStore(file).store.list()
    assert.deepEqual(afterLaterWrite.entries.map(entry => entry.taskId), ['a2', 'b1', 'a1'])
  } finally {
    cleanup(dir)
  }
})

test('same-task fields merge monotonically: replies are deduped, first repliedAt wins, closed fields survive, replied status wins', async () => {
  const { dir, file } = tempHistoryFile()
  try {
    const a = makeStore(file, { now: () => 600 }).store
    await a.recordSent({
      ...baseSent, taskId: 'same-task', replyEnabled: true, expectReply: true, sentAt: 100,
    })
    await a.flush()
    const b = makeStore(file, { now: () => 500 }).store
    // Both instances observed the original entry before either reply lands.
    await b.list()

    await a.recordReply('same-task', { at: 200, text: 'same', selectionLabels: ['A'] })
    await b.recordReply('same-task', { at: 200, text: 'same', selectionLabels: ['A'] })
    await b.recordReply('same-task', { at: 300, text: 'from B', selectionLabels: ['B'] })
    await b.recordClosed('same-task', 'closed')
    await b.flush()
    await a.flush()

    const entry = (await makeStore(file).store.list()).entries[0]
    assert.equal(entry.replied, true)
    assert.equal(entry.status, 'replied')
    assert.equal(entry.repliedAt, 200)
    assert.deepEqual(entry.replies.map(reply => reply.text), ['same', 'from B'])
    assert.deepEqual(entry.replies.map(reply => reply.selectionLabels), [['A'], ['B']])
    assert.equal(typeof entry.closedAt, 'number')
    assert.equal(entry.closeReason, 'closed')
  } finally {
    cleanup(dir)
  }
})

test('a held file lock times out without hanging, warns, and a later flush after release writes the pending data', async () => {
  const { dir, file } = tempHistoryFile()
  try {
    const lockPath = `${file}.lock`
    await fsp.writeFile(lockPath, 'held by another writer', 'utf8')
    const { store, warnings } = makeStore(file, {
      lockTimeoutMs: 30, lockRetryMs: 5, lockStaleMs: 60_000,
    })
    await store.recordSent({ ...baseSent, taskId: 'after-lock-timeout' })
    const started = Date.now()
    await store.flush()
    assert.ok(Date.now() - started < 1000, 'lock timeout should be short and bounded')
    assert.equal(fs.existsSync(file), false)
    assert.ok(warnings.length >= 1)
    assert.equal(await fsp.readFile(lockPath, 'utf8'), 'held by another writer')

    await fsp.unlink(lockPath)
    await store.flush()
    const saved = JSON.parse(await fsp.readFile(file, 'utf8'))
    assert.equal(saved.entries.length, 1)
    assert.equal(saved.entries[0].taskId, 'after-lock-timeout')
    assert.equal(fs.existsSync(lockPath), false)
  } finally {
    cleanup(dir)
  }
})

test('a stale lock directory that cannot be removed is treated as held: bounded flush, warning, and retry succeeds after removal', async () => {
  const { dir, file } = tempHistoryFile()
  try {
    const lockPath = `${file}.lock`
    await fsp.mkdir(lockPath)
    const old = new Date(Date.now() - 60_000)
    await fsp.utimes(lockPath, old, old)
    const { store, warnings } = makeStore(file, {
      lockTimeoutMs: 50, lockRetryMs: 5, lockStaleMs: 1000,
    })
    await store.recordSent({ ...baseSent, taskId: 'stale-directory-blocker' })
    const started = Date.now()
    await store.flush()
    const elapsed = Date.now() - started
    assert.ok(elapsed < 1500, `flush must be bounded, took ${elapsed}ms`)
    assert.ok(warnings.length >= 1)
    assert.equal(fs.existsSync(file), false)
    assert.equal(fs.statSync(lockPath).isDirectory(), true)

    await fsp.rm(lockPath, { recursive: true, force: true })
    await store.flush()
    const saved = JSON.parse(await fsp.readFile(file, 'utf8'))
    assert.equal(saved.entries[0].taskId, 'stale-directory-blocker')
    assert.equal(fs.existsSync(lockPath), false)
  } finally {
    cleanup(dir)
  }
})

test('releaseHistoryLock does not remove a mismatched, empty, or unreadable lock, but removes its own token', async () => {
  const { dir, file } = tempHistoryFile()
  try {
    const lockPath = `${file}.lock`
    await fsp.writeFile(lockPath, '{broken', 'utf8')
    assert.equal(await releaseHistoryLock(lockPath, 'mine'), false)
    assert.equal(fs.existsSync(lockPath), true)

    await fsp.writeFile(lockPath, JSON.stringify({ token: 'another-writer' }), 'utf8')
    assert.equal(await releaseHistoryLock(lockPath, 'mine'), false)
    assert.equal(JSON.parse(await fsp.readFile(lockPath, 'utf8')).token, 'another-writer')

    await fsp.writeFile(lockPath, JSON.stringify({ token: '' }), 'utf8')
    assert.equal(await releaseHistoryLock(lockPath, 'mine'), false)
    assert.equal(fs.existsSync(lockPath), true)

    await fsp.writeFile(lockPath, JSON.stringify({ token: 'mine' }), 'utf8')
    assert.equal(await releaseHistoryLock(lockPath, 'mine'), true)
    assert.equal(fs.existsSync(lockPath), false)
  } finally {
    cleanup(dir)
  }
})

test('a stale lock is cleaned up and normal writers do not leave the lock behind', async () => {
  const { dir, file } = tempHistoryFile()
  try {
    const lockPath = `${file}.lock`
    await fsp.writeFile(lockPath, 'stale', 'utf8')
    const old = new Date(Date.now() - 60_000)
    await fsp.utimes(lockPath, old, old)
    const { store, warnings } = makeStore(file, {
      lockStaleMs: 1000, lockTimeoutMs: 200, lockRetryMs: 5,
    })
    await store.recordSent({ ...baseSent, taskId: 'after-stale-lock' })
    await store.flush()
    assert.equal(warnings.length, 0)
    const saved = JSON.parse(await fsp.readFile(file, 'utf8'))
    assert.equal(saved.entries[0].taskId, 'after-stale-lock')
    assert.equal(fs.existsSync(lockPath), false)
  } finally {
    cleanup(dir)
  }
})
