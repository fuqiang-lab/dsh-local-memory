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
  apply(ctx, { projectRoot: root, userProfilePath: path.join(root, 'user.md') })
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
