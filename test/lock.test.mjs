import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { fixtureDir, recycleFixture } from './recycle-fixture.mjs'
import { acquireLock, acquireLockSync, readLockSync } from '../src/lock.js'

const roots = []
test.after(() => {
  for (const dir of roots) recycleFixture('dsh-mem-lock-', dir)
})

function freshLock(name) {
  const dir = fixtureDir('dsh-mem-lock-')
  roots.push(dir)
  return { dir, file: path.join(dir, `${name}.lock`) }
}

test('releasing a nested handle first still removes the lock when the last handle goes', () => {
  const { file } = freshLock('inner-first')
  const outer = acquireLockSync(file, { timeoutMs: 100 })
  const inner = acquireLockSync(file, { timeoutMs: 100 })
  inner.release()
  assert.equal(fs.existsSync(file), true, 'the outer handle still holds the lock')
  outer.release()
  assert.equal(fs.existsSync(file), false, 'the last handle removes the lock')
  assert.equal(readLockSync(file), undefined)
})

test('releasing the outer handle first does not strand the lock or its record', () => {
  const { file } = freshLock('outer-first')
  const outer = acquireLockSync(file, { timeoutMs: 100 })
  const inner = acquireLockSync(file, { timeoutMs: 100 })
  outer.release()
  assert.equal(fs.existsSync(file), true, 'the inner handle still holds the lock')
  assert.notEqual(readLockSync(file), undefined, 'the record stays readable while held')
  inner.release()
  assert.equal(fs.existsSync(file), false, 'no handle left, so no file is left')
})

test('a later acquire creates a fresh record instead of reusing a stranded one', () => {
  const { file } = freshLock('fresh-record')
  const outer = acquireLockSync(file, { timeoutMs: 100 })
  const inner = acquireLockSync(file, { timeoutMs: 100 })
  outer.release()
  inner.release()
  const again = acquireLockSync(file, { timeoutMs: 100 })
  const record = readLockSync(file)
  assert.notEqual(record, undefined)
  assert.notEqual(record.token, undefined)
  again.release()
  assert.equal(fs.existsSync(file), false)
})

test('a lock file that stays behind after a crash is taken over once expired', () => {
  const { file } = freshLock('stale')
  fs.writeFileSync(file, JSON.stringify({
    schema: 1,
    pid: 1,
    host: 'gone',
    operation: 'merge',
    acquired_at: '2020-01-01T00:00:00.000Z',
    expires_at: '2020-01-01T00:01:00.000Z',
    token: 'dead-token',
  }))
  const handle = acquireLockSync(file, { timeoutMs: 500 })
  assert.notEqual(handle, undefined, 'an expired lock is stolen')
  assert.notEqual(readLockSync(file).token, 'dead-token')
  handle.release()
  assert.equal(fs.existsSync(file), false)
})

test('a live foreign lock times out instead of being stolen, and the async acquire yields', async () => {
  const { file } = freshLock('live')
  fs.writeFileSync(file, JSON.stringify({
    schema: 1,
    pid: 4242,
    host: 'other-host',
    operation: 'merge',
    acquired_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 600_000).toISOString(),
    token: 'live-token',
  }))
  const started = Date.now()
  const blocked = await acquireLock(file, { timeoutMs: 120 })
  assert.equal(blocked, undefined)
  assert.ok(Date.now() - started >= 100, 'the budget was actually waited')
  assert.equal(readLockSync(file).token, 'live-token', 'the foreign holder still owns the file')
  const sync = acquireLockSync(file, { timeoutMs: 80, staleMs: 600_000 })
  assert.equal(sync, undefined, 'the synchronous path applies the same rule')
})

test('the async acquire joins a lock this process already holds', async () => {
  const { file } = freshLock('join')
  const held = acquireLockSync(file, { timeoutMs: 100 })
  const joined = await acquireLock(file, { timeoutMs: 100 })
  assert.notEqual(joined, undefined)
  held.release()
  assert.equal(fs.existsSync(file), true, 'the joined handle still holds it')
  joined.release()
  assert.equal(fs.existsSync(file), false)
})
