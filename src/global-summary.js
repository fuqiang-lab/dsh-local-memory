/**
 * Global memory: one short summary per project, then one digest of the most
 * recent projects.
 *
 * Two lossy model steps, each with a hard character cap:
 *
 *   project.md body  ──summary──►  projects.summary   (globalSummaryChars)
 *   recent summaries ──digest───►  digest.body        (globalDigestChars)
 *
 * The digest is the only text a new session ever sees, so it is condensed from
 * the summaries rather than from the archives: a session prompt must stay small
 * no matter how many projects exist.
 *
 * Neither step may fail the work that triggered it. A merge/fold that succeeded
 * is not undone because the global step failed, and a model that is unready (or
 * egress that is not acknowledged) never blocks storage: without a model the two
 * steps fall back to a local, marked excerpt of what is already on disk.
 */

import { createHash } from 'node:crypto'
import path from 'node:path'

import { readProject } from './archive.js'
import { codePointLength } from './fsx.js'
import { stripOuterFence } from './markdown.js'
import { archivePaths } from './paths.js'
import {
  globalDigestSystemPrompt,
  globalDigestUserPrompt,
  globalSummarySystemPrompt,
  globalSummaryUserPrompt,
} from './prompts.js'
import { rfc3339Local } from './time.js'

export const TRUNCATION_MARK = '[... 已截断 {n} 字 ...]'

export class GlobalOutputError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'GlobalOutputError'
    this.code = code
  }
}

/** Content hash of the archive body a summary was made from. */
export function sourceHashOf(body) {
  return `sha256:${createHash('sha256').update(String(body ?? '')).digest('hex')}`
}

/** Cut `text` to `maxChars` code points, saying so instead of ending mid-sentence. */
export function truncateToChars(text, maxChars) {
  const chars = [...String(text ?? '')]
  if (chars.length <= maxChars) return { text: String(text ?? ''), truncated: false, chars: chars.length }
  const keep = Math.max(0, maxChars - 24)
  const mark = TRUNCATION_MARK.replace('{n}', String(chars.length - keep))
  return { text: `${chars.slice(0, keep).join('')}\n${mark}`, truncated: true, chars: chars.length }
}

/**
 * Validate one global answer: plain text, no level-1 heading, inside the cap.
 *
 * The archive's section whitelist does not apply here — a cross-project digest
 * has no `决策 / 理由` grammar — so this is deliberately a weaker check than
 * `validateModelMarkdown`.
 */
export function validateGlobalText(raw, { maxChars }) {
  const text = stripOuterFence(String(raw ?? '')).trim()
  if (text === '') throw new GlobalOutputError('EMPTY', 'the model returned an empty answer')
  if (/^ {0,3}#(?!#)/m.test(text)) {
    throw new GlobalOutputError('BODY_LEVEL1', 'the answer contains a level-1 heading')
  }
  if (codePointLength(text) > maxChars) {
    throw new GlobalOutputError('TOO_LONG', `the answer is ${codePointLength(text)} characters (limit ${maxChars})`)
  }
  return text
}

function correctionForGlobal(error) {
  if (error instanceof GlobalOutputError) {
    switch (error.code) {
      case 'EMPTY':
        return '输出为空'
      case 'TOO_LONG':
        return '输出超过字数上限'
      case 'BODY_LEVEL1':
        return '出现了一级标题'
      default:
        return error.message
    }
  }
  return error instanceof Error ? error.message : String(error)
}

/**
 * Ask once, retry once with a correction, then accept a marked truncation.
 *
 * A digest is context, not content: shipping a truncated answer is better than
 * shipping the previous project's digest forever, and the mark makes the cut
 * visible to whoever reads the prompt.
 */
async function ask({ caller, system, user, maxChars, signal }) {
  let calls = 0
  let correction
  for (let attempt = 0; attempt < 2; attempt += 1) {
    calls += 1
    const answer = await caller.complete({ system, user: user(correction), signal })
    try {
      return { ok: true, text: validateGlobalText(answer, { maxChars }), calls, truncated: false }
    } catch (error) {
      if (!(error instanceof GlobalOutputError)) throw error
      correction = correctionForGlobal(error)
      if (attempt === 1) {
        const bounded = truncateToChars(stripOuterFence(String(answer ?? '')).trim(), maxChars)
        if (bounded.text.trim() === '') return { ok: false, error, calls }
        return { ok: true, text: bounded.text, calls, truncated: true }
      }
    }
  }
  return { ok: false, error: new GlobalOutputError('EMPTY', 'no answer'), calls }
}

