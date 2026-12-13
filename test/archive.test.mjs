import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  DayFullError,
  pruneHistory,
  readDaily,
  readProject,
  upsertSegment,
  writeProject,
} from '../src/archive.js'
import { archivePaths, ensureLayout } from '../src/paths.js'
import { acquireLockSync } from '../src/lock.js'
import { listSegments } from '../src/markdown.js'

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mem-archive-'))
  const paths = archivePaths(root)
  ensureLayout(paths, { gitMode: 'export' })
  return { root, paths, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}

const OPTIONS = { generator: 'test/0.1.0', historyKeep: 10 }

test('layout creates README, memory, history, and the export .gitignore', () => {
  const { paths, cleanup } = fixture()
  try {
    assert.ok(fs.existsSync(paths.readmeFile))
    assert.ok(fs.statSync(paths.memoryDir).isDirectory())
    assert.ok(fs.statSync(paths.historyDir).isDirectory())
    assert.equal(fs.readFileSync(paths.gitignoreFile, 'utf8'), '# dsh-local-memory\n*\n!.gitignore\n')
  } finally {
    cleanup()
  }
})

test('commit mode rewrites only the archive .gitignore', () => {
  const { paths, cleanup } = fixture()
  try {
    ensureLayout(paths, { gitMode: 'commit' })
    const ignored = fs.readFileSync(paths.gitignoreFile, 'utf8')
    assert.match(ignored, /\.pending\.jsonl/)
    assert.doesNotMatch(ignored, /^\*$/m)
  } finally {
    cleanup()
  }
})

test('upsertSegment creates the daily file with schema frontmatter', () => {
  const { paths, cleanup } = fixture()
  try {
    const result = upsertSegment(paths, {
      ...OPTIONS,
      day: '2026-12-13',
      heading: 'session-a',
      body: '## 决策\n- **用 Markdown。** 理由：可读。',
      now: new Date('2026-12-13T10:00:00+08:00'),
    })
    assert.equal(result.status, 'created')
    const daily = readDaily(paths, '2026-12-13')
    assert.equal(daily.exists, true)
    assert.equal(daily.fields.type, 'daily-archive')
    assert.equal(daily.fields.created, '2026-12-13')
    assert.equal(daily.fields.schema, 1)
    assert.deepEqual(listSegments(daily.text).map(segment => segment.heading), ['session-a'])
  } finally {
    cleanup()
  }
})

