import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { fixtureDir, recycleFixture } from './recycle-fixture.mjs'
import { readDaily, upsertSegment } from '../src/archive.js'
import { resolveConfig } from '../src/config.js'
import { listSegments } from '../src/markdown.js'
import { mergeSession, selectRecords } from '../src/merge.js'
import { ModelError } from '../src/model.js'
import { archivePaths, ensureLayout } from '../src/paths.js'
import { appendPending, pendingId, readPending } from '../src/pending.js'
import { readState, updateState } from '../src/state.js'

const NOW = new Date('2026-12-13T12:00:00+08:00')
const DAY = '2026-12-13'
const SESSION = 'session-a'

function fixture(overrides = {}) {
  const root = fixtureDir('dsh-mem-merge-')
  const paths = archivePaths(root)
  ensureLayout(paths, { gitMode: 'export' })
  const config = {
    ...resolveConfig({}).config,
    ...overrides,
  }
  return { root, paths, config, cleanup: () => recycleFixture('dsh-mem-merge-', root) }
}

function record({ turn = 1, part = 0, text = 'user: 做记忆插件', phase = 'complete', kind = 'turn', id } = {}) {
  return {
    schema: 1,
    id: id ?? pendingId({ sessionId: SESSION, turn, part, phase }),
    session_id: SESSION,
    day: DAY,
    turn,
    part,
    phase,
    kind,
    reason: 'completed',
    recorded_at: `2026-12-13T04:0${turn}:00.000000Z`,
    text,
    text_chars: [...text].length,
    truncated: false,
    deferred: false,
  }
}

function caller(complete) {
  return { ready: true, label: 'fake/m', selection: { route: 'provider' }, complete }
}

async function merge(options) {
  return mergeSession({
    projectRoot: options.root,
    sessionId: SESSION,
    day: DAY,
    section: options.section ?? null,
    config: options.config,
    caller: options.caller,
    now: () => NOW,
    logger: { info: () => {}, warn: () => {} },
  })
}

/** Where the day file's first section lives, as the merge caller would read it. */
function firstAddress(paths) {
  const [segment] = listSegments(readDaily(paths, DAY).text)
  return { heading: segment.heading, ordinal: segment.ordinal }
}

test('selectRecords prefers complete over partial for the same turn', () => {
  const records = [
    record({ turn: 1, phase: 'partial', text: 'partial' }),
    record({ turn: 1, phase: 'complete', text: 'complete' }),
    record({ turn: 2, phase: 'early', text: 'early' }),
    record({ kind: 'explicit', id: 'sha256:explicit', text: '记住：x' }),
  ]
  const selected = selectRecords(records, SESSION, DAY)
  assert.deepEqual(selected.map(row => row.text), ['complete', 'early', '记住：x'])
})

test('a successful merge creates the segment and clears only the records it read', async () => {
  const { root, paths, config, cleanup } = fixture()
  try {
    const first = record()
    const second = record({ turn: 2 })
    appendPending(paths, [first, second])

    const result = await merge({
      root,
      config,
      caller: caller(async () => '## 把记忆写成 Markdown\n\n- **结果：** 决策已落盘。'),
    })
    assert.equal(result.status, 'merged')
    assert.equal(result.cleared, 2)

    const daily = readDaily(paths, DAY)
    assert.equal(daily.exists, true)
    assert.deepEqual(daily.segments.map(segment => segment.heading), ['把记忆写成 Markdown'])
    assert.match(daily.text, /决策已落盘/)
    assert.equal(readPending(paths).records.length, 0)
    assert.equal(readState(paths).last_merge.status, 'merged')
  } finally {
    cleanup()
  }
})

test('a second merge with nothing pending is a no-op', async () => {
  const { root, paths, config, cleanup } = fixture()
  try {
    appendPending(paths, [record()])
    await merge({ root, config, caller: caller(async () => '## 先写一节\n\n- x.') })
    const second = await merge({ root, config, caller: caller(async () => '## 再写一节\n\n- y.') })
    assert.equal(second.status, 'nothing-to-merge')
    assert.match(readDaily(paths, DAY).text, /- x\./)
  } finally {
    cleanup()
  }
})

test('a model failure keeps both the old segment and the pending record', async () => {
  const { root, paths, config, cleanup } = fixture()
  try {
    upsertSegment(paths, { day: DAY, address: null, section: '## 归档骨架\n\n- **结果：** 旧。', now: NOW, generator: 'test' })
    appendPending(paths, [record()])
    const result = await merge({
      root,
      section: firstAddress(paths),
      config,
      caller: caller(async () => { throw new ModelError('down', { code: 'unreachable' }) }),
    })
    assert.equal(result.status, 'model-failed')
    assert.match(readDaily(paths, DAY).text, /旧。/)
    assert.equal(readPending(paths).records.length, 1)
    assert.equal(readState(paths).last_merge.status, 'model-failed')
  } finally {
    cleanup()
  }
})

test('invalid output is re-asked once, then written', async () => {
  const { root, paths, config, cleanup } = fixture()
  try {
    appendPending(paths, [record()])
    let calls = 0
    const result = await merge({
      root,
      config,
      caller: caller(async () => {
        calls += 1
        return calls === 1 ? '# 一级标题\n' : '## 第二次才合规\n\n- **结果：** 写成了一节。'
      }),
    })
    assert.equal(result.status, 'merged')
    assert.equal(result.calls, 2)
    assert.match(readDaily(paths, DAY).text, /写成了一节/)
  } finally {
    cleanup()
  }
})

