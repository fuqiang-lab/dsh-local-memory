/**
 * The read path: bounded, archive-only reads and a status summary.
 *
 * Readers are told to start at `project.md` (current truth, `as_of`) and fall
 * back to the newest daily file when no digest exists yet. `memory_read` cannot
 * leave `.agents/memory`, cannot read machine state, and never returns the whole
 * archive in one call.
 */

import fs from 'node:fs'
import path from 'node:path'

import { archiveOverview, readDaily, readProject } from './archive.js'
import { archivePaths, listDailyDays } from './paths.js'
import { pendingSummary, readPending } from './pending.js'
import { isDay } from './time.js'
import { readState } from './state.js'

function truncateText(text, maxChars) {
  const chars = [...text]
  if (chars.length <= maxChars) return { text, truncated: false, totalChars: chars.length }
  return {
    text: `${chars.slice(0, maxChars).join('')}\n\n[... truncated ${chars.length - maxChars} chars ...]`,
    truncated: true,
    totalChars: chars.length,
  }
}

function normalizeRelative(relPath) {
  const raw = String(relPath ?? '').trim().replace(/\\/g, '/')
  if (raw === '') return undefined
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) return { error: 'path must be relative to .agents/memory' }
  const parts = raw.split('/')
  if (parts.some(part => part === '' || part === '.' || part === '..')) {
    return { error: 'path must not contain empty, "." or ".." segments' }
  }
  if (parts.some(part => part.startsWith('.'))) {
    return { error: 'machine state is not readable through memory_read' }
  }
  if (!raw.endsWith('.md')) return { error: 'path must name a .md file' }
  return { relative: parts.join('/') }
}

/** Hard ceiling on `memory_read({ recentDays })`; every file is still bounded by maxChars. */
export const RECENT_DAYS_MAX = 7

/**
 * Read one archive document, the project overview, or the latest few daily files.
 *
 * `recentDays` selects the latest N daily files that exist (newest first) and
 * fills the same total character budget from newest to oldest. It never mixes
 * project.md into that result: the rolling digest and raw daily logs are
 * different layers. A path and recentDays are mutually exclusive so a typo
 * cannot silently pick one mode.
 *
 * @returns {{found: boolean, path: string, text: string, truncated: boolean, totalChars: number, days: string[], recentDays: number, documents: {path: string, text: string, truncated: boolean, totalChars: number}[], omittedDays: string[], note?: string}}
 */
