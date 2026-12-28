/**
 * A headless render of the settings page's global tab.
 *
 * The page is a browser module, so this drives it through a miniature React:
 * `useState`/`useEffect`/`useRef` with a re-render pass, and a stubbed `fetch`
 * that forwards to the real Host handlers. It proves the tab shows the stored
 * database, that the injection switch and the character limits are wired to
 * `saveGlobalMemory`, and that a rebuild goes through the Host.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { fixtureDir, recycleFixture } from './recycle-fixture.mjs'
import { writeProject } from '../src/archive.js'
import { resolveConfig } from '../src/config.js'
import { createGlobalStore } from '../src/global-store.js'
import { archivePaths, ensureLayout } from '../src/paths.js'
import { createHostApi } from '../src/settings-api.js'

const NOW = new Date('2026-12-13T12:00:00+08:00')
const quiet = { info: () => {}, warn: () => {} }

/**
 * The smallest React that can run one component: hooks per instance, a dirty
 * flag for `setState`, and effect flushing between renders.
 */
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
    const settle = async ({ maxMs = 200, tickMs = 10, minMs = 0 } = {}) => {
      const start = Date.now()
      const deadline = start + maxMs
      let stable = 0
      while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, tickMs))
        const active = instance.dirty || instance.pending.length > 0
        tree = flush()
        stable = active ? 0 : stable + 1
        if (stable >= 3 && Date.now() - start >= minMs) break
      }
      return tree
    }
    return { react: React, settle, flush, get tree() { return tree }, props }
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

function byText(tree, text) {
  return elements(tree).find(element => element.t === 'button' && element.p?.children === text)
}

function fixture() {
  const root = fixtureDir('dsh-mem-tab-')
  const paths = archivePaths(root)
  ensureLayout(paths, { gitMode: 'export' })
  writeProject(paths, { body: '## 项目\n- 设置页全局记忆测试。', asOf: '2026-12-12', generator: 'test/0.4.0', now: NOW })
  const db = path.join(root, 'global-memory.db')
  const config = { ...resolveConfig({ globalMemoryPath: db }).config }
  const store = createGlobalStore({ path: db, logger: quiet })
  const edits = []
  const entry = { options: { id: 'memory-local', name: 'dsh-local-memory' } }
  const ctx = {
    get: name => {
      if (name === 'workspaceRegistry') {
        return {
          list: () => [{ id: 'ws-tab', title: 'tab-project', defaultEnvironmentId: 'env-tab' }],
          environments: {
            mainDirectory: id => {
              if (id !== 'env-tab') throw new Error('unknown environment')
              return root
            },
          },
        }
      }
      if (name === 'configEditor') {
        return {
          entries: () => [entry],
          edit: async (target, change) => {
            edits.push(change({ ...config }))
          },
        }
      }
      return undefined
    },
  }
  const handlers = createHostApi({ ctx, config, entry, logger: quiet, store })
  // The page talks to its Host half over one loopback route; answer it in-process.
  const ROUTE = '/plugin/dsh-local-memory/token'
  // `until` models a plugin restart: every route is gone until that instant.
  const outage = { until: 0, afterSave: 0 }
  const restore = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const parsed = new URL(url, 'http://127.0.0.1')
    if (Date.now() < outage.until) return respondGone()
    if (parsed.pathname === '/plugin/dsh-local-memory/endpoint') {
      return respond(200, { path: ROUTE })
    }
    const method = parsed.searchParams.get('method')
    const run = handlers.get(method)
    if (run === undefined) return respondGone()
    const args = init.body === undefined ? {} : JSON.parse(init.body)
    let result
    try {
      result = await run(args)
    } catch (error) {
      return respond(500, { problem: String(error?.message ?? error) })
    }
    // A config save lands, then the plugin restarts to apply it.
    if (outage.afterSave > 0 && method === 'saveGlobalMemory') {
      outage.until = Date.now() + outage.afterSave
    }
    return respond(200, result)
  }
  return {
    root,
    db,
    edits,
    store,
    handlers,
    outage,
    cleanup: () => {
      globalThis.fetch = restore
      store.close()
      recycleFixture('dsh-mem-tab-', root)
    },
  }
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

