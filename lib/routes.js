/**
 * Owner-authenticated settings HTTP routes.
 *
 * Registered via ctx.inject(['webServer']) using Node IncomingMessage /
 * ServerResponse handlers. No route overrides the web server's default owner
 * admission policy, and no response ever contains the API key.
 */

const PREFIX = '/dsh-meow-notify'
const MAX_BODY_BYTES = 32 * 1024
const HISTORY_DEFAULT_LIMIT = 100
const HISTORY_MAX_LIMIT = 500

function sendJson(res, body, status = 200) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    let tooLarge = false
    let failed = false
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        tooLarge = true
        chunks.length = 0
      } else if (!tooLarge) {
        chunks.push(chunk)
      }
    })
    req.on('end', () => resolve({ tooLarge, failed, text: Buffer.concat(chunks).toString('utf8') }))
    req.on('error', () => {
      failed = true
      resolve({ tooLarge, failed: true, text: '' })
    })
  })
}

function guarded(fn, logger) {
  return async (req, res) => {
    try {
      await fn(req, res)
    } catch (error) {
      try {
        logger?.warn?.(`[dsh-meow-notify] 设置路由处理失败：${error instanceof Error ? error.name : 'error'}`)
      } catch {
        // ignore
      }
      if (!res.headersSent) sendJson(res, { ok: false, error: '服务器内部错误' }, 500)
      else {
        try {
          res.end()
        } catch {
          // ignore
        }
      }
    }
  }
}

function parseIntegerQuery(value, { fallback, min, max }) {
  if (typeof value !== 'string' || value.trim().length === 0) return fallback
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.floor(number)))
}

function parseHistoryQuery(searchParams) {
  const rawType = searchParams.get('type')
  const type = typeof rawType === 'string' && rawType.trim().length > 0 ? rawType.trim() : undefined
  const rawReply = searchParams.get('reply')
  const reply = rawReply === 'replied' || rawReply === 'unreplied' || rawReply === 'no-reply'
    ? rawReply
    : undefined
  const rawQ = searchParams.get('q')
  const q = typeof rawQ === 'string' && rawQ.trim().length > 0 ? rawQ.trim() : undefined
  return {
    limit: parseIntegerQuery(searchParams.get('limit'), {
      fallback: HISTORY_DEFAULT_LIMIT,
      min: 1,
      max: HISTORY_MAX_LIMIT,
    }),
    offset: parseIntegerQuery(searchParams.get('offset'), {
      fallback: 0,
      min: 0,
      max: Number.MAX_SAFE_INTEGER,
    }),
    ...(type !== undefined ? { type } : {}),
    ...(reply !== undefined ? { reply } : {}),
    ...(q !== undefined ? { q } : {}),
  }
}

/**
 * @param {{ctx: object, store: {getView: Function, save: Function}, service: {sendTest: Function}, history?: {list: Function}, presence?: {report: Function}, logger?: object}} deps - dependencies.
 */
