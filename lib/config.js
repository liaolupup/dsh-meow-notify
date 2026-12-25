/**
 * Static plugin configuration, validation, and the optional file/env
 * credential fallback. The primary credential store is the DSH credentials
 * service (see settings-store.js); this module keeps the no-settings-page
 * deployment working without ever logging a key.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { DEFAULT_TITLE_PREFIX, normalizeTitlePrefix } from './format.js'
import { API_KEY_PATTERN, DEFAULT_BASE_URL, DEFAULT_MANAGE_BASE_URL } from './meow-client.js'
import { DEFAULT_REPLY_POLICY, resolveReplyPolicy } from './reply-policy.js'
import { normalizeExcludedWorkspaces } from './workspace-exclusion.js'

export const NICKNAME_MAX_UNITS = 128
const CONTROL_CHAR = /[\u0000-\u001f\u007f-\u009f]/

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  remoteDecisions: true,
  suppressWhenFocused: true,
  titlePrefix: DEFAULT_TITLE_PREFIX,
  nickname: '',
  secretsFile: undefined,
  baseUrl: DEFAULT_BASE_URL,
  manageBaseUrl: DEFAULT_MANAGE_BASE_URL,
  category: 'DSH 通知',
  debounceMs: 8000,
  completionMinDurationSec: 600,
  completionDedupeSec: 60,
  llmMinIntervalSec: 90,
  llmMaxPerHour: 8,
  dedupeWindowSec: 600,
  replyWaitMinutes: 60,
  pollIntervalMs: 60000,
  historyFile: undefined,
  historyMaxEntries: 500,
  replyPolicy: DEFAULT_REPLY_POLICY,
  excludedWorkspaces: [],
})

/** Validate a MeoW nickname exactly as the API accepts it. */
export function isValidNickname(value) {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  return trimmed.length > 0 && value.length <= NICKNAME_MAX_UNITS && !CONTROL_CHAR.test(value)
}

/** Validate a MeoW Agent API key (`mw_` + 22 URL-safe characters). */
export function isValidApiKey(value) {
  return typeof value === 'string' && API_KEY_PATTERN.test(value.trim())
}

