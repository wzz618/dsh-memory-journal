/**
 * dsh-memory-journal (js-shell): forces SOUL.md/USER.md/MEMORY.md and
 * today's diary into every system prompt assembly, and exposes an HTTP API
 * for reading/editing the Markdown memory files. Every route asks the host's
 * `connection` service to admit it first: that service's Host/Origin fence
 * and browser login token are what stop DNS rebinding and cross-site calls —
 * the loopback address alone cannot, because a page open in the user's own
 * browser also reaches this server from 127.0.0.1.
 * Explicit recall/write/journal tools live in the companion py-mcp MCP
 * server, not here — this half only does what requires running inside the
 * Cordis process (systemPrompt injection, webServer).
 *
 * Injection order is deliberate for prompt-cache friendliness: SOUL.md (near
 * static) → USER.md (changes occasionally) → MEMORY.md (grows slowly) →
 * today's diary (changes most often, within a single day). The first three
 * are truncated from the tail (the kept head stays byte-identical as the
 * file grows, so a cached prefix survives); the diary is truncated from the
 * head instead, since it is already the last thing in the string and
 * keeping its most recent entries is more useful than keeping its oldest.
 *
 * Whether injection is actually on for a given turn is NOT read from the
 * static `config.enabled` after first run — it's resolved from scopes.json
 * (session overrides workspace overrides global), a small mutable store
 * this plugin owns itself, mirroring dsh-persona-dafeiyu's own
 * global/workspace/session persona scoping. `config.enabled` only seeds
 * scopes.json's initial global default the first time it's created.
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readMaintenanceState, startMaintenanceLoop } from './maintenance.js'

const SECTION_NAME = 'memory-journal:context'
const NUMBER_FIELDS = ['order', 'injectionBudgetChars', 'nightHour']
const TRACKED_FILES = ['SOUL.md', 'USER.md', 'MEMORY.md']

// Addressing used by the /file and /entries HTTP API, deliberately the same
// target vocabulary py-mcp's MemoryStore uses (soul/user/memory/daily:.../
// weekly:...) so the two halves of this plugin never drift into two
// different naming schemes for the same files.
const SIMPLE_TARGETS = { soul: 'SOUL.md', user: 'USER.md', memory: 'MEMORY.md' }

// Seed content lives as real files under templates/ (not inline string
// literals) so it can be opened and edited directly. SOUL.md's default
// persona text there is adapted from the dsh-persona-dafeiyu plugin (MIT
// License) — see README for attribution.
const TEMPLATES_DIR = fileURLToPath(new URL('../templates/', import.meta.url))

const FALLBACK_CONFIG = {
  '~standard': {
    version: 1,
    vendor: 'dsh-memory-journal',
    validate(value) {
      const issues = []
      const config = {
        enabled: true,
        order: 0,
        injectionBudgetChars: 4000,
        nightHour: 21,
        dataDir: '',
        maintenance: {},
      }
      const input = value && typeof value === 'object' ? value : {}
      if (input.enabled !== undefined) {
        if (typeof input.enabled !== 'boolean') issues.push({ message: 'enabled must be a boolean' })
        else config.enabled = input.enabled
      }
      for (const field of NUMBER_FIELDS) {
        if (input[field] !== undefined) {
          if (!Number.isFinite(input[field]) || input[field] < 0) {
            issues.push({ message: `${field} must be a non-negative number` })
          } else {
            config[field] = input[field]
          }
        }
      }
      if (input.dataDir !== undefined) {
        if (typeof input.dataDir !== 'string') issues.push({ message: 'dataDir must be a string' })
        else config.dataDir = input.dataDir
      }
      if (input.maintenance !== undefined) {
        if (typeof input.maintenance !== 'object' || input.maintenance === null || Array.isArray(input.maintenance)) {
          issues.push({ message: 'maintenance must be an object' })
        } else {
          config.maintenance = input.maintenance
        }
      }
      return issues.length > 0 ? { issues } : { value: config }
    },
  },
}

async function loadConfigSchema() {
  try {
    const loaded = await import('@deepseek-ai/schemastery')
    const z = loaded?.default ?? loaded
    if (typeof z?.object === 'function') {
      return z.object({
        enabled: z.boolean().default(true)
          .description('只在 scopes.json 第一次创建时用作全局默认值（默认开）；此后实际是否注入由 scopes.json（可通过设置页/composer dock 切换）决定，这个字段不再生效'),
        order: z.number().default(0)
          .description('system prompt 段落顺序'),
        injectionBudgetChars: z.number().default(4000)
          .description('SOUL.md/USER.md/MEMORY.md 各自独立的字符预算上限（不是三者总和）；超出时只截断注入副本的结尾，保留开头不变以维持缓存前缀稳定，磁盘原文不受影响'),
        nightHour: z.number().default(21)
          .description('已弃用：仅为兼容旧配置保留。后台维护启用后不再用时间点提示写日记'),
        dataDir: z.string().default('')
          .description('记忆文件目录，留空则使用 $DSH_HOME/storages/dsh-memory-journal（默认 ~/.dsh/storages/dsh-memory-journal）或 DSH_MEMORY_JOURNAL_DATA_DIR'),
        maintenance: z.object({
          enabled: z.boolean().default(false)
            .description('启用后台记忆维护（隐藏只读 subagent 自动整理 daily/MEMORY/USER/周记/月报）'),
          idleMinutes: z.number().default(45)
            .description('会话空闲多少分钟后允许整理'),
          minUserTurns: z.number().default(1)
            .description('待处理事件里至少包含几条真实用户消息'),
          maxInputChars: z.number().default(12000),
          maxOutputTokens: z.number().default(1200),
          provider: z.string().default(''),
          model: z.string().default(''),
          dailyTokenBudget: z.number().default(200000),
          includeToolActivity: z.boolean().default(false),
          weekly: z.boolean().default(true),
          subagentTimeoutMs: z.number().default(120000),
          maxToolCalls: z.number().default(40),
          keepSessions: z.number().default(20),
          historyTool: z.boolean().default(true),
          daily: z.object({
            compactAt: z.string().default('00:05'),
            maxChars: z.number().default(1500),
            keepVersions: z.number().default(30),
          }).default({}),
          memory: z.object({
            maxChars: z.number().default(4000),
            keepVersions: z.number().default(30),
          }).default({}),
          user: z.object({
            consolidateAt: z.string().default('Mon 03:00'),
            maxChars: z.number().default(2000),
            keepVersions: z.number().default(30),
          }).default({}),
          soul: z.object({ auto: z.boolean().default(false) }).default({}),
          monthly: z.object({
            consolidateAt: z.string().default('1 03:00'),
            includeWeekly: z.boolean().default(true),
            maxChars: z.number().default(6000),
            keepVersions: z.number().default(30),
          }).default({}),
        }).default({}),
      })
    }
  } catch {
    // @deepseek-ai/schemastery not resolvable in this host; fall back below.
  }
  return FALLBACK_CONFIG
}

export const name = 'dsh-memory-journal'
export const inject = ['systemPrompt']
export const Config = await loadConfigSchema()

/** DSH's own home-resolution rule (see @deepseek-ai/dsh-home-paths'
 * resolveDshHome): an explicit path wins, then a non-blank `$DSH_HOME`, then
 * `~/.dsh`. Only a fallback — a real host hands the plugin its already
 * resolved `dshHomePath` (see resolveDataDir), so the memory directory
 * follows whatever home the harness itself chose. `.trim()` matters so a
 * blank env var never resolves the home to the current working directory. */
