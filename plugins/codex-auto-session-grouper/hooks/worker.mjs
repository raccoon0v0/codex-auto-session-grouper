#!/usr/bin/env node
/** Detached classification worker launched by the Codex Stop hook or CLI. */
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { normalizeConfig } from '../src/config.js'
import { CodexGrouper } from '../src/grouper.js'

async function main() {
  const stateDirFromEnv = process.env.CODEX_AUTO_GROUPER_DATA_DIR
    ? path.resolve(process.env.CODEX_AUTO_GROUPER_DATA_DIR)
    : normalizeConfig({}).stateDir
  let fileConfig = {}
  try {
    fileConfig = JSON.parse(await readFile(path.join(stateDirFromEnv, 'config.json'), 'utf8'))
  } catch {
    fileConfig = {}
  }
  const config = normalizeConfig({
    ...fileConfig,
    stateDir: stateDirFromEnv,
    ...(process.env.CODEX_AUTO_GROUPER_MODEL ? { model: process.env.CODEX_AUTO_GROUPER_MODEL } : {}),
    ...(process.env.CODEX_AUTO_GROUPER_TIMEOUT_MS ? { timeoutMs: Number(process.env.CODEX_AUTO_GROUPER_TIMEOUT_MS) } : {}),
  })
  const grouper = new CodexGrouper({ config, env: process.env, log: (message) => console.log(`[codex-auto-session-grouper] ${message}`) })
  const result = await grouper.runWorker()
  process.exitCode = result.ok ? 0 : 1
}

main().catch((error) => {
  console.error(`[codex-auto-session-grouper] worker failed: ${error?.message ?? error}`)
  process.exitCode = 1
})
