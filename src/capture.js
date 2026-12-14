/**
 * Bounded capture of one turn from the durable session log.
 *
 * `session/event` is a synchronous, post-commit feed: the text is copied here,
 * before any asynchronous write and before compaction can replace the surface.
 * The copy is deliberately lossy — one line of context and bounded tool
 * observations — because a merge prompt is not a transcript backup.
 */

import { pendingId } from './pending.js'
import { codePointLength } from './fsx.js'
import { rfc3339Local, utcMicros } from './time.js'

const REMEMBER_PATTERNS = [
  /^\s*(?:请|帮我|麻烦你?|劳驾)?\s*记(?:住|下来|一下|下)\s*[：:，,、.。!！\s]*/u,
  /^\s*(?:please\s+)?remember(?:\s+that)?\s*[：:，,\s]*/iu,
]

const MAX_EVENTS = 400

/** Text blocks of a message, joined without inventing separators. */
export function messageText(message) {
  if (message === null || typeof message !== 'object' || !Array.isArray(message.content)) return ''
  return message.content
    .filter(block => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
    .trim()
}

function oneLine(value, limit) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 1))}…`
}

function wasCut(value, limit) {
  return String(value ?? '').length > limit
}

/**
 * DSH's durable `TurnEndReason` is an object (`{ kind, ... }`); older fixtures
 * and some adapters use a bare string. Both forms must survive: recording every
 * aborted turn as "completed" would erase exactly the lesson turn/end exists for.
 */
export function turnReason(event) {
  const raw = event?.data?.reason
  if (typeof raw === 'string') return raw
  if (raw !== null && typeof raw === 'object') {
    if (typeof raw.kind === 'string') return raw.kind
    if (typeof raw.reason === 'string') return raw.reason
  }
  return 'completed'
}

function describeArguments(raw, limit) {
  if (typeof raw !== 'string' || raw.trim() === '') return ''
  try {
    const parsed = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return `(${oneLine(raw, limit)})`
    }
    const parts = []
    for (const [key, value] of Object.entries(parsed).slice(0, 4)) {
      const rendered = typeof value === 'string' ? oneLine(value, 60) : oneLine(JSON.stringify(value), 60)
      parts.push(`${key}=${rendered}`)
      if (parts.join(', ').length >= limit) break
    }
    return parts.length === 0 ? '' : `(${oneLine(parts.join(', '), limit)})`
  } catch {
    return `(${oneLine(raw, limit)})`
  }
}

function ownEvents(session) {
  try {
    return session?.ownEvents?.() ?? []
  } catch {
    return []
  }
}

function eventsForTurn(session, turn) {
  const events = ownEvents(session)
  const tail = events.slice(-MAX_EVENTS)
  if (!Number.isFinite(turn)) return tail
  for (let index = tail.length - 1; index >= 0; index -= 1) {
    if (tail[index]?.type === 'turn/start' && Number(tail[index]?.data?.turn) === turn) {
      return tail.slice(index)
    }
  }
  return tail
}

/**
 * Render the per-turn text described by DESIGN-v2 §8.2.
 *
 * @returns {{lines: string[], users: number, assistant: number, tools: number}}
 */
export function renderTurnLines({ session, turn, events, config }) {
  const limit = config.maxMessageChars
  const toolLimit = config.maxToolSummaryChars
  const lines = []
  let users = 0
  let assistants = 0
  let tools = 0
  let truncated = false

  const results = new Map()
  const called = new Set()
  for (const event of events) {
    if (event?.type === 'tool/call' && event.data?.callId !== undefined) called.add(event.data.callId)
    if (event?.type === 'tool/result') {
      const callId = event.data?.message?.toolCallId ?? event.data?.callId
      if (callId !== undefined) results.set(callId, event.data)
    }
  }

  for (const event of events) {
    if (event === null || typeof event !== 'object') continue
    switch (event.type) {
      case 'user/message': {
        if (event.data?.source?.kind !== 'user') continue
        const text = messageText(event.data)
        if (text === '') continue
        users += 1
        if (wasCut(text, limit)) truncated = true
        const id = typeof event.data?.id === 'string' ? event.data.id : undefined
        lines.push(`user${id === undefined ? '' : `[${id}]`}: ${oneLine(text, limit)}`)
        break
      }
      case 'assistant/message': {
        const text = messageText(event.data?.message)
        if (text === '') continue
        assistants += 1
        if (wasCut(text, limit)) truncated = true
        lines.push(`assistant: ${oneLine(text, limit)}`)
        break
      }
      case 'tool/call': {
        const name = oneLine(event.data?.name ?? 'tool', 80)
        tools += 1
        const callId = event.data?.callId
        const result = callId === undefined ? undefined : results.get(callId)
        const outcome = result === undefined
          ? 'pending'
          : result?.message?.isError === true ? 'error' : 'ok'
        const observation = result === undefined ? '' : messageText(result.message)
        if (wasCut(observation, toolLimit)) truncated = true
        const suffix = observation === '' ? '' : `: ${oneLine(observation, toolLimit)}`
        lines.push(`tool: ${name}${describeArguments(event.data?.arguments, toolLimit)} -> ${outcome}${suffix}`)
        break
      }
      case 'tool/result': {
        // Paired above, except a result whose call fell outside the window.
        const callId = event.data?.message?.toolCallId ?? event.data?.callId
        if (callId !== undefined && called.has(callId)) break
        const observation = messageText(event.data?.message)
        const outcome = event.data?.message?.isError === true || event.data?.error !== undefined ? 'error' : 'ok'
        if (observation !== '' || outcome === 'error') {
          tools += 1
          if (wasCut(observation, toolLimit)) truncated = true
          lines.push(`tool: ${oneLine(event.data?.error?.name ?? 'tool', 80)} -> ${outcome}${observation === '' ? '' : `: ${oneLine(observation, toolLimit)}`}`)
        }
        break
      }
      default:
        break
    }
  }

  return { lines, users, assistants, tools, truncated }
}

/** Split a long turn into `part` records, at line boundaries where possible. */
export function splitTurnText(text, { maxChars, maxParts }) {
  if (codePointLength(text) <= maxChars) return [{ text, truncated: false }]
  const lines = String(text).split('\n')
  const parts = []
  let current = []
  let currentChars = 0

  const push = () => {
    if (current.length === 0) return
    parts.push({ text: current.join('\n'), truncated: false })
    current = []
    currentChars = 0
  }

  for (const line of lines) {
    // An empty line is content: it is the paragraph break the reader relies on.
    // Dropping it would glue separate decisions into one run of lines.
    if (line === '') {
      if (current.length === 0) continue
      current.push('')
      currentChars += 1
      continue
    }
    let remaining = line
    while (remaining !== '') {
      const size = codePointLength(remaining)
      const separator = current.length === 0 ? 0 : 1
      if (currentChars + separator + size <= maxChars) {
        current.push(remaining)
        currentChars += separator + size
        remaining = ''
        break
      }
      if (current.length > 0) {
        push()
        continue
      }
      // One line larger than a whole part: hard slice on code points.
      const chars = [...remaining]
      const head = chars.slice(0, maxChars).join('')
      parts.push({ text: head, truncated: true })
      remaining = chars.slice(maxChars).join('')
    }
  }
  push()

  if (parts.length <= maxParts) return parts
  const head = parts.slice(0, maxParts - 1)
  const overflow = parts.slice(maxParts - 1).map(part => part.text).join('\n')
  const chars = [...overflow]
  const last = chars.slice(0, maxChars).join('')
  head.push({ text: last, truncated: true })
  return head
}

/**
 * Build the raw journal records for one `turn/end`.
 *
 * @returns {{records: object[], chars: number, truncated: boolean, turn: number, reason: string}}
 */
export function buildTurnRecords({ session, event, day, config, now = new Date() }) {
  const turn = Number(event?.data?.turn)
  const reason = turnReason(event)
  const events = eventsForTurn(session, Number.isFinite(turn) ? turn : undefined)
  const rendered = renderTurnLines({ session, turn, events, config })
  const header = `[turn ${Number.isFinite(turn) ? turn : '?'} · ${reason} · ${rfc3339Local(now)}]`
  const text = [header, ...rendered.lines].join('\n')
  const parts = splitTurnText(text, {
    maxChars: config.maxTurnChars,
    maxParts: config.maxTurnParts,
  })

  const records = parts.map((part, index) => {
    const body = index === 0 ? part.text : `[part ${index + 1}/${parts.length}]\n${part.text}`
    return {
      schema: 1,
      id: pendingId({ sessionId: String(session.id), turn: Number.isFinite(turn) ? turn : 0, part: index, phase: 'complete' }),
      session_id: String(session.id),
      day,
      turn: Number.isFinite(turn) ? turn : 0,
      part: index,
      phase: 'complete',
      kind: 'turn',
      reason,
      recorded_at: utcMicros(now),
      text: body,
      text_chars: codePointLength(body),
      truncated: part.truncated || rendered.truncated,
      deferred: false,
    }
  })

  return {
    records,
    chars: records.reduce((total, record) => total + record.text_chars, 0),
    truncated: records.some(record => record.truncated),
    turn: Number.isFinite(turn) ? turn : 0,
    reason,
  }
}

/** A minimal placeholder written when turn capture cannot finish in budget. */
export function buildPartialRecord({ session, event, day, now = new Date() }) {
  const turn = Number(event?.data?.turn)
  const reason = turnReason(event)
  const text = `[turn ${Number.isFinite(turn) ? turn : '?'} · ${reason} · ${rfc3339Local(now)}]\n(deferred: capture exceeded its budget)`
  return {
    schema: 1,
    id: pendingId({ sessionId: String(session.id), turn: Number.isFinite(turn) ? turn : 0, part: 0, phase: 'partial' }),
    session_id: String(session.id),
    day,
    turn: Number.isFinite(turn) ? turn : 0,
    part: 0,
    phase: 'partial',
    kind: 'turn',
    reason,
    recorded_at: utcMicros(now),
    text,
    text_chars: codePointLength(text),
    truncated: false,
    deferred: true,
  }
}

/** Detect an explicit "记住…" instruction at the start of a human message. */
export function detectRemember(text) {
  const source = String(text ?? '')
  for (const pattern of REMEMBER_PATTERNS) {
    const match = source.match(pattern)
    if (match !== null) {
      return { trigger: match[0].trim(), remainder: source.slice(match[0].length).trim() }
    }
  }
  return null
}

/** Build the `kind: explicit` record for one human message. */
export function buildExplicitRecord({ session, event, day, config, now = new Date() }) {
  if (event?.type !== 'user/message') return undefined
  if (event.data?.source?.kind !== 'user') return undefined
  const raw = messageText(event.data)
  const detected = detectRemember(raw)
  if (detected === null) return undefined
  const text = detected.remainder === '' ? raw : detected.remainder
  const cut = wasCut(text, config.maxMessageChars)
  const body = `[explicit · ${rfc3339Local(now)}]\n${oneLine(text, config.maxMessageChars)}`
  const messageId = typeof event.data?.id === 'string' ? event.data.id : `seq-${event.seq ?? 'unknown'}`
  return {
    schema: 1,
    id: pendingId({ sessionId: String(session.id), messageId }),
    session_id: String(session.id),
    day,
    turn: 0,
    part: 0,
    phase: 'complete',
    kind: 'explicit',
    reason: 'explicit',
    message_id: messageId,
    recorded_at: utcMicros(now),
    text: body,
    text_chars: codePointLength(body),
    truncated: cut,
    deferred: false,
  }
}