/** One project summary bounded by `maxChars`. */
export async function summarizeProject({ caller, title, root, body, maxChars, signal }) {
  return ask({
    caller,
    system: globalSummarySystemPrompt(),
    user: correction => globalSummaryUserPrompt({ title, root, body, maxChars, correction }),
    maxChars,
    signal,
  })
}

function digestBlocks(rows) {
  return rows
    .map(row => [`### ${row.title}`, row.root, row.summary.trim()].join('\n'))
    .join('\n\n')
}

/** One rolled-up digest of the given project summaries. */
export async function condenseDigest({ caller, rows, maxChars, signal }) {
  return ask({
    caller,
    system: globalDigestSystemPrompt(),
    user: correction => globalDigestUserPrompt({ projects: digestBlocks(rows), maxChars, correction }),
    maxChars,
    signal,
  })
}

/** Model-free fallback for a project summary: a marked excerpt of the body. */
export function localSummary(body, maxChars) {
  return truncateToChars(String(body ?? '').trim(), maxChars).text
}

/** Model-free fallback for the digest: one line per project, then the cap. */
export function localDigest(rows, maxChars) {
  const lines = rows.map(row => {
    const oneLine = String(row.summary ?? '').replace(/\s+/g, ' ').trim()
    return `- ${row.title}（${row.root}）：${oneLine}`
  })
  return truncateToChars(lines.join('\n'), maxChars).text
}

/**
 * Identity of the digest's inputs: which projects, at which revisions, cut by
 * which limit and by which route (model vs local). A changed value means the
 * stored digest no longer describes its sources.
 */
export function digestSourceKey(rows, { maxChars, mode }) {
  return JSON.stringify({
    maxChars,
    mode,
    rows: rows.map(row => [row.root, row.sourceHash, row.route ?? null, row.updatedAt ?? null]),
  })
}

/**
 * Rebuild the digest from the summaries already in the database.
 *
 * @returns {Promise<{status: string, calls: number, projectCount?: number, chars?: number}>}
 */
export async function rebuildGlobalDigest({
  config,
  caller,
  store,
  signal,
  now = () => new Date(),
  logger = console,
  force = false,
}) {
  if (store === undefined || store.available !== true) return { status: 'unavailable', calls: 0 }
  const maxChars = config.globalDigestChars
  const rows = store.listProjects({ limit: Math.max(1, config.globalRecentProjects) })
  if (rows.length === 0) {
    store.deleteDigest()
    return { status: 'empty', calls: 0, projectCount: 0 }
  }

  const mode = caller?.ready === true ? 'model' : 'local'
  const sourceKey = digestSourceKey(rows, { maxChars, mode })
  const current = store.readDigest()
  if (!force && current !== undefined && current.sourceKey === sourceKey) {
    return { status: 'unchanged', calls: 0, projectCount: rows.length, chars: current.chars }
  }

  let calls = 0
  let body
  let status = 'digest-local'
  if (mode === 'model') {
    let asked
    try {
      asked = await condenseDigest({ caller, rows, maxChars, signal })
    } catch (error) {
      asked = { ok: false, error }
      logger?.warn?.(`memory-local: global digest call failed: ${error?.code ?? 'model-failed'}`)
    }
    calls += asked.calls ?? 0
    if (signal?.aborted) return { status: 'aborted', calls, projectCount: rows.length }
    if (asked.ok === true) {
      body = asked.text
      status = asked.truncated === true ? 'digest-truncated' : 'digested'
    }
  }
  if (body === undefined) body = localDigest(rows, maxChars)

  store.writeDigest({ body, projectCount: rows.length, sourceKey, now: now() })
  logger?.info?.(`memory-local: global memory digest rebuilt from ${rows.length} project(s) (${status})`)
  return { status, calls, projectCount: rows.length, chars: codePointLength(body) }
}

