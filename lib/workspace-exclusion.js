/**
 * Workspace exclusion shared by all notification delivery paths.
 *
 * The settings page stores workspace ids selected from DSH's workspace list.
 * At send time the host resolves those ids against the live workspace registry:
 * membership (workspace.sessionIds) wins, with the canonical session cwd path
 * as a fallback for sessions without a workspace account entry yet.
 */

export function normalizeWorkspacePath(value) {
  if (typeof value !== 'string') return ''
  const raw = value.trim()
  if (!raw) return ''
  const windows = /^[A-Za-z]:[/\\]/.test(raw) || raw.startsWith('\\\\')
  const normalized = windows ? raw.replace(/\\/g, '/') : raw
  return normalized.replace(/\/+$/, '') || normalized
}

export function normalizeExcludedWorkspaces(value) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  const result = []
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    const id = entry.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    result.push(id)
  }
  return result
}

function workspaceIdOf(workspace) {
  if (!workspace || typeof workspace !== 'object') return ''
  if (typeof workspace.id === 'string' && workspace.id.trim()) return workspace.id.trim()
  if (typeof workspace.workspaceId === 'string' && workspace.workspaceId.trim()) return workspace.workspaceId.trim()
  return ''
}

/**
 * Resolve the directory a live workspace currently uses. DSH 0.4 removed
 * `Workspace.path`; the default environment's main directory replaces it.
 * Older registries that still expose `path` keep working as a fallback.
 */
function workspaceDirectoryOf(workspace, environments) {
  if (!workspace || typeof workspace !== 'object') return ''
  if (environments && typeof environments.mainDirectory === 'function') {
    const environmentId = workspace.defaultEnvironmentId
    if (typeof environmentId === 'string' && environmentId.length > 0) {
      try {
        const directory = environments.mainDirectory(environmentId)
        if (typeof directory === 'string' && directory.length > 0) return directory
      } catch {
        // Fall through to the legacy field when the environment is missing.
      }
    }
  }
  return typeof workspace.path === 'string' ? workspace.path : ''
}

/**
 * Flatten a live registry Workspace into the plain shape the pure helpers read.
 * Workspace getters live on the prototype, so object spread would drop `id`,
 * `sessionIds`, and `defaultEnvironmentId`.
 */
function liveWorkspaceSnapshot(workspace, environments) {
  return {
    id: workspaceIdOf(workspace),
    path: workspaceDirectoryOf(workspace, environments),
    sessionIds: workspace && Array.isArray(workspace.sessionIds) ? workspace.sessionIds : [],
  }
}

/**
 * Mirror the left DSH workspace tree: WorkspaceView has no parent field, so
 * each workspace is nested under the nearest registered ancestor directory.
 */
function workspaceHierarchy(workspaces) {
  const nodes = []
  const seen = new Set()
  for (const workspace of Array.isArray(workspaces) ? workspaces : []) {
    const id = workspaceIdOf(workspace)
    if (!id || seen.has(id)) continue
    seen.add(id)
    nodes.push({ id, path: normalizeWorkspacePath(workspace.path) })
  }
  const pathOwners = new Map()
  for (const node of nodes) {
    if (node.path) pathOwners.set(node.path, node.id)
  }
  const parentById = new Map()
  for (const node of nodes) {
    let parentId
    if (node.path) {
      let ownerPath
      let ownerLength = -1
      for (const candidate of nodes) {
        if (!candidate.path || candidate.path === node.path) continue
        if (candidate.path.length <= ownerLength) continue
        const prefix = candidate.path === '/' ? '/' : candidate.path + '/'
        if (!node.path.startsWith(prefix)) continue
        ownerPath = candidate.path
        ownerLength = candidate.path.length
      }
      if (ownerPath !== undefined) parentId = pathOwners.get(ownerPath)
    }
    parentById.set(node.id, parentId)
  }
  return { nodes, parentById }
}

/**
 * Expand an explicitly excluded workspace to all of its current descendants.
 * New child workspaces registered later inherit the saved ancestor exclusion
 * automatically because this is resolved on every check.
 */
function expandExcludedWorkspaces(excludedWorkspaces, workspaces) {
  const excluded = new Set(normalizeExcludedWorkspaces(excludedWorkspaces))
  if (excluded.size === 0) return excluded
  const { nodes, parentById } = workspaceHierarchy(workspaces)
  for (const node of nodes) {
    if (excluded.has(node.id)) continue
    let parentId = parentById.get(node.id)
    while (parentId !== undefined) {
      if (excluded.has(parentId)) {
        excluded.add(node.id)
        break
      }
      parentId = parentById.get(parentId)
    }
  }
  return excluded
}

/**
 * @param {{sessionId?: string, workspacePath?: string, session?: object, excludedWorkspaces?: string[], workspaces?: object[]}} input
 * @returns {boolean}
 */
export function isSessionInExcludedWorkspace({
  sessionId,
  workspacePath,
  session,
  excludedWorkspaces,
  workspaces,
} = {}) {
  const excluded = expandExcludedWorkspaces(excludedWorkspaces, workspaces)
  if (excluded.size === 0) return false
  const paths = []
  const addPath = (value) => {
    const normalized = normalizeWorkspacePath(value)
    if (normalized && !paths.includes(normalized)) paths.push(normalized)
  }
  addPath(workspacePath)
  if (session && typeof session === 'object') {
    addPath(session.cwd)
    if (session.header && typeof session.header === 'object') addPath(session.header.cwd)
  }
  for (const workspace of Array.isArray(workspaces) ? workspaces : []) {
    if (!workspace || typeof workspace !== 'object') continue
    const id = workspaceIdOf(workspace)
    if (!id || !excluded.has(id)) continue
    if (typeof sessionId === 'string' && sessionId.length > 0
      && Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId)) {
      return true
    }
    const workspacePathValue = normalizeWorkspacePath(workspace.path)
    if (workspacePathValue && paths.includes(workspacePathValue)) return true
  }
  return false
}

/**
 * Build a live resolver over DSH's workspaceRegistry service.
 * @param {{ctx?: object}} [deps]
 * @returns {(input: {sessionId?: string, workspacePath?: string, session?: object, excludedWorkspaces?: string[]}) => boolean}
 */
export function createWorkspaceExcluder({ ctx } = {}) {
  return function isExcluded(input = {}) {
    const excluded = normalizeExcludedWorkspaces(input.excludedWorkspaces)
    if (excluded.length === 0) return false
    let workspaces = []
    try {
      const registry = ctx && typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : undefined
      if (registry && typeof registry.list === 'function') {
        const environments = registry.environments
        workspaces = registry.list().map((workspace) => liveWorkspaceSnapshot(workspace, environments))
      }
    } catch {
      workspaces = []
    }
    return isSessionInExcludedWorkspace({ ...input, excludedWorkspaces: excluded, workspaces })
  }
}