function fallbackResolveDshHome() {
  const fromEnv = process.env.DSH_HOME
  const selected = fromEnv !== undefined && fromEnv.trim().length > 0 ? fromEnv : join(homedir(), '.dsh')
  return resolve(selected)
}

/**
 * Resolves the memory directory. Precedence: the plugin's explicit
 * `dataDir`, then `$DSH_MEMORY_JOURNAL_DATA_DIR` (py-mcp's only override,
 * and the one both halves share), then `$DSH_HOME/storages/dsh-memory-journal`
 * — the same `$DSH_HOME/storages/<plugin>` layout dsh-persona-dafeiyu uses,
 * so every DSH plugin's files sit together under one home.
 * @param config - resolved plugin config.
 * @param dshHomePath - the host's `dshHomePath` service when the boot layer
 * provides it (`ctx.get('dshHomePath')`), which joins segments onto the
 * harness home it actually resolved.
 */
export function resolveDataDir(config, dshHomePath) {
  if (config.dataDir) return resolve(config.dataDir)
  if (process.env.DSH_MEMORY_JOURNAL_DATA_DIR) return resolve(process.env.DSH_MEMORY_JOURNAL_DATA_DIR)
  const segments = ['storages', 'dsh-memory-journal']
  if (typeof dshHomePath === 'function') return dshHomePath(...segments)
  return join(fallbackResolveDshHome(), ...segments)
}

