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
  journalBeforeClose: false,
  catchUpLimit: 3,
  historyKeep: 10,
  gitMode: 'export',
  acceptSecretsInGit: false,
  readPointer: true,
  userProfilePath: null,
  redaction: 'off',
  excludePatterns: [],
  dailyCallBudget: 50,
  maxSegmentChars: 6_000,
  maxProjectChars: 6_000,
  maxPromptChars: 24_000,
  maxOutputChars: 6_000,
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
  config.journalBeforeClose = config.journalBeforeClose === true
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

  if (config.redaction !== 'off' && config.redaction !== 'warn' && config.redaction !== 'block') {
    warnings.push('redaction must be "off", "warn", or "block"; using "off"')
    config.redaction = 'off'
  }

  if (!Array.isArray(config.excludePatterns)) {
    warnings.push('excludePatterns must be an array; ignoring it')
    config.excludePatterns = []
  }

  for (const key of [
    'idleMs', 'maxTurns', 'maxTokens', 'timeoutMs', 'catchUpLimit', 'historyKeep',
    'dailyCallBudget', 'maxSegmentChars', 'maxProjectChars', 'maxPromptChars',
    'maxOutputChars', 'maxTurnChars', 'maxDayChars', 'maxTurnParts',
    'maxMessageChars', 'maxToolSummaryChars', 'pendingLockMs', 'projectLockMs',
    'lockStaleMs', 'maxReadChars',
  ]) {
    config[key] = positiveInteger(config[key], DEFAULTS[key])
  }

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
