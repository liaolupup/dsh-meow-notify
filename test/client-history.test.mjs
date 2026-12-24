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

function createHistoryHarness(loaded, React, locale = {}, extraProps = {}) {
  const plugin = loaded.factory(() => React)
  plugin.apply({
    effect(fn) { return fn() },
    locale: {
      register() {},
      bind(namespace) { return key => `${namespace}.${key}` },
      ...locale,
    },
    slots: {
      inject(name, callback) { callback() },
      register() {},
    },
  })
  const History = plugin.__test && plugin.__test.MeowHistory
  assert.equal(typeof History, 'function')
  const readLocaleId = () => {
    try {
      const snapshot = typeof locale.getSnapshot === 'function'
        ? locale.getSnapshot()
        : (typeof locale.getLocale === 'function' ? locale.getLocale() : null)
      return snapshot && typeof snapshot.active === 'string' ? snapshot.active : ''
    } catch {
      return ''
    }
  }
  return function HistoryHarness(props) {
    return React.createElement(History, Object.assign({}, props || {}, { localeId: readLocaleId() }, extraProps))
  }
}

function findTreeNode(node, predicate) {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findTreeNode(child, predicate)
      if (found) return found
    }
    return null
  }
  if (!node || typeof node !== 'object') return null
  if (predicate(node)) return node
  return findTreeNode(node.children, predicate)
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

function sameDeps(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, i) => Object.is(value, b[i]))
}

// Minimal React hooks test harness: state persists, useCallback memoizes,
// useEffect tracks dependencies, and effects are run explicitly so tests can
// control loading/fetch ordering.
function createReactHooks(seeded = []) {
  const hookState = seeded.slice()
  const effectSlots = []
  const callbackSlots = []
  const refSlots = []
  let stateIndex = 0
  let effectIndex = 0
  let callbackIndex = 0
  let refIndex = 0
  let pending = []
  const React = {
    Fragment: 'Fragment',
    createElement(type, props, ...children) {
      return { type, props: props || {}, children: children.length <= 1 ? children[0] : children }
    },
    useState(value) {
      const index = stateIndex++
      if (!(index in hookState)) hookState[index] = typeof value === 'function' ? value() : value
      return [hookState[index], (next) => {
        hookState[index] = typeof next === 'function' ? next(hookState[index]) : next
      }]
    },
    useEffect(fn, deps) {
      const index = effectIndex++
      const previous = effectSlots[index]
      const changed = !previous || !sameDeps(previous.deps, deps)
      if (!previous) effectSlots[index] = { deps: undefined, cleanup: undefined }
      if (changed) {
        effectSlots[index].deps = deps
        pending.push({ index, fn })
      }
    },
    useCallback(fn, deps) {
      const index = callbackIndex++
      const previous = callbackSlots[index]
      if (!previous || !sameDeps(previous.deps, deps)) callbackSlots[index] = { fn, deps }
      return callbackSlots[index].fn
    },
    useRef(value) {
      const index = refIndex++
      if (!(index in refSlots)) refSlots[index] = { current: value }
      return refSlots[index]
    },
  }

  function renderComponent(component) {
    stateIndex = 0
    effectIndex = 0
    callbackIndex = 0
    refIndex = 0
    pending = []
    let tree = component({ t: key => key })
    while (tree && typeof tree.type === 'function') tree = tree.type(tree.props)
    return tree
  }

  function runEffects() {
    const list = pending
    pending = []
    for (const entry of list) {
      const slot = effectSlots[entry.index]
      if (typeof slot.cleanup === 'function') {
        try { slot.cleanup() } catch { /* ignore */ }
        slot.cleanup = undefined
      }
      const cleanup = entry.fn()
      if (typeof cleanup === 'function') slot.cleanup = cleanup
    }
  }

  return {
    React,
    hookState,
    renderComponent,
    runEffects,
    get pending() { return pending },
  }
}

function flush() {
  return new Promise(resolve => setTimeout(resolve, 0))
}

function makeEntry(id) {
  return {
    id,
    taskId: 'task-' + id,
    kind: 'tool',
    title: 'Title ' + id,
    message: 'Message ' + id,
    replyEnabled: false,
    expectReply: false,
    sentAt: 1,
    status: 'sent',
  }
}

