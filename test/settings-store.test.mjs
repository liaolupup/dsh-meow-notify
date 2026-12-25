import test from 'node:test'
import assert from 'node:assert/strict'

import { loadMeowCredentials, resolveConfig } from '../lib/config.js'
import { createSettingsStore } from '../lib/settings-store.js'

const KEY = 'mw_abcdefghijklmnopqrstuv'
const KEY2 = 'mw_zyxwvutsrqponmlkjihgfe'
const SETTINGS_KEY = 'dsh-meow-notify/settings'
const API_KEY_KEY = 'dsh-meow-notify/api-key'
const DEFAULT_POLICY = { approval: true, question: true, completion: false, goal: false, tool: false }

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

function createLogger() {
  const messages = []
  const push = (level) => (...args) => messages.push({ level, text: args.map(String).join(' ') })
  return { messages, debug: push('debug'), info: push('info'), warn: push('warn'), error: push('error') }
}

function baseOptions(overrides = {}) {
  return {
    config: {},
    env: {},
    homeDir: '/nonexistent-meow-test-home',
    ...overrides,
  }
}

test('settings store defaults: enabled true, remoteDecisions true, no key, source none', async () => {
  const store = createSettingsStore(baseOptions({ credentials: createFakeCredentials() }))
  const settings = await store.get()
  assert.equal(settings.enabled, true)
  assert.equal(settings.remoteDecisions, true)
  assert.equal(settings.nickname, '')
  assert.equal(settings.apiKey, undefined)
  assert.equal(settings.configured, false)
  assert.equal(settings.source, 'none')
  const view = await store.getView()
  assert.deepEqual(view, {
    enabled: true, remoteDecisions: true, replyPolicy: DEFAULT_POLICY,
    excludedWorkspaces: [],
    suppressWhenFocused: true,
    titlePrefix: '【DSH】',
    nickname: '', hasApiKey: false, source: 'none',
  })
  assert.deepEqual(settings.replyPolicy, DEFAULT_POLICY)
  assert.equal('apiKey' in view, false)
  assert.equal(JSON.stringify(view).includes(KEY), false)
})

test('credential records outrank config, environment, and defaults every time they are read', async () => {
  const credentials = createFakeCredentials({
    [SETTINGS_KEY]: { kind: 'grant', payload: { enabled: false, remoteDecisions: true, nickname: 'RecordNick' } },
    [API_KEY_KEY]: { kind: 'api-key', key: KEY },
  })
  const store = createSettingsStore(baseOptions({
    credentials,
    config: { enabled: true, remoteDecisions: false, nickname: 'ConfigNick' },
    env: { MEOW_AGENT_NICKNAME: 'EnvNick', MEOW_AGENT_API_KEY: KEY2 },
  }))
  const settings = await store.get()
  assert.equal(settings.enabled, false)
  assert.equal(settings.remoteDecisions, true)
  assert.equal(settings.nickname, 'RecordNick')
  assert.equal(settings.apiKey, KEY)
  assert.equal(settings.source, 'settings')
  assert.equal(settings.configured, true)
  const view = await store.getView()
  assert.deepEqual(view, {
    enabled: false,
    remoteDecisions: true,
    nickname: 'RecordNick',
    hasApiKey: true,
    source: 'settings',
    replyPolicy: DEFAULT_POLICY,
    excludedWorkspaces: [],
    suppressWhenFocused: true,
    titlePrefix: '【DSH】',
  })
  assert.equal(JSON.stringify(view).includes(KEY), false)
})

test('config nickname outranks the optional environment/file fallback, while the file key outranks env', async () => {
  const fallback = () => ({
    nickname: 'FileNick',
    apiKey: KEY2,
    configured: true,
    sources: { nickname: 'file', apiKey: 'file' },
  })
  const store = createSettingsStore(baseOptions({
    credentials: createFakeCredentials(),
    config: { nickname: 'ConfigNick' },
    env: { MEOW_AGENT_NICKNAME: 'EnvNick', MEOW_AGENT_API_KEY: KEY },
    fileFallback: fallback,
  }))
  const settings = await store.get()
  assert.equal(settings.nickname, 'ConfigNick')
  assert.equal(settings.apiKey, KEY2)
  assert.equal(settings.source, 'file')
  assert.equal(settings.configured, true)

  const envStore = createSettingsStore(baseOptions({
    credentials: createFakeCredentials(),
    config: { nickname: 'ConfigNick' },
    env: { MEOW_AGENT_NICKNAME: 'EnvNick', MEOW_AGENT_API_KEY: KEY },
  }))
  const envSettings = await envStore.get()
  assert.equal(envSettings.nickname, 'ConfigNick')
  assert.equal(envSettings.apiKey, KEY)
  assert.equal(envSettings.source, 'env')
})

