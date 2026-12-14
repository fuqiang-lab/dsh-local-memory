/**
 * The global memory digest as a `<system-reminder>` user message.
 *
 * A prompt section would put the digest inside the system prompt, where it is
 * re-sent on every request and cannot be told apart from DSH's own instructions.
 * A reminder message instead sits in the conversation: after the system prompt,
 * before the user's own text, exactly where DSH places the workspace
 * instructions and the request clock.
 *
 * The body is model-produced text, so it is untrusted: a literal closing tag
 * inside it would end our frame and turn the rest into ordinary content. Every
 * occurrence is escaped before the frame is built.
 */

export const REMINDER_KIND = 'memory-local'
export const REMINDER_SECTION = 'global-memory'
const CLOSING_TAG = '</system-reminder>'

/** Neutralize any closing tag the digest body may carry. */
export function escapeReminderText(text) {
  return String(text ?? '').split(CLOSING_TAG).join('<\\/system-reminder>')
}

/**
 * The framed reminder body.
 *
 * @param {string} text the digest, already formatted for the model
 * @returns {string} a `<system-reminder>` block, or '' when there is nothing to say
 */
export function renderGlobalReminder(text) {
  const body = escapeReminderText(String(text ?? '').trim())
  if (body === '') return ''
  return `<system-reminder>\n${body}\n${CLOSING_TAG}`
}

/**
 * Build the user message that carries the reminder.
 *
 * `createUserMessage` comes from the running installation's `@deepseek-ai/dsh-llm`;
 * passing it in keeps this module testable without the harness.
 *
 * @param {{createUserMessage: Function, text: string}} input
 * @returns {object|undefined} the message, or undefined when the body is empty
 */
export function createGlobalReminderMessage({ createUserMessage, text }) {
  const framed = renderGlobalReminder(text)
  if (framed === '') return undefined
  if (typeof createUserMessage !== 'function') return undefined
  return createUserMessage({
    content: [{ type: 'text', text: framed }],
    // `snapshot` is DSH's own form for "current state, a later snapshot from the
    // same producer supersedes an earlier one" — exactly what a digest is.
    source: {
      kind: REMINDER_KIND,
      form: 'snapshot',
      sections: [{ name: REMINDER_SECTION, text: escapeReminderText(String(text ?? '').trim()) }],
    },
  })
}
