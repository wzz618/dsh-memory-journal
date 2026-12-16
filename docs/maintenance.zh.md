# 记忆文件的自动维护

> **状态：已实现，随 js-shell 0.2.0 发布。**
> 目标宿主：DSH `0.3.0-rc.1+`。旧宿主缺少 `sessions` / `agents` 服务时，自动维护关闭，
> 注入和手动工具照常工作。

本文记录 `SOUL.md` / `USER.md` / `MEMORY.md` / 日记 / 周记 / 月报如何被自动维护，
以及用户为什么不会在对话里看到“正在更新记忆”。

## 五类维护任务速览

| 任务 | 触发 | 输入 | 输出 | 写入规则 |
|---|---|---|---|---|
| 会话空闲 | 空闲 ≥45min、`turn/end`、有真实用户消息 | 新对话、`SOUL.md`、`USER.md`、`MEMORY.md`、当天 daily、只读历史工具（按需） | daily 追加；可选 `user.add` / `user.remove` | daily 追加；USER 直接 add/remove，写前版本备份 |
| 每天 00:05 | 前一天结束 | raw daily、`MEMORY.md`、`SOUL.md` / `USER.md` 只读、只读历史工具（按需） | 压缩后的 daily + 新 `MEMORY.md` | 两边都成功才推进状态；旧版本备份；pinned 校验 |
| 每周一 03:00 | 每周 | `USER.md`、上一周 daily、`SOUL.md` / `MEMORY.md` 只读、历史工具（按需） | 新 `USER.md` | pinned 校验；版本备份 |
| 周记 | 上一 ISO 周结束 | 上一周 daily、`SOUL.md` / `USER.md` / `MEMORY.md` 只读、历史工具（按需） | `memory/weekly/YYYY-Www.md` | 仅文件不存在时生成；每周一次 |
| 月报 | 每月 1 号 03:00 | 上个月 daily + 周记、`SOUL.md` / `USER.md` / `MEMORY.md` 只读、历史工具（按需） | `memory/monthly/YYYY-MM.md` | 仅文件不存在时生成；每月一次 |

> 表里的 `/` 表示“两个都读”，例如 `SOUL.md` / `USER.md` 是两份都读；
> “按需”只修饰只读历史工具：默认不主动翻历史，当前上下文不足时才用。
> 周记/月报不注入每轮 prompt，通过 `memory_get` / `memory_search` / 设置页查看。

## 1. 文件职责

| 文件 | 内容 | 谁维护 |
|---|---|---|
| `SOUL.md` | 助手的人设、语气、称呼、行为边界 | 只有用户明确要求改人设时，主对话模型显式更新 |
| `USER.md` | 用户的稳定事实、偏好、称呼、禁忌 | 会话空闲 subagent 自主判断 `add`/`remove`；每周合并 |
| `MEMORY.md` | 长期事实、决策、项目知识、反复出现的模式 | 每天 00:05 从 raw daily + 旧 MEMORY 合并压缩 |
| 当天日记 | 当天对话的流水和结论 | 会话空闲 append；每天 00:05 压缩 |
| 周记 | 上一周的主题、进展、遗留 | 上一周结束后生成一次，仅文件不存在时 |
| 月报 | 上个月的主题、进展、遗留 | 上一月结束后生成一次，仅文件不存在时 |

**没有 `memory/inbox.md` 或 `user/inbox.md`。**
`daily` 就是最近的原始来源；MEMORY 从 raw daily 提取，USER 由会话空闲 subagent
直接增删。

## 2. 核心原则

1. **维护在后台**：不产生聊天消息、不产生工具调用提示、不说“正在更新记忆”。
2. **subagent 只读**：维护 subagent 只能读记忆/历史；所有写入由 Host 在锁内完成。
3. **daily 是最近来源**：不再额外维护 inbox；当天日记就是最近对话的事实来源。
4. **有版本、有锁、有 pinned**：压缩/合并前备份旧版本；写入走 `.write.lock`；
   MEMORY/USER 的 pinned 块必须逐字保留。
5. **会话级水位线**：A 整理后，B 没有新事件不会重复整理。
6. **SOUL 不自动演进**：后台永不写 SOUL；只接受用户明确的人设修改。

## 3. 触发时机

