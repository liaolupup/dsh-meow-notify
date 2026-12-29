import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const KEY = 'mw_abcdefghijklmnopqrstuv'
const SETTINGS_KEY = 'dsh-meow-notify/settings'
const API_KEY_KEY = 'dsh-meow-notify/api-key'
const MISSING_SECRET_FILE = '/tmp/dsh-meow-notify-test-secret-does-not-exist.json'
const TEST_HISTORY_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-meow-notify-history-tests-'))
let historyFileSeq = 0
function newHistoryFile() {
  return path.join(TEST_HISTORY_DIR, `history-${++historyFileSeq}.json`)
}

function createFakeCredentials(initial = {}) {
  const records = new Map(Object.entries(initial))
  return {
    records,
    async readRecord(key) {
      return records.get(key)
    },
    async modifyRecord(key, mutate) {
      const next = await mutate(records.get(key))
      if (next !== undefined) records.set(key, next)
      return next ?? records.get(key)
    },
    async deleteRecord(key) {
      records.delete(key)
    },
  }
}

function createFakeCtx(credentials = createFakeCredentials()) {
  const events = []
  const tools = []
  const commands = []
  const routes = []
  const injects = []
  const disposers = []
  const agents = new Map()
  const agentsService = { get: (id) => agents.get(id) }

  const registerEffect = (fn) => {
    const result = fn()
    if (typeof result === 'function') disposers.push(result)
    return result
  }

  const child = {
    commands: {
      register(definition) {
        commands.push(definition)
        return () => {}
      },
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
    effect: registerEffect,
    get(name) {
      if (name === 'credentials') return credentials
      if (name === 'agents') return agentsService
      return undefined
    },
  }

  const ctx = {
    get(name) {
      if (name === 'credentials') return credentials
      if (name === 'agents') return agentsService
      return undefined
    },
    on(name, listener, options) {
      events.push({ name, listener, options })
      return () => {}
    },
    tools: {
      register(tool) {
        tools.push(tool)
        return () => true
      },
    },
    effect: registerEffect,
    inject(deps, callback) {
      injects.push([...deps])
      return callback(child)
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  }
  return { ctx, events, tools, commands, routes, injects, disposers, credentials, agents, agentsService }
}

function makeAgent(sessionId = 'session-1', { subagent = false } = {}) {
  return {
    id: `agent-${sessionId}`,
    session: { id: sessionId, header: subagent ? { origin: 'subagent' } : {} },
    status: 'idle',
    steer() {},
    followup() {},
  }
}

async function withMeowServer(fn) {
  const state = { pushes: [], closes: [], pulls: [], other: [] }
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
    })
    req.on('end', () => {
      let body = {}
      try {
        body = raw ? JSON.parse(raw) : {}
      } catch {
        body = {}
      }
      if (req.url === '/agent/tasks/close') {
        state.closes.push(body)
        res.writeHead(204)
        res.end()
        return
      }
      if (req.url === '/agent/replies/pull') {
        state.pulls.push(body)
        res.writeHead(204)
        res.end()
        return
      }
      state.pushes.push({ url: req.url, body, authorization: req.headers.authorization })
      res.writeHead(200, {
        'content-type': 'application/json',
        'X-MeoW-Reply-Enabled': 'true',
        'X-MeoW-Reply-Question-Id': 'q-test',
      })
      res.end(JSON.stringify({ data: true, status: 200 }))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  try {
    return await fn({ baseUrl, state })
  } finally {
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
  }
}

async function withFakeRoutes(routes, fn) {
  const server = http.createServer(async (req, res) => {
    try {
      const pathname = new URL(req.url, 'http://localhost').pathname
      const route = routes.find(entry => entry.kind === 'exact' && entry.path === pathname)
      if (!route) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'not found' }))
        return
      }
      await route.handler(req, res)
    } catch {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false }))
      }
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  try {
    return await fn(baseUrl)
  } finally {
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
  }
}

async function cleanupDisposers(disposers) {
  for (const dispose of disposers.splice(0).reverse()) {
    try {
      const result = dispose()
      if (result && typeof result.then === 'function') await result
    } catch {
      // Cleanup in tests must not mask the real assertion.
    }
  }
}

