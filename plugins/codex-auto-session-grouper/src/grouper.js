import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { normalizeConfig } from './config.js'
import { AuditLog, StateStore } from './state-store.js'
import { withLock } from './lock.js'
import {
  discoverCodexSessions,
  loadTitleIndex,
  readCodexSession,
  resolveCodexHome,
  sessionIdOfFile,
} from './codex-sessions.js'
import { runCodexClassification } from './codex-classifier.js'
import { CodexAppServerClient } from './native-sections.js'
import {
  FALLBACK_LANGUAGE,
  INITIALIZED_LABELS,
  LANGUAGE_LABELS,
  SUPPORTED_LANGUAGES,
  UNINITIALIZED_LABELS,
  detectEnvironmentLanguage,
  detectLanguage,
  formatStatusSummary,
  resolveLanguage,
} from './i18n.js'
import {
  TOPIC_IDS,
  fallbackClassify,
  normalizeGroupName,
  safeErrorMessage,
  sameGroupName,
  styleForTopic,
} from './policy.js'

const nowIso = (fn) => fn().toISOString()
const safeJson = async (file) => {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return null
  }
}

export class CodexGrouper {
  constructor({
    config: rawConfig = {},
    env = process.env,
    codexHome,
    classifier,
    languageCandidates,
    nativeClientFactory,
    now = () => new Date(),
    log = () => {},
  } = {}) {
    this.env = env
    this.config = normalizeConfig(rawConfig)
    this.codexHome = path.resolve(codexHome ?? resolveCodexHome(env))
    this.now = now
    this.log = typeof log === 'function' ? log : () => {}
    this.store = new StateStore({ dir: this.config.stateDir, now })
    this.audit = new AuditLog({ filePath: path.join(this.config.stateDir, 'events.ndjson'), enabled: this.config.auditLog, now })
    this.classify = typeof classifier === 'function' ? classifier : runCodexClassification
    this.nativeClientFactory = typeof nativeClientFactory === 'function' ? nativeClientFactory : null
    this.languageCandidates = typeof languageCandidates === 'function'
      ? languageCandidates
      : () => (detectEnvironmentLanguage ? environmentCandidates() : [])
    this.loaded = false
    this.loadPromise = null
  }

  async ensureLoaded() {
    if (this.loaded) return
    if (!this.loadPromise) {
      this.loadPromise = (async () => {
        await this.store.load()
        this.loaded = true
        await this.audit.write('plugin_started', { codexHome: this.codexHome, stateFile: this.store.filePath })
      })()
    }
    await this.loadPromise
  }

  async ensureLanguage() {
    await this.ensureLoaded()
    const snapshot = this.store.snapshot()
    const configured = this.config.language || 'auto'
    const explicit = configured.toLowerCase() !== 'auto'
    if (snapshot.languageInitialized && !explicit) return resolveLanguage(snapshot.language ?? FALLBACK_LANGUAGE)
    const detection = explicit ? detectLanguage({ configured, candidates: [] }) : detectLanguage({ configured, candidates: this.languageCandidates() })
    const changed = !snapshot.languageInitialized || snapshot.language !== detection.language ||
      snapshot.languageSource !== detection.source || snapshot.languageRequested !== detection.requested ||
      snapshot.languageFallback !== detection.fallback
    if (!changed) return resolveLanguage(snapshot.language ?? FALLBACK_LANGUAGE)
    const at = nowIso(this.now)
    await this.store.update((state) => {
      state.language = detection.language
      state.languageInitialized = true
      state.languageSource = detection.source
      state.languageRequested = detection.requested
      state.languageFallback = detection.fallback
      state.languageDetectedAt = at
    })
    await this.audit.write('language_selected', { ...detection, firstRun: !snapshot.languageInitialized })
    this.log(`language=${detection.language} source=${detection.source} requested=${detection.requested ?? '(default)'}${detection.fallback ? ' fallback=english' : ''}`)
    return detection.language
  }

  async loadSessions() {
    const titles = await loadTitleIndex(this.codexHome)
    const files = await discoverCodexSessions(this.codexHome)
    return { titles, files }
  }

