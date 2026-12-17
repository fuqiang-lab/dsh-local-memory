import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { fixtureDir, recycleFixture } from './recycle-fixture.mjs'
import { createRuntime } from '../index.js'
import { readMemory, RECENT_DAYS_MAX } from '../src/reader.js'
import { resolveConfig } from '../src/config.js'
import { archivePaths } from '../src/paths.js'
import { buildMemoryTools } from '../src/tools.js'

const ROOT = 'C:\\Users\\alice\\private-recent-project'
const SECRET = 'sk-recent-secret-4b7d'
const NOW = new Date('2026-12-17T10:00:00+08:00')

function memoryFixture() {
  const root = fixtureDir('dsh-mem-recent-')
  const paths = archivePaths(root)
  fs.mkdirSync(paths.memoryDir, { recursive: true })
  return {
    root,
    paths,
    writeDay: (day, text) => fs.writeFileSync(paths.dailyFile(day), text, 'utf8'),
    writeFile: (name, text) => fs.writeFileSync(path.join(paths.memoryDir, name), text, 'utf8'),
    cleanup: () => recycleFixture('dsh-mem-recent-', root),
  }
}

function runtimeFixture(overrides = {}) {
  const root = fixtureDir('dsh-mem-recent-')
  const errors = []
  const ctx = { get: () => undefined, on: () => () => {}, effect: () => () => {} }
  const logger = { info: () => {}, warn: message => errors.push(String(message)) }
  const config = { ...resolveConfig({
    projectRoot: root,
    globalMemoryEnabled: false,
    ...overrides,
  }).config }
  const runtime = createRuntime({ ctx, config, logger, now: () => NOW, store: undefined })
  const session = {
    id: 'session-recent123',
    header: { createdAt: NOW.getTime(), cwd: root },
    ownEvents: () => [],
  }
  const agent = { id: session.id, session }
  return {
    root,
    paths: archivePaths(root),
    runtime,
    session,
    agent,
    errors,
    cleanup: () => recycleFixture('dsh-mem-recent-', root),
  }
}

test('recentDays reads only the latest existing daily files, newest first', () => {
  assert.equal(RECENT_DAYS_MAX, 7)
  const fixture = memoryFixture()
  try {
    fixture.writeDay('2026-12-10', '# 2026-12-10\noldest')
    fixture.writeDay('2026-12-12', '# 2026-12-12\nmiddle')
    fixture.writeDay('2026-12-14', '# 2026-12-14\nnewest')
    fixture.writeFile('2026-12-13.md.bak', 'not a daily file')
    fixture.writeFile('notes.md', 'not a daily file either')
    fixture.writeFile('2026-99-99.md', 'not a real date')
    fs.writeFileSync(fixture.paths.projectFile, '# Project\nrolled-up summary', 'utf8')

    const two = readMemory({ projectRoot: fixture.root, recentDays: 2 })
    assert.equal(two.found, true)
    assert.equal(two.recentDays, 2)
    assert.equal(two.path, '')
    assert.equal(two.text, '')
    assert.deepEqual(two.documents.map(document => document.path), [
      '2026-12-14.md', '2026-12-12.md',
    ])
    assert.deepEqual(two.documents.map(document => document.text), [
      '# 2026-12-14\nnewest', '# 2026-12-12\nmiddle',
    ])
    assert.equal(two.documents.every(document => document.truncated === false), true)
    assert.deepEqual(two.omittedDays, [])
    assert.deepEqual(two.days, ['2026-12-14', '2026-12-12', '2026-12-10'])
    assert.equal(JSON.stringify(two).includes('rolled-up summary'), false)

    const more = readMemory({ projectRoot: fixture.root, recentDays: RECENT_DAYS_MAX })
    assert.deepEqual(more.documents.map(document => document.path), [
      '2026-12-14.md', '2026-12-12.md', '2026-12-10.md',
    ])
    assert.deepEqual(more.omittedDays, [])

    const project = readMemory({ projectRoot: fixture.root })
    assert.equal(project.path, 'project.md')
    assert.match(project.text, /rolled-up summary/)
    assert.equal(project.recentDays, 0)
    const one = readMemory({ projectRoot: fixture.root, relPath: '2026-12-12.md' })
    assert.equal(one.path, '2026-12-12.md')
    assert.match(one.text, /middle/)
    assert.equal(one.recentDays, 0)
  } finally {
    fixture.cleanup()
  }
})

