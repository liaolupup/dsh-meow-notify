import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function loadClient(extra = {}) {
  let loaded
  const window = { __ModuleLoader__: { load(definition) { loaded = definition } } }
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8'), {
    window,
    navigator: { language: 'zh-CN' },
    console,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    ...extra,
  })
  return loaded
}

function createElement(type, props, ...children) {
  return { type, props: props || {}, children: children.length <= 1 ? children[0] : children }
}

function registerClient(loaded, React) {
  const registrations = []
  let dicts
  const plugin = loaded.factory(() => React)
  plugin.apply({
    effect(fn) { return fn() },
    locale: {
      register(namespace, value) { dicts = value },
      bind(namespace) { return key => `${namespace}.${key}` },
    },
    slots: {
      inject(name, callback) { callback() },
      register(options, component) { registrations.push({ options, component }) },
    },
  })
  return { registrations, dicts, plugin }
}

function findAllTreeNodes(node, predicate, found = []) {
  if (Array.isArray(node)) {
    for (const child of node) findAllTreeNodes(child, predicate, found)
    return found
  }
  if (!node || typeof node !== 'object') return found
  if (predicate(node)) found.push(node)
  findAllTreeNodes(node.children, predicate, found)
  return found
}

function findTreeNode(node, predicate) {
  return findAllTreeNodes(node, predicate)[0] || null
}