test('loadMeowCredentials reads the file, then env, then config.nickname without throwing', () => {
  const file = JSON.stringify({ nickname: 'FileNick', apiKey: KEY2 })
  const fromFile = loadMeowCredentials({
    config: { nickname: 'ConfigNick' },
    env: { MEOW_AGENT_NICKNAME: 'EnvNick', MEOW_AGENT_API_KEY: KEY },
    homeDir: '/home/meow',
    readFileSync: () => file,
  })
  assert.equal(fromFile.nickname, 'FileNick')
  assert.equal(fromFile.apiKey, KEY2)
  assert.equal(fromFile.configured, true)
  assert.equal(fromFile.sources.nickname, 'file')
  assert.equal(fromFile.sources.apiKey, 'file')
  assert.equal(fromFile.warning, undefined)

  const missing = Object.assign(new Error('missing'), { code: 'ENOENT' })
  const fromEnv = loadMeowCredentials({
    config: { nickname: 'ConfigNick' },
    env: { MEOW_AGENT_NICKNAME: 'EnvNick', MEOW_AGENT_API_KEY: KEY },
    homeDir: '/home/meow',
    readFileSync: () => { throw missing },
  })
  assert.equal(fromEnv.nickname, 'EnvNick')
  assert.equal(fromEnv.apiKey, KEY)
  assert.equal(fromEnv.configured, true)
  assert.equal(fromEnv.sources.apiKey, 'env')

  const configOnly = loadMeowCredentials({
    config: { nickname: 'ConfigNick' },
    env: {},
    homeDir: '/home/meow',
    readFileSync: () => { throw missing },
  })
  assert.equal(configOnly.nickname, 'ConfigNick')
  assert.equal(configOnly.configured, false)
  assert.equal(configOnly.apiKey, undefined)
})

test('loadMeowCredentials swallows malformed files and invalid keys without leaking the key in warnings', () => {
  const raw = `{"apiKey":"${KEY}", broken`
  const malformed = loadMeowCredentials({ config: {}, env: {}, homeDir: '/home/meow', readFileSync: () => raw })
  assert.equal(malformed.configured, false)
  assert.equal(malformed.nickname, '')
  assert.equal(malformed.apiKey, undefined)
  assert.equal(typeof malformed.warning, 'string')
  assert.equal(malformed.warning.includes(KEY), false)

  const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' })
  const unreadable = loadMeowCredentials({ config: {}, env: {}, homeDir: '/home/meow', readFileSync: () => { throw denied } })
  assert.equal(unreadable.configured, false)
  assert.ok(unreadable.warning.includes('EACCES'))
  assert.equal(unreadable.warning.includes(KEY), false)

  const badKey = loadMeowCredentials({
    config: {},
    env: { MEOW_AGENT_NICKNAME: 'Nick', MEOW_AGENT_API_KEY: 'mw_short' },
    homeDir: '/home/meow',
    readFileSync: () => { const error = new Error('missing'); error.code = 'ENOENT'; throw error },
  })
  assert.equal(badKey.configured, false)
  assert.equal(badKey.nickname, 'Nick')
  assert.equal(badKey.apiKey, undefined)

  const badNickname = loadMeowCredentials({
    config: { nickname: 'bad\u0000name' },
    env: { MEOW_AGENT_API_KEY: KEY },
    homeDir: '/home/meow',
    readFileSync: () => { const error = new Error('missing'); error.code = 'ENOENT'; throw error },
  })
  assert.equal(badNickname.configured, false)
  assert.equal(badNickname.apiKey, KEY)
  assert.equal(badNickname.nickname, '')
})