test('a second upsert replaces only its segment and snapshots the previous one', () => {
  const { paths, cleanup } = fixture()
  try {
    const day = '2026-12-13'
    const before = new Date('2026-12-13T10:00:00+08:00')
    const after = new Date('2026-12-13T11:00:00+08:00')
    upsertSegment(paths, { ...OPTIONS, day, heading: 'session-a', body: '## 决策\n- 旧。', now: before })
    upsertSegment(paths, { ...OPTIONS, day, heading: 'session-b', body: '## 决策\n- B。', now: before })
    const previousB = listSegments(readDaily(paths, day).text).find(segment => segment.heading === 'session-b').text

    upsertSegment(paths, { ...OPTIONS, day, heading: 'session-a', body: '## 决策\n- 新。', now: after })
    const daily = readDaily(paths, day)
    assert.match(daily.text, /# session-a\n\n## 决策\n- 新。/)
    assert.equal(listSegments(daily.text).find(segment => segment.heading === 'session-b').text, previousB)

    const snapshot = path.join(paths.historyDir, '2026-12-13.session-a.md')
    assert.ok(fs.existsSync(snapshot))
    assert.match(fs.readFileSync(snapshot, 'utf8'), /# session-a\n\n## 决策\n- 旧。/)
    assert.match(daily.text, /^modified: 2026-12-13T11:00:00\+08:00$/m)
  } finally {
    cleanup()
  }
})

test('an empty body clears the segment but keeps the heading', () => {
  const { paths, cleanup } = fixture()
  try {
    const day = '2026-12-13'
    upsertSegment(paths, { ...OPTIONS, day, heading: 'session-a', body: '## 决策\n- x.' })
    const result = upsertSegment(paths, { ...OPTIONS, day, heading: 'session-a', body: '' })
    assert.equal(result.status, 'replaced')
    assert.match(readDaily(paths, day).text, /# session-a\n$/)
  } finally {
    cleanup()
  }
})

test('a day over the size limit is refused and the file is untouched', () => {
  const { paths, cleanup } = fixture()
  try {
    const day = '2026-12-13'
    upsertSegment(paths, { ...OPTIONS, day, heading: 'session-a', body: '## 决策\n- x.' })
    const before = fs.readFileSync(paths.dailyFile(day), 'utf8')
    assert.throws(
      () => upsertSegment(paths, {
        ...OPTIONS,
        day,
        heading: 'session-b',
        body: `## 决策\n- ${'y'.repeat(400)}`,
        maxDayChars: 300,
      }),
      DayFullError,
    )
    assert.equal(fs.readFileSync(paths.dailyFile(day), 'utf8'), before)
  } finally {
    cleanup()
  }
})

test('history pruning keeps the newest snapshots', () => {
  const { paths, cleanup } = fixture()
  try {
    for (let index = 0; index < 5; index += 1) {
      const file = path.join(paths.historyDir, `old-${index}.md`)
      fs.writeFileSync(file, 'x')
      const stamp = new Date(Date.now() - (10 - index) * 1000)
      fs.utimesSync(file, stamp, stamp)
    }
    assert.equal(pruneHistory(paths, 2), 3)
    assert.equal(fs.readdirSync(paths.historyDir).length, 2)
  } finally {
    cleanup()
  }
})

test('project writers are re-entrant under an already held project lock', () => {
  const { paths, cleanup } = fixture()
  const outer = acquireLockSync(paths.lockFile, { timeoutMs: 1000, operation: 'merge' })
  assert.ok(outer)
  try {
    const result = upsertSegment(paths, {
      ...OPTIONS,
      day: '2026-12-13',
      heading: 'session-a',
      body: '## 决策\n- 在锁内写入。',
    })
    assert.equal(result.status, 'created')
    assert.ok(fs.existsSync(paths.lockFile), 'the outer lock must still be held')
  } finally {
    outer.release()
  }
  try {
    assert.equal(fs.existsSync(paths.lockFile), false)
  } finally {
    cleanup()
  }
})

test('a fresh zero-byte lock is not stolen on the create window', () => {
  const { paths, cleanup } = fixture()
  try {
    fs.writeFileSync(paths.lockFile, '')
    const acquired = acquireLockSync(paths.lockFile, { timeoutMs: 0, staleMs: 600_000 })
    assert.equal(acquired, undefined)
  } finally {
    cleanup()
  }
})

test('writeProject creates, updates as_of, and snapshots the previous version', () => {
  const { paths, cleanup } = fixture()
  try {
    const now = new Date('2026-12-13T10:00:00+08:00')
    writeProject(paths, {
      generator: 'test/0.1.0',
      body: '## 项目\n- 测试项目。',
      asOf: '2026-12-12',
      now,
    })
    let project = readProject(paths)
    assert.equal(project.exists, true)
    assert.equal(project.asOf, '2026-12-12')
    assert.equal(project.fields.type, 'project-memory')

    writeProject(paths, {
      generator: 'test/0.1.0',
      body: '## 项目\n- 更新后。',
      asOf: '2026-12-13',
      now,
    })
    project = readProject(paths)
    assert.equal(project.asOf, '2026-12-13')
    assert.match(project.body, /更新后/)
    const snapshot = path.join(paths.historyDir, 'project.2026-12-13.md')
    assert.ok(fs.existsSync(snapshot))
    assert.match(fs.readFileSync(snapshot, 'utf8'), /测试项目/)

    assert.throws(() => writeProject(paths, {
      generator: 'test/0.1.0',
      body: `## 项目\n- ${'x'.repeat(400)}`,
      asOf: '2026-12-13',
      maxProjectChars: 200,
    }))
  } finally {
    cleanup()
  }
})
