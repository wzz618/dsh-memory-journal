/**
 * Background memory maintenance for dsh-memory-journal.
 *
 * The user-facing plugin only injects memory content. This module owns the
 * silent maintenance loop: it watches idle sessions, drives a hidden
 * read-only subagent, and lets the Host apply the resulting JSON under the
 * existing write lock. Nothing here talks to the user.
 *
 * The module is intentionally dependency-injected from `index.js` so the
 * test harness can run it without the full DSH host.
 */
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, sep } from 'node:path'

const MAINT_SESSION_PREFIX = 'session-mj-maint-'
const DEFAULT_KEEP_VERSIONS = 30

const DEFAULT_MAINTENANCE = {
  enabled: false,
  idleMinutes: 45,
  minUserTurns: 1,
  maxInputChars: 12000,
  maxOutputTokens: 1200,
  provider: '',
  model: '',
  dailyTokenBudget: 200000,
  includeToolActivity: false,
  weekly: true,
  subagentTimeoutMs: 120000,
  maxToolCalls: 40,
  keepSessions: 20,
  historyTool: true,
  agentPreset: 'standard',
  daily: { compactAt: '00:05', maxChars: 1500, keepVersions: DEFAULT_KEEP_VERSIONS },
  memory: { maxChars: 4000, keepVersions: DEFAULT_KEEP_VERSIONS },
  user: { consolidateAt: 'Mon 03:00', maxChars: 2000, keepVersions: DEFAULT_KEEP_VERSIONS },
  soul: { auto: false },
  monthly: { consolidateAt: '1 03:00', includeWeekly: true, maxChars: 6000, keepVersions: DEFAULT_KEEP_VERSIONS },
}

const READ_ONLY_TOOLS = [
  'read',
  'grep',
  'glob',
  'mcp__memory-journal__memory_search',
  'mcp__memory-journal__memory_get',
  'memory_history_list',
  'memory_history_read',
]

/** Merge a user config over the defaults without losing nested defaults. */
export function normalizeMaintenance(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const maintenance = { ...DEFAULT_MAINTENANCE, ...input }
  for (const key of ['daily', 'memory', 'user', 'soul', 'monthly']) {
    maintenance[key] = { ...DEFAULT_MAINTENANCE[key], ...(input[key] && typeof input[key] === 'object' ? input[key] : {}) }
  }
  for (const key of ['idleMinutes', 'minUserTurns', 'maxInputChars', 'maxOutputTokens', 'dailyTokenBudget', 'subagentTimeoutMs', 'maxToolCalls', 'keepSessions']) {
    const value = Number(maintenance[key])
    maintenance[key] = Number.isFinite(value) && value >= 0 ? value : DEFAULT_MAINTENANCE[key]
  }
  for (const key of ['provider', 'model']) {
    maintenance[key] = typeof maintenance[key] === 'string' ? maintenance[key] : ''
  }
  for (const key of ['enabled', 'includeToolActivity', 'weekly', 'historyTool']) {
    maintenance[key] = Boolean(maintenance[key])
  }
  for (const key of ['daily', 'memory', 'user', 'monthly']) {
    const chars = Number(maintenance[key].maxChars)
    maintenance[key].maxChars = Number.isFinite(chars) && chars > 0 ? chars : DEFAULT_MAINTENANCE[key].maxChars
    const keep = Number(maintenance[key].keepVersions)
    maintenance[key].keepVersions = Number.isFinite(keep) && keep > 0 ? keep : DEFAULT_KEEP_VERSIONS
  }
  maintenance.soul.auto = false
  return maintenance
}

function clip(text, max) {
  const value = typeof text === 'string' ? text : ''
  if (!Number.isFinite(max) || max <= 0 || value.length <= max) return value
  return `${value.slice(0, max)}\n…[truncated]`
}

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function statePath(dataDir) {
  return join(dataDir, 'maintenance-state.json')
}

function pendingDir(dataDir) {
  return join(dataDir, 'maintenance-pending')
}

function defaultState() {
  return {
    version: 1,
    sessions: {},
    dailyMaintenance: {},
    user: {},
    weekly: {},
    monthly: {},
    usage: {},
    stats: { totalTokens: 0, updates: { daily: {}, weekly: {}, monthly: {} } },
    lastRoute: undefined,
  }
}

/** Read the maintenance state; malformed state degrades to a fresh one. */
export function readMaintenanceState(dataDir) {
  try {
    const parsed = JSON.parse(readFileSync(statePath(dataDir), 'utf8'))
    return {
      ...defaultState(),
      ...isObject(parsed) ? parsed : {},
      sessions: isObject(parsed?.sessions) ? parsed.sessions : {},
      dailyMaintenance: isObject(parsed?.dailyMaintenance) ? parsed.dailyMaintenance : {},
      user: isObject(parsed?.user) ? parsed.user : {},
      weekly: isObject(parsed?.weekly) ? parsed.weekly : {},
      monthly: isObject(parsed?.monthly) ? parsed.monthly : {},
      usage: isObject(parsed?.usage) ? parsed.usage : {},
      stats: isObject(parsed?.stats)
        ? {
            totalTokens: Number(parsed.stats.totalTokens) || 0,
            updates: {
              daily: isObject(parsed.stats.updates?.daily) ? parsed.stats.updates.daily : {},
              weekly: isObject(parsed.stats.updates?.weekly) ? parsed.stats.updates.weekly : {},
              monthly: isObject(parsed.stats.updates?.monthly) ? parsed.stats.updates.monthly : {},
            },
          }
        : { totalTokens: 0, updates: { daily: {}, weekly: {}, monthly: {} } },
    }
  } catch {
    return defaultState()
  }
}

/** Atomically persist the maintenance state. */
export function writeMaintenanceState(dataDir, state, writeFileAtomic) {
  mkdirSync(dirname(statePath(dataDir)), { recursive: true })
  writeFileAtomic(statePath(dataDir), `${JSON.stringify(state, null, 2)}\n`)
}

function saveState(runtime) {
  writeMaintenanceState(runtime.dataDir, runtime.state, runtime.deps.writeFileAtomic)
}

function localDate(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function currentIsoWeekKey(date) {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate())
  const dayNum = (d.getDay() + 6) % 7
  d.setDate(d.getDate() - dayNum + 3)
  const firstThursday = new Date(d.getFullYear(), 0, 4)
  const firstDayNum = (firstThursday.getDay() + 6) % 7
  firstThursday.setDate(firstThursday.getDate() - firstDayNum + 3)
  const isoWeek = 1 + Math.round((d - firstThursday) / (7 * 24 * 3600 * 1000))
  return `${d.getFullYear()}-W${String(isoWeek).padStart(2, '0')}`
}

function ensureStats(state) {
  if (!isObject(state.stats)) state.stats = { totalTokens: 0, updates: { daily: {}, weekly: {}, monthly: {} } }
  if (!isObject(state.stats.updates)) state.stats.updates = { daily: {}, weekly: {}, monthly: {} }
  for (const period of ['daily', 'weekly', 'monthly']) {
    if (!isObject(state.stats.updates[period])) state.stats.updates[period] = {}
  }
  if (!Number.isFinite(state.stats.totalTokens)) state.stats.totalTokens = 0
  return state.stats
}

