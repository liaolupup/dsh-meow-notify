import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

import { MeowClient, parseChoiceReply } from '../lib/meow-client.js'

const API_KEY = 'mw_abcdefghijklmnopqrstuv'
const TASK_ID = '11111111-1111-4111-8111-111111111111'

/** Start a local HTTP server and always close it after the callback. */
async function withServer(handler, fn) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const baseUrl = `http://127.0.0.1:${port}`
  try {
    return await fn({ baseUrl, port, server })
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
}

/** Read a request body completely as text. */
function readBody(req) {
  return new Promise((resolve) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', () => resolve(body))
  })
}

/** Reply with a JSON body and optional headers. */
function jsonResponse(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers })
  res.end(body === undefined ? '' : JSON.stringify(body))
}

test('send posts to the encoded nickname URL with bearer auth and reply headers', async () => {
  let seen
  await withServer(async (req, res) => {
    const body = await readBody(req)
    seen = { url: req.url, method: req.method, headers: req.headers, body: JSON.parse(body) }
    jsonResponse(res, 200, { data: true, status: 200 }, {
      'X-MeoW-Reply-Enabled': 'TRUE',
      'X-MeoW-Reply-Question-Id': 'question-123',
    })
  }, async ({ baseUrl }) => {
    const client = new MeowClient({ baseUrl, manageBaseUrl: baseUrl })
    const replyOptions = { questionId: 'question-123', options: [{ id: 'o0', label: '同意' }] }
    const result = await client.send({
      nickname: '我的 昵称',
      apiKey: API_KEY,
      title: '标题',
      message: '正文',
      category: 'DSH 通知',
      taskId: TASK_ID,
      replyOptions,
    })
    assert.deepEqual(result, { ok: true, status: 200, replyEnabled: true, questionId: 'question-123' })
    assert.equal(seen.url, '/' + encodeURIComponent('我的 昵称'))
    assert.equal(seen.method, 'POST')
    assert.equal(seen.headers.authorization, `Bearer ${API_KEY}`)
    assert.equal(seen.headers['content-type'], 'application/json')
    assert.equal(seen.body.title, '标题')
    assert.equal(seen.body.msg, '正文')
    assert.equal(seen.body.category, 'DSH 通知')
    assert.equal(seen.body.taskId, TASK_ID)
    assert.deepEqual(seen.body.replyOptions, replyOptions)
  })
})

test('send reports ordinary notifications without reply support', async () => {
  await withServer((req, res) => {
    req.resume()
    jsonResponse(res, 200, { data: true })
  }, async ({ baseUrl }) => {
    const client = new MeowClient({ baseUrl, manageBaseUrl: baseUrl })
    const result = await client.send({
      nickname: 'nick',
      apiKey: API_KEY,
      title: 'T',
      message: 'M',
      taskId: TASK_ID,
    })
    assert.equal(result.ok, true)
    assert.equal(result.replyEnabled, false)
    assert.equal(result.questionId, undefined)
  })
})

test('send with allowReply:false posts a plain push with no taskId, replyOptions, or Authorization and ignores reply headers', async () => {
  let seen
  await withServer(async (req, res) => {
    const body = await readBody(req)
    seen = { headers: req.headers, body: JSON.parse(body) }
    jsonResponse(res, 200, { data: true, status: 200 }, {
      'X-MeoW-Reply-Enabled': 'true',
      'X-MeoW-Reply-Question-Id': 'question-123',
    })
  }, async ({ baseUrl }) => {
    const client = new MeowClient({ baseUrl, manageBaseUrl: baseUrl })
    const replyOptions = { questionId: 'question-123', options: [{ id: 'o0', label: '同意' }] }
    const result = await client.send({
      nickname: 'nick',
      apiKey: API_KEY,
      title: '普通标题',
      message: '普通正文',
      category: 'DSH 通知',
      taskId: TASK_ID,
      replyOptions,
      allowReply: false,
    })
    assert.deepEqual(result, { ok: true, status: 200, replyEnabled: false })
    assert.equal('authorization' in seen.headers, false)
    assert.equal(seen.headers['content-type'], 'application/json')
    assert.equal('taskId' in seen.body, false)
    assert.equal('replyOptions' in seen.body, false)
    assert.equal(seen.body.title, '普通标题')
    assert.equal(seen.body.msg, '普通正文')
    assert.equal(seen.body.category, 'DSH 通知')
  })
})

