import assert from 'node:assert/strict'
import test from 'node:test'

import { baseURLProblem, completionsUrl, createModelCaller, modelLabel, modelSelection } from '../src/model.js'

const baseConfig = {
  model: { baseURL: 'https://example.invalid/v1', apiKeyRef: '', model: 'test-model' },
  mergeEnabled: 'auto',
  egressAcknowledged: true,
  allowInsecureBaseURL: false,
  maxTokens: 1234,
  timeoutMs: 5_000,
}

function fakeCtx(llm) {
  return {
    get: name => (name === 'llm' ? llm : undefined),
  }
}

test('model selection picks provider and endpoint routes', () => {
  assert.deepEqual(
    modelSelection({ provider: 'deepseek', model: 'm' }),
    { route: 'provider', provider: 'deepseek', model: 'm' },
  )
  assert.deepEqual(
    modelSelection({ baseURL: 'https://x/v1', model: 'm', apiKeyRef: 'KEY' }),
    { route: 'endpoint', baseURL: 'https://x/v1', model: 'm', apiKeyRef: 'KEY' },
  )
  assert.equal(modelSelection(null).problem, 'model-not-configured')
  assert.equal(modelSelection({ provider: 'p' }).problem, 'model-id-missing')
  assert.equal(modelSelection({ baseURL: 'http://example.com/v1', model: 'm' }).problem, 'base-url-insecure')
  assert.equal(modelSelection({ baseURL: 'http://localhost:11434/v1', model: 'm' }, { allowInsecureBaseURL: true }).route, 'endpoint')
})

test('completionsUrl appends the path once', () => {
  assert.equal(completionsUrl('https://x/v1'), 'https://x/v1/chat/completions')
  assert.equal(completionsUrl('https://x/v1/'), 'https://x/v1/chat/completions')
  assert.equal(completionsUrl('https://x/v1/chat/completions'), 'https://x/v1/chat/completions')
})

test('the insecure-http switch covers loopback and private LAN hosts only', () => {
  for (const url of [
    'http://127.0.0.1:8888/v1',
    'http://localhost:8888/v1',
    'http://192.168.0.86:8888/v1',
    'http://10.0.0.5/v1',
    'http://172.16.3.4/v1',
    'http://169.254.1.2/v1',
    'http://nas.local/v1',
    'http://[::1]:8888/v1',
  ]) {
    assert.equal(baseURLProblem(url, { allowInsecureBaseURL: true }), undefined, url)
    assert.equal(baseURLProblem(url, { allowInsecureBaseURL: false }), 'base-url-insecure', url)
  }
  assert.equal(baseURLProblem('http://example.com/v1', { allowInsecureBaseURL: true }), 'base-url-insecure')
  assert.equal(baseURLProblem('https://192.168.0.86:8888/v1', { allowInsecureBaseURL: false }), undefined)
  assert.equal(baseURLProblem('ftp://192.168.0.86/v1', { allowInsecureBaseURL: true }), 'base-url-insecure')
  assert.equal(modelSelection(
    { baseURL: 'http://192.168.0.86:8888/v1', model: 'qwen' },
    { allowInsecureBaseURL: true },
  ).route, 'endpoint')
})

test('modelLabel never includes a key', () => {
  assert.equal(modelLabel({ route: 'provider', provider: 'p', model: 'm' }), 'p/m')
  assert.equal(modelLabel({ route: 'endpoint', baseURL: 'https://x', model: 'm' }), 'https://x · m')
})

test('the endpoint route sends one completion request and returns the text', async () => {
  const requests = []
  const fetchImpl = async (url, init) => {
    requests.push({ url, init })
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({ choices: [{ message: { content: 'hello' }, finish_reason: 'stop' }] })
      },
    }
  }
  const caller = createModelCaller({ config: baseConfig, ctx: fakeCtx(undefined), fetchImpl })
  assert.equal(caller.ready, true)
  const text = await caller.complete({ system: 'sys', user: 'usr' })
  assert.equal(text, 'hello')
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, 'https://example.invalid/v1/chat/completions')
  assert.equal(requests[0].init.redirect, 'error')
  const body = JSON.parse(requests[0].init.body)
  assert.equal(body.model, 'test-model')
  assert.equal(body.max_tokens, 1234)
  assert.equal(body.temperature, 0.2)
  assert.deepEqual(body.messages[0], { role: 'system', content: 'sys' })
})

test('an endpoint output limit is a truncated answer, not a short one', async () => {
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    async text() {
      return JSON.stringify({ choices: [{ message: { content: 'half' }, finish_reason: 'length' }] })
    },
  })
  const caller = createModelCaller({ config: baseConfig, ctx: fakeCtx(undefined), fetchImpl })
  await assert.rejects(caller.complete({ user: 'u' }), error => error.code === 'truncated')
})