function getPager(tree) {
  return findTreeNode(tree, node => node.props && node.props.className === 'dsh-meow-history-pager')
}

function pagerButton(pager, text) {
  return findTreeNode(pager, node => node.type === 'button' && node.children === text)
}

function numericPageButtons(pager) {
  return findAllTreeNodes(pager, node => node.type === 'button'
    && typeof node.children === 'string' && /^\d+$/.test(node.children))
    .map(node => node.children)
}

function currentPageButton(pager) {
  return findTreeNode(pager, node => node.type === 'button' && node.props['aria-current'] === 'page')
}

test('the history component renders its loading state and a populated row with expanded reply details', () => {
  const loaded = loadClient()
  const loadingHooks = createReactHooks([])
  const loadingComponent = createHistoryHarness(loaded, loadingHooks.React)
  const loadingTree = loadingHooks.renderComponent(loadingComponent)
  const loadingText = JSON.stringify(loadingTree)
  assert.ok(loadingText.includes('history.title'))
  assert.equal(loadingText.includes('history.intro'), false)
  assert.ok(loadingText.includes('history.loading'))
  assert.equal(loadingText.includes('history.emptyFiltered'), false)

  const entry = {
    id: 'entry-1',
    taskId: 'task-1',
    kind: 'approval',
    title: '审批标题',
    message: '审批正文\n第二行',
    category: 'DSH 通知',
    replyEnabled: true,
    expectReply: true,
    questionId: 'q-1',
    sentAt: 1_797_000_000_000,
    sessionId: 'session-1',
    agentId: 'agent-1',
    sessionTitle: '会话标题',
    workspacePath: '/Users/me/project',
    workspaceName: 'project',
    replied: true,
    repliedAt: 1_797_000_060_000,
    replies: [{ at: 1_797_000_060_000, text: '手机回复', selectionLabels: ['允许一次'] }],
    status: 'replied',
    closedAt: 1_797_000_120_000,
    closeReason: 'replied',
  }
  // Hook state order: entries,total,loading,error,typeFilter,replyFilter,
  // searchInput,appliedSearch,expandedId,page.
  const hooks = createReactHooks([[entry], 1, false, '', '', '', '', '', 'entry-1', 1])
  const component = createHistoryHarness(loaded, hooks.React)
  const populatedTree = hooks.renderComponent(component)
  const populatedText = JSON.stringify(populatedTree)
  assert.ok(populatedText.includes('history.col.time'))
  assert.ok(populatedText.includes('history.col.reply'))
  assert.ok(populatedText.includes('审批标题'))
  assert.ok(populatedText.includes('审批正文'))
  assert.ok(populatedText.includes('history.kind.approval'))
  assert.ok(populatedText.includes('history.reply.replied'))
  assert.ok(populatedText.includes('project'))
  assert.ok(populatedText.includes('会话标题'))
  assert.ok(populatedText.includes('手机回复'))
  assert.ok(populatedText.includes('history.selectionPrefix'))
  assert.ok(populatedText.includes('history.field.workspacePath'))
  assert.ok(populatedText.includes('/Users/me/project'))
  assert.ok(populatedText.includes('history.field.sessionId'))
  assert.ok(populatedText.includes('history.field.agentId'))
  assert.ok(populatedText.includes('history.field.taskId'))
  assert.ok(populatedText.includes('history.field.questionId'))
  assert.ok(populatedText.includes('history.field.replyEnabled'))
  assert.ok(populatedText.includes('history.collapse'))
  assert.ok(populatedText.includes('history.collapse: 审批标题'))
  assert.equal(getPager(populatedTree), null)
})

test('embedded history omits its own title and stylesheet for the merged Meow settings tab', () => {
  const loaded = loadClient()
  const hooks = createReactHooks([])
  const component = createHistoryHarness(loaded, hooks.React, {}, { embedded: true })
  const tree = hooks.renderComponent(component)
  const text = JSON.stringify(tree)
  assert.ok(text.includes('dsh-meow-history-embedded'))
  assert.equal(text.includes('history.title'), false, 'the parent settings page owns the title and tabs')
  assert.ok(text.includes('history.loading'))
  assert.equal(findTreeNode(tree, node => node.type === 'style'), null, 'the settings section already injects the shared stylesheet')
  assert.ok(findTreeNode(tree, node => node.props && node.props.className === 'dsh-meow-history-toolbar'))
})