function recordUpdate(runtime, now = new Date()) {
  const stats = ensureStats(runtime.state)
  const key = {
    daily: localDate(now),
    weekly: currentIsoWeekKey(now),
    monthly: `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`,
  }
  for (const period of ['daily', 'weekly', 'monthly']) {
    stats.updates[period][key[period]] = (stats.updates[period][key[period]] || 0) + 1
  }
}

function addUsage(target, usage) {
  if (!isObject(usage)) return
  const input = Number(usage.inputTokens) || 0
  const output = Number(usage.outputTokens) || 0
  const total = Number(usage.totalTokens) || input + output
  target.inputTokens += input
  target.outputTokens += output
  target.totalTokens += total
}

function recordUsage(runtime, usage) {
  if (!isObject(usage)) return
  const total = Number(usage.totalTokens) || (Number(usage.inputTokens) || 0) + (Number(usage.outputTokens) || 0)
  if (total <= 0) return
  const stats = ensureStats(runtime.state)
  stats.totalTokens += total
  saveState(runtime)
}

function previousDay(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() - 1)
}

function previousMonthKey(date) {
  const value = new Date(date.getFullYear(), date.getMonth() - 1, 1)
  return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}`
}

function monthlyPath(dataDir, year, month) {
  return join(dataDir, 'memory', 'monthly', `${year}-${String(month).padStart(2, '0')}.md`)
}

function parseClock(value) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value || ''))
  if (!match) return undefined
  return { hour: Number(match[1]), minute: Number(match[2]) }
}

function parseWeeklyClock(value) {
  const match = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) (\d{1,2}):(\d{2})$/.exec(String(value || ''))
  if (!match) return undefined
  return { day: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(match[1]), hour: Number(match[2]), minute: Number(match[3]) }
}

function parseMonthlyClock(value) {
  const match = /^(\d{1,2}) (\d{1,2}):(\d{2})$/.exec(String(value || ''))
  if (!match) return undefined
  return { day: Number(match[1]), hour: Number(match[2]), minute: Number(match[3]) }
}

function reachedClock(now, clock) {
  if (!clock) return false
  return now.getHours() * 60 + now.getMinutes() >= clock.hour * 60 + clock.minute
}

function reachedWeekly(now, clock) {
  if (!clock) return false
  const current = now.getDay()
  const diff = (current - clock.day + 7) % 7
  return diff > 0 || (diff === 0 && reachedClock(now, clock))
}

function reachedMonthly(now, clock) {
  if (!clock) return false
  return now.getDate() > clock.day || (now.getDate() === clock.day && reachedClock(now, clock))
}

function versionDir(dataDir, kind, date) {
  return kind === 'daily'
    ? join(dataDir, 'memory', 'versions', 'daily', date)
    : join(dataDir, 'memory', 'versions', kind)
}

function stamp(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-')
}

function pruneVersions(dir, keep) {
  try {
    const files = readdirSync(dir)
      .filter(name => name.endsWith('.md'))
      .map(name => ({ name, mtime: statSync(join(dir, name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
    for (const item of files.slice(Math.max(0, keep))) {
      rmSync(join(dir, item.name), { force: true })
    }
  } catch {
    // Version pruning is best-effort.
  }
}

/** Back up the current target, then atomically replace it. */
function writeVersioned(runtime, kind, target, text, date) {
  if (existsSync(target)) {
    const dir = versionDir(runtime.dataDir, kind, date)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${stamp()}.md`), readFileSync(target))
    pruneVersions(dir, kind === 'daily'
      ? runtime.config.daily.keepVersions
      : runtime.config[kind.toLowerCase()]?.keepVersions ?? DEFAULT_KEEP_VERSIONS)
  }
  runtime.deps.writeFileAtomic(target, text)
}

function appendText(runtime, path, text, dedupe = true) {
  const current = existsSync(path) ? readFileSync(path, 'utf8') : ''
  const addition = String(text || '').trim()
  if (!addition) return false
  if (dedupe && current.includes(addition)) return false
  const next = current.length === 0 ? `${addition}\n` : `${current.replace(/\n*$/, '\n\n')}${addition}\n`
  mkdirSync(dirname(path), { recursive: true })
  runtime.deps.writeFileAtomic(path, next)
  return true
}

function pinnedBlocks(text) {
  const blocks = []
  const re = /<!--\s*pinned:start\s*-->[\s\S]*?<!--\s*pinned:end\s*-->/g
  let match
  while ((match = re.exec(text)) !== null) blocks.push(match[0])
  return blocks
}

/** Every pinned block in `before` must appear verbatim in `after`. */
export function validatePinned(before, after) {
  const blocks = pinnedBlocks(before)
  return blocks.every(block => after.includes(block))
}

