/**
 * Pure classification policy: transcript projection, prompt-safe parsing,
 * existing-group normalization, and a deterministic fallback taxonomy.
 * No Cordis, DSH, filesystem, or network access lives here.
 */

import { FALLBACK_NAMES, resolveLanguage } from './i18n.js'

export const TOPIC_STYLE = Object.freeze({
  tech: Object.freeze({ label: '编程、软件、插件、AI 技术、运维与工程实现', icon: 'code', color: 'teal' }),
  troubleshooting: Object.freeze({ label: '故障排查、修复、调试与技术支持', icon: 'wrench', color: 'orange' }),
  study: Object.freeze({ label: '学习、课程、阅读、考试与知识整理', icon: 'book', color: 'blue' }),
  work: Object.freeze({ label: '工作、职场、办公、客户、项目与业务', icon: 'briefcase', color: 'navy' }),
  life: Object.freeze({ label: '生活、成长、情感、家庭、饮食、运动与观点', icon: 'heart', color: 'green' }),
  health: Object.freeze({ label: '健康、医疗、运动康复与身心状态', icon: 'activity', color: 'red' }),
  finance: Object.freeze({ label: '理财、投资、金融、消费与记账', icon: 'chart', color: 'orange' }),
  travel: Object.freeze({ label: '旅行、出行、地点、路线与住宿', icon: 'map', color: 'cyan' }),
  creative: Object.freeze({ label: '写作、创意、设计、摄影与艺术', icon: 'bulb', color: 'pink' }),
  entertainment: Object.freeze({ label: '影视、音乐、动漫、游戏娱乐与休闲', icon: 'video', color: 'magenta' }),
  games: Object.freeze({ label: '游戏攻略、玩法、模组与游戏开发', icon: 'puzzle', color: 'purple' }),
  home: Object.freeze({ label: '家居、装修、收纳、家庭事务与宠物', icon: 'home', color: 'green' }),
  social: Object.freeze({ label: '社交、协作、团队、社群与人际关系', icon: 'users', color: 'blue' }),
  news: Object.freeze({ label: '新闻、时事、历史、社会议题与资讯', icon: 'globe', color: 'gray' }),
  shopping: Object.freeze({ label: '购物、选购、商品比较与消费决策', icon: 'tag', color: 'brown' }),
  general: Object.freeze({ label: '无法归入以上主题的综合讨论', icon: 'folder', color: 'blue' }),
})

export const TOPIC_IDS = Object.freeze(Object.keys(TOPIC_STYLE))

const GENERIC_GROUP_NAMES = new Set([
  '其他',
  '其它',
  '未分类',
  '杂项',
  '其他对话',
  '其它对话',
  '未命名',
  '新分组',
  '新分组名',
  '默认',
  '默认分组',
  '未分组',
  'general',
  'other',
  'others',
  'misc',
  'miscellaneous',
  'uncategorized',
])

const INTERNAL_SESSION_ID = /^agent-team-(?:manager|recycle)-/i

export class PolicyError extends Error {
  constructor(code, message, options = {}) {
    super(message, options)
    this.name = 'PolicyError'
    this.code = code
  }
}

export const collapseWhitespace = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()

