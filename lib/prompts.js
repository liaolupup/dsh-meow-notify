/**
 * Pure mapping between DSH approval/question semantics and MeoW choices.
 */

import { buildReplyOptions, toMeowId, truncateUtf16 } from './format.js'

export { formatReplyForAgent, summarizeQuestions } from './format.js'

const APPROVAL_REJECT_WORDS = new Set(['拒绝', 'reject', 'deny'])

/**
 * True only for the exact refusal words (plus optional trailing punctuation).
 * No substring matching: ordinary supplement text must not become a reject.
 */
export function isApprovalRejectText(value) {
  if (typeof value !== 'string') return false
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[.。!！?？,，;；:：]+$/u, '')
    .trim()
  return APPROVAL_REJECT_WORDS.has(normalized)
}

/**
 * Map an approval choice to a DSH ApprovalOutcome.
 *
 * The current notification offers only the explicit `allow` option. Legacy
 * explicit `reject` is still accepted defensively. With no selected option,
 * only an exact refusal word in choice.text means rejected; other text is a
 * supplement (returns null and the caller keeps waiting).
 * @param {{selectedOptionIds?: string[], text?: string}|undefined} choice - parsed phone choice.
 * @returns {'allowed-once'|'rejected'|null}
 */
export function decideApprovalReply(choice) {
  const ids = Array.isArray(choice?.selectedOptionIds) ? choice.selectedOptionIds : []
  if (ids.length === 1) {
    if (ids[0] === 'allow') return 'allowed-once'
    if (ids[0] === 'reject') return 'rejected'
    return null
  }
  if (ids.length > 1) return null
  return isApprovalRejectText(choice?.text) ? 'rejected' : null
}

/**
 * Build one MeoW option set per DSH question. Original DSH labels are kept in
 * `optionLabels` (untruncated) so a selected id maps back to the original
 * option label, never to the shortened display label.
 * @param {Array<{id: string, question?: string, options?: Array<{label: string}>, multiSelect?: boolean}>} questions - DSH questions.
 * @param {{maxOptions?: number, truncate?: (s: string, n: number) => string}} [opts] - limits.
 * @returns {Array<{question: object, questionId: string, meowOptions: object|undefined, optionLabels: Record<string, string>}>}
 */
export function buildQuestionPlan(questions, opts = {}) {
  const list = Array.isArray(questions) ? questions : []
  const { maxOptions = 8, truncate } = opts
  return list.map((question) => {
    const labels = Array.isArray(question?.options)
      ? question.options.map(option => ({ label: option?.label }))
      : []
    const { replyOptions, optionLabels } = buildReplyOptions(labels, {
      questionId: question?.id === undefined ? '' : question.id,
      maxOptions,
      ...(typeof truncate === 'function' ? { truncate } : {}),
    })
    return {
      question,
      questionId: replyOptions?.questionId ?? toMeowId(question?.id),
      meowOptions: replyOptions,
      optionLabels,
    }
  })
}

/**
 * Map one MeoW reply (structured choice or free text) to a DSH answer item.
 *
 * DSH semantics implemented here:
 * - single select: more than one selected id is invalid, even with a note;
 *   one selected id + custom text => selected [] and custom text;
 * - multi select => selected labels plus optional custom supplement;
 * - no options / free text => selected [] and custom text.
 * @param {{id: string, multiSelect?: boolean, options?: Array<{label: string}>}} question - DSH question.
 * @param {{text?: string, choice?: {questionId: string, selectedOptionIds?: string[], text?: string}}} reply - reply from the manager.
 * @param {{questionId?: string, optionLabels?: Record<string, string>}} [plan] - the prebuilt plan entry, optional.
 * @returns {{id: string, selected: string[], custom?: string}|null}
 */
export function mapQuestionReply(question, reply, plan) {
  if (!question || typeof question !== 'object' || !reply || typeof reply !== 'object') return null
  const choice = reply.choice
  if (choice && typeof choice === 'object') {
    const expectedId = plan?.questionId ?? toMeowId(question.id)
    if (choice.questionId !== expectedId) return null
    const optionLabels = plan?.optionLabels ?? buildQuestionPlan([question])[0].optionLabels
    const labels = []
    const ids = Array.isArray(choice.selectedOptionIds) ? choice.selectedOptionIds : []
    // MeoW's reply UI is multi-select only. Enforce DSH's single-select rule
    // here in the plugin: several selected ids are invalid regardless of note.
    if (question.multiSelect !== true && ids.length > 1) return null
    for (const id of ids) {
      const label = optionLabels[id]
      if (typeof label === 'string' && !labels.includes(label)) labels.push(label)
    }
    const note = typeof choice.text === 'string' ? choice.text : ''
    const hasNote = note.trim().length > 0
    if (question.multiSelect === true) {
      if (labels.length === 0 && !hasNote) return null
      const answer = { id: question.id, selected: labels }
      if (hasNote) answer.custom = note
      return answer
    }
    if (hasNote) return { id: question.id, selected: [], custom: note }
    if (labels.length > 0) return { id: question.id, selected: labels }
    return null
  }
  const text = typeof reply.text === 'string' ? reply.text : ''
  if (text.trim().length === 0) return null
  return { id: question.id, selected: [], custom: text }
}

export { truncateUtf16 }
