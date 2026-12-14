/**
 * One non-conversational model call, two routes.
 *
 * A provider id goes through DSH's own `llm` service, which owns the credential
 * and the adapter wire format. A base URL goes straight to an
 * OpenAI-compatible `/chat/completions` with our own fetch. Both return one
 * complete string: a merge is a single round trip, and a partial answer is not a
 * memory revision.
 *
 * Every path takes an AbortSignal and a wall-clock budget. A timeout aborts the
 * underlying call; it never leaves a request running that could write later.
 */

export class ModelError extends Error {
  constructor(message, { code = 'model-failed', status } = {}) {
    super(message)
    this.name = 'ModelError'
    this.code = code
    this.status = status
  }
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

/**
 * Loopback, RFC1918, link-local, or a common private suffix.
 *
 * `allowInsecureBaseURL` is the explicit exception for endpoints that cannot
 * present a certificate: a local Ollama/gateway, or a LAN box such as
 * `192.168.0.86`. A public http host is still refused.
 */
export function isLocalOrPrivateHost(host) {
  const name = String(host ?? '').toLowerCase().replace(/^\[|\]$/g, '')
  if (LOCAL_HOSTS.has(name)) return true
  if (name.endsWith('.localhost') || name.endsWith('.local') || name.endsWith('.lan') || name.endsWith('.internal')) return true
  if (name === '::1' || name.startsWith('fc') || name.startsWith('fd') || name.startsWith('fe80:')) return true
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(name)
  if (match === null) return false
  const [a, b] = [Number(match[1]), Number(match[2])]
  return a === 10
    || a === 127
    || (a === 192 && b === 168)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 169 && b === 254)
}

/** Validate an endpoint base URL; `problem` is a stable code, never a key. */
export function baseURLProblem(baseURL, { allowInsecureBaseURL = false } = {}) {
  let url
  try {
    url = new URL(String(baseURL ?? '').trim())
  } catch {
    return 'base-url-invalid'
  }
  // Credentials in the URL would be echoed by `modelLabel` into logs and status
  // surfaces. A key belongs in `apiKeyRef`, where it is never read back.
  if (url.username !== '' || url.password !== '') return 'base-url-credentials'
  const insecureHttp = url.protocol === 'http:'
  const allowed = insecureHttp && allowInsecureBaseURL === true && isLocalOrPrivateHost(url.hostname)
  if (url.protocol !== 'https:' && !allowed) {
    return 'base-url-insecure'
  }
  return undefined
}

/** Validate and normalize `config.model`; never throws for a bad shape. */
export function modelSelection(raw, { allowInsecureBaseURL = false } = {}) {
  if (raw === null || raw === undefined) {
    return { route: undefined, problem: 'model-not-configured' }
  }
  if (typeof raw !== 'object') return { route: undefined, problem: 'model-invalid' }
  const model = typeof raw.model === 'string' ? raw.model.trim() : ''
  if (model === '') return { route: undefined, problem: 'model-id-missing' }

  const baseURL = typeof raw.baseURL === 'string' ? raw.baseURL.trim() : ''
  if (baseURL !== '') {
    const problem = baseURLProblem(baseURL, { allowInsecureBaseURL })
    if (problem !== undefined) return { route: undefined, problem }
    return {
      route: 'endpoint',
      model,
      baseURL,
      apiKeyRef: typeof raw.apiKeyRef === 'string' ? raw.apiKeyRef.trim() : '',
    }
  }

  const provider = typeof raw.provider === 'string' ? raw.provider.trim() : ''
  if (provider === '') return { route: undefined, problem: 'provider-missing' }
  return { route: 'provider', provider, model }
}

/** Endpoint routes accept `https://host/v1` and append the completion path. */
export function completionsUrl(baseURL) {
  const trimmed = String(baseURL ?? '').trim().replace(/\/+$/, '')
  if (trimmed === '') throw new ModelError('a base URL is required', { code: 'no-base-url' })
  return trimmed.endsWith('/chat/completions') ? trimmed : `${trimmed}/chat/completions`
}

/** A short, key-free label for status surfaces and logs. */
export function modelLabel(selection) {
  if (selection?.route === 'provider') return `${selection.provider}/${selection.model}`
  if (selection?.route === 'endpoint') return `${selection.baseURL} · ${selection.model}`
  return 'not configured'
}

/**
 * Resolve a key reference through `ctx.credentials`, falling back to the launch
 * environment when no credential service is mounted. Empty means missing.
 */