test('send rejects non-success business payloads and does not follow redirects', async () => {
  let extraHits = 0
  await withServer((req, res) => {
    req.resume()
    if (req.url.startsWith('/redirect-target')) {
      extraHits++
      jsonResponse(res, 200, { data: true })
      return
    }
    if (req.url.includes('rejected')) {
      jsonResponse(res, 200, { data: false })
      return
    }
    res.writeHead(302, { location: '/redirect-target' })
    res.end()
  }, async ({ baseUrl }) => {
    const client = new MeowClient({ baseUrl, manageBaseUrl: baseUrl })
    const redirect = await client.send({ nickname: 'redirect', apiKey: API_KEY, title: 'T', message: 'M', taskId: TASK_ID })
    assert.equal(redirect.ok, false)
    assert.equal(redirect.reason, 'redirect')
    assert.equal(redirect.status, 302)
    assert.equal(extraHits, 0)

    const rejected = await client.send({ nickname: 'rejected', apiKey: API_KEY, title: 'T', message: 'M', taskId: TASK_ID })
    assert.equal(rejected.ok, false)
    assert.equal(rejected.reason, 'rejected')
  })
})

test('send maps 401, 403, 413 and 429 responses', async () => {
  await withServer(async (req, res) => {
    await readBody(req)
    if (req.url === '/401') return jsonResponse(res, 401, { status: 401 })
    if (req.url === '/403') return jsonResponse(res, 403, { status: 403 })
    if (req.url === '/413') return jsonResponse(res, 413, { status: 413 })
    if (req.url === '/429') return jsonResponse(res, 429, { status: 429 }, { 'Retry-After': '7' })
    return jsonResponse(res, 500, { status: 500 })
  }, async ({ baseUrl }) => {
    const client = new MeowClient({ baseUrl, manageBaseUrl: baseUrl })
    const send = (nickname) => client.send({ nickname, apiKey: API_KEY, title: 'T', message: 'M', taskId: TASK_ID })
    assert.deepEqual(await send('401'), { ok: false, reason: 'unauthorized', status: 401 })
    assert.deepEqual(await send('403'), { ok: false, reason: 'forbidden', status: 403 })
    assert.deepEqual(await send('413'), { ok: false, reason: 'payload_too_large', status: 413 })
    assert.deepEqual(await send('429'), { ok: false, reason: 'rate_limited', status: 429, retryAfterSec: 7 })
  })
})

test('send honors business-level 403/413/429 statuses and falls back for missing Retry-After', async () => {
  await withServer(async (req, res) => {
    await readBody(req)
    if (req.url === '/biz-429') return jsonResponse(res, 200, { status: 429 })
    if (req.url === '/biz-403') return jsonResponse(res, 200, { status: 403 })
    if (req.url === '/biz-413') return jsonResponse(res, 200, { status: 413 })
    return jsonResponse(res, 500, {})
  }, async ({ baseUrl }) => {
    const client = new MeowClient({ baseUrl, manageBaseUrl: baseUrl })
    const send = (nickname) => client.send({ nickname, apiKey: API_KEY, title: 'T', message: 'M', taskId: TASK_ID })
    assert.deepEqual(await send('biz-429'), { ok: false, reason: 'rate_limited', status: 429, retryAfterSec: 60 })
    assert.equal((await send('biz-403')).reason, 'forbidden')
    assert.equal((await send('biz-413')).reason, 'payload_too_large')
  })
})

test('send reports timeout and network errors', async () => {
  await withServer(async (req, res) => {
    await readBody(req)
    setTimeout(() => jsonResponse(res, 200, { data: true }), 150).unref()
  }, async ({ baseUrl }) => {
    const client = new MeowClient({ baseUrl, manageBaseUrl: baseUrl, timeoutMs: 30 })
    const result = await client.send({ nickname: 'slow', apiKey: API_KEY, title: 'T', message: 'M', taskId: TASK_ID })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'timeout')
  })
  const client = new MeowClient({ baseUrl: 'http://127.0.0.1:1', manageBaseUrl: 'http://127.0.0.1:1' })
  const result = await client.send({ nickname: 'n', apiKey: API_KEY, title: 'T', message: 'M', taskId: TASK_ID })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'network')
})