test('recentDays rejects invalid counts and mixing it with path without falling back', () => {
  const fixture = memoryFixture()
  try {
    fixture.writeDay('2026-12-14', 'day')
    for (const recentDays of [0, 8, -1, 1.5, '2', true, Number.NaN]) {
      const result = readMemory({ projectRoot: fixture.root, recentDays })
      assert.equal(result.found, false)
      assert.equal(result.note, `recentDays must be an integer from 1 to ${RECENT_DAYS_MAX}`)
      assert.deepEqual(result.documents, [])
    }
    for (const relPath of ['2026-12-14.md', '', '   ']) {
      const result = readMemory({ projectRoot: fixture.root, relPath, recentDays: 2 })
      assert.equal(result.found, false)
      assert.equal(result.note, 'pass either path or recentDays, not both')
      assert.deepEqual(result.documents, [])
    }
  } finally {
    fixture.cleanup()
  }

  const empty = memoryFixture()
  try {
    empty.writeFile('notes.md', 'not a daily file')
    const none = readMemory({ projectRoot: empty.root, recentDays: 3 })
    assert.equal(none.found, false)
    assert.equal(none.recentDays, 3)
    assert.equal(none.note, 'no daily files are available yet')
    assert.deepEqual(none.documents, [])
  } finally {
    empty.cleanup()
  }
})

test('recentDays spends maxChars from newest to oldest and marks every cutoff', () => {
  const fixture = memoryFixture()
  try {
    fixture.writeDay('2026-12-14', 'A'.repeat(20))
    fixture.writeDay('2026-12-13', 'B'.repeat(20))
    fixture.writeDay('2026-12-12', 'C'.repeat(20))
    fixture.writeDay('2026-12-11', 'D'.repeat(20))

    const full = readMemory({ projectRoot: fixture.root, recentDays: 4, maxChars: 100 })
    assert.equal(full.documents.length, 4)
    assert.deepEqual(full.omittedDays, [])
    assert.equal(full.documents.every(document => document.truncated === false), true)
    assert.equal(full.documents.reduce((sum, document) => sum + document.totalChars, 0), 80)

    const tight = readMemory({ projectRoot: fixture.root, recentDays: 4, maxChars: 30 })
    assert.deepEqual(tight.documents.map(document => document.path), [
      '2026-12-14.md', '2026-12-13.md',
    ])
    assert.equal(tight.documents[0].text, 'A'.repeat(20))
    assert.equal(tight.documents[0].truncated, false)
    assert.equal(tight.documents[0].totalChars, 20)
    assert.equal(tight.documents[1].truncated, true)
    assert.equal(tight.documents[1].totalChars, 20)
    assert.ok(tight.documents[1].text.startsWith('B'.repeat(10)))
    assert.match(tight.documents[1].text, /truncated 10 chars/)
    assert.deepEqual(tight.omittedDays, ['2026-12-12', '2026-12-11'])

    const exact = readMemory({ projectRoot: fixture.root, recentDays: 4, maxChars: 20 })
    assert.deepEqual(exact.documents.map(document => document.path), ['2026-12-14.md'])
    assert.equal(exact.documents[0].truncated, false)
    assert.deepEqual(exact.omittedDays, ['2026-12-13', '2026-12-12', '2026-12-11'])

    const zero = readMemory({ projectRoot: fixture.root, recentDays: 2, maxChars: 0 })
    assert.equal(zero.found, false)
    assert.equal(zero.note, 'the read limit is too small to return any daily file')
    assert.deepEqual(zero.omittedDays, ['2026-12-14', '2026-12-13'])
    assert.deepEqual(zero.documents, [])
  } finally {
    fixture.cleanup()
  }
})

