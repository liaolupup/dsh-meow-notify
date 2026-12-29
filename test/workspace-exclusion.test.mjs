import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createWorkspaceExcluder,
  isSessionInExcludedWorkspace,
  normalizeExcludedWorkspaces,
  normalizeWorkspacePath,
} from '../lib/workspace-exclusion.js'

test('workspace exclusion normalizers trim ids, dedupe, and canonicalize trailing slashes and backslashes', () => {
  assert.deepEqual(normalizeExcludedWorkspaces(null), [])
  assert.deepEqual(normalizeExcludedWorkspaces([' ws1 ', 'ws1', '', 7, 'ws2']), ['ws1', 'ws2'])
  assert.equal(normalizeWorkspacePath('/Users/me/project/'), '/Users/me/project')
  assert.equal(normalizeWorkspacePath('C:\\work\\proj\\'), 'C:/work/proj')
  assert.equal(normalizeWorkspacePath(''), '')
})

test('session exclusion matches workspace ids by live membership first and by normalized cwd path fallback', () => {
  const workspaces = [
    { id: 'ws1', path: '/Users/me/project', sessionIds: ['s1'] },
    { id: 'ws2', path: '/Users/me/qa', sessionIds: [] },
    { id: 'ws3', path: '/Users/me/plan', sessionIds: ['s3'] },
  ]
  assert.equal(isSessionInExcludedWorkspace({ sessionId: 's1', workspacePath: '/Users/me/project', excludedWorkspaces: ['ws1'], workspaces }), true)
  assert.equal(isSessionInExcludedWorkspace({ sessionId: 's1', workspacePath: '/other', excludedWorkspaces: ['ws1'], workspaces }), true, 'membership wins over cwd')
  assert.equal(isSessionInExcludedWorkspace({ sessionId: 's2', workspacePath: '/Users/me/qa/', excludedWorkspaces: ['ws2'], workspaces }), true, 'path fallback')
  assert.equal(isSessionInExcludedWorkspace({ sessionId: 's2', session: { header: { cwd: '/Users/me/qa' } }, excludedWorkspaces: ['ws2'], workspaces }), true, 'session header cwd fallback')
  assert.equal(isSessionInExcludedWorkspace({ sessionId: 's3', workspacePath: '/Users/me/plan/deep', excludedWorkspaces: ['ws3'], workspaces }), true, 'membership covers descendant cwd')
  assert.equal(isSessionInExcludedWorkspace({ sessionId: 's1', workspacePath: '/Users/me/project', excludedWorkspaces: ['ws2'], workspaces }), false)
  assert.equal(isSessionInExcludedWorkspace({ sessionId: 's1', workspacePath: '/Users/me/project', excludedWorkspaces: [], workspaces }), false)
  assert.equal(isSessionInExcludedWorkspace({ sessionId: 's1', excludedWorkspaces: ['ws1'] }), false, 'without a workspace registry there is nothing to resolve')
})

test('createWorkspaceExcluder resolves the live host registry and tolerates missing or failing services', () => {
  let listCalls = 0
  const ctx = {
    get(name) {
      if (name !== 'workspaceRegistry') return undefined
      return {
        list() {
          listCalls++
          return [{ id: 'ws1', path: '/Users/me/project', sessionIds: ['s1'] }]
        },
      }
    },
  }
  const isExcluded = createWorkspaceExcluder({ ctx })
  assert.equal(isExcluded({ sessionId: 's1', excludedWorkspaces: ['ws1'] }), true)
  assert.equal(isExcluded({ sessionId: 's1', workspacePath: '/Users/me/project', excludedWorkspaces: ['ws1'] }), true)
  assert.equal(isExcluded({ sessionId: 's2', workspacePath: '/Users/me/other', excludedWorkspaces: ['ws1'] }), false)
  assert.equal(isExcluded({ sessionId: 's1', excludedWorkspaces: [] }), false)
  assert.equal(listCalls, 3, 'empty exclusions short-circuit without listing')

  const missing = createWorkspaceExcluder()
  assert.equal(missing({ sessionId: 's1', excludedWorkspaces: ['ws1'] }), false)
  const throwing = createWorkspaceExcluder({
    ctx: { get() { return { list() { throw new Error('registry unavailable') } } } },
  })
  assert.equal(throwing({ sessionId: 's1', excludedWorkspaces: ['ws1'] }), false)
})

