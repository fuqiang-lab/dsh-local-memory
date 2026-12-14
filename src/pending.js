/**
 * `.pending.jsonl`: the append-only raw journal.
 *
 * This file is the crash story. A turn is written here — synchronously, with
 * `O_APPEND` and fsync — before anything tries to compact it into Markdown, so a
 * closed window or a killed process can lose at most the merge, never the turn.
 *
 * Two locks matter:
 *   - append is one atomic append under `.pending.lock`;
 *   - clear is read-modify-write under the same lock, so it cannot swallow a
 *     concurrent append;
 *   - if the lock is busy, the record goes to `.pending.emergency` instead of
 *     being dropped.
 */

import fs from 'node:fs'
import { createHash } from 'node:crypto'

import { appendDurableSync, readTextSync, writeFileAtomicSync } from './fsx.js'
import { acquireLockSync } from './lock.js'
import { SCHEMA } from './paths.js'

const MAX_INDEX_BYTES = 8_000_000

/** Per-file id index, invalidated when the file's size changes. */
const indexCache = new Map()
/** One Host may open many projects; keep the index bounded. */
const MAX_INDEX_ENTRIES = 200

function sleepSync(milliseconds) {
  const buffer = new SharedArrayBuffer(4)
  Atomics.wait(new Int32Array(buffer), 0, 0, milliseconds)
}

function hashId(input) {
  return `sha256:${createHash('sha256').update(input).digest('hex')}`
}

/** Stable identity of one journalled record: session, turn, part, phase. */
export function pendingId({ sessionId, turn, part = 0, phase = 'complete', messageId }) {
  if (messageId !== undefined) return hashId(`${sessionId}|explicit|${messageId}`)
  return hashId(`${sessionId}|${turn}|${part}|${phase}`)
}

function statSize(file) {
  try {
    return fs.statSync(file).size
  } catch {
    return -1
  }
}

function parseLine(line) {
  const value = JSON.parse(line)
  if (value === null || typeof value !== 'object') throw new Error('not an object')
  if (typeof value.id !== 'string' || value.id.length === 0) throw new Error('missing id')
  if (typeof value.session_id !== 'string') throw new Error('missing session_id')
  if (typeof value.day !== 'string') throw new Error('missing day')
  return value
}

function loadIndex(file) {
  const size = statSize(file)
  const cached = indexCache.get(file)
  if (cached !== undefined && cached.size === size) return cached
  const ids = new Set()
  const text = readTextSync(file)
  if (text !== undefined && size <= MAX_INDEX_BYTES) {
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue
      try {
        ids.add(parseLine(line).id)
      } catch {
        // Bad lines are preserved by clear and reported by doctor.
      }
    }
  }
  const entry = { size, ids }
  indexCache.set(file, entry)
  return entry
}

/**
 * Update the hot id index after this process changed the file.
 *
 * Re-reading the whole journal after every append would make one turn's cost
 * grow with the journal's size; keeping the cache hot is what holds the 500 ms
 * journal budget. A size change still forces a reload for external writers.
 */
function noteIndex(file, ids, { replace = false } = {}) {
  const entry = indexCache.get(file) ?? { size: 0, ids: new Set() }
  if (replace) entry.ids = new Set(ids)
  else for (const id of ids) entry.ids.add(id)
  entry.size = statSize(file)
  indexCache.delete(file)
  indexCache.set(file, entry)
  while (indexCache.size > MAX_INDEX_ENTRIES) {
    indexCache.delete(indexCache.keys().next().value)
  }
}

/**
 * Read the journal, keeping unparsable lines visible to the caller.
 *
 * @returns {{exists: boolean, records: object[], badLines: Array<{index: number, line: string, error: string}>, bytes: number}}
 */
export function readPending(paths) {
  const text = readTextSync(paths.pendingFile)
  if (text === undefined) return { exists: false, records: [], badLines: [], bytes: 0 }
  const records = []
  const badLines = []
  text.split('\n').forEach((line, index) => {
    if (line.trim() === '') return
    try {
      records.push(parseLine(line))
    } catch (error) {
      badLines.push({ index, line, error: error instanceof Error ? error.message : String(error) })
    }
  })
  return { exists: true, records, badLines, bytes: Buffer.byteLength(text) }
}

