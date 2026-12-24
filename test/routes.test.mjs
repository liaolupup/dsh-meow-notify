import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { EventEmitter } from 'node:events'

import { registerRoutes } from '../lib/routes.js'

const VIEW = { enabled: true, remoteDecisions: false, nickname: 'Nick', hasApiKey: true, source: 'settings' }

function createStore() {
  const store = {
    saves: [],
    fail: null,
    view: { ...VIEW },
    async getView() {
      return { ...this.view }
    },
    async save(patch) {
      this.saves.push(patch)
      if (this.fail) throw this.fail
      this.view = {
        ...this.view,
        ...(typeof patch.enabled === 'boolean' ? { enabled: patch.enabled } : {}),
        ...(typeof patch.remoteDecisions === 'boolean' ? { remoteDecisions: patch.remoteDecisions } : {}),
        ...(typeof patch.nickname === 'string' ? { nickname: patch.nickname } : {}),
        ...(typeof patch.apiKey === 'string' && patch.apiKey.length > 0 ? { hasApiKey: true } : {}),
        ...(patch.clearApiKey === true ? { hasApiKey: false } : {}),
      }
      return { ...this.view }
    },
  }
  return store
}

function createService(result = { ok: true, sent: true, replyEnabled: true }) {
  const service = {
    testCalls: 0,
    result,
    error: null,
    async sendTest() {
      this.testCalls++
      if (this.error) throw this.error
      return { ...this.result }
    },
  }
  return service
}

function createHistory(result = {
  entries: [],
  total: 0,
  offset: 0,
  limit: 100,
  hasMore: false,
  counts: { total: 0, replied: 0, unreplied: 0, noReply: 0 },
}) {
  return {
    queries: [],
    result,
    error: null,
    async list(query) {
      this.queries.push(query)
      if (this.error) throw this.error
      return this.result
    },
  }
}

function setup({ store = createStore(), service = createService(), inject = true, history = createHistory(), presence } = {}) {
  const routes = []
  const effectDisposers = []
  const child = {
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
    effect(fn, label) {
      const dispose = fn()
      effectDisposers.push(dispose)
      return dispose
    },
  }
  const injects = []
  const ctx = inject
    ? {
        inject(deps, callback) {
          injects.push(deps)
          callback(child)
          return { dispose() {} }
        },
      }
    : {
        webServer: child.webServer,
        effect: child.effect,
      }
  const logger = { debug() {}, info() {}, warn() {}, error() {} }
  const returned = registerRoutes({ ctx, store, service, history, presence, logger })
  return { routes, store, service, history, injects, returned, effectDisposers }
}

async function withRouteServer(routes, fn) {
  const server = http.createServer(async (req, res) => {
    try {
      const path = new URL(req.url, 'http://localhost').pathname
      const route = routes.find(entry => entry.kind === 'exact' && entry.path === path)
      if (!route) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'not found' }))
        return
      }
      await route.handler(req, res)
    } catch {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'test server failure' }))
      }
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}`
  try {
    await fn(url)
  } finally {
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
  }
}

test('registerRoutes installs exact routes through ctx.inject(["webServer"]) and keeps default auth', () => {
  const { routes, injects } = setup()
  assert.deepEqual(injects, [['webServer']])
  assert.deepEqual(routes.map(route => route.path).sort(), [
    '/dsh-meow-notify/config',
    '/dsh-meow-notify/history',
    '/dsh-meow-notify/presence',
    '/dsh-meow-notify/test',
  ])
  for (const route of routes) {
    assert.equal(route.kind, 'exact')
    assert.equal(typeof route.handler, 'function')
    assert.equal('auth' in route, false)
    assert.equal('policy' in route, false)
    assert.equal('resource' in route, false)
  }
})

test('registerRoutes falls back to ctx.webServer when ctx.inject is unavailable', () => {
  const { routes } = setup({ inject: false })
  assert.equal(routes.length, 4)
})

test('POST /dsh-meow-notify/presence reports a valid focused flag and accepts false', async () => {
  const presence = {
    reports: [],
    report(input) {
      this.reports.push(input)
      return true
    },
  }
  const { routes } = setup({ presence })
  await withRouteServer(routes, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/dsh-meow-notify/presence`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clientId: 'tab_1', focused: true }),
    })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true })
    assert.deepEqual(presence.reports, [{ clientId: 'tab_1', focused: true }])

    const blurred = await fetch(`${baseUrl}/dsh-meow-notify/presence`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clientId: 'tab_1', focused: false }),
    })
    assert.equal(blurred.status, 200)
    assert.deepEqual(await blurred.json(), { ok: true })
    assert.deepEqual(presence.reports[1], { clientId: 'tab_1', focused: false })
  })
})

