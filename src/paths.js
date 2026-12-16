/**
 * Archive layout and project-root resolution.
 *
 * The project root is pinned per session; later turns keep writing to the archive
 * they started in even when the session's working directory changes.
 */

import fs from 'node:fs'
import path from 'node:path'

import { ensureDirSync, writeFileAtomicSync } from './fsx.js'

export const SCHEMA = 1
export const GENERATOR = 'dsh-local-memory/0.4.4'

const DAY_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.md$/

/** Absolute, normalized project root for one session. */
export function resolveProjectRoot({ config, session, ctx, cwd = process.cwd() }) {
  const configured = config?.projectRoot
  if (typeof configured === 'string' && configured.trim().length > 0) {
    return path.resolve(cwd, expandHome(configured.trim()))
  }
  try {
    const working = ctx?.get?.('workingDirectory')
    const directory = working?.get?.(session)
    if (typeof directory === 'string' && directory.length > 0) return path.resolve(directory)
  } catch {
    // The service is optional; the session header is the next best fact.
  }
  const headerCwd = session?.header?.cwd
  if (typeof headerCwd === 'string' && headerCwd.length > 0) return path.resolve(headerCwd)
  return path.resolve(cwd)
}

function expandHome(value) {
  if (value === '~') return process.env.USERPROFILE || process.env.HOME || value
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    const home = process.env.USERPROFILE || process.env.HOME
    return home === undefined ? value : path.join(home, value.slice(2))
  }
  return value
}

/** Every path the archive owns, derived once from the pinned root. */
export function archivePaths(projectRoot) {
  const root = path.resolve(projectRoot)
  const agentsDir = path.join(root, '.agents')
  const memoryDir = path.join(agentsDir, 'memory')
  return {
    root,
    agentsDir,
    memoryDir,
    projectFile: path.join(memoryDir, 'project.md'),
    pendingFile: path.join(memoryDir, '.pending.jsonl'),
    pendingLock: path.join(memoryDir, '.pending.lock'),
    pendingEmergency: path.join(memoryDir, '.pending.emergency'),
    stateFile: path.join(memoryDir, '.state.json'),
    stateLock: path.join(memoryDir, '.state.lock'),
    lockFile: path.join(memoryDir, '.lock'),
    gitignoreFile: path.join(memoryDir, '.gitignore'),
    readmeFile: path.join(agentsDir, 'README.md'),
    historyDir: path.join(memoryDir, '.history'),
    dailyFile: day => path.join(memoryDir, `${day}.md`),
  }
}

/** `YYYY-MM-DD` of a daily archive path, or undefined for anything else. */
export function dayOfFile(filePath) {
  const match = DAY_FILE_RE.exec(path.basename(filePath))
  return match === null ? undefined : match[1]
}

/** Daily files present in the archive, newest first. */
export function listDailyDays(paths) {
  let entries
  try {
    entries = fs.readdirSync(paths.memoryDir, { withFileTypes: true })
  } catch {
    return []
  }
  const days = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const day = dayOfFile(entry.name)
    if (day !== undefined) days.push(day)
  }
  return days.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0))
}

const EXPORT_GITIGNORE = '# dsh-local-memory\n*\n!.gitignore\n'
const COMMIT_GITIGNORE = [
  '# dsh-local-memory',
  '.history/',
  '.pending.jsonl',
  '.pending.lock',
  '.pending.emergency',
  '.state.json',
  '.state.lock',
  '.lock',
  '',
].join('\n')

/** The `.gitignore` body for the configured transport mode. */
export function gitignoreFor(gitMode) {
  return gitMode === 'commit' ? COMMIT_GITIGNORE : EXPORT_GITIGNORE
}

/** Create the layout, README, and mode-appropriate `.gitignore`. Idempotent. */
export function ensureLayout(paths, { gitMode = 'export' } = {}) {
  ensureDirSync(paths.agentsDir, 0o700)
  ensureDirSync(paths.memoryDir, 0o700)
  ensureDirSync(paths.historyDir, 0o700)

  const readme = readmeTemplate()
  if (!fs.existsSync(paths.readmeFile)) {
    writeFileAtomicSync(paths.readmeFile, readme, { mode: 0o600 })
  }

  const expected = gitignoreFor(gitMode)
  let current
  try {
    current = fs.readFileSync(paths.gitignoreFile, 'utf8')
  } catch {
    current = undefined
  }
  if (current !== expected) {
    writeFileAtomicSync(paths.gitignoreFile, expected, { mode: 0o600 })
  }
}

/** Resolve `child` under `root`, refusing traversal and absolute paths. */
export function safeJoin(root, child) {
  const normalizedRoot = path.resolve(root)
  const target = path.resolve(normalizedRoot, child)
  if (target !== normalizedRoot && !target.startsWith(`${normalizedRoot}${path.sep}`)) {
    return undefined
  }
  return target
}

/** The `.agents/README.md` body written once per project (DESIGN-v2 appendix D). */
export function readmeTemplate() {
  return [
    `<!-- dsh-local-memory: schema=${SCHEMA}; generated_by=${GENERATOR} -->`,
    '',
    '# .agents',
    '',
    '这个目录保存项目级的 Agent 记忆。它不依赖任何工具，纯 Markdown，用 `cat` 就能读。',
    '',
    '## 先读这一篇',
    '',
    '`memory/project.md` —— 这个项目做过什么，按主题分节汇总。每节一个 `## 标题`，',
    '下面写事实：产物、结果、验证结果、要点与踩坑。',
    '如果它还不存在（例如还没配置模型），直接读最近的 `memory/yyyy-mm-dd.md`。',
    '',
    '## 再按日期补细节',
    '',
    '`memory/yyyy-mm-dd.md` —— 当天发生了什么，一天一篇，标题只有日期。',
    '一个 `## 标题` 是一件事（一次会话或一项任务），标题由写它的人自己取。',
    '节与节之间可以用 `---` 隔开。晚于 `project.md` 所覆盖日期的文件是要补读的新情况。',
    '',
    '记录的是**发生了什么**，不是聊天流水：没有逐条消息、没有工具输出、没有试探过程，',
    '也不写决策理由、被否决的方案或下一步计划。同样的事再发生时，就地更新那一节。',
    '',
    '## 机器状态',
    '',
    '以下文件/目录是机器状态，删掉只丢增量与撤销，不影响上面任何一篇：',
    '',
    '- `memory/.pending.jsonl` —— 待合并轮次',
    '- `memory/.pending.lock` —— journal 短锁',
    '- `memory/.pending.emergency` —— 锁忙时的临时落点（通常不存在）',
    '- `memory/.state.json` —— 哈希账本、折入游标、用量',
    '- `memory/.state.lock` —— `.state.json` 的短锁',
    '- `memory/.history/` —— 上一版快照',
    '- `memory/.lock` —— 写锁（确认无写者时可删）',
    '',
    '## 隐私与版本库',
    '',
    '归档可能包含路径、内网地址、凭据原文。默认**不**自动脱敏；不要把',
    '`memory/` 提交到公共仓库，除非你显式开启 `commit` 模式并接受风险。迁移或备份就是拷走整个',
    '`memory/` 目录（含它的 `.gitignore`）。',
    '',
  ].join('\n')
}
