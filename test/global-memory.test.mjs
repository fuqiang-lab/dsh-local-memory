import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { fixtureDir, recycleFixture } from './recycle-fixture.mjs'
import { upsertSegment, writeProject } from '../src/archive.js'
import { resolveConfig } from '../src/config.js'
import { createGlobalStore, resolveGlobalDbPath } from '../src/global-store.js'
import {
  digestSourceKey,
  describeDigest,
  localDigest,
  rebuildGlobalDigest,
  refreshGlobalMemory,
  truncateToChars,
  validateGlobalText,
} from '../src/global-summary.js'
import { archivePaths, ensureLayout } from '../src/paths.js'
import { createHostApi } from '../src/settings-api.js'

const NOW = new Date('2026-12-13T12:00:00+08:00')
const quiet = { info: () => {}, warn: () => {} }

function project(body, { asOf = '2026-12-12' } = {}) {
  const root = fixtureDir('dsh-mem-global-')
  const paths = archivePaths(root)
  ensureLayout(paths, { gitMode: 'export' })
  upsertSegment(paths, {
    day: asOf,
    address: null,
    section: '## 换成 WorkBuddy 那套记忆格式\n\n- **结果：** 一天一篇。',
    generator: 'test/0.4.0',
    now: NOW,
  })
  writeProject(paths, {
    body,
    asOf,
    generator: 'test/0.4.0',
    now: NOW,
  })
  return { root, paths, cleanup: () => recycleFixture('dsh-mem-global-', root) }
}

function dbFile() {
  const dir = fixtureDir('dsh-mem-globaldb-')
  return { file: path.join(dir, 'global-memory.db'), cleanup: () => recycleFixture('dsh-mem-globaldb-', dir) }
}

function config(overrides = {}) {
  return { ...resolveConfig(overrides).config }
}

function caller(answer, { ready = true } = {}) {
  const calls = []
  return {
    ready,
    label: 'fake/model',
    blockedReason: ready ? undefined : 'model-not-configured',
    calls,
    async complete({ system, user }) {
      calls.push({ system, user })
      return answer(user, calls.length)
    },
  }
}

test('the database path defaults to $DSH_HOME/memory and respects an override', () => {
  const home = path.join(os.tmpdir(), 'dsh-home')
  assert.equal(resolveGlobalDbPath({}, { DSH_HOME: home }), path.join(home, 'memory', 'global-memory.db'))
  assert.equal(resolveGlobalDbPath({ globalMemoryPath: 'custom/g.db' }, { DSH_HOME: home }), path.join(home, 'custom', 'g.db'))
  const explicit = path.join(os.tmpdir(), 'x.db')
  assert.equal(resolveGlobalDbPath({ globalMemoryPath: explicit }, {}), explicit)
})

test('the store keeps one summary per project and one digest, across reopens', () => {
  const db = dbFile()
  try {
    const first = createGlobalStore({ path: db.file, logger: quiet })
    assert.equal(first.available, true)
    first.upsertProject({ root: 'D:/a', title: 'A', summary: 's-a', sourceHash: 'h-a', sourceAsOf: '2026-12-01', now: NOW })
    first.upsertProject({ root: 'D:/a', title: 'A2', summary: 's-a2', sourceHash: 'h-a2', now: NOW })
    const only = first.getProject('D:/a')
    assert.equal(only.title, 'A2')
    assert.equal(only.summary, 's-a2')
    assert.equal(first.countProjects(), 1)
    first.upsertProject({ root: 'D:/b', title: 'B', summary: 's-b', sourceHash: 'h-b', now: NOW })
    first.writeDigest({ body: 'digest body', projectCount: 2, sourceKey: 'k1', now: NOW })
    first.close()

    const second = createGlobalStore({ path: db.file, logger: quiet })
    try {
      assert.equal(second.countProjects(), 2)
      assert.equal(second.readDigest().body, 'digest body')
      assert.equal(second.removeProject('D:/b'), true)
      assert.deepEqual(second.listProjects({ limit: 5 }).map(row => row.root), ['D:/a'])
    } finally {
      second.close()
    }
  } finally {
    db.cleanup()
  }
})

test('the global limits default to 500 summary chars, 5 projects, and no injection', () => {
  const resolved = resolveConfig({}).config
  assert.equal(resolved.globalSummaryChars, 500)
  assert.equal(resolved.globalDigestChars, 600)
  assert.equal(resolved.globalRecentProjects, 5)
  assert.equal(resolved.injectGlobalSummary, false)
  assert.equal(resolved.globalMemoryEnabled, true)
  assert.equal(resolveConfig({ globalSummaryChars: 1 }).config.globalSummaryChars, 50)
  assert.equal(resolveConfig({ globalSummaryChars: 9_999 }).config.globalSummaryChars, 4_000)
  assert.equal(resolveConfig({ globalRecentProjects: 0 }).config.globalRecentProjects, 5)
})