test('the history page fetches its first page with limit=20 and offset=0, replaces entries, and hides the pager for one page', async () => {
  const fetchCalls = []
  const fetchMock = async (url, options) => {
    fetchCalls.push({ url, options })
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          ok: true,
          total: 1,
          offset: 0,
          limit: 20,
          hasMore: false,
          entries: [makeEntry('entry-1')],
        }
      },
    }
  }
  const loaded = loadClient({ fetch: fetchMock })
  const hooks = createReactHooks([])
  const component = createHistoryHarness(loaded, hooks.React)
  let tree = hooks.renderComponent(component)
  assert.equal(hooks.pending.length, 2)
  hooks.runEffects()
  await flush()
  tree = hooks.renderComponent(component)
  assert.equal(fetchCalls.length, 1)
  assert.equal(fetchCalls[0].url, '/dsh-meow-notify/history?limit=20&offset=0')
  assert.equal(fetchCalls[0].options.method, 'GET')
  assert.equal(hooks.hookState[0].length, 1)
  assert.equal(hooks.hookState[0][0].id, 'entry-1')
  assert.equal(hooks.hookState[1], 1)
  assert.equal(hooks.hookState[2], false)
  assert.equal(hooks.hookState[3], '')
  assert.equal(hooks.hookState[9], 1)
  assert.equal(getPager(tree), null)
})

test('the history toolbar keeps its aria labels, shows reset only with a filter, and keeps refresh', () => {
  const loaded = loadClient()
  const hooks = createReactHooks([[makeEntry('e')], 1, false, '', '', '', '', '', null, 1])
  const component = createHistoryHarness(loaded, hooks.React)
  const tree = hooks.renderComponent(component)
  const toolbar = findTreeNode(tree, node => node.props && node.props.role === 'search')
  assert.ok(toolbar)
  const search = findTreeNode(toolbar, node => node.type === 'input')
  assert.equal(search.props.type, 'search')
  assert.equal(search.props['aria-label'], 'history.searchLabel')
  const selects = findAllTreeNodes(toolbar, node => node.type === 'select')
  assert.deepEqual(selects.map(select => select.props['aria-label']), ['history.filter.type', 'history.filter.reply'])
  assert.ok(findTreeNode(toolbar, node => node.type === 'button' && node.children === 'history.refresh'))
  assert.equal(findTreeNode(toolbar, node => node.type === 'button' && node.children === 'history.reset'), null)

  const filtered = createReactHooks([[makeEntry('e')], 1, false, '', 'tool', '', '', '', null, 1])
  const filteredTree = filtered.renderComponent(createHistoryHarness(loaded, filtered.React))
  assert.ok(findTreeNode(filteredTree, node => node.type === 'button' && node.children === 'history.reset'))
})

test('the pager renders page numbers, page status, aria-current, and disabled first/last state', () => {
  const loaded = loadClient()
  const hooks = createReactHooks([[makeEntry('p1')], 45, false, '', '', '', '', '', null, 1])
  const component = createHistoryHarness(loaded, hooks.React)
  const tree = hooks.renderComponent(component)
  const pager = getPager(tree)
  assert.ok(pager)
  assert.equal(pager.props['aria-label'], 'history.pageLabel')
  assert.deepEqual(numericPageButtons(pager), ['1', '2', '3'])
  assert.equal(pagerButton(pager, 'history.pagePrev').props.disabled, true)
  assert.equal(pagerButton(pager, 'history.pageNext').props.disabled, false)
  assert.equal(pagerButton(pager, '1').props['aria-current'], 'page')
  assert.ok(pagerButton(pager, '1').props.className.includes('dsh-meow-button-primary'))
  assert.equal(pagerButton(pager, '2').props['aria-current'], undefined)
  assert.equal(pagerButton(pager, '2').props['aria-label'], 'history.pageNumberPrefix2history.pageNumberSuffix')
  const text = JSON.stringify(tree)
  assert.ok(text.includes('history.totalPrefix'))
  assert.ok(text.includes('history.pageStatusPrefix'))
  assert.ok(text.includes('history.pageStatusMiddle'))
  assert.ok(text.includes('history.pageStatusSuffix'))

  const onePage = createReactHooks([[makeEntry('only')], 20, false, '', '', '', '', '', null, 1])
  const onePageTree = onePage.renderComponent(createHistoryHarness(loaded, onePage.React))
  assert.equal(getPager(onePageTree), null)
  const empty = createReactHooks([[], 0, false, '', '', '', '', '', null, 1])
  const emptyTree = empty.renderComponent(createHistoryHarness(loaded, empty.React))
  assert.equal(getPager(emptyTree), null)
  assert.ok(JSON.stringify(emptyTree).includes('history.empty'))
})

