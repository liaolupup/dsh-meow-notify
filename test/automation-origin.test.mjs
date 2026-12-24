import test from 'node:test'
import assert from 'node:assert/strict'

import { isScheduledAutomationTurn } from '../lib/automation-origin.js'

const REMINDER = '[SCHEDULE REMINDER]\nThis is a scheduled message from the user\nschedule_id_json: "s1"'
const BATCH_REMINDER = '[SCHEDULE REMINDER BATCH]\nThis is a scheduled message from the user\nreminders_json: []'
const CHANGE = '[SCHEDULE CHANGE]\nA scheduled task involving this session was changed outside this session.'
const text = (value) => [{ type: 'text', text: value }]
const turnStart = (turn = 1) => ({ type: 'turn/start', data: { turn } })
const turnEnd = (turn = 1) => ({ type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
const message = (kind, content, extra = {}) => ({
  type: 'user/message',
  data: {
    role: 'user',
    content,
    ...(kind === undefined ? {} : { source: { kind } }),
    ...extra,
  },
})
const reminder = (body = REMINDER) => message('schedule', text(body))
const change = () => message('schedule', text(CHANGE))
const human = (body = '手动消息') => message('user', text(body))
const synthetic = (kind, body = '合成上下文') => message(kind, text(body))
const sessionWith = (events) => ({ snapshotEvents: () => events })

test('a real turn/start followed by a due reminder user/message is an automation turn', () => {
  assert.equal(isScheduledAutomationTurn(sessionWith([turnStart(1), reminder()])), true)
  assert.equal(isScheduledAutomationTurn(sessionWith([
    turnStart(1),
    reminder(),
    synthetic('runtime-context'),
    synthetic('skill-catalog'),
    synthetic('time-context'),
    { type: 'assistant/message', data: {} },
    { type: 'tool/call', data: {} },
    { type: 'tool/result', data: {} },
    synthetic('runtime-context'),
  ])), true)
  assert.equal(isScheduledAutomationTurn(sessionWith([
    turnStart(1),
    { type: 'step/start', data: { turn: 1, step: 0 } },
    reminder(),
  ])), true)
})

test('string content and multiple text blocks are supported, with leading whitespace trimmed before framing', () => {
  assert.equal(isScheduledAutomationTurn(sessionWith([
    turnStart(1),
    message('schedule', REMINDER),
  ])), true)
  assert.equal(isScheduledAutomationTurn(sessionWith([
    turnStart(1),
    message('schedule', `\n\t  ${REMINDER}`),
  ])), true)
  assert.equal(isScheduledAutomationTurn(sessionWith([
    turnStart(1),
    message('schedule', [{ type: 'text', text: '\n  ' }, { type: 'text', text: REMINDER }]),
  ])), true)
})

test('batch framing is recognized as a due reminder', () => {
  assert.equal(isScheduledAutomationTurn(sessionWith([turnStart(1), reminder(BATCH_REMINDER)])), true)
  assert.equal(isScheduledAutomationTurn(sessionWith([
    turnStart(1),
    message('schedule', text(`  ${BATCH_REMINDER}`)),
    synthetic('runtime-context'),
  ])), true)
})

test('a schedule-kind notice without due reminder framing is not an automation turn', () => {
  assert.equal(isScheduledAutomationTurn(sessionWith([turnStart(1), change()])), false)
  assert.equal(isScheduledAutomationTurn(sessionWith([turnStart(1), human(), change()])), false)
  assert.equal(isScheduledAutomationTurn(sessionWith([turnStart(1), change(), human()])), false)
  assert.equal(isScheduledAutomationTurn(sessionWith([
    turnStart(1), reminder(), turnEnd(1),
    turnStart(2), change(),
  ])), false)
  // A change notice injected into the same automation turn does not remove
  // the due reminder that opened it.
  assert.equal(isScheduledAutomationTurn(sessionWith([
    turnStart(1), reminder(), change(), synthetic('runtime-context'),
  ])), true)
})

test('a later new turn started by goal or session-auto-resume does not inherit an earlier reminder', () => {
  assert.equal(isScheduledAutomationTurn(sessionWith([
    turnStart(1), reminder(), turnEnd(1),
    turnStart(2), message('goal', text('继续完成目标')),
  ])), false)
  assert.equal(isScheduledAutomationTurn(sessionWith([
    turnStart(1), reminder(), turnEnd(1),
    turnStart(2), message('session-auto-resume', text('继续会话')),
  ])), false)
  assert.equal(isScheduledAutomationTurn(sessionWith([
    turnStart(1), reminder(), turnEnd(1),
    turnStart(2), human(),
  ])), false)
  assert.equal(isScheduledAutomationTurn(sessionWith([
    turnStart(1), reminder(), turnEnd(1),
    turnStart(2), change(), human(),
  ])), false)
})

test('within one automation turn synthetic retry/context keeps the reminder; a new turn without one does not', () => {
  assert.equal(isScheduledAutomationTurn(sessionWith([
    turnStart(1), reminder(), synthetic('retry'), synthetic('runtime-context'),
  ])), true)
  assert.equal(isScheduledAutomationTurn(sessionWith([
    turnStart(1), reminder(), turnEnd(1),
    turnStart(2), synthetic('retry'),
  ])), false)
})

test('source user, other kinds, or legacy messages with reminder-like text are not exempt', () => {
  assert.equal(isScheduledAutomationTurn(sessionWith([
    turnStart(1), message('user', text(REMINDER)),
  ])), false)
  assert.equal(isScheduledAutomationTurn(sessionWith([
    turnStart(1), message('user', REMINDER),
  ])), false)
  assert.equal(isScheduledAutomationTurn(sessionWith([
    turnStart(1), message('runtime-context', text(REMINDER)),
  ])), false)
  assert.equal(isScheduledAutomationTurn(sessionWith([
    turnStart(1), message(undefined, text(REMINDER)),
  ])), false)
  assert.equal(isScheduledAutomationTurn(sessionWith([
    turnStart(1), message('goal', text(REMINDER)),
  ])), false)
})

test('missing turn/start, missing snapshotEvents, non-array results, and read failures fail closed', () => {
  assert.equal(isScheduledAutomationTurn(sessionWith([reminder()])), false)
  assert.equal(isScheduledAutomationTurn(sessionWith([reminder(), synthetic('runtime-context')])), false)
  assert.equal(isScheduledAutomationTurn(sessionWith([])), false)
  assert.equal(isScheduledAutomationTurn(sessionWith([{ type: 'assistant/message', data: {} }])), false)
  assert.equal(isScheduledAutomationTurn(undefined), false)
  assert.equal(isScheduledAutomationTurn(null), false)
  assert.equal(isScheduledAutomationTurn({}), false)
  assert.equal(isScheduledAutomationTurn({ snapshotEvents: 'not-a-function' }), false)
  assert.equal(isScheduledAutomationTurn({ snapshotEvents: () => undefined }), false)
  assert.equal(isScheduledAutomationTurn({ snapshotEvents: () => null }), false)
  assert.equal(isScheduledAutomationTurn({ snapshotEvents: () => ({ events: [turnStart(1), reminder()] }) }), false)
  assert.equal(isScheduledAutomationTurn({ snapshotEvents: () => { throw new Error('log unavailable') } }), false)
})

test('turns with no user message, already-ended last turns, and non-real content structures fail closed', () => {
  assert.equal(isScheduledAutomationTurn(sessionWith([turnStart(1)])), false)
  assert.equal(isScheduledAutomationTurn(sessionWith([turnStart(1), synthetic('runtime-context')])), false)
  assert.equal(isScheduledAutomationTurn(sessionWith([turnStart(1), reminder(), turnEnd(1)])), false)
  assert.equal(isScheduledAutomationTurn(sessionWith([turnStart(1), turnEnd(1), reminder()])), false)

  const malformed = [
    message('schedule', undefined),
    message('schedule', null),
    message('schedule', 42),
    message('schedule', { text: REMINDER }),
    message('schedule', [{ type: 'image', image: {} }]),
    message('schedule', [{ type: 'text' }]),
    message('schedule', [{ type: 'text', text: REMINDER }, null]),
    message('schedule', [REMINDER]),
  ]
  for (const event of malformed) {
    assert.equal(isScheduledAutomationTurn(sessionWith([turnStart(1), event])), false)
  }
})
