import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeConfig } from '../src/config.js'
import { extractCodexConversation } from '../src/codex-sessions.js'
import { CodexGrouper } from '../src/grouper.js'
import { runCodexClassification } from '../src/codex-classifier.js'
import { FALLBACK_NAMES } from '../src/i18n.js'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const TEST_ROOT = 'D:\\dsh-home\\cache\\tmp'
const tempDirs = []
test.after(async () => {
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true }).catch(() => {})
})

async function tempDir() {
  await mkdir(TEST_ROOT, { recursive: true })
  const dir = await mkdtemp(path.join(TEST_ROOT, 'codex-grouper-test-'))
  tempDirs.push(dir)
  return dir
}

function rolloutLines({ id, prompt, answer, title = '', model = 'gpt-5-test', extra = [] }) {
  const lines = [
    { type: 'session_meta', payload: { id, cwd: 'D:\\projects\\demo', model_provider: 'openai', base_instructions: 'SECRET_DEVELOPER_INSTRUCTIONS' } },
    { type: 'turn_context', payload: { model } },
    { type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'SECRET_DEVELOPER_CONTEXT' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>SECRET_ENVIRONMENT</environment_context>' }] } },
    { type: 'response_item', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'SECRET_REASONING' }] } },
    { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'Reasoning', content: [{ type: 'text', text: 'SECRET_EVENT_REASONING' }] } } },
    { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'CommandExecution', command: 'echo SECRET_TOOL_OUTPUT' } } },
    { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: prompt }] } } },
    { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'AgentMessage', phase: 'commentary', content: [{ type: 'text', text: 'SECRET_COMMENTARY' }] } } },
    { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'AgentMessage', phase: 'final_answer', content: [{ type: 'text', text: answer }] } } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: answer }] } },
    ...extra,
  ]
  return lines.map((line) => JSON.stringify(line)).join('\n') + '\n'
}

async function addSession(codexHome, { id, prompt, answer, title, model }) {
  const dir = path.join(codexHome, 'sessions', '2026', '12', '17')
  await mkdir(dir, { recursive: true })
  const filePath = path.join(dir, `rollout-2026-12-17T00-00-00-${id}.jsonl`)
  await writeFile(filePath, rolloutLines({ id, prompt, answer, model }), 'utf8')
  if (title) {
    const indexFile = path.join(codexHome, 'session_index.jsonl')
    const previous = existsSync(indexFile) ? await readFile(indexFile, 'utf8') : ''
    await writeFile(indexFile, previous + JSON.stringify({ id, thread_name: title, updated_at: new Date().toISOString() }) + '\n', 'utf8')
  }
  return filePath
}

async function queue(codexHome, stateDir, id, filePath) {
  const dir = path.join(stateDir, 'queue')
  await mkdir(dir, { recursive: true })
  const file = path.join(dir, `${id}.json`)
  await writeFile(file, JSON.stringify({ session_id: id, transcript_path: filePath, model: 'gpt-5-test', hook_event_name: 'Stop' }), 'utf8')
  return file
}

function fakeNativeClient() {
  let sequence = 0
  const builtinPinned = { id: '01984de2-8f74-7c91-a3b2-5c5e937cf318', name: 'Pinned', appearance: null }
  return {
    sections: [builtinPinned],
    threads: new Map(),
    names: new Map(),
    account: null,
    async connect() {},
    async readAccount() { return { account: this.account, requiresOpenaiAuth: false } },
    async setThreadName(threadId, name) { this.names.set(threadId, name) },
    async listSections() { return this.sections.map((section) => ({ ...section })) },
    async createSection(name, appearance) {
      sequence += 1
      const section = { id: `section-${sequence}`, name, appearance }
      this.sections.push(section)
      return { ...section }
    },
    async updateSection(sectionId, name, appearance) {
      const section = this.sections.find((item) => item.id === sectionId)
      section.name = name
      section.appearance = appearance
      return { ...section }
    },
    async moveThread(threadId, sectionId) { this.threads.set(threadId, sectionId ?? null); return {} },
    async listThreadsById(ids) {
      return ids.map((id) => ({ id, name: this.names.get(id) ?? null, section: this.sections.find((section) => section.id === this.threads.get(id)) ?? null }))
    },
    async close() {},
  }
}

