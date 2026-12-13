/**
 * Resolve a DSH package from the running installation.
 *
 * A bundle cannot declare a dependency on the harness that hosts it, so the
 * one helper it needs (`defineTool`) is resolved from an installation anchor at
 * load time. Every anchor is tried; failure is reported, not fatal.
 */

import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

function installAnchors() {
  const anchors = []
  if (process.env.DSH_INSTALL_DIR) anchors.push(process.env.DSH_INSTALL_DIR)
  if (process.env.DSH_NODE_EXECUTABLE) {
    const executable = process.env.DSH_NODE_EXECUTABLE
    anchors.push(join(dirname(executable), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
  }
  if (process.resourcesPath) {
    anchors.push(join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
    anchors.push(join(process.resourcesPath, 'app', 'node_modules', '@deepseek-ai', 'dsh'))
  }
  if (process.execPath) {
    const executableDir = dirname(process.execPath)
    anchors.push(join(executableDir, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
    anchors.push(join(executableDir, '..', 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
  }
  return [...new Set(anchors.filter(anchor => typeof anchor === 'string' && anchor.length > 0))]
}

/** Import one of DSH's own packages from the running installation. */
export async function importFromInstall(specifier) {
  const errors = []
  for (const anchor of installAnchors()) {
    try {
      const resolveFromDsh = createRequire(join(anchor, 'package.json'))
      return await import(pathToFileURL(resolveFromDsh.resolve(specifier)).href)
    } catch (error) {
      errors.push(`${anchor}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  throw new Error(`could not resolve ${specifier}; anchors: ${errors.join(' | ') || 'none'}`)
}