test('clicking page 2/3 replaces the list with the requested limit=20 offset and updates pager state', async () => {
  const pages = {
    0: [makeEntry('p1')],
    20: [makeEntry('p2')],
    40: [makeEntry('p3')],
  }
  const fetchCalls = []
  const fetchMock = async (url) => {
    fetchCalls.push(url)
    const offset = Number(new URL(url, 'http://localhost').searchParams.get('offset'))
    return {
      ok: true,
      status: 200,
      async json() {
        return { ok: true, total: 45, limit: 20, offset, hasMore: false, entries: pages[offset] || [] }
      },
    }
  }
  const loaded = loadClient({ fetch: fetchMock })
  const hooks = createReactHooks([[makeEntry('p1')], 45, false, '', '', '', '', '', 'p1', 1])
  const component = createHistoryHarness(loaded, hooks.React)
  let tree = hooks.renderComponent(component)
  let pager = getPager(tree)
  assert.equal(pagerButton(pager, 'history.pagePrev').props.disabled, true)

  pagerButton(pager, 'history.pageNext').props.onClick()
  tree = hooks.renderComponent(component)
  hooks.runEffects()
  await flush()
  tree = hooks.renderComponent(component)
  assert.equal(fetchCalls[0], '/dsh-meow-notify/history?limit=20&offset=20')
  assert.deepEqual(hooks.hookState[0].map(entry => entry.id), ['p2'])
  assert.equal(hooks.hookState[8], null)
  assert.equal(hooks.hookState[9], 2)
  pager = getPager(tree)
  assert.equal(currentPageButton(pager).children, '2')
  assert.equal(pagerButton(pager, 'history.pagePrev').props.disabled, false)
  assert.equal(pagerButton(pager, 'history.pageNext').props.disabled, false)

  pagerButton(pager, 'history.pageNext').props.onClick()
  tree = hooks.renderComponent(component)
  hooks.runEffects()
  await flush()
  tree = hooks.renderComponent(component)
  assert.equal(fetchCalls[1], '/dsh-meow-notify/history?limit=20&offset=40')
  assert.deepEqual(hooks.hookState[0].map(entry => entry.id), ['p3'])
  assert.equal(hooks.hookState[9], 3)
  pager = getPager(tree)
  assert.equal(currentPageButton(pager).children, '3')
  assert.equal(pagerButton(pager, 'history.pagePrev').props.disabled, false)
  assert.equal(pagerButton(pager, 'history.pageNext').props.disabled, true)

  pagerButton(pager, '1').props.onClick()
  tree = hooks.renderComponent(component)
  hooks.runEffects()
  await flush()
  tree = hooks.renderComponent(component)
  assert.equal(fetchCalls[2], '/dsh-meow-notify/history?limit=20&offset=0')
  assert.deepEqual(hooks.hookState[0].map(entry => entry.id), ['p1'])
  assert.equal(hooks.hookState[9], 1)
  pager = getPager(tree)
  assert.equal(currentPageButton(pager).children, '1')
  assert.equal(pagerButton(pager, 'history.pagePrev').props.disabled, true)
})