  async readSessionByIdOrFile(sessionId, transcriptPath, titles = new Map()) {
    let file = transcriptPath && existsSync(transcriptPath) ? transcriptPath : null
    if (!file) {
      const found = (await discoverCodexSessions(this.codexHome)).find((item) => item.id === sessionId)
      if (found) file = found.filePath
    }
    if (!file) return null
    try {
      return await readCodexSession(file, { id: sessionId, title: titles.get(sessionId) ?? '', maxChars: this.config.maxConversationChars })
    } catch (error) {
      await this.audit.write('session_read_failed', { sessionId, error: safeErrorMessage(error) })
      return null
    }
  }

  async trackSession(session, { legacy }) {
    return this.store.update((state) => {
      const existing = state.sessions[session.id]
      if (existing) {
        return {
          created: false,
          countedNow: false,
          proceed: existing.status === 'pending' || existing.status === 'failed',
          record: structuredClone(existing),
          newSinceSweep: state.newSinceSweep,
          totalNewConversations: state.totalNewConversations,
        }
      }
      const at = nowIso(this.now)
      state.sessions[session.id] = {
        status: 'pending',
        counted: !legacy,
        legacy: legacy === true,
        attempts: 0,
        firstSeenAt: at,
        updatedAt: at,
        title: session.title,
        cwd: session.cwd ?? '',
        filePath: session.filePath ?? '',
      }
      if (!legacy) {
        state.newSinceSweep += 1
        state.totalNewConversations += 1
      }
      return {
        created: true,
        countedNow: !legacy,
        proceed: true,
        record: structuredClone(state.sessions[session.id]),
        newSinceSweep: state.newSinceSweep,
        totalNewConversations: state.totalNewConversations,
      }
    })
  }

  findGroup(groups, ref) {
    const value = String(ref ?? '').trim()
    return groups.find((group) => String(group.id) === value) ?? groups.find((group) => sameGroupName(group.name, value)) ?? null
  }

  async applyDecision(session, language, decision, method, attempts) {
    let chosen = decision
    let finalMethod = method
    return this.store.update((state) => {
      const record = state.sessions[session.id]
      if (!record) throw new Error(`session not tracked: ${session.id}`)
      let group = null
      if (chosen.action === 'existing') {
        group = this.findGroup(state.groups, chosen.groupId)
        if (!group) {
          chosen = fallbackClassify({ title: session.title, digest: session.digest, groups: state.groups, language })
          finalMethod = 'heuristic'
        }
      }
      if (!group) {
        if (chosen.action !== 'new') chosen = fallbackClassify({ title: session.title, digest: session.digest, groups: state.groups, language })
        const name = normalizeGroupName(chosen.name)
        group = state.groups.find((entry) => sameGroupName(entry.name, name))
        if (!group) {
          const style = styleForTopic(chosen.topic)
          group = {
            id: `g-${randomBytes(6).toString('hex')}`,
            name,
            topic: chosen.topic,
            icon: style.icon,
            color: style.color,
            createdAt: nowIso(this.now),
            createdBy: 'auto',
          }
          state.groups.push(group)
          record.createdGroupName = name
        }
      }
      record.status = 'grouped'
      record.method = finalMethod
      record.groupId = group.id
      record.groupName = group.name
      record.attempts = attempts
      record.title = session.title
      record.cwd = session.cwd ?? record.cwd ?? ''
      record.filePath = session.filePath ?? record.filePath ?? ''
      record.transcriptPath = session.filePath ?? record.transcriptPath ?? ''
      record.updatedAt = nowIso(this.now)
      delete record.error
      return { groupId: group.id, groupName: group.name, method: finalMethod }
    })
  }

