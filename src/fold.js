/**
 * Fold completed days into `project.md`.
 *
 * Only a day that is over is folded, and the whole day is folded — every
 * session in it, not just the session that triggered the merge. `as_of` is the
 * last day whose entire file entered the digest; a hash ledger notices a day
 * that was edited after it was folded.
 *
 * Cold start is deliberately narrow: with no `project.md` and no completed day,
 * today's current segment becomes a provisional digest with `as_of =
 * yesterday`, so tomorrow refolds the whole day. With earlier day files present
 * the digest would silently cover only recent history, so that case reports
 * `needs-rebuild` instead of guessing.
 */

import { readDaily, readProject, writeProjectAsync } from './archive.js'
import { codePointLength } from './fsx.js'
import { createHash } from 'node:crypto'
import { listSegments, locateSegment } from './markdown.js'
import { listDailyDays, archivePaths } from './paths.js'
import { digestSystemPrompt, digestUserPrompt } from './prompts.js'
import { readState, updateState, usageForDay } from './state.js'
import { localDay, rfc3339Local, yesterday, isDay } from './time.js'
import { correctionFor, OutputError, validateModelMarkdown } from './validate.js'

const TRUNCATION_MARK = '[... truncated {n} chars ...]'

function recordUsage(paths, calls, now) {
  if (calls <= 0) return
  updateState(paths, state => {
    const day = localDay(now)
    // Only `calls` is measured: the provider answers with a string, so there is
    // no token count to record. A field that is always 0 reads as "zero tokens
    // spent", which is false, so it is left out (DESIGN-v2 §11.5).
    const usage = state.usage[day] ?? { calls: 0 }
    usage.calls += calls
    state.usage[day] = usage
  })
}

function noteFold(paths, entry) {
  updateState(paths, state => {
    state.last_fold = entry
  })
}

/**
 * One day's sections as the digest sees them.
 *
 * The day is marked with a `【…】` label rather than a heading, so the model
 * never mistakes the label for the shape its own answer should have: the answer
 * is `##` sections only.
 */
function dayBlocks(day, segments) {
  return [
    `【${day}】`,
    ...segments.map(segment => segment.text.trim()),
  ].join('\n\n')
}

async function askDigest({ caller, current, through, blocks, config, signal }) {
  let calls = 0
  let correction
  for (let attempt = 0; attempt < 2; attempt += 1) {
    calls += 1
    const answer = await caller.complete({
      system: digestSystemPrompt(),
      user: digestUserPrompt({ current, through, dayBlocks: blocks, correction }),
      signal,
    })
    try {
      return { ok: true, body: validateModelMarkdown(answer, { maxChars: config.maxProjectChars, project: true }), calls }
    } catch (error) {
      if (!(error instanceof OutputError)) throw error
      correction = correctionFor(error)
      if (attempt === 1) return { ok: false, error, calls }
    }
  }
  return { ok: false, error: new OutputError('EMPTY', 'no answer'), calls }
}

/** Split one day's segments into prompt-sized batches, truncating only a single oversized segment. */
function batchSegments(segments, available) {
  const batches = []
  let current = []
  let size = 0
  let truncated = false
  for (const segment of segments) {
    let text = segment.text.trim()
    let chars = codePointLength(text)
    if (chars > available) {
      const keep = [...text].slice(0, Math.max(0, available - 40)).join('')
      text = `${keep}\n${TRUNCATION_MARK.replace('{n}', String(chars - keep.length))}`
      chars = codePointLength(text)
      truncated = true
    }
    if (current.length > 0 && size + chars > available) {
      batches.push(current)
      current = []
      size = 0
    }
    current.push({ ...segment, text })
    size += chars
  }
  if (current.length > 0) batches.push(current)
  return { batches, truncated }
}

/**
 * @returns {Promise<object>} a structured outcome; never throws for a model or
 *   archive failure, because a failed fold must not undo a successful merge.
 */
