import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { apply } from '../index.js'

test('the settings route waits for the webServer service instead of reading it at apply time', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mem-apply-'))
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
    fs.rmSync(root, { recursive: true, force: true })
  }
})

function sectionFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mem-apply2-'))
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
      fs.rmSync(root, { recursive: true, force: true })
    },
  }
}

test('the global digest is a pre-step reminder, not a prompt section', () => {
  const off = sectionFixture()
  try {
    apply(off.ctx, off.config)
    assert.deepEqual(off.sections.map(section => section.name), ['memory-local:pointer'])
    assert.equal(off.sections[0].order, 8000)
    assert.equal(typeof off.sections[0].text, 'function')
    assert.equal(off.listeners.some(listener => listener.event === 'agent/pre-step'), false)
  } finally {
    off.cleanup()
  }

  const on = sectionFixture()
  try {
    apply(on.ctx, { ...on.config, injectGlobalSummary: true })
    // The digest no longer enters the system prompt at all.
    assert.deepEqual(on.sections.map(section => section.name), ['memory-local:pointer'])
    const preStep = on.listeners.find(listener => listener.event === 'agent/pre-step')
    assert.notEqual(preStep, undefined)
    assert.equal(preStep.options?.prepend, true)
    assert.equal(typeof preStep.handler, 'function')
  } finally {
    on.cleanup()
  }
})
