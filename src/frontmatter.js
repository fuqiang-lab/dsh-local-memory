/**
 * Frontmatter: a flat `key: value` block delimited by `---` at the very start.
 *
 * Deliberately not a YAML implementation. The design fixes a small flat schema,
 * so a parser that understands exactly that schema is easier to keep byte-stable:
 * a write touches one value and never reformats the rest of the file.
 */

const FM_START = /^---\r?\n/
const KEY_RE = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/

function parseScalar(raw) {
  const value = raw.trim()
  if (value === '' || value === 'null' || value === '~') return null
  if (value === 'true') return true
  if (value === 'false') return false
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try {
      return JSON.parse(value)
    } catch {
      return value.slice(1, -1)
    }
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replace(/''/g, "'")
  }
  if (/^-?\d+$/.test(value)) {
    const integer = Number(value)
    if (Number.isSafeInteger(integer)) return integer
  }
  if (/^-?\d+\.\d+$/.test(value)) return Number(value)
  return value
}

/**
 * Split one document into frontmatter and body.
 *
 * @param {string} text
 * @returns {{hasFrontmatter: boolean, frontmatter: string, fields: Record<string, unknown>, body: string, bodyOffset: number, issues: string[]}}
 */
export function splitFrontmatter(text) {
  const source = String(text ?? '')
  const start = FM_START.exec(source)
  if (start === null) {
    return { hasFrontmatter: false, frontmatter: '', fields: {}, body: source, bodyOffset: 0, issues: [] }
  }

  const fields = {}
  const issues = []
  let offset = start[0].length
  let closed = false

  while (offset <= source.length) {
    const newline = source.indexOf('\n', offset)
    const lineEnd = newline === -1 ? source.length : newline
    const line = source.slice(offset, lineEnd).replace(/\r$/, '')
    const nextOffset = newline === -1 ? source.length : newline + 1

    if (line === '---') {
      closed = true
      return {
        hasFrontmatter: true,
        frontmatter: source.slice(0, nextOffset),
        fields,
        body: source.slice(nextOffset),
        bodyOffset: nextOffset,
        issues,
      }
    }

    if (line.trim() !== '' && !line.trimStart().startsWith('#')) {
      const match = KEY_RE.exec(line)
      if (match === null) {
        issues.push(`unparsed frontmatter line: ${line.slice(0, 80)}`)
      } else {
        fields[match[1]] = parseScalar(match[2])
      }
    }

    if (newline === -1) break
    offset = nextOffset
  }

  if (!closed) {
    issues.push('frontmatter is not closed by a second --- line')
  }
  return { hasFrontmatter: false, frontmatter: '', fields: {}, body: source, bodyOffset: 0, issues }
}

function plainScalarAllowed(value) {
  if (value.length === 0 || value.length > 400) return false
  if (value !== value.trim()) return false
  if (/[\u0000-\u001f\u007f"]/.test(value)) return false
  if (value.includes('#') || value.includes('\\')) return false
  if (/:\s/.test(value)) return false
  if (/^(true|false|null|~|-?\d+(\.\d+)?)$/i.test(value)) return false
  return /^[A-Za-z0-9\u0080-\uFFFF][A-Za-z0-9\u0080-\uFFFF ._/():+-]*$/u.test(value)
}

function renderScalar(value) {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'boolean' || typeof value === 'number') return String(value)
  const string = String(value)
  return plainScalarAllowed(string) ? string : JSON.stringify(string)
}

/**
 * Render a fresh frontmatter block. Insertion order is preserved so callers can
 * keep the schema order from DESIGN-v2 §6.
 */
export function serializeFrontmatter(fields) {
  const lines = ['---']
  for (const [key, value] of Object.entries(fields)) {
    lines.push(`${key}: ${renderScalar(value)}`)
  }
  lines.push('---')
  return `${lines.join('\n')}\n`
}

/**
 * Change only the `modified:` value inside the leading frontmatter.
 *
 * A body line that happens to say `modified:` is never considered. When the
 * field is absent the text is returned unchanged with `changed: false`; doctor,
 * not this function, reports the schema problem.
 */
export function touchModified(text, timestamp) {
  const source = String(text ?? '')
  const parsed = splitFrontmatter(source)
  if (!parsed.hasFrontmatter) return { text: source, changed: false }
  if (!('modified' in parsed.fields)) return { text: source, changed: false }

  const block = parsed.frontmatter
  const updated = block.replace(/^modified[ \t]*:[ \t]*.*$/m, `modified: ${renderScalar(timestamp)}`)
  if (updated === block) return { text: source, changed: false }
  return { text: updated + parsed.body, changed: true }
}

/** Read one frontmatter field from a document, or `undefined`. */
export function frontmatterField(text, key) {
  return splitFrontmatter(text).fields[key]
}

/**
 * Change several frontmatter values in place, preserving every other byte.
 * Fields that do not exist are reported instead of being appended: a missing
 * `as_of` is a schema error for doctor, not something to guess.
 */
export function setFrontmatterFields(text, updates) {
  const source = String(text ?? '')
  const parsed = splitFrontmatter(source)
  if (!parsed.hasFrontmatter) return { text: source, changed: false, missing: Object.keys(updates) }
  let block = parsed.frontmatter
  const missing = []
  for (const [key, value] of Object.entries(updates)) {
    const pattern = new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[ \\t]*:[ \\t]*.*$`, 'm')
    if (!pattern.test(block)) {
      missing.push(key)
      continue
    }
    block = block.replace(pattern, `${key}: ${renderScalar(value)}`)
  }
  const next = block + parsed.body
  return { text: next, changed: next !== source, missing }
}