test('the page-number window keeps first/tail/current pages, shows gaps, and tail click requests the matching offset', async () => {
  const fetchCalls = []
  const fetchMock = async (url) => {
    fetchCalls.push(url)
    return {
      ok: true,
      status: 200,
      async json() {
        return { ok: true, total: 200, limit: 20, offset: 180, hasMore: false, entries: [makeEntry('p10')] }
      },
    }
  }
  const loaded = loadClient({ fetch: fetchMock })
  const hooks = createReactHooks([[makeEntry('p5')], 200, false, '', '', '', '', '', null, 5])
  const component = createHistoryHarness(loaded, hooks.React)
  let tree = hooks.renderComponent(component)
  let pager = getPager(tree)
  assert.deepEqual(numericPageButtons(pager), ['1', '4', '5', '6', '10'])
  assert.equal(findAllTreeNodes(pager, node => node.props && node.props.className === 'dsh-meow-history-page-gap').length, 2)
  assert.equal(pagerButton(pager, '5').props['aria-current'], 'page')

  pagerButton(pager, '10').props.onClick()
  tree = hooks.renderComponent(component)
  hooks.runEffects()
  await flush()
  tree = hooks.renderComponent(component)
  assert.deepEqual(fetchCalls, ['/dsh-meow-notify/history?limit=20&offset=180'])
  assert.equal(hooks.hookState[9], 10)
  pager = getPager(tree)
  assert.equal(currentPageButton(pager).children, '10')
  assert.equal(pagerButton(pager, 'history.pageNext').props.disabled, true)
})

test('type and reply filters from page 2 return to page 1 with one filtered request each', async () => {
  const fetchCalls = []
  const fetchMock = async (url) => {
    fetchCalls.push(url)
    const offset = Number(new URL(url, 'http://localhost').searchParams.get('offset'))
    return {
      ok: true,
      status: 200,
      async json() {
        return { ok: true, total: 45, limit: 20, offset, hasMore: false, entries: [makeEntry('e-' + offset)] }
      },
    }
  }
  const loaded = loadClient({ fetch: fetchMock })
  const hooks = createReactHooks([[makeEntry('e-20')], 45, false, '', '', '', '', '', 'e-20', 2])
  const component = createHistoryHarness(loaded, hooks.React)
  let tree = hooks.renderComponent(component)
  const typeSelect = findTreeNode(tree, node => node.type === 'select' && node.props['aria-label'] === 'history.filter.type')
  assert.ok(typeSelect)
  typeSelect.props.onChange({ target: { value: 'tool' } })
  assert.equal(hooks.hookState[4], 'tool')
  assert.equal(hooks.hookState[9], 1)
  assert.equal(hooks.hookState[8], null)
  tree = hooks.renderComponent(component)
  hooks.runEffects()
  await flush()
  tree = hooks.renderComponent(component)
  assert.equal(fetchCalls[0], '/dsh-meow-notify/history?limit=20&offset=0&type=tool')

  pagerButton(getPager(tree), 'history.pageNext').props.onClick()
  tree = hooks.renderComponent(component)
  hooks.runEffects()
  await flush()
  tree = hooks.renderComponent(component)
  assert.equal(fetchCalls[1], '/dsh-meow-notify/history?limit=20&offset=20&type=tool')
  assert.equal(hooks.hookState[9], 2)

  const replySelect = findTreeNode(tree, node => node.type === 'select' && node.props['aria-label'] === 'history.filter.reply')
  assert.ok(replySelect)
  replySelect.props.onChange({ target: { value: 'no-reply' } })
  assert.equal(hooks.hookState[5], 'no-reply')
  assert.equal(hooks.hookState[9], 1)
  tree = hooks.renderComponent(component)
  hooks.runEffects()
  await flush()
  tree = hooks.renderComponent(component)
  assert.equal(fetchCalls[2], '/dsh-meow-notify/history?limit=20&offset=0&type=tool&reply=no-reply')
})