function parseJsonLoose(text) {
  const source = String(text || '').replace(/```(?:json)?/gi, '').trim()
  const start = source.indexOf('{')
  const end = source.lastIndexOf('}')
  if (start === -1 || end <= start) throw new Error('no JSON object in maintenance output')
  return JSON.parse(source.slice(start, end + 1))
}

/** Validate and normalize one maintenance JSON result. */
export function parseMaintenanceOutput(text, kind) {
  const parsed = parseJsonLoose(text)
  if (!isObject(parsed)) throw new Error('maintenance output must be an object')
  if (kind === 'session') {
    return {
      daily: typeof parsed.daily === 'string' && parsed.daily.trim() ? parsed.daily.trim() : null,
      user: isObject(parsed.user)
        ? {
            add: Array.isArray(parsed.user.add) ? parsed.user.add.filter(item => typeof item === 'string' && item.trim()).map(item => item.trim()) : [],
            remove: Array.isArray(parsed.user.remove) ? parsed.user.remove.filter(item => typeof item === 'string' && item.trim()).map(item => item.trim()) : [],
          }
        : null,
    }
  }
  if (kind === 'daily') {
    if (typeof parsed.daily !== 'string' || typeof parsed.memory !== 'string') throw new Error('daily result needs daily and memory strings')
    return { daily: parsed.daily.trim(), memory: parsed.memory.trim() }
  }
  if (kind === 'user') {
    if (typeof parsed.user !== 'string') throw new Error('user result needs a user string')
    return { user: parsed.user.trim() }
  }
  if (kind === 'weekly') {
    if (typeof parsed.weekly !== 'string') throw new Error('weekly result needs a weekly string')
    return { weekly: parsed.weekly.trim() }
  }
  if (kind === 'monthly') {
    if (typeof parsed.monthly !== 'string') throw new Error('monthly result needs a monthly string')
    return { monthly: parsed.monthly.trim() }
  }
  throw new Error(`unknown maintenance kind: ${kind}`)
}

function selectRoute(session, config, state) {
  if (config.provider && config.model) return { provider: config.provider, model: config.model }
  try {
    const context = session?.requestContext?.()
    if (context?.provider && context?.model) return { provider: context.provider, model: context.model }
  } catch {
    // Fall through to the last recorded route.
  }
  if (state.lastRoute?.provider && state.lastRoute?.model) return { ...state.lastRoute }
  return undefined
}

function recordRoute(state, route) {
  if (route?.provider && route?.model) state.lastRoute = { provider: route.provider, model: route.model }
}

function isMaintainableSession(session) {
  const header = session?.header
  if (!header?.id) return false
  if (header.delegationDepth && header.delegationDepth > 0) return false
  if (header.origin === 'subagent' || header.origin === 'side' || header.origin === 'rewind') return false
  return true
}

function lastEventOf(events) {
  return events.length > 0 ? events[events.length - 1] : undefined
}

function realUserTurns(events) {
  return events.filter(event => event.type === 'user/message' && event.data?.source?.kind === 'user').length
}

function summarizeEvent(event, includeToolActivity) {
  if (event.type === 'user/message' && event.data?.source?.kind === 'user') {
    return `User: ${clip((event.data.content || []).filter(block => block.type === 'text').map(block => block.text).join('\n'), 2000)}`
  }
  if (event.type === 'assistant/message') {
    return `Assistant: ${clip((event.data?.content || []).filter(block => block.type === 'text').map(block => block.text).join('\n'), 1500)}`
  }
  if (includeToolActivity && event.type === 'tool/call') {
    return `Tool call: ${event.data?.name || 'unknown'} ${clip(event.data?.arguments || '', 300)}`
  }
  if (includeToolActivity && event.type === 'tool/result') {
    const text = (event.data?.message?.content || []).filter(block => block.type === 'text').map(block => block.text).join('\n')
    return `Tool result: ${clip(text, 500)}`
  }
  return ''
}

function buildTranscript(events, config) {
  return events
    .map(event => summarizeEvent(event, config.includeToolActivity))
    .filter(Boolean)
    .join('\n')
    .slice(-config.maxInputChars)
}

function readOptional(deps, path) {
  try {
    return deps.readFileSafe(path)
  } catch {
    return ''
  }
}

function maintenancePrompt(kind, config) {
  const toolRule = `You may use the read-only tools
(memory_search, memory_get, memory_history_list, memory_history_read)
ONLY when the supplied context is insufficient. Do not browse history by
default; tools are read-only and must not write files.`
  const rules = {
    session: `You maintain a private memory journal for a single user.
You are NOT talking to the user. Return JSON only:
{
  "daily": string | null,
  "user": { "add": string[], "remove": string[] } | null
}
Rules:
- daily: a concise Markdown section to APPEND to today's diary, or null.
  The daily entry is the source of truth for this conversation; a later
  consolidation step reads it to update MEMORY.md.
- user: autonomously decide whether this conversation contains something that
  should update USER.md (the user's stable profile/preferences).
  - "add": 0-3 bullets of facts/preferences the user explicitly stated.
  - "remove": exact existing USER.md lines the user explicitly corrected or retracted.
  - If nothing durable or explicit, return null. Do not infer from one-off remarks.
- Do not repeat facts already present in the supplied diary, MEMORY, or USER.
- Do not invent; only use the supplied conversation.
- ${toolRule}
- Never write files yourself; return the result as JSON.
- Do not write SOUL.md or MEMORY.md here; they are read-only context.
- No secrets, API keys, tokens, passwords, or private credentials.
- Match the language of the conversation; keep it short.`,
    daily: `You maintain one day's diary and the user's long-term MEMORY.md.
You are not talking to the user. Return JSON only:
{ "daily": string, "memory": string }
Rules:
- daily: compress the raw day diary.
  - Preserve every concrete fact, decision, number, date, name, and conclusion.
  - Remove repetition, greetings, and process chatter.
  - Keep the original language and Markdown headings.
  - Target length <= ${config.daily.maxChars} characters.
- memory: rewrite MEMORY.md from the existing MEMORY.md + the raw daily.
  - Deduplicate and merge synonymous facts.
  - Keep durable facts, preferences, decisions, identities, recurring patterns.
  - Remove stale, one-off, redundant, or low-value lines.
  - Preserve the exact pinned block:
    <!-- pinned:start --> ... <!-- pinned:end -->
    It must appear verbatim in your output.
  - Target length <= ${config.memory.maxChars} characters.
- Do not invent; only use the supplied content.
- ${toolRule}
- No secrets or credentials.`,
    user: `You consolidate a user's USER.md profile.
Return JSON only: { "user": string }
Rules:
- Merge the existing USER.md with stable facts from this week's daily notes.
- Merge duplicate or synonymous preferences.
- Keep stable facts the user explicitly stated.
- If the user changed a preference, keep the latest explicit statement and
  drop the superseded one.
- Remove stale temporary information.
- Do not store secrets, credentials, or private tokens.
- Preserve the exact pinned block verbatim.
- Target length <= ${config.user.maxChars} characters.
- Do not invent; do not infer preferences the user never stated.
- ${toolRule}`,
    weekly: `You write one weekly journal entry from daily notes. Return JSON only:
{ "weekly": string }
Rules:
- Preserve facts, decisions, numbers, dates, names.
- Do not invent; only use the supplied content.
- ${toolRule}`,
    monthly: `You write one monthly journal from the supplied daily notes and weekly summaries.
You are not talking to the user. Return JSON only: { "monthly": string }
Rules:
- Synthesize the month: major themes, decisions, progress, open items, recurring patterns.
- Preserve concrete facts, numbers, dates, names.
- Do not repeat day-by-day detail; the daily notes are the detail layer.
- If weekly summaries exist, use them as the skeleton and fill gaps from daily notes.
- Target length <= ${config.monthly.maxChars} characters.
- Do not invent; only use the supplied content.
- ${toolRule}
- No secrets or credentials.`,
  }
  return rules[kind]
}

function buildSessionTask(runtime, session, events) {
  const config = runtime.config
  const deps = runtime.deps
  const dataDir = runtime.dataDir
  const last = lastEventOf(events)
  const eventDate = new Date(Number(last?.time) || Date.now())
  const daily = readOptional(deps, deps.dailyPath(eventDate))
  const soul = readOptional(deps, join(dataDir, 'SOUL.md'))
  const user = readOptional(deps, join(dataDir, 'USER.md'))
  const memory = readOptional(deps, join(dataDir, 'MEMORY.md'))
  return {
    kind: 'session',
    cwd: session.header.cwd,
    system: maintenancePrompt('session', config),
    user: `Date: ${localDate(eventDate)} (local time)
Session: ${session.id}
New conversation since last maintenance:
${buildTranscript(events, config)}

Existing today's diary:
${clip(daily, config.daily.maxChars) || '(empty)'}

Existing SOUL.md (persona/tone; read-only):
${clip(soul, config.maxInputChars) || '(empty)'}

Existing USER.md (preferences/background):
${clip(user, config.user.maxChars) || '(empty)'}

Existing MEMORY.md (for dedup only):
${clip(memory, config.memory.maxChars) || '(empty)'}`,
    toSeq: session.seq,
    date: eventDate,
    agentPreset: session.header.agentPreset,
  }
}

function buildDailyTask(runtime, date) {
  const config = runtime.config
  const deps = runtime.deps
  const dataDir = runtime.dataDir
  const daily = readOptional(deps, deps.dailyPath(date))
  if (!daily) return undefined
  return {
    kind: 'daily',
    date,
    system: maintenancePrompt('daily', config),
    user: `Daily raw:
${clip(daily, config.maxInputChars)}

Existing MEMORY.md:
${clip(readOptional(deps, join(dataDir, 'MEMORY.md')), config.memory.maxChars) || '(empty)'}

Read-only context (do not rewrite):
SOUL.md: ${clip(readOptional(deps, join(dataDir, 'SOUL.md')), config.maxInputChars) || '(empty)'}
USER.md: ${clip(readOptional(deps, join(dataDir, 'USER.md')), config.user.maxChars) || '(empty)'}`,
  }
}

function buildUserTask(runtime, weekLabel, weekDailies) {
  const config = runtime.config
  const dataDir = runtime.dataDir
  return {
    kind: 'user',
    system: maintenancePrompt('user', config),
    user: `Week: ${weekLabel}
Existing USER.md: ${clip(readOptional(runtime.deps, join(dataDir, 'USER.md')), config.user.maxChars) || '(empty)'}
This week's daily notes:
${clip(weekDailies, config.maxInputChars)}
Read-only context (do not rewrite):
SOUL.md: ${clip(readOptional(runtime.deps, join(dataDir, 'SOUL.md')), config.maxInputChars) || '(empty)'}
MEMORY.md: ${clip(readOptional(runtime.deps, join(dataDir, 'MEMORY.md')), config.memory.maxChars) || '(empty)'}`,
  }
}

function buildWeeklyTask(runtime, weekLabel, weekDailies) {
  const config = runtime.config
  const dataDir = runtime.dataDir
  return {
    kind: 'weekly',
    system: maintenancePrompt('weekly', config),
    user: `ISO week ${weekLabel}; daily notes:
${clip(weekDailies, config.maxInputChars)}
Read-only context (do not rewrite):
SOUL.md: ${clip(readOptional(runtime.deps, join(dataDir, 'SOUL.md')), config.maxInputChars) || '(empty)'}
USER.md: ${clip(readOptional(runtime.deps, join(dataDir, 'USER.md')), config.user.maxChars) || '(empty)'}
MEMORY.md: ${clip(readOptional(runtime.deps, join(dataDir, 'MEMORY.md')), config.memory.maxChars) || '(empty)'}`,
  }
}

function buildMonthlyTask(runtime, monthKey, monthDailies, weeklies) {
  const config = runtime.config
  const dataDir = runtime.dataDir
  return {
    kind: 'monthly',
    system: maintenancePrompt('monthly', config),
    user: `Month: ${monthKey}
Daily notes:
${clip(monthDailies, config.maxInputChars)}
Weekly notes:
${clip(weeklies, config.maxInputChars)}
Read-only context (do not rewrite):
SOUL.md: ${clip(readOptional(runtime.deps, join(dataDir, 'SOUL.md')), config.maxInputChars) || '(empty)'}
USER.md: ${clip(readOptional(runtime.deps, join(dataDir, 'USER.md')), config.user.maxChars) || '(empty)'}
MEMORY.md: ${clip(readOptional(runtime.deps, join(dataDir, 'MEMORY.md')), config.memory.maxChars) || '(empty)'}`,
  }
}

async function setupAgent(agentCtx, agent, config, task) {
  const presets = agentCtx.get?.('agentPresets')
  if (presets?.mount && config.agentPreset) {
    try {
      await presets.mount(agentCtx, config.agentPreset)
    } catch {
      // Without the preset the subagent has no host read tools; the
      // post-create restriction below will fail closed.
    }
  }
  const systemPrompt = agentCtx.get?.('systemPrompt') ?? agentCtx.systemPrompt
  if (!systemPrompt?.section) throw new Error('maintenance subagent has no systemPrompt service')
  const section = { name: 'memory-maintenance:system', order: 1_000_000, text: task.system, interpolate: false }
  try {
    systemPrompt.section({ ...section, complete: true })
  } catch {
    systemPrompt.section(section)
  }

  const tools = agentCtx.get?.('tools') ?? agentCtx.tools
  if (!tools?.register) throw new Error('maintenance subagent has no tools service')
  if (config.historyTool) await registerHistoryTools(agentCtx, tools, task.dataDir || config.dataDir)
  if (Number.isFinite(config.maxToolCalls) && config.maxToolCalls > 0) {
    let toolCalls = 0
    agentCtx.on?.('session/event', (_session, event) => {
      if (event?.type !== 'tool/call') return
      toolCalls += 1
      if (toolCalls > config.maxToolCalls) agent.cancel({ kind: 'user' })
    })
  }
}

/** Restrict the published subagent to inherited read-only tools. */
function restrictMaintenanceTools(agent) {
  const tools = agent.ctx?.get?.('tools') ?? agent.ctx?.tools
  if (!tools?.restrict) throw new Error('maintenance subagent has no tools service')
  const names = new Set()
  try {
    if (typeof tools.names === 'function') for (const name of tools.names()) names.add(name)
  } catch {
    // Ignore enumeration failures.
  }
  try {
    if (typeof tools.getAll === 'function') for (const tool of tools.getAll()) names.add(tool.name)
  } catch {
    // Ignore enumeration failures.
  }
  // memory_history_* are registered scoped on this agent and are already
  // read-only; restrict() only accepts inherited names.
  const allowed = READ_ONLY_TOOLS.filter(name => names.has(name) && !name.startsWith('memory_history_'))
  if (allowed.length > 0) {
    tools.restrict({ allow: allowed })
    return
  }
  const dangerous = ['write', 'edit', 'apply_patch', 'bash', 'subagent', 'schedule',
    'memory_write', 'mcp__memory-journal__memory_write', 'mcp__memory-journal__memory_weeks_missing_journal',
    'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update']
    .filter(name => names.has(name))
  if (dangerous.length > 0) {
    tools.restrict({ deny: dangerous })
    return
  }
  // No inherited tools were visible; the subagent still has the scoped
  // memory_* / memory_history_* tools registered in setup.
}

function memoryTargetPath(dataDir, target) {
  const value = String(target || '')
  if (value === 'soul' || value === 'user' || value === 'memory') {
    return join(dataDir, { soul: 'SOUL.md', user: 'USER.md', memory: 'MEMORY.md' }[value])
  }
  let match = /^daily:(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (match) {
    const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
    if (date.getFullYear() === Number(match[1]) && date.getMonth() === Number(match[2]) - 1 && date.getDate() === Number(match[3])) {
      return join(dataDir, 'memory', `${match[1]}-${match[2]}`, `${match[1]}-${match[2]}-${match[3]}.md`)
    }
    return undefined
  }
  if (value === 'daily') return memoryTargetPath(dataDir, `daily:${localDate(new Date())}`)
  match = /^weekly:(\d{4})-W(\d{2})$/.exec(value)
  if (match) {
    const week = Number(match[2])
    if (week >= 1 && week <= 53) return join(dataDir, 'memory', 'weekly', `${match[1]}-W${match[2]}.md`)
    return undefined
  }
  if (value === 'weekly') {
    const now = new Date()
    const week = previousIsoWeekHelper(now)
    return memoryTargetPath(dataDir, `weekly:${week.isoYear}-W${String(week.isoWeek).padStart(2, '0')}`)
  }
  match = /^monthly:(\d{4})-(\d{2})$/.exec(value)
  if (match) return join(dataDir, 'memory', 'monthly', `${match[1]}-${match[2]}.md`)
  return undefined
}

function previousIsoWeekHelper(date) {
  const value = new Date(date.getFullYear(), date.getMonth(), date.getDate())
  const day = (value.getDay() + 6) % 7
  value.setDate(value.getDate() - day - 3)
  const isoYear = value.getFullYear()
  const firstThursday = new Date(isoYear, 0, 4)
  const firstDay = (firstThursday.getDay() + 6) % 7
  firstThursday.setDate(firstThursday.getDate() - firstDay + 3)
  const isoWeek = 1 + Math.round((value - firstThursday) / (7 * 24 * 3600 * 1000))
  return { isoYear, isoWeek }
}

function listMemoryFiles(dataDir) {
  const files = new Set(['SOUL.md', 'USER.md', 'MEMORY.md'].map(name => join(dataDir, name)))
  const dailyRoot = join(dataDir, 'memory')
  if (existsSync(dailyRoot)) {
    for (const name of readdirSync(dailyRoot)) {
      if (!/^\d{4}-\d{2}$/.test(name)) continue
      const dir = join(dailyRoot, name)
      for (const file of readdirSync(dir)) if (file.endsWith('.md')) files.add(join(dir, file))
    }
    for (const sub of ['weekly', 'monthly']) {
      const dir = join(dailyRoot, sub)
      if (!existsSync(dir)) continue
      for (const file of readdirSync(dir)) if (file.endsWith('.md')) files.add(join(dir, file))
    }
  }
  return [...files]
}

function registerMemoryTools(tools, defineTool, dataDir) {
  const register = tool => {
    try { tools.register(tool) } catch { /* duplicate/incompatible: keep the host tool */ }
  }
  register(defineTool({
    name: 'memory_get',
    description: 'Read one memory file. target: soul, user, memory, daily[:YYYY-MM-DD], weekly[:YYYY-Www], monthly:YYYY-MM. Use only when the supplied context is insufficient.',
    parameters: {
      target: { type: 'string', required: true, description: 'File target.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { target: { type: 'string' }, content: { type: 'string' } },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async args => {
      const target = String(args.target)
      const path = memoryTargetPath(dataDir, target)
      if (!path) throw new Error(`unknown target: ${target}`)
      return { target, content: readOptional({ readFileSafe: path => { try { return readFileSync(path, 'utf8') } catch { return '' } } }, path) }
    },
  }))

  register(defineTool({
    name: 'memory_search',
    description: 'Search MEMORY.md, daily, weekly and monthly files for a literal string. Use only when the supplied context is insufficient.',
    parameters: {
      query: { type: 'string', required: true, description: 'Literal text to find.' },
      limit: { type: 'number', description: 'Maximum matches; defaults to 40.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          matches: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: { file: { type: 'string' }, line: { type: 'number' }, text: { type: 'string' } },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async args => {
      const query = String(args.query || '')
      if (!query) return { matches: [] }
      const limit = Number.isFinite(args.limit) ? Math.max(1, Math.min(200, args.limit)) : 40
      const matches = []
      for (const path of listMemoryFiles(dataDir)) {
        const text = readOptional({ readFileSafe: file => { try { return readFileSync(file, 'utf8') } catch { return '' } } }, path)
        if (!text) continue
        const lines = text.split('\n')
        for (let index = 0; index < lines.length; index += 1) {
          if (!lines[index].toLowerCase().includes(query.toLowerCase())) continue
          matches.push({ file: path.slice(dataDir.length + 1), line: index + 1, text: clip(lines[index], 300) })
          if (matches.length >= limit) return { matches }
        }
      }
      return { matches }
    },
  }))
}

async function registerHistoryTools(agentCtx, tools, dataDir) {
  let defineTool
  try {
    ({ defineTool } = await import('@deepseek-ai/dsh-tools'))
  } catch {
    return
  }
  if (typeof defineTool !== 'function') return
  registerMemoryTools(tools, defineTool, dataDir)
  const persistence = agentCtx.get?.('sessionPersistence')
  if (!persistence?.list || !persistence?.open) return

  tools.register(defineTool({
    name: 'memory_history_list',
    description: 'List stored conversation sessions (id, cwd, createdAt, origin). Subagent and side sessions are omitted. Use only when the supplied context is insufficient.',
    parameters: {
      limit: { type: 'number', description: 'Maximum sessions to return; defaults to 30.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sessions: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                cwd: { type: 'string' },
                createdAt: { type: 'number' },
                origin: { type: 'string' },
              },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async args => {
      const limit = Number.isFinite(args?.limit) ? Math.max(1, Math.min(100, args.limit)) : 30
      const snapshots = await persistence.list()
      return {
        sessions: snapshots
          .filter(snapshot => snapshot.header?.origin !== 'subagent' && snapshot.header?.origin !== 'side')
          .sort((a, b) => (b.header?.createdAt || 0) - (a.header?.createdAt || 0))
          .slice(0, limit)
          .map(snapshot => ({
            id: String(snapshot.header?.id),
            cwd: snapshot.header?.cwd || '',
            createdAt: Number(snapshot.header?.createdAt) || 0,
            origin: snapshot.header?.origin || 'ordinary',
          })),
      }
    },
  }))

  tools.register(defineTool({
    name: 'memory_history_read',
    description: 'Read a stored conversation session as a short text transcript. Use only when the supplied context is insufficient.',
    parameters: {
      sessionId: { type: 'string', required: true, description: 'Session id from memory_history_list.' },
      fromSeq: { type: 'number', description: 'First event seq; defaults to 0.' },
      length: { type: 'number', description: 'Maximum events; defaults to 200.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sessionId: { type: 'string' },
          events: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async args => {
      const sessionId = String(args.sessionId)
      const handle = await persistence.open(sessionId, 'read')
      try {
        const fromSeq = Number.isFinite(args.fromSeq) ? Math.max(0, args.fromSeq) : 0
        const length = Number.isFinite(args.length) ? Math.max(1, Math.min(500, args.length)) : 200
        const { events } = await handle.read(fromSeq, length)
        return {
          sessionId,
          events: events.map(event => summarizeEvent(event, true)).filter(Boolean).join('\n').slice(0, 8000),
        }
      } finally {
        await handle.close()
      }
    },
  }))
}

function lastAssistantText(session) {
  let messages
  try {
    messages = session.deriveMessages()
  } catch {
    return ''
  }
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message.role !== 'assistant') continue
    const text = (message.content || []).filter(block => block.type === 'text').map(block => block.text).join('\n').trim()
    if (text) return text
  }
  return ''
}

function withTimeout(promise, timeoutMs, onTimeout) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try { onTimeout?.() } catch { /* best-effort cancellation */ }
      reject(new Error('maintenance subagent timed out'))
    }, timeoutMs)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

async function runSubagent(scope, config, route, task, dataDir) {
  const agents = scope.get?.('agents') ?? scope.agents
  if (!agents?.create) throw new Error('agents service unavailable')
  const sessionId = `${MAINT_SESSION_PREFIX}${randomUUID()}`
  task.dataDir = dataDir
  task.usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
  let handle
  try {
    handle = await agents.create({
      sessionId,
      meta: { origin: 'subagent', delegationDepth: 1, ...(task.cwd ? { cwd: task.cwd } : {}), ...(task.agentPreset || config.agentPreset ? { agentPreset: task.agentPreset || config.agentPreset } : {}) },
      agentOptions: {
        ...(route?.provider ? { provider: route.provider } : {}),
        ...(route?.model ? { model: route.model } : {}),
        maxTokens: config.maxOutputTokens,
      },
      setup: (agentCtx, agent) => setupAgent(agentCtx, agent, config, task),
    })
    restrictMaintenanceTools(handle.agent)
    const llm = await import('@deepseek-ai/dsh-llm').catch(() => undefined)
    const message = typeof llm?.createUserMessage === 'function'
      ? llm.createUserMessage({ content: [{ type: 'text', text: task.user }], source: { kind: 'user' } })
      : { role: 'user', content: [{ type: 'text', text: task.user }], source: { kind: 'user' } }
    handle.agent.followup(message)
    await withTimeout(handle.agent.whenIdle(), config.subagentTimeoutMs, () => handle.agent.cancel({ kind: 'user' }))
    try {
      if (handle.agent.session?.readEvents) {
        const events = await handle.agent.session.readEvents(0, handle.agent.session.seq)
        for (const event of events) {
          if (event.type === 'assistant/message' && event.data?.usage) addUsage(task.usage, event.data.usage)
        }
      }
    } catch {
      // Usage accounting is best-effort.
    }
    const text = lastAssistantText(handle.agent.session)
    if (!text) throw new Error('maintenance subagent produced no assistant text')
    return text
  } finally {
    if (handle) {
      try { await handle.dispose() } catch { /* teardown is best-effort */ }
    }
    await cleanupMaintenanceSession(scope, sessionId, config.keepSessions)
  }
}

async function cleanupMaintenanceSession(scope, sessionId, keepSessions) {
  if (!sessionId.startsWith(MAINT_SESSION_PREFIX)) return
  const persistence = scope.get?.('sessionPersistence')
  if (!persistence?.list) return
  try {
    const snapshots = (await persistence.list())
      .filter(snapshot => String(snapshot.header?.id || '').startsWith(MAINT_SESSION_PREFIX))
      .sort((a, b) => (b.header?.createdAt || 0) - (a.header?.createdAt || 0))
    const cutoff = Date.now() - 7 * 24 * 3600 * 1000
    for (const [index, snapshot] of snapshots.entries()) {
      if (index < keepSessions && (snapshot.header?.createdAt || 0) >= cutoff) continue
      const location = snapshot.location?.path
      if (!location || !location.includes(`${sep}sessions${sep}`)) continue
      if (!String(snapshot.header?.id || '').startsWith(MAINT_SESSION_PREFIX)) continue
      try {
        rmSync(dirname(location), { recursive: true, force: true })
      } catch {
        // Best-effort cleanup.
      }
    }
  } catch {
    // Persistence listing is optional.
  }
}

function recordError(state, sessionId, error) {
  const entry = state.sessions[sessionId] ?? (state.sessions[sessionId] = { lastProcessedSeq: 0, attempts: 0 })
  entry.attempts = (entry.attempts || 0) + 1
  entry.lastError = error instanceof Error ? error.message : String(error)
  const delay = Math.min(60 * 60 * 1000, 60_000 * (2 ** Math.min(entry.attempts - 1, 6)))
  entry.nextRetryAt = Date.now() + delay
  return entry
}

function applyUserDelta(runtime, delta) {
  if (!delta) return false
  const path = join(runtime.dataDir, 'USER.md')
  const before = readOptional(runtime.deps, path)
  let after = before
  for (const line of delta.remove || []) {
    after = after.split('\n').filter(existing => existing.trim() !== line.trim()).join('\n')
  }
  const additions = (delta.add || []).filter(line => line && !after.includes(line))
  if (additions.length > 0) {
    after = `${after.trimEnd()}${after.trim() ? '\n' : ''}${additions.join('\n')}\n`
  }
  if (after === before) return false
  if (before) {
    const dir = versionDir(runtime.dataDir, 'USER')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${stamp()}.md`), before)
    pruneVersions(dir, runtime.config.user.keepVersions)
  }
  runtime.deps.writeFileAtomic(path, after)
  return true
}

