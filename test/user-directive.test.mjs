/**
 * The user's own instruction: config normalisation, the prompt section, the two
 * Host handlers, and the settings tab that writes them.
 *
 * The directive is the only prompt text this plugin does not produce itself.
 * Three things have to hold: the text is capped at 500 characters, it stays
 * silent unless both the switch is on and something was written, and it enters
 * the system prompt ahead of everything else the plugin adds (order 7999, in
 * front of the pointer at 8000 and the profile at 8001).
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { fixtureDir, recycleFixture } from './recycle-fixture.mjs'
import { apply, createRuntime } from '../index.js'
import { DEFAULTS, USER_DIRECTIVE_MAX_CHARS, resolveConfig } from '../src/config.js'
import { createHostApi } from '../src/settings-api.js'

const NOW = new Date('2026-12-13T12:00:00+08:00')
const quiet = { info: () => {}, warn: () => {} }

function tempRoot() {
  return fixtureDir('dsh-mem-directive-')
}

test('the directive defaults to off and empty, and is exported as a 500-character cap', () => {
  assert.equal(DEFAULTS.userDirectiveEnabled, false)
  assert.equal(DEFAULTS.userDirective, '')
  assert.equal(USER_DIRECTIVE_MAX_CHARS, 500)
})

test('a directive longer than the cap is truncated with a warning', () => {
  const root = tempRoot()
  try {
    const long = '记'.repeat(USER_DIRECTIVE_MAX_CHARS + 120)
    const { config, warnings } = resolveConfig({ projectRoot: root, userDirective: long })
    assert.equal(config.userDirective.length, USER_DIRECTIVE_MAX_CHARS)
    assert.equal(config.userDirective, long.slice(0, USER_DIRECTIVE_MAX_CHARS))
    assert.equal(warnings.some(warning => /500/.test(warning)), true, 'the truncation is reported')
  } finally {
    recycleFixture('dsh-mem-directive-', root)
  }
})

test('a non-string directive is dropped rather than coerced', () => {
  const root = tempRoot()
  try {
    const numeric = resolveConfig({ projectRoot: root, userDirective: 42 })
    assert.equal(numeric.config.userDirective, '')
    assert.equal(numeric.warnings.some(warning => /userDirective must be a string/.test(warning)), true)

    // The same for an explicit null, minus the complaint: "unset" is not a type error.
    const absent = resolveConfig({ projectRoot: root, userDirective: null })
    assert.equal(absent.config.userDirective, '')
    assert.equal(absent.warnings.some(warning => /userDirective/.test(warning)), false)
  } finally {
    recycleFixture('dsh-mem-directive-', root)
  }
})

test('the switch is a strict boolean, not a truthy value', () => {
  const root = tempRoot()
  try {
    assert.equal(resolveConfig({ projectRoot: root, userDirectiveEnabled: 'yes' }).config.userDirectiveEnabled, false)
    assert.equal(resolveConfig({ projectRoot: root, userDirectiveEnabled: 1 }).config.userDirectiveEnabled, false)
    assert.equal(resolveConfig({ projectRoot: root, userDirectiveEnabled: true }).config.userDirectiveEnabled, true)
  } finally {
    recycleFixture('dsh-mem-directive-', root)
  }
})

/** A runtime with no session, no store and no model: just the prompt surface. */
function runtimeFixture(overrides = {}) {
  const root = tempRoot()
  const profilePath = path.join(root, 'user.md')
  const config = {
    ...resolveConfig({
      projectRoot: root,
      userProfilePath: profilePath,
      globalMemoryEnabled: false,
      ...overrides,
    }).config,
  }
  const warnings = []
  const ctx = { get: () => undefined, on: () => () => {}, effect: () => () => {} }
  const logger = { info: () => {}, warn: message => warnings.push(String(message)) }
  const runtime = createRuntime({ ctx, config, logger, now: () => NOW, store: undefined })
  return {
    root,
    config,
    runtime,
    warnings,
    cleanup: () => recycleFixture('dsh-mem-directive-', root),
  }
}