async function loadPlugin() {
  return import('../index.js')
}

test('manifest, locales, icon, cordis patch, and client syntax satisfy the bundle contract', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.name, 'dsh-meow-notify')
  assert.equal(pkg.version, '1.0.3')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.exports['.'], './index.js')
  assert.equal(pkg.exports['./client'], './client.js')
  assert.equal(pkg.exports['./locale/*.json'], './locale/*.json')
  assert.equal(pkg.exports['./icon'], './icon.svg')
  for (const entry of ['index.js', 'client.js', 'lib', 'cordis.patch.yml', 'locale', 'README.md', 'icon.svg', 'LICENSE', 'docs', 'index.json', 'scripts']) {
    assert.ok(pkg.files.includes(entry), `files must include ${entry}`)
  }
  assert.equal(pkg.dsh.manifestVersion, 1)
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.equal(pkg.dsh.client.immediately, true)
  assert.deepEqual(pkg.dsh.client.inject, [
    '@deepseek-ai/dsh-client-locale',
    '@deepseek-ai/dsh-client-ui-plugin-manager',
    '@deepseek-ai/dsh-client-ui-workspace',
  ])
  assert.equal(pkg.dependencies, undefined)
  for (const name of ['zh', 'en']) {
    const locale = JSON.parse(fs.readFileSync(path.join(ROOT, 'locale', `${name}.json`), 'utf8'))
    assert.equal(typeof locale.meta.title, 'string')
    assert.ok(locale.meta.title.length > 0)
    assert.equal(typeof locale.meta.description, 'string')
    assert.ok(locale.meta.description.length > 0)
    assert.equal(typeof locale.meta.detail, 'string')
    assert.ok(locale.meta.detail.endsWith('.md'))
    assert.equal(fs.existsSync(path.join(ROOT, locale.meta.detail)), true)
  }
  const zh = JSON.parse(fs.readFileSync(path.join(ROOT, 'locale', 'zh.json'), 'utf8'))
  assert.ok(zh.meta.title.includes('MeoW'))
  const readmePath = path.join(ROOT, 'README.md')
  assert.equal(fs.existsSync(readmePath), true)
  assert.ok(fs.statSync(readmePath).size > 100)
  assert.equal(fs.existsSync(path.join(ROOT, 'docs')), true)
  assert.equal(fs.readFileSync(readmePath, 'utf8').includes('docs/DETAIL.md'), true)

  const icon = fs.readFileSync(path.join(ROOT, 'icon.svg'), 'utf8')
  assert.ok(icon.trimStart().startsWith('<svg'))
  assert.ok(icon.includes('xmlns="http://www.w3.org/2000/svg"'))
  assert.ok(icon.includes('viewBox="0 0 36 36"'))
  assert.ok(Buffer.byteLength(icon, 'utf8') < 256 * 1024)
  assert.ok(!/<script|<foreignObject|<style|\son[a-z]+\s*=/i.test(icon))

  const patch = fs.readFileSync(path.join(ROOT, 'cordis.patch.yml'), 'utf8')
  assert.ok(patch.includes('- insert:'))
  assert.ok(patch.includes('id: dsh-meow-notify'))
  assert.ok(patch.includes('name: dsh-meow-notify'))
  assert.ok(!patch.includes('config:'))

  const check = spawnSync(process.execPath, ['--check', path.join(ROOT, 'client.js')], { encoding: 'utf8' })
  assert.equal(check.status, 0, check.stderr)
})