export function normalizeGroupName(value) {
  let name = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  name = name.replace(/^[\s"'“”‘’`《》【】\[\]()（）]+/, '').replace(/[\s"'“”‘’`《》【】\[\]()（）：:。.!！?？]+$/, '').trim()
  const chars = Array.from(name)
  if (chars.length > 24) name = chars.slice(0, 24).join('').trim()
  return name
}

export const sameGroupName = (left, right) =>
  normalizeGroupName(left).toLocaleLowerCase() === normalizeGroupName(right).toLocaleLowerCase()

export const isGenericGroupName = (name) => GENERIC_GROUP_NAMES.has(normalizeGroupName(name).toLocaleLowerCase())

export function isInternalSession(headerOrId) {
  const header = typeof headerOrId === 'string' ? { id: headerOrId } : headerOrId ?? {}
  if (typeof header.id === 'string' && INTERNAL_SESSION_ID.test(header.id)) return true
  return false
}

export function isTopLevelEligible(header, archivedIds = new Set()) {
  if (!header || typeof header.id !== 'string' || header.id.length === 0) return false
  if (isInternalSession(header)) return false
  if (header.origin === 'subagent' || header.origin === 'side') return false
  if (archivedIds instanceof Set ? archivedIds.has(header.id) : Array.isArray(archivedIds) && archivedIds.includes(header.id)) {
    return false
  }
  return true
}

export function activeGroupsOf(groveState) {
  const groups = Array.isArray(groveState?.groups) ? groveState.groups : []
  return groups.filter((group) => group && group.archived !== true && group.effectiveArchived !== true)
}

export function assignedGroupMap(groveState) {
  const map = new Map()
  const groups = Array.isArray(groveState?.groups) ? groveState.groups : []
  for (const group of groups) {
    for (const sessionId of Array.isArray(group?.sessionIds) ? group.sessionIds : []) {
      if (!map.has(sessionId)) map.set(sessionId, group)
    }
  }
  return map
}

export function publicGroups(groups) {
  return (Array.isArray(groups) ? groups : [])
    .filter((group) => group && group.id && group.archived !== true && group.effectiveArchived !== true)
    .map((group) => ({
      id: String(group.id),
      name: normalizeGroupName(group.name) || String(group.name ?? group.id),
      path: Array.isArray(group.path)
        ? group.path.join(' / ')
        : typeof group.path === 'string' && group.path
          ? group.path
          : String(group.name ?? group.id),
      sessionCount: Array.isArray(group.sessionIds)
        ? group.sessionIds.length
        : Number.isInteger(group.sessionCount)
          ? group.sessionCount
          : 0,
    }))
}

function blockToText(block) {
  if (typeof block === 'string') return block
  if (!block || typeof block !== 'object') return ''
  if (block.type === 'text' && typeof block.text === 'string') return block.text
  if (block.type === 'image') return '[图片]'
  if (block.type === 'file') {
    const name = block.attachment?.name
    return typeof name === 'string' && name.trim() ? `[附件：${name.trim()}]` : '[附件]'
  }
  return ''
}

export function contentToText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(blockToText).filter(Boolean).join('\n')
}

/** Extract only human-authored text from a durable session log. */
export function humanMessageTexts(events) {
  const result = []
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type !== 'user/message') continue
    const message = event.data
    if (!message || message.role !== 'user') continue
    if (message.source?.kind !== 'user') continue
    const text = contentToText(message.content).trim()
    if (text) result.push(text)
  }
  return result
}

export function extractTitle(events, firstHuman = '') {
  let title = ''
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type === 'session/title' && typeof event.data?.title === 'string' && event.data.title.trim()) {
      title = collapseWhitespace(event.data.title)
    }
  }
  if (title) return title.slice(0, 120)
  const fallback = collapseWhitespace(firstHuman)
  return fallback ? Array.from(fallback).slice(0, 40).join('') : '未命名会话'
}

function clipText(text, limit) {
  const chars = Array.from(String(text ?? '').trim())
  if (chars.length <= limit) return chars.join('')
  return `${chars.slice(0, limit).join('')}…`
}

/**
 * Build a bounded, privacy-conscious digest for the classifier. Only human
 * prompts and final assistant text blocks enter the digest; tool arguments,
 * tool results, reasoning, and harness-injected reminders are excluded.
 */
