import assert from 'node:assert/strict'
import test from 'node:test'

import { publicProfile, publicRead, publicReadFailure, publicStatus } from '../src/public-output.js'
import { buildMemoryTools } from '../src/tools.js'

const ROOT = 'C:\\Users\\alice\\private-project'
const SECRET = 'sk-private-marker-9f3a'
const SESSION = 'session-private-marker-7b2c'

function plainJson(value) {
  assert.equal(Object.getPrototypeOf(value), Object.prototype)
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value)
}

test('public read is an allowlisted JSON DTO, even when raw metadata is hostile', () => {
  const raw = {
    found: true,
    path: '2026-12-13.md',
    text: '## 完成\n\n- 内容。',
    truncated: false,
    totalChars: 13,
    days: ['2026-12-13', '2026-12-12'],
    root: ROOT,
    archive: `${ROOT}\\.agents\\memory`,
    session_id: SESSION,
    bySession: { [SESSION]: { secret: ROOT } },
    error: `raw failure with ${ROOT}`,
    note: 'project.md does not exist yet; showing the newest daily file',
  }
  const dto = publicRead(raw)
  assert.deepEqual(Object.keys(dto).sort(), [
    'days', 'documents', 'found', 'note', 'omittedDays', 'path', 'recentDays',
    'text', 'totalChars', 'truncated',
  ])
  assert.equal(dto.found, true)
  assert.equal(dto.path, '2026-12-13.md')
  assert.equal(dto.text, raw.text)
  assert.deepEqual(dto.days, ['2026-12-13', '2026-12-12'])
  assert.equal(dto.recentDays, 0)
  assert.deepEqual(dto.documents, [])
  assert.deepEqual(dto.omittedDays, [])
  plainJson(dto)
  const text = JSON.stringify(dto)
  assert.equal(text.includes(ROOT), false)
  assert.equal(text.includes(SESSION), false)
  assert.equal(text.includes('raw failure'), false)

  const project = publicRead({
    found: true,
    path: 'project.md',
    text: 'body',
    truncated: false,
    totalChars: 4,
    days: ['2026-12-13', '../escape', `C:\\${SECRET}`, '2026-12-13'],
    note: `daily files: ${ROOT}; ${SECRET}`,
  })
  assert.deepEqual(project.days, ['2026-12-13'])
  assert.equal(project.note, 'daily files: 2026-12-13')
  assert.equal(JSON.stringify(project).includes(SECRET), false)
})

test('public read projects recent documents through an allowlist and caps their count', () => {
  const documents = [
    { path: '2026-12-13.md', text: 'day 13', truncated: false, totalChars: 6, file: ROOT, note: SECRET },
    { path: '../secret.md', text: 'escape', truncated: false, totalChars: 6 },
    '2026-12-12.md',
    { path: 'project.md', text: SECRET, truncated: false, totalChars: 9 },
    { path: '2026-12-12.md', text: 'day 12', truncated: true, totalChars: 90, extra: ROOT },
    { path: '2026-12-12.md', text: 'duplicate', truncated: false, totalChars: 9 },
    ...Array.from({ length: 8 }, (_, index) => ({
      path: `2026-12-${String(11 - index).padStart(2, '0')}.md`,
      text: `day ${11 - index}`,
      truncated: false,
      totalChars: 5,
    })),
  ]
  const raw = {
    found: true,
    path: `${ROOT}\\secret.md`,
    text: '',
    truncated: false,
    totalChars: 0,
    recentDays: 3,
    days: ['2026-12-13', '2026-12-12', '../escape'],
    documents,
    omittedDays: ['2026-12-12', '../escape', `${ROOT}\\x.md`, '2026-12-12', '2026-12-11'],
    root: ROOT,
    session_id: SESSION,
    note: `raw reader note ${ROOT} ${SECRET}`,
  }
  const dto = publicRead(raw)
  assert.equal(dto.found, true)
  assert.equal(dto.recentDays, 3)
  assert.equal(dto.path, '')
  assert.equal(dto.note, '')
  assert.deepEqual(dto.days, ['2026-12-13', '2026-12-12'])
  assert.deepEqual(dto.omittedDays, ['2026-12-12', '2026-12-11'])
  assert.equal(dto.documents.length, 7)
  assert.deepEqual(dto.documents[0], {
    path: '2026-12-13.md', text: 'day 13', truncated: false, totalChars: 6,
  })
  assert.deepEqual(dto.documents[1], {
    path: '2026-12-12.md', text: 'day 12', truncated: true, totalChars: 90,
  })
  assert.deepEqual(dto.documents.map(document => document.path), [
    '2026-12-13.md', '2026-12-12.md', '2026-12-11.md', '2026-12-10.md',
    '2026-12-09.md', '2026-12-08.md', '2026-12-07.md',
  ])
  plainJson(dto)
  assert.deepEqual(publicRead(dto), dto, 'the public DTO is stable when projected again')
  const serialized = JSON.stringify(dto)
  for (const marker of [ROOT, SECRET, SESSION, 'duplicate', 'day 6', 'day 5']) {
    assert.equal(serialized.includes(marker), false, `${marker} leaked from recent read output`)
  }
  assert.equal(publicRead({ ...raw, recentDays: 99 }).recentDays, 0)
})