export async function foldProject({
  projectRoot,
  config,
  caller,
  coldStartSection,
  signal,
  now = () => new Date(),
  logger = console,
}) {
  if (caller?.ready !== true) return { status: 'skipped', reason: caller?.blockedReason }
  const paths = archivePaths(projectRoot)
  const moment = now()
  const today = localDay(moment)
  const cutoff = yesterday(moment)
  const days = listDailyDays(paths)
    .filter(day => day <= cutoff)
    .sort()

  let state = readState(paths)
  if (usageForDay(state, today) >= config.dailyCallBudget) {
    return { status: 'budget-exhausted' }
  }

  const project = readProject(paths)

  if (!project.exists) {
    if (days.length > 0) {
      noteFold(paths, { at: rfc3339Local(moment), status: 'needs-rebuild', days: days.length })
      return { status: 'needs-rebuild', days }
    }
    // Cold start: today's segment is provisional; as_of stays yesterday so the
    // whole day is folded again tomorrow even when other sessions join later.
    const current = readDaily(paths, today)
    if (!current.exists || current.segments.length === 0) return { status: 'nothing-to-fold' }
    const segments = listSegments(current.text)
    // Titles are the model's own words, so the triggering session is addressed
    // by title and occurrence, and any section is better than none.
    const chosen = locateSegment(current.text, coldStartSection) ?? segments[0]
    if (chosen === undefined) return { status: 'nothing-to-fold' }
    let asked
    try {
      asked = await askDigest({
        caller,
        current: '',
        through: today,
        blocks: dayBlocks(today, [chosen]),
        config,
        signal,
      })
    } catch (error) {
      noteFold(paths, { at: rfc3339Local(now()), status: 'fold-failed', error: error?.code ?? 'model-failed' })
      return { status: 'fold-failed', error: error?.code ?? 'model-failed' }
    }
    recordUsage(paths, asked.calls, now())
    if (signal?.aborted) return { status: 'aborted' }
    if (!asked.ok) {
      noteFold(paths, { at: rfc3339Local(now()), status: 'fold-failed', error: asked.error.code })
      return { status: 'fold-failed', error: asked.error.code }
    }
    try {
      await writeProjectAsync(paths, {
        body: asked.body,
        asOf: cutoff,
        now: now(),
        generator: config.generator,
        historyKeep: config.historyKeep,
        historyMaxFiles: config.historyMaxFiles,
        maxProjectChars: config.maxProjectChars,
        projectLockMs: config.projectLockMs,
        lockStaleMs: config.lockStaleMs,
        expectedText: project.text,
      })
    } catch (error) {
      noteFold(paths, { at: rfc3339Local(now()), status: 'fold-failed', error: error?.code ?? 'write-failed' })
      return { status: 'fold-failed', error: error?.code ?? 'write-failed' }
    }
    noteFold(paths, { at: rfc3339Local(now()), status: 'cold-start', as_of: cutoff, calls: asked.calls })
    return { status: 'cold-start', asOf: cutoff, calls: asked.calls }
  }

  const asOf = typeof project.asOf === 'string' ? project.asOf : undefined
  if (!isDay(asOf)) {
    noteFold(paths, { at: rfc3339Local(moment), status: 'schema-error' })
    return { status: 'schema-error' }
  }

  state = readState(paths)
  // A missing ledger for a day already covered by as_of is rebuilt without a
  // model call: deleting .state.json must not trigger a full re-fold.
  let ledgerChanged = false
  for (const day of days) {
    if (day > asOf) continue
    if (state.folded?.[day] === undefined) {
      state.folded = state.folded ?? {}
      state.folded[day] = sha256OfDay(paths, day)
      ledgerChanged = true
    }
  }
  if (ledgerChanged) {
    state = updateState(paths, current => {
      current.folded = current.folded ?? {}
      for (const [day, value] of Object.entries(state.folded ?? {})) {
        if (current.folded[day] === undefined) current.folded[day] = value
      }
      const keys = Object.keys(current.folded).sort().reverse().slice(0, 30)
      current.folded = Object.fromEntries(keys.map(key => [key, current.folded[key]]))
    })
  }

  const due = days.filter(day => {
    if (day > asOf) return true
    return state.folded?.[day] !== undefined && state.folded[day] !== sha256OfDay(paths, day)
  })

  if (due.length === 0) return { status: 'nothing-to-fold' }

  let currentAsOf = asOf
  let calls = 0
  let sawTruncation = false

  for (const day of due) {
    if (usageForDay(readState(paths), today) + calls >= config.dailyCallBudget) {
      recordUsage(paths, calls, now())
      noteFold(paths, { at: rfc3339Local(now()), status: 'budget-exhausted', day, as_of: currentAsOf })
      return { status: 'budget-exhausted', asOf: currentAsOf, day }
    }
    const daily = readDaily(paths, day)
    if (!daily.exists) continue
    const hash = sha256OfDay(paths, day)
    const segments = listSegments(daily.text)
    if (segments.length === 0) continue

    // A half-folded day resumes after the last section that made it in. The
    // cursor is positional because section titles are free text: two sections
    // of one day may carry the same title, and the model may retitle its own.
    const projectState = readState(paths)
    const cursor = projectState.fold_cursor?.day === day ? Number(projectState.fold_cursor.last_index) : NaN
    const offset = Number.isInteger(cursor) && cursor >= 0 ? cursor + 1 : 0
    const remaining = segments.slice(offset).map((segment, index) => ({ ...segment, position: offset + index }))
    if (remaining.length === 0) {
      markFolded(paths, day, hash)
      if (day > currentAsOf) currentAsOf = day
      continue
    }

    const available = Math.max(1_000, config.maxPromptChars
      - codePointLength(digestSystemPrompt())
      - codePointLength(project.body)
      - 1_500)
    const { batches, truncated } = batchSegments(remaining, available)
    if (truncated) sawTruncation = true
    let baseline = readProject(paths).text
    let failed

    for (let index = 0; index < batches.length; index += 1) {
      const batch = batches[index]
      const isLast = index === batches.length - 1
      let asked
      try {
        asked = await askDigest({
          caller,
          current: readProject(paths).body,
          through: day,
          blocks: dayBlocks(day, batch),
          config,
          signal,
        })
      } catch (error) {
        failed = { status: 'fold-failed', error: error?.code ?? 'model-failed' }
        break
      }
      calls += asked.calls
      if (signal?.aborted) {
        failed = { status: 'aborted' }
        break
      }
      if (!asked.ok) {
        failed = { status: 'fold-failed', error: asked.error.code }
        break
      }
      try {
        await writeProjectAsync(paths, {
          body: asked.body,
          asOf: isLast ? day : currentAsOf,
          now: now(),
          generator: config.generator,
          historyKeep: config.historyKeep,
        historyMaxFiles: config.historyMaxFiles,
          maxProjectChars: config.maxProjectChars,
          projectLockMs: config.projectLockMs,
          lockStaleMs: config.lockStaleMs,
          expectedText: baseline,
        })
      } catch (error) {
        failed = error?.code === 'PROJECT_CONFLICT'
          ? { status: 'conflict' }
          : { status: 'fold-failed', error: error?.code ?? 'write-failed' }
        break
      }
      baseline = readProject(paths).text
      updateState(paths, st => {
        st.fold_cursor = isLast ? null : { day, last_index: batch[batch.length - 1].position }
      })
    }

    if (failed !== undefined) {
      recordUsage(paths, calls, now())
      noteFold(paths, { at: rfc3339Local(now()), status: failed.status, day, error: failed.error })
      return { ...failed, day, asOf: currentAsOf }
    }

    markFolded(paths, day, hash)
    if (day > currentAsOf) currentAsOf = day
  }

  recordUsage(paths, calls, now())
  const status = sawTruncation ? 'fold-truncated' : 'folded'
  noteFold(paths, { at: rfc3339Local(now()), status, as_of: currentAsOf, calls })
  logger.info?.(`memory-local: folded project memory through ${currentAsOf}`)
  return { status, asOf: currentAsOf, calls }
}

function sha256OfDay(paths, day) {
  const daily = readDaily(paths, day)
  return daily.exists ? `sha256:${createHash('sha256').update(daily.text).digest('hex')}` : undefined
}

function markFolded(paths, day, hash) {
  updateState(paths, state => {
    state.folded = state.folded ?? {}
    state.folded[day] = hash
    state.fold_cursor = null
    const keys = Object.keys(state.folded).sort().reverse().slice(0, 30)
    state.folded = Object.fromEntries(keys.map(key => [key, state.folded[key]]))
  })
}
