/**
 * Lock files: one short journal lock and one project write lock.
 *
 * Windows has no dependable `flock`, so both locks are `O_CREAT|O_EXCL` files
 * carrying their owner and expiry. A valid `expires_at` is the only proof of
 * staleness; age is consulted only for a malformed (for example zero-byte)
 * lock left inside the create window. Releasing compares owner bytes so a lock
 * stolen by another process is not deleted by its previous holder, and a lock
 * already held by this process is re-entrant instead of deadlocking.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

import { ensureDirSync } from './fsx.js'

/** Thrown by a writer that needs the project lock and could not get it. */
export class LockBusyError extends Error {
  constructor(lockPath, operation) {
    super(`lock busy: ${operation} could not acquire ${lockPath}`)
    this.name = 'LockBusyError'
    this.code = 'LOCK_BUSY'
    this.lockPath = lockPath
  }
}

/**
 * Locks held by this process, keyed by resolved path, for re-entrancy.
 *
 * `handles` counts *this process's* outstanding handles by their own id, not a
 * single depth counter: a nested writer released before its outer writer must
 * not leave the file behind while the outer writer still believes it is alone.
 * The file is removed exactly when the last handle for the path is released.
 */
const heldLocks = new Map()

function sleepSync(milliseconds) {
  const buffer = new SharedArrayBuffer(4)
  Atomics.wait(new Int32Array(buffer), 0, 0, milliseconds)
}

function sleepAsync(milliseconds) {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, milliseconds)
    timer.unref?.()
  })
}

function ownerToken(record) {
  return `${record.pid}:${record.acquired_at}:${record.token}`
}

/** Read a lock file's JSON, or `undefined` when it is absent or unreadable. */
export function readLockSync(lockPath) {
  try {
    return JSON.parse(fs.readFileSync(lockPath, 'utf8'))
  } catch {
    return undefined
  }
}

function expired(record) {
  if (record === undefined || typeof record.expires_at !== 'string') return false
  const expires = Date.parse(record.expires_at)
  return Number.isFinite(expires) && expires <= Date.now()
}

function ageExceeded(lockPath, staleMs) {
  try {
    return Date.now() - fs.statSync(lockPath).mtimeMs > staleMs
  } catch {
    return false
  }
}

function tryCreate(lockPath, record) {
  let fd
  try {
    fd = fs.openSync(lockPath, 'wx', 0o600)
    fs.writeFileSync(fd, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined
    return true
  } catch (error) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        // ignore
      }
    }
    if (error?.code === 'EEXIST') return false
    throw error
  }
}

function releaseLock(lockPath, record, handleId) {
  const held = heldLocks.get(lockPath)
  if (held !== undefined) {
    held.handles.delete(handleId)
    if (held.handles.size > 0) return
    heldLocks.delete(lockPath)
  }
  try {
    const current = readLockSync(lockPath)
    if (current === undefined || ownerToken(current) === ownerToken(record)) {
      fs.rmSync(lockPath, { force: true })
    }
  } catch {
    // A failed release is reclaimed by expiry.
  }
}

let handleSeq = 0

function makeHandle(lockPath, record) {
  let released = false
  handleSeq += 1
  const handleId = `${record.token}#${handleSeq}`
  return {
    path: lockPath,
    record,
    id: handleId,
    release() {
      if (released) return
      released = true
      releaseLock(lockPath, record, handleId)
    },
  }
}

/** Join this process's already-held lock instead of waiting on ourselves. */
function joinHeld(lockPath) {
  const held = heldLocks.get(lockPath)
  if (held === undefined) return undefined
  const handle = makeHandle(lockPath, held.record)
  held.handles.add(handle.id)
  return handle
}

/**
 * One acquisition step: create the file, or take over a provably stale one.
 *
 * @returns {{done: true, handle: object} | {done: false, busy: boolean}}
 *   `busy` says the lock looks live; not busy means the caller may retry now.
 */
function step(lockPath, record, staleMs) {
  if (tryCreate(lockPath, record)) {
    const handle = makeHandle(lockPath, record)
    const held = heldLocks.get(lockPath)
    if (held === undefined) heldLocks.set(lockPath, { record, handles: new Set([handle.id]) })
    else held.handles.add(handle.id)
    return { done: true, handle }
  }

  const current = readLockSync(lockPath)
  const stealable = current === undefined
    ? ageExceeded(lockPath, staleMs)
    : expired(current) || (typeof current.expires_at !== 'string' && ageExceeded(lockPath, staleMs))
  if (!stealable) return { done: false, busy: true }

  try {
    // Re-read immediately before removing: another process may have stolen and
    // re-created the lock in between.
    const again = readLockSync(lockPath)
    if ((current === undefined && again === undefined)
      || (again !== undefined && current !== undefined && ownerToken(again) === ownerToken(current))) {
      fs.rmSync(lockPath, { force: true })
    }
  } catch {
    // Another process may have stolen it first; retry, but never without a
    // deadline: a lock that can be read but not removed must not spin forever.
  }
  return { done: false, busy: false }
}

function lockRecord({ operation, leaseMs }) {
  return {
    schema: 1,
    pid: process.pid,
    host: os.hostname(),
    operation,
    acquired_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + leaseMs).toISOString(),
    token: randomUUID(),
  }
}

/**
 * Acquire `lockPath`, waiting up to `timeoutMs`.
 *
 * The wait is synchronous (`Atomics.wait`), so this must only be used where the
 * caller can afford to block the thread for the whole budget — the journal path
 * (bounded by `pendingLockMs`) and re-entrant writers. Long waits use
 * {@link acquireLock} instead.
 *
 * @returns {{path: string, record: object, release: () => void} | undefined}
 *   `undefined` means the lock stayed busy for the whole budget.
 */
export function acquireLockSync(lockPath, {
  operation = 'write',
  timeoutMs = 30_000,
  staleMs = 600_000,
  retryMs = 50,
  leaseMs = 600_000,
} = {}) {
  ensureDirSync(path.dirname(lockPath))

  // Re-entrant: a merge that holds `.lock` and then calls a writer must not
  // wait on itself, and the inner release must not drop the outer lease.
  const joined = joinHeld(lockPath)
  if (joined !== undefined) return joined

  const deadline = Date.now() + Math.max(0, timeoutMs)
  const record = lockRecord({ operation, leaseMs })

  for (;;) {
    const result = step(lockPath, record, staleMs)
    if (result.done === true) return result.handle
    if (Date.now() >= deadline) return undefined
    if (result.busy === true) sleepSync(Math.min(retryMs, Math.max(1, deadline - Date.now())))
  }
}

/**
 * The same lock, awaited instead of spun.
 *
 * Used by the merge and fold writers: they run inside the Host's event loop, so
 * a contended lock must yield rather than freeze the whole application for the
 * length of `timeoutMs`.
 *
 * @returns {Promise<{path: string, record: object, release: () => void} | undefined>}
 */
export async function acquireLock(lockPath, {
  operation = 'write',
  timeoutMs = 30_000,
  staleMs = 600_000,
  retryMs = 50,
  leaseMs = 600_000,
} = {}) {
  ensureDirSync(path.dirname(lockPath))

  const joined = joinHeld(lockPath)
  if (joined !== undefined) return joined

  const deadline = Date.now() + Math.max(0, timeoutMs)
  const record = lockRecord({ operation, leaseMs })

  for (;;) {
    const result = step(lockPath, record, staleMs)
    if (result.done === true) return result.handle
    if (Date.now() >= deadline) return undefined
    if (result.busy === true) await sleepAsync(Math.min(retryMs, Math.max(1, deadline - Date.now())))
  }
}

