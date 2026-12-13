/**
 * The loopback HTTP channel between the settings page and this plugin's Host half.
 *
 * A profile-installed bundle cannot use the generated Typert Remote API, so the
 * page talks to its own Host methods over a same-origin route:
 *
 * - a fixed tokenless discovery path returns the per-activation route path
 *   (the Client bundle is the same for every profile and cannot embed it);
 * - the real route is registered under an unguessable per-activation segment;
 * - every request must come from the loopback page itself (Host and Origin).
 */

import { randomUUID } from 'node:crypto'

const ROUTE_BASE = '/plugin/dsh-local-memory'
const DISCOVERY_PATH = `${ROUTE_BASE}/endpoint`

function errorText(error) {
  return error instanceof Error ? error.message : String(error ?? 'unknown error')
}

function isLoopbackAuthority(host) {
  if (typeof host !== 'string' || host === '') return false
  const name = host.startsWith('[')
    ? host.slice(0, host.indexOf(']') + 1)
    : host.slice(0, host.includes(':') ? host.indexOf(':') : host.length)
  return name === 'localhost' || name === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(name)
}

function originOf(authority, secure) {
  return `${secure ? 'https' : 'http'}://${authority}`
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(payload)
}

function readBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limitBytes) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function refuseForeignOrigin(req, res) {
  const host = req.headers.host
  if (!isLoopbackAuthority(host)) {
    res.writeHead(403)
    res.end()
    return true
  }
  const origin = req.headers.origin
  if (origin !== undefined && origin !== originOf(host, false) && origin !== originOf(host, true)) {
    res.writeHead(403)
    res.end()
    return true
  }
  return false
}

/**
 * Register the settings channel.
 *
 * @param {object} input
 * @param {object} input.ctx Host context
 * @param {Map<string, (args: object) => Promise<object>>} input.handlers
 * @param {object} [input.logger]
 * @param {string} [input.token] per-activation route token
 * @returns {() => void} disposer
 */
export function registerSettingsRoute({ ctx, handlers, logger, token = randomUUID() }) {
  const webServer = (() => {
    try {
      return ctx?.get?.('webServer')
    } catch {
      return undefined
    }
  })()
  if (webServer === undefined || typeof webServer.register !== 'function') {
    logger?.info?.('memory-local: no web server in this composition, so the settings route is not registered')
    return () => {}
  }

  const path = `${ROUTE_BASE}/${token}`
  const bodyLimit = 512 * 1024

  const disposeDiscovery = webServer.register({
    kind: 'exact',
    path: DISCOVERY_PATH,
    handler: (req, res) => {
      if (refuseForeignOrigin(req, res)) return
      if (req.method !== 'GET') {
        res.writeHead(405, { allow: 'GET' })
        res.end()
        return
      }
      sendJson(res, 200, { path })
    },
  })

  const dispose = webServer.register({
    kind: 'exact',
    path,
    handler: async (req, res) => {
      if (refuseForeignOrigin(req, res)) return
      const url = new URL(req.url ?? '/', 'http://placeholder')
      const method = url.searchParams.get('method') ?? ''

      if (req.method === 'GET' && url.searchParams.has('ping')) {
        sendJson(res, 200, { ok: true, methods: [...handlers.keys()] })
        return
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' })
        res.end()
        return
      }
      const run = handlers.get(method)
      if (typeof run !== 'function') {
        sendJson(res, 404, { problem: `unknown method ${JSON.stringify(method)}` })
        return
      }
      let args = {}
      try {
        const raw = await readBody(req, bodyLimit)
        if (raw.trim() !== '') {
          const parsed = JSON.parse(raw)
          if (parsed !== null && typeof parsed === 'object') args = parsed
        }
      } catch (error) {
        sendJson(res, 400, { problem: `could not read the request: ${errorText(error)}` })
        return
      }
      try {
        const value = await run(args)
        sendJson(res, 200, value ?? {})
      } catch (error) {
        logger?.warn?.(`memory-local: settings channel "${method}" failed: ${errorText(error)}`)
        sendJson(res, 500, { problem: errorText(error) })
      }
    },
  })

  return () => {
    for (const disposeOne of [disposeDiscovery, dispose]) {
      try {
        disposeOne()
      } catch (error) {
        logger?.warn?.(`memory-local: could not release a settings route: ${errorText(error)}`)
      }
    }
  }
}
