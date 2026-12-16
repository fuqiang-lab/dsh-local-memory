import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { fixtureDir, recycleFixture } from './recycle-fixture.mjs'
import { createRuntime } from '../index.js'
import { readProject } from '../src/archive.js'
import { resolveConfig } from '../src/config.js'
import { createGlobalStore } from '../src/global-store.js'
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

function caller(complete = async () => '## 把这一轮的活干完了\n\n- **结果：** 合并完成。') {
  return { ready: true, label: 'fake/m', selection: { route: 'provider' }, complete }
}

function fixture({ overrides = {}, modelCaller = caller() } = {}) {
  const root = fixtureDir('dsh-mem-sched-')
  const ctx = { get: () => undefined, on: () => () => {}, effect: () => () => {} }
  const logger = { info: () => {}, warn: () => {} }
  const config = {
    ...resolveConfig({}).config,
    projectRoot: root,
    idleMs: 30,
    ...overrides,
  }
  // A temp database: a landed fold summarizes into it, and a test must never
  // touch the developer's real $DSH_HOME.
  const store = createGlobalStore({ path: path.join(root, 'global-memory.db'), logger })
  const runtime = createRuntime({ ctx, config, logger, now: () => NOW, caller: modelCaller, store })
  const session = {
    id: 'session-abc123',
    header: { createdAt: NOW.getTime(), cwd: root },
    ownEvents: () => events,
  }
  let events = turnEvents(1)
  const agent = { session }
  return {
    root,
    config,
    runtime,
    session,
    agent,
    // Close the database first so the shell can recycle the fixture.
    cleanup: () => {
      store.close()
      recycleFixture('dsh-mem-sched-', root)
    },
  }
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
    })
    assert.equal(first.status, 'merged')
    assert.equal(first.remaining, 1)
    await wait(350)
    assert.equal(readPending(paths).records.length, 0)
    const daily = fs.readFileSync(paths.dailyFile(DAY), 'utf8')
    assert.match(daily, /## 把这一轮的活干完了/)
    assert.match(daily, /^\s*- \*\*结果：\*\* 合并完成。/m)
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
    assert.match(daily, /^# 2026-12-13$/m)
    assert.match(daily, /## 把这一轮的活干完了/)
  } finally {
    runtime.dispose()
    cleanup()
  }
})

test('a landed fold summarizes the project into the global database', async () => {
  const { root, runtime, session, agent, cleanup } = fixture()
  try {
    runtime.onAgentCreated({ agent, source: 'startup' })
    runtime.onSessionEvent(session, turnEvents(1)[2])
    await wait(300)
    const row = runtime.store.getProject(root)
    assert.equal(row === undefined, false)
    assert.match(row.summary, /合并完成/)
    assert.equal(runtime.store.readDigest().projectCount, 1)

    // Injection is off by default: the digest exists but no reminder is produced.
    assert.equal(runtime.globalReminder(agent), undefined)
    const status = runtime.globalStatus()
    assert.equal(status.available, true)
    assert.equal(status.inject, false)
    assert.equal(status.projects, 1)
  } finally {
    runtime.dispose()
    cleanup()
  }
})

test('the digest becomes a reminder only when injection is enabled', async () => {
  const { runtime, session, agent, cleanup } = fixture({ overrides: { injectGlobalSummary: true } })
  try {
    runtime.onAgentCreated({ agent, source: 'startup' })
    runtime.onSessionEvent(session, turnEvents(1)[2])
    await wait(300)
    const reminder = runtime.globalReminder(agent)
    assert.match(reminder.text, /全局记忆/)
    assert.match(reminder.text, /最近 1 个项目/)
    assert.match(reminder.text, /合并完成/)
    // One reminder per session per digest version: the next step gets nothing.
    await runtime.preStep({ agent }, async () => ({ kind: 'continue', messages: [] }), async () => message => message)
    assert.equal(runtime.globalReminder(agent), undefined)
  } finally {
    runtime.dispose()
    cleanup()
  }
})
