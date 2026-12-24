import test from 'node:test'
import assert from 'node:assert/strict'

import { buildQuestionPlan, decideApprovalReply, mapQuestionReply, summarizeQuestions } from '../lib/prompts.js'

const singleQuestion = {
  id: 'q1',
  question: '选择一个方案？',
  options: [{ label: '方案 A', description: 'first' }, { label: '方案 B' }],
}

test('decideApprovalReply recognizes explicit allow, legacy reject, and exact refusal text without a selected option', () => {
  assert.equal(decideApprovalReply({ selectedOptionIds: ['allow'], text: '', questionId: 'q', notifyOnCompletion: false }), 'allowed-once')
  assert.equal(decideApprovalReply({ selectedOptionIds: ['reject'], text: '', questionId: 'q', notifyOnCompletion: false }), 'rejected')
  assert.equal(decideApprovalReply({ selectedOptionIds: ['allow'], text: '请继续', questionId: 'q', notifyOnCompletion: false }), 'allowed-once')
  assert.equal(decideApprovalReply({ selectedOptionIds: ['allow'], text: '拒绝', questionId: 'q', notifyOnCompletion: false }), 'allowed-once')
  assert.equal(decideApprovalReply({ selectedOptionIds: [], text: '同意', questionId: 'q', notifyOnCompletion: false }), null)
  assert.equal(decideApprovalReply({ selectedOptionIds: [], text: '拒绝', questionId: 'q', notifyOnCompletion: false }), 'rejected')
  assert.equal(decideApprovalReply({ selectedOptionIds: [], text: '  REJECT.  ', questionId: 'q', notifyOnCompletion: false }), 'rejected')
  assert.equal(decideApprovalReply({ selectedOptionIds: [], text: 'Deny！', questionId: 'q', notifyOnCompletion: false }), 'rejected')
  assert.equal(decideApprovalReply({ selectedOptionIds: [], text: '拒绝！！', questionId: 'q', notifyOnCompletion: false }), 'rejected')
  assert.equal(decideApprovalReply({ selectedOptionIds: [], text: '拒绝吧', questionId: 'q', notifyOnCompletion: false }), null)
  assert.equal(decideApprovalReply({ selectedOptionIds: [], text: 'I reject this', questionId: 'q', notifyOnCompletion: false }), null)
  assert.equal(decideApprovalReply({ selectedOptionIds: [], text: '   ', questionId: 'q', notifyOnCompletion: false }), null)
  assert.equal(decideApprovalReply({ selectedOptionIds: ['unknown'], text: '拒绝', questionId: 'q', notifyOnCompletion: false }), null)
  assert.equal(decideApprovalReply({ selectedOptionIds: ['allow', 'allow'], text: '', questionId: 'q', notifyOnCompletion: false }), null)
  assert.equal(decideApprovalReply({ text: '拒绝' }), 'rejected')
  assert.equal(decideApprovalReply({ text: 42 }), null)
  assert.equal(decideApprovalReply({ selectedOptionIds: ['allow', 'reject'], text: '', questionId: 'q', notifyOnCompletion: false }), null)
  assert.equal(decideApprovalReply({ selectedOptionIds: ['allow', 'reject'], text: '拒绝', questionId: 'q', notifyOnCompletion: false }), null)
  assert.equal(decideApprovalReply({ selectedOptionIds: ['yes'], text: '', questionId: 'q', notifyOnCompletion: false }), null)
  assert.equal(decideApprovalReply({ text: 'allow' }), null)
  assert.equal(decideApprovalReply(undefined), null)
})

test('buildQuestionPlan maps options, records original labels, and handles option-less questions', () => {
  const long = '长'.repeat(200)
  const questions = [
    singleQuestion,
    { id: 'q2', question: '多选？', multiSelect: true, options: [{ label: 'X' }, { label: 'Y' }] },
    { id: 'q3', question: '自由回答？' },
    { id: 'q4', question: '太多选项？', options: Array.from({ length: 10 }, (_, i) => ({ label: `选项 ${i}` })) },
    { id: 'q5', question: '长选项？', options: [{ label: long }] },
  ]
  const plans = buildQuestionPlan(questions, { maxOptions: 8 })
  assert.equal(plans.length, 5)
  assert.equal(plans[0].question, questions[0])
  assert.equal(plans[0].questionId, 'q1')
  assert.deepEqual(plans[0].meowOptions, {
    questionId: 'q1',
    options: [{ id: 'o0', label: '方案 A' }, { id: 'o1', label: '方案 B' }],
  })
  assert.deepEqual(plans[0].optionLabels, { o0: '方案 A', o1: '方案 B' })
  assert.equal(plans[1].meowOptions.options.length, 2)
  assert.equal(plans[2].meowOptions, undefined)
  assert.deepEqual(plans[2].optionLabels, {})
  assert.equal(plans[3].meowOptions.options.length, 8)
  assert.equal(plans[3].meowOptions.options[7].label, '选项 7')
  assert.equal(plans[4].meowOptions.options[0].label.length, 160)
  assert.equal(plans[4].optionLabels.o0, long)
  assert.match(plans[0].questionId, /^[A-Za-z0-9_-]{1,128}$/)
})

