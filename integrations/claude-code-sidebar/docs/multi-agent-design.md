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
  "agent": "claude",                  // 下一轮使用的 agent
  "mode": "manual", "model": "", "effort": "", "resolved": "…",   // 当前 agent 的设置
  "options": { "codex": { "mode": "auto", "model": "gpt-6.2-sol", "effort": "", "resolved": "…" } },
                                      // 其他 agent 的设置，切回时恢复
  "native": {                         // agent -> 原生会话
    "claude": { "id": "uuid", "synced": 12 },  // synced = 已看过的统一记录条数
    "codex":  { "id": "thread-id", "synced": 8 }
  },
  "messages": [
    { "role": "user", "text": "…", "images": [], "files": [] },
    { "role": "assistant", "agent": "codex", "model": "gpt-6.2-sol",
      "items": [ /* 统一事件：text / thinking / tool / note */ ], "text": "…", "usage": {}, "cost": 0 }
  ],
  "importedFrom": { "agent": "codex", "id": "…" }   // 可选；导入来源
}
```

- 当前 agent 的设置仍放在顶层的 `mode / model / effort`，页面和轮询协议不用改；切换时把旧 agent 的设置存进 `options`，再取出新 agent 的。
- 每条助手回复记录是哪个 agent、哪个模型回答的，界面上显示为例如「Codex · GPT-6.2-Sol」。
- 旧版会话（没有 `version`）读取时自动升级：`agent = claude`，`native.claude = { id, synced: messages.length }`。旧 id 本身就是 Claude 的原生 session id，所以旧会话不用改动原生记录，可以原样续聊。第一次写回前，会把原文件备份到 `sessions-v1-backup/`。

## 3. 适配器接口（`agents/<name>.mjs`）

```js
// createClaudeAgent / createCodexAgent({ uploads, bump, finishRun, ... }) 返回：
{
  id: 'codex', label: 'Codex',
  async options(),                               // { modes, models: [{ value, label, hint }], efforts }
  validate(option, value),                       // 检查 mode / model / effort 是否可用
  async startTurn(run, message),                 // 补增量（catchUp）、确保原生会话存在、发送这一轮
  release(run),                                  // 本轮结束，进程转入空闲计时
  pending(id, request), respond(run, id, request, answer),   // 权限卡片的展示和回复
  interrupt(run), async setOption(session, option, value, active),
  async listHistory(query, owned), async readHistory(id),     // 导入：列出 / 读取原生历史
  dispose(sessionId), disposeAll(),
}
```

- 现有的 `launch / ingest / sendControl` 原样移进 `agents/claude.mjs`。回退文件（rewind）只属于 Claude，仍在 `server.mjs`，直接调用 Claude 适配器导出的 `launch / sendControl`。
- 统一记录转成对话轮次的逻辑在 `agents/shared.mjs`（`transcriptTurns`），两个适配器共用。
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
- 会话里记录的信息全部传递，不做删减：消息、图片、思考过程、每次工具调用的完整参数和输出。各家工具不通用，所以工具调用以结构化文字给出（「〔工具调用：Shell〕参数…输出…」），内容不删减。
- 存的是 CLI 实际交给模型的内容：Claude Code 输出过大时只给模型预览和完整文件的路径，交接时也给这些，接手的 agent 可以自己去读那个文件；Codex 交给模型前会截掉长输出的中间部分。我们从 app-server 事件拿到的 `aggregatedOutput` 是否也是截断版，还没有用真实 Codex 确认。
- 页面显示的工具详情仍按长度截断；完整内容挂在工具条目不可枚举的 `raw` 字段上（不会随轮询发给页面），回复结束时写到 `uploads/<会话>/tool-data/<uuid>.json`，条目里只记 `rawRef`。改动前的旧记录没有完整内容，只能用显示用的截断字段。
- 唯一的取舍是对方的上下文窗口：超出时先把最早的工具调用换成 400 字摘要，再省略最早的轮次，并在开头注明。以后可以改成先让原 agent 把较早部分压缩成摘要。
- 模型内部状态不传递，也无法传递：Codex 加密的推理内容、提示缓存、CLI 的运行时状态。
- 文件状态不需要同步：两个 agent 操作的是同一个项目目录。

## 6. 界面

- 输入框工具栏新增 **agent 选择器**，放在权限模式、模型、思考强度旁边。切换后，后面三个下拉框按该 agent 的能力刷新。
- 每条回复显示 agent 和模型。
- 「导入会话」保留来源切换（Claude Code / Codex），导入后成为普通会话。

## 7. 实施步骤（2026-12-02 已全部完成）

1. **统一记录和适配器层**：把 Claude 抽进 `agents/claude.mjs`，加上旧会话升级和备份。功能和现有会话行为不变。
2. **Codex 适配器和 agent 选择器**：新会话可以选 Codex，审批走卡片。
3. **切换补增量**：同一会话切换 agent，回复标注 agent 和模型。
4. **导入统一化（2026-12-03 改为细转换）**：任何来源导入后都可以选任意 agent 接着聊。导入沿用原生会话 ID，并把来源记为该 agent 的原生会话（`synced = 消息数`），所以同一来源只导入一次；导入时保留完整历史（工具调用、思考和图片）。

每一步都在开发副本（端口 47822，数据目录 `%LOCALAPPDATA%\ClaudeCodeSidebar-dev`）里验证，不影响正式版。验证结果见 [PROGRESS.md](PROGRESS.md)。

## 8. 分叉（2026-12-02）

同一会话内切换 agent 和分叉成新会话两种方式并存，按需选择。

- **入口**：会话行的右键或 `⋯` 菜单 →「分叉会话」，复制全部历史；每条回复的右键菜单 →「从这里分叉」，只复制到这条回复为止。
- **独立副本**：新会话有新的会话 ID，标题加「（分叉）」，`native: {}`。两个分支之后各自创建原生会话，互不写入；父会话完全不受影响。
- **复制内容**：统一记录整体复制（用户消息、图片、工具条目、费用）。`uploads/<原会话>` 整目录复制到 `uploads/<新会话>`，附件路径改写为新目录，`rawRef` 指向的完整工具数据和工具图片随目录一起生效，所以删除父会话不会破坏分叉。
- **不复制**：文件检查点 `checkpoint` / `rewind` 属于原 Claude 原生会话，在新会话里无法撤销，直接去掉；`importedFrom` 也去掉。`usage` 只保留累计费用，上下文占用在第一次回复后重新统计。
- **agent**：分叉沿用原会话当前的 agent，打开后可直接用输入框选择器切换；服务端也支持分叉时指定 `agent`（`fork_session` 的 `agent` 参数），该 agent 的独立设置会随 `options` 恢复。
- **实现**：`fork_session({ id, turn?, agent? })`，在 `server.mjs`。回复进行中、会话为空、项目正在回退文件时拒绝；`turn` 是统一记录里的下标，复制到该条为止（含）。

## 9. 文件编辑、本地 / 远程目录与终端（2026-12-02，终端与 File 视图 2026-12-03 更新）

目标：让 File 视图和右侧栏像本地 IDE 一样浏览、编辑项目，同时支持通过 SSH 操作远程目录。**agent 始终运行在本机**，远程只是 `ssh` 的操作对象；不在远程安装或启动 Node、Claude、Codex。

### 9.1 项目绑定

- 每个项目必须有一个本地目录；远程目录可选。远程绑定按本地项目的规范路径索引，保存在数据目录的 `project-remotes.json`。
- 远程支持两种写法：
  - `alias`：`~/.ssh/config` 里的别名，只填别名和远程绝对目录；
  - `manual`：`host`、可选 `user`、`port`、`identityFile`，以及远程绝对目录。
- 真正连接时使用 OpenSSH：`-T -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=8`。路径全部 shell-quote；绑定目录就是远程项目根。
- 每个远程保持一条常驻的 `ssh -T ... bash -s` 命令通道（和 VS Code Remote 的做法一致），命令用随机标记分段并串行执行，空闲 10 分钟关闭，服务退出时统一清理。第一次调用要建立连接（约 1 秒），之后列目录约 150 ms。每条命令的 stderr 先写到远程临时文件，再随退出码一起回传，避免和 stdout 交错或串到下一条命令。Windows OpenSSH 的 ControlMaster 复用实测不可用（每次会话都报 mux reset 并退回直连），所以没有使用它。
- 页面在项目行菜单 →「远程目录…」里填写，保存前先用 `test_project_remote` 连接并检查目录。

### 9.2 文件系统工具

`list_dir`、`read_project_file`、`write_project_file`、`git_status`、`git_diff` 都接受可选 `root: 'local' | 'remote'`，默认本地。

- 本地路径做 `resolve` 加 `relative` 包含检查，拒绝 `.git` 段、符号链接和硬链接；读上限 2 MB（附件 5 MB，媒体预览 20 MB），预览文本截断到 400k 字符，二进制文件只返回元信息。
- 远程由 `remote.mjs` 执行：列目录（带类型和大小）、读取（base64 或文本）、哈希、Git 状态与 diff。写入走临时文件加 `mv`，并要求目标是普通文件且不是符号链接。
- 写回用 SHA-256 作为冲突令牌：请求带上读取时的 `hash`，磁盘内容变了就返回 `conflict`，由页面选择重新加载、强制保存或保留本地修改。CRLF / BOM 在读取时识别，保存时原样写回；本地写入保留文件 mode。

### 9.3 页面

- File 视图是已打开文件的多标签编辑器，内置 CodeMirror 5（本地 `vendor/`），失败时退回 textarea。支持 `Ctrl+S`、还原、重新读取、自动换行、复制。界面按 VS Code 的层次组织：顶部 35px 文件标签栏（选中项带强调色顶边，关闭按钮只在悬停或选中时出现）、面包屑路径（目录可省略、文件名加粗）加「更多操作」菜单、底部状态栏（语言、UTF-8、CRLF/LF、BOM、大小、光标行列和未保存标记），语法高亮有独立明暗配色。文件标签可以拖动排序，顺序在重载后保留。已打开文件的标签右键菜单和「更多操作」菜单都提供「复制相对路径」「复制绝对路径」。远程标签标注「远程」，面包屑显示远程绝对路径。
- 图片（png/jpg/gif/webp/bmp/ico/avif/svg）、音频（mp3/wav/ogg/m4a/aac/flac）和视频（mp4/webm/ogv/mov）直接在 File 视图预览：`read_project_file` 新增 `media` 参数，按 base64 返回（上限 20 MB，本地和远程相同），页面转成 Blob URL 后交给 `<img>` / `<audio>` / `<video>`。状态栏显示「图片 / 音频 / 视频」；超过上限或不是媒体文件时仍走文本或二进制提示。
- 文件树同时显示本地和远程两个根：根行用绑定目录名显示，并标注「本地 / 远程」，两个根可分别展开收起；目录按需加载并显示 Git 状态。右键文件或文件夹可新建文件/文件夹、重命名、删除（二次确认）、复制相对或绝对路径，本地条目还能在资源管理器中显示；工具栏提供新建文件/文件夹按钮，名称在树内行内输入，回车确认、Esc 取消。Git 标签按根分节（节可收起），每节再按已暂存 / 更改 / 未跟踪分组（分组也可收起）。
- 右侧栏固定三个标签：文件、Git、对话。「对话」不是只在终端打开时出现，任何视图下都能切过去直接输入。输入框始终只有一份 DOM：平时在 `main` 底部；切到「对话」或打开终端时，同一个表单移到右侧栏的对话面板里，标记 `data-in-panel` 后底部不再留空位；离开对话且终端关闭时，恢复到底部。打开终端会自动切到「对话」并记住原标签，隐藏终端后切回原标签。主区域顶部另有一个键盘图标，可以手动隐藏底部输入框：侧栏保持在「文件」或「Git」，需要输入时切到「对话」，再点一次开关回到底部；隐藏状态进入自动重载快照，终端打开时该开关隐藏。发送按钮右侧也有一个「隐藏输入框」按钮，作用相同，输入框在侧栏面板里时不显示。
- 拖拽和选区引用沿用原设计，`read_project_file` 按根读取远程内容；插入引用时远程文件使用远程绝对路径。编辑器（CodeMirror）或只读预览里的选区拖到输入框时，`dragstart` 写入 `application/x-cc-selection`（项目、根、路径、`file`/`diff`、起止行、原文）和完整的 `text/plain`，输入框在 `dragover` / `drop` 里读自定义类型并生成上下文附件：名字为「文件名:起止行」，内容是带 `[摘录：绝对路径 第 x-y 行]` 抬头的原文，不再把选区当纯文本插入。拖拽统一使用复制语义（`effectAllowed = 'copy'`、`dropEffect = 'copy'`），避免 CodeMirror 默认的 `copyMove` 在拖入输入框时把源文本移走；`text/plain` 保留原文，所以拖到终端等其它目标仍是正常粘贴。文件树和文件标签的文件行拖入仍是附件或 `@路径`，目录行拖入改为插入 `@目录/` 引用。终端与对话之间双向传递：在 xterm 里选中文字后拖到输入框，松手时把 `term.getSelection()` 插入光标处；把文本拖到终端区域会通过 `term.paste()` 写入 PTY（启用 bracketed paste 时由 xterm 处理）。终端三点菜单也提供「复制选中内容」和「选中内容插入对话」，没有选区时置灰。
- 操作结果（保存、绑定、添加附件等）用右下角 toast 显示并自动消失；输入框左上角的 `#status` 只表示连接或慢请求，不再保留历史操作。输入框不再放「恢复输入焦点」按钮，也不再根据英文输入自动重置焦点；需要时可用会话目录顶部菜单里的「恢复输入焦点」。
- 自动重载恢复视图、面板宽度/折叠、标签、已打开文件、展开的目录（含两个根）、终端可见性、高度、标签和当前标签；终端恢复要等本地 API 就绪后再开始轮询。