test('the directive section speaks only when the switch is on and the text is not blank', () => {
  // Off by default: the text is stored but never reaches the prompt.
  const off = runtimeFixture({ userDirective: '回答用中文，先给结论。' })
  try {
    assert.equal(off.runtime.userDirective(), '')
  } finally {
    off.cleanup()
  }

  // On but blank: nothing to say. Whitespace is not an instruction either.
  const blank = runtimeFixture({ userDirectiveEnabled: true, userDirective: '   \n  ' })
  try {
    assert.equal(blank.runtime.userDirective(), '')
  } finally {
    blank.cleanup()
  }

  // On with text: the user's words appear verbatim, under their own header.
  const on = runtimeFixture({ userDirectiveEnabled: true, userDirective: '回答用中文，先给结论。' })
  try {
    const text = on.runtime.userDirective()
    assert.equal(text.includes('回答用中文，先给结论。'), true)
    assert.match(text, /用户下达的指令，必须遵守（不与更高优先级的指令冲突时）：/)
    // Verbatim: no wrapping, no rewriting of what the user wrote.
    assert.equal(text.split('\n').at(-1), '回答用中文，先给结论。')
  } finally {
    on.cleanup()
  }
})

// The same behaviour flips with the plugin's language, since the directive is
// the one section a human reads back.
test('the directive header follows the configured language', () => {
  const en = runtimeFixture({ userDirectiveEnabled: true, userDirective: 'Lead with the conclusion.', language: 'en' })
  try {
    const text = en.runtime.userDirective()
    assert.match(text, /User directive/)
    assert.equal(text.split('\n').at(-1), 'Lead with the conclusion.')
  } finally {
    en.cleanup()
  }
})

/** The Host half wired to a temp archive, with a recording config editor. */
function hostFixture(overrides = {}) {
  const root = tempRoot()
  const config = {
    ...resolveConfig({
      projectRoot: root,
      userProfilePath: path.join(root, 'user.md'),
      globalMemoryEnabled: false,
      ...overrides,
    }).config,
  }
  config.userDirectiveEnabled = config.userDirectiveEnabled === true
  const edits = []
  const entry = { options: { id: 'memory-local', name: '@fqiang/dsh-local-memory' } }
  const ctx = {
    get: name => {
      if (name !== 'configEditor') return undefined
      return {
        entries: () => [entry],
        edit: async (target, change) => {
          edits.push(change({ ...config }))
        },
      }
    },
  }
  const handlers = createHostApi({ ctx, config, entry, logger: quiet })
  return {
    root,
    edits,
    handlers,
    call: (method, args = {}) => handlers.get(method)(args),
    cleanup: () => recycleFixture('dsh-mem-directive-', root),
  }
}

test('the settings layer reads the directive and its switch', async () => {
  const host = hostFixture({ userDirectiveEnabled: true, userDirective: '先给结论。' })
  try {
    const data = await host.call('userDirective')
    assert.equal(data.text, '先给结论。')
    assert.equal(data.enabled, true)
    assert.equal(data.maxChars, USER_DIRECTIVE_MAX_CHARS)
    assert.equal(data.writable, true)
  } finally {
    host.cleanup()
  }
})

test('saving the directive writes both config keys and reports a restart', async () => {
  const host = hostFixture()
  try {
    const result = await host.call('saveUserDirective', { text: '回答用中文。', enabled: true })
    assert.equal(result.saved, true)
    assert.equal(result.restarting, true)
    assert.equal(result.enabled, true)
    assert.equal(result.chars, '回答用中文。'.length)

    assert.equal(host.edits.length, 1)
    assert.equal(host.edits[0].userDirective, '回答用中文。')
    assert.equal(host.edits[0].userDirectiveEnabled, true)
  } finally {
    host.cleanup()
  }
})