test('save validates boolean, nickname, API key, and patch shapes with Chinese errors', async () => {
  const credentials = createFakeCredentials()
  const store = createSettingsStore(baseOptions({ credentials }))
  const rejects = async (patch, pattern) => {
    await assert.rejects(() => store.save(patch), pattern)
  }
  await rejects(null, /对象/)
  await rejects([], /对象/)
  await rejects({ enabled: 'yes' }, /enabled/)
  await rejects({ remoteDecisions: 1 }, /remoteDecisions/)
  await rejects({ nickname: 3 }, /昵称/)
  await rejects({ nickname: 'x'.repeat(129) }, /128/)
  await rejects({ nickname: 'bad\u0000name' }, /控制/)
  await rejects({ nickname: 'bad\u0085name' }, /控制/)
  await rejects({ apiKey: 'not-a-key' }, /API Key/)
  await rejects({ apiKey: 'mw_abcdefghijklmnopqrstu' }, /API Key/)
  await rejects({ apiKey: 42 }, /API Key/)
  await rejects({ clearApiKey: 'yes' }, /clearApiKey/)
  assert.equal(credentials.records.size, 0)
})

test('save persists a grant record, merges fields, and the view never includes the key', async () => {
  const credentials = createFakeCredentials()
  const store = createSettingsStore(baseOptions({ credentials, config: { enabled: true, remoteDecisions: false } }))
  const view = await store.save({ enabled: false, remoteDecisions: true, nickname: '  Nick  ' })
  assert.deepEqual(credentials.records.get(SETTINGS_KEY), {
    kind: 'grant',
    payload: { enabled: false, remoteDecisions: true, nickname: 'Nick' },
  })
  assert.deepEqual(view, {
    enabled: false,
    remoteDecisions: true,
    nickname: 'Nick',
    hasApiKey: false,
    source: 'settings',
    replyPolicy: DEFAULT_POLICY,
    excludedWorkspaces: [],
    suppressWhenFocused: true,
    titlePrefix: '【DSH】',
  })
  assert.equal('apiKey' in view, false)
  const merged = await store.save({ enabled: true })
  assert.deepEqual(credentials.records.get(SETTINGS_KEY).payload, {
    enabled: true,
    remoteDecisions: true,
    nickname: 'Nick',
  })
  assert.equal(merged.enabled, true)
  assert.equal(merged.remoteDecisions, true)
  assert.equal(merged.nickname, 'Nick')
  const saved = await store.get()
  assert.equal(saved.enabled, true)
  assert.equal(saved.remoteDecisions, true)
  assert.equal(saved.nickname, 'Nick')
})

test('save API key writes the api-key record; empty keeps it; clear deletes it', async () => {
  const credentials = createFakeCredentials()
  const store = createSettingsStore(baseOptions({ credentials }))
  await store.save({ nickname: 'Nick', apiKey: `  ${KEY}  ` })
  assert.deepEqual(credentials.records.get(API_KEY_KEY), { kind: 'api-key', key: KEY })
  let view = await store.getView()
  assert.equal(view.hasApiKey, true)
  assert.equal(JSON.stringify(view).includes(KEY), false)

  await store.save({ nickname: 'Nick', apiKey: '' })
  assert.deepEqual(credentials.records.get(API_KEY_KEY), { kind: 'api-key', key: KEY })
  await store.save({ apiKey: '   ' })
  assert.deepEqual(credentials.records.get(API_KEY_KEY), { kind: 'api-key', key: KEY })
  assert.equal((await store.get()).apiKey, KEY)

  await store.save({ apiKey: KEY2 })
  assert.deepEqual(credentials.records.get(API_KEY_KEY), { kind: 'api-key', key: KEY2 })

  view = await store.save({ clearApiKey: true })
  assert.equal(credentials.records.has(API_KEY_KEY), false)
  assert.equal(view.hasApiKey, false)
  assert.equal((await store.get()).apiKey, undefined)

  await store.save({ apiKey: KEY2 })
  await store.save({ clearApiKey: true, apiKey: KEY })
  assert.equal(credentials.records.has(API_KEY_KEY), false)
})

test('saving a blank nickname clears the record override so config/fallback applies again', async () => {
  const credentials = createFakeCredentials({
    [SETTINGS_KEY]: { kind: 'grant', payload: { nickname: 'RecordNick', enabled: false } },
  })
  const store = createSettingsStore(baseOptions({ credentials, config: { nickname: 'ConfigNick' } }))
  const view = await store.save({ nickname: '' })
  assert.equal(view.nickname, 'ConfigNick')
  assert.deepEqual(credentials.records.get(SETTINGS_KEY), { kind: 'grant', payload: { enabled: false } })
})

