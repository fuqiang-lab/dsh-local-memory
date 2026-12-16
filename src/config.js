/**
 * Plugin configuration: defaults, normalization, and warnings.
 *
 * The bundle row carries a partial config; every key below is also a default.
 * `resolveConfig` never throws for a bad value: a plugin that cannot enable is
 * worse than one that enables with a documented fallback.
 */

import { GENERATOR, SCHEMA } from './paths.js'

export const DEFAULTS = Object.freeze({
  enabled: true,
  projectRoot: null,
  journalEnabled: true,
  mergeEnabled: 'auto',
  model: null,
  egressAcknowledged: false,
  allowInsecureBaseURL: false,
  idleMs: 300_000,
  maxTurns: 8,
  maxTokens: 16_000,
  timeoutMs: 180_000,
  language: 'zh',
  skipSubagents: true,
  catchUpLimit: 3,
  historyKeep: 10,
  historyMaxFiles: 2_000,
  gitMode: 'export',
  acceptSecretsInGit: false,
  readPointer: true,
  profilePointer: true,
  userProfilePath: null,
  // The user's own instruction: one free-text paragraph that goes into the
  // system prompt ahead of everything this plugin contributes. Off by default.
  userDirectiveEnabled: false,
  userDirective: '',
  // Global memory: one SQLite file outside every project (see global-store.js).
  globalMemoryEnabled: true,
  globalMemoryPath: null,
  globalSummaryChars: 500,
  globalDigestChars: 600,
  globalRecentProjects: 5,
  injectGlobalSummary: false,
  dailyCallBudget: 50,
  maxSegmentChars: 6_000,
  maxProjectChars: 6_000,
  maxPromptChars: 24_000,
  // Journal limits from DESIGN-v2 §6.4.
  maxTurnChars: 4_000,
  maxDayChars: 262_144,
  maxTurnParts: 8,
  // Bounded capture: one message, one tool observation.
  maxMessageChars: 1_200,
  maxToolSummaryChars: 400,
  // Locks and reads.
  pendingLockMs: 200,
  projectLockMs: 30_000,
  lockStaleMs: 600_000,
  maxReadChars: 60_000,
})

function positiveInteger(value, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return fallback
  return Math.floor(number)
}

/** A positive integer kept inside an inclusive range, so a typo cannot explode a prompt. */
function clampedInteger(value, fallback, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return fallback
  return Math.min(max, Math.max(min, Math.floor(number)))
}

export const HISTORY_LIMITS = Object.freeze({
  maxFiles: { min: 10, max: 100_000 },
})

export const GLOBAL_LIMITS = Object.freeze({
  summaryChars: { min: 50, max: 4_000 },
  digestChars: { min: 100, max: 6_000 },
  recentProjects: { min: 1, max: 50 },
})

/**
 * Hard ceiling on the user's own instruction.
 *
 * The text is spent out of every request's prompt budget, so it is capped
 * rather than trusted. A longer value is truncated with a warning instead of
 * being rejected: a config that cannot be read is worse than a shortened one.
 */
export const USER_DIRECTIVE_MAX_CHARS = 500

/**
 * @param {object|undefined} raw the bundle row's `config`
 * @returns {{config: object, warnings: string[]}}
 */