| 时机 | 任务 |
|---|---|
| 会话空闲 ≥ `idleMinutes`（默认 45），最后一个事件是 `turn/end`，且水位线之后有真实用户消息 | 写当天日记；可选更新 USER |
| 每天 `daily.compactAt`（默认 00:05） | 压缩前一天的日记；用 raw daily 更新 MEMORY |
| 每周 `user.consolidateAt`（默认周一 03:00） | 合并/压缩 USER |
| 上一周完整结束 | 生成周记（仅缺失时） |
| 每月 1 号 `monthly.consolidateAt`（默认 03:00） | 生成上个月月报（仅缺失时） |
| 用户明确要求改人设 | 主对话模型更新 SOUL |

## 4. 每个任务做什么

### 4.1 会话空闲

条件：

- `session.seq > lastProcessedSeq`；
- 最后一个事件是 `turn/end`；
- 最后事件距今 ≥ `idleMinutes`；
- 水位线之后有真实用户消息（`source.kind === 'user'`）。

输入：

- 这段新对话；
- `SOUL.md`（只读）；
- `USER.md`；
- `MEMORY.md`（只读参考）；
- 当天的 daily；
- 只读历史工具（只在当前上下文不足时使用）。

输出：

```json
{
  "daily": "追加到当天日记的 Markdown 或 null",
  "user": { "add": ["..."], "remove": ["逐字匹配的旧行"] } | null
}
```

写入：

- `daily` 追加到当天日记；
- `user.add` 直接追加到 `USER.md`，写前版本备份；
- `user.remove` 只按逐字行匹配删除，写前版本备份；
- 成功后推进水位线；失败不推进，退避重试。

### 4.2 每天 00:05：daily 压缩 + MEMORY 合并

输入：

- raw daily（前一天全部 append 段）；
- 当前 `MEMORY.md`；
- `SOUL.md`、`USER.md`（只读参考）；
- 只读历史工具（按需）。

输出：

```json
{
  "daily": "压缩后的当天日记",
  "memory": "完整的新的 MEMORY.md"
}
```

写入：

- 旧 daily 备份到 `memory/versions/daily/<date>/<timestamp>.md`；
- 旧 MEMORY 备份到 `memory/versions/MEMORY/<timestamp>.md`；
- 原子替换 `daily.md` 和 `MEMORY.md`；
- 校验 MEMORY 的 pinned 块逐字保留；
- 两边都成功后才更新 `dailyMaintenance.lastCompletedDay`；
  任一项失败则两边都不写、状态不推进。

如果前一天没有 daily：不调模型，标记该日完成。

### 4.3 每周一 03:00：合并 USER

输入：

- 当前 `USER.md`；
- 上一周的 daily；
- `SOUL.md`、`MEMORY.md`（只读参考）；
- 只读历史工具（按需）。

输出：完整的新 `USER.md`。

规则：

- 合并同义偏好；
- 用户改口时以最新明确陈述为准；
- 删除过期临时信息；
- pinned 块逐字保留；
- 版本备份后原子替换。

### 4.4 周记

- 目标：上一个完整 ISO 周；
- 输入：上一周 daily + `SOUL.md`、`USER.md`、`MEMORY.md` 只读参考；
- 输出：`memory/weekly/YYYY-Www.md`；
- 仅文件不存在时生成；已有不覆盖；
- 每周最多一次；没有 daily 就标记完成，不调模型；
- 不注入每轮 system prompt，通过 `memory_get` / `memory_search` / 设置页查看。

### 4.5 月报

- 目标：上一个完整自然月；
- 输入：上个月 daily + 该月覆盖到的周记 + `SOUL.md`、`USER.md`、`MEMORY.md` 只读参考；
- 输出：`memory/monthly/YYYY-MM.md`；
- 仅文件不存在时生成；已有不覆盖；
- 每月最多一次；没有材料就标记完成，不调模型；
- 不注入每轮 system prompt，通过 `memory_get` / `memory_search` / 设置页查看。

### 4.6 SOUL

后台不写。

只有用户明确说「以后你叫…… / 回答简洁一点 / 换一种语气」时，主对话模型才通过
`memory_write(target='soul', mode='replace')` 更新；建议写前也做版本备份。

## 5. 维护 subagent

