import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { fixtureDir, recycleFixture, recycleFixtureFile } from './recycle-fixture.mjs'
import { readLockSync } from '../src/lock.js'
import { archivePaths, ensureLayout } from '../src/paths.js'
import {
  appendPending,
  clearPending,
  pendingId,
  readPending,
  recoverEmergency,
} from '../src/pending.js'

function fixture() {
  const root = fixtureDir('dsh-mem-journal-')
  const paths = archivePaths(root)
  ensureLayout(paths, { gitMode: 'export' })
  return { root, paths, cleanup: () => recycleFixture('dsh-mem-journal-', root) }
}

function record(overrides = {}) {
  return {
    schema: 1,
    id: pendingId({ sessionId: 'session-a', turn: 1, part: 0, phase: 'complete' }),
    session_id: 'session-a',
    day: '2026-12-13',
    turn: 1,
    part: 0,
    phase: 'complete',
    kind: 'turn',
    reason: 'completed',
    recorded_at: '2026-12-13T04:00:00.000000Z',
    text: '[turn 1 · completed · 2026-12-13T12:00:00+08:00]',
    text_chars: 42,
    truncated: false,
    deferred: false,
    ...overrides,
  }
}

test('append writes one JSONL line and is idempotent by id', () => {
  const { paths, cleanup } = fixture()
  try {
    const first = appendPending(paths, [record()])
    assert.equal(first.status, 'appended')
    assert.equal(first.appended, 1)

    const again = appendPending(paths, [record()])
    assert.equal(again.status, 'duplicate')
    assert.equal(again.appended, 0)

    const content = fs.readFileSync(paths.pendingFile, 'utf8')
    assert.equal(content.trim().split('\n').length, 1)
    assert.deepEqual(readPending(paths).records.map(row => row.id), [record().id])
  } finally {
    cleanup()
  }
})

test('clear removes only the ids it read and preserves everything else', () => {
  const { paths, cleanup } = fixture()
  try {
    const first = record()
    const second = record({
      id: pendingId({ sessionId: 'session-a', turn: 2, part: 0, phase: 'complete' }),
      turn: 2,
    })
    appendPending(paths, [first])
    fs.appendFileSync(paths.pendingFile, '{not json}\n')
    appendPending(paths, [second])

    const result = clearPending(paths, [first.id])
    assert.equal(result.status, 'cleared')
    assert.equal(result.cleared, 1)
    assert.equal(result.kept, 2)
    assert.equal(result.badLines, 1)

    const after = readPending(paths)
    assert.deepEqual(after.records.map(row => row.id), [second.id])
    assert.equal(after.badLines.length, 1)
  } finally {
    cleanup()
  }
})

function foreignLock(paths, operation = 'merge', leaseMs = 120_000) {
  // Write the file directly: acquiring it in-process would be re-entrant and
  // therefore not simulate another process holding the lock.
  fs.writeFileSync(paths.pendingLock, JSON.stringify({
    schema: 1,
    pid: process.pid + 1,
    host: 'other',
    operation,
    acquired_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + leaseMs).toISOString(),
    token: 'foreign',
  }))
}

test('a busy journal lock sends the record to .pending.emergency', () => {
  const { paths, cleanup } = fixture()
  foreignLock(paths)
  try {
    const result = appendPending(paths, [record()], { timeoutMs: 10 })
    assert.equal(result.status, 'emergency')
    assert.equal(fs.existsSync(paths.pendingFile), false)
    assert.match(fs.readFileSync(paths.pendingEmergency, 'utf8'), /session-a/)
  } finally {
    cleanup()
  }
})

test('recoverEmergency moves records back into the journal', () => {
  const { root, paths, cleanup } = fixture()
  foreignLock(paths)
  try {
    appendPending(paths, [record()], { timeoutMs: 10 })
    recycleFixtureFile('dsh-mem-journal-', '.agents/memory/.pending.lock', root)
    const recovered = recoverEmergency(paths)
    assert.equal(recovered.status, 'recovered')
    assert.equal(recovered.recovered, 1)
    assert.equal(fs.existsSync(paths.pendingEmergency), false)
    assert.equal(readPending(paths).records.length, 1)
  } finally {
    cleanup()
  }
})

test('a torn tail from a crash does not swallow the next record', () => {
  const { paths, cleanup } = fixture()
  try {
    fs.writeFileSync(paths.pendingFile, '{"id":"sha256:torn"')
    const result = appendPending(paths, [record()])
    assert.equal(result.status, 'appended')
    const pending = readPending(paths)
    assert.equal(pending.records.length, 1)
    assert.equal(pending.badLines.length, 1)
  } finally {
    cleanup()
  }
})

test('recoverEmergency leaves the emergency file alone while the lock is busy', () => {
  const { paths, cleanup } = fixture()
  foreignLock(paths)
  try {
    appendPending(paths, [record()], { timeoutMs: 10 })
    const before = fs.readFileSync(paths.pendingEmergency, 'utf8')
    const result = recoverEmergency(paths, { timeoutMs: 10 })
    assert.equal(result.status, 'lock-busy')
    assert.equal(fs.readFileSync(paths.pendingEmergency, 'utf8'), before)
  } finally {
    cleanup()
  }
})

test('a stale lock is reclaimed instead of blocking journaling', () => {
  const { paths, cleanup } = fixture()
  try {
    fs.writeFileSync(paths.pendingLock, JSON.stringify({
      schema: 1,
      pid: 999999,
      host: 'gone',
      operation: 'merge',
      acquired_at: new Date(Date.now() - 120_000).toISOString(),
      expires_at: new Date(Date.now() - 60_000).toISOString(),
    }))
    const result = appendPending(paths, [record()], { timeoutMs: 500 })
    assert.equal(result.status, 'appended')
    assert.equal(readLockSync(paths.pendingLock), undefined)
  } finally {
    cleanup()
  }
})
