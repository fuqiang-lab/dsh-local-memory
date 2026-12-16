/**
 * Block-level Markdown operations for the archive.
 *
 * The archive is plain Markdown a human can read: a day file is `# <day>` plus
 * one level-2 section per piece of work, and a section is a free-form title over
 * short fact bullets. Only two things matter to the code: where an ATX heading
 * really is (never inside a fenced or indented code block), and which bytes a
 * section owns. The scanner is line-based but fence-aware; a regex over the whole
 * file would treat `#` inside a shell snippet as a new heading.
 */

import { splitFrontmatter } from './frontmatter.js'

export class SegmentError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'SegmentError'
    this.code = code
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

/** Drop trailing blank lines and a trailing `---` rule from a section slice. */
function dropTrailingRule(text) {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n')
  while (lines.length > 0) {
    const last = lines[lines.length - 1].trim()
    if (last === '' || /^-{3,}$/.test(last)) {
      lines.pop()
      continue
    }
    break
  }
  return lines.join('\n')
}

/**
 * Every level-2 section of a document body, in file order.
 *
 * A section is one piece of work: its title is free text, so two sections may
 * share a title; `ordinal` is what tells them apart.
 *
 * @returns {Array<{heading: string, ordinal: number, start: number, end: number, text: string, body: string}>}
 */
export function listSegments(text) {
  const body = splitFrontmatter(text).body
  const seen = new Map()
  return scanSections(body)
    .filter(section => section.level === 2)
    .map(section => {
      const raw = body.slice(section.start, section.end)
      const ordinal = seen.get(section.title) ?? 0
      seen.set(section.title, ordinal + 1)
      return {
        heading: section.title,
        ordinal,
        start: section.start,
        end: section.end,
        text: `${dropTrailingRule(raw)}\n`,
        body: dropTrailingRule(raw.slice(section.bodyOffset - section.start)).trim(),
      }
    })
}

/**
 * The address a section is stored under: its title plus how many earlier
 * sections share that title. Persisted in `.state.json`, so a resumed session
 * keeps writing to the same section even after a model renames it.
 */
function addressOfNext(document, start) {
  const segments = listSegments(document)
  const index = segments.findIndex(segment => segment.start === start)
  if (index === -1) return undefined
  const heading = segments[index].heading
  let ordinal = 0
  for (let i = 0; i < index; i += 1) {
    if (segments[i].heading === heading) ordinal += 1
  }
  return { heading, ordinal }
}

/**
 * Resolve an address to a section, or undefined when it is gone.
 *
 * A missing section is normal: a human may have retitled or deleted it. The
 * caller then writes a fresh section instead of guessing which one was meant.
 *
 * @param {string} text
 * @param {{heading: string, ordinal?: number}|string|undefined} address
 */
export function locateSegment(text, address) {
  if (address === undefined || address === null) return undefined
  const heading = typeof address === 'string' ? address : address.heading
  if (typeof heading !== 'string' || heading === '') return undefined
  const wanted = typeof address === 'string' ? 0 : Number(address.ordinal ?? 0)
  const ordinal = Number.isFinite(wanted) && wanted > 0 ? Math.floor(wanted) : 0
  const matches = listSegments(text).filter(section => section.heading === heading)
  return matches[ordinal]
}

/** First section with this exact title. */
export function findSegment(text, heading) {
  return listSegments(text).find(section => section.heading === heading)
}

/**
 * Split one model-written section into its title and body.
 * The first line must be `## <title>`; nothing may precede it.
 */