test('reader notes and read failures are reconstructed from fixed vocabulary', () => {
  const noArchive = publicRead({
    found: false,
    path: '',
    text: '',
    truncated: false,
    totalChars: 0,
    days: [],
    note: 'no archive yet: no project.md, no daily file, and no pending turns',
  })
  assert.equal(noArchive.note, 'no archive yet: no project.md, no daily file, and no pending turns')
  assert.equal(publicRead({
    ...noArchive,
    note: `no curated archive yet; 4 turn(s) are journalled and wait for a merge`,
  }).note, 'no curated archive yet; 4 turn(s) are journalled and wait for a merge')

  const invalid = publicRead({
    found: false, path: '', text: '', truncated: false, totalChars: 0, days: [],
    note: 'path must not contain empty, "." or ".." segments',
  })
  assert.equal(invalid.note, 'path must not contain empty, "." or ".." segments')
  assert.equal(publicRead({
    found: false, path: '', text: '', truncated: false, totalChars: 0, days: [], note: '../secret.md',
  }).note, 'no project memory is available')
  const hostileMissing = publicRead({
    found: false,
    path: ROOT,
    text: '',
    truncated: false,
    totalChars: 0,
    days: [],
    note: `not found: ${ROOT}\\${SECRET}`,
  })
  assert.equal(hostileMissing.path, '')
  assert.equal(hostileMissing.note, 'no project memory is available')
  assert.equal(JSON.stringify(hostileMissing).includes(SECRET), false)
  assert.equal(JSON.stringify(hostileMissing).includes(ROOT), false)

  const failure = publicReadFailure(`raw error: ${ROOT}\\${SECRET}`)
  assert.equal(failure, 'the memory could not be read')
  assert.equal(failure.includes(SECRET), false)
  assert.equal(publicReadFailure('the profile could not be read'), 'the profile could not be read')
})

test('public profile never includes a path, raw reader note or arbitrary note text', () => {
  const dto = publicProfile({
    found: true,
    path: `${ROOT}\\user.md`,
    text: '# 用户画像\n- 简明。',
    truncated: false,
    totalChars: 15,
    updatedAt: '2026-12-13T04:00:00.000Z',
    note: `internal note ${ROOT} ${SECRET}`,
    error: SECRET,
  })
  assert.deepEqual(Object.keys(dto).sort(), ['found', 'note', 'text', 'totalChars', 'truncated', 'updatedAt'])
  assert.equal(dto.found, true)
  assert.equal(dto.note, '')
  plainJson(dto)
  assert.equal(JSON.stringify(dto).includes(ROOT), false)
  assert.equal(JSON.stringify(dto).includes(SECRET), false)

  const missing = publicProfile({
    found: false,
    path: `${ROOT}\\user.md`,
    text: '',
    truncated: false,
    totalChars: 0,
    updatedAt: null,
    note: `raw error ${ROOT} ${SECRET}`,
  })
  assert.equal(missing.note, 'no profile is available')
  assert.equal('path' in missing, false)
  assert.equal(JSON.stringify(missing).includes(ROOT), false)
  assert.equal(publicProfile({
    found: false, path: ROOT, text: '', truncated: false, totalChars: 0, updatedAt: null,
    note: 'the user has not written a profile yet',
  }).note, 'the user has not written a profile yet')
})

