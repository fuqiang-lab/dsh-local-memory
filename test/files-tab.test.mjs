/**
 * A headless render of the settings page's files tab.
 *
 * The page is a browser module, so this drives it through a miniature React and
 * a stubbed `fetch` that forwards to the real Host handlers. It proves the
 * workspace picker opens on the active Session's workspace (the project whose
 * path matches the main-view Session's working directory) instead of the
 * alphabetically first project, that it falls back to the first project when no
 * Session is current, and that a manual pick stays picked.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { fixtureDir, recycleFixture } from './recycle-fixture.mjs'
import { writeProject } from '../src/archive.js'
import { resolveConfig } from '../src/config.js'
import { archivePaths, ensureLayout } from '../src/paths.js'
import { createHostApi } from '../src/settings-api.js'

const NOW = new Date('2026-12-14T09:00:00+08:00')
const quiet = { info: () => {}, warn: () => {} }

/** The smallest React that can run one component: hooks per instance, effects between renders. */
function createMiniReact() {
  let current
  const React = {
    createElement: () => ({}),
    useState(initial) {
      const instance = current
      const index = instance.cursor
      instance.cursor += 1
      if (instance.hooks.length <= index) {
        instance.hooks[index] = typeof initial === 'function' ? initial() : initial
      }
      const set = value => {
        const next = typeof value === 'function' ? value(instance.hooks[index]) : value
        instance.hooks[index] = next
        instance.dirty = true
      }
      return [instance.hooks[index], set]
    },
    useEffect(run, deps) {
      const instance = current
      const index = instance.cursor
      instance.cursor += 1
      const previous = instance.deps[index]
      const changed = previous === undefined
        || !Array.isArray(deps)
        || deps.length !== previous.length
        || deps.some((dep, at) => dep !== previous[at])
      instance.deps[index] = deps
      if (changed) instance.pending.push(run)
    },
    useRef(initial) {
      const instance = current
      const index = instance.cursor
      instance.cursor += 1
      if (instance.hooks.length <= index) instance.hooks[index] = { current: initial }
      return instance.hooks[index]
    },
  }

  const mount = (component, props) => {
    const instance = { hooks: [], deps: [], pending: [], cursor: 0, dirty: false }
    const render = () => {
      current = instance
      instance.cursor = 0
      const tree = component(props)
      current = undefined
      return tree
    }
    let tree = render()
    const flush = () => {
      let passes = 0
      for (;;) {
        while (instance.pending.length > 0) instance.pending.shift()()
        if (!instance.dirty || passes > 20) break
        instance.dirty = false
        passes += 1
        tree = render()
      }
      return tree
    }
    const settle = async ({ maxMs = 2000, tickMs = 10 } = {}) => {
      const deadline = Date.now() + maxMs
      let stable = 0
      while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, tickMs))
        const active = instance.dirty || instance.pending.length > 0
        tree = flush()
        stable = active ? 0 : stable + 1
        if (stable >= 3) break
      }
      return tree
    }
    return { settle, flush, get tree() { return tree }, props }
  }

  return { React, mount }
}

/** Every element in a rendered tree, depth first. */
function elements(tree, found = []) {
  if (Array.isArray(tree)) {
    for (const item of tree) elements(item, found)
    return found
  }
  if (tree === null || typeof tree !== 'object') return found
  if (tree.t !== undefined) found.push(tree)
  if (tree.p !== undefined) elements(tree.p.children, found)
  return found
}

/** Every string anywhere in a rendered tree, including `Chips` rows. */
function strings(node, found = []) {
  if (typeof node === 'string') {
    found.push(node)
    return found
  }
  if (Array.isArray(node)) {
    for (const item of node) strings(item, found)
    return found
  }
  if (node === null || typeof node !== 'object') return found
  for (const value of Object.values(node)) strings(value, found)
  return found
}

function respond(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    async text() {
      return JSON.stringify(body)
    },
  }
}

/**
 * Two workspaces whose title order is the reverse of their activity order: the
 * active Session works in `zeta`, so a first-project default would show `alpha`.
 */
function fixture() {
  const home = fixtureDir('dsh-mem-files-')
  const roots = { alpha: path.join(home, 'alpha'), zeta: path.join(home, 'zeta') }
  for (const [title, root] of Object.entries(roots)) {
    fs.mkdirSync(root, { recursive: true })
    const paths = archivePaths(root)
    ensureLayout(paths, { gitMode: 'export' })
    writeProject(paths, { body: `## 项目\n- ${title} 的记忆。`, asOf: '2026-12-13', generator: 'test/0.4.1', now: NOW })
  }
  const config = { ...resolveConfig({ globalMemoryPath: path.join(home, 'global-memory.db') }).config }
  const ctx = {
    get: name => (name === 'workspaceRegistry'
      ? {
          list: () => [
            { id: 'ws-alpha', defaultEnvironmentId: 'env-alpha', title: 'Alpha' },
            { id: 'ws-zeta', defaultEnvironmentId: 'env-zeta', title: 'Zeta' },
          ],
          environments: {
            mainDirectory: id => {
              if (id === 'env-alpha') return roots.alpha
              if (id === 'env-zeta') return roots.zeta
              throw new Error('unknown environment')
            },
          },
        }
      : undefined),
  }
  const handlers = createHostApi({ ctx, config, entry: undefined, logger: quiet })
  const ROUTE = '/plugin/dsh-local-memory/token'
  const restore = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const parsed = new URL(url, 'http://127.0.0.1')
    if (parsed.pathname === '/plugin/dsh-local-memory/endpoint') return respond(200, { path: ROUTE })
    const run = handlers.get(parsed.searchParams.get('method'))
    if (run === undefined) return respond(404, {})
    try {
      return respond(200, await run(init.body === undefined ? {} : JSON.parse(init.body)))
    } catch (error) {
      return respond(500, { problem: String(error?.message ?? error) })
    }
  }
  return {
    roots,
    cleanup: () => {
      globalThis.fetch = restore
      recycleFixture('dsh-mem-files-', home)
    },
  }
}