test('presence route rejects non-POST, bad JSON, missing/mistyped fields, and tracker-rejected reports', async () => {
  const presence = {
    reports: [],
    result: true,
    report(input) {
      this.reports.push(input)
      return this.result
    },
  }
  const { routes } = setup({ presence })
  await withRouteServer(routes, async (baseUrl) => {
    const get = await fetch(`${baseUrl}/dsh-meow-notify/presence`)
    assert.equal(get.status, 405)
    assert.equal((await get.json()).ok, false)

    for (const body of [
      '{broken',
      JSON.stringify({ clientId: 'tab_1' }),
      JSON.stringify({ clientId: 'tab_1', focused: 'yes' }),
      JSON.stringify({ focused: true }),
      JSON.stringify({ clientId: 42, focused: true }),
      JSON.stringify([]),
    ]) {
      const response = await fetch(`${baseUrl}/dsh-meow-notify/presence`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      })
      assert.equal(response.status, 400, body)
      assert.equal((await response.json()).ok, false)
    }
    assert.equal(presence.reports.length, 0)

    presence.result = false
    const rejected = await fetch(`${baseUrl}/dsh-meow-notify/presence`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clientId: 'invalid id', focused: true }),
    })
    assert.equal(rejected.status, 400)
    assert.equal((await rejected.json()).ok, false)
    assert.deepEqual(presence.reports[0], { clientId: 'invalid id', focused: true })
  })
})

test('presence route is registered without a tracker but answers 500 instead of claiming success', async () => {
  const { routes } = setup()
  await withRouteServer(routes, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/dsh-meow-notify/presence`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clientId: 'tab_1', focused: true }),
    })
    assert.equal(response.status, 500)
    const body = await response.json()
    assert.equal(body.ok, false)
    assert.equal(typeof body.error, 'string')
  })
})

test('GET /dsh-meow-notify/config returns only the safe view with no-store headers', async () => {
  const { routes } = setup()
  await withRouteServer(routes, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/dsh-meow-notify/config`)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /application\/json/)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const body = await response.json()
    assert.deepEqual(body, { ok: true, config: VIEW })
    assert.equal('apiKey' in body.config, false)
  })
})

test('POST /dsh-meow-notify/config saves the parsed patch and returns the fresh view', async () => {
  const { routes, store } = setup()
  await withRouteServer(routes, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/dsh-meow-notify/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: 'NewName', enabled: false }),
    })
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.deepEqual(store.saves, [{ nickname: 'NewName', enabled: false }])
    assert.deepEqual(body, { ok: true, config: { ...VIEW, nickname: 'NewName', enabled: false } })
    assert.equal('apiKey' in body.config, false)
  })
})

test('POST /dsh-meow-notify/config answers 400 for invalid JSON, validation errors, and oversized bodies', async () => {
  const { routes, store } = setup()
  await withRouteServer(routes, async (baseUrl) => {
    const invalid = await fetch(`${baseUrl}/dsh-meow-notify/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{broken',
    })
    assert.equal(invalid.status, 400)
    assert.equal((await invalid.json()).ok, false)
    assert.equal(store.saves.length, 0)

    store.fail = new Error('API Key 格式无效')
    const validation = await fetch(`${baseUrl}/dsh-meow-notify/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey: 'bad' }),
    })
    assert.equal(validation.status, 400)
    assert.deepEqual(await validation.json(), { ok: false, error: 'API Key 格式无效' })
    store.fail = null

    const big = await fetch(`${baseUrl}/dsh-meow-notify/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: 'x'.repeat(40_000) }),
    })
    assert.equal(big.status, 400)
    const bigBody = await big.json()
    assert.equal(bigBody.ok, false)
    assert.ok(typeof bigBody.error === 'string' && bigBody.error.length > 0)
  })
  assert.equal(store.saves.length, 1)
})

test('POST /dsh-meow-notify/test invokes sendTest and mirrors its result', async () => {
  const service = createService({ ok: true, sent: true, replyEnabled: true })
  const { routes } = setup({ service })
  await withRouteServer(routes, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/dsh-meow-notify/test`, { method: 'POST', body: '{}' })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true, sent: true, replyEnabled: true })
    assert.equal(service.testCalls, 1)

    service.result = { ok: false, sent: false, error: '尚未配置 MeoW 昵称或 API Key' }
    const failed = await fetch(`${baseUrl}/dsh-meow-notify/test`, { method: 'POST' })
    assert.equal(failed.status, 200)
    assert.deepEqual(await failed.json(), service.result)
    assert.equal(service.testCalls, 2)

    service.error = new Error('boom')
    const crashed = await fetch(`${baseUrl}/dsh-meow-notify/test`, { method: 'POST' })
    assert.equal(crashed.status, 500)
    const crashedBody = await crashed.json()
    assert.equal(crashedBody.ok, false)
    assert.equal(typeof crashedBody.error, 'string')
  })
})

test('routes answer 405 for unsupported methods without calling the store or service', async () => {
  const { routes, store, service } = setup()
  await withRouteServer(routes, async (baseUrl) => {
    const getTest = await fetch(`${baseUrl}/dsh-meow-notify/test`)
    assert.equal(getTest.status, 405)
    const putConfig = await fetch(`${baseUrl}/dsh-meow-notify/config`, { method: 'PUT', body: '{}' })
    assert.equal(putConfig.status, 405)
    assert.equal((await putConfig.json()).ok, false)
    assert.equal(store.saves.length, 0)
    assert.equal(service.testCalls, 0)
  })
})

