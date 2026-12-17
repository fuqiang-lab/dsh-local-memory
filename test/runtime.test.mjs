import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { fixtureDir, recycleFixture } from './recycle-fixture.mjs'
import { createRuntime } from '../index.js'
import { readDaily, readProject, upsertSegment, writeProject } from '../src/archive.js'
import { resolveConfig } from '../src/config.js'
import { createGlobalStore } from '../src/global-store.js'
import { archivePaths, ensureLayout } from '../src/paths.js'
import { readPending } from '../src/pending.js'
import { readState } from '../src/state.js'

const NOW = new Date('2026-12-13T12:00:00+08:00')

function turnEvents(reason = 'completed') {
  return [
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    {
      type: 'user/message',
      seq: 1,
      data: { id: 'msg-1', source: { kind: 'user' }, content: [{ type: 'text', text: '做记忆插件' }] },
    },
    {
      type: 'assistant/message',
      seq: 2,
      data: { message: { role: 'assistant', content: [{ type: 'text', text: '先做存储层。' }] } },
    },
    { type: 'turn/end', seq: 3, data: { turn: 1, reason } },
  ]
}

function fixture() {
  const root = fixtureDir('dsh-mem-runtime-')
  const errors = []
  const ctx = {
    get: () => undefined,
    on: () => () => {},
    effect: () => () => {},
  }
  const logger = {
    info: () => {},
    warn: message => errors.push(String(message)),
  }
  const config = { ...resolveConfig({}).config, projectRoot: root }
  // A temp database: the runtime summarizes into it after a fold, and a test
  // must never touch the developer's real $DSH_HOME.
  const store = createGlobalStore({ path: path.join(root, 'global-memory.db'), logger })
  const runtime = createRuntime({ ctx, config, logger, now: () => NOW, store })
  const session = {
    id: 'session-abc123',
    header: { createdAt: NOW.getTime(), cwd: root },
    ownEvents: () => turnEvents(),
  }
  const agent = { id: session.id, session }
  return {
    root,
    ctx,
    errors,
    config,
    runtime,
    session,
    agent,
    // Close the database first so the shell can recycle the fixture.
    cleanup: () => {
      store.close()
      recycleFixture('dsh-mem-runtime-', root)
    },
  }
}

test('agent/created prepares README, memory dirs, and pins the session', () => {
  const { root, runtime, agent, cleanup } = fixture()
  try {
    const result = runtime.onAgentCreated({ agent })
    assert.equal(result.status, 'ready')
    const paths = archivePaths(root)
    assert.ok(fs.existsSync(paths.readmeFile))
    assert.ok(fs.existsSync(paths.memoryDir))
    const state = readState(paths)
    assert.equal(state.sessions['session-abc123'].start_day, '2026-12-13')
    assert.equal(state.sessions['session-abc123'].section, null)
  } finally {
    cleanup()
  }
})

test('the project pointer and memory_read direct reads by tool and file name, not archive location', async () => {
  for (const language of ['zh', 'en']) {
    const { runtime, session, cleanup } = fixture()
    try {
      runtime.onAgentCreated({ agent: { session } })
      const pointer = runtime.pointerForSession(session)
      assert.match(pointer, /memory_read/)
      assert.match(pointer, /YYYY-MM-DD\.md/)
      assert.match(pointer, /recentDays/)
      assert.doesNotMatch(pointer, /[a-zA-Z]:[\\/]|\.agents|[\\/]memory[\\/]/)
      runtime.onAgentCreated({ agent: { session } })
      assert.equal(runtime.pointerForSession(session), pointer)
      const read = runtime.readForAgent({ session })
      assert.equal(read.found, false)
      assert.doesNotMatch(read.note, /[a-zA-Z]:[\\/]/)
    } finally {
      cleanup()
    }
  }
})