export function buildConversationDigest(events, { maxChars = 6000 } = {}) {
  const messages = []
  let humanCount = 0
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type === 'user/message') {
      const message = event.data
      if (!message || message.role !== 'user' || message.source?.kind !== 'user') continue
      const text = contentToText(message.content).trim()
      if (!text) continue
      humanCount += 1
      messages.push({ role: 'user', text })
    } else if (event?.type === 'assistant/message') {
      const content = event.data?.message?.content
      if (!Array.isArray(content)) continue
      const text = content
        .filter((block) => block?.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('\n')
        .trim()
      if (text) messages.push({ role: 'assistant', text })
    }
  }
  if (humanCount === 0) return null

  const title = extractTitle(events, messages.find((message) => message.role === 'user')?.text ?? '')
  const chosen = new Set()
  if (messages.length > 0) chosen.add(0)
  if (messages.length > 1) chosen.add(1)
  for (let index = messages.length - 1; index >= 0 && chosen.size < 6; index -= 1) chosen.add(index)
  const indices = [...chosen].sort((left, right) => left - right)

  const budget = Math.max(600, maxChars)
  let text = `会话标题：${title}\n`
  let included = 0
  const sharedSnippetLimit = Math.max(
    60,
    Math.floor(Math.max(200, budget - text.length) / Math.max(1, indices.length)) - 10,
  )
  for (const index of indices) {
    const message = messages[index]
    if (!message) continue
    const remaining = budget - text.length
    if (remaining < 40) break
    const snippet = clipText(
      message.text,
      Math.min(message.role === 'user' ? 1000 : 750, sharedSnippetLimit, remaining - 8),
    )
    if (!snippet) continue
    const line = `${message.role === 'user' ? '用户' : '助手'}：${snippet}\n`
    if (text.length + line.length > budget) {
      text += `${line.slice(0, Math.max(0, budget - text.length))}`
      included += 1
      break
    }
    text += line
    included += 1
  }
  return {
    title,
    text: text.trimEnd(),
    humanCount,
    includedMessages: included,
    charCount: text.length,
  }
}

export function extractJsonObject(raw) {
  const original = String(raw ?? '').trim()
  if (!original) throw new PolicyError('format', '模型返回了空回复')
  let text = original
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim()

  for (let start = text.indexOf('{'); start !== -1; start = text.indexOf('{', start + 1)) {
    let depth = 0
    let inString = false
    let escaped = false
    for (let index = start; index < text.length; index += 1) {
      const char = text[index]
      if (inString) {
        if (escaped) escaped = false
        else if (char === '\\') escaped = true
        else if (char === '"') inString = false
        continue
      }
      if (char === '"') {
        inString = true
        continue
      }
      if (char === '{') depth += 1
      else if (char === '}') {
        depth -= 1
        if (depth === 0) {
          try {
            const parsed = JSON.parse(text.slice(start, index + 1))
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
          } catch {
            /* try the next opening brace */
          }
          break
        }
      }
    }
  }
  throw new PolicyError('format', '模型回复中没有可解析的 JSON 对象')
}

/**
 * Convert an untrusted model reply into a strict decision referencing either
 * an exact live group ID or a normalized new group proposal.
 */
export function normalizeDecision(value, { groups = [], topics = TOPIC_IDS } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PolicyError('format', '分类结果必须是 JSON 对象')
  }
  const active = Array.isArray(groups) ? groups.filter((group) => group && group.archived !== true && group.effectiveArchived !== true) : []
  const action = String(value.action ?? '').trim().toLowerCase()
  if (action === 'existing' || action === 'reuse' || action === 'assign') {
    const rawId = String(value.groupId ?? value.id ?? value.group ?? '').trim()
    let target = active.find((group) => String(group.id) === rawId)
    if (!target && rawId) {
      const matches = active.filter((group) => {
        const path = Array.isArray(group.path) ? group.path.join(' / ') : group.name
        return sameGroupName(group.name, rawId) || collapseWhitespace(path).toLocaleLowerCase() === rawId.toLocaleLowerCase()
      })
      if (matches.length === 1) target = matches[0]
    }
    if (!target) throw new PolicyError('format', `现有分组 ID 无效：${rawId || '(空)'}`)
    return { action: 'existing', groupId: String(target.id), groupName: normalizeGroupName(target.name) || String(target.name) }
  }
  if (action === 'new' || action === 'create') {
    const name = normalizeGroupName(value.name ?? value.groupName ?? value.newGroupName ?? '')
    if (!name) throw new PolicyError('format', '新分组缺少名称')
    if (isGenericGroupName(name)) throw new PolicyError('format', `新分组名称过于笼统：${name}`)
    const existing = active.find((group) => sameGroupName(group.name, name))
    if (existing) {
      return { action: 'existing', groupId: String(existing.id), groupName: normalizeGroupName(existing.name) || String(existing.name) }
    }
    const topicRaw = String(value.topic ?? 'general').trim().toLowerCase()
    const topic = Array.isArray(topics) && topics.includes(topicRaw) ? topicRaw : 'general'
    return { action: 'new', name, topic }
  }
  throw new PolicyError('format', `未知的分类动作：${action || '(空)'}`)
}