test('createWorkspaceExcluder reads the main directory from the 0.4 workspace environment', () => {
  class FakeWorkspace {
    constructor(id, sessionIds, defaultEnvironmentId) {
      this._id = id
      this._sessionIds = sessionIds
      this._defaultEnvironmentId = defaultEnvironmentId
    }
    get id() { return this._id }
    get sessionIds() { return this._sessionIds }
    get defaultEnvironmentId() { return this._defaultEnvironmentId }
  }
  const directories = {
    envRoot: '/Users/me/project',
    envChild: '/Users/me/project/web',
    envOther: '/Users/me/other',
  }
  let listCalls = 0
  const ctx = {
    get(name) {
      if (name !== 'workspaceRegistry') return undefined
      return {
        list() {
          listCalls++
          return [
            new FakeWorkspace('root', [], 'envRoot'),
            new FakeWorkspace('child', ['s-child'], 'envChild'),
            new FakeWorkspace('other', [], 'envOther'),
          ]
        },
        environments: { mainDirectory: (id) => directories[id] },
      }
    },
  }
  const isExcluded = createWorkspaceExcluder({ ctx })
  assert.equal(isExcluded({ sessionId: 's-child', excludedWorkspaces: ['root'] }), true, 'a child environment still inherits its parent exclusion')
  assert.equal(isExcluded({ sessionId: 's-unknown', workspacePath: '/Users/me/project/web', excludedWorkspaces: ['root'] }), true, 'cwd fallback uses the environment main directory')
  assert.equal(isExcluded({ sessionId: 's-unknown', workspacePath: '/Users/me/other', excludedWorkspaces: ['other'] }), true, 'direct exclusion matches the environment main directory')
  assert.equal(isExcluded({ sessionId: 's-unknown', workspacePath: '/Users/me/other', excludedWorkspaces: ['root'] }), false)
  assert.ok(listCalls >= 4)
})

test('excluding a parent workspace covers its nearest-path descendants without catching sibling paths', () => {
  const workspaces = [
    { id: 'root', path: '/Users/me/project/', sessionIds: ['s-root'] },
    { id: 'web', path: '/Users/me/project/web', sessionIds: ['s-web'] },
    { id: 'client', path: '/Users/me/project/web/client', sessionIds: ['s-client'] },
    { id: 'other', path: '/Users/me/other', sessionIds: ['s-other'] },
    { id: 'sibling', path: '/Users/me/project-archive', sessionIds: ['s-sibling'] },
  ]
  assert.equal(isSessionInExcludedWorkspace({ sessionId: 's-web', excludedWorkspaces: ['root'], workspaces }), true, 'ancestor exclusion expands to the child workspace id')
  assert.equal(isSessionInExcludedWorkspace({ sessionId: 's-client', excludedWorkspaces: ['web'], workspaces }), true, 'direct parent exclusion covers a deeper descendant')
  assert.equal(isSessionInExcludedWorkspace({ sessionId: 's-new', workspacePath: '/Users/me/project/web/client', excludedWorkspaces: ['root'], workspaces }), true, 'canonical cwd fallback matches the expanded descendant workspace')
  assert.equal(isSessionInExcludedWorkspace({ sessionId: 's-other', excludedWorkspaces: ['root'], workspaces }), false)
  assert.equal(isSessionInExcludedWorkspace({ sessionId: 's-sibling', excludedWorkspaces: ['root'], workspaces }), false, 'similar path prefixes are not descendants')
  assert.equal(isSessionInExcludedWorkspace({ sessionId: 's-root', excludedWorkspaces: ['web'], workspaces }), false, 'excluding a child does not exclude its parent')
  assert.equal(isSessionInExcludedWorkspace({ sessionId: 's-web', excludedWorkspaces: ['client'], workspaces }), false, 'excluding a grandchild does not exclude its ancestors')

  const canonicalIds = [
    { workspaceId: 'root', path: '/Users/me/project', sessionIds: [] },
    { workspaceId: 'later', path: '/Users/me/project/later', sessionIds: ['s-later'] },
  ]
  assert.equal(isSessionInExcludedWorkspace({ sessionId: 's-later', excludedWorkspaces: ['root'], workspaces: canonicalIds }), true, 'later-registered child workspaces inherit an existing parent exclusion')
  assert.equal(isSessionInExcludedWorkspace({ sessionId: 's-later', workspacePath: 'C:\\work\\project\\later', excludedWorkspaces: ['win-root'], workspaces: [
    { workspaceId: 'win-root', path: 'C:\\work\\project\\', sessionIds: [] },
    { workspaceId: 'win-later', path: 'C:\\work\\project\\later', sessionIds: [] },
  ] }), true, 'Windows separators normalize for hierarchy and path fallback')
  assert.equal(normalizeWorkspacePath('/tmp/a\\b'), '/tmp/a\\b', 'POSIX backslashes are filename characters')
  assert.equal(isSessionInExcludedWorkspace({ sessionId: 's-weird', excludedWorkspaces: ['a'], workspaces: [
    { id: 'a', path: '/tmp/a', sessionIds: [] },
    { id: 'weird', path: '/tmp/a\\b', sessionIds: ['s-weird'] },
  ] }), false, 'a POSIX sibling containing a backslash is not a child directory')
})