test('client.js registers a localized plugins.bundle.config panel keyed by the bundle package name', () => {
  const source = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8')
  let loaded
  const window = { __ModuleLoader__: { load(definition) { loaded = definition } } }
  vm.runInNewContext(source, { window, navigator: { language: 'zh-CN' }, console })
  assert.equal(loaded.id, 'dsh-meow-notify')
  assert.equal(typeof loaded.factory, 'function')
  const ReactStub = {
    createElement: () => null,
    useState: (value) => [value, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useRef: (value) => ({ current: value }),
    Fragment: 'fragment',
  }
  const plugin = loaded.factory((name) => {
    assert.equal(name, 'react')
    return ReactStub
  })
  assert.ok(plugin)
  assert.deepEqual(Array.from(plugin.inject), ['slots', 'locale'])
  const localeRegistrations = []
  const slotRegistrations = []
  const slotInjects = []
  const disposers = []
  const ctx = {
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    locale: {
      register(namespace, dictionaries) {
        localeRegistrations.push({ namespace, dictionaries })
        return () => {}
      },
      bind(namespace) {
        return (key) => `${namespace}.${key}`
      },
    },
    slots: {
      inject(name, callback) {
        slotInjects.push(name)
        return callback()
      },
      register(options, component) {
        slotRegistrations.push({ options, component })
        return () => {}
      },
    },
  }
  plugin.apply(ctx)
  assert.equal(localeRegistrations.length, 1)
  assert.equal(localeRegistrations[0].namespace, 'dsh-meow-notify')
  assert.equal(typeof localeRegistrations[0].dictionaries.zh, 'object')
  assert.equal(typeof localeRegistrations[0].dictionaries.en, 'object')
  assert.deepEqual(Object.keys(localeRegistrations[0].dictionaries.zh).sort(), Object.keys(localeRegistrations[0].dictionaries.en).sort())
  assert.deepEqual(slotInjects, ['plugins.bundle.config'])
  assert.equal(slotRegistrations.length, 1, 'settings and history share one MeoW settings page')
  const settingsSlot = slotRegistrations.find(entry => entry.options.name === 'plugins.bundle.config')
  assert.ok(settingsSlot)
  assert.equal(settingsSlot.options.key, 'dsh-meow-notify')
  assert.equal(settingsSlot.options.locale, 'dsh-meow-notify')
  assert.equal(settingsSlot.options.id, undefined)
  assert.equal(settingsSlot.options.order, undefined)
  assert.equal(settingsSlot.options.label, undefined)
  assert.equal(typeof settingsSlot.component, 'function')
  assert.equal(slotRegistrations.some(entry => entry.options.name === 'settings.section'), false, 'the Settings page no longer lists MeoW')
  assert.equal(slotRegistrations.find(entry => entry.options.id === 'meow-notify-history'), undefined)
  assert.equal(typeof plugin.__test.MeowSettings, 'function')
  assert.equal(typeof plugin.__test.MeowHistory, 'function')
  const zhDictionary = localeRegistrations[0].dictionaries.zh
  const enDictionary = localeRegistrations[0].dictionaries.en
  assert.equal(zhDictionary['history.nav'], '通知历史')
  assert.equal(enDictionary['history.nav'], 'Notification history')
  assert.ok(Object.keys(zhDictionary).filter(key => key.startsWith('history.')).length >= 20)
})

test('apply registers the waterfall hooks with prepend, tool, commands, routes, and cleanup', async () => {
  const fake = createFakeCtx()
  const plugin = await loadPlugin()
  assert.equal(plugin.name, 'dsh-meow-notify')
  assert.deepEqual(plugin.inject, ['tools'])
  await plugin.apply(fake.ctx, { secretsFile: MISSING_SECRET_FILE, historyFile: newHistoryFile(), debounceMs: 5 })

  const eventNames = fake.events.map(event => event.name)
  for (const name of ['approval/request', 'user-questions/request', 'session/event', 'goal/changed', 'agent/disposed']) {
    assert.ok(eventNames.includes(name), `missing event ${name}`)
  }
  for (const name of ['approval/request', 'user-questions/request']) {
    const event = fake.events.find(entry => entry.name === name)
    assert.equal(event.options?.prepend, true)
    assert.equal(typeof event.listener, 'function')
  }
  assert.equal(fake.tools.length, 1)
  assert.equal(fake.tools[0].name, 'meow_notify')
  assert.ok(fake.tools[0].description.includes('MeoW'))
  assert.ok(fake.tools[0].description.includes('限频'))
  assert.ok(fake.tools[0].description.includes('foreground'))
  const params = fake.tools[0].parameters
  assert.equal(params.type, 'object')
  assert.equal(params.properties.title.type, 'string')
  assert.equal(params.properties.message.type, 'string')
  assert.ok(params.properties.expectReply)
  assert.ok(params.properties.options)
  assert.ok(params.required.includes('title'))
  assert.ok(params.required.includes('message'))
  assert.equal(fake.commands.length, 1)
  assert.equal(fake.commands[0].name, 'meow')
  assert.deepEqual(fake.routes.map(route => route.path).sort(), [
    '/dsh-meow-notify/config',
    '/dsh-meow-notify/history',
    '/dsh-meow-notify/presence',
    '/dsh-meow-notify/test',
  ])
  assert.deepEqual(fake.injects.map(deps => deps.join(',')).sort(), ['commands', 'webServer'])
  assert.ok(fake.disposers.length >= 1)

  const rendered = fake.tools[0].output.render({}, { sent: true, replyEnabled: false })
  assert.equal(Array.isArray(rendered), true)
  assert.equal(rendered[0].type, 'text')
  assert.deepEqual(JSON.parse(rendered[0].text), { sent: true, replyEnabled: false })

  await cleanupDisposers(fake.disposers)
})

test('meow_notify tool rejects missing agents, subagents, disabled, unconfigured, muted, and rate-limited calls', async () => {
  const originalNickname = process.env.MEOW_AGENT_NICKNAME
  const originalKey = process.env.MEOW_AGENT_API_KEY
  delete process.env.MEOW_AGENT_NICKNAME
  delete process.env.MEOW_AGENT_API_KEY
  try {
    await withMeowServer(async ({ baseUrl, state }) => {
      const fake = createFakeCtx()
      const plugin = await loadPlugin()
      await plugin.apply(fake.ctx, {
        secretsFile: MISSING_SECRET_FILE,
        historyFile: newHistoryFile(),
        baseUrl,
        manageBaseUrl: baseUrl,
        llmMinIntervalSec: 90,
      })
      const tool = fake.tools[0]
      const command = fake.commands[0]
      const rootAgent = makeAgent('session-1')
      const exec = { agent: rootAgent, signal: new AbortController().signal }
      const args = { title: '标题', message: '正文' }

      assert.deepEqual(await tool.execute(args, {}), { sent: false, reason: 'no_agent' })
      const sub = makeAgent('session-sub', { subagent: true })
      assert.deepEqual(await tool.execute(args, { agent: sub }), { sent: false, reason: 'subagent_unsupported' })

      fake.credentials.records.set(SETTINGS_KEY, { kind: 'grant', payload: { enabled: false } })
      assert.deepEqual(await tool.execute(args, exec), { sent: false, reason: 'disabled' })

      fake.credentials.records.set(SETTINGS_KEY, { kind: 'grant', payload: { enabled: true, nickname: 'Nick' } })
      assert.deepEqual(await tool.execute(args, exec), { sent: false, reason: 'not_configured' })
      assert.equal(state.pushes.length, 0)

      fake.credentials.records.set(API_KEY_KEY, { kind: 'api-key', key: KEY })
      const muted = await command.handler({ agent: rootAgent, rawInput: ' mute 5', attachments: [] })
      assert.equal(muted.kind, 'success')
      assert.deepEqual(await tool.execute(args, exec), { sent: false, reason: 'muted' })
      assert.equal(state.pushes.length, 0)
      const unmuted = await command.handler({ agent: rootAgent, rawInput: ' unmute', attachments: [] })
      assert.equal(unmuted.kind, 'success')

      const success = await tool.execute(args, exec)
      assert.deepEqual(success, { sent: true, replyEnabled: false })
      assert.equal(state.pushes.length, 1)
      assert.equal(state.pushes[0].body.title, '【DSH】 标题')
      assert.equal(state.pushes[0].body.msg, '正文')
      assert.equal('taskId' in state.pushes[0].body, false)
      assert.equal('replyOptions' in state.pushes[0].body, false)
      assert.equal(state.pushes[0].authorization, undefined)

      const limited = await tool.execute({ title: '另一条', message: '再试一次' }, exec)
      assert.equal(limited.sent, false)
      assert.equal(limited.reason, 'rate_limited')
      assert.ok(limited.retryAfterSec > 0)
      assert.equal(state.pushes.length, 1)

      // expectReply:false still sends but never polls or advertises replies.
      await cleanupDisposers(fake.disposers)
    })
  } finally {
    if (originalNickname !== undefined) process.env.MEOW_AGENT_NICKNAME = originalNickname
    if (originalKey !== undefined) process.env.MEOW_AGENT_API_KEY = originalKey
  }
})

test('meow_notify tool success with expectReply:false reports replyEnabled:false and does not open a reply task', async () => {
  await withMeowServer(async ({ baseUrl, state }) => {
    const fake = createFakeCtx()
    fake.credentials.records.set(SETTINGS_KEY, { kind: 'grant', payload: { enabled: true, nickname: 'Nick' } })
    fake.credentials.records.set(API_KEY_KEY, { kind: 'api-key', key: KEY })
    const plugin = await loadPlugin()
    await plugin.apply(fake.ctx, {
      baseUrl,
      manageBaseUrl: baseUrl,
      secretsFile: MISSING_SECRET_FILE,
      historyFile: newHistoryFile(),
    })
    const tool = fake.tools[0]
    const agent = makeAgent('session-2')
    const result = await tool.execute(
      { title: 'T', message: 'M', expectReply: false, options: ['A', 'B'] },
      { agent, signal: new AbortController().signal },
    )
    assert.deepEqual(result, { sent: true, replyEnabled: false })
    assert.equal(state.pushes.length, 1)
    assert.equal(state.pushes[0].body.replyOptions, undefined)
    await cleanupDisposers(fake.disposers)
  })
})

test('meow_notify with the tool reply rule on restores reply capability, options, authorization, and a remote task id', async () => {
  await withMeowServer(async ({ baseUrl, state }) => {
    const fake = createFakeCtx()
    fake.credentials.records.set(SETTINGS_KEY, {
      kind: 'grant',
      payload: { enabled: true, nickname: 'Nick', replyPolicy: { tool: true } },
    })
    fake.credentials.records.set(API_KEY_KEY, { kind: 'api-key', key: KEY })
    const plugin = await loadPlugin()
    await plugin.apply(fake.ctx, {
      baseUrl,
      manageBaseUrl: baseUrl,
      secretsFile: MISSING_SECRET_FILE,
      historyFile: newHistoryFile(),
    })
    const tool = fake.tools[0]
    const agent = makeAgent('session-tool-reply-enabled')
    const result = await tool.execute(
      { title: 'T', message: 'M', expectReply: true, options: ['A', 'B'] },
      { agent, signal: new AbortController().signal },
    )
    assert.deepEqual(result, { sent: true, replyEnabled: true })
    assert.equal(state.pushes.length, 1)
    assert.equal(state.pushes[0].authorization, `Bearer ${KEY}`)
    assert.equal(typeof state.pushes[0].body.taskId, 'string')
    assert.deepEqual(state.pushes[0].body.replyOptions.options.map(option => option.label), ['A', 'B'])
    await cleanupDisposers(fake.disposers)
  })
})

test('foreground presence posted to the live route suppresses meow_notify without consuming limiter, then unfocused resumes', async () => {
  await withMeowServer(async ({ baseUrl, state }) => {
    const historyFile = newHistoryFile()
    const fake = createFakeCtx()
    fake.credentials.records.set(SETTINGS_KEY, {
      kind: 'grant',
      payload: { enabled: true, nickname: 'Nick', replyPolicy: { tool: true } },
    })
    fake.credentials.records.set(API_KEY_KEY, { kind: 'api-key', key: KEY })
    const plugin = await loadPlugin()
    await plugin.apply(fake.ctx, {
      baseUrl,
      manageBaseUrl: baseUrl,
      secretsFile: MISSING_SECRET_FILE,
      historyFile,
    })
    const tool = fake.tools[0]
    await withFakeRoutes(fake.routes, async (routesUrl) => {
      const postPresence = (focused) => fetch(`${routesUrl}/dsh-meow-notify/presence`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ clientId: 'plugin-tab-1', focused }),
      })
      const on = await postPresence(true)
      assert.equal(on.status, 200)
      assert.deepEqual(await on.json(), { ok: true })
      const suppressed = await tool.execute(
        { title: '前台跳过', message: '正文', expectReply: true, options: ['A'] },
        { agent: makeAgent('session-focus-policy'), signal: new AbortController().signal },
      )
      assert.deepEqual(suppressed, { sent: false, reason: 'foreground' })
      assert.equal(state.pushes.length, 0)
      assert.equal(state.pulls.length, 0)

      const off = await postPresence(false)
      assert.equal(off.status, 200)
      const sent = await tool.execute(
        { title: '后台恢复', message: '正文', expectReply: true, options: ['A'] },
        { agent: makeAgent('session-focus-policy'), signal: new AbortController().signal },
      )
      assert.deepEqual(sent, { sent: true, replyEnabled: true })
      assert.equal(state.pushes.length, 1)
    })
    await cleanupDisposers(fake.disposers)
    if (fs.existsSync(historyFile)) {
      const saved = JSON.parse(fs.readFileSync(historyFile, 'utf8'))
      assert.equal(saved.entries.some(entry => entry.title === '前台跳过'), false)
    }
  })
})