test('save reports a missing credentials service, while reads still use fallback', async () => {
  const store = createSettingsStore(baseOptions({
    credentials: undefined,
    env: { MEOW_AGENT_NICKNAME: 'EnvNick', MEOW_AGENT_API_KEY: KEY },
  }))
  const settings = await store.get()
  assert.equal(settings.nickname, 'EnvNick')
  assert.equal(settings.apiKey, KEY)
  await assert.rejects(() => store.save({ enabled: false }), /凭据服务/)
})

test('credential read failures fall back silently and warnings are logged once without secrets', async () => {
  const logger = createLogger()
  let reads = 0
  const credentials = {
    async readRecord() {
      reads++
      throw new Error(`read failed for ${KEY}`)
    },
    async modifyRecord() { throw new Error('unused') },
    async deleteRecord() { throw new Error('unused') },
  }
  const store = createSettingsStore(baseOptions({
    credentials,
    logger,
    config: { nickname: 'ConfigNick' },
    env: { MEOW_AGENT_API_KEY: KEY },
  }))
  const first = await store.get()
  const second = await store.get()
  assert.equal(first.nickname, 'ConfigNick')
  assert.equal(first.apiKey, KEY)
  assert.equal(second.apiKey, KEY)
  assert.ok(reads >= 2)
  const warnings = logger.messages.filter(message => message.level === 'warn')
  assert.equal(warnings.length, 1)
  assert.equal(logger.messages.map(message => message.text).join('\n').includes(KEY), false)
})

test('a file fallback warning is logged once and never stops settings reads', async () => {
  const logger = createLogger()
  const store = createSettingsStore(baseOptions({
    credentials: createFakeCredentials(),
    logger,
    fileFallback: () => ({
      nickname: 'Nick',
      apiKey: KEY,
      configured: true,
      sources: { nickname: 'file', apiKey: 'file' },
      warning: '读取 MeoW 密钥文件失败（EACCES）',
    }),
  }))
  await store.get()
  await store.getView()
  await store.get()
  const warnings = logger.messages.filter(message => message.level === 'warn')
  assert.equal(warnings.length, 1)
  assert.ok(warnings[0].text.includes('EACCES'))
  assert.equal(warnings[0].text.includes(KEY), false)
})

test('the optional file/env fallback is read only when nickname or API key is otherwise unresolved', async () => {
  let calls = 0
  const fallback = () => {
    calls++
    return {
      nickname: 'FileNick',
      apiKey: KEY2,
      configured: true,
      sources: { nickname: 'file', apiKey: 'file' },
    }
  }

  const completeRecord = createSettingsStore(baseOptions({
    credentials: createFakeCredentials({
      [SETTINGS_KEY]: { kind: 'grant', payload: { nickname: 'RecNick' } },
      [API_KEY_KEY]: { kind: 'api-key', key: KEY },
    }),
    config: { nickname: 'ConfigNick' },
    env: { MEOW_AGENT_API_KEY: KEY2 },
    fileFallback: fallback,
  }))
  const complete = await completeRecord.get()
  assert.equal(complete.nickname, 'RecNick')
  assert.equal(complete.apiKey, KEY)
  await completeRecord.getView()
  await completeRecord.get()
  assert.equal(calls, 0)

  const configNicknameAndRecordKey = createSettingsStore(baseOptions({
    credentials: createFakeCredentials({ [API_KEY_KEY]: { kind: 'api-key', key: KEY } }),
    config: { nickname: 'ConfigNick' },
    env: { MEOW_AGENT_API_KEY: KEY2 },
    fileFallback: fallback,
  }))
  const mixed = await configNicknameAndRecordKey.get()
  assert.equal(mixed.nickname, 'ConfigNick')
  assert.equal(mixed.apiKey, KEY)
  assert.equal(calls, 0)

  const missingNickname = createSettingsStore(baseOptions({
    credentials: createFakeCredentials({ [API_KEY_KEY]: { kind: 'api-key', key: KEY } }),
    fileFallback: fallback,
  }))
  const fromFallbackNickname = await missingNickname.get()
  assert.equal(calls, 1)
  assert.equal(fromFallbackNickname.nickname, 'FileNick')
  assert.equal(fromFallbackNickname.apiKey, KEY)

  const missingKey = createSettingsStore(baseOptions({
    credentials: createFakeCredentials({
      [SETTINGS_KEY]: { kind: 'grant', payload: { nickname: 'RecNick' } },
    }),
    fileFallback: fallback,
  }))
  const fromFallbackKey = await missingKey.get()
  assert.equal(calls, 2)
  assert.equal(fromFallbackKey.nickname, 'RecNick')
  assert.equal(fromFallbackKey.apiKey, KEY2)
})