test('GET config failures are contained as a JSON 500 response', async () => {
  const store = createStore()
  store.getView = async () => {
    throw new Error('read exploded')
  }
  const { routes } = setup({ store })
  await withRouteServer(routes, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/dsh-meow-notify/config`)
    assert.equal(response.status, 500)
    const body = await response.json()
    assert.equal(body.ok, false)
    assert.equal(typeof body.error, 'string')
    assert.equal(body.error.includes('apiKey'), false)
  })
})

test('GET /dsh-meow-notify/history proxies the list result and passes normalized filters', async () => {
  const history = createHistory({
    entries: [{ taskId: 't1', kind: 'approval', title: 'T', message: 'M' }],
    total: 1,
    offset: 0,
    limit: 2,
    hasMore: false,
    counts: { total: 1, replied: 0, unreplied: 1, noReply: 0 },
  })
  const { routes } = setup({ history })
  await withRouteServer(routes, async (baseUrl) => {
    const response = await fetch(
      `${baseUrl}/dsh-meow-notify/history?limit=2&offset=0&type=approval,tool&reply=replied&q=%20Hello%20World%20`,
    )
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /application\/json/)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await response.json(), { ok: true, ...history.result })
    assert.equal(history.queries.length, 1)
    assert.equal(history.queries[0].limit, 2)
    assert.equal(history.queries[0].offset, 0)
    assert.equal(history.queries[0].type, 'approval,tool')
    assert.equal(history.queries[0].reply, 'replied')
    assert.equal(history.queries[0].q, 'Hello World')
  })
})

test('GET history clamps limits and tolerates invalid query values', async () => {
  const history = createHistory()
  const { routes } = setup({ history })
  await withRouteServer(routes, async (baseUrl) => {
    const cases = [
      ['?limit=9999', { limit: 500, offset: 0 }],
      ['?limit=0', { limit: 1 }],
      ['?limit=abc', { limit: 100 }],
      ['?offset=-5', { offset: 0 }],
      ['?offset=abc', { offset: 0 }],
      ['?reply=bogus&q=%20%20&type=%20', { reply: undefined, q: undefined, type: undefined }],
      ['?limit=12.9&offset=3.7', { limit: 12, offset: 3 }],
    ]
    for (const [query, expected] of cases) {
      history.queries.length = 0
      const response = await fetch(`${baseUrl}/dsh-meow-notify/history${query}`)
      assert.equal(response.status, 200, query)
      await response.json()
      assert.equal(history.queries.length, 1, query)
      for (const [key, value] of Object.entries(expected)) {
        assert.equal(history.queries[0][key], value, `${query} ${key}`)
      }
    }
  })
})

test('history route rejects non-GET methods and contains list failures as JSON 500', async () => {
  const history = createHistory()
  const { routes } = setup({ history })
  await withRouteServer(routes, async (baseUrl) => {
    const rejected = await fetch(`${baseUrl}/dsh-meow-notify/history`, { method: 'POST', body: '{}' })
    assert.equal(rejected.status, 405)
    assert.equal((await rejected.json()).ok, false)
    assert.equal(history.queries.length, 0)
    history.error = new Error('list exploded')
    const failed = await fetch(`${baseUrl}/dsh-meow-notify/history`)
    assert.equal(failed.status, 500)
    const body = await failed.json()
    assert.equal(body.ok, false)
    assert.equal(typeof body.error, 'string')
  })
})

test('presence route rejects oversized bodies and read errors, and contains tracker exceptions as generic JSON 500', async () => {
  const presence = {
    reports: 0,
    report() {
      this.reports++
      return true
    },
  }
  const { routes } = setup({ presence })
  await withRouteServer(routes, async (baseUrl) => {
    const huge = JSON.stringify({ clientId: 'tab_1', focused: true, padding: 'x'.repeat(40_000) })
    const big = await fetch(`${baseUrl}/dsh-meow-notify/presence`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: huge,
    })
    assert.equal(big.status, 400)
    assert.equal((await big.json()).ok, false)
    assert.equal(presence.reports, 0)
  })

  const handler = routes.find(route => route.path === '/dsh-meow-notify/presence').handler
  const req = new EventEmitter()
  req.method = 'POST'
  const res = {
    headersSent: false,
    status: null,
    body: '',
    writeHead(status) { this.status = status },
    end(text) { this.body = text; this.ended = true },
  }
  const pending = handler(req, res)
  req.emit('error', new Error('broken request stream'))
  await pending
  assert.equal(res.status, 400)
  assert.equal(JSON.parse(res.body).ok, false)

  const throwing = setup({ presence: { report() { throw new Error('tracker exploded') } } })
  await withRouteServer(throwing.routes, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/dsh-meow-notify/presence`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clientId: 'tab_1', focused: true }),
    })
    assert.equal(response.status, 500)
    const body = await response.json()
    assert.equal(body.ok, false)
    assert.equal(typeof body.error, 'string')
    assert.equal(body.error.includes('tracker exploded'), false)
  })
})
