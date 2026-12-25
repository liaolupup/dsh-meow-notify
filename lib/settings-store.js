/**
 * Effective MeoW settings backed by DSH credential records.
 *
 * Records:
 * - `dsh-meow-notify/api-key`  -> { kind: 'api-key', key }
 * - `dsh-meow-notify/settings` -> { kind: 'grant', payload: { enabled, remoteDecisions, nickname } }
 *
 * Precedence on every read: credential record > static config > optional
 * env/file fallback > defaults. Nothing is cached, so save() takes effect on
 * the next notification without a restart. Reads never throw and the UI view
 * never contains key material.
 */

import os from 'node:os'

import { isValidApiKey, isValidNickname, loadMeowCredentials, resolveConfig } from './config.js'
import { normalizeTitlePrefix } from './format.js'
import { REPLY_POLICY_KEYS } from './reply-policy.js'
import { normalizeExcludedWorkspaces } from './workspace-exclusion.js'

export const API_KEY_RECORD_KEY = 'dsh-meow-notify/api-key'
export const SETTINGS_RECORD_KEY = 'dsh-meow-notify/settings'

const CONTROL_CHAR = /[\u0000-\u001f\u007f-\u009f]/
const NOOP_LOGGER = { debug() {}, info() {}, warn() {}, error() {} }

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function readRecordReplyPolicy(value) {
  const result = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result
  for (const key of REPLY_POLICY_KEYS) {
    if (typeof value[key] === 'boolean') result[key] = value[key]
  }
  return result
}

/** A user-correctable validation/storage error with a Chinese message. */
export class SettingsValidationError extends Error {
  constructor(message) {
    super(message)
    this.name = 'SettingsValidationError'
    this.code = 'INVALID_MEOW_SETTINGS'
  }
}

/**
 * @param {{
 *   credentials?: {readRecord?: Function, modifyRecord?: Function, deleteRecord?: Function},
 *   config?: object,
 *   env?: object,
 *   homeDir?: string,
 *   fileFallback?: (() => object) | object,
 *   readFileSync?: Function,
 *   logger?: object,
 * }} deps - injected services and fallbacks.
 */
