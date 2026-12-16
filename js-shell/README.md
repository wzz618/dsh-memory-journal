# dsh-memory-journal (host plugin)

[English](README.md) | [中文](README.zh.md)

A thin Cordis plugin for DeepSeek Harness. Injects long-term memory
(`SOUL.md`, `USER.md`, `MEMORY.md`, today's diary) into every system prompt,
and exposes an HTTP API to view/edit those files. Every route goes through
the host `connection` service's admission check — the same-origin
Host/Origin fence plus the browser login token — so cross-site calls and
DNS rebinding are refused; the loopback address alone cannot do that, since
a page in the user's own browser also calls from `127.0.0.1`. Explicit
recall/write/journal tools live in the companion [py-mcp](../py-mcp) MCP
server, not here.

Not an official DeepSeek plugin.

## Install

```sh
npm install -g dsh-memory-journal
```

Enable it through an overlay, e.g. the repo's
[`examples/dsh-memory-journal.cordis.yml`](../examples/dsh-memory-journal.cordis.yml):

```sh
dsh web --patch "$PWD/examples/dsh-memory-journal.cordis.yml"
```

`enabled: true` only seeds `scopes.json`'s initial global default the
first time it's created (memory is on everywhere by default); after that,
injection is governed by `scopes.json` itself (see below), editable in
`cordis.patch.yml` or from the UI.

## What it does

- Seeds `SOUL.md`/`USER.md`/`MEMORY.md` with starter content as soon as the
  plugin is mounted.
- Injects them plus today's diary into the system prompt, ordered for
  prompt-cache stability (stable files first, the diary last).
- Resolves whether injection is actually on for a given turn from
  `scopes.json` — a small store this plugin owns (session overrides
  workspace overrides global), not Cordis config — keyed by the current
  agent's `session.header.id`/`.cwd`.
- Runs a background maintenance loop (when enabled): a hidden read-only
  subagent appends today's diary, periodically compresses daily/MEMORY,
  merges USER, and writes weekly/monthly summaries. It never talks to the
  user. See [docs/maintenance.md](../docs/maintenance.md).
- Shows a 📓 status chip under the composer (`conversation.composer.dock`)
  with on/off toggles for global/workspace/session. On a narrow dock the
  chip stays on one line and ellipsizes like the host's own statistics
  pills; the tooltip and the popover keep the full level and state
  readable.
- Adds a "Memory" page to the Web client's Settings dialog
  (`settings.section`) for browsing every diary/weekly entry that exists
  (newest month/year expanded, a missing current day/week shown as a
  clickable placeholder) and `MEMORY.md`/`SOUL.md`/`USER.md`, with in-place
  view/edit toggling for every one of them. The page has two tabs — "Memory
  files" and "Maintenance stats"; the latter counts only automatic DSH memory
  maintenance: today/week/month update counts and total tokens (auto-scaled to
  k/m/b).
- `GET /api/dsh-memory-journal/entries` lists every existing diary/weekly
  entry (date or ISO week label plus mtime), for the settings page's list.
- `GET`/`POST /api/dsh-memory-journal/file?target=<soul|user|memory|daily:YYYY-MM-DD|weekly:YYYY-Www>`
  reads or writes one file by the same target vocabulary py-mcp's
  `MemoryStore` uses. `POST` takes `{ target, content, expectedMtimeMs }`:
  `expectedMtimeMs` must be the mtime the caller last read for that target
  (or `null` for one that didn't exist yet) — a save is rejected with `409`
  if the file changed on disk since, instead of silently overwriting a
  concurrent write (e.g. from the MCP server).
- `POST /api/dsh-memory-journal/scope` (same `connection` admission check as
  every route above; an unauthenticated or cross-site caller gets `401`/`403`).

See the [repo README](../README.md) for the full picture, including the
companion MCP server and known limitations.

## Compatibility

- DSH: `>=0.2.1-rc.5 <1.0.0-0` (declared as `engines.dsh`). Verified on
  `0.2.3-alpha.4` and `0.3.0-rc.1`; `0.2.1-rc.5` remains the declared
  lower bound.
- Node: `>=20` for the plugin itself. The DSH 0.3 host requires
  `^24.22.3 || >=26.13.1`; the plugin does not add a higher requirement.

## License

MIT
