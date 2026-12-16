/**
 * Merge one session's pending turns into its section of the day file.
 *
 * The contract (DESIGN-v2 §9.2) is an order, not a sequence of best efforts:
 *
 *   read context → build prompt → release lock → model → validate
 *   → lock, re-read, compare target hash → snapshot + write → clear exact ids
 *
 * A failure at any step leaves the old section and the pending records in
 * place. Only the ids actually sent to the model are ever cleared, so a turn
 * recorded while the model was thinking survives.
 */

import { createHash } from 'node:crypto'

import { readDaily, readProject, upsertSegment } from './archive.js'
import { codePointLength } from './fsx.js'
import { acquireLock } from './lock.js'
import { segmentBytes } from './markdown.js'
import { archivePaths } from './paths.js'
import { clearPending, readPending } from './pending.js'
import { mergeSystemPrompt, mergeUserPrompt, pendingBlock } from './prompts.js'
import { readState, updateState, usageForDay } from './state.js'
import { localDay, rfc3339Local } from './time.js'
import { correctionFor, OutputError, validateModelMarkdown } from './validate.js'

const PHASE_PRIORITY = { complete: 3, partial: 2, early: 1 }
const MAX_PENDING_INPUT = 9_000

function sha256(text) {
  return `sha256:${createHash('sha256').update(String(text)).digest('hex')}`
}

/** Deduplicate one turn's parts by phase priority, preserving journal order. */
export function selectRecords(records, sessionId, day) {
  const chosen = new Map()
  records.forEach((record, index) => {
    if (record.session_id !== sessionId || record.day !== day) return
    if (record.kind === 'explicit') {
      chosen.set(`explicit:${record.id}`, { record, index })
      return
    }
    const key = `turn:${record.turn}:${record.part}`
    const priority = PHASE_PRIORITY[record.phase] ?? 0
    const existing = chosen.get(key)
    if (existing === undefined || priority > (PHASE_PRIORITY[existing.record.phase] ?? 0)) {
      chosen.set(key, { record, index, priority })
    }
  })
  return [...chosen.values()]
    .sort((left, right) => left.index - right.index)
    .map(entry => entry.record)
}

function dropDuplicateExplicit(records) {
  const turnText = records
    .filter(record => record.kind !== 'explicit')
    .map(record => String(record.text ?? ''))
    .join('\n')
  const droppedIds = []
  const kept = records.filter(record => {
    if (record.kind !== 'explicit' || typeof record.message_id !== 'string') return true
    // The turn text carries `user[<message id>]`; when both forms are present the
    // explicit record is the same human message, not a second fact.
    if (turnText.includes(`user[${record.message_id}]`)) {
      droppedIds.push({ id: record.id, messageId: record.message_id })
      return false
    }
    return true
  })
  return { records: kept, droppedIds }
}

async function readContext(paths, { day, address, config }) {
  // Awaited, not spun: this runs on the Host's event loop.
  const lock = await acquireLock(paths.lockFile, {
    operation: 'merge-read',
    timeoutMs: config.projectLockMs,
    staleMs: config.lockStaleMs,
    retryMs: 50,
    leaseMs: Math.max(60_000, config.projectLockMs + 30_000),
  })
  if (lock === undefined) return { status: 'lock-busy' }
  try {
    const daily = readDaily(paths, day)
    const project = readProject(paths)
    const segment = daily.exists ? segmentBytes(daily.text, address) : undefined
    return {
      status: 'ok',
      day,
      dailyExists: daily.exists,
      dayText: daily.text,
      dayHash: daily.exists ? sha256(daily.text) : undefined,
      segment,
      segmentHash: segment === undefined ? undefined : sha256(segment),
      // The model revises the whole section, heading line included, so it is
      // handed the whole section rather than just its bullets.
      segmentText: segment ?? '',
      digestBody: project.exists ? project.body : '',
    }
  } finally {
    lock.release()
  }
}

/** Choose the oldest pending records that fit both the pending and prompt budgets. */
function buildInput({ records, system, context, config }) {
  const blocks = []
  let pendingChars = 0
  for (const record of records) {
    const block = pendingBlock(record, blocks.length)
    if (pendingChars + block.length > MAX_PENDING_INPUT) break
    blocks.push({ record, block })
    pendingChars += block.length
  }
  if (blocks.length === 0) return { status: 'input-too-large' }

  let chosen = blocks
  for (;;) {
    const user = mergeUserPrompt({
      day: context.day,
      segment: context.segmentText,
      pendingBlocks: chosen.map(entry => entry.block).join('\n\n'),
      digest: context.digestBody,
    })
    if (codePointLength(system) + codePointLength(user) <= config.maxPromptChars) {
      return {
        status: 'ok',
        chosen,
        system,
        user,
        ids: chosen.map(entry => entry.record.id),
      }
    }
    if (chosen.length === 1) return { status: 'input-too-large' }
    // Keep the oldest records; drop the newest until the prompt fits.
    chosen = chosen.slice(0, -1)
  }
}

