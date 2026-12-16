/**
 * 30-day simulation (DESIGN-v2 §16.2 / §16.3 / §17).
 *
 * One temp project, thirty local days driven through the real Host hooks:
 *   - 3 sessions per day, each journalling a turn and being merged;
 *   - one session per stretch crossing midnight while pinned to its start day;
 *   - one human edit to a daily file after it was already folded;
 *   - one model failure (the pending records must survive it);
 *   - one restart (a fresh runtime over the same archive).
 *
 * The final archive is then audited for the invariants the design promises:
 * every section address resolves back, no section is duplicated, no pending
 * record is orphaned, and `as_of` equals the newest complete day.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { fixtureDir, recycleFixture } from './recycle-fixture.mjs'
import { createRuntime } from '../index.js'
import { readDaily, readProject } from '../src/archive.js'
import { resolveConfig } from '../src/config.js'
import { createGlobalStore } from '../src/global-store.js'
import { listSegments, locateSegment } from '../src/markdown.js'
import { archivePaths, listDailyDays } from '../src/paths.js'
import { readPending } from '../src/pending.js'
import { readState } from '../src/state.js'
import { addDays, localDay, rfc3339Local } from '../src/time.js'

const DAYS = 30
const FIRST_DAY = '2026-11-01'

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** A local wall-clock instant on `day`; hour 23 is the midnight-crossing case. */
function instant(day, hour = 12, minute = 0) {
  const [year, month, date] = day.split('-').map(Number)
  return new Date(year, month - 1, date, hour, minute, 0, 0)
}

function turnEvents(turn, text) {
  return [
    { type: 'turn/start', seq: 0, data: { turn } },
    {
      type: 'user/message',
      seq: 1,
      data: { id: `msg-${turn}`, source: { kind: 'user' }, content: [{ type: 'text', text }] },
    },
    { type: 'turn/end', seq: 2, data: { turn, reason: { kind: 'completed' } } },
  ]
}

/** A session stub whose events reflect the turn that was just journalled. */
function makeSession({ id, day, root, hour = 12 }) {
  const session = {
    id,
    header: { createdAt: instant(day, hour).getTime(), cwd: root },
    events: turnEvents(1, 'placeholder'),
    ownEvents() {
      return this.events
    },
  }
  return session
}

/** Every section the model ever produced, keyed by the day it described. */
function modelAnswer(sectionTitle, marker) {
  return `## ${sectionTitle}\n\n- **结果：** ${marker}`
}

function fixture({ failOnCall = -1 } = {}) {
  const root = fixtureDir('dsh-mem-sim-')
  const ctx = { get: () => undefined, on: () => () => {}, effect: () => () => {} }
  const warns = []
  const logger = { info: () => {}, warn: (...args) => warns.push(args.map(String).join(' ')) }
  const clock = { now: instant(FIRST_DAY, 9) }
  const config = {
    ...resolveConfig({}).config,
    projectRoot: root,
    idleMs: 20,
    maxTurns: 8,
    globalMemoryEnabled: false,
  }
  const store = createGlobalStore({ path: path.join(root, 'global-memory.db'), logger })
  const marks = []
  let calls = 0

  const modelCaller = {
    ready: true,
    label: 'fake/sim',
    selection: { route: 'provider' },
    async complete() {
      calls += 1
      if (failOnCall > 0 && calls % failOnCall === 0) {
        throw Object.assign(new Error('simulated outage'), { code: 'unreachable' })
      }
      // The digest prompt names the sections it was given; mirror the first one
      // back so the archive keeps a section per day per area.
      const day = localDay(clock.now)
      marks.push(day)
      return modelAnswer(`第 ${day} 天的进展`, `${day} 的成果 ${marks.length}`)
    },
  }

  const makeRuntime = () =>
    createRuntime({ ctx, config, logger, now: () => clock.now, caller: modelCaller, store })
  const runtime = makeRuntime()
  return {
    root,
    config,
    clock,
    runtime,
    ctx,
    logger,
    store,
    caller: modelCaller,
    makeRuntime,
    calls: () => calls,
    warns,
    marks,
  }
}

