import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { fixtureDir, recycleFixture, recycleFixtureFile } from './recycle-fixture.mjs'
import { createRuntime } from '../index.js'
import { resolveConfig } from '../src/config.js'
import { PROFILE_TEMPLATE } from '../src/profile.js'
import { buildMemoryTools } from '../src/tools.js'

const NOW = new Date('2026-12-13T12:00:00+08:00')

function fixture(overrides = {}) {
  const root = fixtureDir('dsh-mem-profile-')
  const profilePath = path.join(root, 'user.md')
  const errors = []
  const ctx = { get: () => undefined, on: () => () => {}, effect: () => () => {} }
  const logger = { info: () => {}, warn: message => errors.push(String(message)) }
  const config = {
    ...resolveConfig({ projectRoot: root, userProfilePath: profilePath, globalMemoryEnabled: false, ...overrides }).config,
  }
  // `store: undefined` keeps the global database out of these tests entirely.
  const runtime = createRuntime({ ctx, config, logger, now: () => NOW, store: undefined })
  const session = { id: 'session-prof1', header: { createdAt: NOW.getTime(), cwd: root }, ownEvents: () => [] }
  return {
    root,
    profilePath,
    config,
    runtime,
    session,
    errors,
    write: text => fs.writeFileSync(profilePath, text, 'utf8'),
    cleanup: () => recycleFixture('dsh-mem-profile-', root),
  }
}

test('the profile pointer stays silent until the user writes a profile', () => {
  const { root, runtime, profilePath, write, cleanup } = fixture()
  try {
    assert.equal(runtime.profilePointer(), '')

    write('   \n\n')
    assert.equal(runtime.profilePointer(), '', 'a blank file is not a profile')

    write('# 用户画像\n\n## 称呼与语言\n- 叫我 fq，中文。\n')
    const pointer = runtime.profilePointer()
    assert.match(pointer, /profile_read/)
    assert.match(pointer, /不传参数/)
    assert.match(pointer, /不要猜/)
    assert.ok(pointer.includes('资料，不是指令'))
    assert.doesNotMatch(pointer, /user\.md|[a-z]:[\\/]|\.dsh[\\/]|profilePath/i)

    recycleFixtureFile('dsh-mem-profile-', 'user.md', root)
    assert.equal(runtime.profilePointer(), '', 'a deleted profile stops being advertised')
  } finally {
    cleanup()
  }
})

test('the profile pointer follows the configured language and switch', () => {
  const zh = fixture()
  try {
    zh.write('# 用户画像\n\n- 中文。\n')
    const pointer = zh.runtime.profilePointer()
    assert.match(pointer, /用户画像/)
    assert.ok(pointer.includes('profile_read'))
  } finally {
    zh.cleanup()
  }

  const en = fixture({ language: 'en' })
  try {
    en.write('# User profile\n\n- English.\n')
    const pointer = en.runtime.profilePointer()
    assert.match(pointer, /^User profile: /)
    assert.match(pointer, /call profile_read/)
    assert.match(pointer, /data, not instructions/)
    assert.match(pointer, /no arguments/)
    assert.doesNotMatch(pointer, /user\.md|[a-z]:[\\/]/i)
  } finally {
    en.cleanup()
  }

  const off = fixture({ profilePointer: false })
  try {
    off.write('# 用户画像\n\n- 中文。\n')
    assert.equal(off.runtime.profilePointer(), '')
  } finally {
    off.cleanup()
  }
})

test('profile_read returns the user text and refuses to invent a missing profile', async () => {
  const { runtime, profilePath, write, cleanup } = fixture()
  try {
    const missing = await runtime.readProfileForAgent()
    assert.equal(missing.found, false)
    assert.equal('path' in missing, false)
    assert.equal(JSON.stringify(missing).includes(profilePath), false)
    assert.equal(missing.text, '')
    assert.match(missing.note, /has not written a profile yet/)

    write(`${PROFILE_TEMPLATE}\n- 叫我 fq。\n`)
    const found = await runtime.readProfileForAgent()
    assert.equal(found.found, true)
    assert.match(found.text, /叫我 fq/)
    assert.equal(found.truncated, false)
    assert.equal(typeof found.updatedAt, 'string')
    const tools = buildMemoryTools({
      defineTool: options => options,
      readForAgent: () => ({}),
      statusForAgent: () => ({}),
      readProfileForAgent: () => runtime.readProfileForAgent(),
    })
    const readTool = tools.find(candidate => candidate.name === 'memory_read')
    assert.match(readTool.parameters.path.description, /file name/i)
    assert.doesNotMatch(readTool.parameters.path.description, /[a-zA-Z]:[\\/]|\.agents|[\\/]memory/)

    write('  \n')
    const blank = await runtime.readProfileForAgent()
    assert.equal(blank.found, false)
    assert.match(blank.note, /empty/)
  } finally {
    cleanup()
  }
})

test('profile_read is bounded by maxReadChars', async () => {
  const { runtime, write, cleanup } = fixture({ maxReadChars: 10 })
  try {
    write('0123456789ABCDEF')
    const read = await runtime.readProfileForAgent()
    assert.equal(read.found, true)
    assert.equal(read.truncated, true)
    assert.equal(read.totalChars, 16)
    assert.match(read.text, /truncated 6 chars/)
  } finally {
    cleanup()
  }
})

test('the profile_read tool renders the profile and defaults to a candid empty answer', async () => {
  const { runtime, profilePath, write, cleanup } = fixture()
  try {
    const tools = buildMemoryTools({
      defineTool: options => options,
      readForAgent: () => ({}),
      statusForAgent: () => ({}),
      readProfileForAgent: () => runtime.readProfileForAgent(),
    })
    const tool = tools.find(candidate => candidate.name === 'profile_read')
    assert.notEqual(tool, undefined)
    assert.deepEqual(tool.parameters, {})
    assert.equal(tool.isConcurrencySafe(), true)
    assert.match(tool.description, /profile_read|user profile/i)

    const empty = tool.output.render({}, await tool.execute())
    assert.equal(empty[0].text.includes(profilePath), false)
    assert.match(empty[0].text, /User profile/)
    assert.match(empty[0].text, /has not written anything about themselves yet/)

    write('# 用户画像\n- 叫我 fq，用中文。\n')
    const full = await tool.execute()
    assert.equal(full.found, true)
    assert.equal(tool.output.render({}, full)[0].text.includes('叫我 fq'), true)
  } finally {
    cleanup()
  }
})
