import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { fixtureDir, recycleFixture } from './recycle-fixture.mjs'
import { upsertSegment, writeProject } from '../src/archive.js'
import { resolveConfig } from '../src/config.js'
import { archivePaths, ensureLayout } from '../src/paths.js'
import { buildMemoryTools } from '../src/tools.js'
import { createHostApi } from '../src/settings-api.js'

const NOW = new Date('2026-12-13T12:00:00+08:00')

/**
 * A stand-in for DSH's workspace registry. Workspaces point at an environment;
 * the directory is reachable only through `environments.mainDirectory`.
 */
function workspaceRegistry(rows) {
  const directories = new Map(rows
    .filter(row => row.mainDirectory !== undefined)
    .map(row => [row.defaultEnvironmentId, row.mainDirectory]))
  return {
    list: () => rows.map(({ mainDirectory, ...workspace }) => workspace),
    environments: {
      mainDirectory: id => {
        const directory = directories.get(id)
        if (directory === undefined) throw new Error('unknown environment')
        return directory
      },
    },
  }
}

function fixture({ withModel = false, registry } = {}) {
  const root = fixtureDir('dsh-mem-settings-')
  const profilePath = path.join(root, 'user.md')
  const paths = archivePaths(root)
  ensureLayout(paths, { gitMode: 'export' })
  upsertSegment(paths, {
    day: '2026-12-12',
    address: null,
    section: '## 换成 WorkBuddy 那套记忆格式\n\n- **结果：** 一天一篇。',
    generator: 'test/0.3.0',
    now: NOW,
  })
  writeProject(paths, {
    body: '## 记忆文件格式\n\n- **结果：** 测试。',
    asOf: '2026-12-12',
    generator: 'test/0.3.0',
    now: NOW,
  })

  const config = {
    ...resolveConfig({
      model: withModel ? { provider: 'deepseek', model: 'deepseek-v4.1-flash' } : null,
      egressAcknowledged: withModel,
      userProfilePath: profilePath,
      // Never let a status read touch the real $DSH_HOME database.
      globalMemoryPath: path.join(root, 'global-memory.db'),
    }).config,
  }
  const edits = []
  const credentialStore = new Map()
  const entry = { options: { id: 'memory-local', name: 'dsh-local-memory' } }
  const credentials = {
    async set(ref, value) {
      credentialStore.set(ref, value)
    },
    async unset(ref) {
      credentialStore.delete(ref)
    },
    async resolve(ref) {
      const value = credentialStore.get(ref) ?? process.env[ref]
      return value === undefined ? undefined : { value, source: 'test' }
    },
  }
  const workspaces = typeof registry === 'function'
    ? registry(root)
    : registry ?? workspaceRegistry([
      { id: 'ws-test', title: 'test-project', defaultEnvironmentId: 'env-test', mainDirectory: root },
    ])
  const ctx = {
    get: name => {
      if (name === 'workspaceRegistry') return workspaces
      if (name === 'credentials') return credentials
      if (name === 'configEditor') {
        return {
          entries: () => [entry],
          edit: async (target, change) => {
            edits.push(change({ ...config }))
          },
        }
      }
      if (name === 'llm') {
        return {
          listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }, { id: 'local', name: 'Local' }],
          listModels: async provider => provider === 'deepseek'
            ? [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' }, { id: 'deepseek-v4.1', name: 'DeepSeek V4.1' }]
            : [],
        }
      }
      return undefined
    },
  }
  const handlers = createHostApi({ ctx, config, entry, logger: { info: () => {}, warn: () => {} } })
  const call = (method, args = {}) => handlers.get(method)(args)
  return { root, profilePath, paths, config, ctx, handlers, call, edits, credentialStore, cleanup: () => recycleFixture('dsh-mem-settings-', root) }
}

test('overview lists workspaces and the current model', async () => {
  const { root, call, profilePath, cleanup } = fixture()
  try {
    const data = await call('overview')
    assert.equal(data.projects.length, 1)
    assert.equal(data.projects[0].path, path.resolve(root))
    assert.equal(data.projects[0].title, 'test-project')
    assert.equal(data.projects[0].archiveExists, true)
    assert.equal(data.profile.path, profilePath)
    assert.equal(data.model.route, 'none')
    assert.equal(data.plugin.writable, true)
  } finally {
    cleanup()
  }
})