function applyDailyAndMemory(runtime, task, result) {
  const dataDir = runtime.dataDir
  const dailyTarget = runtime.deps.dailyPath(task.date)
  const memoryTarget = join(dataDir, 'MEMORY.md')
  const oldDaily = readOptional(runtime.deps, dailyTarget)
  const oldMemory = readOptional(runtime.deps, memoryTarget)
  if (!validatePinned(oldMemory, result.memory)) throw new Error('MEMORY pinned block was not preserved')
  try {
    writeVersioned(runtime, 'daily', dailyTarget, result.daily, task.date)
    writeVersioned(runtime, 'MEMORY', memoryTarget, result.memory)
  } catch (error) {
    runtime.deps.writeFileAtomic(dailyTarget, oldDaily)
    runtime.deps.writeFileAtomic(memoryTarget, oldMemory)
    throw error
  }
}

function readWeekDailies(runtime, isoYear, isoWeek) {
  const monday = typeof runtime.deps.mondayOfIsoWeek === 'function'
    ? runtime.deps.mondayOfIsoWeek(isoYear, isoWeek)
    : (() => {
        const value = new Date(isoYear, 0, 4)
        const day = (value.getDay() + 6) % 7
        value.setDate(value.getDate() - day + (isoWeek - 1) * 7)
        return value
      })()
  const parts = []
  for (let i = 0; i < 7; i += 1) {
    const date = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + i)
    const text = readOptional(runtime.deps, runtime.deps.dailyPath(date))
    if (text) parts.push(`## ${localDate(date)}\n${text}`)
  }
  return parts.join('\n\n')
}

