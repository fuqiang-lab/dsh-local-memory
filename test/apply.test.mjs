import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { fixtureDir, recycleFixture } from './recycle-fixture.mjs'
import { apply } from '../index.js'

test('the settings route waits for the webServer service instead of reading it at apply time', async () => {
  const root = fixtureDir('dsh-mem-apply-')
  const routes = new Map()
  const webServer = {
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  }
  const effects = []
  const injects = []
  const ctx = {
    logger: { info: () => {}, warn: () => {} },
    fiber: { entry: { options: { id: 'memory-local', name: 'dsh-local-memory' } } },
    get: () => undefined,
    inject(deps, callback) {
      injects.push(deps)
      const child = {
        get: name => (name === 'webServer' ? webServer : undefined),
        effect(fn, label) {
          const dispose = fn()
          effects.push({ label, dispose })
          return () => dispose?.()
        },
      }
      callback(child)
      return { dispose: () => {} }
    },
    on: () => () => {},
    effect(fn, label) {
      const dispose = fn()
      effects.push({ label, dispose })
      return () => dispose?.()
    },
    systemPrompt: { section: () => () => {} },
    tools: { register: () => () => {} },
  }
  apply(ctx, {
    projectRoot: root,
    userProfilePath: path.join(root, 'user.md'),
    globalMemoryPath: path.join(root, 'global-memory.db'),
  })
  try {
    assert.deepEqual(injects, [['webServer']])
    assert.ok(routes.has('/plugin/dsh-local-memory/endpoint'))
    const tokenRoute = [...routes.keys()].find(route => route !== '/plugin/dsh-local-memory/endpoint')
    assert.match(tokenRoute, /^\/plugin\/dsh-local-memory\/[0-9a-f-]+$/)
  } finally {
    for (const effect of effects) {
      try {
        effect.dispose?.()
      } catch {
        // teardown
      }
    }
    recycleFixture('dsh-mem-apply-', root)
  }
})

function sectionFixture() {
  const root = fixtureDir('dsh-mem-apply2-')
  const sections = []
  const effects = []
  const listeners = []
  const ctx = {
    logger: { info: () => {}, warn: () => {} },
    fiber: { entry: { options: { id: 'memory-local', name: 'dsh-local-memory' } } },
    get: () => undefined,
    inject: () => ({ dispose: () => {} }),
    on(event, handler, options) {
      listeners.push({ event, handler, options })
      return () => {}
    },
    effect(fn, label) {
      const dispose = fn()
      effects.push({ label, dispose })
      return () => dispose?.()
    },
    systemPrompt: {
      section(options) {
        sections.push(options)
        return () => {}
      },
    },
    tools: { register: () => () => {} },
  }
  const config = {
    projectRoot: root,
    userProfilePath: path.join(root, 'user.md'),
    globalMemoryPath: path.join(root, 'global-memory.db'),
  }
  return {
    root,
    sections,
    listeners,
    config,
    ctx,
    cleanup: () => {
      for (const effect of effects) {
        try {
          effect.dispose?.()
        } catch {
          // teardown
        }
      }
      recycleFixture('dsh-mem-apply2-', root)
    },
  }
}

test('the profile section only speaks once a profile exists, and never when switched off', () => {
  const on = sectionFixture()
  try {
    apply(on.ctx, on.config)
    const profileSection = on.sections.find(section => section.name === 'memory-local:profile')
    assert.notEqual(profileSection, undefined)
    assert.equal(profileSection.text(), '')
    fs.writeFileSync(on.config.userProfilePath, '# 用户画像\n- 叫我 fq。\n', 'utf8')
    const pointer = profileSection.text()
    assert.match(pointer, /profile_read/)
    assert.equal(pointer.includes(on.config.userProfilePath), false)
    assert.doesNotMatch(pointer, /user\.md|\.dsh[\\/]/i)
  } finally {
    on.cleanup()
  }

  const off = sectionFixture()
  try {
    apply(off.ctx, { ...off.config, profilePointer: false })
    fs.writeFileSync(off.config.userProfilePath, '# 用户画像\n- 叫我 fq。\n', 'utf8')
    const profileSection = off.sections.find(section => section.name === 'memory-local:profile')
    assert.equal(profileSection.text(), '')
  } finally {
    off.cleanup()
  }
})

test('the global digest is a pre-step reminder, not a prompt section', () => {
  const off = sectionFixture()
  try {
    apply(off.ctx, off.config)
    // Registration order, oldest first: the directive section is registered
    // ahead of the pointer in apply(), so it is what `sections` holds first.
    assert.deepEqual(off.sections.map(section => section.name), [
      'memory-local:directive',
      'memory-local:pointer',
      'memory-local:profile',
    ])
    assert.equal(off.sections[0].order, 7999)
    assert.equal(off.sections[1].order, 8000)
    assert.equal(off.sections[2].order, 8001)
    assert.equal(typeof off.sections[1].text, 'function')
    // No user.md in this fixture: the profile section stays registered but silent.
    assert.equal(off.sections[2].text(), '')
    // Switch off and text empty in a default config: the directive is silent too.
    assert.equal(off.sections[0].text(), '')
    assert.equal(off.listeners.some(listener => listener.event === 'agent/pre-step'), false)
  } finally {
    off.cleanup()
  }

  const on = sectionFixture()
  try {
    apply(on.ctx, { ...on.config, injectGlobalSummary: true })
    // The digest no longer enters the system prompt at all.
    assert.deepEqual(on.sections.map(section => section.name), [
      'memory-local:directive',
      'memory-local:pointer',
      'memory-local:profile',
    ])
    const preStep = on.listeners.find(listener => listener.event === 'agent/pre-step')
    assert.notEqual(preStep, undefined)
    assert.equal(preStep.options?.prepend, true)
    assert.equal(typeof preStep.handler, 'function')
  } finally {
    on.cleanup()
  }
})
