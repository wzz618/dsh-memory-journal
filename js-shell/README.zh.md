# dsh-memory-journal（宿主插件）

[English](README.md) | 中文

给 DeepSeek Harness 用的轻量 Cordis 插件。把长期记忆（`SOUL.md`、
`USER.md`、`MEMORY.md`、今天的日记）自动注入每次对话的 system prompt，
并提供 HTTP API 查看/编辑这些文件。每个路由都先经过宿主 `connection`
服务的准入校验——同源 Host/Origin 栅栏 + 浏览器登录 token——跨站调用和
DNS rebinding 都会被拒；只查回环地址挡不住这些，因为用户浏览器里打开的
任意页面也是从 `127.0.0.1` 发起请求的。显式的记忆检索/写入/日记工具由
配套的 [py-mcp](../py-mcp) MCP server 提供，不在这里。

不是 DeepSeek 官方插件。

## 安装

```sh
npm install -g dsh-memory-journal
```

通过 overlay 启用，例如本仓库的
[`examples/dsh-memory-journal.cordis.yml`](../examples/dsh-memory-journal.cordis.yml)：

```sh
dsh web --patch "$PWD/examples/dsh-memory-journal.cordis.yml"
```

`enabled: true` 只在 `scopes.json` 第一次创建时用作全局默认值（默认到处
都是开的）；之后是否注入由 `scopes.json` 自己决定（见下），可以在
`cordis.patch.yml` 里改，也可以从 UI 上改。

## 它做什么

- 插件挂载时立即生成 `SOUL.md`/`USER.md`/`MEMORY.md` 的起始内容。
- 把这三个文件加上今天的日记注入 system prompt，顺序为 prompt 缓存稳定性
  设计（稳定的文件在前，日记放最后）。
- 按 `scopes.json`（插件自己维护的小型存储，会话 > 工作区 > 全局，不是
  Cordis config）解析这次请求是否真的要注入，取值依据是当前 agent 的
  `session.header.id`/`.cwd`。
- 开启后台维护后，由一个隐藏的只读 subagent 静默整理：追加当天日记、定期压缩
  daily/MEMORY、合并 USER、生成周记/月报。它不会在对话里说话。见
  [docs/maintenance.zh.md](../docs/maintenance.zh.md)。
- 在输入框下方显示一个 📓 状态条（`conversation.composer.dock`），可以
  切换全局/工作区/会话各自的开关。窗口变窄时状态条保持单行、超出部分
  显示省略号（和宿主自己的统计条一致），悬停气泡和展开后的菜单仍能看到
  完整层级与开关状态。
- 在 Web 客户端的设置弹窗里加一个"记忆"页面（`settings.section`），可以
  浏览所有真实存在的日记/周记（最新月份/年份默认展开，当天/本周没写时
  显示一个可点击的占位行）以及 `MEMORY.md`/`SOUL.md`/`USER.md`，五种都支持
  查看态/编辑态切换。页面顶部有"记忆文件"和"维护统计"两个 tab；后者只统计
  DSH 自动记忆维护：今日/本周/本月更新次数和累计 token（自动进位为 k/m/b）。
- `GET /api/dsh-memory-journal/entries` 列出所有真实存在的日记/周记条目
  （日期或 ISO 周标签 + mtime），给设置页的列表用。
- `GET`/`POST /api/dsh-memory-journal/file?target=<soul|user|memory|daily:YYYY-MM-DD|weekly:YYYY-Www>`
  按 py-mcp `MemoryStore` 同一套命名读/写某一个文件。`POST` 需要带上
  `{ target, content, expectedMtimeMs }`：`expectedMtimeMs` 必须是上次读到
  的那个 mtime（文件还不存在就传 `null`）——如果文件在此期间被改动过
  （比如被 MCP server 写入），保存会返回 `409` 并拒绝，而不是悄悄覆盖掉
  并发的改动。
- `POST /api/dsh-memory-journal/scope`（和上面每个路由一样先过 `connection`
  准入校验；未登录或跨站调用返回 `401`/`403`）。

完整图景（包括配套的 MCP server 和已知限制）见[仓库 README](../README.md)。

## 兼容性

- DSH：`>=0.2.1-rc.5 <1.0.0-0`（声明在 `engines.dsh`）。已在
  `0.2.3-alpha.4` 和 `0.3.0-rc.1` 上验证；`0.2.1-rc.5` 仍是声明的下界。
- Node：插件本身要求 `>=20`。DSH 0.3 宿主要求
  `^24.22.3 || >=26.13.1`；插件不会额外抬高这个门槛。

## License

MIT
