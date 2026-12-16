import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { fixtureDir, recycleFixture } from './recycle-fixture.mjs'
import { readProject, upsertSegment, writeProject } from '../src/archive.js'
import { resolveConfig } from '../src/config.js'
import { foldProject } from '../src/fold.js'
import { archivePaths, ensureLayout } from '../src/paths.js'
import { readState } from '../src/state.js'

const DAY = '2026-12-12'
const TODAY = '2026-12-13'
const NOW = new Date('2026-12-13T12:00:00+08:00')

function fixture(overrides = {}) {
  const root = fixtureDir('dsh-mem-fold-')
  const paths = archivePaths(root)
  ensureLayout(paths, { gitMode: 'export' })
  const config = { ...resolveConfig({}).config, ...overrides }
  return { root, paths, config, cleanup: () => recycleFixture('dsh-mem-fold-', root) }
}

function caller(complete) {
  return { ready: true, label: 'fake/m', selection: { route: 'provider' }, complete }
}

function addDay(paths, day = DAY) {
  upsertSegment(paths, {
    day,
    address: null,
    section: '## 把记忆格式换成 WorkBuddy 那套\n\n- **产物：** `.agents/memory/2026-12-12.md`。',
    generator: 'test/0.1.0',
    now: new Date('2026-12-12T10:00:00+08:00'),
  })
}

async function fold(options) {
  return foldProject({
    projectRoot: options.root,
    config: options.config,
    caller: options.caller,
    coldStartSection: options.coldStartSection ?? null,
    now: () => NOW,
    logger: { info: () => {}, warn: () => {} },
  })
}

test('a missing project with earlier day files asks for an explicit rebuild', async () => {
  const { root, paths, config, cleanup } = fixture()
  try {
    addDay(paths)
    const result = await fold({ root, config, caller: caller(async () => '## 项目\n- x.') })
    assert.equal(result.status, 'needs-rebuild')
    assert.equal(readProject(paths).exists, false)
  } finally {
    cleanup()
  }
})

test('cold start creates a provisional digest with as_of yesterday', async () => {
  const { root, paths, config, cleanup } = fixture()
  try {
    addDay(paths, TODAY)
    const result = await fold({
      root,
      config,
      caller: caller(async () => '## 项目\n- 冷启动摘要。\n## 决策\n- 用 Markdown。'),
    })
    assert.equal(result.status, 'cold-start')
    assert.equal(result.asOf, '2026-12-12')
    const project = readProject(paths)
    assert.equal(project.exists, true)
    assert.equal(project.asOf, '2026-12-12')
    assert.match(project.body, /冷启动摘要/)
    assert.equal(readState(paths).last_fold.status, 'cold-start')
  } finally {
    cleanup()
  }
})

test('a completed day is folded, as_of advances, and the hash is ledgered', async () => {
  const { root, paths, config, cleanup } = fixture()
  try {
    writeProject(paths, {
      body: '## 项目\n- 旧摘要。',
      asOf: '2026-12-11',
      generator: 'test/0.1.0',
      now: new Date('2026-12-12T09:00:00+08:00'),
    })
    addDay(paths)
    const result = await fold({
      root,
      config,
      caller: caller(async () => '## 项目\n- 新摘要。\n## 决策\n- 用 Markdown。'),
    })
    assert.equal(result.status, 'folded')
    assert.equal(result.asOf, DAY)
    const project = readProject(paths)
    assert.equal(project.asOf, DAY)
    assert.match(project.body, /新摘要/)
    const state = readState(paths)
    assert.match(state.folded[DAY], /^sha256:/)
    assert.equal(state.last_fold.status, 'folded')
  } finally {
    cleanup()
  }
})

test('multiple due days fold oldest first and advance as_of to the newest', async () => {
  const { root, paths, config, cleanup } = fixture()
  try {
    writeProject(paths, {
      body: '## 项目\n- 起点。',
      asOf: '2026-12-10',
      generator: 'test/0.1.0',
      now: new Date('2026-12-11T09:00:00+08:00'),
    })
    addDay(paths, '2026-12-11')
    addDay(paths, '2026-12-12')
    let calls = 0
    const result = await fold({
      root,
      config,
      caller: caller(async () => {
        calls += 1
        return `## 项目\n- 第 ${calls} 次。`
      }),
    })
    assert.equal(result.status, 'folded')
    assert.equal(result.asOf, '2026-12-12')
    assert.equal(calls, 2)
    const state = readState(paths)
    assert.ok(state.folded['2026-12-11'])
    assert.ok(state.folded['2026-12-12'])
    assert.match(readProject(paths).body, /第 2 次/)
  } finally {
    cleanup()
  }
})

