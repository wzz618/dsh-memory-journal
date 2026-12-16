# Automatic memory-file maintenance

> **Status: implemented and released in js-shell 0.2.0.**
> Target host: DSH `0.3.0-rc.1+`. On older hosts without `sessions` / `agents`,
> automatic maintenance stays off; injection and manual tools keep working.

This document describes how `SOUL.md` / `USER.md` / `MEMORY.md` / daily / weekly /
monthly files are maintained automatically, and why the user never sees
“updating memory” in the conversation.

## The five maintenance tasks at a glance

| Task | Trigger | Input | Output | Write rules |
|---|---|---|---|---|
| Session idle | idle ≥45min, `turn/end`, real user message | new conversation, `SOUL.md`, `USER.md`, `MEMORY.md`, today's daily, read-only history tools (when needed) | daily append; optional `user.add` / `user.remove` | append daily; apply USER add/remove directly, backup before write |
| Daily 00:05 | previous day ended | raw daily, `MEMORY.md`, `SOUL.md` / `USER.md` read-only, read-only history tools (when needed) | compressed daily + new `MEMORY.md` | advance only when both succeed; version backups; pinned check |
| Weekly Monday 03:00 | weekly | `USER.md`, the previous week's daily, `SOUL.md` / `MEMORY.md` read-only, history tools (when needed) | new `USER.md` | pinned check; version backup |
| Weekly journal | previous ISO week ended | previous week's daily, `SOUL.md` / `USER.md` / `MEMORY.md` read-only, history tools (when needed) | `memory/weekly/YYYY-Www.md` | only create when missing; once per week |
| Monthly report | 1st of month 03:00 | previous month's daily + weekly journals, `SOUL.md` / `USER.md` / `MEMORY.md` read-only, history tools (when needed) | `memory/monthly/YYYY-MM.md` | only create when missing; once per month |

> In this table, `/` means “both are read”, e.g. `SOUL.md` / `USER.md` means both.
> “When needed” applies only to the read-only history tools: do not browse history by
> default; use them only when the supplied context is insufficient.
> Weekly/monthly files are not injected every turn; read them via `memory_get` /
> `memory_search` / the settings page.

## 1. File responsibilities

| File | Contents | Maintained by |
|---|---|---|
| `SOUL.md` | Assistant persona, tone, address form, boundaries | Only when the user explicitly asks to change the persona |
| `USER.md` | Stable user facts, preferences, names, taboos | Session-idle subagent decides `add`/`remove`; weekly merge |
| `MEMORY.md` | Durable facts, decisions, project knowledge, recurring patterns | Daily 00:05 merge/compress from raw daily + old MEMORY |
| Daily | Chronological record of the day's conversation | Append on session idle; compress daily at 00:05 |
| Weekly | Previous week's themes, progress, open items | Once after the week ends; only if missing |
| Monthly | Previous month's themes, progress, open items | Once after the month ends; only if missing |

**There is no `memory/inbox.md` or `user/inbox.md`.**
`daily` is the recent source of truth; MEMORY is extracted from raw daily, and USER is
updated directly by the session-idle subagent.

## 2. Principles

1. **Background only**: no chat message, no tool-call hint, no “updating memory”.
2. **Subagent is read-only**: it may read memory/history; the Host performs all writes
   under the write lock.
3. **Daily is the recent source**: no extra inbox file.
4. **Versions, lock, pinned**: back up before compaction/merge; write under
   `.write.lock`; preserve the `pinned` block verbatim.
5. **Per-session watermark**: after A is maintained, B with no new events is skipped.
6. **SOUL does not evolve automatically**: background never writes SOUL; only an
   explicit user request may change it.

## 3. Triggers

| When | Task |
|---|---|
| Session idle ≥ `idleMinutes` (default 45), last event is `turn/end`, and there is a real user message after the watermark | Append today's diary; optionally update USER |
| Daily at `daily.compactAt` (default 00:05) | Compress yesterday's daily; update MEMORY from raw daily |
| Weekly at `user.consolidateAt` (default Monday 03:00) | Merge/compress USER |
| After the previous ISO week ends | Generate the weekly journal (only if missing) |
| Monthly on the 1st at `monthly.consolidateAt` (default 03:00) | Generate last month's report (only if missing) |
| User explicitly asks to change the persona | Main conversation model updates SOUL |