test('the project pointer directs the model to its read tool without exposing archive locations', () => {
  for (const language of ['zh', 'en']) {
    const f = fixture({ language })
    try {
      f.runtime.onAgentCreated({ agent: { session: f.session } })
      const pointer = f.runtime.pointerForSession(f.session)
      assert.match(pointer, /memory_read/)
      assert.match(pointer, /YYYY-MM-DD\.md/)
      assert.match(pointer, /recentDays/)
      assert.doesNotMatch(pointer, /[a-zA-Z]:[\\/]|\.agents|[\\/]memory[\\/]/)
      assert.equal(pointer.includes(f.root), false)
      f.runtime.onAgentCreated({ agent: { session: f.session } })
    } finally {
      f.cleanup()
    }
  }
})

test('turn/end journals one record, and repeating the event is idempotent', () => {
  const { root, runtime, session, cleanup } = fixture()
  try {
    const events = turnEvents()
    const first = runtime.onSessionEvent(session, events[3])
    assert.equal(first.status, 'appended')
    assert.equal(first.appended, 1)

    const second = runtime.onSessionEvent(session, events[3])
    assert.equal(second.status, 'duplicate')

    const paths = archivePaths(root)
    const pending = readPending(paths)
    assert.equal(pending.records.length, 1)
    assert.equal(pending.records[0].kind, 'turn')
    assert.match(pending.records[0].text, /做记忆插件/)
    assert.equal(readState(paths).last_journal.status, 'duplicate')
  } finally {
    cleanup()
  }
})

test('the session archive root is pinned even after its cwd changes', () => {
  const { root, runtime, session, cleanup } = fixture()
  try {
    runtime.onAgentCreated({ agent: { session } })
    const events = turnEvents()
    runtime.onSessionEvent(session, events[3])

    session.header.cwd = path.join(root, 'elsewhere')
    const changed = turnEvents('aborted')
    changed[0] = { type: 'turn/start', data: { turn: 2 } }
    changed[3] = { type: 'turn/end', data: { turn: 2, reason: 'aborted' } }
    const second = runtime.onSessionEvent(session, changed[3])

    assert.equal(second.root, root)
    assert.equal(readPending(archivePaths(root)).records.length, 2)
  } finally {
    cleanup()
  }
})

test('explicit 记住 messages are journalled even without a turn/end', () => {
  const { root, runtime, session, cleanup } = fixture()
  try {
    runtime.onAgentCreated({ agent: { session } })
    const event = {
      type: 'user/message',
      seq: 9,
      data: { id: 'msg-9', source: { kind: 'user' }, content: [{ type: 'text', text: '记住：部署在周五' }] },
    }
    const result = runtime.onSessionEvent(session, event)
    assert.equal(result.status, 'appended')
    const records = readPending(archivePaths(root)).records
    assert.equal(records.length, 1)
    assert.equal(records[0].kind, 'explicit')
    assert.match(records[0].text, /部署在周五/)
  } finally {
    cleanup()
  }
})

test('the pointer names the archive only after the layout exists', () => {
  const { root, runtime, session, cleanup } = fixture()
  try {
    assert.equal(runtime.pointerForSession(session), '')
    runtime.onAgentCreated({ agent: { session } })
    const pointer = runtime.pointerForSession(session)
    assert.match(pointer, /project\.md/)
    assert.match(pointer, /按主题分节/)
    assert.equal(pointer.includes(root), false)
    assert.match(pointer, /memory_read/)
    assert.match(pointer, /YYYY-MM-DD\.md/)
  } finally {
    cleanup()
  }
})

test('memory_read falls back to the newest daily file, then to project.md', () => {
  const { root, runtime, session, cleanup } = fixture()
  try {
    runtime.onAgentCreated({ agent: { session } })
    const paths = archivePaths(root)

    const before = runtime.readForAgent({ session })
    assert.equal(before.found, false)
    assert.match(before.note, /no archive yet/)

    upsertSegment(paths, {
      day: '2026-12-13',
      address: null,
      section: '## 换成 WorkBuddy 那套记忆格式\n\n- **产物：** `.agents/memory/2026-12-13.md`。',
      generator: 'test/0.1.0',
      now: NOW,
    })
    const dailyRead = runtime.readForAgent({ session })
    assert.equal(dailyRead.found, true)
    assert.equal(dailyRead.path, '2026-12-13.md')
    assert.match(dailyRead.note, /project\.md does not exist yet/)

    writeProject(paths, {
      generator: 'test/0.1.0',
      body: '## 记忆插件\n\n- **结果：** 记忆插件落盘。',
      asOf: '2026-12-12',
      now: NOW,
    })
    const projectRead = runtime.readForAgent({ session })
    assert.equal(projectRead.found, true)
    assert.equal(projectRead.path, 'project.md')
    assert.match(projectRead.text, /记忆插件/)
  } finally {
    cleanup()
  }
})