  async classifyTracked(session, { attempts, legacy }) {
    const language = await this.ensureLanguage()
    const snapshot = this.store.snapshot()
    let decision
    let method = 'llm'
    let modelError = null
    try {
      decision = await this.classify({
        groups: structuredClone(snapshot.groups),
        title: session.title,
        digest: session.digest,
        language,
        model: session.model ?? '',
        config: this.config,
        log: (message) => this.log(message),
      })
    } catch (error) {
      modelError = safeErrorMessage(error)
      await this.audit.write('classifier_fallback', { sessionId: session.id, error: modelError })
      decision = fallbackClassify({ title: session.title, digest: session.digest, groups: snapshot.groups, language })
      method = 'heuristic'
    }
    try {
      const applied = await this.applyDecision(session, language, decision, method, attempts)
      await this.audit.write('session_grouped', {
        sessionId: session.id,
        groupId: applied.groupId,
        groupName: applied.groupName,
        method: applied.method,
        attempts,
        counted: !legacy,
        usedFallback: modelError !== null,
      })
      return { ok: true, ...applied, modelError }
    } catch (error) {
      const message = safeErrorMessage(error)
      await this.store.update((state) => {
        const record = state.sessions[session.id]
        if (!record) return
        record.status = 'failed'
        record.attempts = attempts
        record.updatedAt = nowIso(this.now)
        record.error = message
      })
      await this.audit.write('session_group_failed', { sessionId: session.id, error: message })
      return { ok: false, error: message }
    }
  }

  /** Must be called while holding the worker lock. */
  async classifyExisting(session, { legacy, reason, titleIndex = new Map() }) {
    const tracked = await this.trackSession(session, { legacy })
    if (!tracked.proceed) return { ok: true, skipped: true }
    const attempts = (tracked.record.attempts ?? 0) + 1
    await this.store.update((state) => {
      const record = state.sessions[session.id]
      if (!record) return
      record.status = 'pending'
      record.attempts = attempts
      record.title = session.title
      record.updatedAt = nowIso(this.now)
      delete record.error
    })
    if (tracked.created && tracked.countedNow) {
      await this.audit.write('new_conversation_counted', {
        sessionId: session.id,
        newSinceSweep: tracked.newSinceSweep,
        totalNewConversations: tracked.totalNewConversations,
      })
    }
    const result = await this.classifyTracked(session, { attempts, legacy: tracked.record.legacy === true })
    if (!result.ok) this.log(`session ${session.id} classification deferred: ${result.error}`)
    return result
  }

  /** Must be called while holding the worker lock. */
  async backfill(reason, { recordSweep = true } = {}) {
    const startedAt = nowIso(this.now)
    await this.audit.write('sweep_started', { reason })
    const stats = { examined: 0, classified: 0, failed: 0, skipped: 0, createdGroups: 0, newCounted: 0, empty: 0 }
    const { titles, files } = await this.loadSessions()
    let count = 0
    for (const item of files) {
      const snapshot = this.store.snapshot()
      const existing = snapshot.sessions[item.id]
      if (existing && (existing.status === 'grouped' || existing.status === 'preserved')) {
        stats.skipped += 1
        continue
      }
      if (existing && existing.counted === true && existing.legacy === false && existing.status === 'failed' && existing.attempts >= 3) {
        stats.skipped += 1
        continue
      }
      const legacy = reason === 'install' || (existing?.legacy === true)
      if (!legacy && !existing && reason !== 'install') {
        // An untracked historical file seen during a later sweep is a newly counted conversation.
      }
      let session
      try {
        session = await readCodexSession(item.filePath, { id: item.id, title: titles.get(item.id) ?? '', maxChars: this.config.maxConversationChars })
      } catch (error) {
        stats.empty += 1
        await this.audit.write('session_read_failed', { sessionId: item.id, error: safeErrorMessage(error) })
        continue
      }
      if (!session) {
        stats.empty += 1
        continue
      }
      if (existing && existing.status === 'pending' && existing.counted === false && reason !== 'install') {
        // Previous install interrupted; count it as legacy, not as a new conversation.
      }
      const tracked = await this.trackSession({ ...session, id: item.id }, { legacy: legacy || existing?.legacy === true })
      if (!tracked.proceed) continue
      stats.examined += 1
      if (tracked.created && tracked.countedNow) stats.newCounted += 1
      const attempts = (tracked.record.attempts ?? 0) + 1
      await this.store.update((state) => {
        const record = state.sessions[item.id]
        record.status = 'pending'
        record.attempts = attempts
        record.title = session.title
        record.updatedAt = nowIso(this.now)
        delete record.error
      })
      if (tracked.created && tracked.countedNow) {
        await this.audit.write('new_conversation_counted', { sessionId: item.id, newSinceSweep: tracked.newSinceSweep, totalNewConversations: tracked.totalNewConversations })
      }
      const result = await this.classifyTracked({ ...session, id: item.id }, { attempts, legacy: tracked.record.legacy === true })
      if (result.ok) {
        stats.classified += 1
        if (tracked.created && result.groupName) stats.createdGroups += 0
      } else stats.failed += 1
      count += 1
      if (this.config.backfillLimit > 0 && count >= this.config.backfillLimit) break
    }
    if (recordSweep) {
      const at = nowIso(this.now)
      await this.store.update((state) => {
        state.newSinceSweep = 0
        state.sweepCount += 1
        state.lastSweep = { at, reason, startedAt, ...stats }
        state.lastSweepAt = at
        state.lastError = null
      })
    }
    await this.audit.write('sweep_complete', { reason, initial: reason === 'install', startedAt, ...stats })
    return stats
  }