/** True when the directory came from the plugin's own defaults rather than an
 * explicit `dataDir` or env override — the only case where copying an older
 * install's files in is what the user means. */
function usesDefaultDataDir(config) {
  return !config.dataDir && !process.env.DSH_MEMORY_JOURNAL_DATA_DIR
}

/** Copies files from a directory tree into another, skipping anything that
 * already exists at the destination. Never modifies or removes the source. */
function copyMissingFiles(from, to) {
  let entries
  try {
    entries = readdirSync(from, { withFileTypes: true })
  } catch {
    return 0
  }
  let copied = 0
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue // lock dirs and stray temp files
    const source = join(from, entry.name)
    const destination = join(to, entry.name)
    if (entry.isDirectory()) {
      copied += copyMissingFiles(source, destination)
      continue
    }
    if (!entry.isFile() || existsSync(destination)) continue
    try {
      mkdirSync(dirname(destination), { recursive: true })
      copyFileSync(source, destination)
      copied += 1
    } catch {
      // An unreadable file stays missing rather than aborting the rest.
    }
  }
  return copied
}

/** One-time carry-over from the pre-0.1.0 default directory
 * (`~/.dsh-memory-journal`) into the current `$DSH_HOME/storages/...` one.
 * Without it, upgrading silently starts a fresh memory directory and the old
 * diaries look lost. Copy, never move: the old directory stays intact. */
function migrateLegacyDataDir(dataDir) {
  const legacyDir = join(homedir(), '.dsh-memory-journal')
  if (!existsSync(legacyDir) || resolve(legacyDir) === resolve(dataDir)) return
  const copied = copyMissingFiles(legacyDir, dataDir)
  if (copied > 0) {
    console.warn(`[dsh-memory-journal] copied ${copied} file(s) from ${legacyDir} to ${dataDir}`)
  }
}

// Shared with py-mcp's MemoryStore, which creates the same directory: without
// one lock across both processes, an append (read-modify-write) and a
// settings-page save can interleave and lose one side's content.
const LOCK_DIRNAME = '.write.lock'
const LOCK_STALE_MS = 30_000
const LOCK_WAIT_MS = 1_000
const LOCK_RETRY_MS = 10

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** Runs `fn` while holding the memory directory's write lock, waiting up to
 * LOCK_WAIT_MS for another process to release it. Exported so the offline
 * verification can exercise stale-lock reclaim without an HTTP server. */
export function withWriteLock(dataDir, fn) {
  mkdirSync(dataDir, { recursive: true })
  const lockPath = join(dataDir, LOCK_DIRNAME)
  const deadline = Date.now() + LOCK_WAIT_MS
  for (;;) {
    try {
      mkdirSync(lockPath)
      break
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      let stale = false
      try {
        stale = Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS
      } catch {
        continue // released between the failed mkdir and the stat
      }
      if (stale) {
        try {
          rmdirSync(lockPath)
        } catch {
          // Another waiter removed it first; the next attempt decides.
        }
        continue
      }
      if (Date.now() >= deadline) {
        const busy = new Error('另一个进程正在写入记忆文件，请稍后重试')
        busy.code = 'WRITE_LOCK_BUSY'
        throw busy
      }
      sleepSync(LOCK_RETRY_MS)
    }
  }
  try {
    return fn()
  } finally {
    try {
      rmdirSync(lockPath)
    } catch {
      // Lost the race to a stale-lock cleanup; the directory is already gone.
    }
  }
}

function readFileSafe(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return ''
  }
}

/** Returns the file's current mtime in milliseconds, or `null` if it does
 * not exist — used as the optimistic-concurrency token for the /file POST
 * endpoint (see targetPath/the webServer handler below). */
function statMtimeMs(path) {
  try {
    return statSync(path).mtimeMs
  } catch {
    return null
  }
}

/** Writes atomically (temp file + rename), preserving a symlink at `path` by
 * writing to what it points at. Exported for the offline verification. */