test('memory_read exposes recentDays, forwards it once, and renders omissions and truncation', async () => {
  const fixture = runtimeFixture({ maxReadChars: 30 })
  try {
    fixture.runtime.onAgentCreated({ agent: fixture.agent })
    for (const [day, text] of [
      ['2026-12-16', 'A'.repeat(20)],
      ['2026-12-15', 'B'.repeat(20)],
      ['2026-12-14', 'C'.repeat(20)],
    ]) {
      fs.writeFileSync(fixture.paths.dailyFile(day), text, 'utf8')
    }
    let calls = 0
    const built = buildMemoryTools({
      defineTool: options => options,
      readForAgent: (agent, args) => {
        calls += 1
        return fixture.runtime.readForAgent(agent, args)
      },
      statusForAgent: agent => fixture.runtime.statusForAgent(agent),
      readProfileForAgent: () => fixture.runtime.readProfileForAgent(),
    })
    const tool = built.find(candidate => candidate.name === 'memory_read')
    assert.equal(tool.parameters.recentDays.type, 'integer')
    assert.deepEqual(tool.parameters.recentDays.enum, [1, 2, 3, 4, 5, 6, 7])
    assert.match(tool.parameters.recentDays.description, /Cannot be combined with path/)
    assert.match(tool.parameters.path.description, /Cannot be combined with recentDays/)

    const result = await tool.execute({ recentDays: 3 }, { agent: fixture.agent })
    assert.equal(calls, 1)
    assert.equal(result.found, true)
    assert.equal(result.recentDays, 3)
    assert.deepEqual(result.documents.map(document => document.path), [
      '2026-12-16.md', '2026-12-15.md',
    ])
    assert.equal(result.documents[0].truncated, false)
    assert.equal(result.documents[1].truncated, true)
    assert.deepEqual(result.omittedDays, ['2026-12-14'])

    const text = tool.output.render({ recentDays: 3 }, result)[0].text
    assert.match(text, /^Project memory · recent daily files\nLatest 3 requested · 2 returned · 1 omitted/)
    assert.ok(text.indexOf('--- 2026-12-16.md · 20 characters ---') < text.indexOf('--- 2026-12-15.md · 20 characters, truncated to fit the read limit ---'))
    assert.match(text, /Omitted because the read limit was reached: 2026-12-14\./)
    assert.equal(text.includes('project.md'), false)
    assert.equal(text.includes(fixture.root), false)
    assert.equal(JSON.stringify(result).includes(fixture.root), false)

    const conflict = await tool.execute({ path: '2026-12-16.md', recentDays: 2 }, { agent: fixture.agent })
    assert.equal(calls, 2)
    assert.equal(conflict.found, false)
    assert.equal(conflict.note, 'pass either path or recentDays, not both')
    assert.match(tool.output.render({}, conflict)[0].text, /pass either path or recentDays, not both/)
  } finally {
    fixture.cleanup()
  }
})

test('the recent renderer fails closed and explains an empty archive in recent mode', () => {
  const built = buildMemoryTools({
    defineTool: options => options,
    readForAgent: () => ({}),
    statusForAgent: () => ({}),
    readProfileForAgent: async () => ({}),
  })
  const tool = built.find(candidate => candidate.name === 'memory_read')
  const empty = tool.output.render({ recentDays: 2 }, {
    found: false,
    recentDays: 2,
    note: 'no daily files are available yet',
  })[0].text
  assert.match(empty, /^Project memory · recent daily files\nno daily files are available yet/)
  assert.doesNotMatch(empty, /No project memory is available/)
  assert.equal(empty.includes(SECRET), false)

  const hostile = tool.output.render({}, {
    found: true,
    path: `${ROOT}\\${SECRET}.md`,
    text: SECRET,
    truncated: false,
    totalChars: 0,
    days: [ROOT, SECRET],
    recentDays: 2,
    documents: [{
      path: `${ROOT}\\${SECRET}.md`,
      text: SECRET,
      truncated: true,
      totalChars: 999,
      extra: SECRET,
    }],
    omittedDays: [ROOT, SECRET],
    note: `raw note ${ROOT} ${SECRET}`,
  })[0].text
  assert.match(hostile, /^Project memory · recent daily files\nLatest 2 requested · 0 returned/)
  assert.equal(hostile.includes(ROOT), false)
  assert.equal(hostile.includes(SECRET), false)
})
