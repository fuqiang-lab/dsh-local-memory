import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'

import { registerSettingsRoute } from '../src/settings-route.js'

function fakeServer() {
  const routes = new Map()
  return {
    routes,
    register(route) {
      routes.set(`${route.kind}:${route.path}`, route)
      return () => routes.delete(`${route.kind}:${route.path}`)
    },
  }
}

function response() {
  return {
    status: 0,
    headers: {},
    body: '',
    writeHead(status, headers) {
      this.status = status
      this.headers = headers ?? {}
    },
    end(body) {
      this.body = body ?? ''
    },
  }
}

function request({ method = 'GET', url = '/', headers = {}, body = '' } = {}) {
  const stream = Readable.from(body === '' ? [] : [Buffer.from(body)])
  stream.method = method
  stream.url = url
  stream.headers = headers
  return stream
}

function delay() {
  return new Promise(resolve => setTimeout(resolve, 10))
}

test('the discovery route returns the per-activation path', async () => {
  const webServer = fakeServer()
  const ctx = { get: name => (name === 'webServer' ? webServer : undefined) }
  const dispose = registerSettingsRoute({
    ctx,
    handlers: new Map(),
    logger: { info: () => {}, warn: () => {} },
    token: 'tok-1',
  })
  try {
    assert.equal(webServer.routes.size, 2)
    const discovery = webServer.routes.get('exact:/plugin/dsh-local-memory/endpoint')
    const res = response()
    discovery.handler(request({ headers: { host: '127.0.0.1:3000' } }), res)
    assert.equal(res.status, 200)
    assert.deepEqual(JSON.parse(res.body), { path: '/plugin/dsh-local-memory/tok-1' })
  } finally {
    dispose()
  }
})

test('the token route dispatches a handler and reports problems', async () => {
  const webServer = fakeServer()
  const ctx = { get: name => (name === 'webServer' ? webServer : undefined) }
  const handlers = new Map([
    ['echo', async args => ({ echo: args.value })],
    ['bad', async () => ({ problem: 'no' })],
  ])
  const dispose = registerSettingsRoute({
    ctx,
    handlers,
    logger: { info: () => {}, warn: () => {} },
    token: 'tok-2',
  })
  try {
    const route = webServer.routes.get('exact:/plugin/dsh-local-memory/tok-2')
    const ok = response()
    route.handler(request({
      method: 'POST',
      url: '/plugin/dsh-local-memory/tok-2?method=echo',
      headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' },
      body: JSON.stringify({ value: 7 }),
    }), ok)
    await delay()
    assert.equal(ok.status, 200)
    assert.deepEqual(JSON.parse(ok.body), { echo: 7 })

    const bad = response()
    route.handler(request({
      method: 'POST',
      url: '/plugin/dsh-local-memory/tok-2?method=bad',
      headers: { host: '127.0.0.1:3000' },
      body: '{}',
    }), bad)
    await delay()
    assert.equal(bad.status, 200)
    assert.deepEqual(JSON.parse(bad.body), { problem: 'no' })
  } finally {
    dispose()
  }
})

test('a foreign origin is refused', async () => {
  const webServer = fakeServer()
  const ctx = { get: name => (name === 'webServer' ? webServer : undefined) }
  const dispose = registerSettingsRoute({
    ctx,
    handlers: new Map([['echo', async () => ({ ok: true })]]),
    token: 'tok-3',
  })
  try {
    const route = webServer.routes.get('exact:/plugin/dsh-local-memory/tok-3')
    const res = response()
    route.handler(request({
      method: 'POST',
      url: '/plugin/dsh-local-memory/tok-3?method=echo',
      headers: { host: '127.0.0.1:3000', origin: 'https://evil.example' },
      body: '{}',
    }), res)
    await delay()
    assert.equal(res.status, 403)
  } finally {
    dispose()
  }
})