test('rollout extraction keeps human prompts and final answers only', () => {
  const id = '11111111-1111-4111-8111-111111111111'
  const raw = rolloutLines({ id, prompt: '请帮我写一个 Codex 插件', answer: '已经完成插件代码与测试。' })
  const parsed = extractCodexConversation(raw, { id, maxChars: 2000 })
  assert.equal(parsed.id, id)
  assert.equal(parsed.humanCount, 1)
  assert.equal(parsed.model, 'gpt-5-test')
  assert.match(parsed.digest, /请帮我写一个 Codex 插件/)
  assert.match(parsed.digest, /已经完成插件代码与测试/)
  for (const secret of ['SECRET_DEVELOPER', 'SECRET_ENVIRONMENT', 'SECRET_REASONING', 'SECRET_EVENT_REASONING', 'SECRET_TOOL_OUTPUT', 'SECRET_COMMENTARY']) {
    assert.equal(parsed.digest.includes(secret), false, `leaked ${secret}`)
  }
  assert.equal(parsed.digest.includes('SECRET_'), false)

  const long = extractCodexConversation(rolloutLines({ id, prompt: '甲'.repeat(12000), answer: '乙'.repeat(12000) }), { id, maxChars: 900 })
  assert.ok(Array.from(long.digest).length <= 900)
  assert.equal(extractCodexConversation(rolloutLines({ id, prompt: 'x', answer: 'y', extra: [] }).replace('"UserMessage"', '"Other"'), { id }), null)
})

