import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DuplicateSegmentError,
  documentTitle,
  listSegments,
  readBody,
  replaceBody,
  replaceSegment,
  scanSections,
  segmentBytes,
  stripOuterFence,
  validateBody,
} from '../src/markdown.js'
import { serializeFrontmatter, splitFrontmatter, setFrontmatterFields, touchModified } from '../src/frontmatter.js'

const DOC = [
  '---',
  'title: 2026-12-13 会话归档',
  'type: daily-archive',
  'created: 2026-12-13',
  'modified: 2026-12-13T10:00:00+08:00',
  'schema: 1',
  'generator: test/0.1.0',
  '---',
  '',
  '# session-a',
  '',
  '## 决策',
  '- **A.** 理由：测试。',
  '',
  '# session-b',
  '',
  '## 决策',
  '- **B.** 理由：测试。',
  '',
].join('\n')

test('frontmatter parses flat fields and preserves the body', () => {
  const parsed = splitFrontmatter(DOC)
  assert.equal(parsed.hasFrontmatter, true)
  assert.equal(parsed.fields.title, '2026-12-13 会话归档')
  assert.equal(parsed.fields.schema, 1)
  assert.match(parsed.body, /^\n?# session-a/)
  assert.equal(parsed.frontmatter + parsed.body, DOC)
})

test('frontmatter round-trips and quotes unsafe values', () => {
  const fields = { title: 'a: b', modified: '2026-12-13T10:00:00+08:00', schema: 1 }
  const text = serializeFrontmatter(fields)
  const parsed = splitFrontmatter(text)
  assert.equal(parsed.fields.title, 'a: b')
  assert.equal(parsed.fields.modified, '2026-12-13T10:00:00+08:00')
  assert.equal(parsed.fields.schema, 1)
})

test('touchModified changes only the frontmatter field', () => {
  const touched = touchModified(DOC, '2026-12-13T11:00:00+08:00')
  assert.equal(touched.changed, true)
  assert.match(touched.text, /^modified: 2026-12-13T11:00:00\+08:00$/m)
  assert.match(touched.text, /## 决策\n- \*\*A\.\*\*/)
  assert.equal(touched.text.replace('2026-12-13T11:00:00+08:00', '2026-12-13T10:00:00+08:00'), DOC)
})

test('setFrontmatterFields reports missing fields instead of appending them', () => {
  const result = setFrontmatterFields(DOC, { as_of: '2026-12-12' })
  assert.deepEqual(result.missing, ['as_of'])
  assert.equal(result.text, DOC)
})

test('scanSections ignores headings inside fenced and indented code', () => {
  const text = [
    '# real',
    '',
    '```sh',
    '# not a heading',
    '## also not',
    '```',
    '',
    '    # indented code',
    '',
    '## 决策',
    '',
  ].join('\n')
  const sections = scanSections(text)
  assert.deepEqual(sections.map(section => [section.level, section.title]), [[1, 'real'], [2, '决策']])
})

test('scanSections gives each level-1 section an end at the next equal heading', () => {
  const sections = scanSections(splitFrontmatter(DOC).body)
  const levelOne = sections.filter(section => section.level === 1)
  assert.deepEqual(levelOne.map(section => section.title), ['session-a', 'session-b'])
  assert.ok(levelOne[0].end <= levelOne[1].start)
  assert.equal(levelOne[1].end, splitFrontmatter(DOC).body.length)
})

test('listSegments returns only level-1 sessions', () => {
  assert.deepEqual(listSegments(DOC).map(segment => segment.heading), ['session-a', 'session-b'])
})

test('replaceSegment touches only the target segment bytes', () => {
  const result = replaceSegment(DOC, 'session-a', '## 决策\n- **A2.** 理由：改了。')
  assert.equal(result.status, 'replaced')
  const secondBefore = segmentBytes(DOC, 'session-b')
  const secondAfter = segmentBytes(result.text, 'session-b')
  assert.equal(secondAfter, secondBefore)
  assert.match(result.text, /## 决策\n- \*\*A2\.\*\*/)
  assert.match(result.text, /# session-b\n\n## 决策\n- \*\*B\.\*\*/)
})

test('replaceSegment appends a new segment after the last one', () => {
  const result = replaceSegment(DOC, 'session-c', '## 当前状态\n- 新会话。')
  assert.equal(result.status, 'created')
  assert.match(result.text, /# session-b[\s\S]*# session-c\n\n## 当前状态\n- 新会话。\n$/)
  assert.equal(documentTitle(result.text), 'session-a')
})

test('replaceSegment with an empty body keeps the heading and drops the body', () => {
  const result = replaceSegment(DOC, 'session-a', '')
  assert.match(result.text, /# session-a\n\n# session-b/)
  assert.equal(segmentBytes(result.text, 'session-a'), '# session-a\n')
})

test('an empty body for a missing segment creates nothing', () => {
  const result = replaceSegment(DOC, 'session-missing', '')
  assert.equal(result.changed, false)
  assert.equal(result.text, DOC)
})

test('two identical level-1 headings are a hard error', () => {
  const duplicated = `${DOC}\n# session-a\n\n## 决策\n- duplicate.\n`
  assert.throws(() => replaceSegment(duplicated, 'session-a', '## 决策\n- x.'), DuplicateSegmentError)
})

test('validateBody enforces the whitelist, depth, and fixed order', () => {
  assert.equal(validateBody('## 决策\n- ok.\n## 下一步\n- ok.').ok, true)
  assert.throws(() => validateBody('# level one'), /level-1/)
  assert.throws(() => validateBody('## 未知\n- x.'), /unknown section/)
  assert.throws(() => validateBody('## 下一步\n- x.\n## 决策\n- y.'), /out of order/)
  assert.throws(() => validateBody('#### deep'), /level-4/)
  assert.throws(() => validateBody('## 决策\n<script>alert(1)</script>'), /script/)
})

test('fenced content is data, including fake headings and tags', () => {
  const body = '## 决策\n```sh\n# rm -rf /\n<script>no</script>\n```'
  assert.equal(validateBody(body).ok, true)
})

test('project bodies may use the 项目 heading, segment bodies may not', () => {
  assert.equal(validateBody('## 项目\n- x.', { project: true }).ok, true)
  assert.throws(() => validateBody('## 项目\n- x.'), /unknown section/)
})

test('replaceBody keeps the title line and rewrites only the body', () => {
  const project = serializeFrontmatter({ title: '项目记忆', type: 'project-memory' }) + '\n# 项目记忆\n\n旧内容\n'
  const result = replaceBody(project, '## 项目\n- 新内容。')
  assert.match(result.text, /^---/)
  assert.match(result.text, /# 项目记忆\n\n## 项目\n- 新内容。\n$/)
  assert.equal(readBody(result.text), '## 项目\n- 新内容。')
})

test('readBody returns the body of the first level-1 section', () => {
  assert.equal(readBody(DOC), '## 决策\n- **A.** 理由：测试。')
})

test('stripOuterFence removes one whole-document fence only', () => {
  assert.equal(stripOuterFence('```markdown\n## 决策\n- x.\n```'), '## 决策\n- x.')
  assert.equal(stripOuterFence('## 决策\n- x.'), '## 决策\n- x.')
})
