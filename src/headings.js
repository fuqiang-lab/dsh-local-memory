/**
 * Session segment headings.
 *
 * A heading is a stable address for one session's segment. It keeps only
 * `[A-Za-z0-9._:-]`; every other character, including `#` and newlines, becomes
 * `-`. The mapping is persisted in `.state.json`, so a heading never changes even
 * if this function's rules later tighten.
 */

const ALLOWED = /[^A-Za-z0-9._:-]/g
const MAX_HEADING = 160

export class HeadingError extends Error {
  constructor(message) {
    super(message)
    this.name = 'HeadingError'
    this.code = 'INVALID_HEADING'
  }
}

/** @returns {string} a non-empty heading safe for an ATX line */
export function sessionHeading(sessionId) {
  const original = String(sessionId ?? '')
  if (original.trim().length === 0) throw new HeadingError('session id is empty')
  const replaced = original.trim().replace(ALLOWED, '-')
  const collapsed = replaced.replace(/-{2,}/g, '-').replace(/^[-.]+|[-.]+$/g, '')
  if (collapsed.length === 0) {
    throw new HeadingError(`session id "${original.slice(0, 40)}" has no heading-safe characters`)
  }
  return collapsed.slice(0, MAX_HEADING)
}

/** A file-name-safe slug derived from a heading (used only under `.history/`). */
export function historySlug(heading) {
  return sessionHeading(heading).replace(/[:.]/g, '-').slice(0, 80)
}
