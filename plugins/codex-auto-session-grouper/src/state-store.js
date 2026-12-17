import { randomUUID } from 'node:crypto'
import { appendFile, copyFile, mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { STATE_VERSION } from './config.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const RETRYABLE_RENAME = new Set(['EPERM', 'EBUSY', 'EACCES'])

export function createInitialState(now = () => new Date()) {
  const at = now().toISOString()
  return {
    version: STATE_VERSION,
    installationId: randomUUID(),
    installedAt: at,
    language: null,
    languageInitialized: false,
    languageSource: null,
    languageRequested: null,
    languageFallback: false,
    languageDetectedAt: null,
    groups: [],
    lastNativeSync: null,
    initialized: false,
    initializedAt: null,
    lastBackfillAt: null,
    newSinceSweep: 0,
    totalNewConversations: 0,
    sweepCount: 0,
    lastSweep: null,
    lastAt: null,
    lastError: null,
    sessions: {},
  }
}

export function normalizeState(raw, now = () => new Date()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.version !== STATE_VERSION) {
    throw new Error('unsupported-state')
  }
  if (!raw.sessions || typeof raw.sessions !== 'object' || Array.isArray(raw.sessions)) {
    throw new Error('invalid-sessions')
  }
  const initial = createInitialState(now)
  const nonNegativeInteger = (value, fallback) =>
    Number.isInteger(value) && value >= 0 ? value : fallback
  return {
    ...initial,
    ...raw,
    version: STATE_VERSION,
    installationId: typeof raw.installationId === 'string' && raw.installationId ? raw.installationId : initial.installationId,
    installedAt: typeof raw.installedAt === 'string' && raw.installedAt ? raw.installedAt : initial.installedAt,
    language: typeof raw.language === 'string' && raw.language ? raw.language : null,
    languageInitialized: raw.languageInitialized === true,
    languageSource: typeof raw.languageSource === 'string' && raw.languageSource ? raw.languageSource : null,
    languageRequested: typeof raw.languageRequested === 'string' && raw.languageRequested ? raw.languageRequested : null,
    languageFallback: raw.languageFallback === true,
    languageDetectedAt: typeof raw.languageDetectedAt === 'string' && raw.languageDetectedAt ? raw.languageDetectedAt : null,
    groups: Array.isArray(raw.groups) ? raw.groups : [],
    initialized: raw.initialized === true,
    newSinceSweep: nonNegativeInteger(raw.newSinceSweep, 0),
    totalNewConversations: nonNegativeInteger(raw.totalNewConversations, 0),
    sweepCount: nonNegativeInteger(raw.sweepCount, 0),
    sessions: raw.sessions,
  }
}

export function validateState(value) {
  normalizeState(value)
  return true
}

/** Durable JSON state with serialized in-process updates and atomic replace. */
export class StateStore {
  constructor({ dir, cacheTmpDir, now = () => new Date() }) {
    this.dir = path.resolve(dir)
    this.cacheTmpDir = path.resolve(cacheTmpDir ?? path.join(this.dir, '.tmp'))
    this.filePath = path.join(this.dir, 'state.json')
    this.backupPath = path.join(this.dir, 'state.json.bak')
    this.now = now
    this.state = null
    this.tail = Promise.resolve()
    this.loaded = false
  }

  snapshot() {
    if (!this.state) throw new Error('state-store-not-loaded')
    return structuredClone(this.state)
  }

  async load() {
    await mkdir(this.dir, { recursive: true })
    await mkdir(this.cacheTmpDir, { recursive: true })
    let loaded = await this.#readValid(this.filePath)
    if (!loaded) {
      loaded = await this.#readValid(this.backupPath)
      if (loaded) {
        const aside = `${this.filePath}.unreadable-${Date.now()}`
        await rename(this.filePath, aside).catch(() => {})
      }
    }
    this.state = loaded ?? createInitialState(this.now)
    this.loaded = true
    if (!loaded) await this.#write(this.state)
    return this.snapshot()
  }

  async #readValid(filePath) {
    try {
      const parsed = JSON.parse(await readFile(filePath, 'utf8'))
      return normalizeState(parsed, this.now)
    } catch {
      return null
    }
  }

  /** Serialize a mutation over the latest state and persist it before publishing. */
  update(mutator) {
    const run = async () => {
      if (!this.loaded) await this.load()
      const draft = structuredClone(this.state)
      const result = await mutator(draft)
      draft.version = STATE_VERSION
      draft.lastAt = this.now().toISOString()
      validateState(draft)
      await this.#write(draft)
      this.state = draft
      return result
    }
    const pending = this.tail.then(run, run)
    this.tail = pending.catch(() => {})
    return pending
  }

  async flush() {
    await this.tail
  }

  async #write(state) {
    if (!this.loaded) {
      // load() calls #write for the initial file before flipping `loaded`.
    }
    await mkdir(this.dir, { recursive: true })
    await mkdir(this.cacheTmpDir, { recursive: true })
    const payload = `${JSON.stringify(state, null, 2)}\n`
    const tmpPath = path.join(this.cacheTmpDir, `dsh-auto-session-grouper-${process.pid}-${randomUUID()}.tmp`)
    let handle
    try {
      handle = await open(tmpPath, 'w')
      await handle.writeFile(payload, 'utf8')
      await handle.sync()
      await handle.close()
      handle = undefined
      try {
        await copyFile(this.filePath, this.backupPath)
      } catch {
        /* first write has no previous state to back up */
      }
      let lastError
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          await rename(tmpPath, this.filePath)
          lastError = undefined
          break
        } catch (error) {
          lastError = error
          if (!RETRYABLE_RENAME.has(error?.code)) throw error
          await sleep(25 * (attempt + 1))
        }
      }
      if (lastError) throw lastError
    } finally {
      if (handle) await handle.close().catch(() => {})
      await rm(tmpPath, { force: true }).catch(() => {})
    }
  }
}

/** Append-only, size-bounded metadata log. Never stores conversation text. */
export class AuditLog {
  constructor({ filePath, enabled = true, now = () => new Date(), maxBytes = 1024 * 1024 }) {
    this.filePath = filePath
    this.enabled = enabled
    this.now = now
    this.maxBytes = maxBytes
    this.tail = Promise.resolve()
  }

  write(event, details = {}) {
    if (!this.enabled) return Promise.resolve()
    const record = JSON.stringify({ at: this.now().toISOString(), event, ...details })
    const run = async () => {
      try {
        await mkdir(path.dirname(this.filePath), { recursive: true })
        try {
          const info = await stat(this.filePath)
          if (info.size >= this.maxBytes) {
            await rename(this.filePath, `${this.filePath}.1`).catch(() => {})
          }
        } catch {
          /* first append */
        }
        await appendFile(this.filePath, `${record}\n`, 'utf8')
      } catch {
        /* diagnostics must never break grouping */
      }
    }
    this.tail = this.tail.then(run, run)
    return this.tail
  }

  async flush() {
    await this.tail
  }
}