test('foreground presence exempts scheduled automation meow_notify while ordinary and mixed-session calls remain suppressed', async () => {
  await withMeowServer(async ({ baseUrl, state }) => {
    const historyFile = newHistoryFile()
    const fake = createFakeCtx()
    fake.credentials.records.set(SETTINGS_KEY, {
      kind: 'grant',
      payload: { enabled: true, nickname: 'Nick' },
    })
    fake.credentials.records.set(API_KEY_KEY, { kind: 'api-key', key: KEY })
    const plugin = await loadPlugin()
    await plugin.apply(fake.ctx, {
      baseUrl,
      manageBaseUrl: baseUrl,
      secretsFile: MISSING_SECRET_FILE,
      historyFile,
    })
    const tool = fake.tools[0]
    const scheduledAgent = {
      ...makeAgent('session-scheduled'),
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
    const manualAgent = {
      ...makeAgent('session-manual'),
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
    const goalAgent = {
      ...makeAgent('session-goal'),
      session: {
        id: 'session-goal',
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
          { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '继续目标' }], source: { kind: 'goal' } } },
        ],
      },
    }
    const execFor = (agent) => ({ agent, signal: new AbortController().signal })
    await withFakeRoutes(fake.routes, async (routesUrl) => {
      const on = await fetch(`${routesUrl}/dsh-meow-notify/presence`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ clientId: 'plugin-tab-scheduled', focused: true }),
      })
      assert.equal(on.status, 200)
      assert.deepEqual(await on.json(), { ok: true })

      const scheduled = await tool.execute(
        { title: '定时自动化提醒', message: '自动化正文', expectReply: true, options: ['A'] },
        execFor(scheduledAgent),
      )
      assert.deepEqual(scheduled, { sent: true, replyEnabled: false })
      assert.equal(state.pushes.length, 1)
      assert.equal(state.pushes[0].body.title, '【DSH】 定时自动化提醒')
      assert.equal(state.pushes[0].body.replyOptions, undefined)
      assert.equal(state.pulls.length, 0)

      const manual = await tool.execute(
        { title: '手动会话提醒', message: '手动正文', automationOrigin: true },
        execFor(manualAgent),
      )
      assert.deepEqual(manual, { sent: false, reason: 'foreground' })
      const goal = await tool.execute(
        { title: '目标回合提醒', message: '目标正文', automationOrigin: true },
        execFor(goalAgent),
      )
      assert.deepEqual(goal, { sent: false, reason: 'foreground' })
      const legacy = await tool.execute(
        { title: '旧会话提醒', message: '旧正文' },
        execFor(makeAgent('session-legacy')),
      )
      assert.deepEqual(legacy, { sent: false, reason: 'foreground' })
      assert.equal(state.pushes.length, 1)
      assert.equal(state.pulls.length, 0)
    })
    await cleanupDisposers(fake.disposers)
    const saved = JSON.parse(fs.readFileSync(historyFile, 'utf8'))
    assert.equal(saved.entries.some(entry => entry.title === '【DSH】 定时自动化提醒'), true)
    assert.equal(saved.entries.some(entry => entry.title === '手动会话提醒'), false)
    assert.equal(saved.entries.some(entry => entry.title === '目标回合提醒'), false)
    assert.equal(saved.entries.some(entry => entry.title === '旧会话提醒'), false)
  })
})

