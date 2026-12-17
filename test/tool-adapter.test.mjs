import assert from 'node:assert/strict'
import test from 'node:test'

import { buildMemoryTools } from '../src/tools.js'

const SECRET = 'C:\\private-marker\\model-secret-9c2e'

/** Mirrors the installed validator's phase boundary and distinct error class. */
class ValidatorArgsError extends Error {
  constructor(violations) {
    super(`invalid arguments: ${violations.join('; ')}`)
    this.name = 'ToolArgsError'
    this.code = 'INVALID_ARGS'
    this.violations = violations
  }
}

function validationLikeDefineTool(options) {
  const parameters = options.parameters ?? {}
  const hasPath = Object.hasOwn(parameters, 'path')
  const hasRecentDays = Object.hasOwn(parameters, 'recentDays')
  return {
    name: options.name,
    description: options.description,
    parameters: options.parameters,
    output: options.output,
    timeoutMs: options.timeoutMs,
    presentCall: options.presentCall,
    isConcurrencySafe: options.isConcurrencySafe,
    async execute(args, exec) {
      const violations = []
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        violations.push(`"<root>" must be an object, got ${String(args)}`)
      } else if (hasPath && args.path !== undefined && typeof args.path !== 'string') {
        violations.push(`"path" must be a string, got ${JSON.stringify(args.path)}`)
      } else if (hasRecentDays && args.recentDays !== undefined
        && (!Number.isInteger(args.recentDays) || !parameters.recentDays.enum.includes(args.recentDays))) {
        violations.push(`"recentDays" must be one of ${parameters.recentDays.enum.join(', ')}`)
      }
      if (violations.length > 0) throw new ValidatorArgsError(violations)
      return options.execute(args, exec)
    },
  }
}

function toolsWith(readForAgent, overrides = {}) {
  const built = buildMemoryTools({
    defineTool: validationLikeDefineTool,
    readForAgent,
    statusForAgent: () => ({}),
    readProfileForAgent: async () => ({}),
    ...overrides,
  })
  return Object.fromEntries(built.map(tool => [tool.name, tool]))
}

test('invalid arguments are rejected before the callback with one fixed, bounded error', async () => {
  let calls = 0
  const tool = toolsWith(() => {
    calls += 1
    return {}
  }).memory_read
  for (const args of [
    null,
    7,
    [],
    { path: 123456789 },
    { recentDays: 0 },
    { recentDays: 8 },
    { recentDays: 1.5 },
    { recentDays: '3' },
  ]) {
    await assert.rejects(tool.execute(args), error => {
      assert.equal(error.name, 'ToolArgsError')
      assert.equal(error.code, 'INVALID_ARGS')
      assert.equal(error.message, 'invalid arguments: arguments do not match the tool parameter schema')
      assert.ok(error.message.length < 100)
      assert.equal(error.message.includes(SECRET), false)
      assert.equal(error.message.includes('123456789'), false)
      return true
    })
  }
  assert.equal(calls, 0, 'the business callback is never reached by invalid input')
})

test('valid arguments reach the callback once and its return value is preserved', async () => {
  let calls = 0
  let received
  const tool = toolsWith((agent, args) => {
    calls += 1
    received = { agent, args }
    return { found: false, path: '', text: '', truncated: false, totalChars: 0, days: [], note: '' }
  }).memory_read
  const exec = { agent: { session: { id: 'session-valid' } } }
  const args = { path: '2026-12-13.md' }
  const value = await tool.execute(args, exec)
  assert.equal(calls, 1)
  assert.equal(received.agent, exec.agent)
  assert.deepEqual(received.args, args)
  assert.equal(value.found, false)
  assert.equal(tool.timeoutMs, 30_000)
  assert.equal(tool.isConcurrencySafe(args), true)
  assert.equal(tool.presentCall(args).title, 'Read project memory')

  const recent = await tool.execute({ recentDays: 3 }, exec)
  assert.equal(calls, 2)
  assert.deepEqual(received.args, { recentDays: 3 })
  assert.equal(recent.found, false)
})

test('callback exceptions keep their identity and text, including a forged ToolArgsError', async () => {
  for (const failure of [
    Object.assign(new Error(`business failed: ${SECRET}`), { code: 'MEMORY_BUSINESS_FAILURE' }),
    Object.assign(new Error(`callback validation-like failure ${SECRET}`), { name: 'ToolArgsError', code: 'INVALID_ARGS' }),
    new ValidatorArgsError([`business supplied this violation ${SECRET}`]),
  ]) {
    let calls = 0
    const tool = toolsWith(() => {
      calls += 1
      throw failure
    }).memory_read
    await assert.rejects(tool.execute({ path: 'project.md' }), error => {
      assert.equal(error, failure)
      assert.equal(error.message, failure.message)
      return true
    })
    assert.equal(calls, 1)
  }
})

test('profile and status malformed inputs are sanitised while their callbacks stay preserved', async () => {
  const business = Object.assign(new Error(`profile callback failed ${SECRET}`), { code: 'PROFILE_CALLBACK' })
  const tools = toolsWith(() => ({}), {
    readProfileForAgent: async () => {
      throw business
    },
    statusForAgent: () => {
      throw business
    },
  })
  for (const name of ['memory_status', 'profile_read']) {
    await assert.rejects(tools[name].execute(null), error => {
      assert.equal(error.name, 'ToolArgsError')
      assert.equal(error.message, 'invalid arguments: arguments do not match the tool parameter schema')
      return true
    })
    await assert.rejects(tools[name].execute({}), error => {
      assert.equal(error, business)
      return true
    })
  }
})
