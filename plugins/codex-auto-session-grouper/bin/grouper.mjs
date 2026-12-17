#!/usr/bin/env node
/** Local command-line view for Codex automatic session grouping. */
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { normalizeConfig } from '../src/config.js'
import { CodexGrouper } from '../src/grouper.js'
import { withLock } from '../src/lock.js'
import { LANGUAGE_LABELS, SUPPORTED_LANGUAGES, normalizeLanguageTag } from '../src/i18n.js'

const HELP = `codex-auto-session-grouper

Usage:
  grouper status [--json]              Localized status, language and groups
  grouper init                         First-run language detection + backfill + queued items
  grouper backfill                     Reconcile all ungrouped Codex sessions now
  grouper sync-native                  Create native Codex sidebar sections and mirror assignments
  grouper groups [--json]              List groups and conversation counts
  grouper sessions [--group NAME] [--json]
                                       List tracked sessions (id, title, group, status)
  grouper move <session-id-prefix> <group-name-or-id>
                                       Manually place a session (protected from auto moves)
  grouper ungroup <session-id-prefix>  Remove grouping and protect the manual choice
  grouper new <group-name>             Create an empty manual group
  grouper rename <group> <new-name>    Rename a group
  grouper classify <session-prefix>    Classify one session immediately using Codex
  grouper language [zh|en|fr|de|ja|auto]
                                       Show or change the persisted plugin language
  grouper help

Environment:
  CODEX_AUTO_GROUPER_DATA_DIR          Override state directory
  CODEX_HOME                           Codex profile root (sessions, config, auth)
  CODEX_CLI_PATH                       Codex CLI binary used for classification
`

async function loadConfig() {
  const env = process.env
  const stateDir = env.CODEX_AUTO_GROUPER_DATA_DIR ? path.resolve(env.CODEX_AUTO_GROUPER_DATA_DIR) : normalizeConfig({}).stateDir
  let fileConfig = {}
  try {
    fileConfig = JSON.parse(await readFile(path.join(stateDir, 'config.json'), 'utf8'))
  } catch {
    fileConfig = {}
  }
  return normalizeConfig({
    ...fileConfig,
    stateDir,
    ...(env.CODEX_AUTO_GROUPER_MODEL ? { model: env.CODEX_AUTO_GROUPER_MODEL } : {}),
    ...(env.CODEX_AUTO_GROUPER_TIMEOUT_MS ? { timeoutMs: Number(env.CODEX_AUTO_GROUPER_TIMEOUT_MS) } : {}),
  })
}

const args = process.argv.slice(2)
const json = args.includes('--json')
const clean = args.filter((arg) => arg !== '--json')
const command = clean[0] ?? 'status'
const rest = clean.slice(1)

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

function printGroups(groups) {
  if (!groups.length) {
    process.stdout.write('— no groups yet —\n')
    return
  }
  for (const group of groups) process.stdout.write(`${group.name}  (${group.count ?? 0})  [${group.id}]\n`)
}

const config = await loadConfig()
const grouper = new CodexGrouper({ config, env: process.env })