export function createSettingsStore({
  credentials,
  config = {},
  env = process.env,
  homeDir = os.homedir(),
  fileFallback,
  readFileSync,
  logger = NOOP_LOGGER,
} = {}) {
  const staticConfig = resolveConfig(config)
  const log = logger && typeof logger === 'object' ? logger : NOOP_LOGGER
  const logged = new Set()

  const logOnce = (key, level, message) => {
    const dedupe = `${level}:${key}`
    if (logged.has(dedupe)) return
    logged.add(dedupe)
    try {
      if (typeof log[level] === 'function') log[level](`[dsh-meow-notify] ${message}`)
    } catch {
      // Logging must never break settings reads.
    }
  }

  const fallbackSource = () => {
    if (typeof fileFallback === 'function') return fileFallback()
    if (fileFallback && typeof fileFallback === 'object') return fileFallback
    return loadMeowCredentials({ config: staticConfig, env, homeDir, readFileSync })
  }

  const readFallbackSafely = () => {
    try {
      const value = fallbackSource()
      return value && typeof value === 'object' ? value : {}
    } catch (error) {
      logOnce('fallback-read', 'warn', `读取 MeoW 备用配置失败（${error instanceof Error ? error.name : 'error'}）`)
      return {}
    }
  }

  const readRecordSafely = async (key) => {
    if (!credentials || typeof credentials.readRecord !== 'function') return undefined
    try {
      return await credentials.readRecord(key)
    } catch (error) {
      logOnce('read-record', 'warn', `读取 MeoW 凭据记录失败（${error instanceof Error ? error.name : 'error'}）`)
      return undefined
    }
  }

  const computeEffective = async () => {
    const [apiRecord, settingsRecord] = await Promise.all([
      readRecordSafely(API_KEY_RECORD_KEY),
      readRecordSafely(SETTINGS_RECORD_KEY),
    ])
    const payload = settingsRecord?.kind === 'grant'
      && settingsRecord.payload
      && typeof settingsRecord.payload === 'object'
      && !Array.isArray(settingsRecord.payload)
      ? settingsRecord.payload
      : {}
    const recordEnabled = typeof payload.enabled === 'boolean' ? payload.enabled : undefined
    const recordRemote = typeof payload.remoteDecisions === 'boolean' ? payload.remoteDecisions : undefined
    const recordSuppressWhenFocused = typeof payload.suppressWhenFocused === 'boolean'
      ? payload.suppressWhenFocused
      : undefined
    const recordNickname = typeof payload.nickname === 'string' && isValidNickname(payload.nickname)
      ? payload.nickname.trim()
      : undefined
    const recordTitlePrefix = normalizeTitlePrefix(payload.titlePrefix)
    const recordReplyPolicy = readRecordReplyPolicy(payload.replyPolicy)
    const recordExcludedWorkspaces = Array.isArray(payload.excludedWorkspaces)
      ? normalizeExcludedWorkspaces(payload.excludedWorkspaces)
      : undefined
    const effectiveExcludedWorkspaces = recordExcludedWorkspaces !== undefined
      ? recordExcludedWorkspaces
      : normalizeExcludedWorkspaces(staticConfig.excludedWorkspaces)
    const effectiveReplyPolicy = { ...staticConfig.replyPolicy }
    for (const key of REPLY_POLICY_KEYS) {
      if (typeof recordReplyPolicy[key] === 'boolean') effectiveReplyPolicy[key] = recordReplyPolicy[key]
    }

    const recordKeyRaw = apiRecord?.kind === 'api-key' && typeof apiRecord.key === 'string'
      ? apiRecord.key.trim()
      : ''
    const recordKey = recordKeyRaw.length > 0 && isValidApiKey(recordKeyRaw) ? recordKeyRaw : undefined
    if (recordKeyRaw.length > 0 && recordKey === undefined) {
      logOnce('record-key-invalid', 'warn', 'MeoW 凭据记录中的 API Key 格式无效，已忽略该记录')
    }

    const configNickname = isValidNickname(staticConfig.nickname) ? staticConfig.nickname.trim() : undefined
    // The env/secret-file fallback is an optional last resort. Avoid its
    // synchronous file read whenever the record/config already answer both
    // the nickname and API key questions.
    const needsFallback = (recordNickname === undefined && configNickname === undefined)
      || recordKey === undefined
    const fallback = needsFallback ? readFallbackSafely() : {}
    if (typeof fallback.warning === 'string' && fallback.warning.length > 0) {
      logOnce('fallback-warning', 'warn', fallback.warning)
    }
    const fallbackNickname = isValidNickname(fallback.nickname) ? fallback.nickname.trim() : undefined
    const fallbackKey = isValidApiKey(fallback.apiKey) ? fallback.apiKey.trim() : undefined

    let nickname = ''
    let nicknameSource = 'none'
    if (recordNickname !== undefined) {
      nickname = recordNickname
      nicknameSource = 'settings'
    } else if (configNickname !== undefined) {
      nickname = configNickname
      nicknameSource = 'config'
    } else if (fallbackNickname !== undefined) {
      nickname = fallbackNickname
      const source = fallback.sources?.nickname
      nicknameSource = source === 'file' ? 'file' : source === 'env' ? 'env' : 'config'
    }

    let apiKey
    let apiKeySource = 'none'
    if (recordKey !== undefined) {
      apiKey = recordKey
      apiKeySource = 'settings'
    } else if (fallbackKey !== undefined) {
      apiKey = fallbackKey
      const source = fallback.sources?.apiKey
      apiKeySource = source === 'file' ? 'file' : 'env'
    }

    let source = 'none'
    if (apiKeySource === 'settings') source = 'settings'
    else if (apiKeySource === 'file' || apiKeySource === 'env') source = apiKeySource
    else if (nicknameSource === 'settings' || recordEnabled !== undefined || recordRemote !== undefined
      || recordSuppressWhenFocused !== undefined
      || recordTitlePrefix !== undefined
      || Object.keys(recordReplyPolicy).length > 0 || recordExcludedWorkspaces !== undefined) source = 'settings'
    else if (nicknameSource === 'config' || nicknameSource === 'file' || nicknameSource === 'env') source = nicknameSource

    return {
      ...staticConfig,
      enabled: recordEnabled ?? staticConfig.enabled,
      remoteDecisions: recordRemote ?? staticConfig.remoteDecisions,
      suppressWhenFocused: recordSuppressWhenFocused ?? staticConfig.suppressWhenFocused,
      titlePrefix: recordTitlePrefix ?? staticConfig.titlePrefix,
      replyPolicy: effectiveReplyPolicy,
      excludedWorkspaces: effectiveExcludedWorkspaces,
      nickname,
      apiKey,
      source,
      configured: Boolean(nickname && apiKey),
      sources: { nickname: nicknameSource, apiKey: apiKeySource },
    }
  }

  const getView = async () => {
    const effective = await computeEffective()
    return {
      enabled: effective.enabled,
      remoteDecisions: effective.remoteDecisions,
      suppressWhenFocused: effective.suppressWhenFocused,
      replyPolicy: { ...effective.replyPolicy },
      excludedWorkspaces: [...effective.excludedWorkspaces],
      titlePrefix: effective.titlePrefix,
      nickname: effective.nickname,
      hasApiKey: effective.apiKey !== undefined,
      source: effective.source,
    }
  }

  const save = async (patch) => {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new SettingsValidationError('设置必须是 JSON 对象')
    }
    const has = (key) => Object.hasOwn(patch, key)
    const updates = {}
    if (has('enabled')) {
      if (typeof patch.enabled !== 'boolean') throw new SettingsValidationError('enabled 必须是布尔值')
      updates.enabled = patch.enabled
    }
    if (has('remoteDecisions')) {
      if (typeof patch.remoteDecisions !== 'boolean') {
        throw new SettingsValidationError('remoteDecisions 必须是布尔值')
      }
      updates.remoteDecisions = patch.remoteDecisions
    }
    if (has('suppressWhenFocused')) {
      if (typeof patch.suppressWhenFocused !== 'boolean') {
        throw new SettingsValidationError('suppressWhenFocused 必须是布尔值')
      }
      updates.suppressWhenFocused = patch.suppressWhenFocused
    }
    if (has('titlePrefix')) {
      if (typeof patch.titlePrefix !== 'string') throw new SettingsValidationError('标题前缀必须是文本')
      const titlePrefix = normalizeTitlePrefix(patch.titlePrefix)
      if (titlePrefix === undefined) {
        throw new SettingsValidationError('标题前缀最多 32 个 UTF-16 单元，且不能包含控制字符')
      }
      updates.titlePrefix = titlePrefix
    }
    if (has('replyPolicy')) {
      const value = patch.replyPolicy
      if (!isPlainObject(value)) {
        throw new SettingsValidationError('回复规则必须是包含布尔值的对象')
      }
      const replyPolicy = {}
      for (const key of Object.keys(value)) {
        if (!REPLY_POLICY_KEYS.includes(key)) {
          throw new SettingsValidationError(`回复规则包含未知的项目：${key}`)
        }
        if (typeof value[key] !== 'boolean') {
          throw new SettingsValidationError(`回复规则的值必须是布尔值：${key}`)
        }
        replyPolicy[key] = value[key]
      }
      if (Object.keys(replyPolicy).length > 0) updates.replyPolicy = replyPolicy
    }
    if (has('excludedWorkspaces')) {
      const value = patch.excludedWorkspaces
      if (!Array.isArray(value)) throw new SettingsValidationError('排除工作区必须是数组')
      if (value.length > 500) throw new SettingsValidationError('排除工作区数量不能超过 500 个')
      for (const entry of value) {
        if (typeof entry !== 'string') throw new SettingsValidationError('排除工作区必须由工作区 ID 字符串组成')
        if (entry.length > 256) throw new SettingsValidationError('排除工作区 ID 不能超过 256 个字符')
      }
      updates.excludedWorkspaces = normalizeExcludedWorkspaces(value)
    }
    if (has('nickname')) {
      if (typeof patch.nickname !== 'string') throw new SettingsValidationError('昵称必须是文本')
      const nickname = patch.nickname.trim()
      if (nickname.length > 128) throw new SettingsValidationError('昵称不能超过 128 个字符')
      if (CONTROL_CHAR.test(nickname)) throw new SettingsValidationError('昵称不能包含控制字符')
      updates.nickname = nickname
    }
    let clearApiKey = false
    if (has('clearApiKey')) {
      if (typeof patch.clearApiKey !== 'boolean') throw new SettingsValidationError('clearApiKey 必须是布尔值')
      clearApiKey = patch.clearApiKey === true
    }
    let newApiKey
    if (has('apiKey')) {
      if (typeof patch.apiKey !== 'string') throw new SettingsValidationError('API Key 必须是文本')
      const key = patch.apiKey.trim()
      if (key.length > 0) {
        if (!isValidApiKey(key)) {
          throw new SettingsValidationError('API Key 格式无效：应为 mw_ 开头加 22 位字母、数字、下划线或连字符')
        }
        newApiKey = key
      }
    }

    const needsSettingsWrite = Object.keys(updates).length > 0
    const needsKeyDelete = clearApiKey
    const needsKeyWrite = newApiKey !== undefined && !clearApiKey
    if (!needsSettingsWrite && !needsKeyDelete && !needsKeyWrite) return await getView()

    if (!credentials || typeof credentials.modifyRecord !== 'function' || typeof credentials.deleteRecord !== 'function') {
      throw new SettingsValidationError('凭据服务不可用，暂时无法保存设置')
    }

    if (needsSettingsWrite) {
      await credentials.modifyRecord(SETTINGS_RECORD_KEY, async (current) => {
        const existing = current?.kind === 'grant'
          && current.payload
          && typeof current.payload === 'object'
          && !Array.isArray(current.payload)
          ? { ...current.payload }
          : {}
        const { replyPolicy: replyPolicyUpdates, ...otherUpdates } = updates
        Object.assign(existing, otherUpdates)
        if (replyPolicyUpdates !== undefined) {
          existing.replyPolicy = {
            ...readRecordReplyPolicy(existing.replyPolicy),
            ...replyPolicyUpdates,
          }
        }
        if (existing.nickname === '') delete existing.nickname
        return { kind: 'grant', payload: existing }
      })
    }
    if (needsKeyDelete) {
      await credentials.deleteRecord(API_KEY_RECORD_KEY)
    } else if (needsKeyWrite) {
      const key = newApiKey
      await credentials.modifyRecord(API_KEY_RECORD_KEY, async () => ({ kind: 'api-key', key }))
    }
    return await getView()
  }

  return {
    /** Effective runtime settings (contains apiKey; never pass this to the UI). */
    get: computeEffective,
    /** Safe UI view with no key material. */
    getView,
    /** Validate and persist a partial settings patch; returns the new safe view. */
    save,
  }
}
