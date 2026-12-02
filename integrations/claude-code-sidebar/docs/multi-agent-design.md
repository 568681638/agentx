# codex-cc 多 agent 设计

目标：同一个会话可以随时切换底层 agent（第一批只做 Claude Code 和 Codex）。任何 agent 的历史都能导入，导入后选哪个 agent 都能接着聊。底层始终调用真实的 agent CLI。

## 1. 核心思路

会话属于应用，不属于某个 agent。

- 应用保存一份**统一记录**（transcript），这是唯一的事实来源。
- 每个 agent 在会话里挂一个**原生会话**：Claude 的 session id，或 Codex 的 thread id。
- 每个原生会话记一个**同步游标**，表示它已经看过统一记录的第几轮。
- 发送消息前，先把目标 agent 还没看过的轮次补给它，再发新消息。
- 来回切换只补增量，不会重复灌整段历史。

两种补历史的方式都已实测可用：

| agent | 补历史的方式 | 验证 |
|---|---|---|
| Claude Code | 转写为原生 jsonl，追加到 `~/.claude/projects/<项目>/<id>.jsonl`，再 `--resume` | 导入 Codex 会话后，CC 正确复述了原对话 |
| Codex | `codex app-server` 的 `thread/inject_items`，注入 Responses API 的 message 条目 | 注入两轮假对话后，Codex 正确复述了内容 |

## 2. 统一记录格式（`sessions/<id>.json`，version 2）

```jsonc
{
  "version": 2,
  "id": "uuid", "title": "…", "project": "D:\\…",
  "agent": "claude",                  // 下一轮默认使用的 agent
  "options": { "claude": { "model": "", "effort": "", "mode": "manual" },
               "codex":  { "model": "", "effort": "", "mode": "manual" } },
  "native": {                         // agent -> 原生会话
    "claude": { "id": "uuid", "synced": 12 },  // synced = 已看过的统一记录条数
    "codex":  { "id": "thread-id", "synced": 8 }
  },
  "messages": [
    { "role": "user", "text": "…", "images": [], "files": [] },
    { "role": "assistant", "agent": "codex", "model": "gpt-6.2-sol",
      "items": [ /* 统一事件：text / thinking / tool / note */ ], "text": "…", "usage": {}, "cost": 0 }
  ],
  "importedFrom": { "agent": "codex", "id": "…" }   // 可选
}
```

- 每条助手回复记录是哪个 agent、哪个模型回答的，界面上显示为例如「Codex · gpt-6.2-sol」。
- 旧版会话（没有 `version`）读取时自动升级：`agent = claude`，`native.claude = { id, synced: messages.length }`。旧 id 本身就是 Claude 的原生 session id，所以旧会话不用改动原生记录，可以原样续聊。第一次写回前，会把原文件备份到 `sessions-v1-backup/`。

## 3. 适配器接口（`agents/<name>.mjs`）

```js
export default {
  id: 'codex', label: 'Codex',
  capabilities: { modes: ['manual', 'auto', 'bypassPermissions'], efforts: [...], images: true, rewind: false },
  models(),                                      // 可选模型列表
  async ensure(session, project),                // 确保原生会话存在，返回 native id
  async catchUp(session, turns),                 // 把统一记录的增量补进原生会话
  async startTurn(run, turn),                    // 发送一轮，事件写入 run（复用现有 run/bump/poll 机制）
  interrupt(run), respond(run, requestId, answer), setOption(run, key, value),
  listHistory(query), readHistory(id),           // 导入用：列出 / 读取原生历史，转成统一记录
}
```

- 现有的 `launch / ingest / sendControl` 原样移进 `agents/claude.mjs`。行为不变，只是多了 `catchUp`，把现有的导入转写逻辑通用化。
- `run.items` 继续作为统一事件流，界面和轮询协议基本不变：text、thinking、tool（含 toolCallId、input、result）、note，加上 requests（权限、提问、计划）。

## 4. Codex 适配器

- **进程**：每个会话常驻一个 `codex app-server`（stdio，JSON-RPC 不带 `jsonrpc` 字段），空闲 10 分钟后回收，和 Claude 一致。
- **流程**：
  1. `initialize`（`experimentalApi: true`）
  2. `thread/start`，没有原生会话时用；或 `thread/resume`，已有时用
  3. `thread/inject_items`，补增量
  4. `turn/start`
  5. 收 `item/*` 和 `item/agentMessage/delta`，直到 `turn/completed`
- **事件映射**：
  - `agentMessage` → text
  - `reasoning` → thinking
  - `commandExecution` / `fileChange` / `mcpToolCall` / `webSearch` → tool
  - `thread/tokenUsage/updated` → usage 和上下文占用
  - `turn/completed` 且 `status=failed` → 错误
- **审批**：`item/commandExecution/requestApproval`、`item/fileChange/requestApproval` 转成现有的权限卡片，用户点允许或拒绝后回 `{decision}`。
- **权限模式**：
  - 「每次询问」：`approvalPolicy=on-request` + `workspace-write`
  - 「自动」：`approvalPolicy=never` + `workspace-write`
  - 「完全放行」：`danger-full-access`
  - 计划模式等 Codex 不支持的选项，在界面上置灰
- **中断**：`turn/interrupt`。回复进行中追加的消息仍走现有队列。
- **子 agent**：只处理本 thread 的事件，避免子 agent 的 `turn/completed` 提前结束本轮。

## 5. 切换时传过去的内容

- 用户消息和助手回复按原文传。图片只给 Claude 传原图，给 Codex 用 `input_image`，旧图丢失时写文字标注。
- 工具调用和结果转成文字摘要，每条最多约 400 字，例如「〔Codex 执行〕npm test → 3 passed」。各家工具不通用，无法原样传递。
- 文件状态不需要同步：两个 agent 操作的是同一个项目目录。

## 6. 界面

- 输入框工具栏新增 **agent 选择器**，放在权限模式、模型、思考强度旁边。切换后，后面三个下拉框按该 agent 的能力刷新。
- 每条回复显示 agent 和模型。
- 「导入会话」保留来源切换（Claude Code / Codex），导入后成为普通会话。

## 7. 实施步骤

1. **统一记录和适配器层**：把 Claude 抽进 `agents/claude.mjs`，加上旧会话升级和备份。功能和现有会话行为不变。
2. **Codex 适配器和 agent 选择器**：新会话可以选 Codex，审批走卡片。
3. **切换补增量**：同一会话切换 agent，回复标注 agent 和模型。
4. **导入统一化**：任何来源导入后都可以选任意 agent 接着聊。

每一步都在开发副本（端口 47822，数据目录 `%LOCALAPPDATA%\ClaudeCodeSidebar-dev`）里验证，不影响正式版。