### 9.4 终端

- 终端面板和消息输入框原本占 `main` 的同一行。现在打开终端时，输入框如果可用会移到右侧栏的「对话」标签里，底部不再显示；右侧栏被折叠时底部输入框仍然隐藏。隐藏终端后输入框回到底部，并恢复打开终端前的右侧栏标签。面板高度可拖拽（双击恢复），默认 280px，并受视口高度约束。
- 使用真实 PTY（`vendor/node-pty/`），不是执行命令的控制台。本地启动 PowerShell（Windows 上启用 `useConptyDll`，避开 Node 24 下 conhost 助手的 `AttachConsole` 报错）；远程用 `ssh -tt` 进入绑定目录并执行登录 shell。因此提示符、颜色、行编辑、窗口尺寸、`Ctrl+C`、`vim` / `top` 等全屏程序都按终端语义工作。
- 页面用 xterm.js（`vendor/xterm/` + fit 插件）渲染：服务端保存原始 ANSI 输出和偏移，页面按 2 秒长轮询增量读取，按键通过 `terminal_input` 原样写回 PTY，`FitAddon` 计算列行后调用 `terminal_resize`。字体、滚动回看（5000 行）和明暗主题跟页面一致。
- 支持多个终端标签：标签栏显示标题、本地/远程标记、关闭按钮和启动中的转圈；可以新建、切换、关闭。新建按钮是加号与向下箭头组成的一体控件，紧跟在最后一个标签之后：点加号直接新建本地终端，点箭头选择本地或远程（未绑定远程目录时置灰）。清空屏幕、关闭全部终端收在行尾三点菜单；行尾另有参照 VS Code 的最大化 / 还原（全屏图标）和隐藏（X）按钮，最大化时终端占满消息和文件区域。标签多时标签区横向滚动，使用和输入框一致的细滚动条（8px 轨道、4px 可见滑块），切换标签时自动把当前标签滚入可视范围；当前标签用一层半透明填充标示，不再用下划线。关闭标签会销毁对应 PTY，隐藏整个面板不会。终端类型在新建时选择，不重启已有会话。
- 进程退出时服务端追加一条灰色退出提示，标签变灰并显示退出码；不会自动重启。`Ctrl+C` 在有选中文字时复制，没有选中时作为中断发送。
- 服务端 `terminal.mjs` 用 `killProcess` / `destroy` 统一清理：运行中的进程在 Windows 上先 `taskkill /T /F`，然后显式释放 ConPTY 的 worker socket，确保 `closeAll()` 后 Node 事件循环能退出。