test('/meow status, mute, unmute, invalid input, and test command messages never include the API key', async () => {
  await withMeowServer(async ({ baseUrl, state }) => {
    const fake = createFakeCtx()
    const plugin = await loadPlugin()
    await plugin.apply(fake.ctx, {
      baseUrl,
      manageBaseUrl: baseUrl,
      secretsFile: MISSING_SECRET_FILE,
      historyFile: newHistoryFile(),
      debounceMs: 5,
    })
    const command = fake.commands[0]
    const agent = makeAgent('session-cmd')
    const run = (rawInput) => command.handler({ agent, rawInput, attachments: [] })
    const texts = []
    const record = (result) => {
      assert.ok(result.kind === 'success' || result.kind === 'error')
      assert.equal(typeof result.text, 'string')
      texts.push(result.text)
      return result
    }

    const initial = record(await run(' status'))
    assert.equal(initial.kind, 'success')
    assert.ok(initial.text.includes('MeoW'))
    assert.ok(initial.text.includes('未配置'))
    const initialDefault = record(await run(''))
    assert.equal(initialDefault.kind, 'success')

    fake.credentials.records.set(SETTINGS_KEY, { kind: 'grant', payload: { enabled: true, nickname: 'Nick' } })
    fake.credentials.records.set(API_KEY_KEY, { kind: 'api-key', key: KEY })
    const configured = record(await run(' status'))
    assert.ok(configured.text.includes('已配置'))
    assert.ok(configured.text.includes('插件页设置'))
    assert.equal(configured.text.includes(KEY), false)

    const bad = record(await run(' mute abc'))
    assert.equal(bad.kind, 'error')
    const zero = record(await run(' mute 0'))
    assert.equal(zero.kind, 'error')
    const unknown = record(await run(' wat'))
    assert.equal(unknown.kind, 'error')
    assert.ok(unknown.text.includes('status'))

    const muted = record(await run(' mute 5'))
    assert.equal(muted.kind, 'success')
    assert.ok(muted.text.includes('5'))
    const mutedStatus = record(await run(' status'))
    assert.ok(mutedStatus.text.includes('静音'))
    const unmuted = record(await run(' unmute'))
    assert.equal(unmuted.kind, 'success')
    const unmutedStatus = record(await run(' status'))
    assert.ok(!unmutedStatus.text.includes('已静音'))

    const defaultMute = record(await run(' mute'))
    assert.equal(defaultMute.kind, 'success')
    assert.ok(defaultMute.text.includes('60'))
    record(await run(' unmute'))

    const testResult = record(await run(' test'))
    assert.equal(testResult.kind, 'success')
    assert.ok(testResult.text.includes('已发送'))
    assert.equal(state.pushes.length, 1)
    assert.equal(state.pushes[0].body.title.includes('测试'), true)
    assert.equal(state.pushes[0].body.title, '【DSH】 MeoW 通知测试')
    assert.equal(typeof state.pushes[0].body.taskId, 'string')
    assert.equal(state.pushes[0].authorization, `Bearer ${KEY}`)

    assert.equal(texts.every(text => !text.includes(KEY)), true)
    await cleanupDisposers(fake.disposers)
  })
})