export async function resolveApiKey(ctx, ref, env = process.env) {
  const name = String(ref ?? '').trim().replace(/^\$\{?|\}?$/g, '')
  if (name === '') return ''
  try {
    const credentials = ctx?.get?.('credentials')
    if (credentials !== undefined) {
      const resolved = await credentials.resolve(name)
      if (resolved?.value) return resolved.value
    }
  } catch {
    // Fall through to the environment; a broken store must not echo the value.
  }
  const value = env?.[name]
  if (typeof value === 'string' && value.trim() !== '') return value.trim()
  throw new ModelError(`credential reference ${name} is not set`, { code: 'missing-api-key' })
}

function extractCompletion(payload) {
  const choice = Array.isArray(payload?.choices) ? payload.choices[0] : undefined
  if (choice?.finish_reason === 'length' || choice?.finish_reason === 'max_tokens') {
    throw new ModelError('the endpoint hit its output limit; the answer is incomplete', { code: 'truncated' })
  }
  const content = choice?.message?.content
  if (typeof content === 'string' && content.trim() !== '') return content
  if (Array.isArray(content)) {
    const text = content.map(part => (typeof part?.text === 'string' ? part.text : '')).join('').trim()
    if (text !== '') return text
  }
  throw new ModelError('the endpoint returned no assistant text', { code: 'empty-completion' })
}

/**
 * Ask an OpenAI-compatible endpoint which models it advertises.
 *
 * This is the settings page's "refresh model list" call. It never stores
 * anything and never returns the credential; the caller owns the draft config.
 */
export async function listEndpointModels({
  baseURL,
  apiKeyRef = '',
  apiKey,
  allowInsecureBaseURL = false,
  ctx,
  env = process.env,
  fetchImpl = globalThis.fetch,
  timeoutMs = 8_000,
} = {}) {
  if (typeof fetchImpl !== 'function') throw new ModelError('this runtime has no fetch', { code: 'no-fetch' })
  const problem = baseURLProblem(baseURL, { allowInsecureBaseURL })
  if (problem !== undefined) throw new ModelError(problem, { code: problem })
  const key = typeof apiKey === 'string' && apiKey.trim() !== ''
    ? apiKey.trim()
    : await resolveApiKey(ctx, apiKeyRef, env)
  const base = String(baseURL).trim().replace(/\/+$/, '').replace(/\/chat\/completions$/i, '').replace(/\/+$/, '')
  const url = `${base}/models`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  let response
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        ...(key ? { authorization: `Bearer ${key}` } : {}),
      },
      redirect: 'error',
      signal: controller.signal,
    })
  } catch (error) {
    if (controller.signal.aborted) throw new ModelError('the endpoint did not answer in time', { code: 'timeout' })
    throw new ModelError(
      `could not reach the endpoint: ${error instanceof Error ? error.message : String(error)}`,
      { code: 'unreachable' },
    )
  } finally {
    clearTimeout(timer)
  }
  const text = await response.text()
  if (!response.ok) throw new ModelError(`the endpoint answered ${response.status}`, { code: 'http-status', status: response.status })
  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    throw new ModelError('the endpoint did not return JSON', { code: 'invalid-json' })
  }
  const rows = Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : []
  const models = []
  for (const row of rows) {
    const id = typeof row?.id === 'string' ? row.id : typeof row?.name === 'string' ? row.name : undefined
    if (id === undefined || id === '') continue
    models.push({ id, name: typeof row?.name === 'string' && row.name !== '' ? row.name : id })
  }
  return { models }
}

/**
 * Build the caller once per activation. The selection is fixed for the process;
 * a changed config takes effect on the next activation, which is the design's
 * "model selection changes affect later merges only".
 */
