import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function createElement(type, props, ...children) {
  return { type, props: props || {}, children: children.length <= 1 ? children[0] : children }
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

function createLayoutReact(seed) {
  const states = seed.slice()
  const refs = []
  const layoutEffectSlots = []
  let stateIndex = 0
  let refIndex = 0
  let layoutIndex = 0
  let pendingLayoutEffects = []

  const React = {
    Fragment: 'Fragment',
    createElement,
    useState(value) {
      const index = stateIndex++
      if (!(index in states)) states[index] = typeof value === 'function' ? value() : value
      return [states[index], next => {
        states[index] = typeof next === 'function' ? next(states[index]) : next
      }]
    },
    useEffect() {},
    useLayoutEffect(fn) {
      const index = layoutIndex++
      if (!(index in layoutEffectSlots)) layoutEffectSlots[index] = { cleanup: undefined }
      pendingLayoutEffects.push({ index, fn })
    },
    useCallback(fn) { return fn },
    useRef(value) {
      const index = refIndex++
      if (!(index in refs)) refs[index] = { current: value }
      return refs[index]
    },
  }

  function render(component) {
    stateIndex = 0
    refIndex = 0
    layoutIndex = 0
    pendingLayoutEffects = []
    return component({ t: key => key })
  }

  function runLayoutEffects() {
    for (const slot of layoutEffectSlots) {
      if (typeof slot.cleanup === 'function') slot.cleanup()
      slot.cleanup = undefined
    }
    const pending = pendingLayoutEffects
    pendingLayoutEffects = []
    for (const entry of pending) {
      const cleanup = entry.fn()
      if (typeof cleanup === 'function') layoutEffectSlots[entry.index].cleanup = cleanup
    }
  }

  return { React, states, render, runLayoutEffects, get layoutEffectSlots() { return layoutEffectSlots } }
}

test('the embedded history tab is fitted to the scrolling settings viewport and releases that height when left', () => {
  let loaded
  const observed = []
  const disconnected = []
  const resizeListeners = new Set()
  class ResizeObserverMock {
    constructor(callback) { this.callback = callback }
    observe(element) { observed.push({ element, callback: this.callback }) }
    disconnect() { disconnected.push(this) }
  }
  const styleByElement = new WeakMap()
  const navigation = {
    clientHeight: 0,
    parentElement: null,
  }
  styleByElement.set(navigation, { overflowY: 'visible', paddingTop: '0px', paddingBottom: '0px' })
  const viewport = {
    clientHeight: 746,
    parentElement: null,
  }
  styleByElement.set(viewport, { overflowY: 'auto', paddingTop: '0px', paddingBottom: '24px' })
  navigation.parentElement = viewport
  const rootElement = {
    parentElement: navigation,
    style: { height: '', removeProperty(name) { delete this[name] } },
  }
  const window = {
    __ModuleLoader__: { load(definition) { loaded = definition } },
    getComputedStyle(element) {
      return styleByElement.get(element) || { overflowY: 'visible', paddingTop: '0px', paddingBottom: '0px' }
    },
    addEventListener(type, listener) {
      if (type === 'resize') resizeListeners.add(listener)
    },
    removeEventListener(type, listener) {
      if (type === 'resize') resizeListeners.delete(listener)
    },
  }
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8'), {
    window,
    ResizeObserver: ResizeObserverMock,
    navigator: { language: 'zh-CN' },
    console,
    URLSearchParams,
    setTimeout,
    clearTimeout,
  })
  const initialView = {
    enabled: true,
    remoteDecisions: false,
    suppressWhenFocused: true,
    replyPolicy: { approval: true, question: true, completion: false, goal: false, tool: false },
    excludedWorkspaces: [],
    nickname: 'Nick',
    hasApiKey: true,
  }
  const seed = [
    initialView, false, '', true, false, { ...initialView.replyPolicy }, 'Nick', '',
    null, null, false, true, 'settings', [], false,
  ]
  const hooks = createLayoutReact(seed)
  const plugin = loaded.factory(() => hooks.React)
  const Settings = plugin.__test.MeowSettings

  let tree = hooks.render(Settings)
  let section = findTreeNode(tree, node => node.type === 'section')
  assert.ok(section, 'settings section renders')
  assert.ok(section.props.ref && typeof section.props.ref === 'object', 'settings section owns a layout ref')
  section.props.ref.current = rootElement
  hooks.runLayoutEffects()
  assert.equal(rootElement.style.height, '')

  const historyTab = findTreeNode(tree, node => node.type === 'button' && node.props && node.props.role === 'tab' && node.children === 'history.nav')
  assert.ok(historyTab)
  historyTab.props.onClick()
  tree = hooks.render(Settings)
  assert.equal(hooks.states[12], 'history')
  section = findTreeNode(tree, node => node.type === 'section')
  section.props.ref.current = rootElement
  hooks.runLayoutEffects()

  assert.equal(rootElement.style.height, '722px', 'fits the settings panel content box instead of growing with every row')
  assert.equal(observed.length, 1)
  assert.equal(observed[0].element, viewport)
  viewport.clientHeight = 600
  observed[0].callback()
  assert.equal(rootElement.style.height, '576px', 'follows viewport changes that resize the settings panel')

  const settingsTab = findTreeNode(tree, node => node.type === 'button' && node.props && node.props.role === 'tab' && node.children === 'tab.settings')
  settingsTab.props.onClick()
  tree = hooks.render(Settings)
  hooks.runLayoutEffects()
  assert.equal(rootElement.style.height, undefined, 'leaving history removes the fixed height')
  assert.equal(disconnected.length, 1, 'leaving history disconnects the resize observer')
  assert.equal(resizeListeners.size, 0)

  // Exercise choosing history again after cleanup to ensure observers and listeners are not duplicated.
  const historyAgain = findTreeNode(tree, node => node.type === 'button' && node.props && node.props.role === 'tab' && node.children === 'history.nav')
  historyAgain.props.onClick()
  tree = hooks.render(Settings)
  section = findTreeNode(tree, node => node.type === 'section')
  section.props.ref.current = rootElement
  hooks.runLayoutEffects()
  assert.equal(rootElement.style.height, '576px')
  assert.equal(observed.length, 2)
  assert.equal(resizeListeners.size, 1)
})