function serialize(records) {
  return records.map(record => `${JSON.stringify(record)}\n`).join('')
}

/**
 * Append records, skipping ids already present.
 *
 * @returns {{status: 'appended'|'emergency'|'duplicate', appended: number, skipped: number}}
 */
export function appendPending(paths, records, { timeoutMs = 200 } = {}) {
  const incoming = records.filter(record => record !== null && typeof record === 'object' && typeof record.id === 'string')
  if (incoming.length === 0) return { status: 'duplicate', appended: 0, skipped: 0 }

  const initial = loadIndex(paths.pendingFile)
  const fresh = []
  const seen = new Set()
  for (const record of incoming) {
    if (initial.ids.has(record.id) || seen.has(record.id)) continue
    seen.add(record.id)
    fresh.push(record)
  }
  if (fresh.length === 0) return { status: 'duplicate', appended: 0, skipped: incoming.length }

  const lock = acquireLockSync(paths.pendingLock, {
    operation: 'journal',
    timeoutMs,
    staleMs: 60_000,
    retryMs: 25,
    leaseMs: 120_000,
  })
  if (lock === undefined) {
    // Do not lose the turn because the merge side is holding the lock.
    appendDurableSync(paths.pendingEmergency, serialize(fresh))
    return { status: 'emergency', appended: fresh.length, skipped: incoming.length - fresh.length }
  }

  try {
    // Reload after taking the lock: another process may have appended meanwhile.
    const current = loadIndex(paths.pendingFile)
    const toWrite = fresh.filter(record => !current.ids.has(record.id))
    if (toWrite.length === 0) return { status: 'duplicate', appended: 0, skipped: incoming.length }
    appendDurableSync(paths.pendingFile, serialize(toWrite))
    noteIndex(paths.pendingFile, toWrite.map(record => record.id))
    return {
      status: 'appended',
      appended: toWrite.length,
      skipped: incoming.length - toWrite.length,
    }
  } finally {
    lock.release()
  }
}

/**
 * Remove exactly the ids that a merge read.
 *
 * Unparsable lines are preserved verbatim and reported; a newly appended record
 * whose id is not in `ids` is never removed, which is what keeps a merge from
 * swallowing a turn recorded while the model was thinking.
 */
export function clearPending(paths, ids, { timeoutMs = 5_000 } = {}) {
  const remove = ids instanceof Set ? ids : new Set(ids)
  if (remove.size === 0) return { status: 'nothing-to-clear', cleared: 0, kept: 0, badLines: 0 }

  const lock = acquireLockSync(paths.pendingLock, {
    operation: 'clear',
    timeoutMs,
    staleMs: 120_000,
    retryMs: 50,
    leaseMs: 300_000,
  })
  if (lock === undefined) return { status: 'lock-busy', cleared: 0, kept: 0, badLines: 0 }

  try {
    const text = readTextSync(paths.pendingFile)
    if (text === undefined) return { status: 'cleared', cleared: 0, kept: 0, badLines: 0 }
    const kept = []
    const keptIds = []
    let cleared = 0
    let badLines = 0
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue
      let record
      try {
        record = parseLine(line)
      } catch {
        kept.push(line)
        badLines += 1
        continue
      }
      if (remove.has(record.id)) {
        cleared += 1
      } else {
        kept.push(line)
        keptIds.push(record.id)
      }
    }
    const next = kept.length === 0 ? '' : `${kept.join('\n')}\n`
    if (next !== text) writeFileAtomicSync(paths.pendingFile, next)
    noteIndex(paths.pendingFile, keptIds, { replace: true })
    return { status: 'cleared', cleared, kept: kept.length, badLines }
  } finally {
    lock.release()
  }
}

/**
 * Move `.pending.emergency` records into the journal, then delete it.
 *
 * The merge happens under the journal lock in one read-modify-write, because
 * calling `appendPending` here would either re-enter the lock or — worse — write
 * a second emergency file and then delete it.
 */