test('public status projects every nested field and caps metadata to fixed shapes', () => {
  const raw = {
    schema: 1,
    root: ROOT,
    archive: `${ROOT}\\.agents\\memory`,
    exists: true,
    project: {
      exists: true,
      asOf: '2026-12-13',
      modified: '2026-12-13T12:00:00+08:00',
      chars: 123,
      file: `${ROOT}\\.agents\\memory\\project.md`,
      error: SECRET,
    },
    daily: [
      { day: '2026-12-13', chars: 42, segments: 2, file: `${ROOT}\\private.md` },
      { day: `${ROOT}\\2026-12-12.md`, chars: 1, segments: 1 },
      { day: '2026-12-11', chars: SECRET, segments: -3 },
    ],
    pending: {
      total: 2,
      sessions: 1,
      chars: 30,
      oldest: '2026-12-13T04:00:00.000000Z',
      newest: '2026-12-13T05:00:00.000000Z',
      badLines: 1,
      bySession: new Map([[`${SESSION}\0secret`, { chars: 1 }]]),
      error: SECRET,
    },
    lastJournal: {
      at: '2026-12-13T12:00:00+08:00',
      session_id: SESSION,
      day: '2026-12-13',
      turns: 2,
      status: 'appended',
      note: SECRET,
    },
    lastMerge: {
      at: '2026-12-13T12:01:00+08:00',
      session_id: SESSION,
      day: '2026-12-13',
      status: 'merged',
      calls: 2,
      chars: 50,
      error: `raw error ${ROOT} ${SECRET}`,
      message: `raw message ${SECRET}`,
    },
    lastFold: {
      at: '2026-12-13T12:02:00+08:00',
      status: 'folded',
      as_of: '2026-12-13',
      calls: 1,
      error: `raw error ${ROOT} ${SECRET}`,
    },
    lastModel: `${SECRET}/${ROOT}`,
    config: {
      journalEnabled: true,
      mergeEnabled: 'auto',
      modelConfigured: true,
      gitMode: 'export',
      readPointer: true,
      profilePointer: true,
      injectGlobalSummary: false,
      userDirectiveEnabled: true,
      userDirective: SECRET,
      globalMemoryPath: `${ROOT}\\global.db`,
    },
    model: {
      configured: true,
      label: `${ROOT}\\model.txt ${SECRET}`,
      ready: false,
      blockedReason: `raw error ${ROOT} ${SECRET}`,
      mergeEnabled: true,
      egressAcknowledged: true,
    },
    global: {
      path: `${ROOT}\\global-memory.db`,
      available: true,
      created: true,
      problem: `raw problem ${ROOT} ${SECRET}`,
      inject: false,
      projects: 3,
      recentProjects: 99,
      summaryChars: 777,
      digestChars: 888,
      digest: {
        body: SECRET,
        chars: 20,
        projectCount: 3,
        updatedAt: '2026-12-13T04:00:00.000Z',
        sourceKey: SECRET,
      },
    },
    scheduler: { sessions: 1, pendingTimers: 0, running: 1, secret: SECRET },
    error: SECRET,
  }
  const dto = publicStatus(raw)
  assert.deepEqual(Object.keys(dto).sort(), [
    'config', 'daily', 'exists', 'global', 'lastFold', 'lastJournal', 'lastMerge',
    'model', 'pending', 'project', 'schema',
  ])
  assert.equal(dto.schema, 1)
  assert.equal(dto.exists, true)
  assert.deepEqual(dto.project, {
    exists: true, asOf: '2026-12-13', modified: '2026-12-13T12:00:00+08:00', chars: 123,
  })
  assert.deepEqual(dto.daily, [
    { day: '2026-12-13', chars: 42, segments: 2 },
    { day: '2026-12-11', chars: 0, segments: 0 },
  ])
  assert.deepEqual(Object.keys(dto.pending).sort(), ['badLines', 'chars', 'newest', 'oldest', 'sessions', 'total'])
  assert.equal('bySession' in dto.pending, false)
  assert.deepEqual(dto.lastJournal, {
    at: '2026-12-13T12:00:00+08:00', day: '2026-12-13', turns: 2, status: 'appended',
  })
  assert.deepEqual(dto.lastMerge, {
    at: '2026-12-13T12:01:00+08:00', day: '2026-12-13', status: 'merged', calls: 2,
  })
  assert.deepEqual(dto.lastFold, {
    at: '2026-12-13T12:02:00+08:00', status: 'folded', as_of: '2026-12-13',
  })
  assert.equal(dto.config.mergeEnabled, 'auto')
  assert.equal(dto.config.gitMode, 'export')
  assert.deepEqual(Object.keys(dto.model).sort(), ['blockedReason', 'configured', 'egressAcknowledged', 'label', 'mergeEnabled', 'ready'])
  assert.equal(dto.model.label, 'configured')
  assert.equal(dto.model.blockedReason, 'unavailable')
  assert.deepEqual(Object.keys(dto.global).sort(), ['available', 'created', 'digest', 'inject', 'problem', 'projects'])
  assert.equal(dto.global.problem, null)
  assert.deepEqual(dto.global.digest, { chars: 20, projectCount: 3, updatedAt: '2026-12-13T04:00:00.000Z' })
  plainJson(dto)
  const json = JSON.stringify(dto)
  for (const marker of [ROOT, SECRET, SESSION, 'raw error', 'raw message']) {
    assert.equal(json.includes(marker), false, `${marker} leaked from public status`)
  }
})