function readMonthDailies(runtime, monthKey) {
  const [year, month] = monthKey.split('-').map(Number)
  const dir = join(runtime.dataDir, 'memory', `${year}-${String(month).padStart(2, '0')}`)
  if (!existsSync(dir)) return ''
  return readdirSync(dir)
    .filter(name => /^\d{4}-\d{2}-\d{2}\.md$/.test(name))
    .sort()
    .map(name => `## ${name.slice(0, 10)}\n${readOptional(runtime.deps, join(dir, name))}`)
    .join('\n\n')
}

function readMonthWeeklies(runtime, monthKey) {
  const [year, month] = monthKey.split('-').map(Number)
  const dir = join(runtime.dataDir, 'memory', 'weekly')
  if (!existsSync(dir)) return ''
  return readdirSync(dir)
    .filter(name => name.endsWith('.md'))
    .sort()
    .map(name => readOptional(runtime.deps, join(dir, name)))
    .filter(Boolean)
    .join('\n\n')
}

async function maintainSession(runtime, task, sessionId, toSeq) {
  const route = task.route
  const text = await runSubagent(runtime.scope, runtime.config, route, task, runtime.dataDir)
  const result = parseMaintenanceOutput(text, task.kind)
  if (task.kind === 'daily') {
    if (!result.daily || !result.memory) throw new Error('empty daily result')
    if (result.daily.length > runtime.config.daily.maxChars * 1.2) throw new Error('compressed daily too long')
    if (result.memory.length > runtime.config.memory.maxChars * 1.2) throw new Error('consolidated MEMORY too long')
    return result
  }
  if (task.kind === 'user') {
    if (!result.user) throw new Error('empty USER result')
    if (result.user.length > runtime.config.user.maxChars * 1.2) throw new Error('consolidated USER too long')
    return result
  }
  return result
}