test('/meow test reports a configuration error without sending when unconfigured', async () => {
  const fake = createFakeCtx()
  const plugin = await loadPlugin()
  await plugin.apply(fake.ctx, { secretsFile: MISSING_SECRET_FILE, historyFile: newHistoryFile(), debounceMs: 5 })
  const command = fake.commands[0]
  const result = await command.handler({ agent: makeAgent('session-unconfigured'), rawInput: ' test', attachments: [] })
  assert.equal(result.kind, 'error')
  assert.ok(result.text.includes('配置') || result.text.includes('未配置'))
  await cleanupDisposers(fake.disposers)
})

test('apply records a successful meow_notify send into the configured history file and flushes on unload', async () => {
  await withMeowServer(async ({ baseUrl, state }) => {
    const historyFile = newHistoryFile()
    const fake = createFakeCtx()
    fake.credentials.records.set(SETTINGS_KEY, {
      kind: 'grant',
      payload: { enabled: true, nickname: 'Nick' },
    })
    fake.credentials.records.set(API_KEY_KEY, { kind: 'api-key', key: KEY })
    const plugin = await loadPlugin()
    await plugin.apply(fake.ctx, {
      baseUrl,
      manageBaseUrl: baseUrl,
      secretsFile: MISSING_SECRET_FILE,
      historyFile,
      historyMaxEntries: 50,
    })
    const agent = makeAgent('session-history')
    agent.session.header.cwd = '/Users/me/historyproj'
    agent.session.snapshotEvents = () => [{ type: 'session/title', data: { title: '历史页面测试' } }]
    const result = await fake.tools[0].execute(
      { title: '历史测试标题', message: '历史测试正文', expectReply: false },
      { agent, signal: new AbortController().signal },
    )
    assert.deepEqual(result, { sent: true, replyEnabled: false })
    assert.equal(state.pushes.length, 1)
    await cleanupDisposers(fake.disposers)

    const saved = JSON.parse(fs.readFileSync(historyFile, 'utf8'))
    assert.equal(saved.version, 1)
    assert.equal(saved.entries.length, 1)
    const entry = saved.entries[0]
    assert.equal(entry.kind, 'tool')
    assert.equal(entry.title, '【DSH】 历史测试标题')
    assert.equal(entry.message, '历史测试正文')
    assert.equal(typeof entry.taskId, 'string')
    assert.equal(state.pushes[0].body.taskId, undefined)
    assert.equal(state.pushes[0].authorization, undefined)
    assert.equal(entry.replyEnabled, false)
    assert.equal(entry.expectReply, false)
    assert.equal(entry.workspacePath, '/Users/me/historyproj')
    assert.equal(entry.workspaceName, 'historyproj')
    assert.equal(entry.sessionTitle, '历史页面测试')
    assert.equal(entry.sessionId, 'session-history')
    assert.equal(entry.agentId, 'agent-session-history')
    assert.equal(entry.status, 'sent')
    assert.equal(JSON.stringify(saved).includes(KEY), false)
  })
})