  /**
   * Mirror local topic groups into Codex's native Thread Sections using the
   * official app-server protocol. Local state stays authoritative for
   * classification; native section assignments that differ from our last
   * synced value are treated as manual choices made in the Codex UI.
   */
  async syncNativeSections() {
    await this.ensureLoaded()
    if (this.config.nativeSections === false) return { ok: true, disabled: true }
    const initial = this.store.snapshot()
    if (!initial.groups.length && !Object.keys(initial.sessions).length) return { ok: true, noop: true }
    let client = null
    let phase = 'connect'
    try {
      client = this.nativeClientFactory ? await this.nativeClientFactory() : new CodexAppServerClient({
        env: { ...this.env, CODEX_HOME: this.codexHome },
        timeoutMs: Math.min(this.config.timeoutMs, 30000),
      })
      if (typeof client.connect === 'function') await client.connect()
      phase = 'list sections'
      const existing = [...await client.listSections()]
      const snapshot = this.store.snapshot()
      const claimed = new Set(snapshot.groups.map((group) => group.nativeSectionId).filter(Boolean))
      const mapping = new Map()
      let sectionsCreated = 0
      let sectionsUpdated = 0

      for (const group of snapshot.groups) {
        phase = `section ${group.name}`
        let section = group.nativeSectionId ? existing.find((item) => item.id === group.nativeSectionId) : null
        if (!section) {
          // Adopt an existing same-name user section (except the built-in
          // Pinned section) so reinstalling never creates duplicates.
          section = existing.find((item) => item.name === group.name && item.name !== 'Pinned' && !claimed.has(item.id)) ?? null
        }
        const appearance = nativeAppearance(group)
        if (!section) {
          section = await client.createSection(group.name, appearance)
          existing.push(section)
          sectionsCreated += 1
        } else if (section.name !== group.name || !sameAppearance(section.appearance, appearance)) {
          const updated = await client.updateSection(section.id, group.name, appearance)
          Object.assign(section, updated ?? { id: section.id, name: group.name, appearance })
          sectionsUpdated += 1
        }
        mapping.set(group.id, section.id)
        claimed.add(section.id)
      }
      const groupBySection = new Map()
      for (const group of snapshot.groups) groupBySection.set(mapping.get(group.id), group)

      phase = 'read native thread assignments'
      const ids = Object.keys(snapshot.sessions)
      const remoteThreads = new Map()
      if (ids.length && typeof client.listThreadsById === 'function') {
        for (const thread of await client.listThreadsById(ids)) remoteThreads.set(thread.id, thread)
      }
      const updates = new Map()
      let threadsMoved = 0
      let threadsCleared = 0
      let manualAdopted = 0
      let titlesPrefixed = 0
      let titlesRestored = 0
      const at = nowIso(this.now)

      // Codex Desktop currently renders custom Thread Sections only for an
      // authenticated account. On local/custom-provider profiles the native
      // sections are still persisted, but hidden by the UI. In auto mode add a
      // reversible group prefix to native thread titles so the grouping is
      // visible there too. Authenticated GPT/ChatGPT profiles keep clean titles
      // and see real native sections instead.
      let account = null
      try {
        if (typeof client.readAccount === 'function') account = (await client.readAccount())?.account ?? null
      } catch {
        account = null
      }
      const prefixTitles = this.config.titlePrefixes === true || (this.config.titlePrefixes === 'auto' && !account)

      const syncTitle = async (sessionId, record, remote) => {
        const remoteName = typeof remote?.name === 'string' ? remote.name : null
        const base = record.baseTitle ?? record.title ?? ''
        const group = record.groupId ? snapshot.groups.find((entry) => entry.id === record.groupId) : null
        let changed = false
        if (prefixTitles && record.status === 'grouped' && group && base && typeof client.setThreadName === 'function') {
          const desired = `【${group.name}】 ${base}`
          if (!record.titlePrefixApplied) {
            await client.setThreadName(sessionId, desired)
            record.baseTitle = base
            record.nativeTitle = desired
            record.titlePrefixApplied = true
            titlesPrefixed += 1
            changed = true
          } else if (record.nativeTitle !== desired) {
            if (remoteName !== null && remoteName !== record.nativeTitle) {
              // The user renamed the thread after our prefix; keep their title.
              record.baseTitle = remoteName
              record.titlePrefixApplied = false
              changed = true
            } else {
              await client.setThreadName(sessionId, desired)
              record.nativeTitle = desired
              titlesPrefixed += 1
              changed = true
            }
          }
        } else if (record.titlePrefixApplied) {
          if (base && typeof client.setThreadName === 'function' && (remoteName === null || remoteName === record.nativeTitle)) {
            await client.setThreadName(sessionId, base)
            titlesRestored += 1
          }
          record.titlePrefixApplied = false
          record.nativeTitle = base
          changed = true
        }
        return changed
      }

      for (const [sessionId, record] of Object.entries(snapshot.sessions)) {
        const hadNative = Object.prototype.hasOwnProperty.call(record, 'nativeSectionId')
        const remote = remoteThreads.get(sessionId)
        const remoteId = remote ? (remote.section?.id ?? null) : null
        if (hadNative && remote && remoteId !== record.nativeSectionId) {
          // Someone moved this thread with the native Codex UI since our last
          // sync. Adopt that choice instead of fighting it.
          const owner = remoteId ? groupBySection.get(remoteId) : null
          if (owner) {
            record.status = 'grouped'
            record.method = 'native-manual'
            record.groupId = owner.id
            record.groupName = owner.name
            delete record.error
          } else {
            record.status = 'preserved'
            record.method = 'native-manual'
            delete record.groupId
            delete record.groupName
            delete record.createdGroupName
          }
          record.nativeSectionId = remoteId
          record.updatedAt = at
          await syncTitle(sessionId, record, remote)
          updates.set(sessionId, structuredClone(record))
          manualAdopted += 1
          continue
        }
        if (record.method === 'native-manual') {
          if (await syncTitle(sessionId, record, remote)) updates.set(sessionId, structuredClone(record))
          continue
        }
        let target
        if (record.status === 'grouped' && record.groupId) {
          target = mapping.get(record.groupId)
          if (!target) continue
        } else if (record.status === 'preserved') {
          target = null
        } else continue
        let changed = false
        if (!(hadNative && record.nativeSectionId === target)) {
          phase = `move ${sessionId}`
          await client.moveThread(sessionId, target)
          record.nativeSectionId = target
          changed = true
          if (target === null) threadsCleared += 1
          else threadsMoved += 1
        }
        if (await syncTitle(sessionId, record, remote)) changed = true
        if (changed) updates.set(sessionId, structuredClone(record))
      }

      const summary = { ok: true, at, sections: mapping.size, sectionsCreated, sectionsUpdated, threadsMoved, threadsCleared, manualAdopted, authenticated: Boolean(account), titlePrefixes: prefixTitles, titlesPrefixed, titlesRestored }
      await this.store.update((state) => {
        for (const group of state.groups) if (mapping.has(group.id)) group.nativeSectionId = mapping.get(group.id)
        for (const [sessionId, record] of updates) if (state.sessions[sessionId]) state.sessions[sessionId] = record
        state.lastNativeSync = summary
      })
      await this.audit.write('native_sections_synced', summary)
      return summary
    } catch (error) {
      const message = `${phase}: ${safeErrorMessage(error, 400)}`
      await this.store.update((state) => {
        state.lastNativeSync = { ok: false, at: nowIso(this.now), error: message }
      }).catch(() => {})
      await this.audit.write('native_sync_failed', { error: message }).catch(() => {})
      this.log(`native sidebar sync failed: ${message}`)
      return { ok: false, error: message }
    } finally {
      if (client && typeof client.close === 'function') await client.close().catch(() => {})
    }
  }

