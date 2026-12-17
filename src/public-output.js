/**
 * Model-facing output boundary for the read tools.
 *
 * Raw readers and state remain unchanged for in-process callers. Everything
 * returned to a model passes through an explicit allowlist here: fresh plain
 * records and arrays only, with bounded values, fixed vocabulary and no
 * filesystem paths, session identifiers, raw notes or exception text.
 * The projections never enumerate keys of an input object.
 */

import { isDay } from './time.js'
import { RECENT_DAYS_MAX } from './reader.js'

const MAX_INTEGER = 1_000_000_000
const MAX_DAILY = 512
const STAMP = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-](\d{2}):(\d{2})))?$/
const LOGICAL_PART = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/
const PROVIDER_LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/

const JOURNAL_STATUSES = new Set(['appended', 'emergency', 'duplicate', 'error', 'skipped', 'ignored'])
const MERGE_STATUSES = new Set([
  'read-failed', 'input-too-large', 'budget-exhausted', 'model-failed', 'aborted',
  'rejected', 'lock-busy', 'conflict', 'cleared-failed', 'merged', 'day-full',
  'write-failed', 'stalled',
])
const FOLD_STATUSES = new Set([
  'needs-rebuild', 'fold-failed', 'cold-start', 'schema-error', 'budget-exhausted',
  'folded', 'fold-truncated', 'aborted', 'conflict',
])
const BLOCKED_REASONS = new Set([
  'model-not-configured', 'model-invalid', 'model-id-missing', 'base-url-invalid',
  'base-url-credentials', 'base-url-insecure', 'provider-missing', 'merge-disabled',
  'egress-not-acknowledged', 'unavailable',
])
const GLOBAL_PROBLEMS = new Set(['sqlite-unavailable', 'sqlite-open-failed'])

const FAILURE_NOTES = new Map([
  ['the project memory could not be read', 'the project memory could not be read'],
  ['the profile could not be read', 'the profile could not be read'],
])

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined
}

function count(value, max = MAX_INTEGER) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return Math.min(max, Math.floor(value))
}

function stamp(value) {
  if (typeof value !== 'string' || value.length > 64) return null
  const match = STAMP.exec(value)
  if (match === null || !isDay(match[1])) return null
  if (match[2] !== undefined) {
    if (Number(match[2]) > 23 || Number(match[3]) > 59) return null
    if (match[4] !== undefined && Number(match[4]) > 59) return null
    if (match[6] !== undefined && (Number(match[6]) > 23 || Number(match[7]) > 59)) return null
  }
  return value
}

function day(value) {
  return typeof value === 'string' && isDay(value) ? value : null
}

function truncated(value) {
  return value === true
}

/** A logical archive-relative name; absolute paths and control characters fail closed. */
function logicalArchivePath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 240) return ''
  if (value === 'project.md') return value
  if (!value.endsWith('.md') || value.includes('\\') || value.includes(':')) return ''
  const parts = value.split('/')
  if (parts.some(part => !LOGICAL_PART.test(part) || part === '.' || part === '..')) return ''
  return parts.join('/')
}

function logicalDays(value) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  for (let index = 0; index < value.length && seen.size < MAX_DAILY; index += 1) {
    const item = day(value[index])
    if (item !== null) seen.add(item)
  }
  return [...seen]
}

function failureNote(message) {
  return FAILURE_NOTES.get(message) ?? 'the memory could not be read'
}

/** A fixed explanation only; an arbitrary reader message is never copied. */
export function publicReadFailure(message) {
  return failureNote(message)
}

/** Project-memory DTO. Missing and malformed input still produces a complete JSON object. */
export function publicRead(value) {
  try {
    const raw = record(value)
    if (raw === undefined) return emptyRead()
    const found = raw.found === true
    const path = logicalArchivePath(raw.path)
    const days = logicalDays(raw.days)
    const recentDays = recentDayCount(raw.recentDays)
    const documents = publicRecentDocuments(raw.documents)
    const omittedDays = logicalDays(raw.omittedDays).slice(0, RECENT_DAYS_MAX)
    return {
      found,
      path,
      text: typeof raw.text === 'string' ? raw.text : '',
      truncated: truncated(raw.truncated),
      totalChars: count(raw.totalChars),
      days,
      recentDays,
      documents,
      omittedDays,
      note: readNote(raw.note, { found, path, days }),
    }
  } catch {
    return emptyRead()
  }
}

