/**
 * Curated archive files: the daily file and `project.md`.
 *
 * The write order is the contract (DESIGN-v2 §9.2): snapshot the previous
 * section, then atomically replace the file, then — only after that — may a
 * caller clear the pending records it merged. A failure here leaves the old file
 * and the journal untouched.
 */

import fs from 'node:fs'
import path from 'node:path'

import { serializeFrontmatter, setFrontmatterFields, splitFrontmatter } from './frontmatter.js'
import { codePointLength, readTextSync, writeFileAtomicSync } from './fsx.js'
import { historySlug } from './headings.js'
import { acquireLock, acquireLockSync, LockBusyError } from './lock.js'
import {
  documentTitle,
  listSegments,
  readBody,
  replaceBody,
  replaceSegment,
  segmentBytes,
} from './markdown.js'
import { listDailyDays, SCHEMA } from './paths.js'
import { localDay, rfc3339Local, stampForFile } from './time.js'

export class DayFullError extends Error {
  constructor(day, chars, limit) {
    super(`daily archive ${day} would hold ${chars} characters (limit ${limit})`)
    this.name = 'DayFullError'
    this.code = 'DAY_FULL'
  }
}

/** The file changed between the model call and the write; never overwrite it. */
export class ProjectConflictError extends Error {
  constructor() {
    super('project.md changed since it was read')
    this.name = 'ProjectConflictError'
    this.code = 'PROJECT_CONFLICT'
  }
}

/** Ceiling on `.history/` size, so a long-lived archive cannot grow unbounded. */
const MAX_HISTORY_FILES = 2_000

/** The folded body would exceed `maxProjectChars`; the model must compress. */
export class ProjectTooLargeError extends Error {
  constructor(chars, limit) {
    super(`project.md body would hold ${chars} characters (limit ${limit})`)
    this.name = 'ProjectTooLargeError'
    this.code = 'PROJECT_TOO_LARGE'
  }
}

/**
 * Run one read-snapshot-write transaction under the project lock.
 *
 * Re-entrant by construction: a merge that already holds `.lock` and then calls
 * this writer runs inline instead of waiting on itself.
 *
 * The synchronous acquire spins the thread, so it is only correct when the
 * caller either already holds `.lock` (re-entrant, no wait at all) or can
 * afford to block briefly. Async callers use {@link withProjectLockAsync}.
 */
function withProjectLock(paths, options, operation, fn) {
  const lock = acquireLockSync(paths.lockFile, lockOptions(options, operation))
  if (lock === undefined) throw new LockBusyError(paths.lockFile, operation)
  try {
    return fn()
  } finally {
    lock.release()
  }
}

/** The same transaction, awaited: the Host's event loop is never frozen. */
async function withProjectLockAsync(paths, options, operation, fn) {
  const lock = await acquireLock(paths.lockFile, lockOptions(options, operation))
  if (lock === undefined) throw new LockBusyError(paths.lockFile, operation)
  try {
    return fn()
  } finally {
    lock.release()
  }
}

function lockOptions(options, operation) {
  const timeoutMs = options.projectLockMs ?? 30_000
  return {
    operation,
    timeoutMs,
    staleMs: options.lockStaleMs ?? 600_000,
    retryMs: 50,
    leaseMs: Math.max(60_000, timeoutMs + 30_000),
  }
}

/** Frontmatter of a new daily file, in schema order. */
export function dailyFields(day, now, generator) {
  return {
    title: day,
    type: 'daily-archive',
    created: day,
    modified: rfc3339Local(now),
    schema: SCHEMA,
    generator,
  }
}

/** The H1 every daily file carries. It is the day and nothing else. */
export function dayHeading(day) {
  return `# ${day}`
}

/** A brand-new daily file: machine frontmatter over the date heading. */
function seedDaily(day, now, generator) {
  return `${serializeFrontmatter(dailyFields(day, now, generator))}\n${dayHeading(day)}\n`
}

/** Frontmatter of a new `project.md`. */
export function projectFields({ created, asOf, now, generator }) {
  return {
    title: '项目记忆',
    type: 'project-memory',
    created,
    modified: rfc3339Local(now),
    as_of: asOf,
    schema: SCHEMA,
    generator,
  }
}

/**
 * Path of one snapshot: `<day>.<heading>.<stamp>.md`.
 *
 * The stamp is what makes a snapshot a *version* rather than a slot: the old
 * `<day>.<heading>.md` name was overwritten on every merge, so "覆盖前快照"
 * only ever held the immediately preceding revision.
 */
function historyFile(paths, day, heading, now, attempt = 0) {
  const stamp = `${stampForFile(now)}${attempt === 0 ? '' : `-${attempt}`}`
  return path.join(paths.historyDir, `${day}.${historySlug(heading)}.${stamp}.md`)
}

function snapshotFile(paths, file, content) {
  writeFileAtomicSync(file, content, { mode: 0o600 })
}

