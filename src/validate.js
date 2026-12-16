/**
 * Output validation for model-produced Markdown.
 *
 * A model answer is data, not code: it must fit the archive's section shape and
 * be non-empty before it is allowed to replace a section. A partial answer is
 * rejected rather than written, because a half sentence reads like a finished
 * fact and nothing later can tell it apart from one.
 */

import { codePointLength } from './fsx.js'
import { SegmentError, stripOuterFence, validateBody } from './markdown.js'

export class OutputError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'OutputError'
    this.code = code
  }
}

function hasContent(body) {
  return String(body)
    .split('\n')
    .some(line => line.trim() !== '' && !/^ {0,3}#{1,6}(\s|$)/.test(line) && !/^ {0,3}(`{3,}|~{3,})/.test(line))
}

/**
 * Normalize and validate one model answer.
 *
 * @param {string} raw model text
 * @param {{maxChars: number, project?: boolean}} options
 * @returns {string} the body that may be written
 */
export function validateModelMarkdown(raw, { maxChars, project = false } = {}) {
  const text = stripOuterFence(String(raw ?? ''))
  if (text.trim() === '') throw new OutputError('EMPTY', 'the model returned an empty answer')
  if (codePointLength(text) > maxChars) {
    throw new OutputError('TOO_LONG', `the answer is ${codePointLength(text)} characters (limit ${maxChars})`)
  }
  if (!hasContent(text)) throw new OutputError('HEADING_ONLY', 'the answer has headings but no content')
  try {
    validateBody(text, { project })
  } catch (error) {
    if (error instanceof SegmentError) throw new OutputError(error.code, error.message)
    throw error
  }
  return text.trim()
}

/** A one-line explanation safe to send back to the model as a correction. */
export function correctionFor(error) {
  if (error instanceof OutputError) {
    switch (error.code) {
      case 'EMPTY':
        return '输出为空'
      case 'TOO_LONG':
        return '输出超过长度上限'
      case 'HEADING_ONLY':
        return '只有标题没有内容'
      case 'BODY_LEVEL1':
        return '出现了一级标题'
      case 'HEADING_DEPTH':
        return '出现了四级或更深的标题'
      case 'EMPTY_TITLE':
        return '有一个二级标题没有标题文字'
      case 'MISSING_TITLE':
        return '开头必须是二级标题 ## 标题'
      case 'EXTRA_TITLE':
        return '出现了多个二级标题，只应有一个'
      case 'MISSING_HEADING':
        return '至少要有一个二级标题'
      case 'FORBIDDEN_TAG':
        return '出现了脚本或 javascript: 内容'
      case 'FORBIDDEN_FRONTMATTER':
        return '出现了 frontmatter'
      default:
        return error.message
    }
  }
  return error instanceof Error ? error.message : String(error)
}