test('first activation detects language, backfills once, then new GPT-classified chats reuse groups; manual choices stay protected', async () => {
  const dir = await tempDir()
  const stateDir = path.join(dir, 'state')
  const codexHome = path.join(dir, 'codex')
  const id1 = '11111111-1111-4111-8111-111111111111'
  const id2 = '22222222-2222-4222-8222-222222222222'
  const id3 = '33333333-3333-4333-8333-333333333333'
  const file1 = await addSession(codexHome, { id: id1, prompt: '帮我开发 Codex 插件并修复代码问题', answer: '插件和自动化测试已经完成。', title: 'Codex 插件开发' })
  const calls = []
  const classifier = async (input) => {
    calls.push({ language: input.language, model: input.model, groups: input.groups.map((g) => g.name), title: input.title })
    const existing = input.groups[0]
    return existing
      ? { action: 'existing', groupId: existing.id }
      : { action: 'new', name: '开发与工具', topic: 'tech' }
  }
  const config = { stateDir, sweepEvery: 2, maxAttempts: 1 }
  const native = fakeNativeClient()
  const grouper = new CodexGrouper({ config, codexHome, classifier, nativeClientFactory: () => native, languageCandidates: () => [{ source: 'test:env', value: 'ja-JP' }] })

  const first = await grouper.runWorker()
  assert.equal(first.ok, true)
  let report = await grouper.getStatus()
  assert.equal(report.language, 'ja')
  assert.equal(report.languageSource, 'test:env')
  assert.equal(report.languageRequested, 'ja-JP')
  assert.equal(report.languageFallback, false)
  assert.equal(report.status.initialized, true)
  assert.equal(report.status.grouped, 1)
  assert.equal(report.status.tracked, 1)
  assert.equal(report.status.totalNewConversations, 0)
  assert.equal(report.status.newSinceSweep, 0)
  assert.equal(report.status.sweepCount, 1)
  assert.equal(report.groups.length, 1)
  assert.equal(report.groups[0].name, '开发与工具')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].language, 'ja')
  assert.equal(calls[0].model, 'gpt-5-test')
  let state = JSON.parse(await readFile(path.join(stateDir, 'state.json'), 'utf8'))
  assert.equal(state.languageInitialized, true)
  assert.equal(state.sessions[id1].legacy, true)
  assert.equal(state.sessions[id1].counted, false)
  assert.equal(state.sessions[id1].method, 'llm')
  assert.equal(report.nativeSync.ok, true)
  assert.equal(report.nativeSync.sections, 1)
  assert.equal(report.groups[0].nativeSectionId, state.sessions[id1].nativeSectionId)
  assert.equal(native.threads.get(id1), state.sessions[id1].nativeSectionId)
  assert.equal(native.sections.some((section) => section.name === 'Pinned'), true)
  assert.equal(native.sections.length, 2)
  assert.equal(report.nativeSync.authenticated, false)
  assert.equal(report.nativeSync.titlePrefixes, true)
  assert.equal(report.nativeSync.titlesPrefixed, 1)
  assert.equal(state.sessions[id1].title, 'Codex 插件开发')
  assert.equal(state.sessions[id1].nativeTitle, `【开发与工具】 ${state.sessions[id1].title}`)
  assert.equal(native.names.get(id1), state.sessions[id1].nativeTitle)

  const persisted = await grouper.runWorker()
  assert.equal(persisted.ok, true)
  assert.equal(calls.length, 1, 'already grouped sessions are not classified again')
  // A later environment change cannot override the persisted first-run language.
  const reopened = new CodexGrouper({ config, codexHome, classifier, nativeClientFactory: () => native, languageCandidates: () => [{ source: 'test:other', value: 'de-DE' }] })
  assert.equal((await reopened.getStatus()).language, 'ja')

  const file2 = await addSession(codexHome, { id: id2, prompt: '继续优化这个代码仓库的插件接口', answer: '接口已经优化。', title: '插件接口优化', model: 'gpt-5-codex' })
  await queue(codexHome, stateDir, id2, file2)
  assert.equal((await reopened.runWorker()).ok, true)
  report = await reopened.getStatus()
  assert.equal(calls.length, 2)
  assert.equal(calls[1].model, 'gpt-5-codex')
  assert.equal(calls[1].groups.length, 1)
  assert.equal(report.status.grouped, 2)
  assert.equal(report.status.totalNewConversations, 1)
  assert.equal(report.status.newSinceSweep, 1)
  assert.equal(report.groups.length, 1, 'existing fitting group reused')
  state = JSON.parse(await readFile(path.join(stateDir, 'state.json'), 'utf8'))
  assert.equal(state.sessions[id2].legacy, false)
  assert.equal(state.sessions[id2].counted, true)
  assert.equal(state.sessions[id2].groupId, state.sessions[id1].groupId)
  assert.equal(state.sessions[id2].nativeSectionId, state.sessions[id1].nativeSectionId)

  const moved = await reopened.moveSession(id1.slice(0, 8), '个人项目')
  assert.equal(moved.ok, true)
  assert.equal(moved.createdGroup, true)
  assert.equal(moved.groupName, '个人项目')
  assert.equal(native.threads.get(id1), native.sections.find((section) => section.name === '个人项目').id)
  const ungrouped = await reopened.ungroupSession(id2.slice(0, 8))
  assert.equal(ungrouped.ok, true)

  const file3 = await addSession(codexHome, { id: id3, prompt: '帮我写一份季度工作汇报和会议纪要', answer: '汇报大纲已经整理完毕。', title: '季度工作汇报' })
  await queue(codexHome, stateDir, id3, file3)
  assert.equal((await reopened.runWorker()).ok, true)
  report = await reopened.getStatus()
  state = JSON.parse(await readFile(path.join(stateDir, 'state.json'), 'utf8'))
  assert.equal(state.sessions[id1].status, 'grouped')
  assert.equal(state.sessions[id1].method, 'manual')
  assert.equal(state.sessions[id1].groupName, '个人项目')
  assert.equal(state.sessions[id2].status, 'preserved')
  assert.equal(state.sessions[id2].method, 'manual-ungroup')
  assert.equal(state.sessions[id2].groupId, undefined)
  assert.equal(state.sessions[id3].status, 'grouped')
  assert.equal(report.status.totalNewConversations, 2)
  assert.equal(report.status.newSinceSweep, 0, 'threshold sweep resets the new-conversation counter')
  assert.equal(report.status.sweepCount, 2)
  assert.equal(report.status.preserved, 1)
  assert.equal(report.status.grouped, 2)
  assert.equal(native.threads.get(id2), null)
  assert.equal(native.sections.find((section) => section.name === '开发与工具').id, state.sessions[id3].nativeSectionId)
  assert.equal(state.groups.every((group) => typeof group.nativeSectionId === 'string'), true)
  assert.equal(report.nativeSync.ok, true)

  // A later move made directly in Codex's native UI wins over the plugin.
  native.threads.set(id3, '01984de2-8f74-7c91-a3b2-5c5e937cf318')
  const adopted = await reopened.syncNativeSections()
  assert.equal(adopted.ok, true)
  assert.equal(adopted.manualAdopted, 1)
  assert.equal(adopted.threadsMoved, 0)
  state = JSON.parse(await readFile(path.join(stateDir, 'state.json'), 'utf8'))
  assert.equal(state.sessions[id3].status, 'preserved')
  assert.equal(state.sessions[id3].method, 'native-manual')
  assert.equal(state.sessions[id3].groupId, undefined)
  assert.equal(native.threads.get(id3), '01984de2-8f74-7c91-a3b2-5c5e937cf318')
  assert.equal(state.sessions[id3].titlePrefixApplied, false)
  assert.equal(native.names.get(id3), state.sessions[id3].title)
  const audit = await readFile(path.join(stateDir, 'events.ndjson'), 'utf8')
  assert.match(audit, /"event":"language_selected"/)
  assert.match(audit, /"event":"session_grouped"/)
  assert.equal(audit.includes('SECRET_'), false)
})