export function resolveConfig(raw) {
  const input = raw !== null && typeof raw === 'object' ? raw : {}
  const warnings = []
  const config = { ...DEFAULTS }

  for (const key of Object.keys(DEFAULTS)) {
    if (input[key] !== undefined && input[key] !== null) config[key] = input[key]
  }

  config.enabled = config.enabled !== false
  config.journalEnabled = config.journalEnabled !== false
  config.skipSubagents = config.skipSubagents !== false
  config.readPointer = config.readPointer !== false
  config.profilePointer = config.profilePointer !== false
  config.egressAcknowledged = config.egressAcknowledged === true
  config.acceptSecretsInGit = config.acceptSecretsInGit === true
  config.allowInsecureBaseURL = config.allowInsecureBaseURL === true

  if (config.projectRoot !== null && typeof config.projectRoot !== 'string') {
    warnings.push('projectRoot must be a string or null; using the session directory')
    config.projectRoot = null
  }
  if (config.projectRoot === '') config.projectRoot = null
  if (config.userProfilePath !== null && typeof config.userProfilePath !== 'string') {
    warnings.push('userProfilePath must be a string or null; using the default location')
    config.userProfilePath = null
  }
  if (config.userProfilePath === '') config.userProfilePath = null
  if (config.globalMemoryPath !== null && typeof config.globalMemoryPath !== 'string') {
    warnings.push('globalMemoryPath must be a string or null; using the default location')
    config.globalMemoryPath = null
  }
  if (config.globalMemoryPath === '') config.globalMemoryPath = null
  config.globalMemoryEnabled = config.globalMemoryEnabled !== false
  config.injectGlobalSummary = config.injectGlobalSummary === true
  config.userDirectiveEnabled = config.userDirectiveEnabled === true
  if (typeof config.userDirective !== 'string') {
    if (config.userDirective !== null && config.userDirective !== undefined) {
      warnings.push('userDirective must be a string; ignoring it')
    }
    config.userDirective = ''
  }
  if (config.userDirective.length > USER_DIRECTIVE_MAX_CHARS) {
    warnings.push(`userDirective is longer than ${USER_DIRECTIVE_MAX_CHARS} characters; truncated`)
    config.userDirective = config.userDirective.slice(0, USER_DIRECTIVE_MAX_CHARS)
  }

  if (config.mergeEnabled !== true && config.mergeEnabled !== false && config.mergeEnabled !== 'auto') {
    warnings.push('mergeEnabled must be true, false, or "auto"; using "auto"')
    config.mergeEnabled = 'auto'
  }
  if (config.language !== 'zh' && config.language !== 'en') {
    warnings.push('language must be "zh" or "en"; using "zh"')
    config.language = 'zh'
  }

  if (config.gitMode !== 'export' && config.gitMode !== 'commit') {
    warnings.push('gitMode must be "export" or "commit"; using "export"')
    config.gitMode = 'export'
  }
  if (config.gitMode === 'commit' && !config.acceptSecretsInGit) {
    warnings.push('gitMode="commit" requires acceptSecretsInGit=true; using "export"')
    config.gitMode = 'export'
  }

  for (const key of [
    'idleMs', 'maxTurns', 'maxTokens', 'timeoutMs', 'catchUpLimit', 'historyKeep',
    'dailyCallBudget', 'maxSegmentChars', 'maxProjectChars', 'maxPromptChars',
    'maxTurnChars', 'maxDayChars', 'maxTurnParts',
    'maxMessageChars', 'maxToolSummaryChars', 'pendingLockMs', 'projectLockMs',
    'lockStaleMs', 'maxReadChars',
  ]) {
    config[key] = positiveInteger(config[key], DEFAULTS[key])
  }

  config.globalSummaryChars = clampedInteger(
    config.globalSummaryChars,
    DEFAULTS.globalSummaryChars,
    GLOBAL_LIMITS.summaryChars.min,
    GLOBAL_LIMITS.summaryChars.max,
  )
  config.globalDigestChars = clampedInteger(
    config.globalDigestChars,
    DEFAULTS.globalDigestChars,
    GLOBAL_LIMITS.digestChars.min,
    GLOBAL_LIMITS.digestChars.max,
  )
  config.globalRecentProjects = clampedInteger(
    config.globalRecentProjects,
    DEFAULTS.globalRecentProjects,
    GLOBAL_LIMITS.recentProjects.min,
    GLOBAL_LIMITS.recentProjects.max,
  )
  // A ceiling on .history/ as a whole: per-session retention alone would let a
  // long-lived archive grow with the number of sessions it ever saw.
  config.historyMaxFiles = clampedInteger(
    config.historyMaxFiles,
    DEFAULTS.historyMaxFiles,
    HISTORY_LIMITS.maxFiles.min,
    HISTORY_LIMITS.maxFiles.max,
  )

  config.generator = GENERATOR
  config.schema = SCHEMA
  return { config, warnings }
}

/** Resolve a `$ENV`-style reference, used only when a model is configured later. */
export function resolveEnvReference(value, env = process.env) {
  if (typeof value !== 'string') return undefined
  if (value.startsWith('$')) return env[value.slice(1)]
  if (value.startsWith('${') && value.endsWith('}')) return env[value.slice(2, -1)]
  return value
}