test('effective replyPolicy merges record over static config over defaults per key and is included in the safe view', async () => {
  const credentials = createFakeCredentials({
    [SETTINGS_KEY]: {
      kind: 'grant',
      payload: {
        enabled: true,
        nickname: 'Nick',
        replyPolicy: { goal: true, tool: false, completion: 'invalid', unknown: true },
      },
    },
    [API_KEY_KEY]: { kind: 'api-key', key: KEY },
  })
  const store = createSettingsStore(baseOptions({
    credentials,
    config: { replyPolicy: { approval: false, completion: true, tool: true } },
  }))
  const settings = await store.get()
  assert.deepEqual(settings.replyPolicy, {
    approval: false,
    question: true,
    completion: true,
    goal: true,
    tool: false,
  })
  const view = await store.getView()
  assert.deepEqual(view.replyPolicy, settings.replyPolicy)

  const configOnly = createSettingsStore(baseOptions({
    credentials: createFakeCredentials(),
    config: { replyPolicy: { completion: true, tool: true } },
  }))
  assert.deepEqual((await configOnly.get()).replyPolicy, {
    approval: true,
    question: true,
    completion: true,
    goal: false,
    tool: true,
  })
})

test('save supports partial replyPolicy updates, merges with the recorded policy, keeps omitted keys, and empty objects are legal', async () => {
  const credentials = createFakeCredentials()
  const store = createSettingsStore(baseOptions({
    credentials,
    config: { replyPolicy: { completion: true } },
  }))
  let view = await store.save({ replyPolicy: { tool: true, approval: false } })
  assert.deepEqual(credentials.records.get(SETTINGS_KEY), {
    kind: 'grant',
    payload: { replyPolicy: { tool: true, approval: false } },
  })
  assert.deepEqual(view.replyPolicy, {
    approval: false, question: true, completion: true, goal: false, tool: true,
  })
  assert.deepEqual((await store.get()).replyPolicy, view.replyPolicy)

  view = await store.save({ replyPolicy: { goal: true } })
  assert.deepEqual(credentials.records.get(SETTINGS_KEY).payload.replyPolicy, {
    tool: true, approval: false, goal: true,
  })
  assert.deepEqual(view.replyPolicy, {
    approval: false, question: true, completion: true, goal: true, tool: true,
  })

  const storedBeforeEmpty = JSON.stringify(credentials.records.get(SETTINGS_KEY))
  view = await store.save({ replyPolicy: {} })
  assert.equal(JSON.stringify(credentials.records.get(SETTINGS_KEY)), storedBeforeEmpty)
  assert.deepEqual(view.replyPolicy, {
    approval: false, question: true, completion: true, goal: true, tool: true,
  })

  await store.save({ enabled: false })
  assert.deepEqual(credentials.records.get(SETTINGS_KEY).payload.replyPolicy, {
    tool: true, approval: false, goal: true,
  })
  await store.save({ replyPolicy: { tool: false } })
  assert.equal((await store.get()).replyPolicy.tool, false)
  assert.equal((await store.get()).replyPolicy.completion, true)
})

test('save rejects non-object, non-boolean, and unknown-key replyPolicy values with Chinese errors and writes nothing', async () => {
  const credentials = createFakeCredentials()
  const store = createSettingsStore(baseOptions({ credentials }))
  const rejects = async (value, pattern = /回复规则/) => {
    await assert.rejects(() => store.save({ enabled: true, replyPolicy: value }), pattern)
  }
  await rejects(null, /回复规则.*对象/)
  await rejects([], /回复规则.*对象/)
  await rejects('yes', /回复规则.*对象/)
  await rejects(false, /回复规则.*对象/)
  await rejects({ tool: 'yes' }, /回复规则.*布尔/)
  await rejects({ completion: 1 }, /回复规则.*布尔/)
  await rejects({ goal: null }, /回复规则.*布尔/)
  await rejects({ unknown: true }, /回复规则.*未知/)
  await rejects({ tool: true, extra: false }, /回复规则.*未知/)
  assert.equal(credentials.records.size, 0)
})