export function parseModelReply(raw, context = {}) {
  return normalizeDecision(extractJsonObject(raw), context)
}

export function styleForTopic(topic, catalog) {
  const base = TOPIC_STYLE[topic] ?? TOPIC_STYLE.general
  const icons = new Set(
    Array.isArray(catalog?.icons?.items)
      ? catalog.icons.items.map((item) => item?.id).filter((id) => typeof id === 'string')
      : [],
  )
  const colors = new Set(
    Array.isArray(catalog?.colors?.items)
      ? catalog.colors.items.map((item) => item?.id).filter((id) => typeof id === 'string')
      : [],
  )
  let icon = base.icon
  if (icons.size > 0 && !icons.has(icon)) icon = ['folder', 'hash', 'tag'].find((candidate) => icons.has(candidate)) ?? [...icons][0]
  let color = base.color
  if (colors.size > 0 && !colors.has(color)) color = ['blue', 'gray', 'teal'].find((candidate) => colors.has(candidate)) ?? [...colors][0]
  return { icon, color }
}

const FALLBACK_RULES = Object.freeze([
  {
    key: 'troubleshooting',
    topic: 'troubleshooting',
    hints: ['问题排查', '排查', '修复', '故障', 'troubleshoot', 'debug', 'dépannage', 'correction', 'fehlerbehebung', 'reparatur', 'トラブル', '修正'],
    pattern: /故障|排查|调试|修复|崩溃|蓝屏|闪退|无法启动|打不开|卡顿|出错|报错|异常|失效|没反应|不工作|\bdebug\b|troubleshoot|dépannage|corriger|erreur|plantage|panne|fehler|absturz|reparieren|problème|トラブル|修正|エラー|不具合/i,
  },
  {
    key: 'tech',
    topic: 'tech',
    hints: ['技术', '开发', '编程', '代码', '插件', '软件', '程序', '工程', '科技', 'software', 'developer', 'coding', 'plugin', 'engineering', 'développement', 'logiciel', 'entwicklung', 'programmierung', 'プラグイン', '開発', 'プログラミング', '技術'],
    pattern: /编程|代码|开发|插件|程序|软件|前端|后端|接口|\bapi\b|数据库|服务器|部署|脚本|\bpython\b|javascript|typescript|\bnode(?:\.?js)?\b|\bdsh\b|deepseek\s*harness|sql|linux|\bgit\b|docker|github|仓库|重构|架构|网站|小程序|爬虫|\bcss\b|\bhtml\b|算法|programm|logiciel|développ|plugin|entwicklung|software|プラグイン|開発|プログラミング|コード/i,
  },
  {
    key: 'study',
    topic: 'study',
    hints: ['学习', '课程', '教育', '读书', '知识', '学业', '教程', 'learning', 'study', 'course', 'education', 'apprentissage', 'formation', 'lernen', 'kurs', 'bildung', '学習', '講座', '勉強'],
    pattern: /学习|课程|教程|作业|考试|复习|笔记|读书|论文|英语|数学|物理|化学|历史|教学|练习|题目|单词|上课|知识点|apprendre|formation|leçon|devoir|cours|lernen|kurs|hausaufgabe|prüfung|lernen|勉強|学習|講義|宿題|試験/i,
  },
  {
    key: 'work',
    topic: 'work',
    hints: ['工作', '职场', '办公', '业务', '客户', '项目', 'work', 'business', 'office', 'client', 'travail', 'bureau', 'entreprise', 'arbeit', 'büro', 'geschäft', '仕事', '業務'],
    pattern: /工作|职场|会议|汇报|周报|月报|客户|合同|报价|简历|面试|邮件|同事|老板|领导|需求文档|项目进度|方案|办公|\bppt\b|\bexcel\b|word文档|travail|bureau|réunion|client|contrat|rapport|arbeit|büro|besprechung|kunde|bericht|仕事|会議|顧客|レポート/i,
  },
  {
    key: 'life',
    topic: 'life',
    hints: ['生活', '成长', '观点', '情感', '心理', '家庭', '健康', '饮食', '运动', 'life', 'growth', 'health', 'wellness', 'lifestyle', 'vie', 'croissance', 'santé', 'leben', 'wachstum', 'gesundheit', '生活', '成長', '健康'],
    pattern: /生活|成长|观点|情感|心理|恋爱|婚姻|家庭|健康|饮食|健身|运动|睡眠|习惯|感悟|随笔|旅行|旅游|美食|菜谱|穿搭|装修|santé|famille|sport|alimentation|vie|gesundheit|familie|ernährung|bewegung|leben|生活|健康|家族|運動|食事/i,
  },
  {
    key: 'social',
    topic: 'social',
    hints: ['测试', '协作', '团队', '内部', '联调', 'testing', 'collaboration', 'team', 'internal', 'équipe', 'interne', 'zusammenarbeit', 'テスト', '協力', 'チーム'],
    pattern: /测试|协作|联调|验收|团队|同事|内部|会议纪要|分工|équipe|collaboration|interne|zusammenarbeit|team|intern|テスト|協力|チーム|社内/i,
  },
])

