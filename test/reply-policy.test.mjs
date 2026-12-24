import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_REPLY_POLICY,
  REPLY_POLICY_KEYS,
  allowsKindReply,
  resolveReplyPolicy,
} from '../lib/reply-policy.js'
import { resolveConfig } from '../lib/config.js'

test('the default reply policy allows only approval and question, and has exactly five keys', () => {
  assert.deepEqual(Array.from(REPLY_POLICY_KEYS), ['approval', 'question', 'completion', 'goal', 'tool'])
  assert.deepEqual({ ...DEFAULT_REPLY_POLICY }, {
    approval: true,
    question: true,
    completion: false,
    goal: false,
    tool: false,
  })
  assert.deepEqual(resolveReplyPolicy(undefined), { ...DEFAULT_REPLY_POLICY })
  assert.deepEqual(resolveReplyPolicy(null), { ...DEFAULT_REPLY_POLICY })
  assert.deepEqual(resolveReplyPolicy({}), { ...DEFAULT_REPLY_POLICY })
  assert.deepEqual(resolveReplyPolicy({ replyPolicy: [] }), { ...DEFAULT_REPLY_POLICY })
})

test('resolveReplyPolicy accepts only boolean known keys and fills missing keys from defaults', () => {
  assert.deepEqual(resolveReplyPolicy({
    replyPolicy: { tool: true, completion: true, approval: false, unknown: true, question: 'yes', goal: 1 },
  }), {
    approval: false,
    question: true,
    completion: true,
    goal: false,
    tool: true,
  })
  // A direct policy-shaped object is accepted as well.
  assert.deepEqual(resolveReplyPolicy({ approval: false, goal: true }), {
    approval: false,
    question: true,
    completion: false,
    goal: true,
    tool: false,
  })
})

test('allowsKindReply applies remoteDecisions to approval/question and the per-kind flag to the rest', () => {
  const settings = (replyPolicy, remoteDecisions = true) => ({ remoteDecisions, replyPolicy })
  assert.equal(allowsKindReply(settings({}), 'approval'), true)
  assert.equal(allowsKindReply(settings({}, false), 'approval'), false)
  assert.equal(allowsKindReply(settings({ approval: false }), 'approval'), false)
  assert.equal(allowsKindReply(settings({}), 'question'), true)
  assert.equal(allowsKindReply(settings({}, false), 'question'), false)
  assert.equal(allowsKindReply(settings({ question: false }), 'question'), false)
  assert.equal(allowsKindReply(settings({ question: false }), 'user-question'), false)

  assert.equal(allowsKindReply(settings({}), 'completion'), false)
  assert.equal(allowsKindReply(settings({ completion: true }, false), 'completion'), true)
  assert.equal(allowsKindReply(settings({}), 'goal'), false)
  assert.equal(allowsKindReply(settings({ goal: true }, false), 'goal'), true)
  assert.equal(allowsKindReply(settings({}), 'tool'), false)
  assert.equal(allowsKindReply(settings({ tool: true }, false), 'tool'), true)
  assert.equal(allowsKindReply(settings({ tool: true }), 'unknown-kind'), false)
})

test('resolveConfig accepts partial static replyPolicy overrides and otherwise keeps the defaults', () => {
  const resolved = resolveConfig({
    replyPolicy: { completion: true, tool: true, approval: false, unknown: true, goal: 'nope' },
  })
  assert.deepEqual(resolved.replyPolicy, {
    approval: false,
    question: true,
    completion: true,
    goal: false,
    tool: true,
  })
  assert.deepEqual(resolveConfig({}).replyPolicy, { ...DEFAULT_REPLY_POLICY })
  assert.deepEqual(resolveConfig({ replyPolicy: 'not-an-object' }).replyPolicy, { ...DEFAULT_REPLY_POLICY })
  assert.equal(DEFAULT_REPLY_POLICY.completion, false)
  const second = resolveConfig({ replyPolicy: { tool: true } })
  second.replyPolicy.tool = false
  assert.equal(resolveConfig({}).replyPolicy.tool, false)
})