  /** Must be called while holding the worker lock. */
  async processQueue() {
    await this.ensureLoaded()
    await this.ensureLanguage()
    const queueDir = path.join(this.config.stateDir, 'queue')
    await mkdir(queueDir, { recursive: true })
    let state = this.store.snapshot()
    if (!state.initialized) {
      const stats = await this.backfill('install', { recordSweep: false })
      const at = nowIso(this.now)
      await this.store.update((draft) => {
        draft.initialized = true
        draft.initializedAt = at
        draft.lastBackfillAt = at
        draft.newSinceSweep = 0
        draft.sweepCount = Math.max(1, draft.sweepCount)
        draft.lastSweep = { at, reason: 'install', ...stats }
        draft.lastSweepAt = at
        draft.lastError = null
      })
    }
    let names = []
    try {
      names = (await readdir(queueDir)).filter((name) => name.endsWith('.json')).sort()
    } catch {
      names = []
    }
    const titles = await loadTitleIndex(this.codexHome)
    for (const name of names) {
      const queueFile = path.join(queueDir, name)
      const payload = await safeJson(queueFile)
      if (!payload || typeof payload.session_id !== 'string') {
        await rm(queueFile, { force: true }).catch(() => {})
        continue
      }
      const sid = payload.session_id
      const current = this.store.snapshot().sessions[sid]
      if (current && (current.status === 'grouped' || current.status === 'preserved')) {
        await rm(queueFile, { force: true }).catch(() => {})
        continue
      }
      const session = await this.readSessionByIdOrFile(sid, payload.transcript_path, titles)
      if (!session) {
        await rm(queueFile, { force: true }).catch(() => {})
        continue
      }
      if (payload.model && !session.model) session.model = payload.model
      const tracked = await this.trackSession(session, { legacy: false })
      if (tracked.created && tracked.countedNow) {
        await this.audit.write('new_conversation_counted', {
          sessionId: sid,
          newSinceSweep: tracked.newSinceSweep,
          totalNewConversations: tracked.totalNewConversations,
        })
      }
      if (tracked.proceed) {
        const attempts = (tracked.record.attempts ?? 0) + 1
        await this.store.update((draft) => {
          const record = draft.sessions[sid]
          record.status = 'pending'
          record.attempts = attempts
          record.updatedAt = nowIso(this.now)
          record.title = session.title
          record.transcriptPath = session.filePath ?? payload.transcript_path ?? ''
        })
        await this.classifyTracked(session, { attempts, legacy: false })
      }
      await rm(queueFile, { force: true }).catch(() => {})
    }
    state = this.store.snapshot()
    if (state.newSinceSweep >= this.config.sweepEvery) {
      const stats = await this.backfill('every-15', { recordSweep: true })
      await this.audit.write('periodic_sweep_complete', stats)
    }
    await this.syncNativeSections()
  }

