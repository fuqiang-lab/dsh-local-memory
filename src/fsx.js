/**
 * Durable filesystem primitives.
 *
 * A half-written archive is worse than no archive: every Markdown write here is
 * temp file → flush → fsync → atomic rename, and every journal append is
 * `O_APPEND` + fsync. The temp file lives in the target directory so the rename
 * stays on one volume.
 */

import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'

/** Create a directory (and parents) with the most private mode the platform allows. */
export function ensureDirSync(dir, mode = 0o700) {
  fs.mkdirSync(dir, { recursive: true })
  try {
    fs.chmodSync(dir, mode)
  } catch {
    // Windows has no POSIX mode bits; ACLs are best-effort and documented.
  }
}

function fsyncDirectory(dir) {
  let fd
  try {
    fd = fs.openSync(dir, 'r')
    fs.fsyncSync(fd)
  } catch {
    // Directory fsync is not available on every platform; the rename is still atomic.
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        // already closed
      }
    }
  }
}

/** Write `content` to a directory that exists, atomically and durably. */
export function writeFileAtomicSync(file, content, { mode = 0o600 } = {}) {
  const dir = path.dirname(file)
  ensureDirSync(dir)
  const temp = path.join(dir, `.${path.basename(file)}.tmp-${process.pid}-${randomBytes(5).toString('hex')}`)
  let fd
  try {
    fd = fs.openSync(temp, 'wx', mode)
    fs.writeFileSync(fd, content, { encoding: 'utf8' })
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined
    fs.renameSync(temp, file)
    try {
      fs.chmodSync(file, mode)
    } catch {
      // POSIX-only nicety.
    }
    fsyncDirectory(dir)
  } catch (error) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        // ignore
      }
    }
    try {
      fs.rmSync(temp, { force: true })
    } catch {
      // ignore
    }
    throw error
  }
}

/** Whether a non-empty file ends with LF; a crash can leave a torn line. */
function endsWithNewline(file) {
  let fd
  try {
    const size = fs.statSync(file).size
    if (size === 0) return true
    fd = fs.openSync(file, 'r')
    const last = Buffer.alloc(1)
    fs.readSync(fd, last, 0, 1, size - 1)
    return last[0] === 0x0a
  } catch {
    return true
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        // ignore
      }
    }
  }
}

/** Append one complete record and flush it to stable storage. */
export function appendDurableSync(file, text) {
  ensureDirSync(path.dirname(file))
  // A torn tail from a crash must not be glued to this record: start a new line
  // so the new turn stays readable and the torn line is reported as bad.
  const separator = endsWithNewline(file) ? '' : '\n'
  const fd = fs.openSync(file, 'a', 0o600)
  try {
    fs.writeFileSync(fd, `${separator}${text}`, { encoding: 'utf8' })
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  try {
    fs.chmodSync(file, 0o600)
  } catch {
    // POSIX-only nicety.
  }
}

/** Read UTF-8 text, or `undefined` when the file does not exist. */
export function readTextSync(file) {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

/** `{exists, size, mtimeMs}` without throwing for a missing path. */
export function fileInfoSync(file) {
  try {
    const stat = fs.statSync(file)
    return { exists: true, size: stat.size, mtimeMs: stat.mtimeMs }
  } catch {
    return { exists: false, size: 0, mtimeMs: 0 }
  }
}

/** Remove a file if present; returns whether anything was removed. */
export function removeFileSync(file) {
  try {
    fs.rmSync(file, { force: true })
    return true
  } catch {
    return false
  }
}

/** Count Unicode code points, which is the unit the design's limits use. */
export function codePointLength(text) {
  let count = 0
  for (const _ of String(text)) count += 1
  return count
}