export function registerRoutes({ ctx, store, service, history, presence, logger } = {}) {
  const configHandler = guarded(async (req, res) => {
    if (req.method === 'GET') {
      const view = await store.getView()
      sendJson(res, { ok: true, config: view })
      return
    }
    if (req.method !== 'POST') {
      sendJson(res, { ok: false, error: '仅支持 GET 或 POST' }, 405)
      return
    }
    const body = await readBody(req)
    if (body.tooLarge) {
      sendJson(res, { ok: false, error: '请求体过大（上限 32KB）' }, 400)
      return
    }
    if (body.failed) {
      sendJson(res, { ok: false, error: '无法读取请求体' }, 400)
      return
    }
    let patch = {}
    if (body.text.trim().length > 0) {
      try {
        patch = JSON.parse(body.text)
      } catch {
        sendJson(res, { ok: false, error: '请求体不是有效的 JSON' }, 400)
        return
      }
    }
    try {
      const view = await store.save(patch)
      sendJson(res, { ok: true, config: view })
    } catch (error) {
      const message = error instanceof Error && error.message ? error.message : '保存 MeoW 设置失败'
      sendJson(res, { ok: false, error: message }, 400)
    }
  }, logger)

  const testHandler = guarded(async (req, res) => {
    // Drain any body so the connection can be reused, regardless of outcome.
    await readBody(req)
    if (req.method !== 'POST') {
      sendJson(res, { ok: false, error: '仅支持 POST' }, 405)
      return
    }
    try {
      const result = await service.sendTest()
      sendJson(res, result, 200)
    } catch (error) {
      try {
        logger?.warn?.(`[dsh-meow-notify] 测试通知路由失败：${error instanceof Error ? error.name : 'error'}`)
      } catch {
        // ignore
      }
      sendJson(res, { ok: false, sent: false, error: '发送测试通知失败' }, 500)
    }
  }, logger)

  const configRoute = { kind: 'exact', path: `${PREFIX}/config`, handler: configHandler }
  const testRoute = { kind: 'exact', path: `${PREFIX}/test`, handler: testHandler }

  const historyHandler = guarded(async (req, res) => {
    if (req.method !== 'GET') {
      sendJson(res, { ok: false, error: '仅支持 GET' }, 405)
      return
    }
    if (!history || typeof history.list !== 'function') {
      sendJson(res, { ok: false, error: '通知历史不可用' }, 500)
      return
    }
    let searchParams
    try {
      searchParams = new URL(req.url ?? '/', 'http://localhost').searchParams
    } catch {
      searchParams = new URLSearchParams()
    }
    const result = await history.list(parseHistoryQuery(searchParams))
    sendJson(res, { ok: true, ...result })
  }, logger)
  const historyRoute = { kind: 'exact', path: `${PREFIX}/history`, handler: historyHandler }

  const presenceHandler = guarded(async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, { ok: false, error: '仅支持 POST' }, 405)
      return
    }
    if (!presence || typeof presence.report !== 'function') {
      sendJson(res, { ok: false, error: '存在状态服务不可用' }, 500)
      return
    }
    const body = await readBody(req)
    if (body.tooLarge) {
      sendJson(res, { ok: false, error: '请求体过大（上限 32KB）' }, 400)
      return
    }
    if (body.failed) {
      sendJson(res, { ok: false, error: '无法读取请求体' }, 400)
      return
    }
    let payload
    try {
      payload = JSON.parse(body.text)
    } catch {
      sendJson(res, { ok: false, error: '请求体不是有效的 JSON' }, 400)
      return
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)
      || typeof payload.clientId !== 'string' || typeof payload.focused !== 'boolean') {
      sendJson(res, { ok: false, error: '无效的存在状态' }, 400)
      return
    }
    const accepted = presence.report({ clientId: payload.clientId, focused: payload.focused }) === true
    if (!accepted) {
      sendJson(res, { ok: false, error: '无效的存在状态' }, 400)
      return
    }
    sendJson(res, { ok: true }, 200)
  }, logger)
  const presenceRoute = { kind: 'exact', path: `${PREFIX}/presence`, handler: presenceHandler }

  const registerAll = (owner, webServer) => {
    if (!webServer || typeof webServer.register !== 'function') return
    const add = (route) => {
      if (typeof owner?.effect === 'function') {
        return owner.effect(() => webServer.register(route), `dsh-meow-notify: ${route.path}`)
      }
      return webServer.register(route)
    }
    try {
      add(configRoute)
      add(testRoute)
      add(historyRoute)
      add(presenceRoute)
    } catch (error) {
      try {
        logger?.warn?.(`[dsh-meow-notify] 注册设置路由失败：${error instanceof Error ? error.name : 'error'}`)
      } catch {
        // ignore
      }
    }
  }

  if (typeof ctx?.inject === 'function') {
    return ctx.inject(['webServer'], (child) => {
      registerAll(child, child?.webServer ?? child?.get?.('webServer'))
    })
  }
  registerAll(ctx, ctx?.webServer)
  return undefined
}