/** A Session list snapshot shaped like the Client's, with one main-view Session. */
function sessionList(cwd, phase = 'ready') {
  return {
    phase,
    ids: ['session-1'],
    byId: { 'session-1': { id: 'session-1', cwd, retainedBy: { mainView: 1 } } },
    projectionsBySession: {},
  }
}

let sharedClient

async function loadClient() {
  if (sharedClient !== undefined) return sharedClient
  const { React, mount } = createMiniReact()
  let loaded
  globalThis.window = { __ModuleLoader__: { load(entry) { loaded = entry } } }
  await import('../client.js')
  const plugin = loaded.factory(specifier => {
    if (specifier === 'react') return React
    if (specifier === 'react/jsx-runtime') {
      return { jsx: (type, props) => ({ t: type, p: props }), jsxs: (type, props) => ({ t: type, p: props }) }
    }
    throw new Error(`unexpected require ${specifier}`)
  })
  const dictionaries = []
  let section
  plugin.apply({
    effect: run => () => run()?.(),
    locale: {
      register(ns, copy) {
        dictionaries.push(copy)
        return () => {}
      },
      bind: () => key => key,
      getSnapshot: () => ({ active: 'zh-CN' }),
    },
    slots: {
      inject: (name, register) => register(),
      register: (options, component) => {
        if (options.name === 'settings.section') section = component
        return () => {}
      },
    },
  })
  delete globalThis.window
  sharedClient = { React, mount, section, copy: dictionaries[0].zh }
  return sharedClient
}

/** Mount the section, then the files tab it renders, with `useSessions` as supplied. */
async function mountFilesTab(client, useSessions) {
  const shell = client.mount(client.section, { locale: undefined, useSessions })
  const shellTree = shell.flush()
  const tab = elements(shellTree).find(element => typeof element.t === 'function' && element.t.name === 'FilesTab')
  assert.notEqual(tab, undefined, 'the files tab is the default tab')
  const view = client.mount(tab.t, tab.p)
  const tree = await view.settle()
  const picker = elements(tree).find(element => element.t === 'select' && element.p?.className === 'dlm-select')
  assert.notEqual(picker, undefined, 'the workspace picker is rendered')
  return { view, picker }
}

test('the workspace picker opens on the active Session workspace', async () => {
  const project = fixture()
  const client = await loadClient()
  try {
    const { picker } = await mountFilesTab(client, selector => selector(sessionList(project.roots.zeta)))
    assert.equal(picker.p.value, project.roots.zeta)
    assert.deepEqual(picker.p.children.map(option => option.p.value), [project.roots.alpha, project.roots.zeta])
  } finally {
    project.cleanup()
  }
})

test('a blank or unknown Session keeps the first project', async () => {
  const project = fixture()
  const client = await loadClient()
  try {
    // No sessions service in this composition: the page cannot follow a Session.
    const withoutSessions = await mountFilesTab(client, undefined)
    assert.equal(withoutSessions.picker.p.value, project.roots.alpha)

    // A current Session outside every registered workspace falls back too.
    const elsewhere = await mountFilesTab(client, selector => selector(sessionList(path.join(os.tmpdir(), 'not-registered'))))
    assert.equal(elsewhere.picker.p.value, project.roots.alpha)
  } finally {
    project.cleanup()
  }
})

test('a manual pick stays picked while the Session list moves on', async () => {
  const project = fixture()
  const client = await loadClient()
  try {
    const session = { snapshot: sessionList(project.roots.zeta) }
    const { view, picker } = await mountFilesTab(client, selector => selector(session.snapshot))
    assert.equal(picker.p.value, project.roots.zeta)

    picker.p.onChange({ currentTarget: { value: project.roots.alpha } })
    let tree = await view.settle()
    let chosen = elements(tree).find(element => element.t === 'select' && element.p?.className === 'dlm-select')
    assert.equal(chosen.p.value, project.roots.alpha)
    // The listing follows the pick, not the Session.
    assert.equal(strings(tree).some(text => text.includes(path.join(project.roots.alpha, '.agents', 'memory'))), true)

    // The Session list moves on (another Session, another re-render): the pick holds.
    session.snapshot = sessionList(project.roots.zeta)
    const refresh = elements(tree).find(element => element.t === 'button' && element.p?.children === client.copy.refresh)
    assert.notEqual(refresh, undefined)
    refresh.p.onClick()
    tree = await view.settle()
    chosen = elements(tree).find(element => element.t === 'select' && element.p?.className === 'dlm-select')
    assert.equal(chosen.p.value, project.roots.alpha)
  } finally {
    project.cleanup()
  }
})