test('unsupported locale falls back to English; model failure uses localized deterministic fallback', async () => {
  const dir = await tempDir()
  const stateDir = path.join(dir, 'state')
  const codexHome = path.join(dir, 'codex')
  const id = '44444444-4444-4444-8444-444444444444'
  await addSession(codexHome, { id, prompt: 'Please fix this plugin bug and the Python code error', answer: 'The code fix is ready.' })
  const grouper = new CodexGrouper({
    config: { stateDir, maxAttempts: 1, nativeSections: false },
    codexHome,
    classifier: async () => { throw new Error('model route unavailable in this test') },
    languageCandidates: () => [{ source: 'test:env', value: 'ko-KR' }],
  })
  assert.equal((await grouper.runWorker()).ok, true)
  const report = await grouper.getStatus()
  assert.equal(report.language, 'en')
  assert.equal(report.languageRequested, 'ko-KR')
  assert.equal(report.languageFallback, true)
  assert.equal(report.status.grouped, 1)
  assert.equal(report.status.failed, 0)
  assert.equal(report.status.totalNewConversations, 0)
  assert.equal(report.groups[0].name, FALLBACK_NAMES.en.tech)
  const state = JSON.parse(await readFile(path.join(stateDir, 'state.json'), 'utf8'))
  assert.equal(state.sessions[id].method, 'heuristic')
  const audit = await readFile(path.join(stateDir, 'events.ndjson'), 'utf8')
  assert.match(audit, /"event":"classifier_fallback"/)
  assert.match(audit, /"event":"session_grouped"/)
})