export function recoverEmergency(paths, { timeoutMs = 2_000 } = {}) {
  if (readTextSync(paths.pendingEmergency) === undefined) {
    return { status: 'none', recovered: 0, kept: 0 }
  }
  const lock = acquireLockSync(paths.pendingLock, {
    operation: 'recover',
    timeoutMs,
    staleMs: 120_000,
    retryMs: 50,
    leaseMs: 300_000,
  })
  if (lock === undefined) return { status: 'lock-busy', recovered: 0, kept: 0 }

  // Claim the file by rename before reading it. A journal writer that loses the
  // lock may create a new `.pending.emergency` at the original path while this
  // one is being merged, so it cannot be deleted out from under that writer.
  const claim = `${paths.pendingEmergency}.claim-${process.pid}-${Date.now()}`
  try {
    fs.renameSync(paths.pendingEmergency, claim)
  } catch (error) {
    if (error?.code === 'ENOENT') return { status: 'none', recovered: 0, kept: 0 }
    if (error?.code === 'EBUSY' || error?.code === 'EPERM' || error?.code === 'EACCES') {
      return { status: 'busy', recovered: 0, kept: 0 }
    }
    throw error
  }

  try {
    // Let an append that already held the old handle finish before reading.
    let emergencyText = readTextSync(claim) ?? ''
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const before = statSize(claim)
      sleepSync(10)
      if (statSize(claim) === before) break
      emergencyText = readTextSync(claim) ?? emergencyText
    }

    const pendingText = readTextSync(paths.pendingFile) ?? ''
    const known = new Set()
    for (const line of pendingText.split('\n')) {
      if (line.trim() === '') continue
      try {
        known.add(parseLine(line).id)
      } catch {
        // Bad lines in the journal are preserved by clear and reported by doctor.
      }
    }

    const fresh = []
    const bad = []
    for (const line of emergencyText.split('\n')) {
      if (line.trim() === '') continue
      try {
        const record = parseLine(line)
        if (known.has(record.id)) continue
        known.add(record.id)
        fresh.push(record)
      } catch {
        bad.push(line)
      }
    }

    if (fresh.length > 0) {
      appendDurableSync(paths.pendingFile, serialize(fresh))
      noteIndex(paths.pendingFile, fresh.map(record => record.id))
    }
    if (bad.length > 0) {
      // Torn lines are kept beside the journal, never silently deleted.
      fs.renameSync(claim, `${paths.pendingEmergency}.bad-${Date.now()}`)
    } else {
      fs.rmSync(claim, { force: true })
    }
    return {
      status: fresh.length > 0 ? 'recovered' : 'duplicate',
      recovered: fresh.length,
      kept: bad.length,
    }
  } catch (error) {
    // Put the unmerged records back rather than leaving them in a claim file
    // that the next run will not look at.
    try {
      if (readTextSync(paths.pendingEmergency) === undefined) fs.renameSync(claim, paths.pendingEmergency)
    } catch {
      // Best effort; the claim file still holds the records.
    }
    throw error
  } finally {
    lock.release()
  }
}

/** Aggregate counts for the status surface. */
export function pendingSummary(records) {
  const bySession = new Map()
  let oldest
  let newest
  let chars = 0
  for (const record of records) {
    const key = `${record.session_id}\u0000${record.day ?? ''}`
    bySession.set(key, (bySession.get(key) ?? 0) + 1)
    chars += Number(record.text_chars ?? (typeof record.text === 'string' ? record.text.length : 0))
    const at = String(record.recorded_at ?? '')
    if (at !== '') {
      if (oldest === undefined || at < oldest) oldest = at
      if (newest === undefined || at > newest) newest = at
    }
  }
  return {
    total: records.length,
    sessions: bySession.size,
    chars,
    oldest,
    newest,
    bySession: [...bySession.entries()].map(([key, count]) => {
      const [sessionId, day] = key.split('\u0000')
      return { sessionId, day, count }
    }),
  }
}

export { SCHEMA }
