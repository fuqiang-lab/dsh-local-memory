import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createRuntime } from '../index.js'
import { readDaily, readProject, upsertSegment, writeProject } from '../src/archive.js'
import { resolveConfig } from '../src/config.js'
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mem-runtime-'))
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
  const runtime = createRuntime({ ctx, config, logger, now: () => NOW })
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
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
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
    assert.equal(state.sessions['session-abc123'].heading, 'session-abc123')
  } finally {
    cleanup()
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
    assert.match(pointer, /as_of/)
    assert.ok(pointer.includes(path.join(root, '.agents', 'memory', 'project.md')))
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
      heading: 'session-abc123',
      body: '## 决策\n- **用 Markdown。** 理由：可读。',
      generator: 'test/0.1.0',
      now: NOW,
    })
    const dailyRead = runtime.readForAgent({ session })
    assert.equal(dailyRead.found, true)
    assert.equal(dailyRead.path, '2026-12-13.md')
    assert.match(dailyRead.note, /project\.md does not exist yet/)

    writeProject(paths, {
      generator: 'test/0.1.0',
      body: '## 项目\n- 记忆插件。\n## 决策\n- 用 Markdown。',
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
      heading: 'session-abc123',
      body: '## 决策\n- x.',
      generator: 'test/0.1.0',
      now: NOW,
    })

    const status = runtime.statusForAgent({ session })
    assert.equal(status.root, root)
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
