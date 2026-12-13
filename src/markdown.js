/**
 * Block-level Markdown operations for the archive.
 *
 * Only two things matter here: where an ATX heading really is (never inside a
 * fenced or indented code block), and which bytes a segment owns. The scanner is
 * line-based but fence-aware; a regex over the whole file would treat `#` inside
 * a shell snippet as a new session.
 */

import { splitFrontmatter } from './frontmatter.js'

/** Fixed, Chinese, structural tokens. `language` never translates these. */
export const SEGMENT_HEADINGS = Object.freeze([
  '决策',
  '理由',
  '被否决的备选',
  '约束与坑',
  '当前状态',
  '下一步',
])

/** `project.md` adds the one section a per-session segment does not have. */
export const PROJECT_HEADINGS = Object.freeze(['项目', ...SEGMENT_HEADINGS])

export class SegmentError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'SegmentError'
    this.code = code
  }
}

export class DuplicateSegmentError extends SegmentError {
  constructor(heading) {
    super('DUPLICATE_SEGMENT', `more than one level-1 heading matches "${heading}"`)
    this.name = 'DuplicateSegmentError'
    this.heading = heading
  }
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/
const ATX = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/
const INDENTED = /^ {4,}\S/

function closesFence(line, fence) {
  const match = FENCE_CLOSE.exec(line)
  if (match === null) return false
  return match[1][0] === fence.char && match[1].length >= fence.length
}

function atxTitle(raw) {
  if (raw === undefined) return ''
  let title = raw.trim()
  // Strip an optional closing sequence: `## 决策 ##`.
  title = title.replace(/[ \t]+#+[ \t]*$/, '').trim()
  return title
}

/**
 * Every ATX heading with its byte-ish offsets.
 *
 * @param {string} text
 * @returns {Array<{level: number, title: string, start: number, bodyOffset: number, end: number}>}
 */
export function scanSections(text) {
  const source = String(text ?? '')
  const headings = []
  let fence = null
  let offset = 0

  while (offset <= source.length) {
    const newline = source.indexOf('\n', offset)
    const lineEnd = newline === -1 ? source.length : newline
    const nextOffset = newline === -1 ? source.length : newline + 1
    const line = source.slice(offset, lineEnd).replace(/\r$/, '')

    if (fence !== null) {
      if (closesFence(line, fence)) fence = null
    } else {
      const open = FENCE_OPEN.exec(line)
      if (open !== null) {
        fence = { char: open[1][0], length: open[1].length }
      } else if (!INDENTED.test(line)) {
        const match = ATX.exec(line)
        if (match !== null) {
          headings.push({
            level: match[1].length,
            title: atxTitle(match[2]),
            start: offset,
            bodyOffset: nextOffset,
            end: source.length,
          })
        }
      }
    }

    if (newline === -1) break
    offset = nextOffset
  }

  for (let index = 0; index < headings.length; index += 1) {
    const heading = headings[index]
    for (let later = index + 1; later < headings.length; later += 1) {
      if (headings[later].level <= heading.level) {
        heading.end = headings[later].start
        break
      }
    }
  }

  return headings
}

/** All level-1 segments in a document body. */
export function listSegments(text) {
  return scanSections(splitFrontmatter(text).body)
    .filter(section => section.level === 1)
    .map(section => {
      const body = splitFrontmatter(text).body
      return {
        heading: section.title,
        start: section.start,
        end: section.end,
        text: body.slice(section.start, section.end).replace(/\s+$/, '') + '\n',
      }
    })
}

/**
 * Find one level-1 segment by exact heading.
 *
 * Two matches is a hard error: guessing would silently merge two sessions' facts
 * into one segment and lose the other heading.
 */
export function findSegment(text, heading) {
  const body = splitFrontmatter(text).body
  const matches = scanSections(body).filter(section => section.level === 1 && section.title === heading)
  if (matches.length > 1) throw new DuplicateSegmentError(heading)
  return matches[0]
}

/** The first level-1 title in a document, or undefined. */
export function documentTitle(text) {
  const body = splitFrontmatter(text).body
  return scanSections(body).find(section => section.level === 1)?.title
}

/** Body of the first level-1 section, trimmed; used for `project.md` and reads. */
export function readBody(text) {
  const body = splitFrontmatter(text).body
  const first = scanSections(body).find(section => section.level === 1)
  if (first === undefined) return body.trim()
  return body.slice(first.bodyOffset, first.end).trim()
}

/** Remove an optional whole-document code fence the model wrapped everything in. */
export function stripOuterFence(text) {
  const source = String(text ?? '').trim()
  const match = /^(`{3,}|~{3,})[^\n]*\n([\s\S]*)\n\1[ \t]*$/.exec(source)
  if (match === null) return source
  return match[2].trim()
}

function scanForbidden(text) {
  const lines = String(text).split('\n')
  let fence = null
  for (const line of lines) {
    if (fence !== null) {
      if (closesFence(line, fence)) fence = null
      continue
    }
    const open = FENCE_OPEN.exec(line)
    if (open !== null) {
      fence = { char: open[1][0], length: open[1].length }
      continue
    }
    if (/<\s*(script|style|iframe)\b/i.test(line)) {
      throw new SegmentError('FORBIDDEN_TAG', 'segment body contains a script/style/iframe tag')
    }
    if (/javascript\s*:/i.test(line)) {
      throw new SegmentError('FORBIDDEN_TAG', 'segment body contains a javascript: URL')
    }
  }
}

/**
 * Validate a curated body against the fixed heading whitelist.
 *
 * Empty is legal at the file layer (an explicit clear produces it). Model output
 * is validated separately and never accepted as empty.
 *
 * @param {string} body
 * @param {{project?: boolean}} options `project.md` also allows `## 项目`
 */
export function validateBody(body, { project = false } = {}) {
  const source = String(body ?? '').replace(/\r\n/g, '\n')
  if (source.trim() === '') return { ok: true }
  if (/^---\s*$/m.test(source.split('\n')[0] ?? '')) {
    throw new SegmentError('FORBIDDEN_FRONTMATTER', 'body starts with frontmatter')
  }
  scanForbidden(source)

  const allowed = project ? PROJECT_HEADINGS : SEGMENT_HEADINGS
  let lastIndex = -1
  for (const section of scanSections(source)) {
    if (section.level === 1) {
      throw new SegmentError('BODY_LEVEL1', `body contains a level-1 heading "${section.title}"`)
    }
    if (section.level >= 4) {
      throw new SegmentError('HEADING_DEPTH', `body contains a level-${section.level} heading`)
    }
    if (section.level !== 2) continue
    const index = allowed.indexOf(section.title)
    if (index === -1) {
      throw new SegmentError('UNKNOWN_HEADING', `unknown section heading "${section.title}"`)
    }
    if (index <= lastIndex) {
      throw new SegmentError('HEADING_ORDER', `section "${section.title}" is out of order or repeated`)
    }
    lastIndex = index
  }
  if (lastIndex === -1) {
    throw new SegmentError('MISSING_HEADING', 'body has no whitelisted level-2 heading')
  }
  return { ok: true }
}

function normalizeBody(body) {
  return String(body ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\u0000/g, '')
    .trim()
}

/** `# heading\n\nbody\n`, or `# heading\n` when the body is empty. */
export function renderSegment(heading, body) {
  const normalized = normalizeBody(body)
  return normalized === '' ? `# ${heading}\n` : `# ${heading}\n\n${normalized}\n`
}

/**
 * Replace (or append) one session segment.
 *
 * Existing bytes outside the target range are preserved exactly: `before` runs
 * through the target heading line and `after` starts at the next heading.
 *
 * @returns {{text: string, status: 'replaced'|'created'|'unchanged', changed: boolean}}
 */
export function replaceSegment(text, heading, newBody) {
  const source = String(text ?? '')
  const bodyText = normalizeBody(newBody)
  if (bodyText !== '') validateBody(bodyText)

  const parsed = splitFrontmatter(source)
  const body = parsed.body
  const matches = scanSections(body).filter(section => section.level === 1 && section.title === heading)
  if (matches.length > 1) throw new DuplicateSegmentError(heading)

  if (matches.length === 0) {
    if (bodyText === '') {
      return { text: source, status: 'unchanged', changed: false }
    }
    const trimmed = body.replace(/[ \t]+$/u, '').replace(/\n+$/, '')
    const separator = parsed.hasFrontmatter && trimmed.length === 0 ? '\n' : ''
    const prefix = trimmed.length === 0 ? '' : `${trimmed}\n\n`
    const rendered = `${prefix}${separator}# ${heading}\n\n${bodyText}\n`
    const next = parsed.frontmatter + rendered
    return { text: next, status: next === source ? 'unchanged' : 'created', changed: next !== source }
  }

  const target = matches[0]
  const before = body.slice(0, target.bodyOffset)
  const after = body.slice(target.end)
  let replacement
  if (bodyText === '') {
    replacement = after.length === 0 ? '' : '\n'
  } else if (after.length === 0) {
    replacement = `\n${bodyText}\n`
  } else {
    replacement = `\n${bodyText}\n\n`
  }
  const nextBody = `${before}${replacement}${after}`
  const next = parsed.frontmatter + nextBody
  return { text: next, status: next === source ? 'unchanged' : 'replaced', changed: next !== source }
}

/**
 * Replace the body under the document's first level-1 heading.
 * Used for `project.md`; the heading line and frontmatter are preserved.
 */
export function replaceBody(text, newBody) {
  const source = String(text ?? '')
  const bodyText = normalizeBody(newBody)
  if (bodyText !== '') validateBody(bodyText, { project: true })

  const parsed = splitFrontmatter(source)
  const body = parsed.body
  const first = scanSections(body).find(section => section.level === 1)

  if (first === undefined) {
    const next = parsed.frontmatter + (bodyText === '' ? '' : `${bodyText}\n`)
    return { text: next, changed: next !== source }
  }

  const prefix = body.slice(0, first.bodyOffset)
  const replacement = bodyText === '' ? '' : `\n${bodyText}\n`
  const next = parsed.frontmatter + prefix + replacement
  return { text: next, changed: next !== source }
}

/**
 * One segment's canonical bytes, including its heading, for a history snapshot.
 * Inter-segment blank lines are file separators, not segment content.
 */
export function segmentBytes(text, heading) {
  const target = findSegment(text, heading)
  if (target === undefined) return undefined
  const body = splitFrontmatter(text).body
  const segment = body.slice(target.start, target.end).replace(/[ \t\r\n]+$/u, '')
  return `${segment}\n`
}