async function runMaintenance(runtime, kind, task, meta = {}) {
  const route = task.route
  let text
  try {
    text = typeof runtime.runTask === 'function'
      ? await runtime.runTask(kind, task)
      : await runSubagent(runtime.scope, runtime.config, route, task, runtime.dataDir)
  } finally {
    if (task.usage) recordUsage(runtime, task.usage)
  }
  const result = parseMaintenanceOutput(text, kind)
  if (kind === 'weekly' && !result.weekly) throw new Error('empty weekly result')
  if (kind === 'monthly' && !result.monthly) throw new Error('empty monthly result')
  return result
}

async function runDailyMaintenance(runtime, now) {
  const maintenance = runtime.config
  if (!maintenance.enabled) return
  const clock = parseClock(maintenance.daily.compactAt)
  if (!reachedClock(now, clock)) return
  const target = localDate(previousDay(now))
  if (runtime.state.dailyMaintenance.lastCompletedDay === target) return
  const task = buildDailyTask(runtime, previousDay(now))
  if (!task) {
    runtime.state.dailyMaintenance.lastCompletedDay = target
    saveState(runtime)
    return
  }
  task.route = selectRoute(undefined, maintenance, runtime.state)
  if (!task.route) return
  try {
    const result = await runMaintenance(runtime, 'daily', task)
    const dailyTarget = runtime.deps.dailyPath(previousDay(now))
    const memoryTarget = join(runtime.dataDir, 'MEMORY.md')
    await runtime.deps.withWriteLock(runtime.dataDir, () => {
      const oldMemory = readOptional(runtime.deps, memoryTarget)
      if (!validatePinned(oldMemory, result.memory)) throw new Error('MEMORY pinned block was not preserved')
      const oldDaily = readOptional(runtime.deps, dailyTarget)
      try {
        writeVersioned(runtime, 'daily', dailyTarget, result.daily, target)
        writeVersioned(runtime, 'MEMORY', memoryTarget, result.memory)
      } catch (error) {
        runtime.deps.writeFileAtomic(dailyTarget, oldDaily)
        runtime.deps.writeFileAtomic(memoryTarget, oldMemory)
        throw error
      }
      runtime.state.dailyMaintenance.lastCompletedDay = target
      runtime.state.dailyMaintenance.lastError = undefined
      recordUpdate(runtime, now)
      recordRoute(runtime.state, task.route)
      saveState(runtime)
    })
  } catch (error) {
    runtime.state.dailyMaintenance.lastError = error instanceof Error ? error.message : String(error)
    saveState(runtime)
  }
}