## 4. What each task does

### 4.1 Session idle

Conditions:

- `session.seq > lastProcessedSeq`;
- the last event is `turn/end`;
- the last event is at least `idleMinutes` old;
- there is a real user message (`source.kind === 'user'`) after the watermark.

Inputs:

- the new conversation;
- `SOUL.md` (read-only);
- `USER.md`;
- `MEMORY.md` (read-only reference);
- today's daily;
- read-only history tools (only when the supplied context is insufficient).

Output:

```json
{
  "daily": "Markdown to append to today's diary, or null",
  "user": { "add": ["..."], "remove": ["exact old lines"] } | null
}
```

Writes:

- append `daily` to today's diary;
- append `user.add` directly to `USER.md`, backing up the previous version;
- delete `user.remove` lines by exact match only, backing up first;
- advance the watermark only after success; on failure, retry with backoff.

### 4.2 Daily 00:05: daily compression + MEMORY consolidation

Inputs:

- raw daily (all appended sections for the previous day);
- current `MEMORY.md`;
- `SOUL.md` and `USER.md` (read-only reference);
- read-only history tools (when needed).

Output:

```json
{
  "daily": "compressed daily",
  "memory": "complete new MEMORY.md"
}
```

Writes:

- back up the old daily to `memory/versions/daily/<date>/<timestamp>.md`;
- back up the old MEMORY to `memory/versions/MEMORY/<timestamp>.md`;
- atomically replace `daily.md` and `MEMORY.md`;
- verify the MEMORY pinned block is preserved verbatim;
- only update `dailyMaintenance.lastCompletedDay` when both writes succeed; if either
  fails, neither is written and the state does not advance.

If there is no daily for the previous day: do not call the model; mark the day done.

### 4.3 Weekly Monday 03:00: USER merge

Inputs:

- current `USER.md`;
- the previous week's daily notes;
- `SOUL.md` and `MEMORY.md` (read-only reference);
- read-only history tools (when needed).

Output: a complete new `USER.md`.

Rules:

- merge synonymous preferences;
- when the user changed their mind, keep the latest explicit statement;
- remove stale temporary information;
- preserve the pinned block verbatim;
- back up and atomically replace.

### 4.4 Weekly journal

- Target: the previous complete ISO week;
- input: previous week's daily notes + `SOUL.md`, `USER.md`, `MEMORY.md` read-only;
- output: `memory/weekly/YYYY-Www.md`;
- only create when missing; never overwrite;
- at most once per week; if there is no daily, mark done without calling the model;
- not injected into every system prompt; read it through `memory_get` /
  `memory_search` / the settings page.

### 4.5 Monthly report

- Target: the previous complete calendar month;
- input: previous month's daily notes + any weekly journals covering that month +
  `SOUL.md`, `USER.md`, `MEMORY.md` read-only;
- output: `memory/monthly/YYYY-MM.md`;
- only create when missing; never overwrite;
- at most once per month; if there is no material, mark done without calling the model;
- not injected into every system prompt; read it through `memory_get` /
  `memory_search` / the settings page.

### 4.6 SOUL

Background never writes it.

Only when the user explicitly says “call yourself … / answer more briefly / change your
tone” does the main conversation model call
`memory_write(target='soul', mode='replace')`. Backing up the previous version first is
recommended.

## 5. Maintenance subagent

- Created with `ctx.agents.create()`;
- `meta.origin = 'subagent'`, `delegationDepth = 1`, no `parentSession`;
- session id prefix `session-mj-maint-`; never shown in the sidebar;
- setup registers a maintenance-only system prompt and restricts the tool set;
- allowed read-only tools:
  - `memory_search`
  - `memory_get`
  - `memory_history_list`
  - `memory_history_read`
