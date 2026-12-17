import { homedir } from 'node:os'
import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

const COLLAPSE = /\s+/g
const UUID_IN_FILENAME = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(?:\.zstd)?$/i
const INJECTED_PREFIXES = ['<environment_context>', '<app-context>', '<permissions', '<collaboration_mode>', '<multi_agent_mode>', '# AGENTS.md']

export function resolveCodexHome(env = process.env) {
  const configured = typeof env.CODEX_HOME === 'string' ? env.CODEX_HOME.trim() : ''
  return configured ? path.resolve(configured) : path.join(homedir(), '.codex')
}

export function sessionIdOfFile(filePath) {
  const match = path.basename(filePath).match(UUID_IN_FILENAME)
  return match ? match[1].toLowerCase() : null
}

export async function loadTitleIndex(codexHome = resolveCodexHome()) {
  const index = new Map()
  try {
    const text = await readFile(path.join(codexHome, 'session_index.jsonl'), 'utf8')
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        const value = JSON.parse(line)
        if (typeof value.id === 'string' && typeof value.thread_name === 'string' && value.thread_name.trim()) {
          index.set(value.id, value.thread_name.trim())
        }
      } catch {
        /* partial trailing index line */
      }
    }
  } catch {
    /* an empty installation has no index yet */
  }
  return index
}

async function walk(dir, result) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return
    throw error
  }
  for (const entry of entries) {
    const target = path.join(dir, entry.name)
    if (entry.isDirectory()) await walk(target, result)
    else if (entry.isFile() && /^rollout-.*\.jsonl(?:\.zstd)?$/i.test(entry.name)) result.push(target)
  }
}

export async function discoverCodexSessions(codexHome = resolveCodexHome()) {
  const root = path.join(codexHome, 'sessions')
  const files = []
  await walk(root, files)
  const items = []
  for (const filePath of files) {
    try {
      const info = await stat(filePath)
      items.push({ filePath, id: sessionIdOfFile(filePath), mtimeMs: info.mtimeMs, size: info.size })
    } catch {
      /* session removed while scanning */
    }
  }
  items.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return items
}

export async function readRollout(filePath) {
  if (/\.zstd$/i.test(filePath)) return zstdDecompressSync(await readFile(filePath)).toString('utf8')
  return readFile(filePath, 'utf8')
}

function blockText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      if (!block || typeof block !== 'object') return ''
      if (typeof block.text === 'string') return block.text
      if (block.type === 'image') return '[image]'
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

function collapsed(value, limit = 80) {
  const text = String(value ?? '').replace(COLLAPSE, ' ').trim()
  return Array.from(text).slice(0, limit).join('')
}

function clip(text, limit) {
  const chars = Array.from(String(text ?? '').trim())
  return chars.length <= limit ? chars.join('') : `${chars.slice(0, limit).join('')}…`
}

/**
 * Extract only human-authored prompts and final assistant answers from a Codex
 * rollout. Reasoning, tool calls/results, environment injections and commentary
 * remain excluded.
 */
export function extractCodexConversation(text, { id = null, filePath = null, title = '', maxChars = 6000 } = {}) {
  const messages = []
  const fallbackMessages = []
  let humanCount = 0
  let metaId = id
  let cwd = ''
  let model = ''

  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    if (entry?.type === 'session_meta' && entry.payload && typeof entry.payload === 'object') {
      metaId = entry.payload.id ?? entry.payload.session_id ?? metaId
      cwd = entry.payload.cwd ?? cwd
      continue
    }
    if (entry?.type === 'turn_context' && entry.payload && typeof entry.payload === 'object') {
      if (typeof entry.payload.model === 'string' && entry.payload.model) model = entry.payload.model
      continue
    }
    if (entry?.type === 'event_msg' && entry.payload?.type === 'item_completed') {
      const item = entry.payload.item
      if (!item || typeof item !== 'object') continue
      const content = blockText(item.content).trim()
      if (!content) continue
      if (item.type === 'UserMessage') {
        humanCount += 1
        messages.push({ role: 'user', text: content })
      } else if (item.type === 'AgentMessage' && (item.phase === 'final_answer' || item.phase === undefined || item.phase === null)) {
        messages.push({ role: 'assistant', text: content })
      }
      continue
    }
    if (entry?.type === 'response_item' && entry.payload?.type === 'message') {
      const role = entry.payload.role
      if (role !== 'user' && role !== 'assistant') continue
      const content = blockText(entry.payload.content).trim()
      if (!content) continue
      if (role === 'user') {
        if (INJECTED_PREFIXES.some((prefix) => content.startsWith(prefix))) continue
        fallbackMessages.push({ role: 'user', text: content })
      } else if (entry.payload.phase === 'final_answer' || entry.payload.phase === undefined) {
        fallbackMessages.push({ role: 'assistant', text: content })
      }
    }
  }

  if (humanCount === 0 && fallbackMessages.length > 0) {
    for (const message of fallbackMessages) {
      messages.push(message)
      if (message.role === 'user') humanCount += 1
    }
  }
  if (humanCount === 0) return null

  const humanMessages = messages.filter((message) => message.role === 'user')
  const assistantMessages = messages.filter((message) => message.role === 'assistant')
  const resolvedTitle = collapsed(title || humanMessages[0].text, 60) || 'Codex session'
  const picked = [humanMessages[0], assistantMessages[0], assistantMessages[assistantMessages.length - 1], humanMessages[humanMessages.length - 1]]
    .filter(Boolean)
    .filter((message, index, list) => list.indexOf(message) === index)

  const budget = Math.max(600, maxChars)
  let digest = `Title: ${resolvedTitle}\n`
  for (const message of picked) {
    const remaining = budget - digest.length
    if (remaining < 50) break
    const cap = Math.min(message.role === 'user' ? 1000 : 750, Math.floor(remaining / Math.max(1, picked.length)) - 12, remaining - 8)
    const snippet = clip(message.text, Math.max(40, cap))
    const line = `${message.role === 'user' ? 'User' : 'Assistant'}: ${snippet}\n`
    digest += line.length > remaining ? line.slice(0, remaining) : line
  }
  return {
    id: String(metaId || id || ''),
    cwd,
    model,
    filePath,
    title: resolvedTitle,
    digest: clip(digest.trimEnd(), budget),
    humanCount,
  }
}

export async function readCodexSession(filePath, { id = null, title = '', maxChars = 6000 } = {}) {
  const text = await readRollout(filePath)
  return extractCodexConversation(text, { id: id ?? sessionIdOfFile(filePath), filePath, title, maxChars })
}
