import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

// Unique private fixture tag: recycled cleanup only accepts roots created by
// this process, so stale directories or prefix collisions are never touched.
const fixtureTag = process.pid.toString(16).padStart(6, '0') + randomBytes(6).toString('hex')
const owned = new Set()
const script = fileURLToPath(new URL('./recycle-fixture.ps1', import.meta.url))

/** Make and register a private fixture root for recycle-only cleanup. */
export function fixtureDir(prefix) {
  if (process.platform !== 'win32' || !/^dsh-mem-[A-Za-z0-9]+-$/.test(prefix)) {
    throw new Error('Unsupported fixture prefix or platform.')
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}${fixtureTag}-`))
  owned.add(root)
  return root
}

/** Recycle a file or directory inside an owned fixture root. */
export function recycleFixtureFile(prefix, relative, directory) {
  if (!owned.has(directory)) throw new Error('Fixture is not owned by this test process.')
  if (typeof relative !== 'string' || relative.length === 0) throw new Error('A fixture-relative path is required.')
  const parts = relative.split(/[\\/]/)
  if (parts.some(part => part === '' || part === '.' || part === '..')) throw new Error('Unexpected fixture-relative path.')
  const target = path.resolve(directory, ...parts)
  if (!target.startsWith(directory + path.sep)) throw new Error('Fixture path escapes its root.')
  return recycle(prefix, directory, target)
}

/** Recycle an owned fixture directory. Returns false if already recycled. */
export function recycleFixture(prefix, directory) {
  if (!owned.has(directory)) throw new Error('Fixture is not owned by this test process.')
  if (!fs.existsSync(directory)) return false
  return recycle(prefix, directory, directory)
}

function recycle(prefix, directory, target) {
  if (process.platform !== 'win32') throw new Error('Recycle-bin cleanup is only supported on Windows.')
  if (!fs.existsSync(target)) return false
  const result = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', script, target, directory, prefix], {
    env: { ...process.env, DSH_FIXTURE_TAG: fixtureTag },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
  })
  if (result.error || result.status !== 0) {
    throw new Error(`Fixture recycle failed; nothing was permanently deleted.${result.stderr ? ` ${result.stderr.trim()}` : ''}`, { cause: result.error })
  }
  return true
}
