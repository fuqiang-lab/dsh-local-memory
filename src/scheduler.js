/**
 * Merge scheduling: journal first, model later.
 *
 * A `turn/end` handler must never wait for a model. Journaling arms a per-session
 * timer; `idleMs` debounces a conversation's turns and `maxTurns` forces one
 * merge during a busy session. Failures retry with bounded backoff and keep the
 * pending records; dispose aborts in-flight calls instead of waiting for them.
 */

import { foldProject } from './fold.js'
import { mergeSession } from './merge.js'
import { archivePaths } from './paths.js'
import { readPending } from './pending.js'
import { readState, sectionOf, updateState } from './state.js'
import { rfc3339Local } from './time.js'

const BACKOFF_MS = [60_000, 300_000, 900_000, 3_600_000]
/** Fold outcomes that leave `project.md` coherent enough to summarize. */
const FOLD_OK = new Set(['folded', 'fold-truncated', 'cold-start', 'nothing-to-fold'])
const RETRYABLE = new Set([
  'model-failed', 'conflict', 'rejected', 'write-failed', 'lock-busy',
  'day-full', 'input-too-large', 'read-failed', 'cleared-failed', 'fold-failed',
])

/**
 * @param {object} deps
 * @param {object} deps.config
 * @param {{ready: boolean, blockedReason?: string, complete: Function}} deps.caller
 * @param {object} [deps.logger]
 * @param {() => Date} [deps.now]
 * @param {(input: {projectRoot: string, fold: object, signal: AbortSignal}) => Promise<unknown>} [deps.afterFold]
 */
