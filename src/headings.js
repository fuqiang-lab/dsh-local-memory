/**
 * Section titles turned into file-name-safe text.
 *
 * Archive sections are titled by the model in free Chinese or English, so there
 * is nothing to validate: `historySlug` only makes a snapshot file name out of
 * whatever title the model chose.
 */

/** Characters Windows rejects in a file name, plus every control character. */
const UNSAFE_FILENAME = /[<>:"/\\|?*\u0000-\u001f]/g

/**
 * A file-name-safe slug for any section title, used only under `.history/`.
 *
 * Section titles are model-written free text, so this keeps Chinese and drops
 * only what a file name cannot hold. It never throws: a snapshot name is not
 * worth failing a successful write over.
 */
export function historySlug(heading) {
  const slug = String(heading ?? '')
    .normalize('NFC')
    .replace(UNSAFE_FILENAME, '-')
    .replace(/\s+/g, ' ')
    .replace(/^[-. ]+|[-. ]+$/g, '')
    .slice(0, 80)
    .replace(/^[-. ]+|[-. ]+$/g, '')
  return slug === '' ? 'section' : slug
}
