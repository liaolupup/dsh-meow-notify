/**
 * Resolve DSH Host helpers at runtime.
 *
 * A third-party bundle cannot rely on bare `@deepseek-ai/*` specifiers
 * resolving from its own directory, so this first tries normal Node
 * resolution and then the installed DSH's sibling packages under
 * $DSH_INSTALL_DIR. If neither works, the caller falls back to an equivalent
 * raw ToolDefinition and a local user-message factory.
 */

import path from 'node:path'
import { pathToFileURL } from 'node:url'

let cached

async function tryBare(specifier) {
  try {
    return await import(specifier)
  } catch {
    return undefined
  }
}

async function trySibling(installDir, packageName) {
  if (typeof installDir !== 'string' || installDir.length === 0) return undefined
  const packageDir = path.resolve(installDir, '..', packageName)
  const candidates = [
    path.join(packageDir, 'lib', 'index.js'),
  ]
  for (const candidate of candidates) {
    try {
      return await import(pathToFileURL(candidate).href)
    } catch {
      // try the next candidate
    }
  }
  try {
    const manifest = await import(pathToFileURL(path.join(packageDir, 'package.json')).href, {
      with: { type: 'json' },
    })
    const entry = manifest?.default?.exports?.['.']?.default ?? manifest?.default?.main
    if (typeof entry === 'string') {
      return await import(pathToFileURL(path.join(packageDir, entry)).href)
    }
  } catch {
    // not resolvable
  }
  return undefined
}

/**
 * Load the two DSH helpers the plugin uses when available.
 * @param {{env?: object, refresh?: boolean}} [options] - resolution options.
 * @returns {Promise<{defineTool?: Function, createUserMessage?: Function, resolved: {defineTool: boolean, createUserMessage: boolean}}>}
 */
export async function loadDshRuntime({ env = process.env, refresh = false } = {}) {
  if (cached && !refresh) return cached
  const out = {
    defineTool: undefined,
    createUserMessage: undefined,
    resolved: { defineTool: false, createUserMessage: false },
  }

  let tools = await tryBare('@deepseek-ai/dsh-tools')
  if (typeof tools?.defineTool !== 'function') tools = await trySibling(env?.DSH_INSTALL_DIR, 'dsh-tools')
  if (typeof tools?.defineTool === 'function') {
    out.defineTool = tools.defineTool
    out.resolved.defineTool = true
  }

  let llm = await tryBare('@deepseek-ai/dsh-llm')
  if (typeof llm?.createUserMessage !== 'function') llm = await trySibling(env?.DSH_INSTALL_DIR, 'dsh-llm')
  if (typeof llm?.createUserMessage === 'function') {
    out.createUserMessage = llm.createUserMessage
    out.resolved.createUserMessage = true
  }

  cached = out
  return out
}