test('debounced search from page 2 applies once and returns to page 1 with q', async () => {
  const fetchCalls = []
  const fetchMock = async (url) => {
    fetchCalls.push(url)
    const offset = Number(new URL(url, 'http://localhost').searchParams.get('offset'))
    return {
      ok: true,
      status: 200,
      async json() {
        return { ok: true, total: 45, limit: 20, offset, hasMore: false, entries: [makeEntry('search-' + offset)] }
      },
    }
  }
  const loaded = loadClient({ fetch: fetchMock })
  const hooks = createReactHooks([[makeEntry('e-20')], 45, false, '', '', '', '', '', 'e-20', 2])
  const component = createHistoryHarness(loaded, hooks.React)
  let tree = hooks.renderComponent(component)
  const search = findTreeNode(tree, node => node.type === 'input' && node.props.type === 'search')
  assert.ok(search)
  search.props.onChange({ target: { value: 'needle' } })
  tree = hooks.renderComponent(component)
  hooks.runEffects()
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal(hooks.hookState[7], 'needle')
  assert.equal(hooks.hookState[9], 1)
  assert.equal(hooks.hookState[8], null)
  tree = hooks.renderComponent(component)
  hooks.runEffects()
  await flush()
  tree = hooks.renderComponent(component)
  assert.deepEqual(fetchCalls, ['/dsh-meow-notify/history?limit=20&offset=0&q=needle'])
  assert.equal(hooks.hookState[6], 'needle')
})

test('reset clears active filters/search, returns to page 1, and requests the unfiltered first page', async () => {
  const fetchCalls = []
  const fetchMock = async (url) => {
    fetchCalls.push(url)
    return {
      ok: true,
      status: 200,
      async json() {
        return { ok: true, total: 45, limit: 20, offset: 0, hasMore: false, entries: [makeEntry('page1')] }
      },
    }
  }
  const loaded = loadClient({ fetch: fetchMock })
  const hooks = createReactHooks([[
    makeEntry('e20'),
  ], 45, false, '', 'tool', 'no-reply', 'keyword', 'keyword', 'entry-1', 2])
  const component = createHistoryHarness(loaded, hooks.React)
  let tree = hooks.renderComponent(component)
  const reset = findTreeNode(tree, node => node.type === 'button' && node.children === 'history.reset')
  assert.ok(reset)
  reset.props.onClick()
  assert.equal(hooks.hookState[4], '')
  assert.equal(hooks.hookState[5], '')
  assert.equal(hooks.hookState[6], '')
  assert.equal(hooks.hookState[7], '')
  assert.equal(hooks.hookState[8], null)
  assert.equal(hooks.hookState[9], 1)
  tree = hooks.renderComponent(component)
  hooks.runEffects()
  await flush()
  tree = hooks.renderComponent(component)
  assert.deepEqual(fetchCalls, ['/dsh-meow-notify/history?limit=20&offset=0'])
})

test('reset with an unapplied search on page 1 does not fetch, while on page 2 it returns to page 1', async () => {
  const fetchCalls = []
  const fetchMock = async (url) => {
    fetchCalls.push(url)
    return {
      ok: true,
      status: 200,
      async json() {
        return { ok: true, total: 45, limit: 20, offset: 0, hasMore: false, entries: [makeEntry('p1')] }
      },
    }
  }
  const loaded = loadClient({ fetch: fetchMock })
  const pageOneHooks = createReactHooks([[makeEntry('p1')], 45, false, '', '', '', 'abc', '', null, 1])
  const pageOne = createHistoryHarness(loaded, pageOneHooks.React)
  let tree = pageOneHooks.renderComponent(pageOne)
  findTreeNode(tree, node => node.type === 'button' && node.children === 'history.reset').props.onClick()
  tree = pageOneHooks.renderComponent(pageOne)
  pageOneHooks.runEffects()
  await flush()
  assert.equal(pageOneHooks.hookState[6], '')
  assert.equal(pageOneHooks.hookState[9], 1)
  assert.equal(fetchCalls.length, 0)

  const pageTwoHooks = createReactHooks([[makeEntry('p2')], 45, false, '', '', '', 'abc', '', null, 2])
  const pageTwo = createHistoryHarness(loaded, pageTwoHooks.React)
  tree = pageTwoHooks.renderComponent(pageTwo)
  findTreeNode(tree, node => node.type === 'button' && node.children === 'history.reset').props.onClick()
  assert.equal(pageTwoHooks.hookState[6], '')
  assert.equal(pageTwoHooks.hookState[9], 1)
  tree = pageTwoHooks.renderComponent(pageTwo)
  pageTwoHooks.runEffects()
  await flush()
  tree = pageTwoHooks.renderComponent(pageTwo)
  assert.deepEqual(fetchCalls, ['/dsh-meow-notify/history?limit=20&offset=0'])
})