test('overview resolves workspace directories through default environments', async () => {
  // The registry rows have no `path`; one environment fails to resolve and
  // one legacy row still carries its directory directly.
  let directories
  const { call, cleanup } = fixture({
    registry: root => {
      directories = {
        alpha: path.join(root, 'alpha'),
        zeta: path.join(root, 'zeta'),
        legacy: path.join(root, 'legacy'),
      }
      for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true })
      return workspaceRegistry([
        { id: 'ws-zeta', title: 'Zeta', defaultEnvironmentId: 'env-zeta', mainDirectory: directories.zeta },
        { id: 'ws-broken', title: 'Broken', defaultEnvironmentId: 'env-missing' },
        { id: 'ws-alpha', title: 'Alpha', defaultEnvironmentId: 'env-alpha', mainDirectory: directories.alpha },
        { id: 'ws-legacy', title: 'Legacy', path: directories.legacy },
      ])
    },
  })
  try {
    const data = await call('overview')
    assert.deepEqual(data.projects.map(project => project.title), ['Alpha', 'Legacy', 'Zeta'])
    assert.deepEqual(data.projects.map(project => project.path), [
      path.resolve(directories.alpha),
      path.resolve(directories.legacy),
      path.resolve(directories.zeta),
    ])
    assert.equal(data.projects.some(project => project.title === 'Broken'), false)
  } finally {
    cleanup()
  }
})

test('files lists project.md and daily files, and file reads one', async () => {
  const { root, call, cleanup } = fixture()
  try {
    const listing = await call('files', { projectRoot: root })
    assert.equal(listing.project.exists, true)
    assert.equal(listing.project.asOf, '2026-12-12')
    assert.deepEqual(listing.files.map(row => row.name), ['project.md', '2026-12-12.md'])

    const file = await call('file', { projectRoot: root, name: '2026-12-12.md' })
    assert.match(file.text, /^# 2026-12-12$/m)
    assert.match(file.text, /## 换成 WorkBuddy 那套记忆格式/)
    const traversal = await call('file', { projectRoot: root, name: '../secret.md' })
    assert.match(traversal.problem, /只能读取/)
    const machine = await call('file', { projectRoot: root, name: '.state.json' })
    assert.match(machine.problem, /只能读取/)
  } finally {
    cleanup()
  }
})

test('a symlinked archive file is refused instead of reading through it', async () => {
  const { root, paths, call, cleanup } = fixture()
  try {
    const secret = path.join(root, 'outside-secret.md')
    fs.writeFileSync(secret, 'TOP SECRET')
    const link = path.join(paths.memoryDir, '2026-12-11.md')
    try {
      fs.symlinkSync(secret, link, 'file')
    } catch {
      return // A profile without symlink privilege cannot express this case.
    }
    const direct = await call('file', { projectRoot: root, name: '2026-12-11.md' })
    assert.match(direct.problem, /\.agents\/memory|普通文件/)
    assert.equal(direct.text, undefined)
  } finally {
    cleanup()
  }
})

test('a directory or special file named like a day file is refused', async () => {
  const { root, paths, call, cleanup } = fixture()
  try {
    fs.mkdirSync(path.join(paths.memoryDir, '2026-12-10.md'))
    const result = await call('file', { projectRoot: root, name: '2026-12-10.md' })
    assert.match(result.problem, /普通文件/)
    assert.equal(result.text, undefined)
  } finally {
    cleanup()
  }
})

test('an unknown project root is refused', async () => {
  const { call, cleanup } = fixture()
  try {
    const result = await call('files', { projectRoot: os.tmpdir() })
    assert.match(result.problem, /not registered/)
  } finally {
    cleanup()
  }
})

test('profile read returns a template, then save persists verbatim', async () => {
  const { call, profilePath, cleanup } = fixture()
  try {
    const before = await call('profile')
    assert.equal(before.exists, false)
    assert.match(before.template, /用户画像/)
    const saved = await call('saveProfile', { text: '# 用户画像\n- 称呼：测试\n' })
    assert.equal(saved.exists, true)
    assert.equal(fs.readFileSync(profilePath, 'utf8'), '# 用户画像\n- 称呼：测试\n')
    const after = await call('profile')
    assert.equal(after.text, '# 用户画像\n- 称呼：测试\n')
  } finally {
    cleanup()
  }
})

test('provider and model lists come from the llm service', async () => {
  const { call, cleanup } = fixture()
  try {
    const providers = await call('providers')
    assert.deepEqual(providers.providers.map(row => row.id), ['deepseek', 'local'])
    const models = await call('models', { provider: 'deepseek' })
    assert.deepEqual(models.models.map(row => row.id), ['deepseek-v4.1-flash', 'deepseek-v4.1'])
  } finally {
    cleanup()
  }
})

test('custom model discovery fetches /models and never returns the key', async () => {
  const seen = []
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url, auth: req.headers.authorization })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: [{ id: 'local-1', name: 'Local 1' }] }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const { call, cleanup } = fixture()
  try {
    const result = await call('customModels', {
      baseURL: `http://127.0.0.1:${port}/v1`,
      apiKey: 'secret-value',
      allowInsecureBaseURL: true,
    })
    assert.deepEqual(result.models, [{ id: 'local-1', name: 'Local 1' }])
    assert.equal(seen[0].url, '/v1/models')
    assert.equal(seen[0].auth, 'Bearer secret-value')
    assert.doesNotMatch(JSON.stringify(result), /secret-value/)
  } finally {
    server.close()
    cleanup()
  }
})