test('mapQuestionReply maps single-select choices back to original labels', () => {
  const plan = buildQuestionPlan([singleQuestion])[0]
  const reply = {
    text: '{"kind":"agent_choice"}',
    choice: { questionId: plan.questionId, selectedOptionIds: ['o1'], text: '', notifyOnCompletion: false },
  }
  assert.deepEqual(mapQuestionReply(singleQuestion, reply), { id: 'q1', selected: ['方案 B'] })
  assert.deepEqual(mapQuestionReply(singleQuestion, reply, plan), { id: 'q1', selected: ['方案 B'] })
})

test('mapQuestionReply rejects multiple selections for a single-select question, with or without a note', () => {
  const plan = buildQuestionPlan([singleQuestion])[0]
  const noText = {
    text: '',
    choice: { questionId: plan.questionId, selectedOptionIds: ['o0', 'o1'], text: '', notifyOnCompletion: false },
  }
  const withText = {
    text: '',
    choice: { questionId: plan.questionId, selectedOptionIds: ['o0', 'o1'], text: '补充文字', notifyOnCompletion: false },
  }
  assert.equal(mapQuestionReply(singleQuestion, noText), null)
  assert.equal(mapQuestionReply(singleQuestion, noText, plan), null)
  assert.equal(mapQuestionReply(singleQuestion, withText), null)
  assert.equal(mapQuestionReply(singleQuestion, withText, plan), null)
  assert.equal(mapQuestionReply(singleQuestion, {
    text: '',
    choice: { questionId: plan.questionId, selectedOptionIds: ['o0', 'o0'], text: '', notifyOnCompletion: false },
  }), null)
})

test('mapQuestionReply applies DSH single-select custom-text semantics', () => {
  // A single-select answer with custom text drops the selected labels.
  const plan = buildQuestionPlan([singleQuestion])[0]
  const reply = {
    text: '',
    choice: { questionId: plan.questionId, selectedOptionIds: ['o0'], text: '我自己写的答案', notifyOnCompletion: false },
  }
  assert.deepEqual(mapQuestionReply(singleQuestion, reply), { id: 'q1', selected: [], custom: '我自己写的答案' })
  assert.deepEqual(
    mapQuestionReply(singleQuestion, { text: '  纯文本回答  ' }),
    { id: 'q1', selected: [], custom: '  纯文本回答  ' },
  )
})

test('mapQuestionReply keeps both selected labels and supplement for multi-select', () => {
  const question = { id: 'q2', question: '多选？', multiSelect: true, options: [{ label: 'X' }, { label: 'Y' }, { label: 'Z' }] }
  const plan = buildQuestionPlan([question])[0]
  const reply = {
    text: '',
    choice: { questionId: 'q2', selectedOptionIds: ['o0', 'o2'], text: '补充说明', notifyOnCompletion: false },
  }
  assert.deepEqual(mapQuestionReply(question, reply), { id: 'q2', selected: ['X', 'Z'], custom: '补充说明' })
  const replyNoText = {
    text: '',
    choice: { questionId: 'q2', selectedOptionIds: ['o1'], text: '', notifyOnCompletion: false },
  }
  assert.deepEqual(mapQuestionReply(question, replyNoText), { id: 'q2', selected: ['Y'] })
  assert.deepEqual(
    mapQuestionReply(question, { text: '只写文字' }),
    { id: 'q2', selected: [], custom: '只写文字' },
  )
  assert.notEqual(plan.optionLabels.o0, undefined)
})

test('mapQuestionReply maps option-less answers to custom and returns null for unusable replies', () => {
  const free = { id: 'q3', question: '自由回答？' }
  assert.deepEqual(mapQuestionReply(free, { text: '自由文本' }), { id: 'q3', selected: [], custom: '自由文本' })
  assert.deepEqual(
    mapQuestionReply(free, {
      text: '',
      choice: { questionId: 'q3', selectedOptionIds: [], text: '带补充的文本', notifyOnCompletion: false },
    }),
    { id: 'q3', selected: [], custom: '带补充的文本' },
  )
  assert.equal(mapQuestionReply(singleQuestion, { text: '   ' }), null)
  assert.equal(mapQuestionReply(singleQuestion, { text: 'hi', choice: { questionId: 'other', selectedOptionIds: ['o0'], text: '', notifyOnCompletion: false } }), null)
  assert.equal(mapQuestionReply(singleQuestion, {
    text: '',
    choice: { questionId: 'q1', selectedOptionIds: ['unknown'], text: '', notifyOnCompletion: false },
  }), null)
})

test('mapQuestionReply uses original labels even when the display label was truncated', () => {
  const label = '长选项'.repeat(80)
  const question = { id: 'q-long', question: '?', options: [{ label }] }
  const plan = buildQuestionPlan([question])[0]
  assert.ok(plan.meowOptions.options[0].label.length <= 160)
  assert.equal(plan.optionLabels.o0, label)
  const answer = mapQuestionReply(question, {
    text: '',
    choice: { questionId: 'q-long', selectedOptionIds: ['o0'], text: '', notifyOnCompletion: false },
  })
  assert.deepEqual(answer, { id: 'q-long', selected: [label] })
})

test('summarizeQuestions stays available through prompts', () => {
  assert.ok(summarizeQuestions([{ question: 'Hello?' }]).includes('Hello?'))
})