test('public status fails closed on invalid dates, counters, shapes and throwing getters', () => {
  const poisoned = publicStatus({
    exists: 1,
    project: { exists: 'yes', asOf: `${ROOT}\n2026-12-13`, modified: 'x'.repeat(1000), chars: Number.POSITIVE_INFINITY },
    daily: [{ day: '2026-99-99', chars: 1, segments: 1 }, null, 7],
    pending: { total: -1, sessions: 1.5, chars: '4', oldest: `${ROOT} newline\n`, newest: 'not-a-date', badLines: 1e100 },
    lastJournal: { at: 'not-a-date', day: '2026-99-99', turns: -4, status: `done\n${ROOT}` },
    lastMerge: { at: 'x', day: null, calls: Infinity, status: 'merged' },
    lastFold: { at: null, status: 'folded', as_of: `https://example.invalid/${SECRET}` },
    config: { mergeEnabled: 'sometimes', gitMode: `commit\n${SECRET}`, journalEnabled: 'true' },
    model: { configured: true, label: 'C:\\private\\model', ready: true, blockedReason: SECRET, mergeEnabled: 1 },
    global: { available: true, created: 'yes', problem: `${SECRET}\\db`, inject: 1, projects: 2.7, digest: { chars: 'x', projectCount: -1, updatedAt: SECRET } },
  })
  plainJson(poisoned)
  assert.equal(poisoned.exists, false)
  assert.equal(poisoned.project.exists, false)
  assert.equal(poisoned.project.asOf, null)
  assert.equal(poisoned.project.modified, null)
  assert.equal(poisoned.project.chars, 0)
  assert.deepEqual(poisoned.daily, [])
  assert.deepEqual(poisoned.pending, { total: 0, sessions: 1, chars: 0, oldest: null, newest: null, badLines: 1_000_000_000 })
  assert.equal(poisoned.lastJournal.status, 'unknown')
  assert.equal(poisoned.lastJournal.at, null)
  assert.equal(poisoned.lastJournal.day, null)
  assert.equal(poisoned.lastMerge.status, 'merged')
  assert.equal(poisoned.lastMerge.calls, 0)
  assert.equal(poisoned.lastFold.as_of, null)
  assert.equal(poisoned.config.mergeEnabled, 'auto')
  assert.equal(poisoned.config.gitMode, 'export')
  assert.equal(poisoned.config.journalEnabled, false)
  assert.equal(poisoned.model.label, 'configured')
  assert.equal(poisoned.model.blockedReason, null)
  assert.equal(poisoned.model.mergeEnabled, false)
  assert.equal(poisoned.global.problem, null)
  assert.equal(poisoned.global.projects, 2)
  assert.equal(poisoned.global.digest.updatedAt, null)
  assert.equal(JSON.stringify(poisoned).includes(SECRET), false)
  assert.equal(JSON.stringify(poisoned).includes('C:\\private'), false)

  const throwing = new Proxy({}, { get() { throw new Error(`raw getter error ${ROOT} ${SECRET}`) } })
  const fallback = publicStatus({ project: throwing, model: throwing, global: throwing })
  plainJson(fallback)
  assert.equal(fallback.schema, 1)
  assert.equal(fallback.lastMerge, null)
  assert.equal(JSON.stringify(fallback).includes(SECRET), false)
  const safe = publicRead(new Proxy({}, { get() { throw new Error(SECRET) } }))
  plainJson(safe)
  assert.equal(safe.found, false)
  assert.equal(JSON.stringify(safe).includes(SECRET), false)
  const profile = publicProfile(new Proxy({}, { get() { throw new Error(SECRET) } }))
  plainJson(profile)
  assert.equal(JSON.stringify(profile).includes(SECRET), false)
})