- 通过 `ctx.agents.create()` 创建；
- `meta.origin = 'subagent'`、`delegationDepth = 1`、不设 `parentSession`；
- session id 前缀 `session-mj-maint-`，不出现在侧栏；
- setup 中注册维护专用 system prompt，并限制工具集；
- 允许的只读工具：
  - `memory_search`
  - `memory_get`
  - `memory_history_list`
  - `memory_history_read`
- 不允许 `write`、`edit`、`apply_patch`、`bash`、`subagent`、`schedule`；
- 每个维护 prompt 都明确：**只读工具只在当前上下文不足时使用，默认不主动翻历史**；
- `followup` → `whenIdle()`；超时 120s、工具调用上限 40 次、每日 token 预算 200k；
- 从最后一条 assistant 消息取 JSON，Host 校验后写文件；
- 结束后 `handle.dispose()`，并清理隐藏维护会话（保留最近 20 个 / 7 天）。

## 6. 幂等：A 整理后，B 不重复整理

- 每个会话有自己的 `lastProcessedSeq`；
- A 整理成功后推进水位线；
- B 没有新事件：`session.seq <= lastProcessedSeq` → 直接跳过；
- B 只有 system/tool 事件、没有真实用户消息 → 只推进水位线，不调模型；
- 会话在空闲前关闭：`session/disposed` 快照到 `maintenance-pending/`，下一轮处理；
- 失败不推进水位线，按 `nextRetryAt` 退避。

## 7. 写入安全

- subagent 运行在 `.write.lock` 外，避免阻塞用户保存/MCP 写入；
- Host 在锁内完成读-改-写；
- 写入前重读 mtime，用户刚编辑过就放弃本轮；
- daily / MEMORY / USER 压缩合并前写版本备份；
- MEMORY / USER 必须逐字保留 `<!-- pinned:start --> ... <!-- pinned:end -->`；
- 任何失败（JSON 非法、pinned 缺失、锁忙、超时）都不写文件、不推进状态。

## 8. 存储与状态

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
maintenance-pending/          # 已关闭会话的快照
```

`maintenance-state.json` 关键字段：

- `sessions.<id>.lastProcessedSeq` / `lastProcessedAt` / `lastError` / `attempts` / `nextRetryAt`
- `dailyMaintenance.lastCompletedDay`
- `user.lastConsolidatedWeek`
- `weekly.lastCompletedWeek`
- `monthly.lastCompletedMonth`
- `stats.totalTokens`：累计自动维护消耗的 token（所有模型调用，包括最终没有改文件的调用）
- `stats.updates.daily.<YYYY-MM-DD>` / `stats.updates.weekly.<YYYY-Www>` / `stats.updates.monthly.<YYYY-MM>`：按天/ISO 周/月累计的自动维护文件更新次数（一次成功任务记 1 次）
- `lastRoute.provider` / `lastRoute.model`

设置弹窗的"记忆"页面有单独的"维护统计"tab，展示今日/本周/本月更新次数和累计 token（自动按 k/m/b 进位）。

## 9. 配置默认值

| 项 | 默认 |
|---|---|
| `maintenance.enabled` | `false`（公开默认；本机 overlay 显式开启） |
| `idleMinutes` | 45 |
| `provider` / `model` | 空 → 会话当前路由 / `lastRoute` |
| `dailyTokenBudget` | 200000 |
| `subagentTimeoutMs` | 120000 |
| `maxToolCalls` | 40 |
| `keepSessions` | 20 |
| `historyTool` | true |
| `daily.compactAt` | 00:05 |
| `daily.maxChars` | 1500 |
| `memory.maxChars` | 4000 |
| `user.consolidateAt` | 周一 03:00 |
| `user.maxChars` | 2000 |
| `weekly` | true |
| `monthly.consolidateAt` | 每月 1 号 03:00 |
| `monthly.includeWeekly` | true |
| `monthly.maxChars` | 6000 |
| `soul.auto` | false |
| `keepVersions` | 30 |

## 10. 当前状态

- **已实现（js-shell 0.2.0）**：system prompt 已不再提示日记/周记。
- 实现计划与取舍细节见 `docs/plan/MEMORY-MAINTENANCE.md`（该目录不纳入版本管理）。