/** Which title a snapshot is filed under: the section's own, not the address. */
function sectionTitleFor(replaced, address) {
  return replaced.segment?.heading ?? address?.heading ?? 'section'
}

const HISTORY_STAMP = /^(.*)\.(\d{8}T\d{9})(?:-(\d+))?$/

/** Where a snapshot belongs for retention purposes: one group per session-day. */
function historyGroup(name) {
  const stem = name.replace(/\.md$/, '')
  const match = HISTORY_STAMP.exec(stem)
  // Files written before the stamped scheme keep their own group: they are
  // pruned by the global cap instead of being mistaken for versions of a live one.
  return match === null ? stem : match[1]
}

function historyStampOrder(name) {
  const match = HISTORY_STAMP.exec(name.replace(/\.md$/, ''))
  if (match === null) return undefined
  const counter = Number(match[3] ?? 0)
  return `${match[2]}|${String(counter).padStart(6, '0')}`
}

/**
 * Keep the newest `keep` versions of each session-day, plus a global ceiling.
 *
 * Per group is what a reader expects from "keep the last N versions": ten
 * versions of one busy session and ten of the next are both useful, while a
 * single shared file budget silently dropped whichever came second. The global
 * ceiling only exists to stop a pathological archive from growing without bound.
 */
export function pruneHistory(paths, keep, { maxFiles = MAX_HISTORY_FILES } = {}) {
  let entries
  try {
    entries = fs.readdirSync(paths.historyDir, { withFileTypes: true })
  } catch {
    return 0
  }
  const files = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const full = path.join(paths.historyDir, entry.name)
    try {
      files.push({ full, name: entry.name, mtimeMs: fs.statSync(full).mtimeMs })
    } catch {
      // A file removed while scanning is already gone.
    }
  }

  const doomed = new Set()
  const groups = new Map()
  for (const file of files) {
    const key = historyGroup(file.name)
    const list = groups.get(key)
    if (list === undefined) groups.set(key, [file])
    else list.push(file)
  }
  const limit = Math.max(1, keep)
  for (const list of groups.values()) {
    if (list.length <= limit) continue
    list.sort((left, right) => {
      const leftStamp = historyStampOrder(left.name)
      const rightStamp = historyStampOrder(right.name)
      if (leftStamp !== undefined && rightStamp !== undefined && leftStamp !== rightStamp) {
        return leftStamp < rightStamp ? 1 : -1
      }
      return right.mtimeMs - left.mtimeMs
    })
    for (const file of list.slice(limit)) doomed.add(file.full)
  }

  const survivors = files.filter(file => !doomed.has(file.full))
  if (maxFiles > 0 && survivors.length > maxFiles) {
    survivors.sort((left, right) => right.mtimeMs - left.mtimeMs)
    for (const file of survivors.slice(maxFiles)) doomed.add(file.full)
  }

  let removed = 0
  for (const full of doomed) {
    try {
      fs.rmSync(full, { force: true })
      removed += 1
    } catch {
      // Best effort.
    }
  }
  return removed
}

/** Read one daily file, or a structured miss. */
export function readDaily(paths, day) {
  const file = paths.dailyFile(day)
  const text = readTextSync(file)
  if (text === undefined) return { exists: false, day, file, text: '', fields: {}, body: '', chars: 0, segments: [] }
  const parsed = splitFrontmatter(text)
  return {
    exists: true,
    day,
    file,
    text,
    fields: parsed.fields,
    body: parsed.body,
    chars: codePointLength(text),
    segments: listSegments(text).map(segment => ({
      heading: segment.heading,
      ordinal: segment.ordinal,
      chars: codePointLength(segment.text),
    })),
  }
}

/**
 * Insert or revise one task section in its day file.
 *
 * `address` is where this session's section already lives (`{heading, ordinal}`)
 * or null for a new one; `section` is the model's whole section text, `## <title>`
 * first. A missing section is appended, never guessed at.
 *
 * @returns {{status: 'created'|'replaced'|'unchanged', file: string, chars: number, segment?: {heading: string, ordinal: number}, snapshot?: string}}
 */
export function upsertSegment(paths, options) {
  return withProjectLock(paths, options, 'merge-segment', () => upsertSegmentBody(paths, options))
}

/** The same write, awaited: for callers running on the Host's event loop. */
export async function upsertSegmentAsync(paths, options) {
  return withProjectLockAsync(paths, options, 'merge-segment', () => upsertSegmentBody(paths, options))
}