test('refresh keeps the current page and its active filters', async () => {
  const fetchCalls = []
  const fetchMock = async (url) => {
    fetchCalls.push(url)
    return {
      ok: true,
      status: 200,
      async json() {
        return { ok: true, total: 45, limit: 20, offset: 20, hasMore: false, entries: [makeEntry('e2')] }
      },
    }
  }
  const loaded = loadClient({ fetch: fetchMock })
  const hooks = createReactHooks([[makeEntry('e2')], 45, false, '', 'tool', '', '', '', null, 2])
  const component = createHistoryHarness(loaded, hooks.React)
  const tree = hooks.renderComponent(component)
  const refresh = findTreeNode(tree, node => node.type === 'button' && node.children === 'history.refresh')
  refresh.props.onClick()
  await flush()
  const after = hooks.renderComponent(component)
  assert.deepEqual(fetchCalls, ['/dsh-meow-notify/history?limit=20&offset=20&type=tool'])
  assert.equal(hooks.hookState[9], 2)
  assert.ok(getPager(after))
})

test('a page that becomes out of range after data shrinks is clamped to the last page and refetched', async () => {
  const fetchCalls = []
  const fetchMock = async (url) => {
    fetchCalls.push(url)
    const offset = Number(new URL(url, 'http://localhost').searchParams.get('offset'))
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          ok: true,
          total: 25,
          limit: 20,
          offset,
          hasMore: offset === 20,
          entries: offset === 20 ? [makeEntry('last')] : [],
        }
      },
    }
  }
  const loaded = loadClient({ fetch: fetchMock })
  const hooks = createReactHooks([[makeEntry('e20')], 45, false, '', '', '', '', '', null, 2])
  const component = createHistoryHarness(loaded, hooks.React)
  let tree = hooks.renderComponent(component)
  pagerButton(getPager(tree), '3').props.onClick()
  tree = hooks.renderComponent(component)
  assert.equal(hooks.hookState[9], 3)
  hooks.runEffects()
  await flush()
  assert.equal(fetchCalls[0], '/dsh-meow-notify/history?limit=20&offset=40')
  assert.equal(hooks.hookState[9], 2)
  tree = hooks.renderComponent(component)
  hooks.runEffects()
  await flush()
  tree = hooks.renderComponent(component)
  assert.deepEqual(fetchCalls, [
    '/dsh-meow-notify/history?limit=20&offset=40',
    '/dsh-meow-notify/history?limit=20&offset=20',
  ])
  assert.equal(hooks.hookState[9], 2)
  assert.equal(hooks.hookState[1], 25)
  assert.deepEqual(hooks.hookState[0].map(entry => entry.id), ['last'])
  assert.equal(currentPageButton(getPager(tree)).children, '2')
})

test('history times follow the active DSH locale snapshot rather than navigator.language', () => {
  const loaded = loadClient() // navigator.language is zh-CN
  const hooks = createReactHooks([[
    {
      id: 'entry-time', taskId: 'task-time', kind: 'tool', title: 'T', message: 'M',
      replyEnabled: false, expectReply: false, sentAt: Date.UTC(2025, 0, 2, 3, 4, 5), status: 'sent',
    },
  ], 1, false, '', '', '', '', '', null, 1])
  const component = createHistoryHarness(loaded, hooks.React, {
    getSnapshot() { return { active: 'en-US', locales: [], revision: 0 } },
  })
  const tree = hooks.renderComponent(component)
  const text = JSON.stringify(tree)
  const ms = Date.UTC(2025, 0, 2, 3, 4, 5)
  const expected = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(ms))
  assert.ok(text.includes(expected), `expected en-US formatted time: ${expected}`)
  assert.equal(text.includes('2025年'), false)
})