async function waitUntil(predicate, timeoutMs = 1000) {
  const started = Date.now()
  for (;;) {
    if (await predicate()) return
    if (Date.now() - started > timeoutMs) throw new Error('waitUntil timed out')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

test('client dictionaries are symmetric, removed long hints are gone, and new short copy is present', () => {
  const loaded = loadClient()
  const React = { Fragment: 'Fragment', createElement, useState() {}, useEffect() {}, useCallback(fn) { return fn }, useRef(value) { return { current: value } } }
  const { dicts } = registerClient(loaded, React)
  assert.deepEqual(Object.keys(dicts.zh).sort(), Object.keys(dicts.en).sort())
  assert.equal(Object.keys(dicts.zh).length, Object.keys(dicts.en).length)
  const removed = [
    'intro', 'enabled.hint', 'group.account', 'nickname.hint', 'apiKey.hint', 'clearKey.hint',
    'remote.hint', 'replyPolicy.hint', 'replyPolicy.remoteOffHint',
    'replyPolicy.approval.hint', 'replyPolicy.question.hint', 'replyPolicy.completion.hint',
    'replyPolicy.goal.hint', 'replyPolicy.tool.hint', 'test.hint',
    'source.prefix', 'source.settings', 'source.env', 'source.file', 'source.config', 'source.none', 'footer',
    'history.intro', 'history.loadErrorPrefix', 'history.clearFilters', 'history.emptyFiltered',
    'history.loadMore', 'history.loadingMore',
  ]
  for (const key of removed) {
    assert.equal(key in dicts.zh, false, `zh removed ${key}`)
    assert.equal(key in dicts.en, false, `en removed ${key}`)
  }
  for (const removedKey of ['nav', 'title', 'subtitle']) {
    assert.equal(removedKey in dicts.zh, false, `zh removed ${removedKey}`)
    assert.equal(removedKey in dicts.en, false, `en removed ${removedKey}`)
  }
  assert.equal(dicts.zh['group.notifications'], '通知')
  assert.equal(dicts.zh['group.remote'], '手机作答与回复')
  assert.equal(dicts.zh['group.replyPolicy'], '手机回复规则')
  assert.equal(dicts.zh.suppressWhenFocused, 'DSH 在前台时不推送普通对话和系统通知')
  assert.equal(dicts.en.suppressWhenFocused, "Don't notify ordinary chats or system notices while DSH is focused")
  assert.equal(dicts.zh['remote.warning'], '开启后，能访问该 MeoW 设备的人可替你作答或授权。')
  assert.equal(dicts.zh['replyPolicy.note'], '关闭后仅推送，不接收回复。')
  assert.equal(dicts.en['replyPolicy.note'], 'When off, push only; replies are not accepted.')
  assert.equal(dicts.zh['replyPolicy.remoteRequired'], '操作授权与待确认提问需先开启“允许手机直接作答/授权”。')
  assert.equal(dicts.en['replyPolicy.remoteRequired'], 'Action approvals and pending questions require “Allow phone answers and approvals”.')
  assert.equal(dicts.zh.titlePrefix, '通知标题前缀')
  assert.equal(dicts.zh['titlePrefix.placeholder'], '默认 【DSH】')
  assert.equal(
    dicts.zh['titlePrefix.hint'],
    '默认 【DSH】；留空则不加前缀（标题前不会留下空格）。前缀与标题之间会自动加一个空格，最多 32 个 UTF-16 单元。',
  )
  assert.equal(dicts.en.titlePrefix, 'Notification title prefix')
  assert.equal(dicts.en['titlePrefix.placeholder'], 'Default: 【DSH】')
  assert.equal(
    dicts.en['titlePrefix.hint'],
    'Default 【DSH】; leave blank to add no prefix (no leading space is left). One space is added between the prefix and the title; up to 32 UTF-16 units.',
  )
  for (const label of ['操作授权', '待确认提问', '任务完成', '目标完成', '模型通知（meow_notify）']) {
    assert.ok(Object.values(dicts.zh).includes(label), label)
  }
  assert.equal(dicts.zh['history.title'], '通知历史')
  assert.equal(dicts.zh['history.empty'], '暂无通知记录')
  assert.equal(dicts.zh['history.loading'], '加载中…')
  assert.equal(dicts.zh['history.searchPlaceholder'], '搜索消息、工作空间…')
  assert.equal(dicts.zh['history.col.reply'], '回复')
  assert.equal(dicts.zh['history.reply.no-reply'], '无需回复')
  assert.equal(dicts.zh['history.pagePrev'], '上一页')
  assert.equal(dicts.zh['history.pageNext'], '下一页')
  assert.equal(dicts.zh['history.pageLabel'], '分页')
  assert.equal(dicts.zh['history.pageNumberPrefix'], '第 ')
  assert.equal(dicts.zh['history.pageNumberSuffix'], ' 页')
  assert.equal(dicts.zh['history.pageStatusPrefix'], '第 ')
  assert.equal(dicts.zh['history.pageStatusMiddle'], ' / ')
  assert.equal(dicts.zh['history.pageStatusSuffix'], ' 页')
  assert.equal(dicts.en['history.title'], 'Notification history')
})

test('client CSS uses the real paired theme tokens for buttons/switches/inputs/notices and never the removed tokens', () => {
  const source = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8')
  for (const token of ['brand-primary', 'brand-tertiary', 'label-on-brand', 'label-error', 'label-success', 'bg-layer-0']) {
    assert.equal(source.includes('--dsw-alias-' + token), false, token)
  }
  assert.ok(source.includes('.dsh-meow-button-primary{border-color:transparent;background:var(--dsw-alias-button-primary-fill'))
  assert.ok(source.includes('color:var(--dsw-alias-label-primary-foreground'))
  assert.ok(source.includes('.dsh-meow-button-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover'))
  assert.ok(source.includes('.dsh-meow-switch[data-on=true]{background:var(--dsw-alias-button-primary-fill'))
  assert.ok(source.includes('.dsh-meow-switch[data-on=true] .dsh-meow-switch-knob{transform:translateX(16px);background:var(--dsw-alias-label-primary-foreground'))
  assert.match(source, /\.dsh-meow-switch\{[^}]*width:36px;height:20px;padding:2px;border:0;[^}]*background:var\(--dsw-alias-border-l3/)
  assert.match(source, /\.dsh-meow-switch-knob\{[^}]*width:16px;height:16px;[^}]*background:var\(--dsw-alias-switch-thumb/)
  assert.match(source, /\.dsh-meow-button\{[^}]*color:var\(--dsw-alias-label-primary/)
  assert.match(source, /\.dsh-meow-button-danger\{[^}]*color:var\(--dsw-alias-state-error-primary/)
  assert.match(source, /\.dsh-meow-input\{[^}]*height:34px;padding:0 12px;border-radius:var\(--dsw-radius-md,12px\);border:0\.5px solid var\(--dsw-alias-border-l4/)
  assert.match(source, /\.dsh-meow-input\{[^}]*background:var\(--dsw-alias-bg-layer-3/)
  assert.match(source, /\.dsh-meow-input:focus-visible\{[^}]*outline:2px solid var\(--dsw-alias-state-business-primary/)
  assert.match(source, /\.dsh-meow-input::placeholder\{[^}]*color:var\(--dsw-alias-label-tertiary/)
  assert.match(source, /\.dsh-meow-input option\{[^}]*background:var\(--dsw-alias-bg-layer-3/)
  assert.match(source, /\.dsh-meow-warning\{[^}]*padding:10px 12px;border:0\.5px solid[^}]*border-radius:var\(--dsw-radius-md,12px\);background:var\(--dsw-alias-state-warn-tertiary/)
  assert.match(source, /\.dsh-meow-notice-error\{[^}]*color:var\(--dsw-alias-state-error-primary/)
  assert.match(source, /\.dsh-meow-notice-success\{[^}]*color:var\(--dsw-alias-label-primary/)
  assert.match(source, /\.dsh-meow-notice-success\{[^}]*border-color:color-mix\(in srgb,var\(--dsw-alias-state-success-primary/)
  assert.equal(source.includes('border-left:3px solid'), false, 'callouts share one border shape')
  assert.match(source, /\.dsh-meow-history-reply-replied\{[^}]*color:var\(--dsw-alias-label-primary/)
  assert.match(source, /\.dsh-meow-history-reply-replied::before\{[^}]*background:var\(--dsw-alias-state-success-primary/)
  assert.match(source, /\.dsh-meow-history-table th\{[^}]*color:var\(--dsw-alias-label-tertiary/)
  assert.match(source, /\.dsh-meow-history\{[^}]*height:100%/)
  assert.match(source, /\.dsh-meow-history-table-wrap\{[^}]*flex:1 1 auto/)
  assert.match(source, /\.dsh-meow-history-table-wrap\{[^}]*min-height:0/)
  assert.match(source, /\.dsh-meow-history-table-wrap\{[^}]*overflow-y:auto/)
  assert.match(source, /\.dsh-meow-history-table-wrap\{[^}]*overscroll-behavior:contain/)
  assert.match(source, /\.dsh-meow-history-table thead th\{[^}]*position:sticky/)
  assert.match(source, /\.dsh-meow-history-table thead th\{[^}]*top:0/)
  assert.ok(source.includes('.dsh-meow-history-pager{'))
  assert.match(source, /\.dsh-meow-tabs\{[^}]*gap:2px;[^}]*padding:4px;border-radius:var\(--dsw-radius-md,12px\);background:var\(--dsw-alias-interactive-bg-hover/)
  assert.match(source, /\.dsh-meow-tab\{[^}]*height:28px;padding:0 16px;[^}]*font-size:13px;line-height:20px;font-weight:500/)
  assert.match(source, /\.dsh-meow-tab:hover\{background:transparent;color:var\(--dsw-alias-label-primary/)
  assert.match(source, /\.dsh-meow-tab\[aria-selected=true\]\{[^}]*background:var\(--dsw-alias-bg-layer-1[^}]*color:var\(--dsw-alias-label-primary[^}]*box-shadow:var\(--dsw-elevation-soft,0 1px 2px rgba\(0,0,0,0\.12\)\)/)
  assert.match(source, /\.dsh-meow-header\{[^}]*flex-shrink:0/)
  assert.match(source, /\.dsh-meow-tabs\{[^}]*flex-shrink:0/)
  assert.match(source, /\.dsh-meow-history-search\{[^}]*flex:1 1 160px/)
  assert.match(source, /\.dsh-meow-history-filter\{[^}]*flex:0 1 136px/)
  assert.match(source, /\.dsh-meow-history-toolbar \.dsh-meow-button\{[^}]*min-height:34px/)
  assert.match(source, /\.dsh-meow-exclude-trigger\{[^}]*height:34px[^}]*border:0\.5px solid var\(--dsw-alias-border-l4[^}]*border-radius:var\(--dsw-radius-md,12px\);background:var\(--dsw-alias-bg-layer-3/)
  assert.match(source, /\.dsh-meow-exclude-menu\{[^}]*background:var\(--dsw-alias-bg-layer-3/)
  assert.match(source, /\.dsh-meow-exclude-menu\{[^}]*bottom:calc\(100% \+ 4px\)/)
  assert.ok(source.includes('.dsh-meow-history-embedded{height:100%;max-width:none;min-height:0;gap:12px}'))
  assert.equal(source.includes('meow-notify-history'), false, 'the old separate history settings section is removed')
  assert.equal(source.includes('.dsh-meow-history-more'), false)
  assert.equal(source.includes('history.loadMore'), false)
  assert.equal(source.includes('history.loadingMore'), false)
})

test('settings page uses DSH-native group, card, control, and checkbox geometry with a single type scale', () => {
  const source = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8')
  assert.match(source, /\.dsh-meow-settings\{[^}]*gap:20px;[^}]*padding:8px 0 4px/)
  assert.match(source, /\.dsh-meow-header\{[^}]*gap:4px/)
  assert.match(source, /\.dsh-meow-title\{[^}]*font-size:18px;line-height:28px;font-weight:500/)
  assert.equal(source.includes('.dsh-meow-subtitle'), false, 'the plugin page owns the title and subtitle')
  assert.match(source, /\.dsh-meow-group\{display:flex;flex-direction:column;gap:8px/)
  assert.match(source, /\.dsh-meow-group-title\{[^}]*font-size:13px;line-height:22px;font-weight:500/)
  assert.match(source, /\.dsh-meow-card\{[^}]*padding:0 16px;border:0\.5px solid var\(--dsw-alias-settings-card-stroke,var\(--dsw-alias-border-l4[^}]*border-radius:var\(--dsw-radius-xl,20px\);background:var\(--dsw-alias-settings-card-fill/)
  assert.match(source, /\.dsh-meow-card>\*\{padding:12px 0\}/)
  assert.match(source, /\.dsh-meow-card>\*\+\*\{border-top:0\.5px solid var\(--dsw-alias-border-l2/)
  assert.match(source, /\.dsh-meow-subhead\{[^}]*font-size:13px;line-height:20px;font-weight:500/)
  assert.match(source, /\.dsh-meow-policy-section\{display:flex;flex-direction:column;gap:8px/)
  assert.match(source, /\.dsh-meow-policy-list \.dsh-meow-field-row\{min-height:32px;gap:6px\}/)
  assert.match(source, /\.dsh-meow-policy-list \.dsh-meow-field-row\+\.dsh-meow-field-row\{border-top:0\.5px solid var\(--dsw-alias-border-l2/)
  assert.match(source, /\.dsh-meow-button\{[^}]*min-height:34px;padding:0 14px;border-radius:var\(--dsw-radius-md,12px\)/)
  assert.match(source, /\.dsh-meow-exclude-clear\{[^}]*height:28px;padding:0 10px;border:0\.5px solid var\(--dsw-alias-border-l3/)
  assert.match(source, /\.dsh-meow-exclude-check\{[^}]*border:0\.5px solid var\(--dsw-alias-border-l4[^}]*border-radius:var\(--dsw-radius-xs,4px\);background:var\(--dsw-alias-bg-layer-1/)
  assert.match(source, /\.dsh-meow-exclude-option\.is-selected \.dsh-meow-exclude-check\{[^}]*border-color:var\(--dsw-alias-button-primary-fill[^}]*background:var\(--dsw-alias-button-primary-fill[^}]*color:var\(--dsw-alias-label-primary-foreground/)
  assert.match(source, /\.dsh-meow-exclude-option:disabled\{cursor:default;opacity:0\.5\}/)
  assert.equal(source.includes('dsh-meow-card-title'), false, 'group titles now live outside cards')
  assert.equal(/font-size:(?:10|11|11\.5|14)px/.test(source), false, 'the Settings typography scale is 18/13/12 plus the 12.5px history table')
  assert.equal(/font-size:12\.5px/.test(source), true)
})

test('history table fits a desktop settings panel without its old 860px floor, while narrow containers keep horizontal scrolling', () => {
  const source = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8')
  assert.equal(source.includes('min-width:860px'), false, 'the old fixed table floor must stay removed')
  const tableRule = /\.dsh-meow-history-table\{([^}]*)\}/.exec(source)
  assert.ok(tableRule, 'the history table rule must exist')
  assert.match(tableRule[1], /width:100%/)
  assert.match(tableRule[1], /min-width:0/)
  assert.match(tableRule[1], /table-layout:fixed/)
  assert.match(source, /\.dsh-meow-history-table-wrap\{[^}]*overflow-x:auto/)
  assert.match(source, /\.dsh-meow-history-table-wrap\{[^}]*overflow-y:auto/)
  assert.match(source, /\.dsh-meow-history-table-wrap\{[^}]*container-type:inline-size/)
  assert.match(source, /\.dsh-meow-history-table th\{[^}]*white-space:normal/)
  assert.match(source, /\.dsh-meow-history-table th\{[^}]*padding:8px 6px/)
  assert.match(source, /\.dsh-meow-history-table td\{[^}]*padding:9px 6px/)
  assert.match(source, /\.dsh-meow-history-time\{[^}]*white-space:normal/)
  assert.match(source, /\.dsh-meow-history-table \.dsh-meow-history-chip\{[^}]*max-width:100%;[^}]*white-space:normal/)
  assert.match(source, /\.dsh-meow-history-table \.dsh-meow-button\{[^}]*padding:4px 8px;[^}]*font-size:12px/)
  // At 1200x900 the real DSH settings panel gives the table 557px inside its scrollbar.
  // Fixed columns must leave at least a 100px message column; measured: 80+96+84+108+78 = 446px.
  const widths = {}
  for (const name of ['time', 'type', 'reply', 'workspace', 'actions']) {
    const match = new RegExp('\\.dsh-meow-history-col-' + name + '\\{width:(\\d+)px\\}').exec(source)
    assert.ok(match, `history column width missing: ${name}`)
    widths[name] = Number(match[1])
    assert.ok(widths[name] > 0)
  }
  const fixedColumns = Object.values(widths).reduce((total, width) => total + width, 0)
  assert.ok(fixedColumns <= 557 - 100, `fixed columns ${fixedColumns}px leave too little room for the message column`)
  // Narrow DSH panels/mobile keep the table readable with horizontal scrolling inside the wrapper.
  assert.match(source, /@container \(max-width:520px\)\{\.dsh-meow-history-table\{min-width:700px\}\}/)
})

function makeSeededReact(hookState) {
  let stateIndex = 0
  const effects = []
  const React = {
    Fragment: 'Fragment',
    createElement,
    useState(value) {
      const index = stateIndex++
      if (!(index in hookState)) hookState[index] = typeof value === 'function' ? value() : value
      return [hookState[index], (next) => {
        hookState[index] = typeof next === 'function' ? next(hookState[index]) : next
      }]
    },
    useEffect(fn) { effects.push(fn) },
    useCallback(fn) { return fn },
    useRef(value) { return { current: value } },
  }
  return {
    React,
    effects,
    render(component, props = {}) {
      stateIndex = 0
      let tree = component({ t: key => key, ...props })
      while (tree && typeof tree.type === 'function') tree = tree.type(tree.props)
      return tree
    },
  }
}

test('the settings page shows compact reply-policy switches, disables approval/question while remoteDecisions is off, and saves the full policy patch', async () => {
  const fetchCalls = []
  const view = {
    enabled: true,
    remoteDecisions: false,
    suppressWhenFocused: true,
    replyPolicy: { approval: true, question: true, completion: false, goal: false, tool: false },
    nickname: 'Nick',
    hasApiKey: true,
    source: 'settings',
  }
  const fetchMock = async (url, options = {}) => {
    fetchCalls.push({ url, options })
    if (url === '/dsh-meow-notify/config' && options.method === 'POST') {
      const payload = JSON.parse(options.body)
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            ok: true,
            config: {
              ...view,
              remoteDecisions: payload.remoteDecisions === true,
              replyPolicy: payload.replyPolicy,
              suppressWhenFocused: payload.suppressWhenFocused !== undefined
                ? payload.suppressWhenFocused
                : view.suppressWhenFocused,
            },
          }
        },
      }
    }
    throw new Error('unexpected fetch ' + url)
  }
  const loaded = loadClient({ fetch: fetchMock })
  const hookState = [view, false, '', true, false, { ...view.replyPolicy }, 'Nick', '', null, null, false, true]
  const seeded = makeSeededReact(hookState)
  const { registrations, plugin } = registerClient(loaded, seeded.React)
  const settingsSlot = registrations.find(entry => entry.options.name === 'plugins.bundle.config' && entry.options.key === 'dsh-meow-notify')
  assert.ok(settingsSlot)
  const component = settingsSlot.component
  const render = () => seeded.render(component)

  let tree = render()
  const text = JSON.stringify(tree)
  // Three cards: notifications, phone answers/replies, and workspace exclusions.
  const groups = findAllTreeNodes(tree, node => node.props && node.props.className === 'dsh-meow-group')
  assert.equal(groups.length, 3)
  const cards = findAllTreeNodes(tree, node => node.props && node.props.className === 'dsh-meow-card')
  assert.equal(cards.length, 3)
  const groupTitles = findAllTreeNodes(tree, node => node.type === 'h3' && node.props.className === 'dsh-meow-group-title')
  assert.deepEqual(groupTitles.map(node => node.children), ['group.notifications', 'group.remote', 'exclude.label'])
  assert.equal(findTreeNode(tree, node => node.props && node.props.id === 'dsh-meow-exclude-label').type, 'h3')
  assert.ok(findTreeNode(tree, node => node.props && node.props.className === 'dsh-meow-policy-section'))
  assert.equal(findAllTreeNodes(tree, node => node.props && node.props.className === 'dsh-meow-card-title').length, 0)
  assert.equal(findAllTreeNodes(tree, node => node.props && node.props.className === 'dsh-meow-header').length, 0, 'the plugin page owns the title')
  for (const old of ['enabled.hint', 'nickname.hint', 'apiKey.hint', 'test.hint', 'footer', 'source.prefix', 'remote.hint', 'replyPolicy.hint', 'replyPolicy.approval.hint']) {
    assert.equal(text.includes(old), false, old)
  }
  assert.ok(text.includes('replyPolicy.note'))
  assert.ok(text.includes('replyPolicy.remoteRequired'))
  const remoteRequired = findTreeNode(tree, node => node.props && node.props.id === 'dsh-meow-reply-policy-remote-note')
  assert.ok(remoteRequired)
  assert.equal(remoteRequired.children, 'replyPolicy.remoteRequired')

  const switches = findAllTreeNodes(tree, node => node.type === 'button' && node.props.role === 'switch')
  assert.equal(switches.length, 8)
  const byLabel = (labelId) => findTreeNode(tree, node => node.type === 'button' && node.props['aria-labelledby'] === labelId)
  const suppressSwitch = byLabel('dsh-meow-suppress-when-focused-label')
  assert.ok(suppressSwitch)
  assert.equal(suppressSwitch.props['aria-checked'], 'true')
  const remote = byLabel('dsh-meow-remote-label')
  assert.equal(remote.props['aria-checked'], 'false')
  assert.equal(findTreeNode(tree, node => node.props && node.props.className === 'dsh-meow-warning'), null)
  for (const key of ['approval', 'question']) {
    const sw = byLabel('dsh-meow-reply-policy-' + key + '-label')
    assert.equal(sw.props.disabled, true, key)
    assert.equal(sw.props['aria-describedby'], 'dsh-meow-reply-policy-remote-note')
  }
  for (const key of ['completion', 'goal', 'tool']) {
    const sw = byLabel('dsh-meow-reply-policy-' + key + '-label')
    assert.notEqual(sw.props.disabled, true, key)
    assert.equal(sw.props['aria-describedby'], undefined)
  }
  assert.equal(byLabel('dsh-meow-reply-policy-approval-label').props['aria-checked'], 'true')
  assert.equal(byLabel('dsh-meow-reply-policy-completion-label').props['aria-checked'], 'false')
  assert.equal(byLabel('dsh-meow-reply-policy-tool-label').props['aria-checked'], 'false')

  remote.props.onClick()
  tree = render()
  assert.equal(byLabel('dsh-meow-remote-label').props['aria-checked'], 'true')
  const warning = findTreeNode(tree, node => node.props && node.props.className === 'dsh-meow-warning')
  assert.ok(warning)
  assert.equal(warning.children, 'remote.warning')
  assert.equal(JSON.stringify(tree).includes('replyPolicy.remoteRequired'), false)
  assert.equal(findTreeNode(tree, node => node.props && node.props.id === 'dsh-meow-reply-policy-remote-note'), null)
  for (const key of ['approval', 'question']) {
    const sw = byLabel('dsh-meow-reply-policy-' + key + '-label')
    assert.notEqual(sw.props.disabled, true, key)
    assert.equal(sw.props['aria-describedby'], undefined)
  }

  byLabel('dsh-meow-reply-policy-approval-label').props.onClick()
  tree = render()
  byLabel('dsh-meow-reply-policy-tool-label').props.onClick()
  tree = render()
  assert.equal(byLabel('dsh-meow-reply-policy-approval-label').props['aria-checked'], 'false')
  assert.equal(byLabel('dsh-meow-reply-policy-tool-label').props['aria-checked'], 'true')
  byLabel('dsh-meow-suppress-when-focused-label').props.onClick()
  tree = render()
  assert.equal(byLabel('dsh-meow-suppress-when-focused-label').props['aria-checked'], 'false')

  const save = findTreeNode(tree, node => node.type === 'button' && node.props.className === 'dsh-meow-button dsh-meow-button-primary')
  assert.ok(save)
  save.props.onClick()
  await waitUntil(() => fetchCalls.length === 1 && hookState[8] === null)
  const post = fetchCalls[0]
  assert.equal(post.url, '/dsh-meow-notify/config')
  assert.equal(post.options.method, 'POST')
  const payload = JSON.parse(post.options.body)
  assert.equal(payload.remoteDecisions, true)
  assert.deepEqual(payload.replyPolicy, {
    approval: false, question: true, completion: false, goal: false, tool: true,
  })
  assert.equal(payload.suppressWhenFocused, false)
  assert.equal('enabled' in payload, false)
  assert.equal('titlePrefix' in payload, false, 'an unchanged legacy/default prefix must not add a patch field')
  assert.equal(hookState[9].kind, 'success')
  assert.equal(hookState[9].text, 'saved')
})

test('Meow settings merges notification history as a tab and saves workspace exclusions', async () => {
  const fetchCalls = []
  const baseView = {
    enabled: true,
    remoteDecisions: false,
    suppressWhenFocused: true,
    replyPolicy: { approval: true, question: true, completion: false, goal: false, tool: false },
    excludedWorkspaces: [],
    nickname: 'Nick',
    hasApiKey: true,
    source: 'settings',
  }
  const fetchMock = async (url, options = {}) => {
    fetchCalls.push({ url, options })
    if (url === '/dsh-meow-notify/config' && options.method === 'POST') {
      const payload = JSON.parse(options.body)
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            ok: true,
            config: {
              ...baseView,
              excludedWorkspaces: payload.excludedWorkspaces !== undefined
                ? payload.excludedWorkspaces
                : baseView.excludedWorkspaces,
            },
          }
        },
      }
    }
    throw new Error('unexpected fetch ' + url)
  }
  const loaded = loadClient({ fetch: fetchMock })
  const workspaces = {
    items: [
      { workspaceId: 'ws1', title: '项目 A', path: '/Users/me/project-a', sessionIds: ['s1'] },
      { workspaceId: 'ws2', title: '项目 B', path: '/Users/me/project-b', sessionIds: ['s2'] },
    ],
  }
  const hookState = [
    { ...baseView }, false, '', true, false, { ...baseView.replyPolicy }, 'Nick', '',
    null, null, false, true, 'settings', [], false,
  ]
  const seeded = makeSeededReact(hookState)
  const { registrations, plugin } = registerClient(loaded, seeded.React)
  const slot = registrations.find(entry => entry.options.name === 'plugins.bundle.config' && entry.options.key === 'dsh-meow-notify')
  assert.ok(slot)
  const component = slot.component
  const useWorkspaces = (selector) => selector(workspaces)
  const render = () => seeded.render(component, { useWorkspaces })
  const focusCalls = []
  function tabKeyEvent(tabId, key) {
    const prevented = []
    const stopped = []
    const targets = {
      '#dsh-meow-tab-settings': { focus: () => focusCalls.push('#dsh-meow-tab-settings') },
      '#dsh-meow-tab-history': { focus: () => focusCalls.push('#dsh-meow-tab-history') },
    }
    return {
      key,
      currentTarget: {
        id: tabId,
        parentElement: {
          querySelector: (selector) => targets[selector] || null,
        },
      },
      preventDefault: () => prevented.push('preventDefault'),
      stopPropagation: () => stopped.push('stopPropagation'),
      prevented,
      stopped,
    }
  }

  let tree = render()
  let tabs = findAllTreeNodes(tree, node => node.type === 'button' && node.props && node.props.role === 'tab')
  assert.deepEqual(tabs.map(tab => tab.children), ['tab.settings', 'history.nav'])
  assert.deepEqual(tabs.map(tab => tab.props['aria-selected']), ['true', 'false'])
  assert.deepEqual(tabs.map(tab => tab.props.tabIndex), [0, -1])
  assert.ok(tabs.every(tab => typeof tab.props.onKeyDown === 'function'))
  assert.equal(findTreeNode(tree, node => node.props && node.props['data-active-tab']).props['data-active-tab'], 'settings')

  // History is now an owned tab inside the same settings section.
  tabs.find(tab => tab.children === 'history.nav').props.onClick()
  tree = render()
  assert.equal(findTreeNode(tree, node => node.props && node.props['data-active-tab']).props['data-active-tab'], 'history')
  tabs = findAllTreeNodes(tree, node => node.type === 'button' && node.props && node.props.role === 'tab')
  assert.deepEqual(tabs.map(tab => tab.props['aria-selected']), ['false', 'true'])
  assert.deepEqual(tabs.map(tab => tab.props.tabIndex), [-1, 0])
  const embeddedHistory = findTreeNode(tree, node => typeof node.type === 'function' && node.props && node.props.embedded === true)
  assert.ok(embeddedHistory, 'history renders inside the merged settings page')
  assert.equal(embeddedHistory.type, plugin.__test.MeowHistory)
  assert.equal(findAllTreeNodes(tree, node => node.props && node.props.className === 'dsh-meow-card').length, 0, 'settings cards are hidden on the history tab')

  tabs.find(tab => tab.children === 'tab.settings').props.onClick()
  tree = render()
  tabs = findAllTreeNodes(tree, node => node.type === 'button' && node.props && node.props.role === 'tab')
  assert.deepEqual(tabs.map(tab => tab.props.tabIndex), [0, -1])
  assert.equal(findAllTreeNodes(tree, node => node.props && node.props.className === 'dsh-meow-card').length, 3)
  const trigger = findTreeNode(tree, node => node.props && node.props.className === 'dsh-meow-exclude-trigger')
  assert.ok(trigger)
  assert.equal(trigger.props['aria-expanded'], 'false')
  assert.ok(JSON.stringify(tree).includes('exclude.placeholder'))
  trigger.props.onClick()
  tree = render()
  let options = findAllTreeNodes(tree, node => node.type === 'button' && node.props && node.props.role === 'checkbox')
  assert.equal(options.length, 2)
  assert.deepEqual(options.map(option => option.props['data-workspace-id']), ['ws1', 'ws2'])
  assert.deepEqual(options.map(option => option.props['aria-checked']), ['false', 'false'])
  assert.ok(JSON.stringify(tree).includes('/Users/me/project-a'))

  options[0].props.onClick()
  tree = render()
  assert.deepEqual(Array.from(hookState[13]), ['ws1'])
  options = findAllTreeNodes(tree, node => node.type === 'button' && node.props && node.props.role === 'checkbox')
  assert.deepEqual(options.map(option => option.props['aria-checked']), ['true', 'false'])
  options[1].props.onClick()
  tree = render()
  assert.deepEqual(Array.from(hookState[13]), ['ws1', 'ws2'])
  assert.ok(findTreeNode(tree, node => node.props && node.props.className === 'dsh-meow-exclude-clear'))

  const save = findTreeNode(tree, node => node.type === 'button' && node.props.className === 'dsh-meow-button dsh-meow-button-primary')
  save.props.onClick()
  await waitUntil(() => fetchCalls.length === 1 && hookState[8] === null)
  const post = fetchCalls[0]
  assert.equal(post.url, '/dsh-meow-notify/config')
  assert.deepEqual(JSON.parse(post.options.body).excludedWorkspaces, ['ws1', 'ws2'])
  assert.equal(hookState[9].kind, 'success')
  assert.deepEqual(hookState[13], ['ws1', 'ws2'])

  // Clear only affects the draft until saved, then persists an empty exclusion list.
  findTreeNode(tree, node => node.props && node.props.className === 'dsh-meow-exclude-clear').props.onClick()
  tree = render()
  assert.deepEqual(Array.from(hookState[13]), [])
  const saveAgain = findTreeNode(tree, node => node.type === 'button' && node.props.className === 'dsh-meow-button dsh-meow-button-primary')
  saveAgain.props.onClick()
  await waitUntil(() => fetchCalls.length === 2 && hookState[8] === null)
  assert.deepEqual(JSON.parse(fetchCalls[1].options.body).excludedWorkspaces, [])
  assert.deepEqual(Array.from(hookState[13]), [])

  // The tablist follows the DSH SegmentedControl keyboard model with a roving tabindex.
  const keySteps = [
    ['dsh-meow-tab-settings', 'ArrowRight', 'history'],
    ['dsh-meow-tab-history', 'ArrowLeft', 'settings'],
    ['dsh-meow-tab-settings', 'ArrowUp', 'history'],
    ['dsh-meow-tab-history', 'ArrowDown', 'settings'],
    ['dsh-meow-tab-settings', 'End', 'history'],
    ['dsh-meow-tab-history', 'Home', 'settings'],
    ['dsh-meow-tab-settings', 'ArrowLeft', 'history'],
    ['dsh-meow-tab-history', 'ArrowRight', 'settings'],
  ]
  for (const [fromId, key, expected] of keySteps) {
    tree = render()
    const currentTab = findAllTreeNodes(tree, node => node.type === 'button' && node.props && node.props.role === 'tab')
      .find(tab => tab.props.id === fromId)
    assert.ok(currentTab, `missing tab ${fromId}`)
    assert.equal(typeof currentTab.props.onKeyDown, 'function')
    const event = tabKeyEvent(fromId, key)
    currentTab.props.onKeyDown(event)
    assert.equal(hookState[12], expected, `${key} from ${fromId}`)
    assert.ok(event.prevented.includes('preventDefault'), `${key} must prevent default`)
    assert.ok(event.stopped.includes('stopPropagation'), `${key} must stop propagation`)
    assert.deepEqual(focusCalls.slice(-1), ['#dsh-meow-tab-' + expected], `${key} must focus the new tab`)
    tree = render()
    tabs = findAllTreeNodes(tree, node => node.type === 'button' && node.props && node.props.role === 'tab')
    assert.deepEqual(tabs.map(tab => tab.props['aria-selected']), expected === 'settings' ? ['true', 'false'] : ['false', 'true'])
    assert.deepEqual(tabs.map(tab => tab.props.tabIndex), expected === 'settings' ? [0, -1] : [-1, 0])
  }
  tree = render()
  const selectedSettingsTab = findAllTreeNodes(tree, node => node.type === 'button' && node.props && node.props.role === 'tab')
    .find(tab => tab.props.id === 'dsh-meow-tab-settings')
  const ignored = tabKeyEvent('dsh-meow-tab-settings', 'a')
  selectedSettingsTab.props.onKeyDown(ignored)
  assert.equal(hookState[12], 'settings', 'unrelated keys leave the selected tab unchanged')
  assert.equal(ignored.prevented.length, 0)
  assert.equal(ignored.stopped.length, 0)
})

test('Meow settings renders excluded workspaces as a path-derived tree with inherited subtree checks', () => {
  const baseView = {
    enabled: true,
    remoteDecisions: false,
    suppressWhenFocused: true,
    replyPolicy: { approval: true, question: true, completion: false, goal: false, tool: false },
    excludedWorkspaces: [],
    nickname: 'Nick',
    hasApiKey: true,
    source: 'settings',
  }
  const loaded = loadClient()
  const hookState = [
    { ...baseView }, false, '', true, false, { ...baseView.replyPolicy }, 'Nick', '',
    null, null, false, true, 'settings', [], false,
  ]
  const seeded = makeSeededReact(hookState)
  const { registrations } = registerClient(loaded, seeded.React)
  const slot = registrations.find(entry => entry.options.name === 'plugins.bundle.config' && entry.options.key === 'dsh-meow-notify')
  assert.ok(slot)
  const workspaces = {
    items: [
      { workspaceId: 'web', title: 'Web', path: '/Users/me/project/web', sessionIds: [] },
      { workspaceId: 'root', title: '项目', path: '/Users/me/project/', sessionIds: [] },
      { workspaceId: 'other', title: '其他', path: '/Users/me/other', sessionIds: [] },
      { workspaceId: 'client', title: 'Client', path: '/Users/me/project/web/client', sessionIds: [] },
    ],
  }
  const strings = {
    'exclude.selected': '已排除 {count} 个工作区',
    'exclude.placeholder': '选择要排除的工作区',
  }
  const t = key => strings[key] !== undefined ? strings[key] : key
  const useWorkspaces = selector => selector(workspaces)
  const render = () => seeded.render(slot.component, { useWorkspaces, t })
  const checkboxesOf = tree => findAllTreeNodes(tree, node => node.type === 'button' && node.props && node.props.role === 'checkbox')

  let tree = render()
  findTreeNode(tree, node => node.props && node.props.className === 'dsh-meow-exclude-trigger').props.onClick()
  tree = render()
  let checkboxes = checkboxesOf(tree)
  assert.deepEqual(checkboxes.map(node => node.props['data-workspace-id']), ['root', 'web', 'client', 'other'], 'rows are depth-first, not registry order')
  assert.deepEqual(checkboxes.map(node => node.props['data-depth']), ['0', '1', '2', '0'])
  assert.deepEqual(checkboxes.map(node => node.props.style.paddingLeft), ['8px', '20px', '32px', '8px'])
  assert.deepEqual(checkboxes.map(node => node.props['aria-checked']), ['false', 'false', 'false', 'false'])
  assert.deepEqual(checkboxes.map(node => node.props['data-inherited']), ['false', 'false', 'false', 'false'])

  checkboxes[1].props.onClick()
  tree = render()
  assert.deepEqual(Array.from(hookState[13]), ['web'])
  assert.ok(JSON.stringify(tree).includes('已排除 2 个工作区'))
  checkboxes = checkboxesOf(tree)
  assert.deepEqual(checkboxes.map(node => node.props['aria-checked']), ['false', 'true', 'true', 'false'])
  assert.deepEqual(checkboxes.map(node => node.props['data-inherited']), ['false', 'false', 'true', 'false'])
  assert.equal(Boolean(checkboxes[1].props.disabled), false)
  assert.equal(checkboxes[2].props.disabled, true)
  assert.equal(checkboxes[2].props['aria-disabled'], 'true')
  checkboxes[2].props.onClick()
  tree = render()
  assert.deepEqual(Array.from(hookState[13]), ['web'], 'an inherited child ignores direct activation')

  checkboxes = checkboxesOf(tree)
  checkboxes[0].props.onClick()
  tree = render()
  assert.deepEqual(Array.from(hookState[13]), ['root'], 'checking a parent replaces the selected descendant')
  assert.ok(JSON.stringify(tree).includes('已排除 3 个工作区'))
  checkboxes = checkboxesOf(tree)
  assert.deepEqual(checkboxes.map(node => node.props['aria-checked']), ['true', 'true', 'true', 'false'])
  assert.deepEqual(checkboxes.map(node => node.props['data-inherited']), ['false', 'true', 'true', 'false'])
  assert.equal(Boolean(checkboxes[0].props.disabled), false)
  assert.equal(checkboxes[1].props.disabled, true)
  assert.equal(checkboxes[2].props.disabled, true)

  checkboxes[0].props.onClick()
  tree = render()
  assert.deepEqual(Array.from(hookState[13]), [], 'unchecking a parent clears its whole subtree')
  checkboxes = checkboxesOf(tree)
  assert.deepEqual(checkboxes.map(node => node.props['aria-checked']), ['false', 'false', 'false', 'false'])
  assert.equal(checkboxes.filter(node => node.props.disabled).length, 0)
  assert.match(fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8'), /\.dsh-meow-exclude-option:disabled\{cursor:default;opacity:0\.5\}/)

  hookState[13] = ['web', 'other']
  tree = render()
  checkboxes = checkboxesOf(tree)
  checkboxes[0].props.onClick()
  tree = render()
  assert.deepEqual(Array.from(hookState[13]), ['other', 'root'], 'checking a parent keeps unrelated picks')
  checkboxes = checkboxesOf(tree)
  assert.deepEqual(checkboxes.map(node => node.props['aria-checked']), ['true', 'true', 'true', 'true'])
  checkboxes[0].props.onClick()
  tree = render()
  assert.deepEqual(Array.from(hookState[13]), ['other'], 'unchecking a parent only clears its subtree')
})

test('settings page renders a bounded, accessible title prefix field inside the notifications card', () => {
  const view = {
    enabled: true,
    remoteDecisions: false,
    suppressWhenFocused: true,
    replyPolicy: { approval: true, question: true, completion: false, goal: false, tool: false },
    excludedWorkspaces: [],
    nickname: 'Nick',
    hasApiKey: true,
    source: 'settings',
    titlePrefix: '【值班】',
  }
  const loaded = loadClient()
  const hookState = [
    view, false, '', true, false, { ...view.replyPolicy }, 'Nick', '', null, null,
    false, true, 'settings', [], false, '【值班】',
  ]
  const seeded = makeSeededReact(hookState)
  const { registrations } = registerClient(loaded, seeded.React)
  const slot = registrations.find(entry => entry.options.name === 'plugins.bundle.config' && entry.options.key === 'dsh-meow-notify')
  assert.ok(slot)
  const tree = seeded.render(slot.component)
  const card = findTreeNode(tree, node => node.props && node.props.className === 'dsh-meow-card')
  assert.ok(card)
  const input = findTreeNode(card, node => node.props && node.props.id === 'dsh-meow-title-prefix')
  assert.ok(input)
  assert.equal(input.type, 'input')
  assert.equal(input.props.className, 'dsh-meow-input')
  assert.equal(input.props.type, 'text')
  assert.equal(input.props.value, '【值班】')
  assert.equal(input.props.placeholder, 'titlePrefix.placeholder')
  assert.equal(input.props.maxLength, 32)
  assert.equal(input.props.autoComplete, 'off')
  assert.equal(input.props.spellCheck, false)
  assert.equal(input.props.disabled, false)
  assert.equal(input.props['aria-describedby'], 'dsh-meow-title-prefix-hint')
  const label = findTreeNode(card, node => node.type === 'label' && node.props.htmlFor === 'dsh-meow-title-prefix')
  assert.ok(label)
  assert.equal(label.props.className, 'dsh-meow-label')
  assert.equal(label.children, 'titlePrefix')
  const hint = findTreeNode(card, node => node.props && node.props.id === 'dsh-meow-title-prefix-hint')
  assert.ok(hint)
  assert.equal(hint.props.className, 'dsh-meow-hint')
  assert.equal(hint.children, 'titlePrefix.hint')
  const ordered = findAllTreeNodes(card, node => node.props
    && (node.props.id === 'dsh-meow-title-prefix'
      || node.props.id === 'dsh-meow-nickname'
      || node.props['aria-labelledby'] === 'dsh-meow-suppress-when-focused-label'))
  assert.deepEqual(
    ordered.map(node => node.props.id || 'suppressWhenFocused'),
    ['suppressWhenFocused', 'dsh-meow-title-prefix', 'dsh-meow-nickname'],
    'the prefix field sits after the foreground switch and before the nickname field',
  )
})

test('saving a custom or empty titlePrefix sends the patch and applies the response view without falling back to the default', async () => {
  const baseView = {
    enabled: true,
    remoteDecisions: false,
    suppressWhenFocused: true,
    replyPolicy: { approval: true, question: true, completion: false, goal: false, tool: false },
    excludedWorkspaces: [],
    nickname: 'Nick',
    hasApiKey: true,
    source: 'settings',
    titlePrefix: '【DSH】',
  }
  let currentView = { ...baseView, replyPolicy: { ...baseView.replyPolicy } }
  const payloads = []
  const fetchMock = async (url, options = {}) => {
    if (url === '/dsh-meow-notify/config' && options.method === 'POST') {
      const payload = JSON.parse(options.body)
      payloads.push(payload)
      if (Object.hasOwn(payload, 'titlePrefix')) {
        currentView = { ...currentView, titlePrefix: payload.titlePrefix }
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return { ok: true, config: { ...currentView, replyPolicy: { ...currentView.replyPolicy } } }
        },
      }
    }
    throw new Error('unexpected fetch ' + url)
  }
  const loaded = loadClient({ fetch: fetchMock })
  const hookState = [
    currentView, false, '', true, false, { ...currentView.replyPolicy }, 'Nick', '', null, null,
    false, true, 'settings', [], false, '【DSH】',
  ]
  const seeded = makeSeededReact(hookState)
  const { registrations } = registerClient(loaded, seeded.React)
  const slot = registrations.find(entry => entry.options.name === 'plugins.bundle.config' && entry.options.key === 'dsh-meow-notify')
  assert.ok(slot)
  const render = () => seeded.render(slot.component)
  const saveButton = (tree) => findTreeNode(tree, node => node.type === 'button' && node.props.className === 'dsh-meow-button dsh-meow-button-primary')
  const prefixInput = (tree) => findTreeNode(tree, node => node.props && node.props.id === 'dsh-meow-title-prefix')

  let tree = render()
  prefixInput(tree).props.onChange({ target: { value: '  【值班】  ' } })
  tree = render()
  assert.equal(prefixInput(tree).props.value, '  【值班】  ', 'the draft is preserved while editing')
  saveButton(tree).props.onClick()
  await waitUntil(() => payloads.length === 1 && hookState[8] === null)
  assert.deepEqual(payloads[0], { titlePrefix: '【值班】' })
  assert.equal(hookState[15], '【值班】')
  assert.equal(hookState[0].titlePrefix, '【值班】')
  tree = render()
  assert.equal(prefixInput(tree).props.value, '【值班】')

  prefixInput(tree).props.onChange({ target: { value: '' } })
  tree = render()
  saveButton(tree).props.onClick()
  await waitUntil(() => payloads.length === 2 && hookState[8] === null)
  assert.equal(Object.hasOwn(payloads[1], 'titlePrefix'), true, 'an emptied prefix must be sent explicitly')
  assert.equal(payloads[1].titlePrefix, '')
  assert.equal(hookState[15], '', 'an empty returned prefix is preserved instead of falling back to the default')
  assert.equal(hookState[0].titlePrefix, '')
  tree = render()
  assert.equal(prefixInput(tree).props.value, '')
  assert.equal(hookState[9].kind, 'success')

  saveButton(tree).props.onClick()
  await waitUntil(() => hookState[9] && hookState[9].text === 'noChanges')
  assert.equal(payloads.length, 2, 'saving an unchanged empty prefix must not send another patch')
})

test('applyView loads titlePrefix from config and falls back to the default only when the field is missing', async () => {
  for (const [titlePrefix, expected] of [[undefined, '【DSH】'], ['', ''], ['【接口】', '【接口】']]) {
    const config = {
      enabled: true,
      remoteDecisions: false,
      suppressWhenFocused: true,
      replyPolicy: { approval: true, question: true, completion: false, goal: false, tool: false },
      excludedWorkspaces: [],
      nickname: 'Nick',
      hasApiKey: true,
      source: 'settings',
    }
    if (titlePrefix !== undefined) config.titlePrefix = titlePrefix
    const fetchMock = async (url, options = {}) => {
      if (url === '/dsh-meow-notify/config' && options.method === 'GET') {
        return {
          ok: true,
          status: 200,
          async json() { return { ok: true, config } },
        }
      }
      throw new Error('unexpected fetch ' + url)
    }
    const loaded = loadClient({ fetch: fetchMock })
    const hookState = [
      null, true, '', true, false, { ...config.replyPolicy }, '', '', null, null,
      false, true, 'settings', [], false, 'stale-prefix',
    ]
    const seeded = makeSeededReact(hookState)
    const { registrations } = registerClient(loaded, seeded.React)
    const slot = registrations.find(entry => entry.options.name === 'plugins.bundle.config' && entry.options.key === 'dsh-meow-notify')
    assert.ok(slot)
    seeded.render(slot.component)
    seeded.effects[0]()
    await waitUntil(() => hookState[0] !== null && hookState[1] === false)
    assert.equal(hookState[15], expected, JSON.stringify(titlePrefix))
    const tree = seeded.render(slot.component)
    const input = findTreeNode(tree, node => node.props && node.props.id === 'dsh-meow-title-prefix')
    assert.ok(input)
    assert.equal(input.props.value, expected)
  }
})

test('workspace tree toggling merges descendant picks, preserves unrelated picks, and ignores inherited or unknown ids', () => {
  const loaded = loadClient()
  const api = loaded.factory(() => ({})).__test
  const workspaces = [
    { workspaceId: 'root', title: '项目', path: '/Users/me/project', sessionIds: [] },
    { workspaceId: 'web', title: 'Web', path: '/Users/me/project/web', sessionIds: [] },
    { workspaceId: 'client', title: 'Client', path: '/Users/me/project/web/client', sessionIds: [] },
    { workspaceId: 'other', title: '其他', path: '/Users/me/other', sessionIds: [] },
    { workspaceId: 'root', title: '重复', path: '/Users/me/project', sessionIds: [] },
  ]
  const toggle = (selected, id) => Array.from(api.meowToggleExcludedWorkspace(selected, id, workspaces))
  assert.deepEqual(toggle([], 'web'), ['web'])
  assert.deepEqual(toggle(['web'], 'root'), ['root'], 'checking a parent replaces the selected descendant')
  assert.deepEqual(toggle(['web', 'other'], 'root'), ['other', 'root'], 'checking a parent preserves unrelated picks')
  assert.deepEqual(toggle(['root'], 'web'), ['root'], 'an inherited child cannot be toggled separately')
  assert.deepEqual(toggle(['root'], 'root'), [], 'unchecking a parent clears its whole subtree')
  assert.deepEqual(toggle(['root', 'web'], 'root'), [], 'legacy parent and child picks clear together')
  assert.deepEqual(toggle(['root'], 'other'), ['root', 'other'])
  assert.deepEqual(toggle(['root'], 'missing'), ['root'])
  assert.deepEqual(toggle(['root', 'root'], 'other'), ['root', 'other'], 'duplicate saved ids normalize before toggling')
  assert.deepEqual(Array.from(api.meowExcludedWorkspaceSet(['root'], workspaces)).sort(), ['client', 'root', 'web'])
  assert.deepEqual(Array.from(api.meowExcludedWorkspaceSet(['web'], workspaces)).sort(), ['client', 'web'], 'sibling and ancestor remain outside the selected subtree')

  const posixBackslash = api.meowWorkspaceOutline([
    { workspaceId: 'a', path: '/tmp/a' },
    { workspaceId: 'weird', path: '/tmp/a\\b' },
  ])
  assert.deepEqual(Array.from(posixBackslash.entries).map(entry => entry.depth), [0, 0], 'POSIX backslashes are filename characters, not separators')
  const windowsTree = api.meowWorkspaceOutline([
    { workspaceId: 'win-root', path: 'C:\\work\\project\\' },
    { workspaceId: 'win-child', path: 'C:\\work\\project\\child' },
  ])
  assert.deepEqual(Array.from(windowsTree.entries).map(entry => [entry.workspaceId, entry.depth]), [['win-root', 0], ['win-child', 1]])
})
