// Offline tests for the background maintenance core: state, watermarks,
// daily/MEMORY writes, USER updates, versions and pinned preservation.
// The real subagent is replaced by a deterministic runTask stub.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { previousIsoWeek, withWriteLock, writeFileAtomic } from '../lib/index.js'
import {
  normalizeMaintenance,
  parseMaintenanceOutput,
  readMaintenanceState,
  runMaintenanceTick,
  runSubagent,
  validatePinned,
} from '../lib/maintenance.js'

function readFileSafe(path) {
  try { return readFileSync(path, 'utf8') } catch { return '' }
}

function pad(value) { return String(value).padStart(2, '0') }
function dateKey(date) { return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` }
function monthDir(dataDir, date) { return join(dataDir, 'memory', `${date.getFullYear()}-${pad(date.getMonth() + 1)}`) }
function dailyPath(dataDir, date) { return join(monthDir(dataDir, date), `${dateKey(date)}.md`) }
function weeklyLabel(year, week) { return `${year}-W${pad(week)}` }
function weeklyPath(dataDir, year, week) { return join(dataDir, 'memory', 'weekly', `${weeklyLabel(year, week)}.md`) }
function mondayOfIsoWeek(year, week) {
  const value = new Date(year, 0, 4)
  const day = (value.getDay() + 6) % 7
  value.setDate(value.getDate() - day + (week - 1) * 7)
  return value
}
function anyDailyNoteExistsInIsoWeek(dataDir, year, week) {
  const monday = mondayOfIsoWeek(year, week)
  for (let offset = 0; offset < 7; offset += 1) {
    if (existsSync(dailyPath(dataDir, new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + offset)))) return true
  }
  return false
}
function statMtimeMs(path) { try { return readFileSync(path, 'utf8').length } catch { return null } }

function makeRuntime(dataDir, configInput, runTask) {
  const config = normalizeMaintenance(configInput)
  return {
    scope: { get: () => undefined },
    dataDir,
    config,
    running: false,
    state: readMaintenanceState(dataDir),
    runTask,
    deps: {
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
    },
  }
}

function tempDir() { return mkdtempSync(join(tmpdir(), 'dsh-mj-maint-')) }

function write(path, text) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text, 'utf8') }

// --- parse / pinned ---
assert.deepEqual(parseMaintenanceOutput('{"daily":null,"user":null}', 'session'), { daily: null, user: null })
assert.equal(parseMaintenanceOutput('```json\n{"daily":"x","memory":"y"}\n```', 'daily').daily, 'x')
assert.throws(() => parseMaintenanceOutput('not json', 'session'))
assert.equal(validatePinned('a<!-- pinned:start -->p<!-- pinned:end -->b', 'x<!-- pinned:start -->p<!-- pinned:end -->y'), true)
assert.equal(validatePinned('a<!-- pinned:start -->p<!-- pinned:end -->b', 'x'), false)

// --- session idle: write daily/user, advance watermark, and do not rerun ---
{
  const dir = tempDir()
  const now = new Date(2026, 11, 15, 10, 0, 0)
  const session = {
    id: 'session-a',
    seq: 2,
    header: { id: 'session-a', cwd: '/tmp' },
    readEvents: async () => [
      { type: 'user/message', time: now.getTime() - 2 * 3600_000, data: { role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } } },
      { type: 'turn/end', time: now.getTime() - 2 * 3600_000, data: { turn: 1, reason: { kind: 'completed' } } },
    ],
    requestContext: () => ({ provider: 'p', model: 'm' }),
  }
  let calls = 0
  const runtime = makeRuntime(dir, {
    enabled: true,
    idleMinutes: 1,
    provider: 'p',
    model: 'm',
    daily: { compactAt: '23:59' },
    user: { consolidateAt: 'Mon 03:00' },
    monthly: { consolidateAt: '1 03:00' },
    weekly: false,
  }, async (kind, task) => {
    calls += 1
    assert.equal(kind, 'session')
    task.usage = { inputTokens: 120, outputTokens: 30 }
    return JSON.stringify({ daily: '## 08:00 会话\n- hello', user: { add: ['喜欢简洁回答'], remove: [] } })
  })
  runtime.scope = { get: (name) => name === 'sessions' ? { list: () => [session] } : undefined }
  await runMaintenanceTick(runtime, now)
  assert.equal(calls, 1)
  const daily = readFileSync(dailyPath(dir, new Date(2026, 11, 15)), 'utf8')
  assert.ok(daily.includes('hello'))
  const user = readFileSync(join(dir, 'USER.md'), 'utf8')
  assert.ok(user.includes('喜欢简洁回答'))
  assert.equal(runtime.state.sessions['session-a'].lastProcessedSeq, 2)
  // Stats: one successful file update today/this week/this month, and token
  // usage accumulated from the model call (totalTokens derived from in+out).
  const dayKey = dateKey(now)
  const monthKey = `${now.getFullYear()}-${pad(now.getMonth() + 1)}`
  assert.equal(runtime.state.stats.updates.daily[dayKey], 1)
  assert.equal(runtime.state.stats.updates.weekly[Object.keys(runtime.state.stats.updates.weekly)[0]], 1)
  assert.equal(runtime.state.stats.updates.monthly[monthKey], 1)
  assert.equal(runtime.state.stats.totalTokens, 150)
  assert.equal(readMaintenanceState(dir).stats.totalTokens, 150, 'stats must be persisted to maintenance-state.json')
  await runMaintenanceTick(runtime, new Date(now.getTime() + 60_000))
  assert.equal(calls, 1, 'no new events must not rerun maintenance')
  rmSync(dir, { recursive: true, force: true })
}

// --- model call with no file changes: tokens counted, update count unchanged ---
{
  const dir = tempDir()
  const now = new Date(2026, 11, 15, 10, 0, 0)
  const session = {
    id: 'session-nochange',
    seq: 2,
    header: { id: 'session-nochange', cwd: '/tmp' },
    readEvents: async () => [
      { type: 'user/message', time: now.getTime() - 2 * 3600_000, data: { role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } } },
      { type: 'turn/end', time: now.getTime() - 2 * 3600_000, data: { turn: 1, reason: { kind: 'completed' } } },
    ],
    requestContext: () => ({ provider: 'p', model: 'm' }),
  }
  let calls = 0
  const runtime = makeRuntime(dir, {
    enabled: true,
    idleMinutes: 1,
    provider: 'p',
    model: 'm',
    daily: { compactAt: '23:59' },
    user: { consolidateAt: 'Mon 03:00' },
    monthly: { consolidateAt: '1 03:00' },
    weekly: false,
  }, async (kind, task) => {
    calls += 1
    task.usage = { inputTokens: 25, outputTokens: 15, totalTokens: 40 }
    return JSON.stringify({ daily: null, user: null })
  })
  runtime.scope = { get: (name) => name === 'sessions' ? { list: () => [session] } : undefined }
  await runMaintenanceTick(runtime, now)
  assert.equal(calls, 1)
  assert.equal(runtime.state.stats.totalTokens, 40)
  assert.deepEqual(runtime.state.stats.updates, { daily: {}, weekly: {}, monthly: {} })
  rmSync(dir, { recursive: true, force: true })
}

// --- session with no real user message: advance watermark, no model call ---
{
  const dir = tempDir()
  const now = new Date(2026, 11, 15, 10, 0, 0)
  const session = {
    id: 'session-b',
    seq: 1,
    header: { id: 'session-b', cwd: '/tmp' },
    readEvents: async () => [{ type: 'turn/end', time: now.getTime() - 2 * 3600_000, data: { turn: 1, reason: { kind: 'completed' } } }],
    requestContext: () => ({ provider: 'p', model: 'm' }),
  }
  let calls = 0
  const runtime = makeRuntime(dir, { enabled: true, idleMinutes: 1, provider: 'p', model: 'm', weekly: false }, async () => { calls += 1; return '{}' })
  runtime.scope = { get: (name) => name === 'sessions' ? { list: () => [session] } : undefined }
  await runMaintenanceTick(runtime, now)
  assert.equal(calls, 0)
  assert.equal(runtime.state.sessions['session-b'].lastProcessedSeq, 1)
  rmSync(dir, { recursive: true, force: true })
}

// --- 00:05: compress daily + rewrite MEMORY, keep pinned, write versions ---
{
  const dir = tempDir()
  const now = new Date(2026, 11, 15, 0, 6, 0)
  const yesterday = new Date(2026, 11, 14)
  const daily = dailyPath(dir, yesterday)
  write(daily, '## raw\n- 决定 A\n- 细节 B\n')
  write(join(dir, 'MEMORY.md'), '<!-- pinned:start -->\n- 固定事实\n<!-- pinned:end -->\n- old\n')
  let calls = 0
  const runtime = makeRuntime(dir, {
    enabled: true,
    provider: 'p',
    model: 'm',
    daily: { compactAt: '00:00' },
    user: { consolidateAt: 'Mon 03:00' },
    monthly: { consolidateAt: '1 03:00' },
    weekly: false,
  }, async (kind) => {
    calls += 1
    assert.equal(kind, 'daily')
    return JSON.stringify({ daily: '## 摘要\n- 决定 A', memory: '<!-- pinned:start -->\n- 固定事实\n<!-- pinned:end -->\n- 决定 A\n' })
  })
  await runMaintenanceTick(runtime, now)
  assert.equal(calls, 1)
  assert.ok(readFileSync(daily, 'utf8').includes('摘要'))
  assert.ok(readFileSync(join(dir, 'MEMORY.md'), 'utf8').includes('决定 A'))
  assert.equal(runtime.state.dailyMaintenance.lastCompletedDay, '2026-12-14')
  assert.equal(runtime.state.stats.updates.daily['2026-12-15'], 1, 'daily maintenance counts once on the day it runs')
  assert.ok(readdirSync(join(dir, 'memory', 'versions', 'daily', '2026-12-14')).length >= 1)
  assert.ok(readdirSync(join(dir, 'memory', 'versions', 'MEMORY')).length >= 1)
  await runMaintenanceTick(runtime, new Date(now.getTime() + 60_000))
  assert.equal(calls, 1, 'daily maintenance must run once per day')
  rmSync(dir, { recursive: true, force: true })
}

// --- pinned block missing: do not write, record error ---
{
  const dir = tempDir()
  const now = new Date(2026, 11, 15, 0, 6, 0)
  const yesterday = new Date(2026, 11, 14)
  write(dailyPath(dir, yesterday), '- raw\n')
  write(join(dir, 'MEMORY.md'), '<!-- pinned:start -->\n- keep\n<!-- pinned:end -->\n')
  const runtime = makeRuntime(dir, {
    enabled: true, provider: 'p', model: 'm',
    daily: { compactAt: '00:00' }, user: { consolidateAt: 'Mon 03:00' }, monthly: { consolidateAt: '1 03:00' }, weekly: false,
  }, async () => JSON.stringify({ daily: 'compressed', memory: 'lost pinned' }))
  await runMaintenanceTick(runtime, now)
  assert.ok(readFileSync(join(dir, 'MEMORY.md'), 'utf8').includes('keep'))
  assert.ok(!readFileSync(dailyPath(dir, yesterday), 'utf8').includes('compressed'))
  assert.ok(runtime.state.dailyMaintenance.lastError)
  rmSync(dir, { recursive: true, force: true })
}

// --- subagent orchestration: hidden origin, prompt section, restricted tools,
//     final assistant JSON, dispose ---
{
  const dir = tempDir()
  let createdOptions
  let section
  let restricted
  let disposed = false
  const scope = {
    get(name) {
      if (name !== 'agents') return undefined
      return {
        create: async options => {
          createdOptions = options
          const agentCtx = {
            get(key) {
              if (key === 'systemPrompt') return { section: opts => { section = opts } }
              if (key === 'tools') {
                return {
                  register: () => {},
                  getAll: () => [{ name: 'read' }, { name: 'grep' }, { name: 'glob' }],
                  restrict: opts => { restricted = opts },
                }
              }
              return undefined
            },
          }
          const fakeTools = {
            register: () => {},
            getAll: () => [{ name: 'read' }, { name: 'grep' }, { name: 'glob' }],
            restrict: opts => { restricted = opts },
          }
          const agent = {
            followup: () => {},
            whenIdle: async () => {},
            cancel: () => {},
            ctx: { get: key => key === 'tools' ? fakeTools : undefined },
            session: {
              seq: 2,
              readEvents: async () => [{ type: 'assistant/message', data: { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } }],
              deriveMessages: () => [{ role: 'assistant', content: [{ type: 'text', text: '{"daily":null,"user":null}' }] }],
            },
          }
          await options.setup(agentCtx, agent)
          return { agent, dispose: async () => { disposed = true } }
        },
      }
    },
  }
  const config = normalizeMaintenance({ enabled: true, provider: 'p', model: 'm' })
  const text = await runSubagent(scope, config, { provider: 'p', model: 'm' }, {
    kind: 'session',
    system: 'SYSTEM',
    user: 'USER',
    cwd: '/tmp',
  }, dir)
  assert.equal(text, '{"daily":null,"user":null}')
  assert.equal(createdOptions.meta.origin, 'subagent')
  assert.equal(createdOptions.meta.delegationDepth, 1)
  assert.equal(createdOptions.meta.parentSession, undefined)
  assert.equal(section.complete, true)
  assert.deepEqual(restricted.allow.sort(), ['glob', 'grep', 'read'])
  assert.equal(disposed, true)
  rmSync(dir, { recursive: true, force: true })
}

console.log('dsh-memory-journal maintenance verification passed')
