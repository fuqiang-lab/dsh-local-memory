/**
 * Bind model-facing tool definitions to the installed validator's argument
 * contract without leaking its raw diagnostics.
 *
 * The installed `defineTool` validates arguments before invoking the user's
 * execute callback. We mirror that validation on a private probe tool with the
 * same parameter schema and a callback that only throws a private sentinel.
 * Only a rejection carrying the exact validator prototype observed from that
 * installed factory is replaced; callback failures are never caught or
 * rewritten, and malformed input never reaches the business callback.
 */

const FIXED_VIOLATION = 'arguments do not match the tool parameter schema'

class FixedToolArgsError extends Error {
  constructor() {
    super(`invalid arguments: ${FIXED_VIOLATION}`)
    this.name = 'ToolArgsError'
    this.code = 'INVALID_ARGS'
  }
}

function fixedError(validatorError) {
  try {
    const Constructor = validatorError?.constructor
    if (typeof Constructor === 'function' && Constructor !== Error) {
      const safe = new Constructor([FIXED_VIOLATION])
      if (safe instanceof Error && safe !== validatorError) return safe
    }
  } catch {
    // Fall through to our own bounded error with the same public code/name.
  }
  return new FixedToolArgsError()
}

/**
 * @template T
 * @param {(options: object) => T} defineTool installed factory
 * @param {object} options one tool definition
 * @returns {T}
 */
export function defineToolWithPublicArgumentErrors(defineTool, options) {
  const base = defineTool(options)
  if (base === null || typeof base !== 'object' || typeof base.execute !== 'function') return base

  const sentinel = new Error('memory tool argument probe')
  let probe
  try {
    probe = defineTool({
      name: `${options.name}:argument-probe`,
      description: 'Private argument-schema probe.',
      parameters: options.parameters,
      output: { schema: options.output.schema, render: () => [] },
      execute() {
        throw sentinel
      },
    })
  } catch {
    return base
  }
  if (probe === null || typeof probe !== 'object' || typeof probe.execute !== 'function') return base

  // Capture the installed validation error's prototype from a guaranteed
  // invalid value (all memory tools take an object root). A plain object with
  // `name: ToolArgsError` or `code: INVALID_ARGS` does not share that prototype.
  const baseline = Promise.resolve()
    .then(() => probe.execute(null, undefined))
    .then(() => undefined, error => error)

  const tool = { ...base }
  tool.execute = async function executeWithPublicArgumentErrors(args, exec) {
    let error
    try {
      await probe.execute(args, undefined)
    } catch (caught) {
      error = caught
    }
    if (error !== undefined && error !== sentinel) {
      const validatorPrototype = await baseline.then(value => (
        value !== undefined && value !== sentinel && typeof value === 'object' ? Object.getPrototypeOf(value) : undefined
      ))
      if (validatorPrototype !== undefined && Object.getPrototypeOf(error) === validatorPrototype) {
        throw fixedError(error)
      }
      throw error
    }
    // Valid arguments: business return values, aborts and callback exceptions
    // propagate with their original identity and text.
    return base.execute(args, exec)
  }
  return tool
}
