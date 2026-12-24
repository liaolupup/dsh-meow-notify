import test from 'node:test'
import assert from 'node:assert/strict'

import { createSessionTitleResolver } from '../lib/session-title.js'

test('the session title resolver prefers the live sessionTitle service projection', () => {
  const session = {
    header: { cwd: '/Users/me/projects/demo' },
    snapshotEvents: () => [{ type: 'session/title', data: { title: '日志标题' } }],
  }
  const ctx = {
    get(name) {
      if (name !== 'sessionTitle') return undefined
      return { get: (received) => (received === session ? { title: '  服务标题  ' } : undefined) }
    },
  }
  assert.equal(createSessionTitleResolver(ctx)(session), '服务标题')
})

test('the resolver falls back to the newest session/title event, then the cwd basename', () => {
  const snapshotSession = {
    header: { cwd: '/Users/me/projects/demo' },
    snapshotEvents: () => [
      { type: 'session/title', data: { title: '旧标题' } },
      { type: 'user/message', data: {} },
      { type: 'session/title', data: { title: '  新标题  ' } },
    ],
  }
  assert.equal(createSessionTitleResolver({ get: () => undefined })(snapshotSession), '新标题')

  assert.equal(
    createSessionTitleResolver({ get: () => undefined })({ header: { cwd: '/Users/me/projects/demo' } }),
    'demo',
  )
  assert.equal(
    createSessionTitleResolver({ get: () => undefined })({ header: { cwd: 'C:\\Users\\me\\demo\\' }, snapshotEvents: () => [] }),
    'demo',
  )
  assert.equal(createSessionTitleResolver({ get: () => undefined })({ header: {} }), '')
  assert.equal(createSessionTitleResolver({ get: () => undefined })({}), '')
})

test('the resolver tolerates a throwing service and snapshot reader', () => {
  const ctx = {
    get() {
      throw new Error('service not ready')
    },
  }
  const session = {
    header: { cwd: '/tmp/fallback-project' },
    snapshotEvents() {
      throw new Error('snapshot failed')
    },
  }
  assert.equal(createSessionTitleResolver(ctx)(session), 'fallback-project')
  const noCtx = createSessionTitleResolver({})
  assert.equal(noCtx({ header: { cwd: '/' } }), '')
})