test('pull handles 204, 200 message, 410, 429, 401 and 403', async () => {
  const seen = []
  await withServer(async (req, res) => {
    const body = JSON.parse(await readBody(req))
    seen.push({ url: req.url, auth: req.headers.authorization, body })
    if (req.url === '/agent/replies/pull') {
      if (body.taskId === 'empty') {
        res.writeHead(204)
        res.end()
        return
      }
      if (body.taskId === 'closed') return jsonResponse(res, 410, {})
      if (body.taskId === 'limited') return jsonResponse(res, 429, {}, { 'Retry-After': '51' })
      if (body.taskId === 'unauthorized') return jsonResponse(res, 401, {})
      if (body.taskId === 'forbidden') return jsonResponse(res, 403, {})
      if (body.taskId === 'malformed') return jsonResponse(res, 200, { text: 'no id' })
      return jsonResponse(res, 200, { messageId: 'm-1', text: '手机回复', expiresAt: 123456789 })
    }
    return jsonResponse(res, 404, {})
  }, async ({ baseUrl }) => {
    const client = new MeowClient({ baseUrl, manageBaseUrl: baseUrl })
    const pull = (taskId) => client.pull({ nickname: 'nick', apiKey: API_KEY, taskId })
    assert.deepEqual(await pull('empty'), { kind: 'empty' })
    const message = await pull('message')
    assert.equal(message.kind, 'message')
    assert.equal(message.text, '手机回复')
    assert.equal(message.messageId, 'm-1')
    assert.equal(message.expiresAt, 123456789)
    assert.equal((await pull('closed')).kind, 'closed')
    assert.deepEqual(await pull('limited'), { kind: 'rate_limited', retryAfterSec: 51 })
    assert.equal((await pull('unauthorized')).kind, 'unauthorized')
    assert.equal((await pull('forbidden')).kind, 'forbidden')
    assert.equal((await pull('malformed')).kind, 'error')
    assert.equal(seen[0].url, '/agent/replies/pull')
    assert.equal(seen[0].auth, `Bearer ${API_KEY}`)
    assert.deepEqual(seen[0].body, { taskId: 'empty', nickname: 'nick' })
  })
})

test('pull uses the default retry interval when Retry-After is missing', async () => {
  await withServer((req, res) => {
    req.resume()
    jsonResponse(res, 429, {})
  }, async ({ baseUrl }) => {
    const client = new MeowClient({ baseUrl, manageBaseUrl: baseUrl })
    const result = await client.pull({ nickname: 'nick', apiKey: API_KEY, taskId: TASK_ID })
    assert.deepEqual(result, { kind: 'rate_limited', retryAfterSec: 50 })
  })
})

test('close posts taskId and nickname and accepts 204/410', async () => {
  const seen = []
  await withServer(async (req, res) => {
    const body = JSON.parse(await readBody(req))
    seen.push({ url: req.url, method: req.method, auth: req.headers.authorization, body })
    if (body.taskId === 'missing') return jsonResponse(res, 410, {})
    if (body.taskId === 'limited') return jsonResponse(res, 429, {}, { 'Retry-After': '9' })
    if (body.taskId === 'bad') return jsonResponse(res, 401, {})
    res.writeHead(204)
    res.end()
  }, async ({ baseUrl }) => {
    const client = new MeowClient({ baseUrl, manageBaseUrl: baseUrl })
    const close = (taskId) => client.close({ nickname: 'nick', apiKey: API_KEY, taskId })
    assert.deepEqual(await close(TASK_ID), { ok: true, closed: true, status: 204 })
    assert.deepEqual(await close('missing'), { ok: true, closed: true, status: 410 })
    assert.deepEqual(await close('limited'), { ok: false, reason: 'rate_limited', status: 429, retryAfterSec: 9 })
    assert.deepEqual(await close('bad'), { ok: false, reason: 'unauthorized', status: 401 })
    assert.equal(seen[0].url, '/agent/tasks/close')
    assert.equal(seen[0].method, 'POST')
    assert.equal(seen[0].auth, `Bearer ${API_KEY}`)
    assert.deepEqual(seen[0].body, { taskId: TASK_ID, nickname: 'nick' })
  })
})