test('an HTTP failure carries its status but never the response body', async () => {
  const fetchImpl = async () => ({ ok: false, status: 500, async text() { return 'secret body' } })
  const caller = createModelCaller({ config: baseConfig, ctx: fakeCtx(undefined), fetchImpl })
  await assert.rejects(caller.complete({ user: 'u' }), error => {
    assert.equal(error.code, 'http-status')
    assert.equal(error.status, 500)
    assert.doesNotMatch(error.message, /secret/)
    return true
  })
})

test('an endpoint key referenced through DSH credentials is resolved at call time', async () => {
  let auth
  const credentialCtx = {
    get: name => name === 'credentials'
      ? { resolve: async ref => (ref === 'DSH_MEMORY_LOCAL_ENDPOINT_KEY' ? { value: 'stored-secret' } : undefined) }
      : undefined,
  }
  const config = { ...baseConfig, model: { ...baseConfig.model, apiKeyRef: 'DSH_MEMORY_LOCAL_ENDPOINT_KEY' } }
  const caller = createModelCaller({
    config,
    ctx: credentialCtx,
    fetchImpl: async (url, init) => {
      auth = init.headers.authorization
      return { ok: true, status: 200, async text() { return JSON.stringify({ choices: [{ message: { content: 'ok' } }] }) } }
    },
  })
  assert.equal(await caller.complete({ user: 'u' }), 'ok')
  assert.equal(auth, 'Bearer stored-secret')
})

test('a missing credential reference fails before the request', async () => {
  const config = { ...baseConfig, model: { ...baseConfig.model, apiKeyRef: '$MISSING_KEY_FOR_TEST' } }
  const caller = createModelCaller({ config, ctx: fakeCtx(undefined), env: {} })
  await assert.rejects(caller.complete({ user: 'u' }), error => error.code === 'missing-api-key')
})

test('a caller abort propagates as aborted, not as a timeout', async () => {
  const fetchImpl = async (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new Error('aborted')))
  })
  const caller = createModelCaller({ config: baseConfig, ctx: fakeCtx(undefined), fetchImpl })
  const controller = new AbortController()
  const pending = caller.complete({ user: 'u', signal: controller.signal })
  setTimeout(() => controller.abort(), 10)
  await assert.rejects(pending, error => error.code === 'aborted')
})

test('the wall-clock budget aborts a hung request as a timeout', async () => {
  const config = { ...baseConfig, timeoutMs: 30 }
  const fetchImpl = async (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new Error('aborted')))
  })
  const caller = createModelCaller({ config, ctx: fakeCtx(undefined), fetchImpl })
  await assert.rejects(caller.complete({ user: 'u' }), error => error.code === 'timeout')
})

test('the provider route consumes the llm stream', async () => {
  const calls = []
  const llm = {
    async *stream(options) {
      calls.push(options)
      yield { type: 'text-delta', text: 'hel' }
      yield { type: 'text-delta', text: 'lo' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const config = { ...baseConfig, model: { provider: 'deepseek', model: 'm' } }
  const caller = createModelCaller({ config, ctx: fakeCtx(llm) })
  const text = await caller.complete({ system: 's', user: 'u' })
  assert.equal(text, 'hello')
  assert.equal(calls[0].provider, 'deepseek')
  assert.equal(calls[0].model, 'm')
  assert.equal(calls[0].messages[0].content[0].text, 'u')
})

test('provider max-tokens and error finishes are rejected', async () => {
  const make = reason => createModelCaller({
    config: { ...baseConfig, model: { provider: 'p', model: 'm' } },
    ctx: fakeCtx({
      async *stream() {
        yield { type: 'text-delta', text: 'half' }
        yield { type: 'finish', reason }
      },
    }),
  })
  await assert.rejects(make({ kind: 'max-tokens' }).complete({ user: 'u' }), error => error.code === 'truncated')
  await assert.rejects(
    make({ kind: 'error', failure: { code: 'bad', message: 'nope' } }).complete({ user: 'u' }),
    error => error.code === 'bad',
  )
})

test('an unacknowledged egress blocks every call', async () => {
  const caller = createModelCaller({
    config: { ...baseConfig, egressAcknowledged: false },
    ctx: fakeCtx(undefined),
    fetchImpl: async () => assert.fail('must not call the endpoint'),
  })
  assert.equal(caller.ready, false)
  assert.equal(caller.blockedReason, 'egress-not-acknowledged')
  await assert.rejects(caller.complete({ user: 'u' }), error => error.code === 'egress-not-acknowledged')
})