function resolveHttpUrl(value, fallback) {
  if (typeof value !== 'string' || value.trim().length === 0) return fallback
  try {
    const parsed = new URL(value.trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return fallback
    return value.trim().replace(/\/+$/, '')
  } catch {
    return fallback
  }
}

function resolveNumber(value, fallback, { min = 0, max = Number.POSITIVE_INFINITY, integer = false } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  let n = integer ? Math.floor(value) : value
  if (n < min) n = min
  if (n > max) n = max
  return n
}

/**
 * Merge defaults with user-provided static configuration. Invalid fields fall
 * back to their defaults instead of breaking plugin activation; the polling
 * interval is clamped to the MeoW-safe production floor of 50 seconds.
 * @param {unknown} raw - row config from cordis.patch.yml.
 * @returns {typeof DEFAULT_CONFIG}
 */
export function resolveConfig(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const bool = (value, fallback) => (typeof value === 'boolean' ? value : fallback)
  const str = (value, fallback) => (typeof value === 'string' && value.trim().length > 0 ? value.trim() : fallback)
  return {
    enabled: bool(input.enabled, DEFAULT_CONFIG.enabled),
    remoteDecisions: bool(input.remoteDecisions, DEFAULT_CONFIG.remoteDecisions),
    suppressWhenFocused: bool(input.suppressWhenFocused, DEFAULT_CONFIG.suppressWhenFocused),
    titlePrefix: normalizeTitlePrefix(input.titlePrefix) ?? DEFAULT_CONFIG.titlePrefix,
    nickname: typeof input.nickname === 'string' ? input.nickname.trim() : DEFAULT_CONFIG.nickname,
    secretsFile: typeof input.secretsFile === 'string' && input.secretsFile.trim().length > 0
      ? input.secretsFile.trim()
      : undefined,
    baseUrl: resolveHttpUrl(input.baseUrl, DEFAULT_CONFIG.baseUrl),
    manageBaseUrl: resolveHttpUrl(input.manageBaseUrl, DEFAULT_CONFIG.manageBaseUrl),
    category: str(input.category, DEFAULT_CONFIG.category),
    debounceMs: resolveNumber(input.debounceMs, DEFAULT_CONFIG.debounceMs, { min: 0 }),
    completionMinDurationSec: resolveNumber(
      input.completionMinDurationSec,
      DEFAULT_CONFIG.completionMinDurationSec,
      { min: 0 },
    ),
    completionDedupeSec: resolveNumber(input.completionDedupeSec, DEFAULT_CONFIG.completionDedupeSec, { min: 0 }),
    llmMinIntervalSec: resolveNumber(input.llmMinIntervalSec, DEFAULT_CONFIG.llmMinIntervalSec, { min: 0 }),
    llmMaxPerHour: resolveNumber(input.llmMaxPerHour, DEFAULT_CONFIG.llmMaxPerHour, { min: 1, integer: true }),
    dedupeWindowSec: resolveNumber(input.dedupeWindowSec, DEFAULT_CONFIG.dedupeWindowSec, { min: 0 }),
    replyWaitMinutes: resolveNumber(input.replyWaitMinutes, DEFAULT_CONFIG.replyWaitMinutes, { min: 0 }),
    pollIntervalMs: resolveNumber(input.pollIntervalMs, DEFAULT_CONFIG.pollIntervalMs, { min: 50000 }),
    historyFile: typeof input.historyFile === 'string' && input.historyFile.trim().length > 0
      ? input.historyFile.trim()
      : undefined,
    historyMaxEntries: resolveNumber(
      input.historyMaxEntries,
      DEFAULT_CONFIG.historyMaxEntries,
      { min: 50, max: 5000, integer: true },
    ),
    replyPolicy: resolveReplyPolicy({ replyPolicy: input.replyPolicy }),
    excludedWorkspaces: normalizeExcludedWorkspaces(input.excludedWorkspaces),
  }
}

/**
 * Resolve the optional secret file path: config.secretsFile overrides
 * $DSH_HOME/meow-notify.secret.json, which defaults to ~/.dsh/meow-notify.secret.json.
 */
export function resolveSecretsFile({ config = {}, env = process.env, homeDir = os.homedir() } = {}) {
  const override = typeof config.secretsFile === 'string' ? config.secretsFile.trim() : ''
  if (override.length > 0) {
    if (override === '~') return homeDir
    if (override.startsWith('~/')) return path.join(homeDir, override.slice(2))
    if (path.isAbsolute(override)) return override
    return path.resolve(homeDir, override)
  }
  const dshHome = typeof env?.DSH_HOME === 'string' && env.DSH_HOME.trim().length > 0
    ? env.DSH_HOME.trim()
    : path.join(homeDir, '.dsh')
  return path.join(dshHome, 'meow-notify.secret.json')
}

/**
 * Resolve the notification history file path: config.historyFile overrides
 * $DSH_HOME/meow-notify-history.json, which defaults to
 * ~/.dsh/meow-notify-history.json.
 */
export function resolveHistoryFile({ config = {}, env = process.env, homeDir = os.homedir() } = {}) {
  const override = typeof config?.historyFile === 'string' ? config.historyFile.trim() : ''
  if (override.length > 0) {
    if (override === '~') return homeDir
    if (override.startsWith('~/')) return path.join(homeDir, override.slice(2))
    if (path.isAbsolute(override)) return override
    return path.resolve(homeDir, override)
  }
  const dshHome = typeof env?.DSH_HOME === 'string' && env.DSH_HOME.trim().length > 0
    ? env.DSH_HOME.trim()
    : path.join(homeDir, '.dsh')
  return path.join(dshHome, 'meow-notify-history.json')
}

/**
 * Read the optional JSON secret file and environment fallback. Never throws;
 * malformed input returns an unconfigured result plus a warning that contains
 * no key material.
 *
 * Precedence matches the original design: file values, then environment
 * variables, then `config.nickname` for the nickname only.
 * @param {{config?: object, env?: object, homeDir?: string, readFileSync?: Function}} [input] - sources.
 * @returns {{nickname: string, apiKey: string|undefined, configured: boolean, sources: {nickname: string, apiKey: string}, warning?: string}}
 */
export function loadMeowCredentials({
  config = {},
  env = process.env,
  homeDir = os.homedir(),
  readFileSync = fs.readFileSync,
} = {}) {
  const secretsFile = resolveSecretsFile({ config, env, homeDir })
  let fileData = {}
  let warning
  try {
    const raw = readFileSync(secretsFile, 'utf8')
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      parsed = undefined
      warning = 'MeoW 密钥文件格式无效，已忽略该文件'
    }
    if (parsed !== undefined) {
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) fileData = parsed
      else warning = 'MeoW 密钥文件格式无效，已忽略该文件'
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      warning = `读取 MeoW 密钥文件失败（${typeof error?.code === 'string' ? error.code : 'error'}）`
    }
  }

  const fileKeyRaw = typeof fileData.apiKey === 'string' ? fileData.apiKey.trim() : ''
  const fileKey = fileKeyRaw.length > 0 && isValidApiKey(fileKeyRaw) ? fileKeyRaw : undefined
  if (fileKeyRaw.length > 0 && !fileKey && warning === undefined) {
    warning = 'MeoW 密钥文件中的 API Key 格式无效，已忽略该密钥'
  }
  const fileNickname = typeof fileData.nickname === 'string' && isValidNickname(fileData.nickname)
    ? fileData.nickname.trim()
    : undefined

  const envKeyRaw = typeof env?.MEOW_AGENT_API_KEY === 'string' ? env.MEOW_AGENT_API_KEY.trim() : ''
  const envKey = envKeyRaw.length > 0 && isValidApiKey(envKeyRaw) ? envKeyRaw : undefined
  const envNicknameRaw = typeof env?.MEOW_AGENT_NICKNAME === 'string' ? env.MEOW_AGENT_NICKNAME : ''
  const envNickname = isValidNickname(envNicknameRaw) ? envNicknameRaw.trim() : undefined
  const configNickname = isValidNickname(config?.nickname) ? config.nickname.trim() : undefined

  let nickname = ''
  let nicknameSource = 'none'
  if (fileNickname !== undefined) {
    nickname = fileNickname
    nicknameSource = 'file'
  } else if (envNickname !== undefined) {
    nickname = envNickname
    nicknameSource = 'env'
  } else if (configNickname !== undefined) {
    nickname = configNickname
    nicknameSource = 'config'
  }

  let apiKey
  let apiKeySource = 'none'
  if (fileKey !== undefined) {
    apiKey = fileKey
    apiKeySource = 'file'
  } else if (envKey !== undefined) {
    apiKey = envKey
    apiKeySource = 'env'
  }

  const out = {
    nickname,
    apiKey,
    configured: Boolean(nickname && apiKey),
    sources: { nickname: nicknameSource, apiKey: apiKeySource },
  }
  if (warning !== undefined) out.warning = warning
  return out
}