  async runWorker() {
    return withLock(this.config.stateDir, async () => {
      try {
        await this.processQueue()
        return { ok: true }
      } catch (error) {
        const message = safeErrorMessage(error)
        this.log(`worker failed: ${message}`)
        await this.ensureLoaded().catch(() => {})
        await this.store.update((state) => { state.lastError = message }).catch(() => {})
        await this.audit.write('worker_failed', { error: message }).catch(() => {})
        return { ok: false, error: message }
      }
    }, { waitMs: 300000, staleMs: 600000 })
  }

  async getStatus() {
    await this.ensureLoaded()
    const language = await this.ensureLanguage()
    const state = this.store.snapshot()
    const records = Object.values(state.sessions ?? {})
    const stats = {
      tracked: records.length,
      grouped: records.filter((entry) => entry.status === 'grouped').length,
      preserved: records.filter((entry) => entry.status === 'preserved').length,
      failed: records.filter((entry) => entry.status === 'failed').length,
      pending: records.filter((entry) => entry.status === 'pending').length,
      total: state.totalNewConversations,
      remaining: Math.max(0, this.config.sweepEvery - state.newSinceSweep),
      sweeps: state.sweepCount,
      initialized: state.initialized === true,
      initializedLabel: INITIALIZED_LABELS,
      uninitializedLabel: UNINITIALIZED_LABELS,
    }
    return {
      ok: true,
      language,
      languageLabel: LANGUAGE_LABELS[language],
      languageSource: state.languageSource,
      languageRequested: state.languageRequested,
      languageFallback: state.languageFallback === true,
      supportedLanguages: [...SUPPORTED_LANGUAGES],
      fallbackLanguage: FALLBACK_LANGUAGE,
      summary: formatStatusSummary(language, stats),
      nativeSync: state.lastNativeSync ?? null,
      groups: state.groups.map((group) => ({ ...group, count: records.filter((entry) => entry.groupId === group.id).length })),
      status: {
        initialized: stats.initialized,
        newSinceSweep: state.newSinceSweep,
        remainingUntilSweep: stats.remaining,
        totalNewConversations: stats.total,
        sweepCount: state.sweepCount,
        tracked: stats.tracked,
        grouped: stats.grouped,
        preserved: stats.preserved,
        failed: stats.failed,
        pending: stats.pending,
        lastError: state.lastError ?? null,
      },
    }
  }