### 9.5 agent 的远程上下文

- 每次 `startTurn` 都重新读取项目绑定。说明由 `projectAgentContext` 生成：本地目录、远程 `label:directory`、推荐的 `ssh -T [opts] '<alias>' 'cd -- <dir> && <command>'` 调用方式，以及「不要尝试在远程启动 agent/Node」。
- Claude 在进程启动时把说明放进 `--append-system-prompt`。CLI 默认会把 system prompt 快照到会话第一次请求，之后 `--resume` 沿用旧快照，所以启动参数同时加 `--system-prompt-snapshot off`；说明变化时结束该会话的 CLI，再带最新说明重启（`--resume` 保留历史）。
- Codex 新 thread 用 `thread/start` 的 `developerInstructions`；已有 thread 在说明变化时用 `thread/inject_items` 注入一条 `role: developer` 的消息。解除绑定时注入「不再有远程绑定，改用本地目录」的说明。
- 说明的哈希记在 `native.<agent>.context`，只在新增、修改或解除绑定时重发，不会每轮重复注入；旧会话第一次遇到绑定也会补。这样绑定在会话中途变化、切换 agent、导入或分叉后的下一条消息，模型都能拿到最新值。

### 9.6 验证

- 服务端临时套件：远程列目录、读取、写入、Git、越界路径拒绝；持久 SSH 通道的首次/后续调用耗时、stderr 与退出码隔离、空闲关闭；PTY 本地 PowerShell 和远程 `ssh -tt` 的启动、提示符、输入、尺寸调整、退出码，以及关闭后 Node 进程干净退出。
- 无头 Edge 临时实例：紧凑布局、File 视图标签/面包屑/状态栏、双根文件树（目录名 +「本地 / 远程」标记）、根行展开收起、树上的 Git 标记、文件夹右键菜单不含展开/收起、编辑器保存与冲突、toast 自动消失、Git 分节与分组折叠/展开及 diff、远程浏览/编辑/保存、远程路径、工具栏新建文件并自动打开、根菜单新建文件夹、重命名同步已打开标签、删除文件并关闭标签、相对与绝对路径复制、会话目录菜单里的「恢复输入焦点」、终端替换输入框占位、多个标签的新建/切换/关闭、加号与箭头的新建菜单、三点菜单清屏与关闭全部、最大化/还原、终端操作按钮图标齐全、xterm 真实键入与 PTY 回读、尺寸同步、隐藏后进程保留、`ssh -tt` 远程终端、自动重载后终端标签和输出恢复、远程绑定对话框预填。
- 2026-12-03 新增验证：右侧栏「对话」标签常驻、切到对话时输入框移入侧栏且底部无空位、切回「文件」后输入框回到底部、打开终端自动切到对话、隐藏终端恢复原标签；主区域输入框开关隐藏后底部让出整块高度（消息区实测增加 152px）且侧栏停在文件标签、切到对话显示输入框、再点开关恢复并聚焦输入框、隐藏状态在界面自动重载后保留、终端打开时开关隐藏且关闭后保持隐藏；文件标签右键菜单和「更多操作」菜单都包含「复制相对路径 / 复制绝对路径」，复制值分别为 `dijkstra.cpp` 和 `D:\claude\projects\test\dijkstra.cpp`；本地目录展开点击到出现子项约 8 ms（缓存后 1–3 ms），服务端 `list_dir` 约 4–6 ms；8 个终端标签时标签区可横向滚动、自动把当前标签滚入视野、当前标签为半透明填充且没有下边框；终端三点菜单包含复制选中内容和插入对话；图片和音频在 File 视图渲染为 `<img>` / `<audio>`（Blob URL），状态栏标注类型；文件标签拖拽排序后顺序保持。
- 仍未验证：真实远程主机上的大文件、慢链路和连接中断重试；远程 shell 退出后的自动重启（目前只显示退出提示）；Windows 以外的 ConPTY 清理路径；超过 20 MB 的媒体文件。

