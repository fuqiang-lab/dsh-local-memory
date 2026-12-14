/**
 * The global memory database: one SQLite file shared by every project.
 *
 * The project archive stays plain Markdown under `<project>/.agents/memory`;
 * this database answers a different question — "what have I been working on
 * lately?" — so it lives outside every project, in `$DSH_HOME/memory/`. It holds
 * one bounded summary per project plus one rolled-up digest of the most recent
 * projects, which is what a new session may inject into the system prompt.
 *
 * The file is opened lazily and never on the turn path: a runtime without
 * `node:sqlite` (older Node), a read-only profile, or a corrupt file degrades to
 * `available: false`, and the plugin keeps working on the Markdown archive alone.
 * WAL plus a busy timeout keeps two Host processes on the same profile apart.
 */

import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'

export const SCHEMA_VERSION = 1
export const DEFAULT_DB_NAME = 'global-memory.db'

const requireFromHere = createRequire(import.meta.url)

const SCHEMA_SQL = [
  'CREATE TABLE IF NOT EXISTS meta (',
  '  key TEXT PRIMARY KEY,',
  '  value TEXT NOT NULL',
  ');',
  'CREATE TABLE IF NOT EXISTS projects (',
  '  id INTEGER PRIMARY KEY AUTOINCREMENT,',
  '  root TEXT NOT NULL UNIQUE,',
  '  title TEXT NOT NULL,',
  '  summary TEXT NOT NULL,',
  '  summary_chars INTEGER NOT NULL,',
  "  summary_route TEXT NOT NULL DEFAULT 'model',",
  '  source_hash TEXT NOT NULL,',
  '  source_as_of TEXT,',
  '  created_at TEXT NOT NULL,',
  '  updated_at TEXT NOT NULL',
  ');',
  'CREATE INDEX IF NOT EXISTS projects_updated_at ON projects(updated_at DESC, id DESC);',
  'CREATE TABLE IF NOT EXISTS digest (',
  '  id INTEGER PRIMARY KEY CHECK (id = 1),',
  '  body TEXT NOT NULL,',
  '  chars INTEGER NOT NULL,',
  '  project_count INTEGER NOT NULL,',
  '  source_key TEXT NOT NULL,',
  '  updated_at TEXT NOT NULL',
  ');',
].join('\n')

/** Absolute database path; `config.globalMemoryPath` overrides the shared default. */
export function resolveGlobalDbPath(config, env = process.env) {
  const home = typeof env?.DSH_HOME === 'string' && env.DSH_HOME !== ''
    ? env.DSH_HOME
    : path.join(homedir(), '.dsh')
  const configured = typeof config?.globalMemoryPath === 'string' ? config.globalMemoryPath.trim() : ''
  if (configured !== '') return path.isAbsolute(configured) ? configured : path.resolve(home, configured)
  return path.join(home, 'memory', DEFAULT_DB_NAME)
}

/** `node:sqlite` is a builtin in current Node; older runtimes simply have none. */
function loadSqlite() {
  try {
    const module = requireFromHere('node:sqlite')
    if (typeof module?.DatabaseSync === 'function') return { DatabaseSync: module.DatabaseSync }
    return { problem: 'sqlite-unavailable' }
  } catch {
    return { problem: 'sqlite-unavailable' }
  }
}