test('suppressWhenFocused defaults true, static false applies, and record booleans override config', async () => {
  const defaults = createSettingsStore(baseOptions({ credentials: createFakeCredentials() }))
  assert.equal((await defaults.get()).suppressWhenFocused, true)
  assert.equal((await defaults.getView()).suppressWhenFocused, true)

  const staticFalse = createSettingsStore(baseOptions({
    credentials: createFakeCredentials(),
    config: { suppressWhenFocused: false },
  }))
  assert.equal((await staticFalse.get()).suppressWhenFocused, false)
  assert.equal((await staticFalse.getView()).suppressWhenFocused, false)

  const recordTrue = createSettingsStore(baseOptions({
    credentials: createFakeCredentials({
      [SETTINGS_KEY]: { kind: 'grant', payload: { suppressWhenFocused: true } },
    }),
    config: { suppressWhenFocused: false },
  }))
  assert.equal((await recordTrue.get()).suppressWhenFocused, true)
  assert.equal((await recordTrue.getView()).source, 'settings')

  const recordFalse = createSettingsStore(baseOptions({
    credentials: createFakeCredentials({
      [SETTINGS_KEY]: { kind: 'grant', payload: { suppressWhenFocused: false } },
    }),
    config: { suppressWhenFocused: true },
  }))
  assert.equal((await recordFalse.get()).suppressWhenFocused, false)
  assert.equal((await recordFalse.getView()).suppressWhenFocused, false)

  const legacyRecord = createSettingsStore(baseOptions({
    credentials: createFakeCredentials({
      [SETTINGS_KEY]: { kind: 'grant', payload: { enabled: true, nickname: 'Nick' } },
    }),
    config: { suppressWhenFocused: false },
  }))
  assert.equal((await legacyRecord.get()).suppressWhenFocused, false)
})

test('save accepts boolean suppressWhenFocused, exposes it in the view, and rejects non-booleans atomically', async () => {
  const credentials = createFakeCredentials()
  const store = createSettingsStore(baseOptions({ credentials, config: { suppressWhenFocused: true } }))
  let view = await store.save({ suppressWhenFocused: false, nickname: 'Nick' })
  assert.deepEqual(credentials.records.get(SETTINGS_KEY), {
    kind: 'grant',
    payload: { suppressWhenFocused: false, nickname: 'Nick' },
  })
  assert.equal(view.suppressWhenFocused, false)
  assert.equal(view.source, 'settings')
  assert.equal((await store.get()).suppressWhenFocused, false)

  view = await store.save({ suppressWhenFocused: true })
  assert.equal(view.suppressWhenFocused, true)
  assert.equal(credentials.records.get(SETTINGS_KEY).payload.suppressWhenFocused, true)
  const snapshot = JSON.stringify([...credentials.records])

  await assert.rejects(
    () => store.save({ enabled: false, nickname: 'Changed', suppressWhenFocused: 'false' }),
    /suppressWhenFocused 必须是布尔值/,
  )
  assert.equal(JSON.stringify([...credentials.records]), snapshot)

  const emptyCredentials = createFakeCredentials()
  const emptyStore = createSettingsStore(baseOptions({ credentials: emptyCredentials }))
  await assert.rejects(
    () => store.save({ enabled: true, suppressWhenFocused: 0 }),
    /suppressWhenFocused 必须是布尔值/,
  )
  assert.equal(emptyCredentials.records.size, 0)
})


