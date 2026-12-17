import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

export const PLUGIN_ID = 'codex-auto-session-grouper'
export const STATE_VERSION = 1

export function resolveDefaultPaths({
  platform = process.platform,
  dHomeExists = process.platform === 'win32' ? existsSync('D:\\dsh-home') : false,
  codexHome = process.env.CODEX_HOME,
  home = homedir(),
} = {}) {
  if (platform === 'win32' && dHomeExists) {
    return { stateDir: 'D:\\dsh-home\\data\\codex-auto-session-grouper' }
  }
  const base = typeof codexHome === 'string' && codexHome.trim() ? path.resolve(codexHome.trim()) : path.join(home, '.codex')
  return { stateDir: path.join(base, 'auto-session-grouper') }
}

const defaultPaths = resolveDefaultPaths()
export const DEFAULT_STATE_DIR = defaultPaths.stateDir

export const DEFAULT_CONFIG = Object.freeze({
  stateDir: DEFAULT_STATE_DIR,
  sweepEvery: 15,
  language: 'auto',
  model: '',
  codexExecutable: '',
  timeoutMs: 120000,
  maxAttempts: 2,
  maxConversationChars: 6000,
  backfillLimit: 0,
  auditLog: true,
  nativeSections: true,
  titlePrefixes: 'auto',
})

const nonEmptyString = (value, fallback) => (typeof value === 'string' && value.trim() ? value.trim() : fallback)
const integerInRange = (value, fallback, min, max) => (Number.isInteger(value) && value >= min && value <= max ? value : fallback)

export function normalizeConfig(raw = {}) {
  const v = raw && typeof raw === 'object' ? raw : {}
  const stateDir = path.resolve(nonEmptyString(v.stateDir, DEFAULT_CONFIG.stateDir))
  const reasoning = v.reasoningEffort
  return {
    stateDir,
    sweepEvery: integerInRange(v.sweepEvery, DEFAULT_CONFIG.sweepEvery, 1, 10000),
    language: nonEmptyString(v.language, 'auto'),
    model: typeof v.model === 'string' ? v.model.trim() : '',
    reasoningEffort: typeof reasoning === 'string' ? reasoning.trim() : '',
    codexExecutable: typeof v.codexExecutable === 'string' ? v.codexExecutable.trim() : '',
    timeoutMs: integerInRange(v.timeoutMs, DEFAULT_CONFIG.timeoutMs, 5000, 600000),
    maxAttempts: integerInRange(v.maxAttempts, DEFAULT_CONFIG.maxAttempts, 1, 5),
    maxConversationChars: integerInRange(v.maxConversationChars, DEFAULT_CONFIG.maxConversationChars, 600, 30000),
    backfillLimit: integerInRange(v.backfillLimit, DEFAULT_CONFIG.backfillLimit, 0, 100000),
    auditLog: v.auditLog !== false,
    nativeSections: v.nativeSections !== false,
    titlePrefixes: v.titlePrefixes === false || v.titlePrefixes === 'false' ? false : v.titlePrefixes === true || v.titlePrefixes === 'true' ? true : 'auto',
  }
}