test('truncation is marked and stays inside the cap', () => {
  const long = 'x'.repeat(400)
  const cut = truncateToChars(long, 100)
  assert.equal(cut.truncated, true)
  assert.ok([...cut.text].length <= 100)
  assert.match(cut.text, /已截断 324 字/)
  const kept = truncateToChars('short', 100)
  assert.equal(kept.truncated, false)
  assert.equal(kept.text, 'short')
})

test('a global answer may not carry a level-1 heading or exceed the cap', () => {
  assert.equal(validateGlobalText('## 项目\n- x', { maxChars: 100 }), '## 项目\n- x')
  assert.throws(() => validateGlobalText('# 标题', { maxChars: 100 }), /level-1/)
  assert.throws(() => validateGlobalText('y'.repeat(200), { maxChars: 100 }), /limit/)
  assert.throws(() => validateGlobalText('   ', { maxChars: 100 }), /empty/)
  assert.throws(() => validateGlobalText('  \n## x\n  '.slice(0, 0), { maxChars: 100 }), /empty/)
})

test('one project summary is stored and the digest is condensed from it', async () => {
  const { root, cleanup } = project('## 项目\n- 本地记忆插件。\n## 决策\n- 零依赖。')
  const db = dbFile()
  const store = createGlobalStore({ path: db.file, logger: quiet })
  try {
    const model = caller(() => '本地记忆插件：零依赖，Markdown 归档。')
    const result = await refreshGlobalMemory({
      projectRoot: root,
      config: config({ globalSummaryChars: 500 }),
      caller: model,
      store,
      now: () => NOW,
      logger: quiet,
    })
    assert.equal(result.status, 'done')
    assert.equal(result.project, 'summarized')
    assert.equal(result.digest, 'digested')
    assert.equal(model.calls.length, 2)

    const row = store.getProject(root)
    assert.match(row.summary, /零依赖/)
    assert.equal(row.summaryChars, [...row.summary].length)
    assert.match(store.readDigest().body, /零依赖/)

    // Nothing changed: the second refresh costs no model call.
    const again = await refreshGlobalMemory({
      projectRoot: root,
      config: config({ globalSummaryChars: 500 }),
      caller: model,
      store,
      now: () => NOW,
      logger: quiet,
    })
    assert.equal(again.project, 'unchanged')
    assert.equal(again.digest, 'unchanged')
    assert.equal(model.calls.length, 2)
  } finally {
    store.close()
    db.cleanup()
    cleanup()
  }
})

test('an over-long answer is retried, then stored marked and capped', async () => {
  const { root, cleanup } = project('## 项目\n- 一个很长的项目摘要来源。')
  const db = dbFile()
  const store = createGlobalStore({ path: db.file, logger: quiet })
  try {
    const model = caller(() => 'z'.repeat(2_000))
    const result = await refreshGlobalMemory({
      projectRoot: root,
      config: config({ globalSummaryChars: 120, globalDigestChars: 120 }),
      caller: model,
      store,
      now: () => NOW,
      logger: quiet,
    })
    assert.equal(result.project, 'summarized-truncated')
    assert.equal(model.calls.length >= 2, true)
    const row = store.getProject(root)
    assert.ok(row.summaryChars <= 120)
    assert.match(row.summary, /已截断/)
    assert.ok(store.readDigest().chars <= 120)
  } finally {
    store.close()
    db.cleanup()
    cleanup()
  }
})

test('without a ready model the summary and digest are local, marked excerpts', async () => {
  const { root, cleanup } = project('## 项目\n- 无模型时的原文摘要。')
  const db = dbFile()
  const store = createGlobalStore({ path: db.file, logger: quiet })
  try {
    const model = caller(() => 'unused', { ready: false })
    const result = await refreshGlobalMemory({
      projectRoot: root,
      config: config({ globalSummaryChars: 200 }),
      caller: model,
      store,
      now: () => NOW,
      logger: quiet,
    })
    assert.equal(result.project, 'stored-local')
    assert.equal(result.digest, 'digest-local')
    assert.equal(model.calls.length, 0)
    assert.match(store.getProject(root).summary, /无模型时的原文摘要/)
    assert.match(store.readDigest().body, /无模型时的原文摘要/)
  } finally {
    store.close()
    db.cleanup()
    cleanup()
  }
})