  async findSessionRef(ref) {
    const value = String(ref ?? '').trim().toLowerCase()
    if (!value) return null
    const state = this.store.snapshot()
    const ids = new Set(Object.keys(state.sessions))
    for (const item of await discoverCodexSessions(this.codexHome)) if (item.id) ids.add(item.id)
    const exact = [...ids].find((id) => id.toLowerCase() === value)
    if (exact) return { id: exact, filePath: state.sessions[exact]?.transcriptPath ?? state.sessions[exact]?.filePath ?? null }
    const matches = [...ids].filter((id) => id.toLowerCase().startsWith(value))
    if (matches.length !== 1) return matches.length > 1 ? { ambiguous: matches } : null
    const id = matches[0]
    const file = (await discoverCodexSessions(this.codexHome)).find((item) => item.id === id)
    return { id, filePath: file?.filePath ?? state.sessions[id]?.transcriptPath ?? state.sessions[id]?.filePath ?? null }
  }

  async moveSession(sessionRef, groupRef, { method = 'manual' } = {}) {
    return withLock(this.config.stateDir, async () => {
      await this.ensureLoaded()
      const ref = await this.findSessionRef(sessionRef)
      if (!ref || ref.ambiguous) throw new Error(ref?.ambiguous ? 'Session prefix is ambiguous' : 'Session not found')
      const language = await this.ensureLanguage()
      const titles = await loadTitleIndex(this.codexHome)
      let digest = null
      let title = this.store.snapshot().sessions[ref.id]?.title ?? titles.get(ref.id) ?? ''
      let cwd = ''
      let filePath = ref.filePath
      if (!title || !this.store.snapshot().sessions[ref.id]) {
        const session = await this.readSessionByIdOrFile(ref.id, ref.filePath, titles)
        if (session) {
          title = session.title
          digest = session.digest
          cwd = session.cwd
          filePath = session.filePath
        }
      }
      const result = await this.store.update((state) => {
        let group = this.findGroup(state.groups, groupRef)
        let created = false
        if (!group) {
          const name = normalizeGroupName(groupRef)
          if (!name) throw new Error('Group name is empty')
          group = { id: `g-${randomBytes(6).toString('hex')}`, name, topic: 'general', icon: 'folder', color: 'blue', createdAt: nowIso(this.now), createdBy: 'user' }
          state.groups.push(group)
          created = true
        }
        const at = nowIso(this.now)
        const previous = state.sessions[ref.id]
        state.sessions[ref.id] = {
          ...(previous ?? { firstSeenAt: at, counted: false, legacy: true, attempts: 0 }),
          status: 'grouped',
          method,
          title: title || previous?.title || ref.id,
          cwd: cwd || previous?.cwd || '',
          filePath: filePath || previous?.filePath || '',
          transcriptPath: filePath || previous?.transcriptPath || '',
          groupId: group.id,
          groupName: group.name,
          updatedAt: at,
        }
        delete state.sessions[ref.id].error
        return { ok: true, sessionId: ref.id, groupId: group.id, groupName: group.name, createdGroup: created, language }
      })
      await this.syncNativeSections()
      return result
    })
  }