try {
  if (command === 'help' || command === '--help' || command === '-h') {
    process.stdout.write(HELP)
  } else if (command === 'status') {
    const report = await grouper.getStatus()
    if (json) printJson(report)
    else {
      process.stdout.write(`${report.summary}\n\n`)
      printGroups(report.groups)
      if (report.nativeSync) process.stdout.write(`Native sidebar sync: ${report.nativeSync.ok ? 'ok' : 'failed'}${report.nativeSync.sections ? ` · ${report.nativeSync.sections} sections` : ''}${report.nativeSync.error ? ` · ${report.nativeSync.error}` : ''}\n`)
    }
  } else if (command === 'init') {
    const result = await grouper.runWorker()
    if (!result.ok) throw new Error(result.error)
    const report = await grouper.getStatus()
    if (json) printJson(report)
    else {
      process.stdout.write(`${report.summary}\n\n`)
      printGroups(report.groups)
      if (report.nativeSync) process.stdout.write(`Native sidebar sync: ${report.nativeSync.ok ? 'ok' : 'failed'}${report.nativeSync.sections ? ` · ${report.nativeSync.sections} sections` : ''}${report.nativeSync.error ? ` · ${report.nativeSync.error}` : ''}\n`)
    }
  } else if (command === 'sync-native') {
    const result = await grouper.syncNativeSections()
    if (json) printJson(result)
    else if (result.ok === false) process.stderr.write(`Native sync failed: ${result.error}\n`)
    else process.stdout.write(`Native sidebar synced: ${result.sections ?? 0} sections; moved ${result.threadsMoved ?? 0}, cleared ${result.threadsCleared ?? 0}, created ${result.sectionsCreated ?? 0}.\n`)
    if (!result.ok) process.exitCode = 1
  } else if (command === 'backfill') {
    const before = await grouper.getStatus()
    const result = !before.status.initialized ? await grouper.runWorker() : await withLock(config.stateDir, async () => {
      await grouper.ensureLoaded()
      await grouper.ensureLanguage()
      const stats = await grouper.backfill('manual', { recordSweep: true })
      const native = await grouper.syncNativeSections()
      return { ok: true, stats, native }
    })
    if (json) printJson(result)
    else process.stdout.write(`Backfill complete: classified ${result.stats?.classified ?? 0}, failed ${result.stats?.failed ?? 0}.\n`)
  } else if (command === 'groups') {
    const report = await grouper.getStatus()
    if (json) printJson(report.groups)
    else printGroups(report.groups)
  } else if (command === 'sessions') {
    const gi = rest.indexOf('--group')
    const wanted = gi >= 0 ? rest[gi + 1] : null
    let sessions = await grouper.listSessions()
    if (wanted) sessions = sessions.filter((s) => s.groupName === wanted || s.groupId === wanted)
    if (json) printJson(sessions)
    else {
      for (const s of sessions) {
        const group = s.groupName || '(ungrouped)'
        process.stdout.write(`${s.id}  ${group}  ${s.status}  ${s.title ?? ''}\n`)
      }
      if (!sessions.length) process.stdout.write('— no matching tracked sessions —\n')
    }
  } else if (command === 'move') {
    if (rest.length < 2) throw new Error('Usage: grouper move <session-id-prefix> <group-name-or-id>')
    const result = await grouper.moveSession(rest[0], rest.slice(1).join(' '))
    if (json) printJson(result)
    else process.stdout.write(`Moved ${result.sessionId} → ${result.groupName} (${result.groupId}). Manual choices are protected.\n`)
  } else if (command === 'ungroup') {
    if (!rest[0]) throw new Error('Usage: grouper ungroup <session-id-prefix>')
    const result = await grouper.ungroupSession(rest[0])
    if (json) printJson(result)
    else process.stdout.write(`Ungrouped ${result.sessionId}; it will stay ungrouped unless you move it manually.\n`)
  } else if (command === 'new') {
    if (!rest.length) throw new Error('Usage: grouper new <group-name>')
    const result = await grouper.createGroup(rest.join(' '))
    if (json) printJson(result)
    else process.stdout.write(`${result.existing ? 'Group already exists' : 'Created group'}: ${result.group.name} [${result.group.id}]\n`)
  } else if (command === 'rename') {
    if (rest.length < 2) throw new Error('Usage: grouper rename <group> <new-name>')
    const result = await grouper.renameGroup(rest[0], rest.slice(1).join(' '))
    if (json) printJson(result)
    else process.stdout.write(`Renamed group to ${result.group.name}.\n`)
  } else if (command === 'classify') {
    if (!rest[0]) throw new Error('Usage: grouper classify <session-prefix>')
    const result = await withLock(config.stateDir, async () => {
      await grouper.ensureLoaded()
      await grouper.ensureLanguage()
      const ref = await grouper.findSessionRef(rest[0])
      if (!ref || ref.ambiguous) throw new Error(ref?.ambiguous ? 'Session prefix is ambiguous' : 'Session not found')
      const current = grouper.store.snapshot().sessions[ref.id]
      if (current && (current.status === 'grouped' || current.status === 'preserved')) return { ok: true, skipped: true, sessionId: ref.id }
      const session = await grouper.readSessionByIdOrFile(ref.id, ref.filePath)
      if (!session) throw new Error('No human message found in this session')
      return grouper.classifyExisting(session, { legacy: false, reason: 'manual' })
    })
    if (json) printJson(result)
    else process.stdout.write(result.skipped ? `Session is already handled.\n` : `Classified → ${result.groupName} (${result.method}).\n`)
    if (result.ok && !result.skipped) await grouper.syncNativeSections()
  } else if (command === 'language') {
    const requestedRaw = rest[0]
    if (!requestedRaw) {
      const report = await grouper.getStatus()
      if (json) printJson({ language: report.language, label: report.languageLabel, source: report.languageSource, supported: report.supportedLanguages })
      else process.stdout.write(`${report.languageLabel} (${report.language}) · source=${report.languageSource ?? 'unset'}\n`)
    } else {
      const lower = requestedRaw.toLowerCase()
      if (lower !== 'auto' && !normalizeLanguageTag(lower)) throw new Error(`Unsupported language. Use one of: ${SUPPORTED_LANGUAGES.join(', ')}`)
      await withLock(config.stateDir, async () => {
        await grouper.ensureLoaded()
        if (lower === 'auto') {
          await grouper.store.update((state) => {
            state.languageInitialized = false
            state.languageSource = null
          })
          const detected = await grouper.ensureLanguage()
          process.stdout.write(`Language: ${LANGUAGE_LABELS[detected]} (${detected})\n`)
        } else {
          const lang = normalizeLanguageTag(lower)
          await grouper.store.update((state) => {
            state.language = lang
            state.languageInitialized = true
            state.languageSource = 'cli'
            state.languageRequested = lower
            state.languageFallback = false
            state.languageDetectedAt = new Date().toISOString()
          })
          process.stdout.write(`Language: ${LANGUAGE_LABELS[lang]} (${lang})\n`)
        }
      })
    }
  } else {
    throw new Error(`Unknown command: ${command}\n\n${HELP}`)
  }
} catch (error) {
  process.stderr.write(`Error: ${error?.message ?? error}\n`)
  process.exitCode = 1
}