test('saved custom and empty titlePrefix values flow from the settings record to MeoW payloads and history', async () => {
  for (const [index, [titlePrefix, expected]] of [
    ['【值班】', '【值班】 端到端标题'],
    ['', '端到端标题'],
  ].entries()) {
    await withMeowServer(async ({ baseUrl, state }) => {
      const historyFile = newHistoryFile()
      const fake = createFakeCtx()
      fake.credentials.records.set(SETTINGS_KEY, {
        kind: 'grant',
        payload: { enabled: true, nickname: 'Nick', titlePrefix },
      })
      fake.credentials.records.set(API_KEY_KEY, { kind: 'api-key', key: KEY })
      const plugin = await loadPlugin()
      await plugin.apply(fake.ctx, {
        baseUrl,
        manageBaseUrl: baseUrl,
        secretsFile: MISSING_SECRET_FILE,
        historyFile,
        historyMaxEntries: 50,
      })
      const agent = makeAgent(`session-prefix-${index}`)
      const result = await fake.tools[0].execute(
        { title: '端到端标题', message: '正文', expectReply: false },
        { agent, signal: new AbortController().signal },
      )
      assert.deepEqual(result, { sent: true, replyEnabled: false })
      assert.equal(state.pushes.length, 1)
      assert.equal(state.pushes[0].body.title, expected)
      await cleanupDisposers(fake.disposers)
      const saved = JSON.parse(fs.readFileSync(historyFile, 'utf8'))
      assert.equal(saved.entries.length, 1)
      assert.equal(saved.entries[0].title, expected)
    })
  }
})

test.after(() => {
  fs.rmSync(TEST_HISTORY_DIR, { recursive: true, force: true })
})
