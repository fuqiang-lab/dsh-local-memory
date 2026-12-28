/**
 * Host methods behind the memory settings page.
 *
 * The page is a Client plugin and reaches these methods over one loopback route
 * this package registers itself (see `settings-route.js`). Every method returns
 * a plain JSON object and converts failures into `{problem}` so the page can say
 * what is wrong instead of blanking the section.
 */

import fs from 'node:fs'
import path from 'node:path'

import { readDaily, readProject } from './archive.js'
import { GLOBAL_LIMITS, USER_DIRECTIVE_MAX_CHARS } from './config.js'
import { createGlobalStore, resolveGlobalDbPath } from './global-store.js'
import { refreshGlobalMemory, rebuildGlobalDigest } from './global-summary.js'
import { baseURLProblem, createModelCaller, listEndpointModels, modelLabel, modelSelection } from './model.js'
import { archivePaths, listDailyDays, safeJoin } from './paths.js'
import { pendingSummary, readPending } from './pending.js'
import { PROFILE_MAX_CHARS, PROFILE_TEMPLATE, describeProfile, readProfile, resolveProfilePath, writeProfile } from './profile.js'
import { readState } from './state.js'

const FILE_NAME = /^(project\.md|\d{4}-\d{2}-\d{2}\.md)$/
/** Loader entry name of this plugin: the `name` in package.json, which is also its patch row's name. */
const PACKAGE_NAME = '@fqiang/dsh-local-memory'
const READ_LIMIT_BYTES = 512 * 1024
const ENDPOINT_KEY_REF = 'DSH_MEMORY_LOCAL_ENDPOINT_KEY'

function errorText(error) {
  return error instanceof Error ? error.message : String(error ?? 'unknown error')
}

function normalizeRoot(root) {
  if (typeof root !== 'string' || root.trim() === '') return undefined
  try {
    return path.resolve(root.trim())
  } catch {
    return undefined
  }
}

/** Every project this page may inspect: workspaces, the configured root, and the process cwd. */
function projectList({ ctx, config }) {
  const rows = new Map()
  const add = (root, title) => {
    const normalized = normalizeRoot(root)
    if (normalized === undefined) return
    if (!fs.existsSync(normalized)) return
    const existing = rows.get(normalized)
    if (existing === undefined) rows.set(normalized, { path: normalized, title: title || path.basename(normalized) })
    else if (existing.title === path.basename(normalized) && title) existing.title = title
  }
  try {
    const registry = ctx?.get?.('workspaceRegistry')
    const environments = registry?.environments
    for (const workspace of registry?.list?.() ?? []) {
      // Current DSH workspace records carry no path: the directory lives in the
      // workspace's default environment. Keep reading `path` for older hosts.
      let root = workspace?.path
      if (typeof root !== 'string' || root.trim() === '') {
        try {
          root = environments?.mainDirectory?.(workspace?.defaultEnvironmentId)
        } catch {
          root = undefined // One broken environment must not hide the other workspaces.
        }
      }
      add(root, workspace?.title)
    }
  } catch {
    // The registry is optional; the configured root still works.
  }
  add(config.projectRoot, undefined)
  if (rows.size === 0) add(process.cwd(), undefined)
  return [...rows.values()]
    .sort((left, right) => left.title.localeCompare(right.title))
    .map(row => ({
      ...row,
      archiveExists: fs.existsSync(archivePaths(row.path).memoryDir),
    }))
}

function requireProject(projects, requested) {
  const normalized = normalizeRoot(requested) ?? projects[0]?.path
  if (normalized === undefined) throw new Error('no project is available to inspect')
  const row = projects.find(project => project.path === normalized)
  if (row === undefined) throw new Error('that project root is not registered in this DSH profile')
  return row.path
}

function modelSummary(config) {
  const selection = modelSelection(config.model, { allowInsecureBaseURL: config.allowInsecureBaseURL === true })
  return {
    route: selection.route ?? 'none',
    label: selection.route === undefined ? '未配置' : modelLabel(selection),
    provider: selection.provider ?? '',
    model: selection.model ?? '',
    baseURL: selection.baseURL ?? '',
    apiKeyRef: selection.apiKeyRef ?? '',
    apiKeyKind: selection.apiKeyRef === undefined || selection.apiKeyRef === ''
      ? 'none'
      : selection.apiKeyRef === ENDPOINT_KEY_REF ? 'stored' : 'env',
    problem: selection.problem,
    egressAcknowledged: config.egressAcknowledged === true,
    allowInsecureBaseURL: config.allowInsecureBaseURL === true,
    mergeEnabled: config.mergeEnabled,
    ready: selection.route !== undefined && config.mergeEnabled !== false && config.egressAcknowledged === true,
  }
}

