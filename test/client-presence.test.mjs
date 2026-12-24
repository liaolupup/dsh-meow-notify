import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SOURCE = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8')

function createEventTarget() {
  const listeners = new Map()
  return {
    listeners,
    addEventListener(type, fn) {
      const list = listeners.get(type) || []
      list.push(fn)
      listeners.set(type, list)
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type) || []
      const next = list.filter(item => item !== fn)
      if (next.length > 0) listeners.set(type, next)
      else listeners.delete(type)
    },
    emit(type) {
      for (const fn of [...(listeners.get(type) || [])]) fn({ type })
    },
  }
}

function makePresenceEnv({
  initialFocused = true,
  initialVisible = true,
  withDom = true,
  uuid = 'test-client-uuid',
  sharedStorage,
} = {}) {
  let focused = initialFocused
  let visible = initialVisible
  const fetchCalls = []
  const intervals = new Map()
  let intervalSeq = 0
  const storage = sharedStorage || new Map()
  const windowTarget = createEventTarget()
  const documentTarget = createEventTarget()
  const sessionStorage = {
    getItem(key) { return storage.has(key) ? storage.get(key) : null },
    setItem(key, value) { storage.set(key, String(value)) },
  }
  const loaded = { definition: null }
  const window = Object.assign(windowTarget, {
    __ModuleLoader__: { load(definition) { loaded.definition = definition } },
    sessionStorage,
  })
  const document = documentTarget
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get() { return visible ? 'visible' : 'hidden' },
  })
  document.hasFocus = () => focused
  const fetch = async (url, options) => {
    fetchCalls.push({ url, options, body: JSON.parse(options.body) })
    return {}
  }
  const context = {
    window,
    navigator: { language: 'zh-CN' },
    console,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    fetch,
    sessionStorage,
    crypto: { randomUUID: () => uuid },
    setInterval(fn, ms) {
      const id = ++intervalSeq
      intervals.set(id, { fn, ms })
      return id
    },
    clearInterval(id) { intervals.delete(id) },
  }
  if (withDom) context.document = document
  vm.runInNewContext(SOURCE, context)
  assert.ok(loaded.definition)
  const React = {
    Fragment: 'Fragment',
    createElement() {},
    useState() {},
    useEffect() {},
    useCallback(fn) { return fn },
    useRef(value) { return { current: value } },
  }
  const effects = []
  loaded.definition.factory(() => React).apply({
    effect(fn, label) {
      const cleanup = fn()
      effects.push({ label, cleanup })
      return cleanup
    },
    locale: {
      register() {},
      bind(namespace) { return key => `${namespace}.${key}` },
    },
    slots: {
      inject(name, callback) { callback() },
      register() {},
    },
  })
  const presenceEffect = effects.find(entry => entry.label.includes('presence reporter'))
  return {
    window,
    document,
    windowTarget,
    documentTarget,
    fetchCalls,
    intervals,
    storage,
    effects,
    presenceEffect,
    setFocused(value) { focused = value },
    setVisible(value) { visible = value },
  }
}

test('apply installs the presence reporter, sends the initial focused state, and generates a fresh client id', () => {
  const env = makePresenceEnv()
  assert.equal(env.fetchCalls.length, 1)
  const call = env.fetchCalls[0]
  assert.equal(call.url, '/dsh-meow-notify/presence')
  assert.equal(call.options.method, 'POST')
  assert.equal(call.options.credentials, 'same-origin')
  assert.equal(call.options.headers['content-type'], 'application/json')
  assert.equal(call.options.headers.accept, 'application/json')
  assert.deepEqual(call.body, { clientId: 'test-client-uuid', focused: true })
  assert.equal(call.options.keepalive, false)
  assert.equal(env.storage.size, 0)
  assert.equal(typeof env.presenceEffect.cleanup, 'function')
})

