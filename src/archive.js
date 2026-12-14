/**
 * Curated archive files: the daily file and `project.md`.
 *
 * The write order is the contract (DESIGN-v2 §9.2): snapshot the previous
 * segment, then atomically replace the file, then — only after that — may a
 * caller clear the pending records it merged. A failure here leaves the old file
 * and the journal untouched.
 */

import fs from 'node:fs'
import path from 'node:path'

import { serializeFrontmatter, setFrontmatterFields, splitFrontmatter } from './frontmatter.js'
import { codePointLength, readTextSync, writeFileAtomicSync } from './fsx.js'
import { historySlug } from './headings.js'
import { acquireLockSync, LockBusyError } from './lock.js'
import {
  documentTitle,
  listSegments,
  readBody,
  replaceBody,
  replaceSegment,
  segmentBytes,
  SEGMENT_HEADINGS,
} from './markdown.js'
import { listDailyDays, SCHEMA } from './paths.js'
import { localDay, rfc3339Local } from './time.js'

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

/**
 * Run one read-snapshot-write transaction under the project lock.
 *
 * Re-entrant by construction: a merge that already holds `.lock` and then calls
 * this writer runs inline instead of waiting on itself.
 */
function withProjectLock(paths, options, operation, fn) {
  const lock = acquireLockSync(paths.lockFile, {
    operation,
    timeoutMs: options.projectLockMs ?? 30_000,
    staleMs: options.lockStaleMs ?? 600_000,
    retryMs: 50,
    leaseMs: Math.max(60_000, (options.projectLockMs ?? 30_000) + 30_000),
  })
  if (lock === undefined) throw new LockBusyError(paths.lockFile, operation)
  try {
    return fn()
  } finally {
    lock.release()
  }
}

/** Frontmatter of a new daily file, in schema order. */
export function dailyFields(day, now, generator) {
  return {
    title: `${day} 会话归档`,
    type: 'daily-archive',
    created: day,
    modified: rfc3339Local(now),
    schema: SCHEMA,
    generator,
  }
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

function historyFile(paths, day, heading) {
  return path.join(paths.historyDir, `${day}.${historySlug(heading)}.md`)
}

function snapshotFile(paths, file, content) {
  writeFileAtomicSync(file, content, { mode: 0o600 })
}

/** Keep the newest `keep` snapshots by mtime; the archive is the only history. */
export function pruneHistory(paths, keep) {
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
      files.push({ full, mtimeMs: fs.statSync(full).mtimeMs })
    } catch {
      // A file removed while scanning is already gone.
    }
  }
  if (files.length <= keep) return 0
  files.sort((left, right) => right.mtimeMs - left.mtimeMs)
  let removed = 0
  for (const file of files.slice(keep)) {
    try {
      fs.rmSync(file.full, { force: true })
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
      chars: codePointLength(segment.text),
    })),
  }
}

/**
 * Insert or revise one session segment in its day file.
 *
 * @returns {{status: 'created'|'replaced'|'unchanged', file: string, chars: number, snapshot?: string}}
 */
export function upsertSegment(paths, {
  day,
  heading,
  body,
  now = new Date(),
  generator,
  historyKeep = 10,
  maxDayChars = 262_144,
  projectLockMs = 30_000,
  lockStaleMs = 600_000,
}) {
  return withProjectLock(paths, { projectLockMs, lockStaleMs }, 'merge-segment', () => {
    const file = paths.dailyFile(day)
    const existingText = readTextSync(file)
    const current = existingText ?? serializeFrontmatter(dailyFields(day, now, generator))

    // A duplicate heading is reported, never merged.
    const previous = segmentBytes(current, heading)

    const replaced = replaceSegment(current, heading, body)
    if (!replaced.changed) {
      return { status: 'unchanged', file, chars: codePointLength(current) }
    }

    const touched = setFrontmatterFields(replaced.text, { modified: rfc3339Local(now) })
    const next = touched.text
    const chars = codePointLength(next)
    if (chars > maxDayChars) throw new DayFullError(day, chars, maxDayChars)

    let snapshot
    if (previous !== undefined) {
      snapshot = historyFile(paths, day, heading)
      // Snapshot first: if this fails, the target file is not touched.
      snapshotFile(paths, snapshot, previous)
    }

    writeFileAtomicSync(file, next, { mode: 0o600 })
    pruneHistory(paths, historyKeep)
    return {
      status: previous === undefined ? 'created' : 'replaced',
      file,
      chars,
      ...(snapshot === undefined ? {} : { snapshot }),
    }
  })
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
export function writeProject(paths, {
  body,
  asOf,
  now = new Date(),
  generator,
  historyKeep = 10,
  maxProjectChars = 6_000,
  projectLockMs = 30_000,
  lockStaleMs = 600_000,
  expectedText,
}) {
  return withProjectLock(paths, { projectLockMs, lockStaleMs }, 'fold-project', () => {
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
      throw new Error(`project.md body would hold ${chars} characters (limit ${maxProjectChars})`)
    }
    let snapshot
    if (current.exists) {
      snapshot = path.join(paths.historyDir, `project.${localDay(now)}.md`)
      snapshotFile(paths, snapshot, current.text)
    }
    writeFileAtomicSync(paths.projectFile, next, { mode: 0o600 })
    pruneHistory(paths, historyKeep)
    return { changed: next !== current.text, chars, snapshot, file: paths.projectFile }
  })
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

export { SEGMENT_HEADINGS }