async function runUserMaintenance(runtime, now) {
  const maintenance = runtime.config
  const clock = parseWeeklyClock(maintenance.user.consolidateAt)
  if (!reachedWeekly(now, clock)) return
  const week = runtime.deps.previousIsoWeek(now)
  const label = runtime.deps.weeklyLabel(week.isoYear, week.isoWeek)
  if (runtime.state.user.lastConsolidatedWeek === label) return
  const dailies = readWeekDailies(runtime, week.isoYear, week.isoWeek)
  if (!dailies) {
    runtime.state.user.lastConsolidatedWeek = label
    saveState(runtime)
    return
  }
  const task = buildUserTask(runtime, label, dailies)
  task.route = selectRoute(undefined, maintenance, runtime.state)
  if (!task.route) return
  try {
    const result = await runMaintenance(runtime, 'user', task)
    await runtime.deps.withWriteLock(runtime.dataDir, () => {
      const target = join(runtime.dataDir, 'USER.md')
      const before = readOptional(runtime.deps, target)
      if (!validatePinned(before, result.user)) throw new Error('USER pinned block was not preserved')
      writeVersioned(runtime, 'USER', target, result.user)
      runtime.state.user.lastConsolidatedWeek = label
      runtime.state.user.lastError = undefined
      recordUpdate(runtime, now)
      recordRoute(runtime.state, task.route)
      saveState(runtime)
    })
  } catch (error) {
    runtime.state.user.lastError = error instanceof Error ? error.message : String(error)
    saveState(runtime)
  }
}

async function runWeeklyJournal(runtime, now) {
  if (!runtime.config.weekly) return
  const week = runtime.deps.previousIsoWeek(now)
  const label = runtime.deps.weeklyLabel(week.isoYear, week.isoWeek)
  if (runtime.state.weekly.lastCompletedWeek === label) return
  const dailies = readWeekDailies(runtime, week.isoYear, week.isoWeek)
  if (!dailies) {
    runtime.state.weekly.lastCompletedWeek = label
    saveState(runtime)
    return
  }
  const target = runtime.deps.weeklyPath(runtime.dataDir, week.isoYear, week.isoWeek)
  if (existsSync(target)) {
    runtime.state.weekly.lastCompletedWeek = label
    saveState(runtime)
    return
  }
  const task = buildWeeklyTask(runtime, label, dailies)
  task.route = selectRoute(undefined, runtime.config, runtime.state)
  if (!task.route) return
  try {
    const result = await runMaintenance(runtime, 'weekly', task)
    await runtime.deps.withWriteLock(runtime.dataDir, () => {
      if (!existsSync(target)) {
        runtime.deps.writeFileAtomic(target, `${result.weekly.trim()}\n`)
        recordUpdate(runtime, now)
      }
      runtime.state.weekly.lastCompletedWeek = label
      runtime.state.weekly.lastError = undefined
      recordRoute(runtime.state, task.route)
      saveState(runtime)
    })
  } catch (error) {
    runtime.state.weekly.lastError = error instanceof Error ? error.message : String(error)
    saveState(runtime)
  }
}