function modelFromArgs(args) {
  const route = args.route === 'provider' || args.route === 'endpoint' ? args.route : 'none'
  if (route === 'none') return { route, model: null }
  if (route === 'provider') {
    const provider = typeof args.provider === 'string' ? args.provider.trim() : ''
    const model = typeof args.model === 'string' ? args.model.trim() : ''
    if (provider === '') throw new Error('请选择 DSH provider')
    if (model === '') throw new Error('请选择或填写模型 id')
    return { route, model: { provider, model } }
  }
  const baseURL = typeof args.baseURL === 'string' ? args.baseURL.trim() : ''
  const model = typeof args.model === 'string' ? args.model.trim() : ''
  if (baseURL === '') throw new Error('请填写自定义接口地址')
  const problem = baseURLProblem(baseURL, { allowInsecureBaseURL: args.allowInsecureBaseURL === true })
  if (problem === 'base-url-insecure') {
    throw new Error('自定义接口必须是 https；localhost 或内网地址的 http 需要勾选“允许本地/内网 http”')
  }
  if (problem !== undefined) throw new Error('自定义接口地址不合法')
  if (model === '') throw new Error('请选择或填写模型 id')
  return { route, model: { baseURL, model } }
}

/**
 * Read one numeric setting, or throw with a message the page can show.
 *
 * The page sends what the user typed; the Host is the one place that decides
 * the range, so an out-of-range value is a visible error and not a silently
 * resized one.
 */
function limitValue(args, key, fallback) {
  const range = GLOBAL_LIMITS[key]
  if (args[key] === undefined || args[key] === null || args[key] === '') return fallback
  const number = Number(args[key])
  if (!Number.isFinite(number) || !Number.isInteger(number)) throw new Error(`${key} 必须是整数`)
  if (number < range.min || number > range.max) {
    throw new Error(`${key} 必须在 ${range.min}–${range.max} 之间`)
  }
  return number
}

/**
 * @returns {Map<string, (args: object) => Promise<object>>}
 */