test('a failed refresh keeps the working summary instead of raw text', async () => {
  const { root, cleanup } = project('## 项目\n- 摘要来源。')
  const db = dbFile()
  const store = createGlobalStore({ path: db.file, logger: quiet })
  try {
    const good = caller(() => '好的旧摘要。')
    await refreshGlobalMemory({ projectRoot: root, config: config(), caller: good, store, now: () => NOW, logger: quiet })
    const failing = caller(() => {
      throw Object.assign(new Error('boom'), { code: 'timeout' })
    })
    const result = await refreshGlobalMemory({
      projectRoot: root,
      config: config(),
      caller: failing,
      store,
      now: () => NOW,
      logger: quiet,
      force: true,
    })
    assert.equal(result.project, 'summary-failed')
    assert.equal(store.getProject(root).summary, '好的旧摘要。')
  } finally {
    store.close()
    db.cleanup()
    cleanup()
  }
})

test('only the most recent projects enter the digest', async () => {
  const db = dbFile()
  const store = createGlobalStore({ path: db.file, logger: quiet })
  const roots = []
  try {
    for (let index = 1; index <= 3; index += 1) {
      store.upsertProject({
        root: `D:/p${index}`,
        title: `P${index}`,
        summary: `摘要${index}`,
        sourceHash: `h${index}`,
        now: new Date(NOW.getTime() + index * 1_000),
      })
    }
    const rows = store.listProjects({ limit: 2 })
    assert.deepEqual(rows.map(row => row.title), ['P3', 'P2'])
    const model = caller(user => `汇总：${user.includes('P3') ? '含 P3' : '不含 P3'}`)
    const result = await rebuildGlobalDigest({
      config: config({ globalRecentProjects: 2, globalDigestChars: 200 }),
      caller: model,
      store,
      now: () => NOW,
      logger: quiet,
      force: true,
    })
    assert.equal(result.status, 'digested')
    assert.equal(result.projectCount, 2)
    assert.match(store.readDigest().body, /含 P3/)
    assert.doesNotMatch(model.calls[0].user, /摘要1/)
  } finally {
    store.close()
    db.cleanup()
    roots.length = 0
  }
})

test('the digest source key tracks revisions, limits, and route', () => {
  const rows = [{ root: 'D:/a', sourceHash: 'h1' }, { root: 'D:/b', sourceHash: 'h2' }]
  const base = digestSourceKey(rows, { maxChars: 600, mode: 'model' })
  assert.equal(base, digestSourceKey(rows, { maxChars: 600, mode: 'model' }))
  assert.notEqual(base, digestSourceKey(rows, { maxChars: 400, mode: 'model' }))
  assert.notEqual(base, digestSourceKey(rows, { maxChars: 600, mode: 'local' }))
  assert.notEqual(base, digestSourceKey([rows[0], { root: 'D:/b', sourceHash: 'h3' }], { maxChars: 600, mode: 'model' }))
})

test('the injected block says how old it is and that it is not authoritative', () => {
  assert.equal(describeDigest({ digest: undefined }), '')
  const zh = describeDigest({
    digest: { body: '## 项目\n- 甲', projectCount: 3, updatedAt: '2026-12-13T12:00:00+08:00' },
  })
  assert.match(zh, /最近 3 个项目/)
  assert.match(zh, /不是权威/)
  assert.match(zh, /甲/)
  const en = describeDigest({
    digest: { body: '- A', projectCount: 2, updatedAt: '2026-12-13T12:00:00+08:00' },
    language: 'en',
  })
  assert.match(en, /2 most recent project/)
})

test('the local digest fallback is one line per project and bounded', () => {
  const rows = [
    { title: 'A', root: 'D:/a', summary: '第一行\n第二行' },
    { title: 'B', root: 'D:/b', summary: '乙' },
  ]
  const text = localDigest(rows, 200)
  assert.equal(text.split('\n').length, 2)
  assert.match(text.split('\n')[0], /第一行 第二行/)
  assert.ok([...localDigest(rows, 20)].length <= 20)
})

function settingsFixture(overrides = {}) {
  const made = project('## 项目\n- 设置页测试。')
  const db = dbFile()
  const store = createGlobalStore({ path: db.file, logger: quiet })
  const cfg = config({ globalMemoryPath: db.file, ...overrides })
  const edits = []
  const entry = { options: { id: 'memory-local', name: 'dsh-local-memory' } }
  const ctx = {
    get: name => {
      if (name === 'workspaceRegistry') {
        return {
          list: () => [{ id: 'ws-test', title: 'test-project', defaultEnvironmentId: 'env-test' }],
          environments: {
            mainDirectory: id => {
              if (id !== 'env-test') throw new Error('unknown environment')
              return made.root
            },
          },
        }
      }
      if (name === 'configEditor') {
        return {
          entries: () => [entry],
          edit: async (target, change) => {
            edits.push(change({ ...cfg }))
          },
        }
      }
      if (name === 'llm') return undefined
      return undefined
    },
  }
  const handlers = createHostApi({ ctx, config: cfg, entry, logger: quiet, store })
  const call = (method, args = {}) => handlers.get(method)(args)
  return {
    root: made.root,
    store,
    edits,
    call,
    cleanup: () => {
      store.close()
      db.cleanup()
      made.cleanup()
    },
  }
}