/** A bare 404 with no body: what the page sees while the route is gone. */
function respondGone() {
  return {
    ok: false,
    status: 404,
    headers: { get: () => '' },
    async text() {
      return ''
    },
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

test('the global tab renders the database, wires the switch and limits, and saves', async () => {
  const project = fixture()
  const client = await loadClient()
  try {
    // Seed one project summary through the Host, so the list has a row to show.
    await project.handlers.get('refreshGlobalMemory')({ projectRoot: project.root })
    assert.match(project.store.getProject(project.root)?.summary ?? '', /设置页全局记忆测试/)

    const shell = client.mount(client.section, { locale: undefined })
    const shellTree = shell.flush()
    const globalTabButton = byText(shellTree, client.copy.tabs.global)
    assert.notEqual(globalTabButton, undefined)
    globalTabButton.p.onClick()
    const afterTab = shell.flush()
    const tab = elements(afterTab).find(element => typeof element.t === 'function' && element.t.name === 'GlobalTab')
    assert.notEqual(tab, undefined, 'the global tab component is rendered after the click')

    const view = client.mount(tab.t, { t: client.copy })
    let tree = await view.settle()

    // Loading finished: the database path and the empty-state copy are visible.
    const texts = strings(tree)
    assert.equal(texts.some(text => text.includes(project.db)), true)

    // Toggle injection and change the per-project limit.
    const checkbox = elements(tree).find(element => element.t === 'input' && element.p?.type === 'checkbox')
    assert.notEqual(checkbox, undefined)
    checkbox.p.onChange({ currentTarget: { checked: true } })
    tree = await view.settle()

    const numbers = elements(tree).filter(element => element.t === 'input' && element.p?.type === 'number')
    assert.equal(numbers.length, 3)
    assert.deepEqual(numbers.map(element => element.p.value), ['500', '600', '5'])
    numbers[0].p.onChange({ currentTarget: { value: '800' } })
    numbers[2].p.onChange({ currentTarget: { value: '3' } })
    tree = await view.settle()

    const save = byText(tree, client.copy.global.save)
    assert.notEqual(save, undefined)
    project.outage.afterSave = 700
    save.p.onClick()
    // Saving restarts the plugin: every route answers 404 for a moment. The
    // page must wait for the new route instead of showing a false failure.
    tree = await view.settle({ maxMs: 8_000, tickMs: 25, minMs: 1_600 })

    assert.equal(project.edits.length, 1)
    assert.equal(project.edits[0].injectGlobalSummary, true)
    assert.equal(project.edits[0].globalSummaryChars, 800)
    assert.equal(project.edits[0].globalRecentProjects, 3)
    assert.equal(project.edits[0].globalDigestChars, 600)

    const afterSave = strings(tree)
    assert.equal(afterSave.some(text => text === client.copy.error.network), false, 'no false network failure')
    assert.equal(afterSave.includes(client.copy.global.saved), true, 'the save is acknowledged')
    assert.equal(afterSave.some(text => text.includes(project.root)), true, 'the tab reloaded after the restart')

    // The rebuild button reaches the Host and fills the digest card.
    const rebuild = byText(tree, client.copy.global.rebuildDigest)
    assert.notEqual(rebuild, undefined)
    rebuild.p.onClick()
    tree = await view.settle()
    assert.match(project.store.getProject(project.root)?.summary ?? '', /设置页全局记忆测试/)
    const digestTexts = elements(tree)
      .filter(element => element.t === 'pre')
      .map(element => element.p?.children ?? '')
    assert.equal(digestTexts.some(text => text.includes('设置页全局记忆测试')), true)
  } finally {
    client.cleanup?.()
    project.cleanup()
  }
})

test('the tab opens during a plugin restart instead of failing', async () => {
  const project = fixture()
  const client = await loadClient()
  try {
    const tabSource = (() => {
      const shell = client.mount(client.section, { locale: undefined })
      const button = byText(shell.flush(), client.copy.tabs.global)
      button.p.onClick()
      return elements(shell.flush()).find(element => typeof element.t === 'function' && element.t.name === 'GlobalTab')
    })()
    assert.notEqual(tabSource, undefined)

    // The plugin is still restarting when the user opens the tab.
    project.outage.until = Date.now() + 700
    const view = client.mount(tabSource.t, { t: client.copy })
    const tree = await view.settle({ maxMs: 8_000, tickMs: 25, minMs: 1_600 })
    const texts = strings(tree)
    assert.equal(texts.some(text => text === client.copy.error.network), false)
    assert.equal(texts.some(text => text.includes(project.db)), true)
  } finally {
    project.cleanup()
  }
})
