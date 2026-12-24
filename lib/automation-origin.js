/**
 * Decide whether the active turn was started by a DSH Schedule due delivery.
 *
 * DSH Schedule injects both real due reminders and change notices as
 * `user/message` events with `source.kind === 'schedule'`:
 * - a due one-shot/batch reminder starts with `[SCHEDULE REMINDER]` or
 *   `[SCHEDULE REMINDER BATCH]` rendered by the scheduler, after a real
 *   `turn/start` opened its turn;
 * - `[SCHEDULE CHANGE]` is only a next-step notice (it never opens a turn) and
 *   can be injected into a manual conversation turn, so it must not exempt.
 * New turns can also be opened by other sources such as `goal` or
 * `session-auto-resume`; inspecting only the active turn avoids inheriting a
 * reminder from an earlier turn in the same session.
 *
 * Only inspect `user/message` events after the newest `turn/start` and before
 * any following `turn/end` (a closed turn has no active automation origin).
 * The turn is an automation turn only when such a message has
 * `source.kind === 'schedule'` AND its text (string content or text blocks,
 * leading whitespace trimmed) starts with the due reminder framing.
 * Missing/malformed logs, read errors, or no matching message -> false
 * (fail-closed, so foreground suppression stays in effect).
 */

const SCHEDULE_DUE_FRAMING = /^\[SCHEDULE REMINDER(?: BATCH)?\]/

function extractText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return undefined
  let text = ''
  for (const block of content) {
    if (!block || typeof block !== 'object' || typeof block.text !== 'string') return undefined
    text += block.text
  }
  return text
}

/**
 * @param {any} session - DSH agent session.
 * @returns {boolean} whether the active turn is a DSH Schedule due delivery.
 */
export function isScheduledAutomationTurn(session) {
  try {
    if (typeof session?.snapshotEvents !== 'function') return false
    const events = session.snapshotEvents()
    if (!Array.isArray(events)) return false
    let turnStart = -1
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i]?.type === 'turn/start') {
        turnStart = i
        break
      }
    }
    if (turnStart < 0) return false
    let matched = false
    for (let i = turnStart + 1; i < events.length; i++) {
      const event = events[i]
      if (event?.type === 'turn/end') return false
      if (event?.type !== 'user/message') continue
      if (event.data?.source?.kind !== 'schedule') continue
      const text = extractText(event.data?.content)
      if (typeof text === 'string' && SCHEDULE_DUE_FRAMING.test(text.trimStart())) matched = true
    }
    return matched
  } catch {
    return false
  }
}