async function askModel({ caller, system, user, maxChars, project, signal, config }) {
  let calls = 0
  let correction
  for (let attempt = 0; attempt < 2; attempt += 1) {
    calls += 1
    const answer = await caller.complete({
      system,
      user: correction === undefined ? user : `${user}\n\n上一次输出不合规：${correction}。请只返回完整结果。`,
      signal,
    })
    try {
      return { ok: true, body: validateModelMarkdown(answer, { maxChars, project }), calls }
    } catch (error) {
      if (!(error instanceof OutputError)) throw error
      correction = correctionFor(error)
      if (attempt === 1) return { ok: false, error, calls }
    }
  }
  return { ok: false, error: new OutputError('EMPTY', 'no answer'), calls }
}

function recordAttempt(paths, key, succeeded) {
  updateState(paths, state => {
    const attempts = Number(state.attempts[key] ?? 0)
    state.attempts[key] = succeeded ? 0 : attempts + 1
  })
}

function noteMerge(paths, entry, modelLabel) {
  try {
    updateState(paths, state => {
      state.last_merge = entry
      // Which model actually did the work. Written on every attempt — a failed
      // call still spent the budget on that model — so the status surface can
      // answer "who wrote this" after a model switch (DESIGN-v2 §11.5).
      if (typeof modelLabel === 'string' && modelLabel !== '') state.last_model = modelLabel
      const day = localDay(new Date(entry.at))
      // Only `calls` is measured: the provider answers with a string
      // (src/model.js complete()), so there is no token count to record. A field
      // that is always 0 would read as "zero tokens spent", which is a lie.
      const usage = state.usage[day] ?? { calls: 0 }
      usage.calls += Number(entry.calls ?? 0)
      state.usage[day] = usage
    })
  } catch {
    // Status is disposable; a failed status write must not change the merge outcome.
  }
}

/**
 * Remember where a session's section was just written.
 *
 * The model titles its own section and may retitle it on a later merge, so the
 * address is whatever the file now holds — never the title the caller guessed.
 */
function noteSection(paths, sessionId, segment) {
  if (segment === undefined) return
  try {
    updateState(paths, state => {
      const existing = state.sessions[sessionId]
      if (existing === undefined) return
      existing.section = { heading: segment.heading, ordinal: segment.ordinal }
    })
  } catch {
    // The next merge locates the section by title instead; nothing breaks.
  }
}

/**
 * Run one merge attempt.
 *
 * @param {object} options
 * @param {string} options.projectRoot
 * @param {string} options.sessionId
 * @param {string} options.day
 * @param {{heading: string, ordinal: number}|null} [options.section] where this
 *   session's section already lives in the day file; null for a new one
 * @param {object} options.config
 * @param {{complete: Function, ready: boolean, blockedReason?: string}} options.caller
 * @param {AbortSignal} [options.signal]
 * @param {() => Date} [options.now]
 * @param {object} [options.logger]
 */