export function readMemory({ projectRoot, relPath, recentDays, maxChars = 60_000 }) {
  const paths = archivePaths(projectRoot)
  // A filename that looks like a date is not enough: only a real calendar day
  // may become a readable document name or consume this read's budget.
  const days = listDailyDays(paths).filter(isDay)
  const base = {
    found: false,
    path: '',
    text: '',
    truncated: false,
    totalChars: 0,
    days,
    recentDays: 0,
    documents: [],
    omittedDays: [],
  }

  const hasPath = relPath !== undefined && relPath !== null
  const hasRecent = recentDays !== undefined && recentDays !== null

  if (hasPath && hasRecent) {
    return { ...base, note: 'pass either path or recentDays, not both' }
  }

  if (hasRecent) {
    if (!Number.isInteger(recentDays) || recentDays < 1 || recentDays > RECENT_DAYS_MAX) {
      return { ...base, note: `recentDays must be an integer from 1 to ${RECENT_DAYS_MAX}` }
    }
    const candidates = days.slice(0, recentDays)
    if (candidates.length === 0) {
      return { ...base, recentDays, note: 'no daily files are available yet' }
    }
    const numericBudget = Number(maxChars)
    let remaining = Number.isFinite(numericBudget) ? Math.max(0, Math.floor(numericBudget)) : 0
    const documents = []
    const omittedDays = []
    for (const day of candidates) {
      if (remaining <= 0) {
        omittedDays.push(day)
        continue
      }
      const daily = readDaily(paths, day)
      if (!daily.exists) continue
      const bounded = truncateText(daily.text, remaining)
      documents.push({
        path: `${day}.md`,
        text: bounded.text,
        truncated: bounded.truncated,
        totalChars: bounded.totalChars,
      })
      remaining -= Math.min(remaining, bounded.totalChars)
    }
    if (documents.length === 0) {
      return {
        ...base,
        recentDays,
        omittedDays,
        note: omittedDays.length > 0
          ? 'the read limit is too small to return any daily file'
          : 'no daily files are available yet',
      }
    }
    return {
      ...base,
      found: true,
      recentDays,
      documents,
      omittedDays,
    }
  }

  if (relPath !== undefined && relPath !== null && String(relPath).trim() !== '') {
    const normalized = normalizeRelative(relPath)
    if (normalized.error !== undefined) return { ...base, note: normalized.error }
    const target = path.resolve(paths.memoryDir, normalized.relative)
    if (!target.startsWith(`${paths.memoryDir}${path.sep}`)) {
      return { ...base, note: 'path escapes .agents/memory' }
    }
    if (!fs.existsSync(target)) {
      return { ...base, path: normalized.relative, note: `not found: ${normalized.relative}` }
    }
    // Resolve symlinks before reading: a link planted inside the archive must not
    // turn memory_read into a reader for arbitrary files.
    let real
    let realRoot
    try {
      real = fs.realpathSync(target)
      realRoot = fs.realpathSync(paths.memoryDir)
    } catch {
      return { ...base, path: normalized.relative, note: `not readable: ${normalized.relative}` }
    }
    if (real !== realRoot && !real.startsWith(`${realRoot}${path.sep}`)) {
      return { ...base, note: 'path escapes .agents/memory through a symlink' }
    }
    try {
      if (!fs.statSync(real).isFile()) {
        return { ...base, path: normalized.relative, note: `not a regular file: ${normalized.relative}` }
      }
    } catch {
      return { ...base, path: normalized.relative, note: `not readable: ${normalized.relative}` }
    }
    const content = fs.readFileSync(real, 'utf8')
    const bounded = truncateText(content, maxChars)
    return {
      ...base,
      found: true,
      path: normalized.relative,
      text: bounded.text,
      truncated: bounded.truncated,
      totalChars: bounded.totalChars,
    }
  }

  if (days.length > 0 && !fs.existsSync(paths.projectFile)) {
    const day = days[0]
    const daily = readDaily(paths, day)
    const bounded = truncateText(daily.text, maxChars)
    return {
      ...base,
      found: true,
      path: `${day}.md`,
      text: bounded.text,
      truncated: bounded.truncated,
      totalChars: bounded.totalChars,
      note: 'project.md does not exist yet; showing the newest daily file',
    }
  }

  if (fs.existsSync(paths.projectFile)) {
    const project = readProject(paths)
    const bounded = truncateText(project.text, maxChars)
    return {
      ...base,
      found: true,
      path: 'project.md',
      text: bounded.text,
      truncated: bounded.truncated,
      totalChars: bounded.totalChars,
      note: days.length > 0 ? `daily files: ${days.join(', ')}` : 'no daily files yet',
    }
  }

  const pending = readPending(paths)
  return {
    ...base,
    note: pending.records.length === 0
      ? 'no archive yet: no project.md, no daily file, and no pending turns'
      : `no curated archive yet; ${pending.records.length} turn(s) are journalled and wait for a merge`,
  }
}

/** Everything `memory_status` reports; never throws for a missing archive. */
export function memoryStatus({ projectRoot, config, model, scheduler, global }) {
  const paths = archivePaths(projectRoot)
  const overview = archiveOverview(paths)
  const pending = readPending(paths)
  const summary = pendingSummary(pending.records)
  const state = readState(paths)
  return {
    root: projectRoot,
    archive: paths.memoryDir,
    exists: fs.existsSync(paths.memoryDir),
    project: overview.project,
    daily: overview.days,
    pending: {
      total: summary.total,
      sessions: summary.sessions,
      chars: summary.chars,
      oldest: summary.oldest ?? null,
      newest: summary.newest ?? null,
      badLines: pending.badLines.length,
      bySession: summary.bySession,
    },
    lastJournal: state.last_journal ?? null,
    lastMerge: state.last_merge ?? null,
    lastFold: state.last_fold ?? null,
    // The model that last touched the archive, so a status surface can say who
    // wrote it after a switch (DESIGN-v2 §11.5). Null until the first call.
    lastModel: state.last_model ?? null,
    config: {
      journalEnabled: config.journalEnabled,
      mergeEnabled: config.mergeEnabled,
      modelConfigured: model?.configured ?? (config.model !== null && config.model !== undefined),
      gitMode: config.gitMode,
      readPointer: config.readPointer,
      profilePointer: config.profilePointer === true,
      injectGlobalSummary: config.injectGlobalSummary === true,
      userDirectiveEnabled: config.userDirectiveEnabled === true,
    },
    model: model ?? null,
    global: global ?? null,
    scheduler: scheduler ?? null,
    schema: 1,
  }
}