  async ungroupSession(sessionRef) {
    return withLock(this.config.stateDir, async () => {
      await this.ensureLoaded()
      const ref = await this.findSessionRef(sessionRef)
      if (!ref || ref.ambiguous) throw new Error(ref?.ambiguous ? 'Session prefix is ambiguous' : 'Session not found')
      const result = await this.store.update((state) => {
        const at = nowIso(this.now)
        const record = state.sessions[ref.id]
        if (!record) throw new Error('Session is not tracked yet')
        record.status = 'preserved'
        record.method = 'manual-ungroup'
        delete record.groupId
        delete record.groupName
        delete record.createdGroupName
        record.updatedAt = at
        return { ok: true, sessionId: ref.id }
      })
      await this.syncNativeSections()
      return result
    })
  }

  async createGroup(name) {
    return withLock(this.config.stateDir, async () => {
      await this.ensureLoaded()
      const clean = normalizeGroupName(name)
      if (!clean) throw new Error('Group name is empty')
      const result = await this.store.update((state) => {
        let existing = state.groups.find((group) => sameGroupName(group.name, clean))
        if (existing) return { ok: true, group: existing, existing: true }
        const group = { id: `g-${randomBytes(6).toString('hex')}`, name: clean, topic: 'general', icon: 'folder', color: 'blue', createdAt: nowIso(this.now), createdBy: 'user' }
        state.groups.push(group)
        return { ok: true, group, existing: false }
      })
      await this.syncNativeSections()
      return result
    })
  }

  async renameGroup(groupRef, newName) {
    return withLock(this.config.stateDir, async () => {
      await this.ensureLoaded()
      const clean = normalizeGroupName(newName)
      if (!clean) throw new Error('Group name is empty')
      const result = await this.store.update((state) => {
        const group = this.findGroup(state.groups, groupRef)
        if (!group) throw new Error('Group not found')
        group.name = clean
        group.updatedAt = nowIso(this.now)
        for (const record of Object.values(state.sessions)) if (record.groupId === group.id) record.groupName = clean
        return { ok: true, group }
      })
      await this.syncNativeSections()
      return result
    })
  }

  async listSessions() {
    await this.ensureLoaded()
    const state = this.store.snapshot()
    return Object.entries(state.sessions).map(([id, record]) => ({ id, ...record }))
  }
}

function nativeAppearance(group) {
  return { icon: typeof group.icon === 'string' && group.icon ? group.icon : 'folder', color: typeof group.color === 'string' && group.color ? group.color : 'blue' }
}

function sameAppearance(left, right) {
  return Boolean(left && right && left.icon === right.icon && left.color === right.color)
}

function environmentCandidates() {
  // Kept as a named function so tests can monkey-patch languageCandidates cleanly.
  const env = process.env
  const intl = Intl.DateTimeFormat().resolvedOptions().locale
  return [
    ['DSH_LOCALE', env.DSH_LOCALE], ['DSH_LANGUAGE', env.DSH_LANGUAGE], ['CODEX_LOCALE', env.CODEX_LOCALE],
    ['LC_ALL', env.LC_ALL], ['LC_MESSAGES', env.LC_MESSAGES], ['LANG', env.LANG], ['LANGUAGE', env.LANGUAGE?.split(':')[0]],
  ].filter(([, value]) => typeof value === 'string' && value.trim()).map(([name, value]) => ({ source: `env:${name}`, value }))
    .concat(intl ? [{ source: 'system:Intl', value: intl }] : [])
}