export function createModelCaller({ config, ctx, env = process.env, fetchImpl = globalThis.fetch }) {
  const selection = modelSelection(config.model, { allowInsecureBaseURL: config.allowInsecureBaseURL === true })
  const maxTokens = config.maxTokens
  const timeoutMs = config.timeoutMs

  let blockedReason
  if (!selection.route) blockedReason = selection.problem
  else if (config.mergeEnabled === false) blockedReason = 'merge-disabled'
  else if (config.egressAcknowledged !== true) blockedReason = 'egress-not-acknowledged'

  const withBudget = (signal) => {
    const controller = new AbortController()
    let timedOut = false
    let timer
    const caller = signal ?? undefined
    const abort = (reason) => {
      if (!controller.signal.aborted) controller.abort(reason)
    }
    if (caller !== undefined) {
      if (caller.aborted) abort(caller.reason)
      else caller.addEventListener('abort', () => abort(caller.reason), { once: true })
    }
    timer = setTimeout(() => {
      timedOut = true
      abort(new Error('model timeout'))
    }, timeoutMs)
    timer.unref?.()
    return {
      signal: controller.signal,
      timedOut: () => timedOut,
      callerAborted: () => caller?.aborted === true,
      dispose() {
        clearTimeout(timer)
      },
    }
  }

  const completeViaProvider = async ({ system, user, budget }) => {
    let llm
    try {
      llm = ctx?.get?.('llm')
    } catch {
      llm = undefined
    }
    if (!llm || typeof llm.stream !== 'function') {
      throw new ModelError('this composition mounts no llm service; configure a base URL instead', { code: 'no-llm' })
    }
    const stream = llm.stream({
      provider: selection.provider,
      model: selection.model,
      ...(system ? { system } : {}),
      messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
      temperature: 0.2,
      ...(maxTokens ? { maxTokens } : {}),
      signal: budget.signal,
    })

    let text = ''
    let failure
    let truncated = false
    for await (const chunk of stream) {
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
      if (chunk?.type === 'finish') {
        const reason = chunk.reason ?? {}
        if (reason.kind === 'max-tokens') truncated = true
        if (reason.kind === 'error' || reason.kind === 'aborted') {
          failure = {
            code: reason.failure?.code ?? reason.kind,
            message: reason.failure?.message ?? 'the model call did not finish',
          }
        }
      }
    }
    if (budget.timedOut() && failure === undefined) {
      throw new ModelError(`the model did not answer within ${timeoutMs}ms`, { code: 'timeout' })
    }
    if (failure) throw new ModelError(`${failure.code}: ${failure.message}`, { code: failure.code })
    if (truncated) throw new ModelError('the model hit its output limit', { code: 'truncated' })
    if (text.trim() === '') throw new ModelError('the model returned no text', { code: 'empty-completion' })
    return text
  }

  const completeViaEndpoint = async ({ system, user, budget }) => {
    if (typeof fetchImpl !== 'function') throw new ModelError('this runtime has no fetch', { code: 'no-fetch' })
    const key = await resolveApiKey(ctx, selection.apiKeyRef, env)
    let response
    try {
      response = await fetchImpl(completionsUrl(selection.baseURL), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(key ? { authorization: `Bearer ${key}` } : {}),
        },
        body: JSON.stringify({
          model: selection.model,
          messages: [
            ...(system ? [{ role: 'system', content: system }] : []),
            { role: 'user', content: user },
          ],
          temperature: 0.2,
          ...(maxTokens ? { max_tokens: maxTokens } : {}),
        }),
        redirect: 'error',
        signal: budget.signal,
      })
    } catch (error) {
      if (budget.timedOut()) {
        throw new ModelError(`the endpoint did not answer within ${timeoutMs}ms`, { code: 'timeout' })
      }
      if (budget.callerAborted()) {
        throw new ModelError('the call was aborted', { code: 'aborted' })
      }
      throw new ModelError(
        `could not reach the configured endpoint: ${error instanceof Error ? error.message : String(error)}`,
        { code: 'unreachable' },
      )
    }
    const text = await response.text()
    if (!response.ok) {
      throw new ModelError(`the endpoint answered ${response.status}`, { code: 'http-status', status: response.status })
    }
    let payload
    try {
      payload = JSON.parse(text)
    } catch {
      throw new ModelError('the endpoint did not return JSON', { code: 'invalid-json', status: response.status })
    }
    return extractCompletion(payload)
  }

  return {
    selection,
    label: modelLabel(selection),
    ready: blockedReason === undefined,
    blockedReason,
    maxTokens,
    timeoutMs,
    async complete({ system, user, signal }) {
      if (blockedReason !== undefined) throw new ModelError(blockedReason, { code: blockedReason })
      const budget = withBudget(signal)
      try {
        const text = selection.route === 'endpoint'
          ? await completeViaEndpoint({ system, user, budget })
          : await completeViaProvider({ system, user, budget })
        if (budget.callerAborted()) throw new ModelError('the call was aborted', { code: 'aborted' })
        return text
      } catch (error) {
        if (budget.timedOut()) {
          throw new ModelError(`the model did not answer within ${timeoutMs}ms`, { code: 'timeout' })
        }
        if (budget.callerAborted()) {
          throw new ModelError('the call was aborted', { code: 'aborted' })
        }
        throw error
      } finally {
        budget.dispose()
      }
    },
  }
}
