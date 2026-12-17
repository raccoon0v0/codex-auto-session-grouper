import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Cross-process lock built on atomic mkdir. Codex hooks spawn detached workers;
 * this keeps classification, backfill and manual CLI edits in one serial order.
 */
export async function acquireLock(stateDir, { waitMs = 300000, staleMs = 600000 } = {}) {
  await mkdir(stateDir, { recursive: true })
  const lockDir = path.join(stateDir, 'worker.lock')
  const ownerFile = path.join(lockDir, 'owner.json')
  const deadline = Date.now() + waitMs
  for (;;) {
    try {
      await mkdir(lockDir)
      await writeFile(ownerFile, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), token: randomUUID() }), 'utf8').catch(() => {})
      return async () => {
        await rm(lockDir, { recursive: true, force: true }).catch(() => {})
      }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      try {
        const info = await stat(lockDir)
        if (Date.now() - info.mtimeMs > staleMs) {
          try {
            const owner = JSON.parse(await readFile(ownerFile, 'utf8'))
            if (owner?.pid) process.kill(owner.pid, 0)
          } catch (probe) {
            if (probe?.code === 'ESRCH') {
              await rm(lockDir, { recursive: true, force: true }).catch(() => {})
              continue
            }
          }
          // The owner may be alive but wedged for longer than staleMs.
          await rm(lockDir, { recursive: true, force: true }).catch(() => {})
          continue
        }
      } catch {
        /* lock disappeared between mkdir and stat */
      }
      if (Date.now() >= deadline) {
        const error = new Error('Timed out waiting for the Codex session grouper worker lock')
        error.code = 'LOCK_TIMEOUT'
        throw error
      }
      await sleep(200 + Math.floor(Math.random() * 150))
    }
  }
}

export async function withLock(stateDir, operation, options) {
  const release = await acquireLock(stateDir, options)
  try {
    return await operation()
  } finally {
    await release()
  }
}