test('a directive past the limit is refused by the Host, not only by the textarea', async () => {
  const host = hostFixture()
  try {
    // Handlers report failures as `{ problem }`; the page turns that into an
    // error line, so this is the same path a crafted request takes.
    const tooLong = '记'.repeat(USER_DIRECTIVE_MAX_CHARS + 1)
    const refused = await host.call('saveUserDirective', { text: tooLong, enabled: true })
    assert.equal(refused.saved, undefined)
    assert.match(String(refused.problem), /用户指令最多 500 个字符/)
    assert.match(String(refused.problem), new RegExp(`当前 ${tooLong.length}`))
    assert.equal(host.edits.length, 0, 'a refused save never touches the config row')

    // Exactly at the limit is allowed: the cap is inclusive.
    const exact = '记'.repeat(USER_DIRECTIVE_MAX_CHARS)
    const ok = await host.call('saveUserDirective', { text: exact, enabled: false })
    assert.equal(ok.saved, true)
    assert.equal(host.edits.length, 1)
    assert.equal(host.edits[0].userDirective.length, USER_DIRECTIVE_MAX_CHARS)
  } finally {
    host.cleanup()
  }
})

test('a plugin not loaded from the profile cannot save the directive', async () => {
  const root = tempRoot()
  try {
    const config = { ...resolveConfig({ projectRoot: root, globalMemoryEnabled: false }).config }
    const handlers = createHostApi({
      ctx: { get: () => undefined },
      config,
      entry: undefined,
      logger: quiet,
    })
    const read = await handlers.get('userDirective')({})
    assert.equal(read.writable, false)
    const refused = await handlers.get('saveUserDirective')({ text: '回答用中文。', enabled: true })
    assert.equal(refused.saved, undefined)
    assert.match(String(refused.problem), /无法保存配置/)
  } finally {
    recycleFixture('dsh-mem-directive-', root)
  }
})

/**
 * A miniature React, the same shape the settings-page test uses: one component,
 * hooks per instance, effect flushing between renders.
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

/**
 * The Host half behind a stubbed fetch, so the page's real transport code runs.
 * `outage.afterSave` models the restart a config save triggers.
 */
