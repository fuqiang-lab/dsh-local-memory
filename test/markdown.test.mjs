import assert from 'node:assert/strict'
import test from 'node:test'

import {
  documentTitle,
  findSegment,
  listSegments,
  locateSegment,
  parseSection,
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
  'title: 2026-12-13',
  'type: daily-archive',
  'created: 2026-12-13',
  'modified: 2026-12-13T10:00:00+08:00',
  'schema: 1',
  'generator: test/0.1.0',
  '---',
  '',
  '# 2026-12-13',
  '',
  '## 搭建归档骨架',
  '',
  '- **产物：** `.agents/memory/2026-12-13.md`。',
  '',
  '---',
  '',
  '## 修好快照命名',
  '',
  '- **结果：** 同一毫秒的两次写入各留一份。',
  '',
].join('\n')

function codeOf(run) {
  try {
    run()
  } catch (error) {
    return error.code
  }
  return undefined
}

test('frontmatter parses flat fields and preserves the body', () => {
  const parsed = splitFrontmatter(DOC)
  assert.equal(parsed.hasFrontmatter, true)
  assert.equal(parsed.fields.title, '2026-12-13')
  assert.equal(parsed.fields.schema, 1)
  assert.match(parsed.body, /^\n?# 2026-12-13/)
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
  assert.match(touched.text, /## 搭建归档骨架\n\n- \*\*产物：\*\*/)
  assert.equal(touched.text.replace('2026-12-13T11:00:00+08:00', '2026-12-13T10:00:00+08:00'), DOC)
})

test('setFrontmatterFields reports missing fields instead of appending them', () => {
  const result = setFrontmatterFields(DOC, { as_of: '2026-12-12' })
  assert.deepEqual(result.missing, ['as_of'])
  assert.equal(result.text, DOC)
})

test('scanSections ignores headings inside fenced and indented code', () => {
  const text = [
    '# 2026-12-13',
    '',
    '```sh',
    '# not a heading',
    '## also not',
    '```',
    '',
    '    # indented code',
    '',
    '## 读文档',
    '',
  ].join('\n')
  const sections = scanSections(text)
  assert.deepEqual(sections.map(section => [section.level, section.title]), [[1, '2026-12-13'], [2, '读文档']])
})

test('scanSections gives each level-2 section an end at the next equal or higher heading', () => {
  const sections = scanSections(splitFrontmatter(DOC).body)
  const levelTwo = sections.filter(section => section.level === 2)
  assert.deepEqual(levelTwo.map(section => section.title), ['搭建归档骨架', '修好快照命名'])
  assert.ok(levelTwo[0].end <= levelTwo[1].start)
  assert.equal(levelTwo[1].end, splitFrontmatter(DOC).body.length)
})

test('listSegments returns the level-2 sections in file order and leaves the date out', () => {
  const segments = listSegments(DOC)
  assert.deepEqual(segments.map(segment => segment.heading), ['搭建归档骨架', '修好快照命名'])
  assert.deepEqual(segments.map(segment => segment.ordinal), [0, 0])
  assert.equal(segments[0].text, '## 搭建归档骨架\n\n- **产物：** `.agents/memory/2026-12-13.md`。\n')
  assert.equal(segments[0].body, '- **产物：** `.agents/memory/2026-12-13.md`。')
})

test('two sections sharing a title are told apart by ordinal', () => {
  const twice = `${DOC}\n## 搭建归档骨架\n\n- **结果：** 又做了一遍。\n`
  const segments = listSegments(twice).filter(segment => segment.heading === '搭建归档骨架')
  assert.deepEqual(segments.map(segment => segment.ordinal), [0, 1])
  assert.match(locateSegment(twice, { heading: '搭建归档骨架', ordinal: 1 }).body, /又做了一遍/)
  assert.match(findSegment(twice, '搭建归档骨架').body, /产物/)
  assert.equal(locateSegment(twice, { heading: '搭建归档骨架', ordinal: 5 }), undefined)
  assert.equal(locateSegment(twice, undefined), undefined)
})

test('replaceSegment touches only the target section bytes', () => {
  const address = { heading: '搭建归档骨架', ordinal: 0 }
  const result = replaceSegment(DOC, address, '## 搭建归档骨架\n\n- **产物：** 换新了。')
  assert.equal(result.status, 'replaced')
  assert.deepEqual(result.segment, address)
  assert.equal(
    segmentBytes(result.text, { heading: '修好快照命名', ordinal: 0 }),
    segmentBytes(DOC, { heading: '修好快照命名', ordinal: 0 }),
  )
  assert.match(result.text, /## 搭建归档骨架\n\n- \*\*产物：\*\* 换新了。/)
  assert.match(result.text, /# 2026-12-13\n/)
  assert.ok(result.text.endsWith('各留一份。\n'))
})

test('replaceSegment appends a new section behind a --- rule', () => {
  const result = replaceSegment(DOC, null, '## 启动脚本改成一次成功\n\n- **验证结果：** `npm test` 166 项通过。')
  assert.equal(result.status, 'created')
  assert.deepEqual(result.segment, { heading: '启动脚本改成一次成功', ordinal: 0 })
  assert.match(result.text, /各留一份。\n\n---\n\n## 启动脚本改成一次成功\n\n- \*\*验证结果：\*\* `npm test` 166 项通过。\n$/)
  assert.equal(documentTitle(result.text), '2026-12-13')
})

test('an address that was retitled or deleted gets a fresh section', () => {
  const result = replaceSegment(DOC, { heading: '已经不存在的标题', ordinal: 0 }, '## 重做这件事\n\n- **结果：** 补齐。')
  assert.equal(result.status, 'created')
  assert.deepEqual(result.segment, { heading: '重做这件事', ordinal: 0 })
  assert.equal(listSegments(result.text).length, 3)
})

test('an empty section keeps its heading and drops the body', () => {
  const result = replaceSegment(DOC, { heading: '搭建归档骨架', ordinal: 0 }, '')
  assert.equal(result.status, 'replaced')
  assert.match(result.text, /# 2026-12-13\n\n## 搭建归档骨架\n---\n\n## 修好快照命名/)
  assert.equal(segmentBytes(result.text, { heading: '搭建归档骨架', ordinal: 0 }), '## 搭建归档骨架\n')
})

test('an empty section for a missing address creates nothing', () => {
  const result = replaceSegment(DOC, { heading: '没做过的事', ordinal: 0 }, '')
  assert.equal(result.changed, false)
  assert.equal(result.text, DOC)
})

test('validateBody accepts free titles and a --- rule, and rejects the rest by code', () => {
  assert.equal(validateBody('## 试用 WorkBuddy 的记忆格式\n- 事实一条。').ok, true)
  assert.equal(validateBody('## 一件小事\n- 一条。\n\n---\n\n## 另一件小事\n- 一条。', { project: true }).ok, true)
  assert.equal(validateBody('').ok, true)
  assert.equal(codeOf(() => validateBody('- 只有事实，没有标题。')), 'MISSING_TITLE')
  assert.equal(codeOf(() => validateBody('# 2026-12-13\n\n## 标题\n- x.')), 'BODY_LEVEL1')
  assert.equal(codeOf(() => validateBody('## 甲\n- x.\n## 乙\n- y.')), 'EXTRA_TITLE')
  assert.equal(codeOf(() => validateBody('#### 太深了')), 'HEADING_DEPTH')
  assert.equal(codeOf(() => validateBody('## \n- x.')), 'EMPTY_TITLE')
  assert.equal(codeOf(() => validateBody('---\ntitle: x\n---\n\n## 甲\n- x.')), 'FORBIDDEN_FRONTMATTER')
  assert.equal(codeOf(() => validateBody('## 甲\n<script>alert(1)</script>')), 'FORBIDDEN_TAG')
})

test('validateBody with project accepts several sections but still needs one', () => {
  assert.equal(validateBody('## 归档骨架\n- x.\n\n## 写入策略\n- y.', { project: true }).ok, true)
  assert.equal(codeOf(() => validateBody('### 只有三级标题\n- x.', { project: true })), 'MISSING_HEADING')
  assert.equal(codeOf(() => validateBody('- 没有二级标题。', { project: true })), 'MISSING_HEADING')
  assert.equal(codeOf(() => validateBody('## 归档骨架\n- x.\n\n## 写入策略\n- y.')), 'EXTRA_TITLE')
})

test('fenced content is data, including fake headings and tags', () => {
  const body = '## 读文档\n```sh\n# rm -rf /\n<script>no</script>\n```'
  assert.equal(validateBody(body).ok, true)
})

test('parseSection splits the model output into title and body', () => {
  const parsed = parseSection('\n## 标题随便写\n\n- **结果：** 一条事实。\n')
  assert.equal(parsed.title, '标题随便写')
  assert.equal(parsed.body, '- **结果：** 一条事实。')
  assert.equal(codeOf(() => parseSection('- 没有标题。')), 'MISSING_TITLE')
})

test('replaceBody keeps the title line and rewrites only the body', () => {
  const project = serializeFrontmatter({ title: '项目记忆', type: 'project-memory' }) + '\n# 项目记忆\n\n旧内容\n'
  const result = replaceBody(project, '## 归档骨架\n- 新内容。')
  assert.match(result.text, /^---/)
  assert.match(result.text, /# 项目记忆\n\n## 归档骨架\n- 新内容。\n$/)
  assert.equal(readBody(result.text), '## 归档骨架\n- 新内容。')
})

test('readBody returns everything under the first level-1 heading', () => {
  assert.match(readBody(DOC), /^## 搭建归档骨架/)
  assert.equal(documentTitle(DOC), '2026-12-13')
})

test('stripOuterFence removes one whole-document fence only', () => {
  assert.equal(stripOuterFence('```markdown\n## 标题\n- x.\n```'), '## 标题\n- x.')
  assert.equal(stripOuterFence('## 标题\n- x.'), '## 标题\n- x.')
})