import assert from 'node:assert/strict'
import test from 'node:test'

import { buildExplicitRecord, buildTurnRecords, detectRemember, messageText, splitTurnText } from '../src/capture.js'
import { resolveConfig } from '../src/config.js'
import { localDay, rfc3339Local } from '../src/time.js'

const { config } = resolveConfig({})
const NOW = new Date('2026-12-13T12:00:00+08:00')

function turnEvents(reason = 'completed') {
  return [
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    {
      type: 'user/message',
      seq: 1,
      data: { id: 'msg-1', source: { kind: 'user' }, content: [{ type: 'text', text: '做记忆插件' }] },
    },
    {
      type: 'assistant/message',
      seq: 2,
      data: { message: { role: 'assistant', content: [{ type: 'text', text: '先做存储层。' }] } },
    },
    {
      type: 'tool/call',
      seq: 3,
      data: { turn: 1, step: 1, callId: 'c1', name: 'read_file', arguments: '{"path":"a.md"}' },
    },
    {
      type: 'tool/result',
      seq: 4,
      data: {
        message: { role: 'tool', toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'ok' }] },
      },
    },
    { type: 'turn/end', seq: 5, data: { turn: 1, reason } },
  ]
}

function session(events) {
  return {
    id: 'session-abc123',
    header: { createdAt: NOW.getTime(), cwd: process.cwd() },
    ownEvents: () => events,
  }
}

test('messageText joins text blocks and ignores other blocks', () => {
  assert.equal(messageText({ content: [{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }] }), 'a\nb')
  assert.equal(messageText({ content: [] }), '')
  assert.equal(messageText(undefined), '')
})

test('buildTurnRecords renders the bounded turn text and a stable id', () => {
  const events = turnEvents()
  const built = buildTurnRecords({ session: session(events), event: events[5], day: '2026-12-13', config, now: NOW })
  assert.equal(built.records.length, 1)
  const [record] = built.records
  assert.equal(record.session_id, 'session-abc123')
  assert.equal(record.day, '2026-12-13')
  assert.equal(record.turn, 1)
  assert.equal(record.phase, 'complete')
  assert.equal(record.reason, 'completed')
  assert.match(record.text, /^\[turn 1 · completed · 2026-12-13T12:00:00\+08:00\]/)
  assert.match(record.text, /user\[msg-1\]: 做记忆插件/)
  assert.match(record.text, /assistant: 先做存储层。/)
  assert.match(record.text, /tool: read_file\(path=a\.md\) -> ok: ok/)
  assert.equal(record.text_chars, [...record.text].length)
  assert.equal(record.id.startsWith('sha256:'), true)
})

test('a non-completed reason is kept and does not change the phase', () => {
  const events = turnEvents('aborted')
  const built = buildTurnRecords({ session: session(events), event: events[5], day: '2026-12-13', config, now: NOW })
  assert.equal(built.reason, 'aborted')
  assert.equal(built.records[0].phase, 'complete')
  assert.match(built.records[0].text, /\[turn 1 · aborted/)
})

test('the durable TurnEndReason object form is understood', () => {
  const events = turnEvents()
  events[5] = {
    type: 'turn/end',
    seq: 5,
    data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } },
  }
  const built = buildTurnRecords({ session: session(events), event: events[5], day: '2026-12-13', config, now: NOW })
  assert.equal(built.reason, 'aborted')
  assert.match(built.records[0].text, /\[turn 1 · aborted/)
})

test('a bounded message is marked truncated', () => {
  const events = [
    { type: 'turn/start', data: { turn: 1 } },
    {
      type: 'user/message',
      data: { id: 'm1', source: { kind: 'user' }, content: [{ type: 'text', text: 'x'.repeat(300) }] },
    },
    { type: 'turn/end', data: { turn: 1, reason: 'completed' } },
  ]
  const built = buildTurnRecords({
    session: session(events),
    event: events[2],
    day: '2026-12-13',
    config: { ...config, maxMessageChars: 100 },
    now: NOW,
  })
  assert.equal(built.records[0].truncated, true)
  assert.ok([...built.records[0].text].length < 300)
})