test('two page loads sharing the same sessionStorage still get different client ids', () => {
  const sharedStorage = new Map()
  const first = makePresenceEnv({ uuid: 'page-a-uuid', sharedStorage })
  const second = makePresenceEnv({ uuid: 'page-b-uuid', sharedStorage })
  assert.equal(first.fetchCalls[0].body.clientId, 'page-a-uuid')
  assert.equal(second.fetchCalls[0].body.clientId, 'page-b-uuid')
  assert.notEqual(first.fetchCalls[0].body.clientId, second.fetchCalls[0].body.clientId)
  assert.equal(sharedStorage.size, 0)
})

test('focus, blur, visibilitychange, pageshow, and pagehide report the correct state', () => {
  const env = makePresenceEnv({ initialFocused: false, initialVisible: true })
  assert.deepEqual(env.fetchCalls[0].body, { clientId: 'test-client-uuid', focused: false })

  env.setFocused(true)
  env.windowTarget.emit('focus')
  assert.deepEqual(env.fetchCalls.at(-1).body, { clientId: 'test-client-uuid', focused: true })

  env.setFocused(false)
  env.windowTarget.emit('blur')
  assert.deepEqual(env.fetchCalls.at(-1).body, { clientId: 'test-client-uuid', focused: false })

  env.setFocused(true)
  env.windowTarget.emit('focus')
  assert.deepEqual(env.fetchCalls.at(-1).body, { clientId: 'test-client-uuid', focused: true })
  env.setVisible(false)
  env.documentTarget.emit('visibilitychange')
  assert.deepEqual(env.fetchCalls.at(-1).body, { clientId: 'test-client-uuid', focused: false })

  env.setVisible(true)
  env.documentTarget.emit('visibilitychange')
  assert.deepEqual(env.fetchCalls.at(-1).body, { clientId: 'test-client-uuid', focused: true })
  env.windowTarget.emit('pageshow')
  assert.deepEqual(env.fetchCalls.at(-1).body, { clientId: 'test-client-uuid', focused: true })

  env.windowTarget.emit('pagehide')
  const last = env.fetchCalls.at(-1)
  assert.deepEqual(last.body, { clientId: 'test-client-uuid', focused: false })
  assert.equal(last.options.keepalive, true)
})

test('the 10s heartbeat refreshes focus, reports a missed blur, and cleanup removes listeners and sends false', () => {
  const env = makePresenceEnv({ initialFocused: true })
  assert.equal(env.intervals.size, 1)
  const timer = [...env.intervals.values()][0]
  assert.equal(timer.ms, 10_000)

  timer.fn()
  assert.deepEqual(env.fetchCalls.at(-1).body, { clientId: 'test-client-uuid', focused: true })

  env.setFocused(false) // simulate a missed blur event
  timer.fn()
  assert.deepEqual(env.fetchCalls.at(-1).body, { clientId: 'test-client-uuid', focused: false })
  const callsAfterBlur = env.fetchCalls.length
  timer.fn() // already unfocused: no additional heartbeat report
  assert.equal(env.fetchCalls.length, callsAfterBlur)

  const cleanup = env.presenceEffect.cleanup
  cleanup()
  assert.equal(env.intervals.size, 0)
  assert.equal(env.windowTarget.listeners.size, 0)
  assert.equal(env.documentTarget.listeners.size, 0)
  const last = env.fetchCalls.at(-1)
  assert.deepEqual(last.body, { clientId: 'test-client-uuid', focused: false })
  assert.equal(last.options.keepalive, true)

  const callsAfterCleanup = env.fetchCalls.length
  env.windowTarget.emit('focus')
  env.setFocused(true)
  cleanup()
  assert.equal(env.fetchCalls.length, callsAfterCleanup)
})

test('loading and applying client.js without a DOM is a safe no-op for presence', () => {
  const env = makePresenceEnv({ withDom: false })
  assert.equal(env.fetchCalls.length, 0)
  assert.ok(env.presenceEffect)
  assert.equal(env.presenceEffect.cleanup, undefined)
})