export function createHostApi({ ctx, config, entry, logger, store }) {
  const handlers = new Map()
  const profilePath = resolveProfilePath(config)
  // One shared handle, created on first use: a page that never opens the global
  // tab never opens the database file.
  let sharedStore = store
  const globalStore = () => {
    if (sharedStore === undefined) {
      sharedStore = createGlobalStore({ path: resolveGlobalDbPath(config), logger })
    }
    return sharedStore
  }

  const handle = (method, run) => {
    handlers.set(method, async (args) => {
      try {
        return await run(args !== null && typeof args === 'object' ? args : {})
      } catch (error) {
        logger?.warn?.(`memory-local: settings "${method}" failed: ${errorText(error)}`)
        return { problem: errorText(error) }
      }
    })
  }

  const editor = () => {
    try {
      return ctx?.get?.('configEditor')
    } catch {
      return undefined
    }
  }

  /** The entry this page owns; prefer the editor's own list over a stale fiber entry. */
  const findEntry = () => {
    const service = editor()
    try {
      const rows = service?.entries?.() ?? []
      const found = rows.find(row => row?.options?.name === PACKAGE_NAME
        || row?.options?.id === 'memory-local')
      if (found !== undefined) return found
    } catch {
      // Fall through to the entry captured at apply time.
    }
    return entry
  }

  handle('overview', async () => {
    const projects = projectList({ ctx, config })
    return {
      projects,
      profile: await describeProfile(profilePath),
      model: modelSummary(config),
      plugin: {
        writable: Boolean(findEntry()) && editor() !== undefined,
        entryId: findEntry()?.options?.id ?? null,
      },
    }
  })

  handle('files', async (args) => {
    const projects = projectList({ ctx, config })
    const root = requireProject(projects, args.projectRoot)
    const paths = archivePaths(root)
    const project = readProject(paths)
    const days = listDailyDays(paths).map(day => {
      const daily = readDaily(paths, day)
      return {
        name: `${day}.md`,
        day,
        chars: daily.chars,
        modified: daily.fields.modified ?? null,
        segments: daily.segments.length,
      }
    })
    const pending = readPending(paths)
    const summary = pendingSummary(pending.records)
    const state = readState(paths)
    const files = []
    if (project.exists) {
      files.push({
        name: 'project.md',
        kind: 'project',
        chars: project.chars,
        modified: project.modified ?? null,
      })
    }
    for (const day of days) files.push({ ...day, kind: 'day' })
    return {
      root,
      archive: paths.memoryDir,
      project: {
        exists: project.exists,
        asOf: project.asOf ?? null,
        modified: project.modified ?? null,
        chars: project.chars,
      },
      days,
      files,
      pending: {
        total: summary.total,
        sessions: summary.sessions,
        chars: summary.chars,
        badLines: pending.badLines.length,
      },
      lastMerge: state.last_merge ?? null,
      lastFold: state.last_fold ?? null,
      lastModel: state.last_model ?? null,
    }
  })

  handle('file', async (args) => {
    const projects = projectList({ ctx, config })
    const root = requireProject(projects, args.projectRoot)
    const name = typeof args.name === 'string' ? args.name : ''
    if (!FILE_NAME.test(name)) throw new Error('只能读取 project.md 或 YYYY-MM-DD.md')
    const paths = archivePaths(root)
    const target = safeJoin(paths.memoryDir, name)
    if (target === undefined || !fs.existsSync(target)) throw new Error('文件不存在')
    // `safeJoin` checks the *spelling* of the path. A symlink planted inside the
    // archive would still resolve to any file on disk, so the real path has to be
    // verified too — the same rule `memory_read` applies (reader.js).
    let real
    let realRoot
    try {
      real = fs.realpathSync(target)
      realRoot = fs.realpathSync(paths.memoryDir)
    } catch {
      throw new Error('文件不可读')
    }
    if (real !== realRoot && !real.startsWith(`${realRoot}${path.sep}`)) {
      throw new Error('只能读取 .agents/memory 里的归档文件')
    }
    if (!fs.statSync(real).isFile()) throw new Error('只能读取普通文件')
    const bytes = fs.statSync(real).size
    if (bytes > READ_LIMIT_BYTES) throw new Error('文件过大，无法在设置页中打开')
    const text = fs.readFileSync(real, 'utf8')
    return {
      name,
      text,
      chars: text.length,
      modified: fs.statSync(real).mtime.toISOString(),
    }
  })

  handle('profile', async () => await readProfile(profilePath))

  handle('saveProfile', async (args) => {
    const text = typeof args.text === 'string' ? args.text : ''
    if (text.length > PROFILE_MAX_CHARS) {
      throw new Error(`用户画像最多 ${PROFILE_MAX_CHARS} 个字符（当前 ${text.length}）`)
    }
    return await writeProfile(profilePath, text)
  })

  /**
   * The user's own instruction: the text and its switch.
   *
   * `text` is the raw config value, not a template — an untouched switch and an
   * empty textarea are both legitimate states, and the page shows them as they
   * are. `writable` mirrors the other tabs: only a profile-loaded plugin can
   * write its own config row back.
   */
  handle('userDirective', async () => ({
    text: typeof config.userDirective === 'string' ? config.userDirective : '',
    enabled: config.userDirectiveEnabled === true,
    maxChars: USER_DIRECTIVE_MAX_CHARS,
    writable: Boolean(findEntry()) && editor() !== undefined,
    entryId: findEntry()?.options?.id ?? null,
  }))

  /**
   * The limit is enforced here as well as in the textarea: the page's
   * `maxLength` is a convenience a crafted request is not bound by, and this is
   * the side that decides what lands in the profile's config file. Saving
   * restarts the plugin, so the reply says so and the page waits for the route.
   */
  handle('saveUserDirective', async (args) => {
    const editorService = editor()
    const target = findEntry()
    if (!target || editorService === undefined) {
      throw new Error('这个插件不是从 profile 配置加载的，设置页无法保存配置')
    }
    const text = typeof args.text === 'string' ? args.text : ''
    if (text.length > USER_DIRECTIVE_MAX_CHARS) {
      throw new Error(`用户指令最多 ${USER_DIRECTIVE_MAX_CHARS} 个字符（当前 ${text.length}）`)
    }
    const enabled = args.enabled === true
    await editorService.edit(target, current => {
      const next = { ...(current ?? {}) }
      next.userDirective = text
      next.userDirectiveEnabled = enabled
      return next
    })
    return { saved: true, restarting: true, enabled, chars: text.length }
  })

  handle('providers', async () => {
    let llm
    try {
      llm = ctx?.get?.('llm')
    } catch {
      llm = undefined
    }
    if (llm === undefined) return { providers: [], problem: '当前组合没有 llm 服务，无法列出 DSH 模型' }
    const providers = await llm.listProviders()
    return { providers: (providers ?? []).map(row => ({ id: row.id, name: row.name ?? row.id })) }
  })

  handle('models', async (args) => {
    const provider = typeof args.provider === 'string' ? args.provider.trim() : ''
    if (provider === '') throw new Error('请先选择 provider')
    let llm
    try {
      llm = ctx?.get?.('llm')
    } catch {
      llm = undefined
    }
    if (llm === undefined) throw new Error('当前组合没有 llm 服务')
    const models = await Promise.race([
      llm.listModels(provider),
      new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error('列出模型超时')), 10_000)
        timer.unref?.()
      }),
    ])
    return {
      provider,
      models: (models ?? []).map(row => ({
        id: row.id,
        name: row.name ?? row.id,
        description: row.description ?? '',
        badge: row.badge?.text ?? null,
      })),
    }
  })

  handle('customModels', async (args) => {
    const baseURL = typeof args.baseURL === 'string' ? args.baseURL.trim() : ''
    if (baseURL === '') throw new Error('请先填写接口地址')
    const rawKey = typeof args.apiKey === 'string' ? args.apiKey.trim() : ''
    let apiKeyRef = typeof config.model?.apiKeyRef === 'string' ? config.model.apiKeyRef : ''
    let apiKey
    if (rawKey.startsWith('$')) {
      apiKeyRef = rawKey.replace(/^\$\{?|\}?$/g, '')
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyRef)) throw new Error('环境变量名不合法')
    } else if (rawKey !== '') {
      apiKey = rawKey
    }
    const result = await listEndpointModels({
      baseURL,
      apiKeyRef,
      apiKey,
      allowInsecureBaseURL: args.allowInsecureBaseURL === true,
      ctx,
      timeoutMs: 8_000,
    })
    return { models: result.models }
  })

  handle('settings', async () => ({
    writable: Boolean(findEntry()) && editor() !== undefined,
    entryId: findEntry()?.options?.id ?? null,
    model: modelSummary(config),
    profilePath,
  }))

  handle('saveModel', async (args) => {
    const editorService = editor()
    const target = findEntry()
    if (!target || editorService === undefined) {
      throw new Error('这个插件不是从 profile 配置加载的，设置页无法保存配置')
    }
    const { route, model } = modelFromArgs(args)
    const rawKey = typeof args.apiKey === 'string' ? args.apiKey.trim() : ''
    const currentRef = typeof config.model?.apiKeyRef === 'string' ? config.model.apiKeyRef : ''

    let credentials
    try {
      credentials = ctx?.get?.('credentials')
    } catch {
      credentials = undefined
    }

    let apiKeyRef
    if (route === 'endpoint') {
      if (rawKey.startsWith('$')) {
        const name = rawKey.replace(/^\$\{?|\}?$/g, '')
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error('环境变量名不合法')
        apiKeyRef = name
        if (currentRef === ENDPOINT_KEY_REF && credentials !== undefined) {
          try {
            await credentials.unset(ENDPOINT_KEY_REF)
          } catch {
            // An orphaned stored key is harmless; saving the new reference still proceeds.
          }
        }
      } else if (rawKey !== '') {
        if (rawKey.length > 512 || /[\s\u0000-\u001f\u007f]/.test(rawKey)) {
          throw new Error('API Key 不能包含空格或控制字符')
        }
        if (credentials === undefined || typeof credentials.set !== 'function') {
          throw new Error('当前组合没有 credentials 服务，无法安全保存 API Key；请改用 $ENV_NAME')
        }
        await credentials.set(ENDPOINT_KEY_REF, rawKey)
        apiKeyRef = ENDPOINT_KEY_REF
      } else {
        // An untouched field keeps the key already configured for this endpoint.
        apiKeyRef = currentRef === ENDPOINT_KEY_REF || currentRef !== '' ? currentRef : undefined
      }
    } else if (currentRef === ENDPOINT_KEY_REF && credentials !== undefined) {
      try {
        await credentials.unset(ENDPOINT_KEY_REF)
      } catch {
        // Best effort; the model route no longer references it.
      }
    }

    const nextModel = route === 'endpoint'
      ? { ...model, ...(apiKeyRef === undefined ? {} : { apiKeyRef }) }
      : model
    await editorService.edit(target, current => {
      const next = { ...(current ?? {}) }
      next.model = nextModel
      next.egressAcknowledged = args.egressAcknowledged === true
      next.allowInsecureBaseURL = args.allowInsecureBaseURL === true
      return next
    })
    return { saved: true, route, restarting: true }
  })

  /**
   * The global memory tab: database state, stored summaries, digest, settings.
   *
   * Every field is JSON-safe and bounded; the page never sees a full archive.
   */
  handle('globalMemory', async () => {
    const db = globalStore()
    const model = modelSummary(config)
    const rows = db.available ? db.listProjects({ limit: GLOBAL_LIMITS.recentProjects.max }) : []
    const digest = db.available ? db.readDigest() : undefined
    return {
      path: db.path,
      available: db.available === true,
      problem: db.problem ?? null,
      enabled: config.globalMemoryEnabled !== false,
      inject: config.injectGlobalSummary === true,
      summaryChars: config.globalSummaryChars,
      digestChars: config.globalDigestChars,
      recentProjects: config.globalRecentProjects,
      limits: GLOBAL_LIMITS,
      model: { ready: model.ready, label: model.label, problem: model.problem, mergeEnabled: model.mergeEnabled },
      writable: Boolean(findEntry()) && editor() !== undefined,
      entryId: findEntry()?.options?.id ?? null,
      projects: rows.map(row => ({
        root: row.root,
        title: row.title,
        summary: row.summary,
        chars: row.summaryChars,
        route: row.route ?? 'model',
        sourceAsOf: row.sourceAsOf ?? null,
        updatedAt: row.updatedAt,
      })),
      digest: digest === undefined
        ? null
        : {
          body: digest.body,
          chars: digest.chars,
          projectCount: digest.projectCount,
          updatedAt: digest.updatedAt,
        },
    }
  })

  handle('saveGlobalMemory', async (args) => {
    const editorService = editor()
    const target = findEntry()
    if (!target || editorService === undefined) {
      throw new Error('这个插件不是从 profile 配置加载的，设置页无法保存配置')
    }
    const inject = args.inject === true
    const summaryChars = limitValue(args, 'summaryChars', config.globalSummaryChars)
    const digestChars = limitValue(args, 'digestChars', config.globalDigestChars)
    const recentProjects = limitValue(args, 'recentProjects', config.globalRecentProjects)
    await editorService.edit(target, current => {
      const next = { ...(current ?? {}) }
      next.injectGlobalSummary = inject
      next.globalSummaryChars = summaryChars
      next.globalDigestChars = digestChars
      next.globalRecentProjects = recentProjects
      return next
    })
    return { saved: true, restarting: true, inject, summaryChars, digestChars, recentProjects }
  })

  /**
   * Rebuild now instead of waiting for the next fold: one project's summary, or
   * only the digest from the summaries already stored.
   */
  handle('refreshGlobalMemory', async (args) => {
    if (config.globalMemoryEnabled === false) {
      throw new Error('配置里已关闭全局记忆（globalMemoryEnabled=false），不会写入数据库')
    }
    const db = globalStore()
    if (db.available !== true) throw new Error(`全局记忆数据库不可用：${db.problem ?? 'sqlite-unavailable'}`)
    const caller = createModelCaller({ config, ctx })
    const digestOnly = args.digestOnly === true
    if (digestOnly) {
      const result = await rebuildGlobalDigest({ config, caller, store: db, logger, force: true })
      return { ...result, digestOnly: true, modelUsed: caller.ready === true }
    }
    const projects = projectList({ ctx, config })
    const root = requireProject(projects, args.projectRoot)
    const result = await refreshGlobalMemory({ projectRoot: root, config, caller, store: db, logger, force: true })
    return { ...result, root, modelUsed: caller.ready === true }
  })

  handle('removeGlobalProject', async (args) => {
    if (config.globalMemoryEnabled === false) {
      throw new Error('配置里已关闭全局记忆（globalMemoryEnabled=false），数据库不会被改动')
    }
    const db = globalStore()
    if (db.available !== true) throw new Error('全局记忆数据库不可用')
    const root = normalizeRoot(args.projectRoot)
    if (root === undefined) throw new Error('缺少要删除的项目')
    const removed = db.removeProject(root)
    const digest = await rebuildGlobalDigest({
      config,
      caller: createModelCaller({ config, ctx }),
      store: db,
      logger,
      force: true,
    })
    return { removed, digest: digest.status }
  })

  return handlers
}

export { PROFILE_TEMPLATE, PROFILE_MAX_CHARS }