test('refolding an edited older day never moves as_of backwards', async () => {
  const { root, paths, config, cleanup } = fixture()
  try {
    writeProject(paths, {
      body: '## 项目\n- 当前。',
      asOf: '2026-12-12',
      generator: 'test/0.1.0',
      now: new Date('2026-12-13T09:00:00+08:00'),
    })
    addDay(paths, '2026-12-11')
    addDay(paths, '2026-12-12')
    // Ledger for both days, then edit only the older one.
    const state = readState(paths)
    state.folded = {
      '2026-12-11': 'sha256:old',
      '2026-12-12': 'sha256:current',
    }
    const { writeState } = await import('../src/state.js')
    writeState(paths, state)
    upsertSegment(paths, {
      day: '2026-12-11',
      address: null,
      section: '## 旧日补记\n\n- **结果：** 旧日新增。',
      generator: 'test/0.1.0',
      now: new Date('2026-12-12T10:00:00+08:00'),
    })
    const result = await fold({ root, config, caller: caller(async () => '## 项目\n- 重折。') })
    assert.equal(result.status, 'folded')
    assert.equal(result.asOf, '2026-12-12')
    assert.equal(readProject(paths).asOf, '2026-12-12')
  } finally {
    cleanup()
  }
})

test('a day edited after folding is folded again', async () => {
  const { root, paths, config, cleanup } = fixture()
  try {
    writeProject(paths, {
      body: '## 项目\n- 旧摘要。',
      asOf: '2026-12-11',
      generator: 'test/0.1.0',
      now: new Date('2026-12-12T09:00:00+08:00'),
    })
    addDay(paths)
    let calls = 0
    const complete = async () => {
      calls += 1
      return calls === 1 ? '## 项目\n- 第一次。' : '## 项目\n- 第二次。'
    }
    assert.equal((await fold({ root, config, caller: caller(complete) })).status, 'folded')
    const unchanged = await fold({ root, config, caller: caller(complete) })
    assert.equal(unchanged.status, 'nothing-to-fold')

    upsertSegment(paths, {
      day: DAY,
      address: null,
      section: '## 又做了一遍\n\n- **结果：** 新会话。',
      generator: 'test/0.1.0',
      now: new Date('2026-12-12T11:00:00+08:00'),
    })
    const again = await fold({ root, config, caller: caller(complete) })
    assert.equal(again.status, 'folded')
    assert.equal(again.asOf, DAY)
    assert.match(readProject(paths).body, /第二次/)
  } finally {
    cleanup()
  }
})

test('invalid digest output leaves project.md untouched', async () => {
  const { root, paths, config, cleanup } = fixture()
  try {
    writeProject(paths, {
      body: '## 项目\n- 旧摘要。',
      asOf: '2026-12-11',
      generator: 'test/0.1.0',
      now: new Date('2026-12-12T09:00:00+08:00'),
    })
    addDay(paths)
    const before = readProject(paths).text
    const result = await fold({ root, config, caller: caller(async () => '# 一级标题') })
    assert.equal(result.status, 'fold-failed')
    assert.equal(readProject(paths).text, before)
    assert.equal(readState(paths).folded[DAY], undefined)
  } finally {
    cleanup()
  }
})

test('a manual edit during the model call is a conflict, not an overwrite', async () => {
  const { root, paths, config, cleanup } = fixture()
  try {
    writeProject(paths, {
      body: '## 项目\n- 旧摘要。',
      asOf: '2026-12-11',
      generator: 'test/0.1.0',
      now: new Date('2026-12-12T09:00:00+08:00'),
    })
    addDay(paths)
    const result = await fold({
      root,
      config,
      caller: caller(async () => {
        writeProject(paths, {
          body: '## 项目\n- 人工编辑。',
          asOf: '2026-12-11',
          generator: 'test/0.1.0',
          now: new Date('2026-12-12T10:00:00+08:00'),
        })
        return '## 项目\n- 模型输出。'
      }),
    })
    assert.equal(result.status, 'conflict')
    assert.match(readProject(paths).body, /人工编辑/)
    assert.doesNotMatch(readProject(paths).body, /模型输出/)
  } finally {
    cleanup()
  }
})

test('the daily call budget stops folding before any model call', async () => {
  const { root, paths, config, cleanup } = fixture({ dailyCallBudget: 0 })
  try {
    addDay(paths)
    const result = await fold({
      root,
      config,
      caller: caller(async () => assert.fail('must not call the model')),
    })
    assert.equal(result.status, 'budget-exhausted')
  } finally {
    cleanup()
  }
})