function emptyRead() {
  return {
    found: false,
    path: '',
    text: '',
    truncated: false,
    totalChars: 0,
    days: [],
    recentDays: 0,
    documents: [],
    omittedDays: [],
    note: 'the project memory could not be read',
  }
}

function recentDayCount(value) {
  return Number.isInteger(value) && value >= 1 && value <= RECENT_DAYS_MAX ? value : 0
}

function publicRecentDocuments(value) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  const documents = []
  for (let index = 0; index < value.length && documents.length < RECENT_DAYS_MAX; index += 1) {
    const raw = record(value[index])
    if (raw === undefined) continue
    const name = raw.path
    if (typeof name !== 'string' || !name.endsWith('.md')) continue
    const dated = day(name.slice(0, -3))
    if (dated === null || name !== `${dated}.md` || seen.has(name)) continue
    seen.add(name)
    documents.push({
      path: name,
      text: typeof raw.text === 'string' ? raw.text : '',
      truncated: truncated(raw.truncated),
      totalChars: count(raw.totalChars),
    })
  }
  return documents
}

function readNote(value, { found, path, days }) {
  if (found && path === 'project.md') {
    return days.length > 0 ? `daily files: ${days.join(', ')}` : 'no daily files yet'
  }
  if (typeof value !== 'string' || value.length > 512) return found ? '' : 'no project memory is available'
  if (value === 'project.md does not exist yet; showing the newest daily file') {
    return found && path !== '' && path !== 'project.md' ? value : ''
  }
  if (!found && value === 'no archive yet: no project.md, no daily file, and no pending turns') return value
  if (!found) {
    const pending = /^no curated archive yet; (\d+) turn\(s\) are journalled and wait for a merge$/.exec(value)
    if (pending !== null) return `no curated archive yet; ${count(Number(pending[1]))} turn(s) are journalled and wait for a merge`
    if (path !== '') {
      for (const prefix of ['not found: ', 'not readable: ', 'not a regular file: ']) {
        if (value === `${prefix}${path}`) return `${prefix}${path}`
      }
    }
    const fixed = [
      'path must be relative to .agents/memory',
      'path must not contain empty, "." or ".." segments',
      'machine state is not readable through memory_read',
      'path must name a .md file',
      'path escapes .agents/memory',
      'path escapes .agents/memory through a symlink',
      'pass either path or recentDays, not both',
      `recentDays must be an integer from 1 to ${RECENT_DAYS_MAX}`,
      'no daily files are available yet',
      'the read limit is too small to return any daily file',
    ]
    if (fixed.includes(value)) return value
    if (FAILURE_NOTES.has(value)) return value
    return 'no project memory is available'
  }
  return ''
}

/** User-profile DTO. There is no physical path or reader-note passthrough. */
export function publicProfile(value) {
  try {
    const raw = record(value)
    if (raw === undefined) return emptyProfile()
    const found = raw.found === true
    const rawNote = typeof raw.note === 'string' && raw.note.length <= 256 ? raw.note : ''
    let note = ''
    if (!found) {
      if (rawNote === 'the user has not written a profile yet' || rawNote === 'the profile file is empty') note = rawNote
      else if (rawNote === 'the profile could not be read') note = rawNote
      else note = 'no profile is available'
    }
    return {
      found,
      text: typeof raw.text === 'string' ? raw.text : '',
      truncated: truncated(raw.truncated),
      totalChars: count(raw.totalChars),
      updatedAt: stamp(raw.updatedAt),
      note,
    }
  } catch {
    return emptyProfile()
  }
}

function emptyProfile() {
  return {
    found: false,
    text: '',
    truncated: false,
    totalChars: 0,
    updatedAt: null,
    note: 'the profile could not be read',
  }
}

/** Raw `memoryStatus` to the strict, metadata-only status DTO. */
export function publicStatus(value) {
  try {
    const raw = record(value)
    if (raw === undefined) return emptyStatus()
    return {
      schema: 1,
      exists: raw.exists === true,
      project: publicProject(raw.project),
      daily: publicDaily(raw.daily),
      pending: publicPending(raw.pending),
      lastJournal: publicLastJournal(raw.lastJournal),
      lastMerge: publicLastMerge(raw.lastMerge),
      lastFold: publicLastFold(raw.lastFold),
      config: publicConfig(raw.config),
      model: publicModel(raw.model),
      global: publicGlobal(raw.global),
    }
  } catch {
    return emptyStatus()
  }
}