test('the global tab reports the database, settings, and stored summaries', async () => {
  const fixture = settingsFixture()
  try {
    const empty = await fixture.call('globalMemory')
    assert.equal(empty.available, true)
    assert.equal(empty.inject, false)
    assert.equal(empty.summaryChars, 500)
    assert.deepEqual(empty.projects, [])
    assert.equal(empty.digest, null)
    assert.equal(empty.writable, true)
  } finally {
    fixture.cleanup()
  }
})

test('saving the global settings writes the bundle row and refuses out-of-range values', async () => {
  const fixture = settingsFixture()
  try {
    const saved = await fixture.call('saveGlobalMemory', {
      inject: true,
      summaryChars: 800,
      digestChars: 900,
      recentProjects: 3,
    })
    assert.equal(saved.saved, true)
    assert.equal(fixture.edits.length, 1)
    assert.equal(fixture.edits[0].injectGlobalSummary, true)
    assert.equal(fixture.edits[0].globalSummaryChars, 800)
    assert.equal(fixture.edits[0].globalDigestChars, 900)
    assert.equal(fixture.edits[0].globalRecentProjects, 3)

    const bad = await fixture.call('saveGlobalMemory', { inject: false, summaryChars: 5 })
    assert.match(bad.problem, /50–4000/)
    assert.equal(fixture.edits.length, 1)
  } finally {
    fixture.cleanup()
  }
})

test('the page can rebuild a project summary and then the digest alone', async () => {
  const fixture = settingsFixture({ globalMemoryEnabled: true })
  try {
    // No llm service and no model config: the rebuild stores a local excerpt.
    const rebuilt = await fixture.call('refreshGlobalMemory', { projectRoot: fixture.root })
    assert.equal(rebuilt.status, 'done')
    assert.equal(rebuilt.project, 'stored-local')
    assert.equal(rebuilt.modelUsed, false)

    const listed = await fixture.call('globalMemory')
    assert.equal(listed.projects.length, 1)
    assert.match(listed.projects[0].summary, /设置页测试/)
    assert.equal(listed.digest.projectCount, 1)

    const digestOnly = await fixture.call('refreshGlobalMemory', { digestOnly: true })
    assert.equal(digestOnly.digestOnly, true)
    assert.equal(digestOnly.status, 'digest-local')

    const removed = await fixture.call('removeGlobalProject', { projectRoot: fixture.root })
    assert.equal(removed.removed, true)
    const after = await fixture.call('globalMemory')
    assert.deepEqual(after.projects, [])
    assert.equal(after.digest, null)
  } finally {
    fixture.cleanup()
  }
})

test('a local excerpt is upgraded once the model is ready again', async () => {
  const { root, cleanup } = project('## 项目\n- 先本地后模型的项目。')
  const db = dbFile()
  const store = createGlobalStore({ path: db.file, logger: quiet })
  try {
    const unready = caller(() => 'unused', { ready: false })
    await refreshGlobalMemory({
      projectRoot: root,
      config: config({ globalSummaryChars: 300 }),
      caller: unready,
      store,
      now: () => NOW,
      logger: quiet,
    })
    assert.equal(store.getProject(root).route, 'local')

    const ready = caller(() => '模型写的摘要。')
    const upgraded = await refreshGlobalMemory({
      projectRoot: root,
      config: config({ globalSummaryChars: 300 }),
      caller: ready,
      store,
      now: () => NOW,
      logger: quiet,
    })
    assert.equal(upgraded.project, 'summarized')
    assert.equal(store.getProject(root).route, 'model')
    assert.equal(store.getProject(root).summary, '模型写的摘要。')
    assert.equal(upgraded.digest, 'digested')
  } finally {
    store.close()
    db.cleanup()
    cleanup()
  }
})

test('a disabled global memory refuses writes from the page', async () => {
  const fixture = settingsFixture({ globalMemoryEnabled: false })
  try {
    const result = await fixture.call('refreshGlobalMemory', { projectRoot: fixture.root })
    assert.match(result.problem, /globalMemoryEnabled/)
    assert.equal(fixture.store.countProjects(), 0)
  } finally {
    fixture.cleanup()
  }
})