## 10. 桌面窗口（2026-12-03）

目标：双击就能打开、有独立窗口，但不带上百 MB 的 Electron 运行时。

- CC GUI 是 JetBrains 插件，界面复用 IDE 的 JVM 和浏览器组件；本项目同理，复用系统已安装的 Node.js 和 Edge。
- 打包产物是 `dist/codex-cc/`：`app/`（服务端、页面、`vendor/`）、约 19 KB 的 `codex-cc.exe` 启动器和 `desktop.json`，合计约 6.5 MB。
- 启动链：`codex-cc.exe` 读取 `desktop.json`（Node、Edge、端口、数据目录、窗口尺寸），设置环境变量后运行 `server.mjs --desktop`；后者确保本机服务已启动，再用 Edge `--app=http://127.0.0.1:<port>/` 打开无地址栏窗口，浏览器配置放在数据目录的 `desktop-profile`。Edge 缺失时退回系统默认浏览器。
- 服务端仍只监听 `127.0.0.1`，页面和 API 的鉴权方式不变；`/favicon.ico` 和 `/assets/claude-code.png` 是不需要令牌的静态资源，但同样校验 Host。
- 包是代码快照，不是安装器：更新源码后重新运行 `Build-Desktop.ps1`。加 `-CreateShortcut` 可创建桌面快捷方式。