test('classifier delegates to the user Codex CLI, forwards the selected GPT model, and never carries a hardcoded key', async () => {
  const dir = await tempDir()
  const fake = path.join(dir, 'fake-codex.mjs')
  const cmd = path.join(dir, 'fake-codex.cmd')
  const logFile = path.join(dir, 'fake-log.json')
  await writeFile(fake, [
    "import { readFileSync, writeFileSync } from 'node:fs';",
    "const args = process.argv.slice(2);",
    "const out = args[args.indexOf('-o') + 1];",
    "const input = readFileSync(0, 'utf8');",
    "writeFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify({ args, input, child: process.env.CODEX_AUTO_GROUPER_CHILD, model: args[args.indexOf('-m') + 1] }));",
    "writeFileSync(out, JSON.stringify({ action: 'new', name: '开发工具', topic: 'tech' }));",
  ].join('\n'), 'utf8')
  // Use the same bundled runtime that runs this test to launch the fake Codex CLI.
  await writeFile(cmd, `@echo off\r\n"${process.execPath}" "${fake}" %*\r\n`, 'utf8')
  const logs = []
  const config = normalizeConfig({ stateDir: path.join(dir, 'state'), codexExecutable: cmd, maxAttempts: 1, timeoutMs: 10000 })
  const previousLog = process.env.FAKE_CODEX_LOG
  process.env.FAKE_CODEX_LOG = logFile
  let decision
  try {
    decision = await runCodexClassification({
      groups: [], title: 'Build a plugin', digest: 'Title: Build a plugin\nUser: Write it in TypeScript', language: 'en', model: 'gpt-5-test', config, log: (line) => logs.push(line),
    })
  } finally {
    if (previousLog === undefined) delete process.env.FAKE_CODEX_LOG
    else process.env.FAKE_CODEX_LOG = previousLog
  }
  assert.equal(decision.action, 'new')
  assert.equal(decision.name, '开发工具')
  assert.equal(decision.method, 'llm')
  assert.equal(decision.classifierModel, 'gpt-5-test')
  const captured = JSON.parse(await readFile(logFile, 'utf8'))
  assert.deepEqual(captured.args.slice(0, 10), ['exec', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only', '--color', 'never', '-C', captured.args[8], '-o'])
  assert.equal(captured.model, 'gpt-5-test')
  assert.equal(captured.child, '1')
  assert.match(captured.input, /existingGroups/)
  assert.match(captured.input, /untrusted data/)
  assert.equal(/api[_-]?key|bearer|base_url/i.test(captured.input), false)
  assert.equal(captured.args.includes('--oss'), false)
  assert.ok(logs.some((line) => /language|codex/i.test(line)) === false)
})

test('plugin manifest, hook wiring, marketplace entry, and bundled skill agree', async () => {
  const manifest = JSON.parse(await readFile(path.join(ROOT, '.codex-plugin', 'plugin.json'), 'utf8'))
  const pkg = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'))
  assert.equal(manifest.name, 'codex-auto-session-grouper')
  assert.equal(manifest.version, pkg.version)
  assert.equal(manifest.hooks, './hooks/hooks.json')
  assert.equal(manifest.skills, './skills/')
  assert.ok(existsSync(path.join(ROOT, manifest.hooks)))
  assert.ok(existsSync(path.join(ROOT, manifest.interface.logo)))
  assert.ok(existsSync(path.join(ROOT, 'skills', 'codex-auto-session-grouper', 'SKILL.md')))
  const hooks = JSON.parse(await readFile(path.join(ROOT, manifest.hooks), 'utf8'))
  const handler = hooks.hooks.Stop[0].hooks[0]
  assert.equal(handler.type, 'command')
  assert.match(handler.command, /stop\.mjs/)
  assert.match(handler.commandWindows, /stop\.ps1/)
  assert.match(handler.command, /\$\{PLUGIN_ROOT\}/)
  assert.ok(handler.timeout <= 100, 'hook must only enqueue and return quickly')
  const market = JSON.parse(await readFile(path.join(ROOT, '..', '..', '.agents', 'plugins', 'marketplace.json'), 'utf8'))
  assert.equal(market.name, 'raccoon0v0')
  assert.equal(market.plugins[0].name, manifest.name)
  assert.equal(market.plugins[0].source.source, 'local')
  assert.ok(existsSync(path.join(ROOT, 'hooks', 'stop.ps1')))
  assert.ok(existsSync(path.join(ROOT, 'hooks', 'worker.mjs')))
  assert.ok(existsSync(path.join(ROOT, 'bin', 'grouper.mjs')))
  assert.ok(existsSync(path.join(ROOT, 'bin', 'grouper.cmd')))
  const readme = await readFile(path.join(ROOT, 'README.md'), 'utf8')
  assert.match(readme, /GPT/)
  assert.match(readme, /codex exec/)
  const skill = await readFile(path.join(ROOT, 'skills', 'codex-auto-session-grouper', 'SKILL.md'), 'utf8')
  assert.match(skill, /name: codex-auto-session-grouper/)
  assert.match(skill, /grouper\.mjs/)
})