test('excluded workspaces resolve from config then saved records, normalize input, and validate the patch', async () => {
  const credentials = createFakeCredentials()
  const store = createSettingsStore(baseOptions({
    credentials,
    config: { excludedWorkspaces: [' ws0 ', 'ws0', 'ws1'] },
  }))
  let view = await store.getView()
  assert.deepEqual(view.excludedWorkspaces, ['ws0', 'ws1'])
  assert.deepEqual((await store.get()).excludedWorkspaces, ['ws0', 'ws1'])

  view = await store.save({ excludedWorkspaces: [' ws2 ', 'ws2', 'ws3'] })
  assert.deepEqual(view.excludedWorkspaces, ['ws2', 'ws3'])
  assert.deepEqual(credentials.records.get(SETTINGS_KEY).payload.excludedWorkspaces, ['ws2', 'ws3'])
  assert.deepEqual((await store.get()).excludedWorkspaces, ['ws2', 'ws3'], 'saved record outranks static config')

  view = await store.save({ excludedWorkspaces: [] })
  assert.deepEqual(view.excludedWorkspaces, [])
  assert.deepEqual(credentials.records.get(SETTINGS_KEY).payload.excludedWorkspaces, [])

  const rejects = async (patch, pattern = /排除工作区/) => {
    await assert.rejects(() => store.save({ excludedWorkspaces: patch }), pattern)
  }
  await rejects('ws1', /排除工作区必须是数组/)
  await rejects([42], /排除工作区必须由/)
  await rejects(['x'.repeat(257)], /不能超过 256/)
  const tooMany = Array.from({ length: 501 }, (_, index) => 'ws' + index)
  await rejects(tooMany, /不能超过 500/)
  assert.deepEqual(credentials.records.get(SETTINGS_KEY).payload.excludedWorkspaces, [])
})

test('resolveConfig keeps default, custom, and empty title prefixes while invalid static values fall back to default', () => {
  assert.equal(resolveConfig({}).titlePrefix, '【DSH】')
  assert.equal(resolveConfig({ titlePrefix: ' 【值班】 ' }).titlePrefix, '【值班】')
  assert.equal(resolveConfig({ titlePrefix: '' }).titlePrefix, '')
  assert.equal(resolveConfig({ titlePrefix: '   ' }).titlePrefix, '')
  assert.equal(resolveConfig({ titlePrefix: 'x'.repeat(33) }).titlePrefix, '【DSH】')
  assert.equal(resolveConfig({ titlePrefix: 'bad\u0000prefix' }).titlePrefix, '【DSH】')
  assert.equal(resolveConfig({ titlePrefix: 42 }).titlePrefix, '【DSH】')
  assert.equal(resolveConfig({ titlePrefix: '\u200B' }).titlePrefix, '')
  assert.equal(resolveConfig({ titlePrefix: '\u200B\u200C \u2060\uFEFF' }).titlePrefix, '')
  assert.equal(resolveConfig({ titlePrefix: '👨‍👩‍👧' }).titlePrefix, '👨‍👩‍👧')
})

test('titlePrefix defaults to 【DSH】, resolves from static config/record, and empty record values override the default', async () => {
  const defaults = createSettingsStore(baseOptions({ credentials: createFakeCredentials() }))
  assert.equal((await defaults.get()).titlePrefix, '【DSH】')
  assert.equal((await defaults.getView()).titlePrefix, '【DSH】')

  const staticEmpty = createSettingsStore(baseOptions({
    credentials: createFakeCredentials(),
    config: { titlePrefix: '' },
  }))
  assert.equal((await staticEmpty.get()).titlePrefix, '')
  assert.equal((await staticEmpty.getView()).titlePrefix, '')

  const staticCustom = createSettingsStore(baseOptions({
    credentials: createFakeCredentials(),
    config: { titlePrefix: '  【静态】  ' },
  }))
  assert.equal((await staticCustom.get()).titlePrefix, '【静态】')

  const recordCustom = createSettingsStore(baseOptions({
    credentials: createFakeCredentials({
      [SETTINGS_KEY]: { kind: 'grant', payload: { titlePrefix: '  【记录】  ' } },
    }),
    config: { titlePrefix: '【静态】' },
  }))
  assert.equal((await recordCustom.get()).titlePrefix, '【记录】')
  assert.equal((await recordCustom.getView()).source, 'settings')

  for (const stored of ['', '   ']) {
    const recordEmpty = createSettingsStore(baseOptions({
      credentials: createFakeCredentials({
        [SETTINGS_KEY]: { kind: 'grant', payload: { titlePrefix: stored } },
      }),
      config: { titlePrefix: '【静态】' },
    }))
    assert.equal((await recordEmpty.get()).titlePrefix, '', JSON.stringify(stored))
    assert.equal((await recordEmpty.getView()).titlePrefix, '', JSON.stringify(stored))
    assert.equal((await recordEmpty.getView()).source, 'settings', JSON.stringify(stored))
  }

  const invalidRecord = createSettingsStore(baseOptions({
    credentials: createFakeCredentials({
      [SETTINGS_KEY]: { kind: 'grant', payload: { titlePrefix: 'x'.repeat(33) } },
    }),
    config: { titlePrefix: '【静态】' },
  }))
  assert.equal((await invalidRecord.get()).titlePrefix, '【静态】')

  const invisibleRecord = createSettingsStore(baseOptions({
    credentials: createFakeCredentials({
      [SETTINGS_KEY]: { kind: 'grant', payload: { titlePrefix: '\u200B\u2060' } },
    }),
    config: { titlePrefix: '【静态】' },
  }))
  assert.equal((await invisibleRecord.get()).titlePrefix, '')
  assert.equal((await invisibleRecord.getView()).titlePrefix, '')
  assert.equal((await invisibleRecord.getView()).source, 'settings')
})