export async function mergeSession({
  projectRoot,
  sessionId,
  day,
  section,
  config,
  caller,
  signal,
  now = () => new Date(),
  logger = console,
}) {
  if (caller?.ready !== true) {
    return { status: 'skipped', reason: caller?.blockedReason ?? 'model-not-configured' }
  }
  const paths = archivePaths(projectRoot)
  const pending = readPending(paths)
  const selected = selectRecords(pending.records, sessionId, day)
  const deduped = dropDuplicateExplicit(selected)
  const records = deduped.records
  if (records.length === 0) return { status: 'nothing-to-merge' }

  const address = section ?? null
  let context
  try {
    context = await readContext(paths, { day, address, config })
  } catch (error) {
    noteMerge(paths, {
      at: rfc3339Local(now()),
      session_id: sessionId,
      day,
      status: 'read-failed',
      error: error?.code ?? 'read-failed',
      calls: 0,
    }, caller.label)
    return { status: 'read-failed', error: error?.code ?? 'read-failed' }
  }
  if (context.status !== 'ok') return { status: context.status }

  const input = buildInput({ records, system: mergeSystemPrompt(), context, config })
  if (input.status !== 'ok') {
    noteMerge(paths, {
      at: rfc3339Local(now()),
      session_id: sessionId,
      day,
      status: 'input-too-large',
      calls: 0,
    }, caller.label)
    return { status: 'input-too-large' }
  }

  // The daily budget is a cost cap on *every* model call, not only on folds:
  // a busy session would otherwise spend it on merges alone.
  const spent = usageForDay(readState(paths), localDay(now()))
  if (spent >= config.dailyCallBudget) {
    noteMerge(paths, {
      at: rfc3339Local(now()),
      session_id: sessionId,
      day,
      status: 'budget-exhausted',
      calls: 0,
    }, caller.label)
    return { status: 'budget-exhausted', spent, budget: config.dailyCallBudget }
  }

  let result
  try {
    result = await askModel({
      caller,
      system: input.system,
      user: input.user,
      maxChars: config.maxSegmentChars,
      project: false,
      signal,
      config,
    })
  } catch (error) {
    const code = error?.code ?? 'model-failed'
    const status = code === 'aborted' ? 'aborted' : 'model-failed'
    noteMerge(paths, {
      at: rfc3339Local(now()),
      session_id: sessionId,
      day,
      status,
      error: code,
      calls: 0,
    }, caller.label)
    recordAttempt(paths, `${sessionId}:${day}`, false)
    return { status, error: code, message: error instanceof Error ? error.message : String(error) }
  }

  if (signal?.aborted) {
    noteMerge(paths, { at: rfc3339Local(now()), session_id: sessionId, day, status: 'aborted', calls: result.calls }, caller.label)
    return { status: 'aborted' }
  }
  if (!result.ok) {
    noteMerge(paths, {
      at: rfc3339Local(now()),
      session_id: sessionId,
      day,
      status: 'rejected',
      error: result.error.code,
      calls: result.calls,
    }, caller.label)
    recordAttempt(paths, `${sessionId}:${day}`, false)
    return { status: 'rejected', error: result.error.code, message: result.error.message }
  }

  // Everything below is the write transaction; re-read under the lock so a human
  // edit or another merge cannot be silently overwritten.
  const lock = await acquireLock(paths.lockFile, {
    operation: 'merge-write',
    timeoutMs: config.projectLockMs,
    staleMs: config.lockStaleMs,
    retryMs: 50,
    leaseMs: Math.max(60_000, config.projectLockMs + 30_000),
  })
  if (lock === undefined) {
    noteMerge(paths, { at: rfc3339Local(now()), session_id: sessionId, day, status: 'lock-busy', calls: result.calls }, caller.label)
    return { status: 'lock-busy' }
  }
  try {
    // Cancellation can arrive while waiting for the lock; never write then.
    if (signal?.aborted) {
      noteMerge(paths, { at: rfc3339Local(now()), session_id: sessionId, day, status: 'aborted', calls: result.calls }, caller.label)
      return { status: 'aborted' }
    }
    const current = readDaily(paths, day)
    const currentSegment = current.exists ? segmentBytes(current.text, address) : undefined
    const currentHash = currentSegment === undefined ? undefined : sha256(currentSegment)
    if (currentHash !== context.segmentHash) {
      noteMerge(paths, {
        at: rfc3339Local(now()),
        session_id: sessionId,
        day,
        status: 'conflict',
        calls: result.calls,
      }, caller.label)
      recordAttempt(paths, `${sessionId}:${day}`, false)
      return { status: 'conflict' }
    }

    const written = upsertSegment(paths, {
      day,
      address,
      section: result.body,
      now: now(),
      generator: config.generator,
      historyKeep: config.historyKeep,
      historyMaxFiles: config.historyMaxFiles,
      maxDayChars: config.maxDayChars,
      projectLockMs: config.projectLockMs,
      lockStaleMs: config.lockStaleMs,
    })
    noteSection(paths, sessionId, written.segment)
    // A duplicate explicit record is cleared only when the turn text that carries
    // the same message actually made it into this prompt.
    const sentText = input.chosen.map(entry => entry.block).join('\n')
    const duplicateIds = deduped.droppedIds
      .filter(entry => sentText.includes(`user[${entry.messageId}]`))
      .map(entry => entry.id)
    const clear = clearPending(paths, [...input.ids, ...duplicateIds], {
      timeoutMs: Math.max(5_000, config.pendingLockMs),
    })
    try {
      noteMerge(paths, {
        at: rfc3339Local(now()),
        session_id: sessionId,
        day,
        status: clear.status === 'lock-busy' ? 'cleared-failed' : 'merged',
        calls: result.calls,
        chars: codePointLength(result.body),
        ...(clear.status === 'lock-busy' ? { error: 'clear-lock-busy' } : {}),
      }, caller.label)
    } catch {
      // State is disposable; the segment and journal are the truth.
    }
    if (clear.status !== 'cleared') {
      recordAttempt(paths, `${sessionId}:${day}`, false)
      return { status: 'cleared-failed', cleared: 0, clearStatus: clear.status, written }
    }
    const remaining = readPending(paths).records
      .filter(record => record.session_id === sessionId && record.day === day)
      .length
    recordAttempt(paths, `${sessionId}:${day}`, true)
    logger.info?.(`memory-local: merged ${input.ids.length} record(s) into ${day} (${chatty(written)}; ${remaining} left)`)
    return {
      status: 'merged',
      cleared: clear.cleared,
      written,
      calls: result.calls,
      chars: codePointLength(result.body),
      remaining,
    }
  } catch (error) {
    const status = error?.code === 'DAY_FULL' ? 'day-full' : 'write-failed'
    noteMerge(paths, {
      at: rfc3339Local(now()),
      session_id: sessionId,
      day,
      status,
      calls: result.calls,
      error: error?.code ?? error?.name ?? 'write-failed',
    }, caller.label)
    recordAttempt(paths, `${sessionId}:${day}`, false)
    return { status, error: error?.code ?? 'write-failed', message: error instanceof Error ? error.message : String(error) }
  } finally {
    lock.release()
  }
}

function chatty(written) {
  return written?.snapshot === undefined ? written?.status : `${written.status}, snapshot kept`
}

export { sha256 }
