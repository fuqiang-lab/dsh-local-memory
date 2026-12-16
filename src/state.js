/**
 * `.state.json`: machine state only.
 *
 * Sessions and their pinned start day and section address live here; curated
 * Markdown never depends on it. A corrupt or missing state file degrades to
 * empty — it is safe to delete, as DESIGN-v2 §5.2 requires.
 */

import fs from 'node:fs'

import { readTextSync, writeFileAtomicSync } from './fsx.js'
import { acquireLockSync } from './lock.js'
import { rfc3339Local } from './time.js'

const MAX_SESSIONS = 1_000

function emptyState() {
  return {
    schema: 1,
    sessions: {},
    folded: {},
    fold_cursor: null,
    last_model: null,
    prompt_version: 'merge-v2',
    usage: {},
    attempts: {},
    last_journal: null,
  }
}

/** Read state, tolerating every kind of damage. */
export function readState(paths) {
  const text = readTextSync(paths.stateFile)
  if (text === undefined) return emptyState()
  try {
    const parsed = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object') return emptyState()
    return {
      ...emptyState(),
      ...parsed,
      sessions: parsed.sessions !== null && typeof parsed.sessions === 'object' ? parsed.sessions : {},
      folded: parsed.folded !== null && typeof parsed.folded === 'object' ? parsed.folded : {},
      usage: parsed.usage !== null && typeof parsed.usage === 'object' ? parsed.usage : {},
      attempts: parsed.attempts !== null && typeof parsed.attempts === 'object' ? parsed.attempts : {},
    }
  } catch {
    // Keep the damaged file for diagnosis instead of overwriting it silently.
    try {
      fs.renameSync(paths.stateFile, `${paths.stateFile}.corrupt-${Date.now()}`)
    } catch {
      // Ignore: doctor reports the missing file on the next run.
    }
    return emptyState()
  }
}

function pruneSessions(sessions) {
  const entries = Object.entries(sessions)
  if (entries.length <= MAX_SESSIONS) return sessions
  entries.sort((left, right) => String(right[1]?.last_seen ?? '').localeCompare(String(left[1]?.last_seen ?? '')))
  return Object.fromEntries(entries.slice(0, MAX_SESSIONS))
}

/** Persist state atomically; failures are best-effort because state is disposable. */
export function writeState(paths, state) {
  const next = { ...state, schema: 1, sessions: pruneSessions(state.sessions ?? {}) }
  try {
    writeFileAtomicSync(paths.stateFile, `${JSON.stringify(next, null, 2)}\n`)
    return true
  } catch {
    return false
  }
}

/**
 * Read-modify-write one piece of state under `.state.lock`.
 *
 * Three writers touch this file from different paths — the synchronous turn
 * handler, the merge, and the fold — so an unlocked read-modify-write loses
 * whichever update landed in between (a lost `start_day` moves a session to
 * another day file; a lost `folded` entry folds the day twice). The lock is
 * short-lived and best-effort: if it stays busy past `timeoutMs` the write
 * still happens, because state is disposable and a dropped update is worse.
 *
 * @param {(state: object) => object|void} mutate changes `state` in place, or
 *   returns the state to write
 * @returns {object} the state that was written
 */
export function updateState(paths, mutate, { timeoutMs = 2_000 } = {}) {
  let lock
  try {
    lock = acquireLockSync(paths.stateLock, {
      operation: 'state',
      timeoutMs,
      staleMs: 30_000,
      retryMs: 20,
      leaseMs: 60_000,
    })
  } catch {
    lock = undefined
  }
  try {
    const state = readState(paths)
    const returned = mutate(state)
    const next = returned === undefined || returned === null ? state : returned
    writeState(paths, next)
    return next
  } finally {
    lock?.release()
  }
}

/** Model calls already spent on one local day. */
export function usageForDay(state, day) {
  return Number(state?.usage?.[day]?.calls ?? 0)
}

/**
 * Normalise a section address read back from the state file.
 *
 * A section is addressed by its title plus how many earlier sections carry the
 * same title. The title is the model's own words, so anything that is not a
 * non-empty string means "no section yet" rather than an error.
 */
export function normalizeSection(value) {
  if (value === null || typeof value !== 'object') return null
  const heading = typeof value.heading === 'string' ? value.heading : ''
  if (heading === '') return null
  const raw = Number(value.ordinal ?? 0)
  const ordinal = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0
  return { heading, ordinal }
}

/** Where one session's section lives in its day file; null for a new one. */
export function sectionOf(state, sessionId) {
  return normalizeSection(state?.sessions?.[sessionId]?.section)
}

/**
 * Pin a session's start day, section address, and project root the first time it
 * is seen.
 *
 * `start_day` never changes afterwards: the day decides which file the session's
 * turns belong to. `section` stays null until the first merge writes a heading,
 * because only the model names the section (DESIGN-v2 §6.3).
 */
export function pinSession(paths, { sessionId, day, section, projectRoot, now = new Date() }, { timeoutMs } = {}) {
  let created = false
  let record
  const state = updateState(paths, current => {
    const existing = current.sessions[sessionId] ?? {}
    record = {
      start_day: existing.start_day ?? day,
      section: normalizeSection(existing.section) ?? normalizeSection(section),
      project_root: existing.project_root ?? projectRoot,
      last_seen: rfc3339Local(now),
    }
    created = existing.start_day === undefined
    current.sessions[sessionId] = record
  }, { timeoutMs })
  return { record, created, state }
}

/** One session's persisted mapping, or undefined. */
export function sessionRecord(paths, sessionId) {
  return readState(paths).sessions[sessionId]
}

/** Record the outcome of one journal append for the status surface. */
export function noteJournal(paths, { sessionId, day, turns, status, now = new Date() }, { timeoutMs } = {}) {
  updateState(paths, state => {
    state.last_journal = {
      at: rfc3339Local(now),
      session_id: sessionId,
      day,
      turns,
      status,
    }
    const existing = state.sessions[sessionId]
    state.sessions[sessionId] = {
      ...(existing ?? { start_day: day, section: null }),
      last_seen: rfc3339Local(now),
    }
  }, { timeoutMs })
}