test('saving a provider model edits the bundle row', async () => {
  const { call, edits, cleanup } = fixture()
  try {
    const result = await call('saveModel', {
      route: 'provider',
      provider: 'deepseek',
      model: 'deepseek-v4.1-flash',
      egressAcknowledged: true,
      allowInsecureBaseURL: false,
    })
    assert.equal(result.saved, true)
    assert.equal(edits.length, 1)
    assert.deepEqual(edits[0].model, { provider: 'deepseek', model: 'deepseek-v4.1-flash' })
    assert.equal(edits[0].egressAcknowledged, true)
  } finally {
    cleanup()
  }
})

test('saving a custom model stores only an env reference', async () => {
  const { call, edits, cleanup } = fixture()
  try {
    await call('saveModel', {
      route: 'endpoint',
      baseURL: 'https://example.invalid/v1',
      apiKey: '$OPENAI_API_KEY',
      model: 'some-model',
      egressAcknowledged: true,
    })
    assert.deepEqual(edits[0].model, {
      baseURL: 'https://example.invalid/v1',
      apiKeyRef: 'OPENAI_API_KEY',
      model: 'some-model',
    })
  } finally {
    cleanup()
  }
})

test('a literal custom key goes to DSH credentials, not config', async () => {
  const { call, edits, credentialStore, cleanup } = fixture()
  try {
    await call('saveModel', {
      route: 'endpoint',
      baseURL: 'http://192.168.0.86:8888/v1',
      apiKey: 'fq-dgx',
      model: 'deepseek-v4.1-flash',
      allowInsecureBaseURL: true,
      egressAcknowledged: true,
    })
    assert.equal(credentialStore.get('DSH_MEMORY_LOCAL_ENDPOINT_KEY'), 'fq-dgx')
    assert.deepEqual(edits[0].model, {
      baseURL: 'http://192.168.0.86:8888/v1',
      apiKeyRef: 'DSH_MEMORY_LOCAL_ENDPOINT_KEY',
      model: 'deepseek-v4.1-flash',
    })
    assert.doesNotMatch(JSON.stringify(edits[0]), /fq-dgx/)
  } finally {
    cleanup()
  }
})

test('memory_status still reflects the archive after the settings layer', async () => {
  const { root, call, cleanup } = fixture()
  try {
    const status = await call('files', { projectRoot: root })
    assert.equal(status.pending.total, 0)
    assert.equal(status.files.length, 2)
    const tools = buildMemoryTools({
      defineTool: options => options,
      readForAgent: () => ({}),
      statusForAgent: () => ({}),
      readProfileForAgent: async () => ({ found: false }),
    })
    assert.deepEqual(tools.map(tool => tool.name), ['memory_read', 'memory_status', 'profile_read'])
  } finally {
    cleanup()
  }
})