function pageFixture({ saved = { text: '', enabled: false } } = {}) {
  const root = tempRoot()
  const config = {
    ...resolveConfig({
      projectRoot: root,
      userProfilePath: path.join(root, 'user.md'),
      globalMemoryEnabled: false,
      userDirective: saved.text,
      userDirectiveEnabled: saved.enabled,
    }).config,
  }
  const edits = []
  const entry = { options: { id: 'memory-local', name: '@fqiang/dsh-local-memory' } }
  const ctx = {
    get: name => {
      if (name !== 'configEditor') return undefined
      return {
        entries: () => [entry],
        edit: async (target, change) => {
          edits.push(change({ ...config }))
        },
      }
    },
  }
  const handlers = createHostApi({ ctx, config, entry, logger: quiet })
  const ROUTE = '/plugin/dsh-local-memory/token'
  const outage = { until: 0, afterSave: 0 }
  const restore = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const parsed = new URL(url, 'http://127.0.0.1')
    if (Date.now() < outage.until) return respondGone()
    if (parsed.pathname === '/plugin/dsh-local-memory/endpoint') return respond(200, { path: ROUTE })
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
    if (outage.afterSave > 0 && method === 'saveUserDirective') {
      outage.until = Date.now() + outage.afterSave
    }
    return respond(200, result)
  }
  return {
    root,
    edits,
    outage,
    handlers,
    cleanup: () => {
      globalThis.fetch = restore
      recycleFixture('dsh-mem-directive-', root)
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

/** Open the directive tab through the shell, the way a user clicks it. */
function openDirectiveTab(client) {
  const shell = client.mount(client.section, { locale: undefined })
  const button = byText(shell.flush(), client.copy.tabs.directive)
  assert.notEqual(button, undefined, 'the tab is listed in the section')
  button.p.onClick()
  const tab = elements(shell.flush())
    .find(element => typeof element.t === 'function' && element.t.name === 'DirectiveTab')
  assert.notEqual(tab, undefined, 'the directive tab component is rendered after the click')
  return tab
}

test('the directive tab shows the stored text, counts characters, and saves the switch', async () => {
  const page = pageFixture({ saved: { text: '回答用中文，先给结论。', enabled: false } })
  const client = await loadClient()
  try {
    const tab = openDirectiveTab(client)
    const view = client.mount(tab.t, { t: client.copy })
    let tree = await view.settle()

    // The stored text and the switch state are shown as they are.
    const textarea = elements(tree).find(element => element.t === 'textarea')
    assert.notEqual(textarea, undefined)
    assert.equal(textarea.p.value, '回答用中文，先给结论。')
    assert.equal(textarea.p.maxLength, USER_DIRECTIVE_MAX_CHARS)
    assert.equal(
      texts(tree).some(text => text.includes('11 / 500')),
      true,
      'the count is visible',
    )

    const toggle = elements(tree).find(element => element.t === 'input' && element.p?.role === 'switch')
    assert.notEqual(toggle, undefined, 'the switch is a checkbox with role=switch')
    assert.equal(toggle.p.checked, false)
    toggle.p.onChange({ currentTarget: { checked: true } })
    tree = await view.settle()
    assert.equal(
      elements(tree).find(element => element.t === 'input' && element.p?.role === 'switch').p.checked,
      true,
    )

    // The textarea is capped in the DOM too, and the count follows the typing.
    elements(tree).find(element => element.t === 'textarea').p.onChange({ currentTarget: { value: '先给结论。' } })
    tree = await view.settle()
    assert.equal(texts(tree).some(text => text.includes('5 / 500')), true)

    const save = byText(tree, client.copy.directive.save)
    assert.notEqual(save, undefined)
    page.outage.afterSave = 400
    save.p.onClick()
    // Saving restarts the plugin: the page waits for the route instead of
    // showing a false network failure.
    tree = await view.settle({ maxMs: 8_000, tickMs: 25, minMs: 1_200 })

    assert.equal(page.edits.length, 1)
    assert.equal(page.edits[0].userDirective, '先给结论。')
    assert.equal(page.edits[0].userDirectiveEnabled, true)
    const afterSave = texts(tree)
    assert.equal(afterSave.some(text => text === client.copy.error.network), false, 'no false network failure')
    assert.equal(afterSave.includes(client.copy.directive.saved), true, 'the save is acknowledged')
  } finally {
    page.cleanup()
  }
})

test('an over-long directive is refused on the page and never reaches the Host', async () => {
  const page = pageFixture()
  const client = await loadClient()
  try {
    const tab = openDirectiveTab(client)
    const view = client.mount(tab.t, { t: client.copy })
    let tree = await view.settle()

    // Past the limit the save button is disabled: nothing to round-trip.
    elements(tree).find(element => element.t === 'textarea')
      .p.onChange({ currentTarget: { value: '记'.repeat(USER_DIRECTIVE_MAX_CHARS + 1) } })
    tree = await view.settle()
    const save = byText(tree, client.copy.directive.save)
    assert.equal(save.p.disabled, true)
    assert.equal(texts(tree).some(text => text.includes('501 / 500')), true)
    assert.equal(texts(tree).some(text => text.includes(client.copy.directive.overLimit)), true)

    // And the Host would refuse it anyway, which is the path a crafted request takes.
    const refused = await page.handlers.get('saveUserDirective')({ text: '记'.repeat(501), enabled: true })
    assert.match(String(refused.problem), /用户指令最多 500 个字符/)
    assert.equal(page.edits.length, 0)
  } finally {
    page.cleanup()
  }
})

/** Every string in a rendered tree. */
function texts(node) {
  return strings(node)
}
