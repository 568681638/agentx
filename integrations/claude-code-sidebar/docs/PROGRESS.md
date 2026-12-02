# codex-cc 开发进度（交接用）

更新：2026-12-02

## 产品方向（用户已确认）

- **只做网页版**。Codex 插件入口不再维护，也不要为它做适配或排查。
- 目标是一个通用 agent 网页，底层调用真实的 agent CLI。
- **同一个会话可以随时切换底层 agent**，第一批只接 Claude Code 和 Codex。
- 可以导入任意 agent 的会话历史，导入后选任意 agent 接着聊。
- 完整设计见 [multi-agent-design.md](multi-agent-design.md)。

## 两个目录（不能混用）

| | 正式版（用户日常在用） | 开发版 |
|---|---|---|
| 代码 | `D:\claude\projects\codex\ai-agent`（分支 main，**改动未提交**） | `D:\claude\projects\codex\ai-agent-multi-agent`（worktree，分支 `multi-agent`） |
| 地址 | http://127.0.0.1:47821/ | http://127.0.0.1:47822/ |
| 数据 | `%LOCALAPPDATA%\ClaudeCodeSidebar` | `%LOCALAPPDATA%\ClaudeCodeSidebar-dev`（`CC_SIDEBAR_HOME`） |
| 启动 | `node integrations/claude-code-sidebar/server.mjs --open`（需设 `CC_SIDEBAR_DEFAULT_PROJECT`、`CC_SIDEBAR_CLAUDE_EXECUTABLE`） | `integrations/claude-code-sidebar/Start-DevServer.ps1` |

- 多 agent 开发只在开发版里做。正式版只修用户报告的 bug。
- 正式版修复后，要同步到开发分支（见下面的提交记录）。
- 两边共用 Claude Code 的原生会话目录 `~/.claude/projects`。
- 重启正式服务：先 `POST /api/shutdown`（带 Bearer 令牌，令牌在数据目录的 `local-server.json`），再运行 `--open`。服务空闲时，`--open` 也会自动替换旧版本。

## 已完成（正式版和开发版都有）

- 本机 HTTP 服务（`server.mjs --serve`），网页直连，令牌鉴权，校验 Host 头。
- 导入 Codex 会话，转写为 Claude 原生 jsonl 后可以用 CC 续聊，已实测。
- 导入弹窗：按项目分组，默认折叠，来源可切换 Claude Code / Codex。
- 项目信息：项目菜单入口，「全局 / 项目」范围筛选。
- 剪贴板历史：每条记录是固定高度卡片，可展开。
- 轮询：25 秒长轮询，失败后持续退避重试，并提示「宿主慢」。
- 「+ 项目」的文件夹选择器：模拟 F24 按键并加一个置顶 owner 窗口，保证弹到最前。
- 页面底部空白：`body { position:fixed; inset:0 }` 固定撑满视口。用户在 Chrome 上确认正常；Edge 上待用户复测，无头 Edge 测量正常。

## 开发分支提交

`36f0cd1` 基线快照 → `c3e456f` 开发副本启动脚本、服务改为 Start-Process 启动 → `6a1a38c` 设计文档 → `f1f40aa` 文件夹选择器修复 → `c165727` 视口撑满。

## 已验证的技术前提

- Claude：把历史写成原生 jsonl 后 `--resume`，能接上上下文。
- Codex：`codex app-server` 的 `thread/inject_items`（Responses API 的 message 条目）能注入历史，Codex 能正确复述。用到的流程是 initialize（`experimentalApi: true`）→ `thread/start` → `inject_items` → `turn/start` → 收 `item/agentMessage/delta`，直到 `turn/completed`。
- 本机 Codex CLI：`%LOCALAPPDATA%\OpenAI\Codex\bin\<hash>\codex.exe`，版本 0.171.0-alpha。协议 schema 可用 `codex app-server generate-json-schema --out <dir>` 生成。
- 参考实现：CC GUI 的 IDEA 版（MIT），`ai-bridge/services/codex/codex-appserver-client.js` 和 `docs/codex/app-server.md`。

## 下一步（设计文档第 7 节）

1. **统一记录和适配器层**：把 `launch / ingest / sendControl` 移进 `agents/claude.mjs`；会话格式升到 version 2（含 `native.{agent}.{id,synced}`）；旧会话自动升级，升级前备份到 `sessions-v1-backup/`。完成后功能和现有会话行为不变。
2. **Codex 适配器**（每个会话常驻一个 app-server，审批请求转成权限卡片）。输入框加 agent 选择器。
3. **切换 agent 时补增量**：Claude 走原生 jsonl，Codex 走 `inject_items`。每条回复标注 agent 和模型。
4. **导入统一化**：任何来源导入后都可以选任意 agent 继续。

## 注意

- 正式版 main 上的改动都没提交，用户没要求提交。
- 代码用 CRLF 换行，用 Python 做文本替换时要先统一换行再写回。
- 用 Python 写 JS 字符串时，`'\n'` 要写成 `'\\n'`，这个坑已经踩过多次。