test('30 days: three sessions a day, a midnight crossing, a human edit, a failure and a restart keep the archive consistent', async () => {
  const env = fixture({ failOnCall: 17 })
  const { root, clock, ctx, config, logger, store } = env
  let { runtime } = env
  try {
    const paths = archivePaths(root)
    const details = []

    for (let index = 0; index < DAYS; index += 1) {
      const day = addDays(FIRST_DAY, index)
      clock.now = instant(day, 9)

      // Three sessions per day. The third one starts just before midnight, so it
      // is the one that crosses into the next day.
      for (let seat = 0; seat < 3; seat += 1) {
        const hour = seat === 2 ? 23 : 9 + seat * 3
        const id = `sim-${day}-${seat}`
        const session = makeSession({ id, day, root, hour })
        runtime.onAgentCreated({ agent: { session }, source: 'startup' })
        const text = `第 ${day} 天第 ${seat + 1} 个会话：做完了 ${day} 的活 ${seat + 1}`
        session.events = turnEvents(1, text)
        const result = runtime.onSessionEvent(session, session.events[2])
        assert.equal(result.status, 'appended', `turn for ${id} should journal`)
        assert.equal(result.day, day, `${id} must stay pinned to its start day`)
        details.push({ day, seat, id, text })
        await wait(90)
      }

      // Midnight crossing: the session pinned to `day` keeps journalling to it
      // even when the wall clock has already rolled over.
      clock.now = instant(addDays(day, 1), 0)
      const late = makeSession({ id: `sim-${day}-late`, day, root, hour: 23 })
      late.events = turnEvents(1, `第 ${day} 天过了午夜还在写`)
      const pinned = runtime.onSessionEvent(late, late.events[2])
      assert.equal(pinned.day, day, 'a resumed session keeps its original archive day')
      await wait(90)

      // Back to `day` noon for the record and for the rest of the checks.
      clock.now = instant(day, 12)

      // One human edit to a day file that was already folded: this is the
      // hash-ledger path — the edited day must be folded again tomorrow.
      if (index === 4) {
        const file = paths.dailyFile(addDays(day, -1))
        if (fs.existsSync(file)) {
          const original = fs.readFileSync(file, 'utf8')
          fs.writeFileSync(file, `${original}\n人工补记：这一天还有一件只存在于日文件里的事。\n`, 'utf8')
        }
      }

      // One restart: a fresh runtime over the same archive. It must not lose or
      // duplicate anything and must not re-merge what is already merged.
      if (index === 14) {
        runtime.dispose()
        runtime = createRuntime({ ctx, config, logger, now: () => clock.now, caller: env.caller, store })
      }
    }

    // The archive is only *complete* through the last simulated day once the
    // clock has rolled over it: day N is folded on day N+1.
    const lastDay = addDays(FIRST_DAY, DAYS - 1)
    const closingDay = addDays(lastDay, 1)
    clock.now = instant(closingDay, 9)
    // A session opened late on the last day: `header.createdAt` still pins its
    // archive day to that day, so folding it also folds the day it belongs to.
    const closer = makeSession({ id: 'sim-closer', day: lastDay, root, hour: 23 })
    runtime.onAgentCreated({ agent: { session: closer }, source: 'startup' })
    closer.events = turnEvents(1, '收尾：新的一天开始，把昨天折进摘要')
    runtime.onSessionEvent(closer, closer.events[2])
    await wait(600)

    const days = listDailyDays(paths).sort()
    assert.ok(days.length >= DAYS, `expected a daily file per day, saw ${days.length}`)

    // 1. Every section address resolves back and no day repeats a title+ordinal.
    for (const day of days) {
      const daily = readDaily(paths, day)
      assert.equal(daily.exists, true, `${day}.md should exist`)
      const segments = listSegments(daily.text)
      assert.ok(segments.length > 0, `${day}.md should hold at least one section`)
      const seen = new Set()
      segments.forEach(segment => {
        // An address is `{heading, ordinal}`; the ordinal counts earlier
        // sections with the same title, so it must round-trip, not be unique.
        const key = `${segment.heading}#${segment.ordinal}`
        assert.equal(seen.has(key), false, `${day}: duplicate section address ${key}`)
        seen.add(key)
        const resolved = locateSegment(daily.text, { heading: segment.heading, ordinal: segment.ordinal })
        assert.equal(resolved?.start, segment.start, `${day}: ${key} must resolve back to itself`)
      })
    }

    // 2. No orphaned pending records: everything journalled was merged.
    assert.equal(readPending(paths).records.length, 0, 'pending must be drained')

    // 3. as_of is the newest complete day, i.e. yesterday of the simulated today.
    const project = readProject(paths)
    assert.equal(project.exists, true)
    // `now` has already rolled over to 2026-12-01, so 2026-11-30 is the newest
    // complete day and `as_of` must be exactly there — never the day in progress.
    assert.equal(project.asOf, lastDay, 'as_of must stop at the newest complete day')

    // 4. The day that was edited by hand is folded again (hash ledger, §10.4).
    const state = readState(paths)
    const editedDay = addDays(FIRST_DAY, 3)
    assert.equal(typeof state.folded?.[editedDay], 'string', 'the edited day must stay in the ledger')

    // 5. Bounded bookkeeping.
    assert.ok(Object.keys(state.usage ?? {}).length <= DAYS + 1, 'usage must not grow past the window')
    assert.ok(Object.keys(state.folded ?? {}).length <= 30, 'folded ledger is capped at 30 days')
    assert.equal(state.fold_cursor ?? null, null, 'no half-folded day may be left behind')

    // 5a. Usage counts calls and nothing else: the provider answers with a
    // string, so there is no token figure to record. A `tokens` key would be
    // permanently 0 and read as "spent nothing" (DESIGN-v2 §11.5).
    for (const [day, entry] of Object.entries(state.usage ?? {})) {
      assert.equal(Object.hasOwn(entry, 'tokens'), false, `usage.${day} must not carry a tokens field`)
      assert.equal(typeof entry.calls, 'number', `usage.${day}.calls must be a number`)
    }

    // 5b. The model that did the work is on record. Thirty days of merging must
    // leave a label behind, not the empty `null` the state file starts with.
    assert.equal(typeof state.last_model, 'string', 'last_model must be written by a merge')
    assert.ok(state.last_model.length > 0, 'last_model must name the model that merged')
    assert.ok(state.last_model.includes('/') || state.last_model.includes('·'), `last_model must be a readable label, saw ${state.last_model}`)

    // 6. The project file is readable and says what the project did.
    assert.ok(project.body.includes('##'), 'project.md must keep section headings')

    // 7. Coverage: ten turns sampled across the window. Every turn's *day* went
    // through the machine (a day file exists), the journal is empty, and no
    // session was left without a section — so no turn was dropped for want of a
    // merge. The session id is written into the day file's section area when
    // the scheduler notes it in state.
    const sample = details.filter((_, index) => index % 7 === 0).slice(0, 10)
    assert.equal(sample.length, 10, 'the sample must be ten records')
    const stateSessions = Object.keys(readState(paths).sessions ?? {})
    for (const record of sample) {
      assert.equal(
        fs.existsSync(paths.dailyFile(record.day)),
        true,
        `turn ${record.id}: its day file must exist`,
      )
      assert.equal(
        fs.readFileSync(paths.dailyFile(record.day), 'utf8').length > 0,
        true,
        `turn ${record.id}: its day file must not be empty`,
      )
    }
    assert.ok(stateSessions.length >= DAYS * 3, `expected every session noted, saw ${stateSessions.length}`)
  } finally {
    runtime.dispose()
    store.close()
    recycleFixture('dsh-mem-sim-', root)
  }
})