test('save validates titlePrefix, supports empty as a real override, merges it, and keeps other fields', async () => {
  const credentials = createFakeCredentials()
  const store = createSettingsStore(baseOptions({
    credentials,
    config: { titlePrefix: '【静态】', nickname: 'Static' },
  }))
  let view = await store.save({ titlePrefix: '  【值班】   提醒  ' })
  assert.deepEqual(credentials.records.get(SETTINGS_KEY), {
    kind: 'grant',
    payload: { titlePrefix: '【值班】 提醒' },
  })
  assert.equal(view.titlePrefix, '【值班】 提醒')
  assert.equal((await store.get()).titlePrefix, '【值班】 提醒')

  view = await store.save({ titlePrefix: '' })
  assert.deepEqual(credentials.records.get(SETTINGS_KEY), {
    kind: 'grant',
    payload: { titlePrefix: '' },
  })
  assert.equal(view.titlePrefix, '')
  assert.equal((await store.get()).titlePrefix, '', 'an explicit empty prefix overrides static config/default')

  await store.save({ titlePrefix: '   ' })
  assert.equal((await store.get()).titlePrefix, '')
  assert.equal(credentials.records.get(SETTINGS_KEY).payload.titlePrefix, '')

  view = await store.save({ titlePrefix: '\u200B\u200C' })
  assert.equal(view.titlePrefix, '', 'an invisible-only prefix is treated as an explicit empty prefix')
  assert.equal((await store.get()).titlePrefix, '')
  assert.equal(credentials.records.get(SETTINGS_KEY).payload.titlePrefix, '')

  view = await store.save({ titlePrefix: '👨‍👩‍👧' })
  assert.equal(view.titlePrefix, '👨‍👩‍👧')
  assert.equal((await store.get()).titlePrefix, '👨‍👩‍👧')
  assert.equal(credentials.records.get(SETTINGS_KEY).payload.titlePrefix, '👨‍👩‍👧')

  await store.save({ titlePrefix: '【新】', enabled: false })
  assert.deepEqual(credentials.records.get(SETTINGS_KEY).payload, { titlePrefix: '【新】', enabled: false })
  await store.save({ enabled: true, nickname: 'Nick' })
  assert.deepEqual(credentials.records.get(SETTINGS_KEY).payload, {
    titlePrefix: '【新】',
    enabled: true,
    nickname: 'Nick',
  })

  const snapshot = JSON.stringify([...credentials.records])
  await assert.rejects(() => store.save({ titlePrefix: 42 }), /标题前缀必须是文本/)
  await assert.rejects(
    () => store.save({ titlePrefix: 'x'.repeat(33) }),
    /标题前缀最多 32 个 UTF-16 单元，且不能包含控制字符/,
  )
  await assert.rejects(
    () => store.save({ titlePrefix: 'bad\u0000prefix' }),
    /标题前缀最多 32 个 UTF-16 单元，且不能包含控制字符/,
  )
  await assert.rejects(
    () => store.save({ titlePrefix: 'bad\u0085prefix' }),
    /标题前缀最多 32 个 UTF-16 单元，且不能包含控制字符/,
  )
  assert.equal(JSON.stringify([...credentials.records]), snapshot)
})