test('injected user messages are not mistaken for the human prompt', () => {
  const events = [
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'user/message', data: { id: 'i1', source: { kind: 'plugin' }, content: [{ type: 'text', text: 'injected' }] } },
    { type: 'user/message', data: { id: 'm2', source: { kind: 'user' }, content: [{ type: 'text', text: 'real' }] } },
    { type: 'turn/end', data: { turn: 2, reason: 'completed' } },
  ]
  const built = buildTurnRecords({ session: session(events), event: events[3], day: '2026-12-13', config, now: NOW })
  assert.doesNotMatch(built.records[0].text, /injected/)
  assert.match(built.records[0].text, /user\[m2\]: real/)
})

test('long turns split into bounded parts at line boundaries', () => {
  const lines = Array.from({ length: 30 }, (_, index) => `line ${index} ${'x'.repeat(20)}`)
  const parts = splitTurnText(lines.join('\n'), { maxChars: 100, maxParts: 4 })
  assert.equal(parts.length, 4)
  assert.ok(parts.every(part => [...part.text].length <= 100))
  assert.equal(parts[parts.length - 1].truncated, true)
})

test('paragraph breaks survive a split', () => {
  const blocks = Array.from({ length: 30 }, (_, index) => `line ${index} ${'x'.repeat(18)}`)
  const parts = splitTurnText(blocks.join('\n\n'), { maxChars: 120, maxParts: 40 })
  assert.ok(parts.length > 1, 'the text really was split')
  assert.ok(parts.some(part => part.text.includes('\n\n')), 'a blank line is kept, not swallowed')
  assert.ok(parts.every(part => [...part.text].length <= 120))
})

test('a single enormous line is hard-sliced and flagged', () => {
  const parts = splitTurnText('y'.repeat(250), { maxChars: 100, maxParts: 8 })
  assert.equal(parts.length, 3)
  assert.equal(parts[0].truncated, true)
  assert.ok(parts.every(part => [...part.text].length <= 100))
})

test('turn records feed the journal with one id per part', () => {
  const lines = Array.from({ length: 20 }, (_, index) => `line ${index} ${'z'.repeat(40)}`)
  const events = [
    { type: 'turn/start', data: { turn: 3 } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: lines.join('\n') }] } } },
    { type: 'turn/end', data: { turn: 3, reason: 'completed' } },
  ]
  const built = buildTurnRecords({
    session: session(events),
    event: events[2],
    day: '2026-12-13',
    config: { ...config, maxTurnChars: 200, maxTurnParts: 3 },
    now: NOW,
  })
  assert.equal(built.records.length, 3)
  assert.deepEqual(built.records.map(record => record.part), [0, 1, 2])
  assert.equal(new Set(built.records.map(record => record.id)).size, 3)
})

test('detectRemember handles Chinese and English prefixes', () => {
  assert.equal(detectRemember('记住：使用 SQLite').remainder, '使用 SQLite')
  assert.equal(detectRemember('请记住 这条').remainder, '这条')
  assert.equal(detectRemember('remember: the API is v2').remainder, 'the API is v2')
  assert.equal(detectRemember('not a memory'), null)
})

test('buildExplicitRecord is idempotent by message id', () => {
  const event = {
    type: 'user/message',
    seq: 9,
    data: { id: 'msg-9', source: { kind: 'user' }, content: [{ type: 'text', text: '记住：部署在周五' }] },
  }
  const first = buildExplicitRecord({ session: session([]), event, day: '2026-12-13', config, now: NOW })
  const second = buildExplicitRecord({ session: session([]), event, day: '2026-12-13', config, now: NOW })
  assert.equal(first.kind, 'explicit')
  assert.equal(first.message_id, 'msg-9')
  assert.match(first.text, /部署在周五/)
  assert.equal(first.id, second.id)
})

test('local date formatting is stable', () => {
  assert.equal(localDay(NOW), '2026-12-13')
  assert.equal(rfc3339Local(NOW), '2026-12-13T12:00:00+08:00')
})