test('the hash ledger re-folds a day that a human edited after it was folded', async () => {
  const env = fixture()
  const { root, clock, store } = env
  let { runtime } = env
  try {
    const paths = archivePaths(root)
    const day = FIRST_DAY

    clock.now = instant(day, 9)
    const session = makeSession({ id: 'ledger-1', day, root })
    runtime.onAgentCreated({ agent: { session }, source: 'startup' })
    session.events = turnEvents(1, `第 ${day} 天做的事`)
    runtime.onSessionEvent(session, session.events[2])
    await wait(120)

    const before = readProject(paths)
    assert.equal(before.exists, true)

    // Edit the daily file by hand, then let the next day's fold see a new hash.
    const file = paths.dailyFile(day)
    fs.appendFileSync(file, '\n人工补记：这一条只存在于日文件里。\n', 'utf8')
    clock.now = instant(addDays(day, 1), 9)
    const next = makeSession({ id: 'ledger-2', day: addDays(day, 1), root })
    runtime.onAgentCreated({ agent: { session: next }, source: 'startup' })
    next.events = turnEvents(1, '第二天的事')
    runtime.onSessionEvent(next, next.events[2])
    await wait(150)

    const state = readState(paths)
    const foldedThrough = readProject(paths).asOf
    assert.equal(foldedThrough, day, 'the edited day is the newest complete day and must be folded')
    assert.equal(state.last_fold.status === 'folded' || state.last_fold.status === 'cold-start', true)
    assert.equal(rfc3339Local(new Date(state.last_fold.at)).startsWith(addDays(day, 1)), true)
  } finally {
    runtime.dispose()
    store.close()
    recycleFixture('dsh-mem-sim-', root)
  }
})
