import assert from 'node:assert/strict'
import test from 'node:test'

test('the client module registers the settings section and icon without rendering', async () => {
  let loaded
  globalThis.window = {
    __ModuleLoader__: {
      load(entry) {
        loaded = entry
      },
    },
  }
  const fakeReact = {
    useState: value => [typeof value === 'function' ? value() : value, () => {}],
    useEffect: () => {},
    createElement: () => ({}),
  }
  const fakeJsx = () => ({})
  const plugin = await (async () => {
    await import('../client.js')
    assert.equal(loaded.id, '@fqiang/dsh-local-memory')
    return loaded.factory(specifier => {
      if (specifier === 'react') return fakeReact
      if (specifier === 'react/jsx-runtime') return { jsx: fakeJsx, jsxs: fakeJsx }
      throw new Error(`unexpected require ${specifier}`)
    })
  })()

  const slots = []
  const localeRegistrations = []
  const effects = []
  const ctx = {
    effect(fn, label) {
      effects.push(label)
      const dispose = fn()
      return () => dispose?.()
    },
    locale: {
      register(ns, dictionaries) {
        localeRegistrations.push({ ns, dictionaries })
        return () => {}
      },
      bind: () => key => key,
      getSnapshot: () => ({ active: 'zh-CN' }),
    },
    slots: {
      inject(name, callback) {
        callback()
      },
      register(options, component) {
        slots.push({ name: options.name, id: options.id, order: options.order, component })
        return () => {}
      },
    },
  }
  plugin.apply(ctx)
  assert.equal(localeRegistrations[0].ns, 'dsh-local-memory')
  assert.match(localeRegistrations[0].dictionaries.zh.title, /项目记忆/)
  assert.equal(localeRegistrations[0].dictionaries.zh.tabs.global, '全局记忆')
  assert.equal(localeRegistrations[0].dictionaries.en.tabs.global, 'Global')
  assert.match(localeRegistrations[0].dictionaries.zh.global.inject, /system-reminder/)
  assert.match(localeRegistrations[0].dictionaries.en.global.injectHint, /after your message/)
  assert.match(localeRegistrations[0].dictionaries.zh.global.injectHint, /用户消息之后/)
  assert.match(localeRegistrations[0].dictionaries.en.global.inject, /system-reminder/)
  assert.equal(slots.length, 2)
  assert.deepEqual(slots.map(slot => slot.name), ['settings.section', 'settings.section.icon'])
  assert.equal(slots[0].id, 'local-memory')
  assert.equal(typeof slots[0].component, 'function')
  assert.ok(effects.includes('dsh-local-memory: locale'))
  delete globalThis.window
})
