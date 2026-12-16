/**
 * The user-maintained profile: one Markdown file the user owns.
 *
 * It sits outside the project archive on purpose. Every archive file is a
 * model-revised projection; this file is what the person wrote about themselves,
 * so the page stores it verbatim and the plugin never rewrites it. The default
 * location is shared across projects (`$DSH_HOME/memory/user.md`), because a
 * profile describes the user, not one repository.
 */

import { readFileSync } from 'node:fs'
import { mkdir, open, readFile, rename, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'

export const PROFILE_MAX_CHARS = 20_000

export const PROFILE_TEMPLATE = `# 用户画像

> 这个文件由你自己维护，dsh-local-memory 只读取、不修改。AI 在需要了解你的偏好或背景时可以查看它。
> 用中文或英文写成都不影响读取；删掉不需要的小节即可。

## 称呼与语言
- 希望被称呼为：
- 常用交流语言：

## 工作背景
- 角色 / 领域：
- 常用技术栈：
- 所在时区：

## 协作偏好
- 回答风格（详细 / 简明）：
- 代码风格与注释习惯：
- 不希望我做的事：

## 长期项目
- 

## 其他需要我知道的事
- 
`

/** Absolute `user.md` path; `config.userProfilePath` overrides the shared default. */
export function resolveProfilePath(config, env = process.env) {
  const home = typeof env.DSH_HOME === 'string' && env.DSH_HOME !== ''
    ? env.DSH_HOME
    : join(homedir(), '.dsh')
  const configured = typeof config?.userProfilePath === 'string' ? config.userProfilePath.trim() : ''
  if (configured !== '') return isAbsolute(configured) ? configured : resolve(home, configured)
  return join(home, 'memory', 'user.md')
}

/** Read the profile; a missing file is the state before the user writes anything. */
export async function readProfile(path) {
  try {
    const [text, info] = await Promise.all([readFile(path, 'utf8'), stat(path)])
    return {
      path,
      exists: true,
      text,
      updatedAt: info.mtime.toISOString(),
      bytes: Buffer.byteLength(text, 'utf8'),
      chars: text.length,
      maxChars: PROFILE_MAX_CHARS,
      template: PROFILE_TEMPLATE,
    }
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return {
        path,
        exists: false,
        text: '',
        updatedAt: null,
        bytes: 0,
        chars: 0,
        maxChars: PROFILE_MAX_CHARS,
        template: PROFILE_TEMPLATE,
      }
    }
    throw error
  }
}

/** Replace the profile atomically and durably; refuse instead of truncating past the limit. */
export async function writeProfile(path, text) {
  if (typeof text !== 'string') throw new TypeError('profile text must be a string')
  if (text.length > PROFILE_MAX_CHARS) {
    throw new Error(`user.md is ${text.length} characters; the limit is ${PROFILE_MAX_CHARS}`)
  }
  await mkdir(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`
  // The profile is the user's own text: it gets the same private mode as the
  // archive and is flushed before the rename, so a crash cannot leave half of it.
  const handle = await open(temp, 'w', 0o600)
  try {
    await handle.writeFile(text, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(temp, path)
  return readProfile(path)
}

/**
 * Bounded read for the model-facing `profile_read` tool.
 *
 * A missing file and a file that holds only whitespace are the same answer to
 * the model: there is nothing to read, so do not pretend otherwise. The whole
 * text is returned up to `maxChars`, with the same truncation marker the archive
 * reader uses so a cut is never mistaken for the end of the document.
 */
export async function readProfileDocument(path, maxChars = 60_000) {
  const profile = await readProfile(path)
  const base = {
    found: false,
    path,
    text: '',
    truncated: false,
    totalChars: 0,
    updatedAt: profile.updatedAt,
  }
  if (!profile.exists) return { ...base, note: 'the user has not written a profile yet' }
  if (profile.text.trim() === '') return { ...base, note: 'the profile file is empty' }
  const chars = [...profile.text]
  const truncated = chars.length > maxChars
  return {
    found: true,
    path,
    text: truncated
      ? `${chars.slice(0, maxChars).join('')}\n\n[... truncated ${chars.length - maxChars} chars ...]`
      : profile.text,
    truncated,
    totalChars: chars.length,
    updatedAt: profile.updatedAt,
  }
}

/**
 * The profile text when the user has written something, else ''.
 *
 * Synchronous on purpose: the system prompt is assembled synchronously, and the
 * pointer must not appear for a missing, empty, or unreadable file — pointing
 * the model at nothing only buys a wasted tool call.
 */
export function profileTextIfAny(path) {
  try {
    const text = readFileSync(path, 'utf8')
    return text.trim() === '' ? '' : text
  } catch {
    return ''
  }
}

/** Non-blocking summary for the overview call. */
export async function describeProfile(path) {
  try {
    const profile = await readProfile(path)
    return {
      path,
      exists: profile.exists,
      updatedAt: profile.updatedAt,
      chars: profile.chars,
      maxChars: profile.maxChars,
      preview: profile.text.replace(/\s+/g, ' ').trim().slice(0, 120),
    }
  } catch (error) {
    return {
      path,
      exists: false,
      updatedAt: null,
      chars: 0,
      maxChars: PROFILE_MAX_CHARS,
      preview: '',
      problem: error instanceof Error ? error.message : String(error),
    }
  }
}