export function writeFileAtomic(path, content) {
  // Writing through a symlink keeps the link: resolve it first so the
  // replacement names the file it points at, not the link itself.
  let target = path
  try {
    target = realpathSync(path)
  } catch {
    // Not a symlink, or not created yet — write where we were asked to.
  }
  mkdirSync(dirname(target), { recursive: true })
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, content, 'utf8')
  renameSync(tmp, target)
}

/** Creates SOUL.md/USER.md/MEMORY.md with starter content for a data
 * directory that does not exist yet (not lazily on first read) — so they show
 * up in the data directory, and through the /file API, right after install.
 * Each file's starter content is read from templates/<file> next to this
 * package, not embedded as a string literal. Never runs for a directory that
 * already exists, and never overwrites a file that does: a file someone
 * deleted on purpose stays deleted. */
function seedFilesIfMissing(dataDir) {
  for (const file of TRACKED_FILES) {
    const path = join(dataDir, file)
    if (!existsSync(path)) writeFileAtomic(path, readFileSync(join(TEMPLATES_DIR, file), 'utf8'))
  }
}

function scopesPath(dataDir) {
  return join(dataDir, 'scopes.json')
}

function readScopes(dataDir) {
  try {
    const parsed = JSON.parse(readFileSync(scopesPath(dataDir), 'utf8'))
    return {
      global: typeof parsed.global === 'boolean' ? parsed.global : false,
      workspace: parsed.workspace && typeof parsed.workspace === 'object' ? parsed.workspace : {},
      session: parsed.session && typeof parsed.session === 'object' ? parsed.session : {},
    }
  } catch {
    return { global: false, workspace: {}, session: {} }
  }
}

function writeScopes(dataDir, scopes) {
  writeFileAtomic(scopesPath(dataDir), JSON.stringify(scopes, null, 2))
}

/** Creates scopes.json the first time this data directory is seen, seeded
 * from config.enabled as the initial global default. Never overwrites an
 * existing file — once scopes.json exists (including after any dock/API
 * toggle), the static cordis.yml `enabled` field is no longer consulted. */
function seedScopesIfMissing(dataDir, config) {
  if (!existsSync(scopesPath(dataDir))) {
    writeScopes(dataDir, { global: config.enabled, workspace: {}, session: {} })
  }
}

/**
 * Session overrides workspace overrides global — the same "finest wins"
 * three-tier resolution dsh-persona-dafeiyu uses for its own scoping,
 * applied here to "is memory injection on" instead of "which persona".
 * `sessionId`/`cwd` come from the running agent's session header (see
 * buildContextText), not from anything this plugin tracks itself.
 */
export function resolveEnabled(scopes, { sessionId, cwd }) {
  if (sessionId !== undefined && Object.hasOwn(scopes.session, sessionId)) {
    return { enabled: scopes.session[sessionId], level: 'session' }
  }
  if (cwd !== undefined && Object.hasOwn(scopes.workspace, cwd)) {
    return { enabled: scopes.workspace[cwd], level: 'workspace' }
  }
  return { enabled: scopes.global, level: 'global' }
}

/** Local-calendar YYYY-MM-DD, used consistently for the daily file path, the
 * `daily:...` target address, and the /entries listing — never mixed with
 * UTC getters. */