export function parseSection(text) {
  const source = normalizeBody(text)
  const first = scanSections(source)[0]
  if (first === undefined || first.level !== 2) {
    throw new SegmentError('MISSING_TITLE', 'a section must start with a level-2 heading: ## <title>')
  }
  return { title: first.title, body: normalizeBody(source.slice(first.bodyOffset)) }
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
 * Validate curated Markdown before it reaches a file.
 *
 * Titles are free text; only the shape is fixed. A section is one level-2
 * heading over its content, level 3 is allowed underneath, nothing deeper, no
 * level-1 heading inside a body, no frontmatter. A `---` rule between sections
 * is a legal separator, not frontmatter.
 *
 * Empty is legal at the file layer (an explicit clear produces it). Model output
 * is validated separately and never accepted as empty.
 *
 * @param {string} body
 * @param {{project?: boolean}} options `project.md` holds several free sections
 */
export function validateBody(body, { project = false } = {}) {
  const source = String(body ?? '').replace(/\r\n/g, '\n')
  if (source.trim() === '') return { ok: true }
  if (/^[ \t]*---[ \t]*$/.test(source.split('\n')[0] ?? '')) {
    throw new SegmentError('FORBIDDEN_FRONTMATTER', 'body starts with frontmatter')
  }
  scanForbidden(source)

  const sections = scanSections(source)
  let titles = 0
  for (const section of sections) {
    if (section.level === 1) {
      throw new SegmentError('BODY_LEVEL1', `body contains a level-1 heading "${section.title}"`)
    }
    if (section.level >= 4) {
      throw new SegmentError('HEADING_DEPTH', `body contains a level-${section.level} heading`)
    }
    if (section.level !== 2) continue
    if (section.title === '') {
      throw new SegmentError('EMPTY_TITLE', 'a level-2 heading has no title')
    }
    titles += 1
  }

  if (!project) {
    const first = sections[0]
    if (titles === 0 || first.level !== 2 || source.slice(0, first.start).trim() !== '') {
      throw new SegmentError('MISSING_TITLE', 'a section must start with a level-2 heading: ## <title>')
    }
    if (titles > 1) {
      throw new SegmentError('EXTRA_TITLE', 'a section holds exactly one level-2 heading')
    }
    return { ok: true }
  }

  if (titles === 0) throw new SegmentError('MISSING_HEADING', 'body has no level-2 heading')
  return { ok: true }
}

function normalizeBody(body) {
  return String(body ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\u0000/g, '')
    .trim()
}

/** `## title\n\nbody\n`, or `## title\n` when the body is empty. */
export function renderSegment(title, body) {
  const normalized = normalizeBody(body)
  return normalized === '' ? `## ${title}\n` : `## ${title}\n\n${normalized}\n`
}

/**
 * Write one task section into a day file.
 *
 * `section` is the model's whole section text: `## <title>` first, then the
 * facts. `address` says where this session's section already lives
 * (`{heading, ordinal}`), or is null/undefined for a new one.
 *
 * Everything outside the target section is kept byte for byte, so a human edit
 * elsewhere in the file survives. A new section is appended after a `---` rule,
 * which is how a day's log reads top to bottom.
 *
 * @returns {{text: string, status: 'replaced'|'created'|'unchanged', changed: boolean, segment?: {heading: string, ordinal: number}}}
 */
export function replaceSegment(text, address, section) {
  const source = String(text ?? '')
  const sectionText = normalizeBody(section)
  if (sectionText !== '') validateBody(sectionText)

  const parsed = splitFrontmatter(source)
  const body = parsed.body
  const hit = locateSegment(source, address)

  if (hit === undefined) {
    if (sectionText === '') return { text: source, status: 'unchanged', changed: false }
    const { title } = parseSection(sectionText)
    const trimmed = body.replace(/[ \t]+$/u, '').replace(/\n+$/, '')
    // `---` separates one task from the next; the day's first task needs none.
    const gap = trimmed === ''
      ? ''
      : /\n[ \t]*-{3,}$/.test(trimmed)
        ? '\n\n'
        : listSegments(source).length > 0
          ? '\n\n---\n\n'
          : '\n\n'
    const start = trimmed.length + gap.length
    const next = `${parsed.frontmatter}${trimmed}${gap}${sectionText}\n`
    return {
      text: next,
      status: next === source ? 'unchanged' : 'created',
      changed: next !== source,
      segment: addressOfNext(next, start) ?? { heading: title, ordinal: 0 },
    }
  }

  const raw = body.slice(hit.start, hit.end)
  const core = dropTrailingRule(raw)
  const hadRule = /(?:^|\n)[ \t]*-{3,}[ \t]*(?:\n|$)/.test(raw.slice(core.length))
  const after = body.slice(hit.end)
  const chunk = sectionText === '' ? `## ${hit.heading}` : sectionText
  const gap = after.length === 0 ? '\n' : hadRule ? '\n---\n\n' : '\n\n'
  const nextBody = `${body.slice(0, hit.start)}${chunk}${gap}${after}`
  const next = parsed.frontmatter + nextBody
  return {
    text: next,
    status: next === source ? 'unchanged' : 'replaced',
    changed: next !== source,
    segment: addressOfNext(next, hit.start) ?? { heading: hit.heading, ordinal: hit.ordinal },
  }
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
 * One section's canonical bytes, including its heading line, for a history
 * snapshot. Blank lines and a `---` rule between sections are file separators,
 * not section content.
 */
export function segmentBytes(text, address) {
  const section = locateSegment(text, address)
  return section === undefined ? undefined : section.text
}
