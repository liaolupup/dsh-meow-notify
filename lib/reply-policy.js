/**
 * Per-kind phone reply policy shared by config, settings, hooks, and sender.
 *
 * approval/question require the global remoteDecisions switch as well as
 * their own flag. completion/goal/tool need only their own boolean.
 */

export const REPLY_POLICY_KEYS = Object.freeze(['approval', 'question', 'completion', 'goal', 'tool'])

export const DEFAULT_REPLY_POLICY = Object.freeze({
  approval: true,
  question: true,
  completion: false,
  goal: false,
  tool: false,
})

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Resolve a complete five-key boolean policy from a settings/config object
 * (`replyPolicy` field) or from a policy-shaped object. Missing, unknown, or
 * non-boolean values fall back to the defaults.
 */
export function resolveReplyPolicy(source) {
  let raw
  if (isPlainObject(source)) {
    raw = Object.prototype.hasOwnProperty.call(source, 'replyPolicy')
      ? source.replyPolicy
      : source
  }
  const policy = isPlainObject(raw) ? raw : {}
  const result = {}
  for (const key of REPLY_POLICY_KEYS) {
    result[key] = typeof policy[key] === 'boolean' ? policy[key] : DEFAULT_REPLY_POLICY[key]
  }
  return result
}

/**
 * Whether this notification kind may use phone reply at all.
 * approval/question additionally require remoteDecisions=true.
 */
export function allowsKindReply(settingsOrConfig, kind) {
  const normalizedKind = kind === 'user-question' ? 'question' : kind
  if (!REPLY_POLICY_KEYS.includes(normalizedKind)) return false
  const policy = resolveReplyPolicy(settingsOrConfig)
  if (normalizedKind === 'approval' || normalizedKind === 'question') {
    return settingsOrConfig?.remoteDecisions === true && policy[normalizedKind] === true
  }
  return policy[normalizedKind] === true
}