- denied: `write`, `edit`, `apply_patch`, `bash`, `subagent`, `schedule`;
- every maintenance prompt states: **use the read-only tools only when the supplied
  context is insufficient; do not browse history by default**;
- `followup` → `whenIdle()`; timeout 120s, max 40 tool calls, daily token budget 200k;
- read the JSON from the last assistant message; the Host validates and writes files;
- `handle.dispose()` afterwards; clean up hidden maintenance sessions (keep the latest
  20 / 7 days).

## 6. Idempotency: after A is maintained, B is not re-maintained

- each session has its own `lastProcessedSeq`;
- after A succeeds, advance its watermark;
- B with no new events: `session.seq <= lastProcessedSeq` → skip;
- B with only system/tool events, no real user message → advance the watermark without
  calling the model;
- a session closed before idling: snapshot to `maintenance-pending/` and process next
  round;
- on failure, do not advance the watermark; retry according to `nextRetryAt`.

## 7. Write safety

- the subagent runs outside `.write.lock`, so it never blocks user saves or MCP writes;
- the Host performs the read-modify-write inside the lock;
- re-read mtime before writing; abort if the user just edited the file;
- back up before daily/MEMORY/USER compaction/merge;
- preserve `<!-- pinned:start --> ... <!-- pinned:end -->` verbatim;
- any failure (invalid JSON, missing pinned block, lock busy, timeout) writes nothing
  and advances no state.

## 8. Storage and state

```text
SOUL.md
USER.md
MEMORY.md
memory/
  YYYY-MM/YYYY-MM-DD.md       # daily
  weekly/YYYY-Www.md
  monthly/YYYY-MM.md
  versions/
    daily/YYYY-MM-DD/…
    MEMORY/…
    USER/…
    monthly/YYYY-MM/…
maintenance-state.json
maintenance-pending/          # snapshots of closed sessions
```

Key `maintenance-state.json` fields:

- `sessions.<id>.lastProcessedSeq` / `lastProcessedAt` / `lastError` / `attempts` / `nextRetryAt`
- `dailyMaintenance.lastCompletedDay`
- `user.lastConsolidatedWeek`
- `weekly.lastCompletedWeek`
- `monthly.lastCompletedMonth`
- `stats.totalTokens`: cumulative tokens spent on automatic maintenance (all model calls, including ones that ended up changing no file)
- `stats.updates.daily.<YYYY-MM-DD>` / `stats.updates.weekly.<YYYY-Www>` / `stats.updates.monthly.<YYYY-MM>`: automatic maintenance update counts by day/ISO week/month (one successful task = 1 update)
- `lastRoute.provider` / `lastRoute.model`

The "Memory" page in Settings has a separate "Maintenance stats" tab showing today/week/month update counts and total tokens (auto-scaled with k/m/b).

## 9. Configuration defaults

| Field | Default |
|---|---|
| `maintenance.enabled` | `false` (public default; enabled explicitly in a local overlay) |
| `idleMinutes` | 45 |
| `provider` / `model` | empty → current session route / `lastRoute` |
| `dailyTokenBudget` | 200000 |
| `subagentTimeoutMs` | 120000 |
| `maxToolCalls` | 40 |
| `keepSessions` | 20 |
| `historyTool` | true |
| `daily.compactAt` | 00:05 |
| `daily.maxChars` | 1500 |
| `memory.maxChars` | 4000 |
| `user.consolidateAt` | Monday 03:00 |
| `user.maxChars` | 2000 |
| `weekly` | true |
| `monthly.consolidateAt` | 1st 03:00 |
| `monthly.includeWeekly` | true |
| `monthly.maxChars` | 6000 |
| `soul.auto` | false |
| `keepVersions` | 30 |

## 10. Current status

- **Implemented (js-shell 0.2.0)**: the system prompt no longer nudges about
  diary/weekly entries.
- Implementation details and trade-offs live in `docs/plan/MEMORY-MAINTENANCE.md`
  (that directory is not tracked).
