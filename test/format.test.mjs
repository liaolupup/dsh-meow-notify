import test from 'node:test'
import assert from 'node:assert/strict'

import {
  applyTitlePrefix,
  buildPushPayload,
  buildReplyOptions,
  DEFAULT_TITLE_PREFIX,
  formatReplyForAgent,
  normalizeTitlePrefix,
  summarizeQuestions,
  TITLE_PREFIX_MAX_UNITS,
  toMeowId,
  truncateUtf16,
  MAX_LABEL_UNITS,
  MAX_MESSAGE_UNITS,
  MAX_OPTIONS,
  MAX_PUSH_PAYLOAD_BYTES,
  MAX_REPLY_OPTIONS_BYTES,
  MAX_TITLE_UNITS,
} from '../lib/format.js'

/** True when a string contains a surrogate code unit with no partner. */
function hasLoneSurrogate(value) {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      i++
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

test('truncateUtf16 cuts by UTF-16 units without splitting a surrogate pair', () => {
  assert.equal(truncateUtf16('hello', 3), 'hel')
  assert.equal(truncateUtf16('hello', 99), 'hello')
  assert.equal(truncateUtf16('hello', 0), '')
  assert.equal(truncateUtf16('ab😀cd', 3), 'ab')
  assert.equal(truncateUtf16('ab😀cd', 4), 'ab😀')
  assert.equal(truncateUtf16('😀😀', 3), '😀')
  assert.equal(truncateUtf16(undefined, 5), '')
  assert.equal(truncateUtf16(null, 5), '')
  assert.equal(truncateUtf16(12345, 3), '123')
  assert.ok(!hasLoneSurrogate(truncateUtf16('😀'.repeat(30), 51)))
})

test('buildReplyOptions trims labels, keeps the original labels for mapping, and limits to 8', () => {
  const original = ['  同意  ', '拒绝\n', '', '   ', '第四项', '第五项', '第六项', '第七项', '第八项', '第九项', '第十项']
  const { replyOptions, optionLabels } = buildReplyOptions(original, { questionId: 'q-1' })
  assert.equal(replyOptions.questionId, 'q-1')
  assert.equal(replyOptions.options.length, MAX_OPTIONS)
  assert.equal(replyOptions.options[0].label, '同意')
  assert.equal(replyOptions.options[1].label, '拒绝')
  assert.equal(optionLabels.o0, '  同意  ')
  assert.equal(optionLabels.o1, '拒绝\n')
  assert.equal(optionLabels.o2, '第四项')
  assert.ok(!Object.hasOwn(optionLabels, 'o8'))
  assert.equal(Object.keys(optionLabels).length, replyOptions.options.length)
  assert.ok(replyOptions.options.every(option => /^o[0-7]$/.test(option.id)))
})

test('buildReplyOptions accepts labeled objects and preserves caller supplied option ids', () => {
  const { replyOptions, optionLabels } = buildReplyOptions(
    [{ id: 'allow', label: '允许一次' }, { id: 'reject', label: '拒绝' }],
    { questionId: 'approval-1' },
  )
  assert.deepEqual(replyOptions.options, [
    { id: 'allow', label: '允许一次' },
    { id: 'reject', label: '拒绝' },
  ])
  assert.deepEqual(optionLabels, { allow: '允许一次', reject: '拒绝' })
})

test('buildReplyOptions truncates long labels without splitting surrogate pairs', () => {
  const longEmoji = '😀'.repeat(100)
  const longAscii = 'x'.repeat(400)
  const { replyOptions, optionLabels } = buildReplyOptions([longEmoji, longAscii], { questionId: 'q-2' })
  assert.equal(replyOptions.options[0].label.length, MAX_LABEL_UNITS)
  assert.equal(replyOptions.options[0].label, '😀'.repeat(80))
  assert.equal(replyOptions.options[1].label.length, MAX_LABEL_UNITS)
  assert.ok(!hasLoneSurrogate(replyOptions.options[0].label))
  assert.equal(optionLabels.o0, longEmoji)
  assert.equal(optionLabels.o1, longAscii)
})

test('buildReplyOptions keeps serialized replyOptions at or below 1024 UTF-8 bytes', () => {
  const options = Array.from({ length: 8 }, (_, i) => String.fromCodePoint(0x4e00 + i).repeat(160))
  const { replyOptions, optionLabels } = buildReplyOptions(options, { questionId: 'q-bytes' })
  const bytes = Buffer.byteLength(JSON.stringify(replyOptions), 'utf8')
  assert.ok(bytes <= MAX_REPLY_OPTIONS_BYTES, `replyOptions took ${bytes} bytes`)
  assert.ok(replyOptions.options.length >= 1)
  assert.ok(replyOptions.options.length < 8)
  assert.equal(Object.keys(optionLabels).length, replyOptions.options.length)
  assert.ok(Buffer.byteLength(JSON.stringify({ questionId: 'q', options: [] }), 'utf8') <= MAX_REPLY_OPTIONS_BYTES)
})

test('buildReplyOptions returns no options for empty input and sanitizes the question id', () => {
  assert.deepEqual(buildReplyOptions([], { questionId: 'q' }), { replyOptions: undefined, optionLabels: {} })
  assert.deepEqual(buildReplyOptions(['', '  '], { questionId: 'q' }), { replyOptions: undefined, optionLabels: {} })
  const { replyOptions } = buildReplyOptions(['A'], { questionId: 'bad id/✗' })
  assert.match(replyOptions.questionId, /^[A-Za-z0-9_-]{1,128}$/)
  assert.equal(toMeowId(''), toMeowId(''))
  assert.match(toMeowId(''), /^[A-Za-z0-9_-]{1,128}$/)
})

test('buildPushPayload keeps the whole JSON within the payload budget without splitting code points', () => {
  const replyOptions = buildReplyOptions(
    Array.from({ length: 4 }, (_, i) => `选项${i}`),
    { questionId: 'q-payload' },
  ).replyOptions
  const { payload, title, message } = buildPushPayload({
    title: '标题😀'.repeat(200),
    message: '正文😀\n'.repeat(3000),
    category: 'DSH 通知',
    taskId: '11111111-1111-4111-8111-111111111111',
    replyOptions,
  })
  const json = JSON.stringify(payload)
  assert.ok(Buffer.byteLength(json, 'utf8') <= MAX_PUSH_PAYLOAD_BYTES, `payload took ${Buffer.byteLength(json, 'utf8')} bytes`)
  assert.ok(json.length < 4096)
  assert.ok(title.length <= MAX_TITLE_UNITS)
  assert.ok(message.length <= MAX_MESSAGE_UNITS)
  assert.ok(!hasLoneSurrogate(title))
  assert.ok(!hasLoneSurrogate(message))
  assert.ok(!hasLoneSurrogate(json))
  assert.equal(payload.title, title)
  assert.equal(payload.msg, message)
  assert.equal(payload.category, 'DSH 通知')
  assert.equal(payload.taskId, '11111111-1111-4111-8111-111111111111')
  assert.deepEqual(payload.replyOptions, replyOptions)
})

test('buildPushPayload preserves newlines for ordinary messages and drops oversized reply options', () => {
  const taskId = 't'.repeat(36)
  const plain = buildPushPayload({ title: 'Title', message: 'line one\nline two', taskId, category: 'Agent通知' })
  assert.equal(plain.payload.msg, 'line one\nline two')
  assert.equal(plain.payload.title, 'Title')
  assert.equal(plain.payload.replyOptions, undefined)

  const hugeReplyOptions = {
    questionId: 'q-huge',
    options: Array.from({ length: 8 }, (_, i) => ({ id: `o${i}`, label: '选项'.repeat(100) })),
  }
  assert.ok(Buffer.byteLength(JSON.stringify(hugeReplyOptions), 'utf8') > MAX_REPLY_OPTIONS_BYTES)
  const dropped = buildPushPayload({ title: 'T', message: 'M', taskId, category: 'Agent通知', replyOptions: hugeReplyOptions })
  assert.equal(dropped.payload.replyOptions, undefined)
  assert.ok(Buffer.byteLength(JSON.stringify(dropped.payload), 'utf8') <= MAX_PUSH_PAYLOAD_BYTES)
})

test('buildPushPayload omits taskId and replyOptions when no usable taskId is supplied', () => {
  const replyOptions = buildReplyOptions(['A', 'B'], { questionId: 'q-plain' }).replyOptions
  const plain = buildPushPayload({
    title: '普通标题',
    message: '普通正文',
    category: 'DSH 通知',
    replyOptions,
  })
  assert.equal('taskId' in plain.payload, false)
  assert.equal('replyOptions' in plain.payload, false)
  assert.equal(plain.replyOptions, undefined)
  assert.equal(plain.title, '普通标题')
  assert.equal(plain.message, '普通正文')
  const emptyTaskId = buildPushPayload({ title: 'T', message: 'M', taskId: '', replyOptions })
  assert.equal('taskId' in emptyTaskId.payload, false)
  assert.equal('replyOptions' in emptyTaskId.payload, false)
})

test('formatReplyForAgent keeps the prefix, selection labels, and original text newlines', () => {
  const text = '第一行\n第二行\n  缩进保留'
  const rendered = formatReplyForAgent({ title: '任务完成', text, selectionLabels: ['允许一次', '补充'] })
  assert.ok(rendered.startsWith('【来自 MeoW 的手机回复】'))
  assert.ok(rendered.includes('第一行\n第二行\n  缩进保留'))
  assert.ok(rendered.includes('所选：允许一次、补充'))
  const pure = formatReplyForAgent({ text: '只有文字' })
  assert.equal(pure, '【来自 MeoW 的手机回复】\n只有文字')
  const selectedOnly = formatReplyForAgent({ text: '', selectionLabels: ['拒绝'] })
  assert.ok(selectedOnly.includes('所选：拒绝'))
  assert.equal(formatReplyForAgent({ text: '   ' }).includes('所选'), false)
})

test('summarizeQuestions numbers multiple questions and truncates to maxUnits', () => {
  const summary = summarizeQuestions(
    [{ question: '第一问？' }, { question: '第二问？' }, { question: '第三问？' }],
    20,
  )
  assert.equal(summary.length <= 20, true)
  assert.ok(!hasLoneSurrogate(summary))
  assert.equal(summarizeQuestions([{ question: '只有一问？' }], 100), '只有一问？')
  assert.ok(summarizeQuestions([{ question: '第一问？' }, { question: '第二问？' }], 100).includes('2. 第二问？'))
})

test('title prefix constants and normalization keep defaults, trimming, collapsing, and bounds predictable', () => {
  assert.equal(DEFAULT_TITLE_PREFIX, '【DSH】')
  assert.equal(TITLE_PREFIX_MAX_UNITS, 32)
  assert.equal(normalizeTitlePrefix(undefined), undefined)
  assert.equal(normalizeTitlePrefix(null), undefined)
  assert.equal(normalizeTitlePrefix(42), undefined)
  assert.equal(normalizeTitlePrefix({}), undefined)
  assert.equal(normalizeTitlePrefix('   '), '')
  assert.equal(normalizeTitlePrefix('  【DSH】  '), '【DSH】')
  assert.equal(normalizeTitlePrefix('【值班】   提醒'), '【值班】 提醒')
  assert.equal(normalizeTitlePrefix('x'.repeat(TITLE_PREFIX_MAX_UNITS)), 'x'.repeat(TITLE_PREFIX_MAX_UNITS))
  assert.equal(normalizeTitlePrefix('x'.repeat(TITLE_PREFIX_MAX_UNITS + 1)), undefined)
  assert.equal(normalizeTitlePrefix('bad\u0000prefix'), undefined)
  assert.equal(normalizeTitlePrefix('bad\u0085prefix'), undefined)
  assert.equal(normalizeTitlePrefix('bad\tprefix'), undefined)
  assert.equal(normalizeTitlePrefix('bad\nprefix'), undefined)
  for (const invisible of [
    '\u200B',
    '\u200B\u200C',
    '\u2060',
    '\uFEFF',
    '\u202A\u202E',
    '\u2066\u2069',
    ' \u200B\u2060\uFEFF ',
    '\u200B'.repeat(TITLE_PREFIX_MAX_UNITS + 1),
  ]) {
    assert.equal(normalizeTitlePrefix(invisible), '', JSON.stringify(invisible))
  }
  const family = '👨‍👩‍👧'
  assert.equal(normalizeTitlePrefix(family), family)
  assert.equal(normalizeTitlePrefix(`  ${family}  `), family)
})

test('applyTitlePrefix uses the default only for undefined, honors empty, cleans, and never emits a lone prefix', () => {
  assert.equal(applyTitlePrefix('MeoW 通知测试'), '【DSH】 MeoW 通知测试')
  assert.equal(applyTitlePrefix('  MeoW   通知测试  '), '【DSH】 MeoW 通知测试')
  assert.equal(applyTitlePrefix('MeoW 通知测试', '【值班】'), '【值班】 MeoW 通知测试')
  assert.equal(applyTitlePrefix('MeoW 通知测试', '  【值班】  提醒  '), '【值班】 提醒 MeoW 通知测试')
  assert.equal(applyTitlePrefix('MeoW 通知测试', ''), 'MeoW 通知测试')
  assert.equal(applyTitlePrefix('  MeoW 通知测试  ', ''), 'MeoW 通知测试')
  assert.equal(applyTitlePrefix('MeoW 通知测试', '   '), 'MeoW 通知测试')
  assert.equal(applyTitlePrefix('MeoW 通知测试', 'x'.repeat(TITLE_PREFIX_MAX_UNITS + 1)), 'MeoW 通知测试')
  assert.equal(applyTitlePrefix('MeoW 通知测试', 'bad\u0000prefix'), 'MeoW 通知测试')
  assert.equal(applyTitlePrefix('x', '\u200B'), 'x')
  assert.equal(applyTitlePrefix('x', '\u200B\uFEFF'), 'x')
  assert.equal(applyTitlePrefix('x', '👨‍👩‍👧'), '👨‍👩‍👧 x')
  assert.equal(applyTitlePrefix('   ', '【DSH】'), '')
  assert.equal(applyTitlePrefix('', '【DSH】'), '')
  assert.equal(applyTitlePrefix(undefined, '【DSH】'), '')
})

test('the prefixed title flows through buildPushPayload truncation with the prefix kept first', () => {
  const title = applyTitlePrefix('T'.repeat(300))
  assert.ok(title.startsWith(`${DEFAULT_TITLE_PREFIX} `))
  const pushed = buildPushPayload({ title, message: 'M', category: 'DSH 通知' })
  assert.equal(pushed.title.length, MAX_TITLE_UNITS)
  assert.ok(pushed.title.startsWith(`${DEFAULT_TITLE_PREFIX} `))
  assert.equal(pushed.payload.title, pushed.title)
})