test('memory_read rejects traversal and machine state', () => {
  const { runtime, session, cleanup } = fixture()
  try {
    assert.match(runtime.readForAgent({ session }, { path: '../secret.md' }).note, /must not contain/)
    assert.match(runtime.readForAgent({ session }, { path: '.state.json' }).note, /machine state/)
    assert.match(runtime.readForAgent({ session }, { path: 'notes.txt' }).note, /\.md/)
  } finally {
    cleanup()
  }
})

test('memory_status reports the journal and the curated files', () => {
  const { root, runtime, session, cleanup } = fixture()
  try {
    runtime.onAgentCreated({ agent: { session } })
    runtime.onSessionEvent(session, turnEvents()[3])
    const paths = archivePaths(root)
    upsertSegment(paths, {
      day: '2026-12-13',
      address: null,
      section: '## 换成 WorkBuddy 那套记忆格式\n\n- **结果：** 一天一篇。',
      generator: 'test/0.1.0',
      now: NOW,
    })

    const status = runtime.statusForAgent({ session })
    assert.equal('root' in status, false)
    assert.equal('archive' in status, false)
    assert.equal(JSON.stringify(status).includes(root), false)
    assert.equal(status.exists, true)
    assert.equal(status.pending.total, 1)
    assert.equal(status.daily.length, 1)
    assert.equal(status.project.exists, false)
    assert.equal(status.config.modelConfigured, false)

    const daily = readDaily(paths, '2026-12-13')
    assert.equal(daily.segments.length, 1)
    assert.equal(readProject(paths).exists, false)
  } finally {
    cleanup()
  }
})

test('subagent sessions are skipped by default', () => {
  const { runtime, cleanup } = fixture()
  try {
    const subagentSession = {
      id: 'session-sub',
      header: { createdAt: NOW.getTime(), cwd: process.cwd(), origin: 'subagent' },
      ownEvents: () => [],
    }
    const result = runtime.onSessionEvent(subagentSession, { type: 'turn/end', data: { turn: 1, reason: 'completed' } })
    assert.equal(result.status, 'skipped-subagent')
  } finally {
    cleanup()
  }
})

test('an existing project.md is adopted into global memory at session start', async () => {
  const { root, runtime, agent, cleanup } = fixture()
  try {
    const paths = archivePaths(root)
    ensureLayout(paths, { gitMode: 'export' })
    writeProject(paths, { body: '## 项目\n- 已经存在的归档。', asOf: '2026-12-12', generator: 'test/0.4.0', now: NOW })
    runtime.onAgentCreated({ agent, source: 'startup' })
    for (let round = 0; round < 40 && runtime.store.getProject(root) === undefined; round += 1) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    const row = runtime.store.getProject(root)
    assert.equal(row === undefined, false)
    assert.match(row.summary, /已经存在的归档/)
    assert.equal(runtime.store.readDigest().projectCount, 1)
  } finally {
    cleanup()
  }
})

test('memory_status reports an absent global database without creating it', () => {
  const { runtime, session, cleanup } = fixture()
  try {
    const status = runtime.statusForAgent({ session })
    assert.equal(status.global.created, false)
    assert.equal(status.global.projects, 0)
    assert.equal(status.global.digest, null)
    assert.equal(fs.existsSync(runtime.store.path), false)
    assert.equal(runtime.globalReminder({ session }), undefined)
  } finally {
    cleanup()
  }
})