function upsertSegmentBody(paths, {
  day,
  address,
  section,
  now = new Date(),
  generator,
  historyKeep = 10,
  historyMaxFiles = MAX_HISTORY_FILES,
  maxDayChars = 262_144,
}) {
  const file = paths.dailyFile(day)
  const existingText = readTextSync(file)
  const current = existingText ?? seedDaily(day, now, generator)

  // What the section held before this write; undefined when it is new.
  const previous = segmentBytes(current, address)

  const replaced = replaceSegment(current, address, section)
  if (!replaced.changed) {
    return { status: 'unchanged', file, chars: codePointLength(current) }
  }

  const touched = setFrontmatterFields(replaced.text, { modified: rfc3339Local(now) })
  const next = touched.text
  const chars = codePointLength(next)
  if (chars > maxDayChars) throw new DayFullError(day, chars, maxDayChars)

  let snapshot
  if (previous !== undefined) {
    // Two writes inside the same millisecond must not collide: the counter keeps
    // both versions instead of letting the second silently replace the first.
    for (let attempt = 0; attempt < 100 && snapshot === undefined; attempt += 1) {
      const candidate = historyFile(paths, day, sectionTitleFor(replaced, address), now, attempt)
      if (fs.existsSync(candidate)) continue
      // Snapshot first: if this fails, the target file is not touched.
      snapshotFile(paths, candidate, previous)
      snapshot = candidate
    }
    if (snapshot === undefined) throw new Error('could not allocate a history snapshot name')
  }

  writeFileAtomicSync(file, next, { mode: 0o600 })
  pruneHistory(paths, historyKeep, { maxFiles: historyMaxFiles })
  return {
    status: previous === undefined ? 'created' : 'replaced',
    file,
    chars,
    ...(replaced.segment === undefined ? {} : { segment: replaced.segment }),
    ...(snapshot === undefined ? {} : { snapshot }),
  }
}

/** Read `project.md`, or a structured miss. */
export function readProject(paths) {
  const text = readTextSync(paths.projectFile)
  if (text === undefined) {
    return { exists: false, file: paths.projectFile, text: '', fields: {}, body: '', chars: 0 }
  }
  const parsed = splitFrontmatter(text)
  return {
    exists: true,
    file: paths.projectFile,
    text,
    fields: parsed.fields,
    body: parsed.body,
    title: documentTitle(text),
    asOf: typeof parsed.fields.as_of === 'string' ? parsed.fields.as_of : undefined,
    modified: typeof parsed.fields.modified === 'string' ? parsed.fields.modified : undefined,
    chars: codePointLength(parsed.body),
  }
}

/**
 * Replace `project.md`'s body, snapshotting the previous version first.
 *
 * The fold itself (which days, which model output) belongs to the next
 * milestone; this is the byte-safe write primitive it will use.
 */
export function writeProject(paths, options) {
  return withProjectLock(paths, options, 'fold-project', () => writeProjectBody(paths, options))
}

/** The same write, awaited: for callers running on the Host's event loop. */
export async function writeProjectAsync(paths, options) {
  return withProjectLockAsync(paths, options, 'fold-project', () => writeProjectBody(paths, options))
}

function writeProjectBody(paths, {
  body,
  asOf,
  now = new Date(),
  generator,
  historyKeep = 10,
  historyMaxFiles = MAX_HISTORY_FILES,
  maxProjectChars = 6_000,
  expectedText,
}) {
  const current = readProject(paths)
  if (expectedText !== undefined && current.text !== expectedText) throw new ProjectConflictError()
  const created = typeof current.fields.created === 'string' ? current.fields.created : localDay(now)
  const base = current.exists
    ? current.text
    : `${serializeFrontmatter(projectFields({ created, asOf, now, generator }))}\n# 项目记忆\n`
  const replaced = replaceBody(base, body)
  const touched = setFrontmatterFields(replaced.text, {
    modified: rfc3339Local(now),
    ...(asOf === undefined ? {} : { as_of: asOf }),
  })
  const next = touched.text
  const chars = codePointLength(readBody(next))
  if (chars > maxProjectChars) {
    throw new ProjectTooLargeError(chars, maxProjectChars)
  }
  let snapshot
  if (current.exists) {
    snapshot = path.join(paths.historyDir, `project.${stampForFile(now)}.md`)
    snapshotFile(paths, snapshot, current.text)
  }
  writeFileAtomicSync(paths.projectFile, next, { mode: 0o600 })
  pruneHistory(paths, historyKeep, { maxFiles: historyMaxFiles })
  return { changed: next !== current.text, chars, snapshot, file: paths.projectFile }
}

/** Overview used by `memory_status`: every curated file and its size. */
export function archiveOverview(paths) {
  const project = readProject(paths)
  const days = listDailyDays(paths).map(day => {
    const info = readDaily(paths, day)
    return { day, chars: info.chars, segments: info.segments.length }
  })
  return {
    project: {
      exists: project.exists,
      // `memory_status` is a tool result: an `undefined` field cannot survive a
      // JSON round trip, and the harness rejects such a value as invalid output.
      asOf: project.asOf ?? null,
      modified: project.modified ?? null,
      chars: project.chars,
    },
    days,
  }
}