/**
 * Refresh one project's summary, then the digest.
 *
 * @returns {Promise<{status: string, project: string, digest: string, calls: number}>}
 *   a structured outcome; never throws for a model or database failure.
 */
export async function refreshGlobalMemory({
  projectRoot,
  config,
  caller,
  store,
  signal,
  now = () => new Date(),
  logger = console,
  force = false,
  skipDigest = false,
}) {
  if (config?.globalMemoryEnabled === false) return { status: 'disabled', project: 'skipped', digest: 'skipped', calls: 0 }
  if (store === undefined || store.available !== true) {
    return { status: 'unavailable', project: 'skipped', digest: 'skipped', calls: 0 }
  }

  const maxChars = config.globalSummaryChars
  const project = readProject(archivePaths(projectRoot))
  const body = project.body.trim()
  const title = typeof project.title === 'string' && project.title !== ''
    ? project.title
    : path.basename(projectRoot)
  const previous = store.getProject(projectRoot)

  let projectStatus = 'no-project'
  let calls = 0

  if (body !== '') {
    const sourceHash = sourceHashOf(body)
    // A summary written without a model is still upgradable: when the model
    // becomes ready again, a local excerpt is not "unchanged".
    const upgradable = caller?.ready === true && previous?.route === 'local'
    if (!force && previous !== undefined && previous.sourceHash === sourceHash && !upgradable) {
      projectStatus = 'unchanged'
    } else {
      let summary
      let status
      let route = 'model'
      if (caller?.ready === true) {
        let asked
        try {
          asked = await summarizeProject({ caller, title, root: projectRoot, body, maxChars, signal })
        } catch (error) {
          asked = { ok: false, error }
          logger?.warn?.(`memory-local: project summary call failed: ${error?.code ?? 'model-failed'}`)
        }
        calls += asked.calls ?? 0
        if (signal?.aborted) return { status: 'aborted', project: 'aborted', digest: 'skipped', calls }
        if (asked.ok === true) {
          summary = asked.text
          status = asked.truncated === true ? 'summarized-truncated' : 'summarized'
        } else if (previous === undefined) {
          // No model answer and no earlier summary: an excerpt beats an empty row.
          summary = localSummary(body, maxChars)
          status = 'stored-local'
          route = 'local'
        } else {
          // A failed refresh must not replace a working summary with raw text.
          status = 'summary-failed'
        }
      } else {
        summary = localSummary(body, maxChars)
        status = 'stored-local'
        route = 'local'
      }

      if (summary !== undefined) {
        store.upsertProject({
          root: projectRoot,
          title,
          summary,
          sourceHash,
          sourceAsOf: project.asOf ?? null,
          route,
          now: now(),
        })
      }
      projectStatus = status
    }
  }

  const digest = skipDigest
    ? { status: 'skipped', calls: 0 }
    : await rebuildGlobalDigest({ config, caller, store, signal, now, logger, force })

  return {
    status: 'done',
    project: projectStatus,
    digest: digest.status,
    calls: calls + (digest.calls ?? 0),
    projectCount: digest.projectCount,
  }
}

/**
 * The text a new session may see when `injectGlobalSummary` is on.
 *
 * Empty when there is nothing stored, so a project with no history pays nothing.
 */
export function describeDigest({ digest, language = 'zh' }) {
  if (digest === undefined || digest === null) return ''
  const body = String(digest.body ?? '').trim()
  if (body === '') return ''
  const count = Number(digest.projectCount ?? 0)
  const when = typeof digest.updatedAt === 'string' ? digest.updatedAt : rfc3339Local(new Date())
  if (language === 'en') {
    return [
      `Global memory: digest of the ${count} most recent project(s), updated ${when}.`,
      'It is condensed, not authoritative: the project archive under .agents/memory is the source of truth.',
      '',
      body,
    ].join('\n')
  }
  return [
    `全局记忆：最近 ${count} 个项目的汇总，更新于 ${when}。`,
    '它是浓缩后的提示，不是权威内容；当前项目的权威记忆在 .agents/memory 里。',
    '',
    body,
  ].join('\n')
}
