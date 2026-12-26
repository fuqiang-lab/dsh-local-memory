/**
 * A headless render of the settings page's model tab.
 *
 * The page is a browser module, so this drives it through a miniature React:
 * `useState`/`useEffect` with a re-render pass, and a stubbed `fetch` that
 * answers the loopback route in-process. It proves the model id is edited by
 * one input that shows the saved value even when the fetched list is empty
 * (fresh mount, closed and reopened page) and that "refresh" only feeds the
 * input's suggestion list.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

const ROUTE = '/plugin/dsh-local-memory/token'
const DISCOVERY_PATH = '/plugin/dsh-local-memory/endpoint'
const originalFetch = globalThis.fetch

/** The smallest React that can run one component: hooks per instance, a dirty flag, effects between renders. */
function createMiniReact() {
  let current
  const React = {
    createElement: () => ({}),
    useState(initial) {
      const instance = current
      const index = instance.cursor
      instance.cursor += 1
      if (instance.hooks.length <= index) instance.hooks[index] = typeof initial === 'function' ? initial() : initial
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
    const settle = async ({ maxMs = 200, tickMs = 10 } = {}) => {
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

/** Every string anywhere in a rendered tree. */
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

/** Stub the loopback route with fixed answers; record every method the page calls. */
function stubRoute(answers) {
  const calls = []
  const restore = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const parsed = new URL(url, 'http://127.0.0.1')
    if (parsed.pathname === DISCOVERY_PATH) return respond(200, { path: ROUTE })
    const method = parsed.searchParams.get('method')
    calls.push({ method, args: init.body === undefined ? {} : JSON.parse(init.body) })
    const answer = answers[method]
    if (answer === undefined) return respond(404, {})
    return respond(200, typeof answer === 'function' ? answer() : answer)
  }
  return { calls, restore: () => { globalThis.fetch = restore } }
}

function modelTabComponent(client) {
  const shell = client.mount(client.section, { locale: undefined })
  const button = elements(shell.flush()).find(element => element.t === 'button'
    && element.p?.children === client.copy.tabs.model)
  assert.notEqual(button, undefined)
  button.p.onClick()
  const tab = elements(shell.flush()).find(element => typeof element.t === 'function' && element.t.name === 'ModelTab')
  assert.notEqual(tab, undefined)
  return tab
}

function modelTab(tab, client, { route, provider = '', model, baseURL = '' }) {
  stubRoute({
    settings: {
      writable: true,
      entryId: 'memory-local',
      model: {
        route,
        provider,
        model,
        baseURL,
        apiKeyKind: 'stored',
        allowInsecureBaseURL: true,
        egressAcknowledged: true,
      },
      profilePath: 'C:/tmp/user.md',
    },
    providers: { providers: [{ id: 'spark-engine', name: 'Spark Engine' }] },
    customModels: {
      models: [
        { id: 'DeepSeek-V4.1-Flash-1214', name: 'DeepSeek-V4.1-Flash-1214' },
        { id: 'extra-model', name: 'Extra Model' },
      ],
    },
    models: { models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] },
  })
  return client.mount(tab.t, { t: client.copy })
}

const byText = (tree, text) => elements(tree).find(element => element.t === 'button' && element.p?.children === text)
const optionValues = tree => elements(tree)
  .filter(element => element.t === 'datalist' && element.p?.id === 'dlm-model-suggestions')
  .flatMap(datalist => elements(datalist.p.children))
  .filter(element => element.t === 'option')
  .map(element => element.p.value)

test('endpoint route shows the saved model id without a refresh, and reopening does not lose it', async () => {
  const client = await loadClient()
  const tab = modelTabComponent(client)
  const view = modelTab(tab, client, {
    route: 'endpoint',
    model: 'DeepSeek-V4.1-Flash-1214',
    baseURL: 'http://192.168.0.86:8899/v1',
  })
  try {
    let tree = await view.settle()

    // One input carries the model id; there is no second model dropdown that
    // could show a placeholder instead of the saved value.
    const modelInput = elements(tree).find(element => element.t === 'input' && element.p?.id === 'dlm-model-id')
    assert.notEqual(modelInput, undefined, 'the model id input exists')
    assert.equal(modelInput.p.value, 'DeepSeek-V4.1-Flash-1214')
    assert.equal(modelInput.p.list, 'dlm-model-suggestions')
    assert.equal(elements(tree).some(element => element.t === 'select' && element.p?.value === 'DeepSeek-V4.1-Flash-1214'), false)
    assert.equal(strings(tree).includes('—'), false, 'no placeholder dash is shown for the model')

    // The label points at the input, so the control has one clear purpose.
    const label = elements(tree).find(element => element.t === 'label' && element.p?.htmlFor === 'dlm-model-id')
    assert.notEqual(label, undefined)
    assert.equal(label.p.children, client.copy.model.model)

    // Before refreshing the suggestion list is empty, yet the saved id stays visible.
    assert.deepEqual(optionValues(tree), [])

    // Refresh only feeds suggestions; it never replaces the saved value.
    const refresh = byText(tree, client.copy.model.refreshCustom)
    assert.notEqual(refresh, undefined)
    refresh.p.onClick()
    tree = await view.settle()
    assert.deepEqual(optionValues(tree), ['DeepSeek-V4.1-Flash-1214', 'extra-model'])
    assert.equal(elements(tree).find(element => element.t === 'input' && element.p?.id === 'dlm-model-id').p.value, 'DeepSeek-V4.1-Flash-1214')

    // Closing and reopening the settings page mounts a fresh tab whose list
    // state is empty again; the saved id must still be on screen.
    const reopened = modelTab(tab, client, {
      route: 'endpoint',
      model: 'DeepSeek-V4.1-Flash-1214',
      baseURL: 'http://192.168.0.86:8899/v1',
    })
    tree = await reopened.settle()
    assert.equal(elements(tree).find(element => element.t === 'input' && element.p?.id === 'dlm-model-id').p.value, 'DeepSeek-V4.1-Flash-1214')
    assert.equal(strings(tree).includes('—'), false)
    assert.deepEqual(optionValues(tree), [])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('provider route keeps showing a saved model the provider list does not contain', async () => {
  const client = await loadClient()
  const tab = modelTabComponent(client)
  const view = modelTab(tab, client, { route: 'provider', provider: 'spark-engine', model: 'saved-only-model' })
  try {
    const tree = await view.settle()
    const modelInput = elements(tree).find(element => element.t === 'input' && element.p?.id === 'dlm-model-id')
    assert.notEqual(modelInput, undefined)
    assert.equal(modelInput.p.value, 'saved-only-model')
    // The route picker and the provider picker are the only selects left on this route.
    const selects = elements(tree).filter(element => element.t === 'select')
    assert.deepEqual(selects.map(element => element.p.value), ['provider', 'spark-engine'])
    // The fetched provider list becomes suggestions, not the displayed value.
    assert.deepEqual(optionValues(tree), ['deepseek-chat'])
    const typed = modelInput.p.onChange
    typed({ currentTarget: { value: 'typed-by-hand' } })
    const after = await view.settle()
    assert.equal(elements(after).find(element => element.t === 'input' && element.p?.id === 'dlm-model-id').p.value, 'typed-by-hand')
  } finally {
    globalThis.fetch = originalFetch
  }
})