## 11. 导入：接管来源 + 细转换（2026-12-03）

导入仍然接管来源的原生会话，只是读取时不再只取对话文字。

- **绑定**：应用会话沿用原生会话 ID，`native[agent] = { id, synced: 消息数 }`，`importedFrom: { agent, id }`。来源 agent 直接续聊自己的原生会话，无需补历史；其他 agent 第一次使用时收到整段转写记录。
- **一次性**：导入后来源原生会话归本应用所有，从导入列表里隐藏；重复导入返回 `imported: false`。应用里的普通会话同理，它们的原生会话不会被列出来。
- **细转换**：导入时保留完整内容。
  - Claude：按原生 jsonl 的 `assistant` 内容块保留 `text`、`thinking`、`tool_use`；`tool_result` 回填到对应工具条目（显示字段截断，完整参数和输出写进 `uploads/<会话>/tool-data/`），工具结果里的图片存到 `uploads/<会话>/tool-images/`。用户消息中的 base64 图片保留在 `message.images`。
  - Codex：保留 `message` 的文字、`reasoning` 的摘要、`function_call` / `custom_tool_call` / `local_shell_call` 的输入与 `*_output` 的结果，以及结果里的 `input_image` 图片。`event_msg` 等重复事件跳过。
  - 两类工具条目都与实时会话同形（`type: 'tool'`、`name`、`detail`、`input`、`result`、`rawRef` 等），页面可以显示工具卡片，切换 agent 时 `transcriptTurns` 也能拿到完整内容。
- **过滤**：斜杠命令（`<command-message>` / `<command-name>`）、`[Request interrupted by user]`、`system-reminder`、Codex 的 `environment_context` 等注入内容不进入统一记录。
- **旧导入**：此前导入的会话仍保留 `native.<agent>` 绑定，继续按原方式续聊；如果旧导入的记录已经缩水，删除该会话后来源会重新出现在导入列表里，可以重新导入获得完整版本。