test('two invalid answers leave pending untouched', async () => {
  const { root, paths, config, cleanup } = fixture()
  try {
    appendPending(paths, [record()])
    const result = await merge({
      root,
      config,
      caller: caller(async () => '## 一节\n\n- x.\n\n## 又一节\n\n- y.'),
    })
    assert.equal(result.status, 'rejected')
    assert.equal(result.error, 'EXTRA_TITLE')
    assert.equal(readPending(paths).records.length, 1)
    assert.equal(readDaily(paths, DAY).exists, false)
  } finally {
    cleanup()
  }
})

test('an edited target segment is reported as a conflict, never overwritten', async () => {
  const { root, paths, config, cleanup } = fixture()
  try {
    upsertSegment(paths, { day: DAY, address: null, section: '## 归档骨架\n\n- **结果：** 初始。', now: NOW, generator: 'test' })
    const address = firstAddress(paths)
    appendPending(paths, [record()])
    const result = await merge({
      root,
      section: address,
      config,
      caller: caller(async () => {
        upsertSegment(paths, { day: DAY, address, section: '## 归档骨架\n\n- **结果：** 人工编辑。', now: NOW, generator: 'test' })
        return '## 归档骨架\n\n- **结果：** 模型输出。'
      }),
    })
    assert.equal(result.status, 'conflict')
    assert.match(readDaily(paths, DAY).text, /人工编辑/)
    assert.doesNotMatch(readDaily(paths, DAY).text, /模型输出/)
    assert.equal(readPending(paths).records.length, 1)
  } finally {
    cleanup()
  }
})

test('a turn recorded during the model call is not cleared', async () => {
  const { root, paths, config, cleanup } = fixture()
  try {
    appendPending(paths, [record({ turn: 1 })])
    const later = record({ turn: 2 })
    const result = await merge({
      root,
      config,
      caller: caller(async () => {
        appendPending(paths, [later])
        return '## 补记一轮\n\n- **结果：** 记下了。'
      }),
    })
    assert.equal(result.status, 'merged')
    const remaining = readPending(paths).records
    assert.deepEqual(remaining.map(row => row.id), [later.id])
  } finally {
    cleanup()
  }
})

test('a prompt that cannot fit is refused without writing or clearing', async () => {
  const { root, paths, config, cleanup } = fixture({ maxPromptChars: 80 })
  try {
    appendPending(paths, [record()])
    const result = await merge({ root, config, caller: caller(async () => '## 写不下\n\n- x.') })
    assert.equal(result.status, 'input-too-large')
    assert.equal(readPending(paths).records.length, 1)
    assert.equal(readDaily(paths, DAY).exists, false)
  } finally {
    cleanup()
  }
})

test('an explicit record duplicating a turn message is sent once', async () => {
  const { root, paths, config, cleanup } = fixture()
  try {
    const turn = record({ turn: 1, text: 'user[msg-9]: 记住：部署在周五' })
    const explicit = record({
      kind: 'explicit',
      id: 'sha256:explicit',
      turn: 0,
      text: '[explicit · t]\n部署在周五',
    })
    explicit.message_id = 'msg-9'
    appendPending(paths, [turn, explicit])
    let sent = ''
    const result = await merge({
      root,
      config,
      caller: caller(async ({ user }) => {
        sent = user
        return '## 上线时间定在周五\n\n- **结果：** 周五部署。'
      }),
    })
    assert.equal(result.status, 'merged')
    assert.doesNotMatch(sent, /显式记忆/)
    assert.equal(readPending(paths).records.length, 0)
  } finally {
    cleanup()
  }
})

test('pending larger than one prompt is drained in batches', async () => {
  const { root, paths, config, cleanup } = fixture()
  try {
    const first = record({ turn: 1, text: `user: ${'a'.repeat(500)}` })
    const second = record({ turn: 2, text: `user: ${'b'.repeat(500)}` })
    appendPending(paths, [first, second])
    const limited = { ...config, maxPromptChars: 1_600 }
    const one = await merge({ root, config: limited, caller: caller(async () => '## 第一批\n\n- 第一批。') })
    assert.equal(one.status, 'merged')
    assert.equal(one.remaining, 1)
    const two = await merge({ root, config: limited, caller: caller(async () => '## 第二批\n\n- 第二批。') })
    assert.equal(two.status, 'merged')
    assert.equal(two.remaining, 0)
    assert.match(readDaily(paths, DAY).text, /第二批/)
  } finally {
    cleanup()
  }
})

test('a foreign project lock reports lock-busy without touching files', async () => {
  const { root, paths, config, cleanup } = fixture({ projectLockMs: 20 })
  try {
    appendPending(paths, [record()])
    fs.writeFileSync(paths.lockFile, JSON.stringify({
      schema: 1,
      pid: process.pid + 1,
      host: 'other',
      operation: 'merge',
      acquired_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      token: 'foreign',
    }))
    const result = await merge({ root, config, caller: caller(async () => '## 抢不到锁\n\n- x.') })
    assert.equal(result.status, 'lock-busy')
    assert.equal(readPending(paths).records.length, 1)
  } finally {
    cleanup()
  }
})

test('a spent daily budget stops the merge before any model call', async () => {
  const { root, paths, config, cleanup } = fixture({ dailyCallBudget: 2 })
  try {
    appendPending(paths, [record()])
    updateState(paths, state => {
      state.usage['2026-12-13'] = { calls: 2, tokens: 0 }
    })
    let called = 0
    const result = await merge({
      root,
      config,
      caller: caller(async () => {
        called += 1
        return '## 预算用光\n\n- x.'
      }),
    })
    assert.equal(result.status, 'budget-exhausted')
    assert.equal(called, 0, 'no model call was made')
    assert.equal(readPending(paths).records.length, 1, 'the turn is still pending')
    assert.equal(readState(paths).last_merge.status, 'budget-exhausted')
    assert.equal(readDaily(paths, DAY).exists, false)
  } finally {
    cleanup()
  }
})
