import { spawn } from 'node:child_process'
import { resolveCodexExecutable } from './codex-classifier.js'

/**
 * Minimal stdio client for Codex's native thread-section API (app-server
 * protocol v2). A separate app-server shares the local Codex store; the
 * desktop renderer shows the persisted sections after its next refresh.
 */
export class CodexAppServerClient {
  constructor({ executable, env = process.env, timeoutMs = 20000 } = {}) {
    this.executable = executable
    this.env = env
    this.timeoutMs = timeoutMs
    this.child = null
    this.nextId = 1
    this.pending = new Map()
    this.stdoutBuffer = ''
    this.stderrTail = ''
  }

  async connect() {
    this.executable = this.executable || await resolveCodexExecutable({}, this.env)
    const isBatch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(this.executable)
    const args = ['app-server', '--stdio']
    const command = isBatch ? (this.env.ComSpec || 'cmd.exe') : this.executable
    const commandArgs = isBatch ? ['/d', '/s', '/c', `"${[this.executable, ...args].map((arg) => `"${String(arg).replace(/"/g, '""')}"`).join(' ')}"`] : args
    this.child = spawn(command, commandArgs, {
      env: { ...this.env, CODEX_AUTO_GROUPER_CHILD: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: isBatch,
    })
    this.child.stdout.setEncoding('utf8')
    this.child.stderr.setEncoding('utf8')
    this.child.stderr.on('data', (chunk) => { this.stderrTail = (this.stderrTail + chunk).slice(-1000) })
    this.child.stdout.on('data', (chunk) => this.#onStdout(chunk))
    this.child.on('error', (error) => this.#failAll(error))
    this.child.on('exit', (code, signal) => {
      if (this.pending.size) this.#failAll(new Error(`Codex app-server exited (${code ?? signal}): ${this.stderrTail.slice(-300)}`))
      this.child = null
    })
    await this.request('initialize', {
      clientInfo: { name: 'codex-auto-session-grouper', title: 'Codex Automatic Session Grouping', version: '1.1.1' },
      capabilities: { experimentalApi: false },
    })
    this.notify('initialized', {})
    return this
  }

  notify(method, params) {
    if (!this.child?.stdin.writable) return
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }

  request(method, params = {}) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      if (!this.child?.stdin.writable) {
        reject(new Error('Codex app-server is not connected'))
        return
      }
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return
        this.pending.delete(id)
        reject(new Error(`Codex app-server ${method} timed out after ${this.timeoutMs} ms`))
      }, this.timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve, reject, timer, method })
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  #onStdout(chunk) {
    this.stdoutBuffer += chunk
    let index
    while ((index = this.stdoutBuffer.indexOf('\n')) >= 0) {
      const line = this.stdoutBuffer.slice(0, index).trim()
      this.stdoutBuffer = this.stdoutBuffer.slice(index + 1)
      if (!line) continue
      let message
      try { message = JSON.parse(line) } catch { continue }
      if (message.id === undefined || message.id === null) continue
      const waiter = this.pending.get(message.id)
      if (!waiter) continue
      this.pending.delete(message.id)
      clearTimeout(waiter.timer)
      if (message.error) {
        const detail = message.error.message ?? JSON.stringify(message.error)
        waiter.reject(Object.assign(new Error(`${waiter.method}: ${detail}`), { rpcCode: message.error.code, rpcData: message.error.data }))
      } else waiter.resolve(message.result ?? {})
    }
  }

  #failAll(error) {
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
    this.pending.clear()
  }

  async listSections() {
    const sections = []
    let cursor = null
    for (let page = 0; page < 50; page += 1) {
      const result = await this.request('threadSection/list', { limit: 100, cursor })
      sections.push(...(result.data ?? []))
      if (!result.nextCursor) break
      cursor = result.nextCursor
    }
    return sections
  }

  async createSection(name, appearance = null) {
    const result = await this.request('threadSection/create', { name, appearance })
    if (!result.section?.id) throw new Error('threadSection/create returned no section')
    return result.section
  }

  async updateSection(sectionId, name, appearance = null) {
    const result = await this.request('threadSection/update', { sectionId, name, appearance })
    return result.section
  }

  async moveThread(threadId, sectionId) {
    return this.request('thread/section/move', { threadId, sectionId: sectionId ?? null })
  }

  async setThreadName(threadId, name) {
    return this.request('thread/name/set', { threadId, name })
  }

  async readAccount() {
    return this.request('account/read', {})
  }

  async listThreadsById(ids) {
    const threads = []
    for (let offset = 0; offset < ids.length; offset += 100) {
      const chunk = ids.slice(offset, offset + 100)
      const result = await this.request('thread/list', { includedThreadIds: chunk, limit: chunk.length })
      threads.push(...(result.data ?? []))
    }
    return threads
  }

  async close() {
    const child = this.child
    if (!child) return
    this.#failAll(new Error('Codex app-server client closed'))
    try { child.stdin.end() } catch { /* already closed */ }
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch { /* already gone */ }
        resolve()
      }, 1500)
      timer.unref?.()
      child.once('exit', () => { clearTimeout(timer); resolve() })
    })
    this.child = null
  }
}