function chooseExisting(groups, hints, preferred) {
  const active = Array.isArray(groups)
    ? groups.filter((group) => group && group.archived !== true && group.effectiveArchived !== true)
    : []
  const loweredHints = hints.map((hint) => hint.toLocaleLowerCase())
  return (
    active.find((group) => {
      const haystack = `${group.name ?? ''} ${Array.isArray(group.path) ? group.path.join(' ') : ''}`.toLocaleLowerCase()
      return loweredHints.some((hint) => haystack.includes(hint)) || sameGroupName(group.name, preferred)
    }) ?? null
  )
}

/** Deterministic safety net used only when the LLM path is unavailable. */
export function fallbackClassify({ title = '', digest = '', groups = [], language = 'zh' } = {}) {
  const lang = resolveLanguage(language)
  const names = FALLBACK_NAMES[lang]
  const text = `${title}\n${digest}`.toLocaleLowerCase()
  for (const rule of FALLBACK_RULES) {
    if (!rule.pattern.test(text)) continue
    const preferred = names[rule.key]
    const existing = chooseExisting(groups, [...rule.hints, preferred], preferred)
    if (existing) return { action: 'existing', groupId: String(existing.id), groupName: normalizeGroupName(existing.name) || String(existing.name) }
    return { action: 'new', name: normalizeGroupName(preferred), topic: rule.topic }
  }
  const preferred = names.general
  const existing = chooseExisting(
    groups,
    [preferred, '综合', '讨论', '日常', '闲聊', 'general', 'discussion', 'général', 'discussion', 'allgemein', 'diskussion', '一般', '雑談'],
    preferred,
  )
  if (existing) return { action: 'existing', groupId: String(existing.id), groupName: normalizeGroupName(existing.name) || String(existing.name) }
  return { action: 'new', name: normalizeGroupName(preferred), topic: 'general' }
}

export function safeErrorMessage(error, limit = 300) {
  const raw = error instanceof Error ? error.message : String(error ?? '')
  const folded = collapseWhitespace(raw)
  return folded.length > limit ? `${folded.slice(0, limit)}…` : folded
}