async function runMonthly(runtime, now) {
  const clock = parseMonthlyClock(runtime.config.monthly.consolidateAt)
  if (!reachedMonthly(now, clock)) return
  const monthKey = previousMonthKey(now)
  if (runtime.state.monthly.lastCompletedMonth === monthKey) return
  const dailies = readMonthDailies(runtime, monthKey)
  const weeklies = runtime.config.monthly.includeWeekly ? readMonthWeeklies(runtime, monthKey) : ''
  if (!dailies && !weeklies) {
    runtime.state.monthly.lastCompletedMonth = monthKey
    saveState(runtime)
    return
  }
  const [year, month] = monthKey.split('-').map(Number)
  const target = monthlyPath(runtime.dataDir, year, month)
  if (existsSync(target)) {
    runtime.state.monthly.lastCompletedMonth = monthKey
    saveState(runtime)
    return
  }
  const task = buildMonthlyTask(runtime, monthKey, dailies, weeklies)
  task.route = selectRoute(undefined, runtime.config, runtime.state)
  if (!task.route) return
  try {
    const result = await runMaintenance(runtime, 'monthly', task)
    await runtime.deps.withWriteLock(runtime.dataDir, () => {
      if (!existsSync(target)) {
        runtime.deps.writeFileAtomic(target, `${result.monthly.trim()}\n`)
        recordUpdate(runtime, now)
      }
      runtime.state.monthly.lastCompletedMonth = monthKey
      runtime.state.monthly.lastError = undefined
      recordRoute(runtime.state, task.route)
      saveState(runtime)
    })
  } catch (error) {
    runtime.state.monthly.lastError = error instanceof Error ? error.message : String(error)
    saveState(runtime)
  }
}

async function maintainLiveSession(runtime, session, events, toSeq, now = new Date()) {
  const route = selectRoute(session, runtime.config, runtime.state)
  if (!route) {
    recordError(runtime.state, session.id, new Error('no maintenance model route'))
    saveState(runtime)
    return
  }
  const task = buildSessionTask(runtime, session, events)
  task.route = route
  try {
    const result = await runMaintenance(runtime, 'session', task)
    await runtime.deps.withWriteLock(runtime.dataDir, () => {
      const dailyTarget = runtime.deps.dailyPath(task.date || new Date())
      let updated = false
      if (result.daily) updated = appendText(runtime, dailyTarget, result.daily) || updated
      if (result.user) updated = applyUserDelta(runtime, result.user) || updated
      if (updated) recordUpdate(runtime, now)
      runtime.state.sessions[session.id] = {
        ...(runtime.state.sessions[session.id] || {}),
        lastProcessedSeq: toSeq,
        lastProcessedAt: Date.now(),
        lastError: undefined,
        attempts: 0,
        nextRetryAt: 0,
      }
      recordRoute(runtime.state, route)
      saveState(runtime)
    })
  } catch (error) {
    recordError(runtime.state, session.id, error)
    saveState(runtime)
  }
}

/** One maintenance pass. Exported for deterministic tests. */
export async function runMaintenanceTick(runtime, now = new Date()) {
  if (!runtime.config.enabled || runtime.running) return
  runtime.running = true
  try {
    const scopes = typeof runtime.deps.readScopes === 'function'
      ? runtime.deps.readScopes(runtime.dataDir)
      : { global: true, workspace: {}, session: {} }
    const anyMemoryEnabled = scopes.global === true
      || Object.values(scopes.workspace || {}).some(Boolean)
      || Object.values(scopes.session || {}).some(Boolean)
    const sessions = runtime.scope.get?.('sessions') ?? runtime.scope.sessions
    const list = typeof sessions?.list === 'function' ? sessions.list() : []
    for (const session of list) {
      if (!isMaintainableSession(session)) continue
      const entry = runtime.state.sessions[session.id] || { lastProcessedSeq: 0 }
      if (typeof runtime.deps.resolveEnabled === 'function') {
        const { enabled } = runtime.deps.resolveEnabled(scopes, {
          sessionId: session.header?.id,
          cwd: session.header?.cwd,
        })
        if (!enabled) {
          // Memory is off for this session: do not maintain it, and skip the
          // disabled period so re-enabling does not replay old history.
          if (session.seq > (entry.lastProcessedSeq || 0)) {
            runtime.state.sessions[session.id] = {
              ...entry,
              lastProcessedSeq: session.seq,
              lastProcessedAt: Date.now(),
            }
            saveState(runtime)
          }
          continue
        }
      }
      if (entry.nextRetryAt && entry.nextRetryAt > now.getTime()) continue
      const toSeq = session.seq
      if (toSeq <= (entry.lastProcessedSeq || 0)) continue
      let events
      try {
        events = await session.readEvents(entry.lastProcessedSeq || 0, toSeq)
      } catch {
        continue
      }
      if (events.length === 0) continue
      const last = lastEventOf(events)
      if (last?.type !== 'turn/end') continue
      if (now.getTime() - (last.time || 0) < runtime.config.idleMinutes * 60_000) continue
      if (realUserTurns(events) < runtime.config.minUserTurns) {
        runtime.state.sessions[session.id] = {
          ...(runtime.state.sessions[session.id] || {}),
          lastProcessedSeq: toSeq,
          lastProcessedAt: Date.now(),
        }
        saveState(runtime)
        continue
      }
      await maintainLiveSession(runtime, session, events, toSeq, now)
    }
    if (anyMemoryEnabled) {
      await runDailyMaintenance(runtime, now)
      await runUserMaintenance(runtime, now)
      await runWeeklyJournal(runtime, now)
      await runMonthly(runtime, now)
    }
  } finally {
    runtime.running = false
  }
}

/** Start the background loop; no-op when the host lacks sessions/agents. */
export function startMaintenanceLoop(scope, dataDir, config, deps) {
  const maintenance = normalizeMaintenance(config.maintenance)
  if (!maintenance.enabled) return
  scope.inject(['sessions', 'agents'], (maintenanceScope) => {
    const runtime = {
      scope: maintenanceScope,
      dataDir,
      config: maintenance,
      deps,
      running: false,
      state: readMaintenanceState(dataDir),
    }
    const tick = () => { void runMaintenanceTick(runtime) }
    const timer = setInterval(tick, 60_000)
    const immediate = setTimeout(tick, 2_000)
    maintenanceScope.effect(() => () => {
      clearInterval(timer)
      clearTimeout(immediate)
    }, 'memory-journal: maintenance loop')
  })
}

export { MAINT_SESSION_PREFIX, DEFAULT_MAINTENANCE, monthlyPath, readMonthDailies, readMonthWeeklies, runSubagent }
