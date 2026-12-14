/**
 * Local-time date helpers.
 *
 * Memory is grouped by the **local** day the session started, not by UTC and not
 * by the day a turn happens to be recorded. Everything here therefore reads the
 * host clock's local fields; only `recorded_at` in the journal is UTC.
 */

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/

function pad(value, width = 2) {
  return String(value).padStart(width, '0')
}

/** Local calendar day (`YYYY-MM-DD`) of one instant. */
export function localDay(date = new Date()) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** Strict `YYYY-MM-DD` check that also rejects impossible dates. */
export function isDay(value) {
  if (typeof value !== 'string') return false
  const match = DAY_RE.exec(value)
  if (match === null) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const probe = new Date(Date.UTC(year, month - 1, day))
  return probe.getUTCFullYear() === year
    && probe.getUTCMonth() === month - 1
    && probe.getUTCDate() === day
}

/** Add whole days to a `YYYY-MM-DD` string without DST drift. */
export function addDays(day, amount) {
  if (!isDay(day)) throw new TypeError(`not a day: ${day}`)
  const [year, month, date] = day.split('-').map(Number)
  const probe = new Date(Date.UTC(year, month - 1, date + amount, 12))
  return `${probe.getUTCFullYear()}-${pad(probe.getUTCMonth() + 1)}-${pad(probe.getUTCDate())}`
}

/** Compare two `YYYY-MM-DD` strings lexicographically (same as chronologically). */
export function compareDays(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

/** RFC 3339 with the host's local offset, second precision: `2026-12-07T23:55:01+08:00`. */
export function rfc3339Local(date = new Date()) {
  const offsetMinutes = -date.getTimezoneOffset()
  const sign = offsetMinutes >= 0 ? '+' : '-'
  const absolute = Math.abs(offsetMinutes)
  return `${localDay(date)}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    + `${sign}${pad(Math.floor(absolute / 60))}:${pad(absolute % 60)}`
}

/** UTC instant with microsecond precision for `recorded_at`. */
export function utcMicros(date = new Date()) {
  // JS keeps milliseconds; render them as six fractional digits (microseconds).
  return date.toISOString().replace(/\.(\d{3})Z$/, '.$1000Z')
}

/**
 * Local, filename-safe instant: `20261213T110000123`.
 *
 * Used in `.history/` names so snapshots sort chronologically as text and stay
 * comparable with the daily file's own date. Windows forbids `:` in file names,
 * hence the compact form.
 */
export function stampForFile(date = new Date()) {
  const millis = String(date.getMilliseconds()).padStart(3, '0')
  return `${localDay(date).replace(/-/g, '')}T${pad(date.getHours())}${pad(date.getMinutes())}`
    + `${pad(date.getSeconds())}${millis}`
}

/** Start day of a session from its durable header, falling back to now. */
export function sessionStartDay(session, now = new Date()) {
  const raw = session?.header?.createdAt
  let millis = Number.NaN
  if (typeof raw === 'number') {
    millis = raw
  } else if (typeof raw === 'string' && raw.length > 0) {
    const numeric = Number(raw)
    millis = Number.isFinite(numeric) ? numeric : Date.parse(raw)
  }
  if (!Number.isFinite(millis)) return localDay(now)
  const started = new Date(millis)
  if (Number.isNaN(started.getTime())) return localDay(now)
  return localDay(started)
}

/** Day of a `recorded_at` value, used only for diagnostics. */
export function dayOfInstant(instant) {
  const parsed = instant instanceof Date ? instant : new Date(instant)
  return Number.isNaN(parsed.getTime()) ? undefined : localDay(parsed)
}

/** Yesterday in local time, relative to the given instant. */
export function yesterday(now = new Date()) {
  return addDays(localDay(now), -1)
}