export function createMergeScheduler({ config, caller, logger = console, now = () => new Date(), afterFold }) {
  const entries = new Map()
  let disposed = false

  const entryFor = key => {
    let entry = entries.get(key)
    if (entry === undefined) {
      entry = { key, timer: undefined, turns: 0, backoff: 0, controller: undefined, running: false }
      entries.set(key, entry)
    }
    return entry
  }

  const clearTimer = entry => {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer)
      entry.timer = undefined
    }
  }

  const arm = (entry, projectRoot, sessionId, day, delay) => {
    clearTimer(entry)
    if (disposed) return
    entry.timer = setTimeout(() => {
      entry.timer = undefined
      void run(entry, { projectRoot, sessionId, day })
    }, Math.max(0, delay))
    entry.timer.unref?.()
  }

  const run = async (entry, target) => {
    if (disposed || entry.running) return { status: 'busy' }
    if (caller?.ready !== true) return { status: 'skipped', reason: caller?.blockedReason }
    entry.running = true
    entry.controller = new AbortController()
    const signal = entry.controller.signal
    try {
      // The section is whatever the last merge recorded, read fresh: titles are
      // the model's own words and a human may have retitled the section since.
      const section = target.section ?? sectionOf(readState(archivePaths(target.projectRoot)), target.sessionId)
      const merged = await mergeSession({
        projectRoot: target.projectRoot,
        sessionId: target.sessionId,
        day: target.day,
        section,
        config,
        caller,
        signal,
        now,
        logger,
      })
      let fold
      const drained = merged.status !== 'merged' || !(merged.remaining > 0)
      const shouldFold = (merged.status === 'merged' && drained) || merged.status === 'nothing-to-merge'
      if (shouldFold) {
        // A merge that changed something, and a retry whose model is no longer
        // needed because pending is clear, both get a fold attempt.
        try {
          fold = await foldProject({
            projectRoot: target.projectRoot,
            config,
            caller,
            coldStartSection: merged.written?.segment ?? section,
            signal,
            now,
            logger,
          })
        } catch (error) {
          fold = { status: 'fold-failed', error: error?.code ?? 'fold-failed' }
        }
      }
      if (merged.status === 'merged') {
        if (drained) {
          entry.turns = 0
          entry.backoff = 0
        } else {
          // More pending records than one prompt can hold: drain the next batch
          // immediately instead of waiting for another turn.
          arm(entry, target.projectRoot, target.sessionId, target.day, 0)
        }
      } else if (merged.status === 'nothing-to-merge') {
        entry.turns = 0
      } else if (RETRYABLE.has(merged.status)) {
        scheduleRetry(entry, target)
      }
      if (fold?.status === 'fold-failed' || fold?.status === 'conflict') {
        scheduleRetry(entry, target)
      } else if (fold !== undefined) {
        entry.backoff = 0
      }
      // The global digest is downstream of the archive: it runs only after a
      // fold landed, and its failures never change the merge outcome.
      if (FOLD_OK.has(fold?.status) && typeof afterFold === 'function') {
        try {
          await afterFold({ projectRoot: target.projectRoot, fold, signal: entry.controller?.signal })
        } catch (error) {
          logger.warn?.(`memory-local: post-fold global summary failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      return { ...merged, fold }
    } catch (error) {
      scheduleRetry(entry, target)
      return { status: 'error', error: error instanceof Error ? error.message : String(error) }
    } finally {
      entry.running = false
      entry.controller = undefined
    }
  }

  const scheduleRetry = (entry, target) => {
    if (entry.backoff >= BACKOFF_MS.length) {
      logger.warn?.(`memory-local: merge stalled for ${target.sessionId} after ${BACKOFF_MS.length} retries`)
      // `stalled` is a state the status surface reports, not only a log line:
      // four failures mean the pending records wait for the next turn or day.
      try {
        updateState(archivePaths(target.projectRoot), state => {
          state.last_merge = {
            ...(state.last_merge ?? {}),
            at: rfc3339Local(now()),
            session_id: target.sessionId,
            day: target.day,
            status: 'stalled',
            calls: 0,
          }
        })
      } catch {
        // Status is disposable; the warn above already said what happened.
      }
      return
    }
    const delay = BACKOFF_MS[entry.backoff]
    entry.backoff += 1
    logger.warn?.(`memory-local: merge retry ${entry.backoff} for ${target.sessionId} in ${delay}ms`)
    arm(entry, target.projectRoot, target.sessionId, target.day, delay)
  }

  const runNow = target => run(entryFor(target.sessionId), target)

  return {
    /** Arm the idle/max-turns timer after one landed journal append. */
    schedule({ projectRoot, sessionId, day }) {
      if (disposed) return
      const entry = entryFor(sessionId)
      entry.turns += 1
      const delay = entry.turns >= config.maxTurns ? 0 : config.idleMs
      arm(entry, projectRoot, sessionId, day, delay)
    },

    /** Run one merge now (manual/test path); still guarded against overlap. */
    async runNow({ projectRoot, sessionId, day, section }) {
      return runNow({ projectRoot, sessionId, day, section })
    },

    /**
     * Merge leftover sessions at session start.
     *
     * Excludes the session that is starting unless it is a resume (that one is a
     * genuine leftover); the current session's live segment should not race a
     * background merge.
     */
    async catchUp({ projectRoot, currentSessionId, source, limit = config.catchUpLimit }) {
      if (disposed || caller?.ready !== true) return { status: 'skipped' }
      const paths = archivePaths(projectRoot)
      const pending = readPending(paths)
      const groups = new Map()
      for (const record of pending.records) {
        if (record.session_id === currentSessionId && source !== 'resume') continue
        const key = `${record.session_id}\u0000${record.day}`
        const existing = groups.get(key)
        if (existing === undefined) {
          groups.set(key, { sessionId: record.session_id, day: record.day, oldest: record.recorded_at, count: 1 })
        } else {
          existing.count += 1
          if (String(record.recorded_at ?? '') < String(existing.oldest ?? '')) existing.oldest = record.recorded_at
        }
      }
      const rows = [...groups.values()].sort((left, right) => String(left.oldest).localeCompare(String(right.oldest)))
      const results = []
      for (const row of rows.slice(0, Math.max(0, limit))) {
        const state = readState(paths)
        results.push(await runNow({
          projectRoot,
          sessionId: row.sessionId,
          day: row.day,
          section: sectionOf(state, row.sessionId),
        }))
      }
      return { status: 'done', sessions: rows.length, merged: results.filter(result => result?.status === 'merged').length, results }
    },

    status() {
      return {
        sessions: entries.size,
        pendingTimers: [...entries.values()].filter(entry => entry.timer !== undefined).length,
        running: [...entries.values()].filter(entry => entry.running).length,
      }
    },

    dispose() {
      disposed = true
      for (const entry of entries.values()) {
        clearTimer(entry)
        try {
          entry.controller?.abort('memory-local dispose')
        } catch {
          // already settled
        }
      }
      entries.clear()
    },
  }
}

export { BACKOFF_MS }
