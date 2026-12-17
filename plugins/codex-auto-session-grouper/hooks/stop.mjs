#!/usr/bin/env node
/**
 * Codex Stop hook: quick, fail-open queueing.
 * The expensive classification runs in a detached worker so the UI is never blocked.
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeConfig } from '../src/config.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WORKER = path.join(__dirname, 'worker.mjs')

async function readStdin() {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks).toString('utf8')
}

async function main() {
  if (process.env.CODEX_AUTO_GROUPER_CHILD === '1' || process.env.CODEX_AUTO_GROUPER_WORKER === '1') return
  let payload
  try {
    payload = JSON.parse(await readStdin())
  } catch {
    return
  }
  const sessionId = typeof payload?.session_id === 'string' ? payload.session_id.trim() : ''
  if (!sessionId) return
  const stateDir = process.env.CODEX_AUTO_GROUPER_DATA_DIR
    ? path.resolve(process.env.CODEX_AUTO_GROUPER_DATA_DIR)
    : normalizeConfig({}).stateDir
  const statePath = path.join(stateDir, 'state.json')
  try {
    const state = JSON.parse(await readFile(statePath, 'utf8'))
    const record = state?.sessions?.[sessionId]
    if (record && (record.status === 'grouped' || record.status === 'preserved')) return
    if (record && record.status === 'failed' && (record.attempts ?? 0) >= 3) return
  } catch {
    /* first activation: no state yet */
  }
  const queueDir = path.join(stateDir, 'queue')
  await mkdir(queueDir, { recursive: true })
  const safeId = sessionId.replace(/[^a-zA-Z0-9._-]/g, '_')
  const queueFile = path.join(queueDir, `${safeId}.json`)
  try {
    await writeFile(queueFile, JSON.stringify({
      session_id: sessionId,
      transcript_path: payload.transcript_path ?? null,
      cwd: payload.cwd ?? '',
      model: payload.model ?? '',
      hook_event_name: payload.hook_event_name ?? 'Stop',
      queued_at: new Date().toISOString(),
    }), { encoding: 'utf8', flag: 'wx' })
  } catch (error) {
    if (error?.code === 'EEXIST') return
    throw error
  }
  const child = spawn(process.execPath, [WORKER, '--worker'], {
    cwd: path.dirname(WORKER),
    env: {
      ...process.env,
      CODEX_AUTO_GROUPER_WORKER: '1',
      CODEX_AUTO_GROUPER_DATA_DIR: stateDir,
      CODEX_AUTO_GROUPER_QUEUE_FILE: queueFile,
    },
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  })
  child.unref()
}

main().then(() => process.exit(0)).catch(() => process.exit(0))