export function isoDate(date) {
  const year = date.getFullYear()
  const month = date.getMonth() + 1
  const day = date.getDate()
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

function monthDir(dataDir, year, month) {
  return join(dataDir, 'memory', `${year}-${String(month).padStart(2, '0')}`)
}

function dailyPath(dataDir, date) {
  return join(monthDir(dataDir, date.getFullYear(), date.getMonth() + 1), `${isoDate(date)}.md`)
}

// ISO 8601 week helpers. Everything here stays in local-calendar time
// (Date's local getters/setters) end to end — never mixed with UTC getters —
// so this agrees with dailyPath's local getFullYear/getMonth/getDate. Using
// setDate() for day arithmetic (not raw millisecond offsets) keeps it
// correct across DST transitions.
function addDays(date, days) {
  const result = new Date(date.getFullYear(), date.getMonth(), date.getDate())
  result.setDate(result.getDate() + days)
  return result
}

export function isoWeekInfo(date) {
  const d = addDays(date, 0)
  const dayNum = (d.getDay() + 6) % 7 // Monday=0..Sunday=6
  d.setDate(d.getDate() - dayNum + 3) // Thursday of this ISO week
  const firstThursday = new Date(d.getFullYear(), 0, 4)
  const firstDayNum = (firstThursday.getDay() + 6) % 7
  firstThursday.setDate(firstThursday.getDate() - firstDayNum + 3)
  const isoWeek = 1 + Math.round((d - firstThursday) / (7 * 24 * 3600 * 1000))
  return { isoYear: d.getFullYear(), isoWeek }
}

export function previousIsoWeek(date) {
  return isoWeekInfo(addDays(date, -7))
}

function mondayOfIsoWeek(isoYear, isoWeek) {
  const simple = new Date(isoYear, 0, 1 + (isoWeek - 1) * 7)
  const dayOfWeek = simple.getDay() || 7 // Sunday=0 -> 7
  simple.setDate(simple.getDate() - dayOfWeek + 1)
  return simple
}

function weeklyLabel(isoYear, isoWeek) {
  return `${isoYear}-W${String(isoWeek).padStart(2, '0')}`
}

function weeklyPath(dataDir, isoYear, isoWeek) {
  return join(dataDir, 'memory', 'weekly', `${weeklyLabel(isoYear, isoWeek)}.md`)
}

function anyDailyNoteExistsInIsoWeek(dataDir, isoYear, isoWeek) {
  const monday = mondayOfIsoWeek(isoYear, isoWeek)
  for (let offset = 0; offset < 7; offset += 1) {
    if (existsSync(dailyPath(dataDir, addDays(monday, offset)))) return true
  }
  return false
}

/** Resolves an API target string to its file path on disk, or `null` when the
 * target is not one this plugin owns. Shared by the /file and /entries
 * handlers so the two endpoints can never disagree about where a target lives.
 * A well-formed but impossible date or ISO week (2026-13-40, 2026-W99) is
 * null too, matching py-mcp's MemoryStore, which rejects those instead of
 * writing an entry under a normalized date. */
export function targetPath(dataDir, target) {
  if (typeof target !== 'string') return null
  if (Object.hasOwn(SIMPLE_TARGETS, target)) return join(dataDir, SIMPLE_TARGETS[target])
  const daily = /^daily:(\d{4})-(\d{2})-(\d{2})$/.exec(target)
  if (daily) {
    const year = Number(daily[1])
    const month = Number(daily[2])
    const day = Number(daily[3])
    const date = new Date(year, month - 1, day)
    const roundTrips = date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day
    return roundTrips ? dailyPath(dataDir, date) : null
  }
  const weekly = /^weekly:(\d{4})-W(\d{2})$/.exec(target)
  if (weekly) {
    const isoWeek = Number(weekly[2])
    if (isoWeek < 1 || isoWeek > 53) return null
    return weeklyPath(dataDir, Number(weekly[1]), isoWeek)
  }
  return null
}

/** Lists every existing daily diary entry (one per real `.md` file under
 * `memory/YYYY-MM/`), newest first. Used by the settings-page journal
 * browser to build its month-grouped list — never guesses at entries that
 * do not exist on disk. */
export function listDailyEntries(dataDir) {
  let monthDirs
  try {
    monthDirs = readdirSync(join(dataDir, 'memory'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^\d{4}-\d{2}$/.test(entry.name))
  } catch {
    return []
  }
  const entries = []
  for (const monthEntry of monthDirs) {
    const dirPath = join(dataDir, 'memory', monthEntry.name)
    let files
    try {
      files = readdirSync(dirPath)
    } catch {
      continue
    }
    for (const file of files) {
      const match = /^(\d{4}-\d{2}-\d{2})\.md$/.exec(file)
      if (match) entries.push({ date: match[1], mtimeMs: statMtimeMs(join(dirPath, file)) })
    }
  }
  entries.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
  return entries
}

/** Lists every existing weekly journal entry (one per real `.md` file under
 * `memory/weekly/`), newest first. */
export function listWeeklyEntries(dataDir) {
  let files
  try {
    files = readdirSync(join(dataDir, 'memory', 'weekly'))
  } catch {
    return []
  }
  const entries = []
  for (const file of files) {
    const match = /^(\d{4})-W(\d{2})\.md$/.exec(file)
    if (match) {
      entries.push({
        isoYear: Number(match[1]),
        isoWeek: Number(match[2]),
        label: `${match[1]}-W${match[2]}`,
        mtimeMs: statMtimeMs(join(dataDir, 'memory', 'weekly', file)),
      })
    }
  }
  entries.sort((a, b) => (a.label < b.label ? 1 : a.label > b.label ? -1 : 0))
  return entries
}

const TRUNCATION_HEAD_MARKER = '\n…(更早内容已截断，完整内容可用 memory_get 查询)…'
const TRUNCATION_TAIL_MARKER = '…(更早内容已截断，完整内容可用 memory_get 查询)…\n'

/** Keeps the beginning of `text` and drops the end once over budget, so the
 * kept prefix never shifts as the file grows — used for SOUL.md/USER.md/
 * MEMORY.md so a cached prompt prefix survives their growth. */
export function truncateKeepingHead(text, budget) {
  if (text.length <= budget) return text
  const keep = Math.max(budget - TRUNCATION_HEAD_MARKER.length, 0)
  return `${text.slice(0, keep)}${TRUNCATION_HEAD_MARKER}`
}

/** Keeps the end of `text` and drops the beginning once over budget — used
 * for today's diary, which is already the last thing injected, so keeping
 * its most recent entries is more useful than keeping its oldest. */
export function truncateKeepingTail(text, budget) {
  if (text.length <= budget) return text
  const keep = Math.max(budget - TRUNCATION_TAIL_MARKER.length, 0)
  return `${TRUNCATION_TAIL_MARKER}${text.slice(text.length - keep)}`
}

/** Keeps a fixed head plus the most recent tail once over budget — used for
 * MEMORY.md, whose stable sections (current state, conventions, entry points)
 * sit at the top and whose newest entries are appended at the bottom. Keeping
 * only the head meant every entry written after the budget filled never
 * reached the model at all; this keeps both ends so recent memory stays
 * visible while the cached prompt prefix (the head) stays stable. */
export function truncateKeepingHeadAndTail(text, budget, headChars = 1600) {
  if (text.length <= budget) return text
  const headKeep = Math.max(Math.min(headChars, Math.floor(budget / 2)), 0)
  const tailKeep = Math.max(budget - headKeep - TRUNCATION_HEAD_MARKER.length, 0)
  return `${text.slice(0, headKeep)}${TRUNCATION_HEAD_MARKER}${text.slice(text.length - tailKeep)}`
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

/**
 * Builds the per-request Cordis plugin. State (the pending-user-edit flag)
 * lives only in this closure's memory for the process lifetime — see the
 * "Known Limitations" section of the README for what that does and does not
 * detect.
 */
export async function apply(ctx, config) {
  // `dshHomePath` is an optional service: the boot layer provides it, but a
  // hand-composed test context may not, so read it through ctx.get.
  const dshHomePath = typeof ctx.get === 'function' ? ctx.get('dshHomePath') : undefined
  const dataDir = resolveDataDir(config, dshHomePath)
  const firstRun = !existsSync(dataDir)
  if (usesDefaultDataDir(config)) migrateLegacyDataDir(dataDir)
  if (firstRun) seedFilesIfMissing(dataDir)
  seedScopesIfMissing(dataDir, config)
  const userEditedPending = new Set()

  // AssembleContext.agent is a documented merge-extension (see
  // @deepseek-ai/dsh-agent's runtime-types.ts) set by assembleContextFor()
  // for every real agent turn; absent only for diagnostic/manual assembly.
  function buildContextText(context) {
    const sessionId = context?.agent?.session?.header?.id
    const cwd = context?.agent?.session?.header?.cwd
    const { enabled } = resolveEnabled(readScopes(dataDir), { sessionId, cwd })
    if (!enabled) return ''

    const now = new Date()
    const parts = []

    for (const file of TRACKED_FILES) {
      const text = readFileSafe(join(dataDir, file))
      if (!text) continue
      // MEMORY.md 是追加式时间线：只保留开头会让新条目永远进不了上下文，所以头部固定、尾部保留最近条目。
      parts.push(file === 'MEMORY.md'
        ? truncateKeepingHeadAndTail(text, config.injectionBudgetChars)
        : truncateKeepingHead(text, config.injectionBudgetChars))
    }

    const diaryText = readFileSafe(dailyPath(dataDir, now))
    if (diaryText) parts.push(truncateKeepingTail(diaryText, config.injectionBudgetChars))

    for (const [target, file] of Object.entries(SIMPLE_TARGETS)) {
      if (userEditedPending.has(target)) {
        parts.push(`（提示：用户刚才通过设置页修改了 ${file}，内容可能已更新。）`)
        userEditedPending.delete(target)
      }
    }
    const todayTarget = `daily:${isoDate(now)}`
    if (userEditedPending.has(todayTarget)) {
      parts.push('（提示：用户刚才通过设置页编辑了今天的日记，内容可能已更新。）')
      userEditedPending.delete(todayTarget)
    }

    parts.push('以上是你的长期记忆，按需自然使用；不要主动提及记忆维护动作。')

    return parts.join('\n\n')
  }

  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: config.order,
    text: buildContextText,
    interpolate: false,
  })

  startMaintenanceLoop(ctx, dataDir, config, {
    dailyPath: (date) => dailyPath(dataDir, date),
    weeklyPath: (dir, year, week) => weeklyPath(dir, year, week),
    previousIsoWeek,
    weeklyLabel,
    anyDailyNoteExistsInIsoWeek,
    mondayOfIsoWeek,
    readFileSafe,
    writeFileAtomic,
    withWriteLock,
    statMtimeMs,
    readScopes,
    resolveEnabled,
  })

  ctx.inject(['webServer', 'connection'], (scope) => {
    /** Answers a request the host's trust fence refuses; true when it did.
     * The fence covers the Host/Origin pair (DNS rebinding, cross-site) and
     * requires the browser's login token, which the loopback address alone
     * does not: any page open in the user's browser calls from 127.0.0.1.
     * `admit` is the connection service's admission entry point across every
     * DSH version this plugin supports; `requestRejection` is not present in
     * all of them, so do not switch to it. */
    // 0.2.3-alpha.4 起 `connection.admit()` 内部会读 `connection.authentication`
    // 服务；Cordis 要求 fiber 访问的每个服务都在 inject 里声明，否则调用会抛
    // `cannot get property "connection.authentication" without inject`。老宿主
    // 没有这个子服务，所以用条件注入：新宿主注入成功后走 authScope，老宿主
    // 保持原来的 scope.connection 路径。子注入在服务器开始监听前完成。
    let admit = (req) => scope.connection.admit(req)
    if (typeof scope.inject === 'function') {
      scope.inject(['connection.authentication'], (authScope) => {
        admit = (req) => authScope.connection.admit(req)
      })
    }
    const rejected = (req, res) => {
      const admission = admit(req)
      if (!('rejection' in admission)) return false
      res.statusCode = admission.rejection
      res.end()
      return true
    }

    scope.webServer.register({
      kind: 'exact',
      path: '/api/dsh-memory-journal/status',
      handler: (req, res) => {
        if (rejected(req, res)) return
        const url = new URL(req.url, 'http://localhost')
        const sessionId = url.searchParams.get('sessionId') || undefined
        const cwd = url.searchParams.get('cwd') || undefined
        const scopes = readScopes(dataDir)
        const maintenanceState = readMaintenanceState(dataDir)
        const now = new Date()
        const weekInfo = isoWeekInfo(now)
        const stats = maintenanceState.stats || {}
        const dayKey = isoDate(now)
        const weekKey = weeklyLabel(weekInfo.isoYear, weekInfo.isoWeek)
        const monthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
        sendJson(res, 200, {
          dataDir,
          injectionBudgetChars: config.injectionBudgetChars,
          scopes,
          resolved: resolveEnabled(scopes, { sessionId, cwd }),
          maintenance: {
            enabled: config.maintenance?.enabled === true,
            active: scopes.global === true
              || Object.values(scopes.workspace || {}).some(Boolean)
              || Object.values(scopes.session || {}).some(Boolean),
            idleMinutes: config.maintenance?.idleMinutes,
            lastCompletedDay: maintenanceState.dailyMaintenance?.lastCompletedDay,
            lastError: maintenanceState.dailyMaintenance?.lastError
              ?? maintenanceState.user?.lastError
              ?? maintenanceState.weekly?.lastError
              ?? maintenanceState.monthly?.lastError
              ?? null,
            stats: {
              todayUpdates: stats.updates?.daily?.[dayKey] || 0,
              weekUpdates: stats.updates?.weekly?.[weekKey] || 0,
              monthUpdates: stats.updates?.monthly?.[monthKey] || 0,
              totalTokens: Number(stats.totalTokens) || 0,
            },
          },
        })
      },
    })

    scope.webServer.register({
      kind: 'exact',
      path: '/api/dsh-memory-journal/scope',
      handler: (req, res) => {
        if (rejected(req, res)) return
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })

        let body = ''
        req.on('data', (chunk) => { body += chunk })
        req.on('end', () => {
          try {
            const { level, key, enabled } = JSON.parse(body)
            if (typeof enabled !== 'boolean') throw new Error('enabled must be a boolean')
            const scopes = readScopes(dataDir)
            if (level === 'global') {
              scopes.global = enabled
            } else if (level === 'workspace' || level === 'session') {
              if (typeof key !== 'string' || key.length === 0) {
                throw new Error(`${level} scope requires a non-empty string key`)
              }
              scopes[level][key] = enabled
            } else {
              throw new Error(`unknown level: ${String(level)} (expected 'global', 'workspace', or 'session')`)
            }
            writeScopes(dataDir, scopes)
            sendJson(res, 200, { ok: true, scopes })
          } catch (error) {
            sendJson(res, 400, { ok: false, error: error.message })
          }
        })
      },
    })

    // Lists every diary/weekly entry that actually exists on disk, for the
    // settings-page journal browser's left-hand list. memory.md/soul.md/
    // user.md are not included here — they are singletons the client
    // already knows about statically, addressed directly through /file.
    scope.webServer.register({
      kind: 'exact',
      path: '/api/dsh-memory-journal/entries',
      handler: (req, res) => {
        if (rejected(req, res)) return
        sendJson(res, 200, { daily: listDailyEntries(dataDir), weekly: listWeeklyEntries(dataDir) })
      },
    })

    // Addresses any single file this plugin owns — soul/user/memory, or a
    // specific day/week's journal entry — by the same `target` vocabulary
    // py-mcp's MemoryStore uses. GET returns the file's current mtime
    // alongside its content; POST must echo back the mtime it read (or
    // `null` for a file that did not exist yet) as `expectedMtimeMs`, and is
    // rejected with 409 if the file changed on disk since — e.g. the model
    // wrote a diary entry through the MCP server while this was open for
    // editing — rather than silently overwriting whichever side saved last.
    scope.webServer.register({
      kind: 'exact',
      path: '/api/dsh-memory-journal/file',
      handler: (req, res) => {
        if (rejected(req, res)) return

        if (req.method === 'GET') {
          const url = new URL(req.url, 'http://localhost')
          const target = url.searchParams.get('target')
          const path = targetPath(dataDir, target)
          if (!path) return sendJson(res, 400, { error: 'unknown target' })
          return sendJson(res, 200, { target, content: readFileSafe(path), mtimeMs: statMtimeMs(path) })
        }

        if (req.method === 'POST') {
          let body = ''
          req.on('data', (chunk) => { body += chunk })
          req.on('end', () => {
            try {
              const { target, content, expectedMtimeMs } = JSON.parse(body)
              const path = targetPath(dataDir, target)
              if (!path) throw new Error('unknown target')
              if (typeof content !== 'string') throw new Error('content must be a string')
              const expected = expectedMtimeMs === undefined ? null : expectedMtimeMs
              // The mtime check and the write share one lock with py-mcp's
              // append, so a write that landed while this request was in flight
              // cannot slip in between them.
              withWriteLock(dataDir, () => {
                const currentMtimeMs = statMtimeMs(path)
                if (currentMtimeMs !== expected) {
                  const conflict = new Error('conflict')
                  conflict.code = 'WRITE_CONFLICT'
                  conflict.currentMtimeMs = currentMtimeMs
                  throw conflict
                }
                writeFileAtomic(path, content)
              })
              userEditedPending.add(target)
              sendJson(res, 200, { ok: true, mtimeMs: statMtimeMs(path) })
            } catch (error) {
              if (error.code === 'WRITE_CONFLICT') {
                sendJson(res, 409, { ok: false, error: 'conflict', currentMtimeMs: error.currentMtimeMs })
                return
              }
              sendJson(res, error.code === 'WRITE_LOCK_BUSY' ? 503 : 400, { ok: false, error: error.message })
            }
          })
          return
        }

        sendJson(res, 405, { error: 'method not allowed' })
      },
    })
  })
}
