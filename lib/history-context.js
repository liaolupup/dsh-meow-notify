/**
 * Build the display-only context stored with a notification history entry.
 * This is derived from the live agent/session at send time; it never contains
 * credentials or request headers.
 */

import { truncateUtf16 } from './format.js'

export const HISTORY_SESSION_TITLE_MAX_UNITS = 80

export function basenameFromPath(value) {
  if (typeof value !== 'string' || value.trim().length === 0) return undefined
  const parts = value.trim().split(/[\\/]+/).filter(Boolean)
  return parts.length > 0 ? parts[parts.length - 1] : undefined
}

/**
 * @param {{agent?: object, session?: object, sessionTitle?: string|Function, sessionId?: string, agentId?: string}} [input]
 * @returns {{sessionId?: string, agentId?: string, workspacePath?: string, workspaceName?: string, sessionTitle?: string}}
 */
export function createHistoryContext({
  agent,
  session,
  sessionTitle,
  sessionId,
  agentId,
} = {}) {
  const result = {}
  const actualSession = session ?? agent?.session
  const actualSessionId = typeof sessionId === 'string' && sessionId.length > 0
    ? sessionId
    : actualSession?.id
  if (typeof actualSessionId === 'string' && actualSessionId.length > 0) {
    result.sessionId = actualSessionId
  }
  const actualAgentId = typeof agentId === 'string' && agentId.length > 0 ? agentId : agent?.id
  if (typeof actualAgentId === 'string' && actualAgentId.length > 0) {
    result.agentId = actualAgentId
  }
  const cwd = actualSession?.header?.cwd
  if (typeof cwd === 'string' && cwd.trim().length > 0) {
    const workspacePath = cwd.trim()
    result.workspacePath = workspacePath
    const workspaceName = basenameFromPath(workspacePath)
    if (workspaceName !== undefined) result.workspaceName = workspaceName
  }
  let title = sessionTitle
  if (typeof title === 'function') {
    try {
      title = title(actualSession)
    } catch {
      title = undefined
    }
  }
  if (typeof title === 'string' && title.trim().length > 0) {
    result.sessionTitle = truncateUtf16(title.trim(), HISTORY_SESSION_TITLE_MAX_UNITS)
  }
  return result
}