function emptyStatus() {
  return {
    schema: 1,
    exists: false,
    project: { exists: false, asOf: null, modified: null, chars: 0 },
    daily: [],
    pending: { total: 0, sessions: 0, chars: 0, oldest: null, newest: null, badLines: 0 },
    lastJournal: null,
    lastMerge: null,
    lastFold: null,
    config: publicConfig(undefined),
    model: null,
    global: null,
  }
}

function publicProject(value) {
  const raw = record(value)
  if (raw === undefined) return { exists: false, asOf: null, modified: null, chars: 0 }
  return {
    exists: raw.exists === true,
    asOf: day(raw.asOf),
    modified: stamp(raw.modified),
    chars: count(raw.chars),
  }
}

function publicDaily(value) {
  if (!Array.isArray(value)) return []
  const rows = []
  for (let index = 0; index < value.length && rows.length < MAX_DAILY; index += 1) {
    const raw = record(value[index])
    if (raw === undefined) continue
    const fileName = day(raw.day)
    if (fileName === null) continue
    rows.push({ day: fileName, chars: count(raw.chars), segments: count(raw.segments) })
  }
  return rows
}

function publicPending(value) {
  const raw = record(value) ?? {}
  return {
    total: count(raw.total),
    sessions: count(raw.sessions),
    chars: count(raw.chars),
    oldest: stamp(raw.oldest),
    newest: stamp(raw.newest),
    badLines: count(raw.badLines),
  }
}

function publicLastJournal(value) {
  const raw = record(value)
  if (raw === undefined) return null
  return {
    at: stamp(raw.at),
    day: day(raw.day),
    turns: count(raw.turns),
    status: JOURNAL_STATUSES.has(raw.status) ? raw.status : 'unknown',
  }
}

function publicLastMerge(value) {
  const raw = record(value)
  if (raw === undefined) return null
  return {
    at: stamp(raw.at),
    day: day(raw.day),
    status: MERGE_STATUSES.has(raw.status) ? raw.status : 'unknown',
    calls: count(raw.calls),
  }
}

function publicLastFold(value) {
  const raw = record(value)
  if (raw === undefined) return null
  return {
    at: stamp(raw.at),
    status: FOLD_STATUSES.has(raw.status) ? raw.status : 'unknown',
    as_of: day(raw.as_of),
  }
}

function publicConfig(value) {
  const raw = record(value) ?? {}
  return {
    journalEnabled: raw.journalEnabled === true,
    mergeEnabled: raw.mergeEnabled === true ? true : raw.mergeEnabled === false ? false : 'auto',
    modelConfigured: raw.modelConfigured === true,
    gitMode: raw.gitMode === 'commit' ? 'commit' : 'export',
    readPointer: raw.readPointer === true,
    profilePointer: raw.profilePointer === true,
    injectGlobalSummary: raw.injectGlobalSummary === true,
    userDirectiveEnabled: raw.userDirectiveEnabled === true,
  }
}

function safeLabel(value, configured) {
  if (value === 'not configured') return 'not configured'
  if (typeof value === 'string' && value.length <= 128 && PROVIDER_LABEL.test(value)) return value
  return configured ? 'configured' : 'not configured'
}

function publicModel(value) {
  const raw = record(value)
  if (raw === undefined) return null
  const configured = raw.configured === true
  const ready = raw.ready === true
  let blockedReason = null
  if (!ready) {
    blockedReason = BLOCKED_REASONS.has(raw.blockedReason)
      ? raw.blockedReason
      : configured ? 'unavailable' : 'model-not-configured'
  }
  return {
    configured,
    label: safeLabel(raw.label, configured),
    ready,
    blockedReason,
    mergeEnabled: raw.mergeEnabled === true,
    egressAcknowledged: raw.egressAcknowledged === true,
  }
}

function publicGlobal(value) {
  const raw = record(value)
  if (raw === undefined) return null
  const digest = record(raw.digest)
  return {
    available: raw.available === true,
    created: raw.created === true,
    problem: GLOBAL_PROBLEMS.has(raw.problem) ? raw.problem : null,
    inject: raw.inject === true,
    projects: count(raw.projects),
    digest: digest === undefined
      ? null
      : { chars: count(digest.chars), projectCount: count(digest.projectCount), updatedAt: stamp(digest.updatedAt) },
  }
}