test('renderers canonicalise values again and never echo raw paths, notes, errors or labels', async () => {
  const tools = buildMemoryTools({
    defineTool: options => options,
    readForAgent: () => ({}),
    statusForAgent: () => ({}),
    readProfileForAgent: async () => ({}),
  })
  const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]))

  const readText = byName.memory_read.output.render({}, {
    found: false,
    path: `${ROOT}\\secret.md`,
    text: '',
    truncated: false,
    totalChars: 0,
    days: [ROOT, SECRET],
    note: `raw reader failure ${ROOT} ${SECRET}`,
  })[0].text
  assert.equal(readText.includes(ROOT), false)
  assert.equal(readText.includes(SECRET), false)
  assert.match(readText, /No project memory is available/)

  const profileText = byName.profile_read.output.render({}, {
    found: false,
    path: `${ROOT}\\user.md`,
    text: '',
    truncated: false,
    totalChars: 0,
    updatedAt: `${ROOT}\n`,
    note: `raw reader failure ${ROOT} ${SECRET}`,
  })[0].text
  assert.equal(profileText.includes(ROOT), false)
  assert.equal(profileText.includes(SECRET), false)
  assert.match(profileText, /has not written anything about themselves yet/)

  const statusText = byName.memory_status.output.render({}, {
    exists: true,
    project: { exists: true, asOf: `${ROOT}`, modified: `${ROOT}`, chars: 1 },
    daily: [{ day: ROOT, chars: 1, segments: 1 }],
    pending: { total: 1, sessions: 1, chars: 1, oldest: ROOT, newest: ROOT, badLines: 0, bySession: { [SESSION]: 1 } },
    lastJournal: { at: ROOT, day: ROOT, turns: 1, status: `appended\n${SECRET}` },
    lastMerge: { at: ROOT, status: 'merged', calls: 1, error: `raw error ${ROOT} ${SECRET}` },
    lastFold: { at: ROOT, status: 'folded', as_of: ROOT, error: SECRET },
    config: { mergeEnabled: 'auto', modelConfigured: false, gitMode: ROOT },
    model: { configured: true, label: `${ROOT}\\model`, ready: false, blockedReason: `raw reason ${SECRET}`, egressAcknowledged: true, mergeEnabled: true },
    global: { available: false, problem: `raw problem ${SECRET}`, path: ROOT, created: true, projects: 1, digest: { chars: 1, projectCount: 1, updatedAt: ROOT } },
    root: ROOT,
    archive: `${ROOT}\\.agents\\memory`,
    scheduler: { secret: SECRET },
    error: SECRET,
  })[0].text
  assert.equal(statusText.includes(ROOT), false)
  assert.equal(statusText.includes(SECRET), false)
  assert.equal(statusText.includes('raw '), false)
  assert.match(statusText, /archive: exists/)
  assert.match(statusText, /model: configured · blocked \(unavailable\)/)
})