test('parseChoiceReply accepts only the strict agent_choice JSON shape', () => {
  const valid = {
    kind: 'agent_choice',
    questionId: 'q-1',
    selectedOptionIds: ['o0', 'o1'],
    text: '补充',
    notifyOnCompletion: false,
  }
  assert.deepEqual(parseChoiceReply(JSON.stringify(valid)), {
    questionId: 'q-1',
    selectedOptionIds: ['o0', 'o1'],
    text: '补充',
    notifyOnCompletion: false,
  })
  assert.deepEqual(
    parseChoiceReply(JSON.stringify({ ...valid, selectedOptionIds: [] })),
    { questionId: 'q-1', selectedOptionIds: [], text: '补充', notifyOnCompletion: false },
  )
  const invalid = [
    'plain text',
    ' ' + JSON.stringify(valid),
    '[]',
    JSON.stringify({ ...valid, kind: 'agent' }),
    JSON.stringify({ ...valid, questionId: 'bad id' }),
    JSON.stringify({ ...valid, questionId: 'q'.repeat(129) }),
    JSON.stringify({ ...valid, selectedOptionIds: ['o0', 'o0'] }),
    JSON.stringify({ ...valid, selectedOptionIds: Array.from({ length: 9 }, (_, i) => `o${i}`) }),
    JSON.stringify({ ...valid, selectedOptionIds: ['has space'] }),
    JSON.stringify({ ...valid, selectedOptionIds: [1] }),
    JSON.stringify({ ...valid, selectedOptionIds: 'o0' }),
    JSON.stringify({ ...valid, text: 3 }),
    JSON.stringify({ ...valid, notifyOnCompletion: 'no' }),
    JSON.stringify({ ...valid, selectedOptionIds: [], text: '   ' }),
    '{not json}',
  ]
  for (const raw of invalid) assert.equal(parseChoiceReply(raw), null, `expected null for ${raw}`)
  assert.equal(parseChoiceReply(undefined), null)
})

test('send skips reading a body whose declared Content-Length exceeds 64 KiB', async () => {
  let readerRequested = false
  let textRequested = false
  let cancelled = false
  const fakeResponse = {
    status: 200,
    headers: new Headers({
      'content-type': 'application/json',
      'content-length': '70000',
    }),
    body: {
      getReader() {
        readerRequested = true
        throw new Error('the body must not be read')
      },
      async cancel() {
        cancelled = true
      },
    },
    async text() {
      textRequested = true
      throw new Error('the text fallback must not be used')
    },
  }
  const client = new MeowClient({
    fetchImpl: async () => fakeResponse,
    baseUrl: 'http://example.invalid',
    manageBaseUrl: 'http://example.invalid',
  })
  const result = await client.send({ nickname: 'n', apiKey: API_KEY, title: 'T', message: 'M', taskId: TASK_ID })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'rejected')
  assert.equal(readerRequested, false)
  assert.equal(textRequested, false)
  assert.equal(cancelled, true)
})

test('send streams oversized bodies, cancels them after 64 KiB, and never parses the whole payload', async () => {
  let pulls = 0
  let cancelled = false
  const chunk = new TextEncoder().encode('x'.repeat(8192))
  const stream = new ReadableStream({
    pull(controller) {
      pulls++
      if (pulls > 200) {
        controller.close()
        return
      }
      controller.enqueue(chunk)
    },
    cancel() {
      cancelled = true
    },
  })
  const response = new Response(stream, {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
  assert.equal(response.headers.get('content-length'), null)
  const client = new MeowClient({
    fetchImpl: async () => response,
    baseUrl: 'http://example.invalid',
    manageBaseUrl: 'http://example.invalid',
  })
  const result = await client.send({ nickname: 'n', apiKey: API_KEY, title: 'T', message: 'M', taskId: TASK_ID })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'rejected')
  assert.ok(pulls < 20, `read ${pulls} chunks instead of stopping near the 64 KiB limit`)
  assert.equal(cancelled, true)
})

test('send still parses a small streamed JSON response without a Content-Length header', async () => {
  const response = new Response(JSON.stringify({ data: true, status: 200 }), {
    status: 200,
    headers: { 'content-type': 'application/json', 'x-meow-reply-enabled': 'true' },
  })
  const client = new MeowClient({
    fetchImpl: async () => response,
    baseUrl: 'http://example.invalid',
    manageBaseUrl: 'http://example.invalid',
  })
  const result = await client.send({ nickname: 'n', apiKey: API_KEY, title: 'T', message: 'M', taskId: TASK_ID })
  assert.equal(result.ok, true)
  assert.equal(result.replyEnabled, true)
})
