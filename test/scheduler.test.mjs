import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createRuntime } from '../index.js'
import { readProject } from '../src/archive.js'
import { resolveConfig } from '../src/config.js'
import { archivePaths } from '../src/paths.js'
import { appendPending, pendingId, readPending } from '../src/pending.js'
import { readState } from '../src/state.js'

const NOW = new Date('2026-12-13T12:00:00+08:00')
const DAY = '2026-12-13'

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function turnEvents(turn = 1) {
  return [
    { type: 'turn/start', seq: 0, data: { turn } },
    {
      type: 'user/message',
      seq: 1,
      data: { id: `msg-${turn}`, source: { kind: 'user' }, content: [{ type: 'text', text: `做第 ${turn} 轮` }] },
    },
    { type: 'turn/end', seq: 2, data: { turn, reason: { kind: 'completed' } } },
  ]
}

function caller(complete = async () => '## 决策\n- 合并完成。') {
  return { ready: true, label: 'fake/m', selection: { route: 'provider' }, complete }
}

function fixture({ overrides = {}, modelCaller = caller() } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mem-sched-'))
  const ctx = { get: () => undefined, on: () => () => {}, effect: () => () => {} }
  const logger = { info: () => {}, warn: () => {} }
  const config = {
    ...resolveConfig({}).config,
    projectRoot: root,
    idleMs: 30,
    ...overrides,
  }
  const runtime = createRuntime({ ctx, config, logger, now: () => NOW, caller: modelCaller })
  const session = {
    id: 'session-abc123',
    header: { createdAt: NOW.getTime(), cwd: root },
    ownEvents: () => events,
  }
  let events = turnEvents(1)
  const agent = { session }
  return { root, config, runtime, session, agent, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}

test('journaling arms an idle merge that writes the day and cold-starts project.md', async () => {
  const { root, runtime, session, agent, cleanup } = fixture()
  try {
    runtime.onAgentCreated({ agent, source: 'startup' })
    const result = runtime.onSessionEvent(session, turnEvents(1)[2])
    assert.equal(result.status, 'appended')
    await wait(250)
    const paths = archivePaths(root)
    assert.ok(fs.existsSync(paths.dailyFile(DAY)))
    assert.equal(readPending(paths).records.length, 0)
    const project = readProject(paths)
    assert.equal(project.exists, true)
    assert.equal(readState(paths).last_merge.status, 'merged')
    assert.equal(readState(paths).last_fold.status, 'cold-start')
  } finally {
    runtime.dispose()
    cleanup()
  }
})

test('maxTurns forces a merge without waiting for idle', async () => {
  const { root, runtime, session, agent, cleanup } = fixture({ overrides: { idleMs: 60_000, maxTurns: 1 } })
  try {
    runtime.onAgentCreated({ agent, source: 'startup' })
    runtime.onSessionEvent(session, turnEvents(1)[2])
    await wait(250)
    assert.ok(fs.existsSync(archivePaths(root).dailyFile(DAY)))
  } finally {
    runtime.dispose()
    cleanup()
  }
})

test('a model failure leaves pending records and reports the status', async () => {
  const failing = caller(async () => { throw Object.assign(new Error('down'), { code: 'unreachable' }) })
  const { root, runtime, session, agent, cleanup } = fixture({ modelCaller: failing })
  try {
    runtime.onAgentCreated({ agent, source: 'startup' })
    runtime.onSessionEvent(session, turnEvents(1)[2])
    await wait(250)
    const paths = archivePaths(root)
    assert.equal(readPending(paths).records.length, 1)
    assert.equal(fs.existsSync(paths.dailyFile(DAY)), false)
    assert.equal(readState(paths).last_merge.status, 'model-failed')
  } finally {
    runtime.dispose()
    cleanup()
  }
})

test('without a ready model the journal grows and no merge is attempted', async () => {
  const notReady = { ready: false, blockedReason: 'model-not-configured', label: 'not configured', selection: {}, complete: async () => assert.fail('no call') }
  const { root, runtime, session, agent, cleanup } = fixture({ modelCaller: notReady })
  try {
    runtime.onAgentCreated({ agent, source: 'startup' })
    runtime.onSessionEvent(session, turnEvents(1)[2])
    await wait(150)
    const paths = archivePaths(root)
    assert.equal(readPending(paths).records.length, 1)
    assert.equal(fs.existsSync(paths.dailyFile(DAY)), false)
  } finally {
    runtime.dispose()
    cleanup()
  }
})

test('a multi-batch merge drains the remaining records immediately', async () => {
  const { root, runtime, session, config, cleanup } = fixture({ overrides: { maxPromptChars: 1_600 } })
  try {
    const paths = archivePaths(root)
    const make = (turn, filler) => ({
      schema: 1,
      id: pendingId({ sessionId: 'session-abc123', turn, part: 0, phase: 'complete' }),
      session_id: 'session-abc123',
      day: DAY,
      turn,
      part: 0,
      phase: 'complete',
      kind: 'turn',
      reason: 'completed',
      recorded_at: `2026-12-13T04:0${turn}:00.000000Z`,
      text: `user: ${filler.repeat(500)}`,
      text_chars: 510,
      truncated: false,
      deferred: false,
    })
    appendPending(paths, [make(1, 'a'), make(2, 'b')])
    const first = await runtime.scheduler.runNow({
      projectRoot: root,
      sessionId: 'session-abc123',
      day: DAY,
      heading: 'session-abc123',
    })
    assert.equal(first.status, 'merged')
    assert.equal(first.remaining, 1)
    await wait(350)
    assert.equal(readPending(paths).records.length, 0)
    const daily = fs.readFileSync(paths.dailyFile(DAY), 'utf8')
    assert.match(daily, /session-abc123/)
  } finally {
    runtime.dispose()
    cleanup()
  }
})

test('catch-up merges another session left in the journal', async () => {
  const { root, runtime, session, agent, cleanup } = fixture()
  try {
    const paths = archivePaths(root)
    const old = {
      schema: 1,
      id: pendingId({ sessionId: 'session-old', turn: 1, part: 0, phase: 'complete' }),
      session_id: 'session-old',
      day: DAY,
      turn: 1,
      part: 0,
      phase: 'complete',
      kind: 'turn',
      reason: 'completed',
      recorded_at: '2026-12-13T04:00:00.000000Z',
      text: '[turn 1 · completed] user: old',
      text_chars: 30,
      truncated: false,
      deferred: false,
    }
    appendPending(paths, [old])
    runtime.onAgentCreated({ agent, source: 'startup' })
    await wait(400)
    assert.equal(readPending(paths).records.length, 0)
    const daily = fs.readFileSync(paths.dailyFile(DAY), 'utf8')
    assert.match(daily, /# session-old/)
  } finally {
    runtime.dispose()
    cleanup()
  }
})