function toProject(row) {
  return {
    id: row.id,
    root: row.root,
    title: row.title,
    summary: row.summary,
    summaryChars: row.summary_chars,
    /** `model` = condensed by the model; `local` = a marked excerpt, still upgradable. */
    route: row.summary_route ?? 'model',
    sourceHash: row.source_hash,
    sourceAsOf: row.source_as_of ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function toDigest(row) {
  if (row === undefined || row === null) return undefined
  return {
    body: row.body,
    chars: row.chars,
    projectCount: row.project_count,
    sourceKey: row.source_key,
    updatedAt: row.updated_at,
  }
}

/**
 * Open (on first use) the shared global memory database.
 *
 * @param {{path: string, logger?: object}} input
 * @returns {object} a facade whose methods never throw; failures surface as
 *   `available: false` plus a `problem` code.
 */
export function createGlobalStore({ path: filePath, logger = console } = {}) {
  const dbPath = path.resolve(String(filePath ?? resolveGlobalDbPath({})))
  let db
  let attempted = false
  let problem

  const ensure = () => {
    if (attempted) return db
    attempted = true
    const loaded = loadSqlite()
    if (loaded.DatabaseSync === undefined) {
      problem = loaded.problem
      return undefined
    }
    try {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 })
      const opened = new loaded.DatabaseSync(dbPath)
      opened.exec('PRAGMA busy_timeout = 3000')
      try {
        opened.exec('PRAGMA journal_mode = WAL')
      } catch {
        // A filesystem without WAL support still works in rollback mode.
      }
      opened.exec(SCHEMA_SQL)
      opened.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run('schema', String(SCHEMA_VERSION))
      try {
        fs.chmodSync(dbPath, 0o600)
      } catch {
        // Windows has no POSIX mode bits; ACLs are best-effort and documented.
      }
      db = opened
    } catch (error) {
      problem = 'sqlite-open-failed'
      logger?.warn?.(`memory-local: could not open the global memory database at ${dbPath}: ${error instanceof Error ? error.message : String(error)}`)
      db = undefined
    }
    return db
  }

  /** Run one statement, converting a failure into a logged `undefined`. */
  const guarded = (label, operation, fallback) => {
    const handle = ensure()
    if (handle === undefined) return fallback
    try {
      return operation(handle)
    } catch (error) {
      logger?.warn?.(`memory-local: global memory "${label}" failed: ${error instanceof Error ? error.message : String(error)}`)
      return fallback
    }
  }

  const store = {
    get path() {
      return dbPath
    },
    /** Whether `node:sqlite` is present, without opening anything. */
    get sqliteAvailable() {
      return loadSqlite().DatabaseSync !== undefined
    },
    /** Whether the file is on disk, without opening it. */
    get exists() {
      try {
        return fs.existsSync(dbPath)
      } catch {
        return false
      }
    },
    get problem() {
      return ensure() === undefined ? problem ?? 'sqlite-unavailable' : undefined
    },
    get available() {
      return ensure() !== undefined
    },

    /** Insert or revise one project's summary; `created_at` survives an update. */
    upsertProject({ root, title, summary, sourceHash, sourceAsOf, route = 'model', now = new Date() }) {
      const stamp = now.toISOString()
      return guarded('upsert-project', handle => {
        handle.prepare([
          'INSERT INTO projects (root, title, summary, summary_chars, summary_route, source_hash, source_as_of, created_at, updated_at)',
          'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          'ON CONFLICT(root) DO UPDATE SET',
          '  title = excluded.title,',
          '  summary = excluded.summary,',
          '  summary_chars = excluded.summary_chars,',
          '  summary_route = excluded.summary_route,',
          '  source_hash = excluded.source_hash,',
          '  source_as_of = excluded.source_as_of,',
          '  updated_at = excluded.updated_at',
        ].join('\n')).run(
          root,
          title ?? path.basename(root),
          summary,
          [...summary].length,
          route,
          sourceHash,
          sourceAsOf ?? null,
          stamp,
          stamp,
        )
        return store.getProject(root)
      }, undefined)
    },

    getProject(root) {
      return guarded('get-project', handle => {
        const row = handle.prepare('SELECT * FROM projects WHERE root = ?').get(root)
        return row === undefined ? undefined : toProject(row)
      }, undefined)
    },

    /** Newest first; this is also the order the digest folds in. */
    listProjects({ limit = 50 } = {}) {
      return guarded('list-projects', handle => {
        const rows = handle.prepare('SELECT * FROM projects ORDER BY updated_at DESC, id DESC LIMIT ?')
          .all(Math.max(1, Math.floor(limit)))
        return rows.map(toProject)
      }, [])
    },

    recentProjects(limit) {
      return store.listProjects({ limit })
    },

    removeProject(root) {
      return guarded('remove-project', handle => handle.prepare('DELETE FROM projects WHERE root = ?').run(root).changes > 0, false)
    },

    countProjects() {
      return guarded('count-projects', handle => Number(handle.prepare('SELECT COUNT(*) AS n FROM projects').get().n), 0)
    },

    writeDigest({ body, projectCount, sourceKey, now = new Date() }) {
      return guarded('write-digest', handle => {
        handle.prepare([
          'INSERT INTO digest (id, body, chars, project_count, source_key, updated_at)',
          'VALUES (1, ?, ?, ?, ?, ?)',
          'ON CONFLICT(id) DO UPDATE SET',
          '  body = excluded.body,',
          '  chars = excluded.chars,',
          '  project_count = excluded.project_count,',
          '  source_key = excluded.source_key,',
          '  updated_at = excluded.updated_at',
        ].join('\n')).run(body, [...body].length, Math.max(0, Math.floor(projectCount)), sourceKey, now.toISOString())
        return store.readDigest()
      }, undefined)
    },

    readDigest() {
      return guarded('read-digest', handle => toDigest(handle.prepare('SELECT * FROM digest WHERE id = 1').get()), undefined)
    },

    deleteDigest() {
      return guarded('delete-digest', handle => {
        handle.prepare('DELETE FROM digest WHERE id = 1').run()
        return true
      }, false)
    },

    /** One bounded snapshot for `memory_status` and the settings page. */
    stats() {
      return guarded('stats', () => ({
        path: dbPath,
        available: true,
        schema: SCHEMA_VERSION,
        projects: store.countProjects(),
        digest: store.readDigest() ?? null,
      }), { path: dbPath, available: false, problem: problem ?? 'sqlite-unavailable', projects: 0, digest: null })
    },

    close() {
      if (db === undefined) return
      try {
        db.close()
      } catch {
        // A connection closed by process teardown is already gone.
      }
      db = undefined
      attempted = false
    },
  }

  return store
}
