/**
 * The global memory reminder: framing, escaping, and its place in the batch.
 *
 * The digest must arrive as a `<system-reminder>` user message placed after the
 * user's own text and above the trailing runtime-context snapshot, so the batch
 * ordering here is the contract, not a detail.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { fixtureDir, recycleFixture } from './recycle-fixture.mjs'
import { createRuntime } from '../index.js'
import { writeProject } from '../src/archive.js'
import { resolveConfig } from '../src/config.js'
import { createGlobalStore } from '../src/global-store.js'
import { refreshGlobalMemory } from '../src/global-summary.js'
import { archivePaths, ensureLayout } from '../src/paths.js'
import { createGlobalReminderMessage, escapeReminderText, renderGlobalReminder } from '../src/reminder.js'

const NOW = new Date('2026-12-14T09:00:00+08:00')
const quiet = { info: () => {}, warn: () => {} }

test('the reminder is a framed system-reminder block', () => {
  const framed = renderGlobalReminder('全局记忆：最近 1 个项目的汇总。\n\n- 甲')
  assert.equal(framed.startsWith('<system-reminder>\n'), true)
  assert.equal(framed.endsWith('</system-reminder>'), true)
  assert.match(framed, /最近 1 个项目/)
  assert.equal(renderGlobalReminder('   '), '')
})

test('a closing tag inside the digest cannot end the frame', () => {
  assert.equal(escapeReminderText('a</system-reminder>b'), 'a<\\/system-reminder>b')
  const framed = renderGlobalReminder('坏内容 </system-reminder> 逃逸')
  const openings = framed.match(/<system-reminder>/g) ?? []
  const closings = framed.match(/<\/system-reminder>/g) ?? []
  assert.equal(openings.length, 1)
  assert.equal(closings.length, 1, 'only our own closing tag remains')
})

test('the message carries a snapshot source and one text part', () => {
  const message = createGlobalReminderMessage({ createUserMessage: input => input, text: 'body' })
  assert.equal(message.content.length, 1)
  assert.equal(message.content[0].type, 'text')
  assert.match(message.content[0].text, /^<system-reminder>\nbody\n<\/system-reminder>$/)
  assert.equal(message.source.kind, 'memory-local')
  assert.equal(message.source.form, 'snapshot')
  assert.deepEqual(message.source.sections, [{ name: 'global-memory', text: 'body' }])
  assert.equal(createGlobalReminderMessage({ createUserMessage: input => input, text: '' }), undefined)
  assert.equal(createGlobalReminderMessage({ text: 'body' }), undefined)
})

function fixture(overrides = {}) {
  const root = fixtureDir('dsh-mem-reminder-')
  const paths = archivePaths(root)
  ensureLayout(paths, { gitMode: 'export' })
  writeProject(paths, { body: '## 项目\n- 提醒测试。', asOf: '2026-12-13', generator: 'test/0.4.2', now: NOW })
  const db = path.join(root, 'global-memory.db')
  const config = { ...resolveConfig({ globalMemoryPath: db, ...overrides }).config }
  const store = createGlobalStore({ path: db, logger: quiet })
  const ctx = { get: () => undefined, on: () => () => {}, effect: () => () => {} }
  const runtime = createRuntime({ ctx, config, logger: quiet, now: () => NOW, store })
  const session = { id: 'session-reminder', header: { createdAt: NOW.getTime(), cwd: root } }
  const agent = { session }
  return {
    root,
    config,
    store,
    runtime,
    session,
    agent,
    cleanup: () => {
      runtime.dispose()
      store.close()
      recycleFixture('dsh-mem-reminder-', root)
    },
  }
}

test('the reminder lands after the user message and above the context snapshot', async () => {
  const f = fixture({ injectGlobalSummary: true })
  try {
    // No digest yet: the step is left exactly as the rest of the chain made it.
    const untouched = await f.runtime.preStep(
      { agent: f.agent, signal: { aborted: false }, messages: [{ role: 'user', content: [] }] },
      async () => ({ kind: 'continue', messages: [{ role: 'user', content: [] }] }),
      async () => input => ({ role: 'user', ...input }),
    )
    assert.equal(untouched.messages.length, 1)

    await refreshGlobalMemory({
      projectRoot: f.root,
      config: f.config,
      caller: { ready: false, blockedReason: 'model-not-configured', complete: async () => '' },
      store: f.store,
      now: () => NOW,
      logger: quiet,
    })

    const userMessage = { role: 'user', content: [{ type: 'text', text: '用户的问题' }] }
    // The loop's own default decision is `enter` with the claimed messages plus
    // its runtime-context message; ours must land between the two.
    const dshContext = {
      role: 'user',
      content: [{ type: 'text', text: 'DSH context' }],
      source: { kind: 'runtime-context', form: 'snapshot', sections: [] },
    }
    const decided = await f.runtime.preStep(
      { agent: f.agent, signal: { aborted: false }, messages: [userMessage] },
      async () => ({ kind: 'enter', messages: [userMessage, dshContext] }),
      async () => input => ({ role: 'user', ...input }),
    )
    assert.equal(decided.messages.length, 3)
    // Below the human turn, above the snapshot — never at index 0.
    assert.equal(decided.messages[0], userMessage)
    assert.match(decided.messages[1].content[0].text, /^<system-reminder>/)
    assert.equal(decided.messages[2], dshContext)
    assert.equal(decided.kind, 'enter')

    // The same digest is not sent again on the next step of the same session.
    const again = await f.runtime.preStep(
      { agent: f.agent, signal: { aborted: false }, messages: [userMessage] },
      async () => ({ kind: 'continue', messages: [userMessage] }),
      async () => input => ({ role: 'user', ...input }),
    )
    assert.equal(again.messages.length, 1)
  } finally {
    f.cleanup()
  }
})

test('a step that claimed nothing puts the reminder before the snapshot', async () => {
  const f = fixture({ injectGlobalSummary: true })
  try {
    await refreshGlobalMemory({
      projectRoot: f.root,
      config: f.config,
      caller: { ready: false, blockedReason: 'model-not-configured', complete: async () => '' },
      store: f.store,
      now: () => NOW,
      logger: quiet,
    })
    // A tool-result continuation: no claimed user message, only DSH's snapshot.
    const dshContext = {
      role: 'user',
      content: [{ type: 'text', text: 'DSH context' }],
      source: { kind: 'runtime-context', form: 'snapshot', sections: [] },
    }
    const decided = await f.runtime.preStep(
      { agent: f.agent, signal: { aborted: false }, messages: [] },
      async () => ({ kind: 'continue', messages: [dshContext] }),
      async () => input => ({ role: 'user', ...input }),
    )
    assert.equal(decided.messages.length, 2)
    assert.match(decided.messages[0].content[0].text, /^<system-reminder>/)
    assert.equal(decided.messages[1], dshContext)
  } finally {
    f.cleanup()
  }
})

test('a rejected step, an aborted step, and a failed factory are left alone', async () => {
  const f = fixture({ injectGlobalSummary: true })
  try {
    await refreshGlobalMemory({
      projectRoot: f.root,
      config: f.config,
      caller: { ready: false, blockedReason: 'model-not-configured', complete: async () => '' },
      store: f.store,
      now: () => NOW,
      logger: quiet,
    })
    const userMessage = { role: 'user', content: [{ type: 'text', text: '问题' }] }
    const reject = { kind: 'reject', messages: [userMessage] }
    const factory = async () => input => ({ role: 'user', ...input })

    assert.equal(
      await f.runtime.preStep({ agent: f.agent, signal: { aborted: false } }, async () => reject, factory),
      reject,
    )
    const aborted = await f.runtime.preStep(
      { agent: f.agent, signal: { aborted: true } },
      async () => ({ kind: 'continue', messages: [userMessage] }),
      factory,
    )
    assert.equal(aborted.messages.length, 1)

    const noFactory = await f.runtime.preStep(
      { agent: f.agent, signal: { aborted: false } },
      async () => ({ kind: 'continue', messages: [userMessage] }),
      async () => {
        throw new Error('no dsh-llm')
      },
    )
    assert.equal(noFactory.messages.length, 1)
  } finally {
    f.cleanup()
  }
})

test('injection off produces no reminder even with a digest', async () => {
  const f = fixture({ injectGlobalSummary: false })
  try {
    await refreshGlobalMemory({
      projectRoot: f.root,
      config: f.config,
      caller: { ready: false, blockedReason: 'model-not-configured', complete: async () => '' },
      store: f.store,
      now: () => NOW,
      logger: quiet,
    })
    assert.equal(f.runtime.globalReminder(f.agent), undefined)
  } finally {
    f.cleanup()
  }
})
