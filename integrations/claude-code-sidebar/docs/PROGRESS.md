# codex-cc 开发进度（交接用）

更新：2026-12-03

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
- 两边共用 Claude Code 的原生会话目录 `~/.claude/projects`；开发版的 Codex 会话也写进用户真实的 `~/.codex/sessions`。
- 重启服务：先 `POST /api/shutdown`（带 Bearer 令牌，令牌在数据目录的 `local-server.json`），再运行 `--open`。服务空闲时，`--open` 也会自动替换旧版本（版本号按 `server.mjs` 和 `agents/*.mjs` 的内容计算）。

## 已完成（正式版和开发版都有）

- 本机 HTTP 服务（`server.mjs --serve`），网页直连，令牌鉴权，校验 Host 头。
- 导入弹窗：按项目分组，默认折叠，来源可切换 Claude Code / Codex。
- 项目信息：项目菜单入口，「全局 / 项目」范围筛选。
- 剪贴板历史：每条记录是固定高度卡片，可展开。
- 轮询：25 秒长轮询，失败后持续退避重试，并提示「宿主慢」。
- 「+ 项目」的文件夹选择器：模拟 F24 按键并加一个置顶 owner 窗口，保证弹到最前。
- **页面底部空白（Edge，2026-12-02 修复）**：原因是 `body` 本身是 grid 容器，Edge 的豆包插件往 `body` 里插入节点，这些节点变成 grid 子项，多出几行，目录和对话区只占第一行。现在布局放在独立的 `#app`（`position:fixed; inset:0`，带背景色），`body` 只是普通容器。无头 Edge 往 `body` 注入两个节点做对比：旧布局从 705px 缩到 537px，新布局保持 705px。正式版和开发版都已改，正式版刷新页面即可生效。

## 已完成（只在开发版）：多 agent，设计文档第 7 节四步全部完成

1. **统一记录和适配器层**：`agents/claude.mjs`（`launch / ingest / sendControl`、Claude 历史读取、jsonl 补增量）、`agents/codex.mjs`、`agents/shared.mjs`（`transcriptTurns`）。会话升到 version 2，含 `agent`、`native.{agent}.{id,synced}`、`options`（非当前 agent 的设置）。旧会话读取时自动升级，首次写回前备份到 `sessions-v1-backup/`。
2. **Codex 适配器**：每个会话常驻一个 `codex app-server`，空闲 10 分钟回收。事件映射到 text / thinking / tool / note，审批和 `request_user_input` 转成权限卡片，停止用 `turn/interrupt`。输入框加了 agent 选择器，模式、模型、强度按 agent 刷新，Codex 不支持的模式置灰。
3. **切换补增量**：Claude 追加原生 jsonl 再 `--resume`（追加前先结束该会话的 CLI 进程）；Codex 用 `thread/inject_items`。每条回复标注 agent 和模型。
4. **导入统一化（2026-12-03 细转换）**：两种来源的导入都生成 v2 会话，沿用原生会话 ID 并绑定来源（`native[agent].synced = 消息数`），同一来源只导入一次，来源 agent 直接续聊自己的原生会话。导入时保留完整历史（文字、思考、工具调用和输出、图片），其他 agent 首次使用时会收到整段转写记录。
5. **交接不删减（用户确认的原则）**：本项目会话里记录的信息，切换 agent 时全部交给对方，不再压成 400 字摘要；不额外传递模型内部状态。存的是各 CLI 实际交给模型的内容（Claude 的大输出是预览加完整文件路径，Codex 是它自己截断后的版本）。完整的工具参数和输出存到 `uploads/<会话>/tool-data/`，页面显示仍截断。只有超出对方窗口时才压缩最早的工具调用、再省略最早轮次，并注明。旧版导入已经缩水的记录无法还原，删除该会话后重新导入即可得到完整副本。

### 会话分叉（2026-12-02）

与同一会话内切换 agent 并存，按需选择。

- 入口：会话行右键或 `⋯` →「分叉会话」，复制全部历史；每条回复的右键菜单 →「从这里分叉」，只复制到这条回复为止。分叉后自动打开新会话。
- 新会话是独立副本：新 ID、标题加「（分叉）」、`native: {}`（两个分支各自创建原生 agent 会话，互不写入）。父会话不受影响，删除父会话也不影响分叉。
- 复制：统一记录、`uploads/<会话>` 整目录（附件路径改写、完整工具数据、工具图片）。不复制文件检查点和 `importedFrom`（检查点属于原 Claude 原生会话）；`usage` 只保留累计费用，上下文占用重新统计。
- 分叉沿用当前 agent，打开后用输入框选择器切换即可。服务端 `fork_session({ id, turn?, agent? })` 也支持直接指定 agent。
- 拒绝：回复进行中、会话还没有内容、项目正在回退文件。
- 验证（临时数据目录、端口 47999，用后已清理）：会话菜单和消息菜单入口、复制全部 / 复制到指定回复、指定 agent 分叉、空会话拒绝、附件路径改写、tool-data 复制、native 为空；用真实 Claude CLI 在分叉里发消息，新原生 jsonl 带完整历史（含改写后的附件路径），答复正确；分叉里切换 agent 再切回、设置恢复；无头 Edge 检查两个菜单和窄宽度显示。

### Chat / File 视图、文件编辑、本地/远程与终端（2026-12-02，终端与 File 视图 2026-12-03 更新）

参考 CC GUI（JetBrains 插件）的布局，给网页版加文件浏览、编辑和远程操作能力。

- 主区域顶部 `Chat` / `File` 两个平级标签：`Chat` 只显示当前会话；`File` 是已打开文件的多标签编辑器。File 视图按 VS Code 的样子重做：35px 文件标签栏（选中项带顶边强调色，关闭按钮悬停才出现）、面包屑路径（目录省略、文件名加粗）和「更多操作」菜单、底部状态栏（语言、UTF-8、CRLF/LF、BOM、大小、行列表标和未保存状态），CodeMirror 使用明暗两套语法配色。编辑器内置 `vendor/codemirror/` 的 CodeMirror 5.65.16（加载失败时退回 textarea），支持 `Ctrl+S` 保存、还原、重新读取、自动换行、复制和行号。保存走 `write_project_file`：先用 SHA-256 校验磁盘上的内容，冲突时提供「重新加载 / 强制保存 / 保留本地修改」；写回保留原 CRLF 与 BOM，本地写入用临时文件加 `rename`。二进制文件和超过 2 MB 的文件只读，超过 400k 字符的文本截断显示。没有会话或只看项目时也能使用。
- 右侧栏一个面板、两个标签：文件树和 Git 状态。文件树同时显示项目绑定的本地和远程目录，每个根一行，用目录名加「本地 / 远程」标记，可分别展开收起；`list_dir` 懒加载，点击文件在 File 视图打开，并显示 Git 状态 `M/A/D/U/R/C`，目录显示聚合圆点。右键文件或文件夹可新建文件/文件夹、重命名、删除（二次确认）、复制相对或绝对路径，本地条目还能在资源管理器中显示；工具栏也有新建文件/文件夹按钮。Git 状态按根分节，节和「已暂存 / 更改 / 未跟踪」分组都可展开收起，点条目打开该文件的 diff。面板可折叠、拖宽或键盘调整宽度，窄于 900px 时改为覆盖层。
- 本地 / 远程目录：每个项目在项目行菜单 →「远程目录…」里可以绑定一个 SSH 远程目录，支持 `~/.ssh/config` 别名或手动 `user@host`、端口、私钥；保存前先 `test_project_remote` 实际连接。`remote.mjs` 统一处理 SSH 调用、路径 shell-quote、远程 list/read/hash/write 和 Git；写入用临时文件加 `mv`，拒绝符号链接和硬链接。文件树和 Git 面板同时展示本地与远程两个根，新建终端时可以选择本地或远程；远程文件标签标注「远程」，文件信息显示远程绝对路径。绑定保存在数据目录的 `project-remotes.json`，按本地项目规范路径索引。
- 底部终端：改成和输入框共用同一格的真实终端面板——打开时替换输入框，隐藏时输入框回来，高度可拖拽。服务端 `terminal.mjs` 用 `vendor/node-pty/` 创建 PTY：本地运行 PowerShell，远程用 `ssh -tt` 进入绑定目录并执行登录 shell；页面用 `vendor/xterm/` 渲染 ANSI、发送原始按键并上报尺寸。支持多个终端标签的新建、切换和关闭，加号紧跟在最后一个标签之后、点加号直接开本地终端，旁边的向下箭头选本地或远程；清空屏幕和关闭全部终端在行尾三点菜单里，另参照 VS Code 加最大化 / 还原（全屏图标）和隐藏（X）按钮。关闭标签会结束进程，隐藏面板只保留进程。选中文字后 `Ctrl+C` 复制，没有选中时发送 SIGINT。输出保存在服务端的滚动缓冲区里，页面用偏移长轮询增量读取；界面自动重载后从缓冲区回放。旧版 base64 命令哨兵控制台已删除。
- 操作反馈：保存、绑定、附件等结果改为右下角 toast（错误 7 秒、普通 3.5 秒自动消失，最多 4 条）；`#status` 只负责连接和慢请求提示，不再显示上一操作。
- agent 的远程上下文：新会话启动时，若项目有远程绑定，`projectAgentContext` 会把本地目录、远程 `label:directory` 和 SSH 调用方式写进 Claude 的 `--append-system-prompt` 或 Codex `thread/start` 的 `developerInstructions`，并明确不要尝试在远程安装或启动 Node/Claude/Codex。agent 仍运行在本机，只通过 ssh 操作远程目录。
- 拖拽：文件树、Git 条目、文件标签都能拖到输入框；≤5 MB 读成附件（`read_project_file` 的 base64），超过 5 MB 插入 `@路径` 并提示；预览区的选区拖入输入框时生成 `[路径:行号]` 引用。右键菜单也提供「插入 @ 引用」「添加到附件」。
- 界面自动重载会恢复视图、面板宽度/折叠、面板标签、已打开文件和展开的目录（含本地/远程两个根）；终端面板的可见性、高度、终端标签和当前标签也会恢复，恢复后从服务端输出缓冲区回放内容。恢复动作放在本地 API 就绪之后，避免把 `terminal_poll` 发到没有监听的父窗口。
- 验证（临时数据目录、端口 47991 和临时远程目录，已清理）：新版无头 Edge 套件全部通过，覆盖紧凑标签（34px）和文件树行（22px）、File 视图标签/面包屑/状态栏、双根目录名与「本地 / 远程」标记、树上的 `A/M/U` 与目录圆点、文件夹右键菜单不再出现展开/收起、CodeMirror 打开/保存、保存 toast 出现并自动消失且 `#status` 保持为空、外部修改后的冲突提示和强制保存、Git 分节与分组折叠/展开及 diff、在两个根上浏览/编辑/保存（用 API 回读确认内容）、远程路径显示、工具栏新建文件并自动打开、根菜单新建文件夹、重命名同步已打开标签、删除文件并关闭标签、相对与绝对路径复制、会话目录菜单里的「恢复输入焦点」；终端替换输入框（底边对齐、表单隐藏）、本地终端提示符、通过 xterm 输入框真实键入并回读 PTY 输出、两个标签的打开/切换/关闭、加号与箭头的新建菜单、三点菜单清屏与关闭全部、最大化/还原和隐藏、终端操作按钮图标齐全、窗口变化触发 `terminal_resize`、窄宽度不溢出、隐藏面板后进程仍在、重新打开保留标签、`ssh -tt` 远程终端执行命令，以及自动重载后标签恢复和输出回放；项目右键菜单打开远程对话框并预填别名/目录。服务端远程套件（远程列表、读写、Git、越界路径拒绝）和 PTY 套件（本地 PowerShell、远程 `ssh -tt`、尺寸、退出码、进程干净退出）此前也全部通过。另用隔离的 `CODEX_HOME` 启动真实 `codex app-server`，确认 `thread/start` 接受 `developerInstructions`。

### 性能、侧栏 Chat 与多媒体预览（2026-12-03）

- 远程目录换成常驻 SSH 通道：`remote.mjs` 为每个远程保持一条 `ssh -T ... bash -s`，命令用随机标记分段、串行执行，stderr 先写远程临时文件再随退出码回传，空闲 10 分钟关闭，服务退出时统一清理。首次调用约 1.2 s，之后列目录约 150 ms（此前每次 1.2 s 左右）。Windows OpenSSH 的 ControlMaster 实测不可用，没有采用。
- 文件树展开不再闪「正在读取」：目录请求 220 ms 内完成时不显示加载提示，超过才显示；本地展开实测点击到出现子项约 8 ms，缓存后 1–3 ms，服务端 `list_dir` 约 4–6 ms。远程第一次展开仍要建通道，但不会每次都重建。
- 右侧栏固定「文件 / Git / 对话」三个标签。对话标签常驻，不是只在终端打开时出现；输入框只有一份 DOM，切到对话或打开终端时移进侧栏，底部不再占位，隐藏终端后回到原标签和底部输入框。终端与对话可双向传递：选中终端文字拖到输入框会插入，文本拖到终端会 `term.paste()`；三点菜单也有复制选中内容和插入对话。
- 终端标签栏：细滚动条（8px 轨道、4px 可见滑块，和输入框一致），切换时自动把当前标签滚入视野；当前标签改为半透明填充，不再有下划线。
- 已打开文件的标签右键菜单和 File 视图的「更多操作」菜单都能复制相对或绝对路径（远程文件按远程绝对路径生成），此前只有文件树菜单提供。
- 发送按钮右侧新增「隐藏输入框」按钮，和顶部键盘开关作用相同；输入框移到侧栏「对话」里时按钮隐藏，底部开关仍负责恢复。
- 拖拽改成 Trae 式的上下文接入：编辑器或只读预览里选中内容拖入输入框时，写入 `application/x-cc-selection`（项目、根、路径、类型、起止行和原文），输入框拦下 drop，生成名为「文件名:起止行」的上下文卡片，卡片内容是带 `[摘录：绝对路径 第 x-y 行]` 抬头的原文，不再插入纯文本。拖拽统一 `effectAllowed = 'copy'`、输入框 `dropEffect = 'copy'`，解决 CodeMirror 的 `copyMove` 把源文本移走的问题；`text/plain` 仍保留选中的原文，拖到终端等其它目标时照常粘贴。目录树行拖入改为插入 `@目录/`，文件行仍是附件或 `@路径`。
- 主区域顶部新增输入框开关（键盘图标）：手动隐藏后底部输入框不再占位，右侧栏可以继续停在「文件」或「Git」；需要输入时切到「对话」，输入框就在那里；再点开关恢复到底部。隐藏状态写入自动重载快照。终端打开时开关隐藏，输入框固定留在侧栏「对话」。
- File 视图新增图片、音频、视频预览：`read_project_file` 增加 `media` 参数，本地和远程都按 base64 返回（上限 20 MB），页面用 Blob URL 渲染 `<img>` / `<audio>` / `<video>`，状态栏标注类型。
- 已打开文件标签支持拖动排序，顺序随自动重载保留。分屏没有做：会重复编辑器状态，也会让共用输入框和侧栏布局变复杂，当前收益不足。
- 验证（无头 Edge，公开开发实例 47822 + 临时实例）：对话标签常驻和输入框进出侧栏、打开终端自动切到对话并在隐藏后恢复原标签、输入框手动隐藏后底部让出空间且侧栏停在文件标签、切到对话显示输入框、再点开关回到底部、隐藏状态在界面重载后保留、终端打开时开关隐藏、文件标签右键和「更多操作」菜单同时提供相对与绝对路径且复制值正确、8 个终端标签的横向滚动和当前标签自动可见、选中标签填充样式、三点菜单两项、PNG 和 WAV 预览、本地目录展开耗时。语法检查通过。
- 追加验证（无头 Edge）：发送按钮右侧的隐藏按钮在底部可见，点击后表单隐藏、顶部开关 `aria-pressed=true`，再点顶部开关恢复并聚焦输入框；输入框在侧栏「对话」里时按钮为 `display:none`。CodeMirror 选中 1–3 行拖到输入框：dragstart 写入 `application/x-cc-selection` 和完整的 `text/plain`，起止行为 1/3，输入框拦下 dragover/drop，生成 `dijkstra.cpp:1-3` 卡片，输入框文本保持为空；`effectAllowed` 的写入值只记录到 `copy`。只读预览的 `.line` 选区拖入生成 `dijkstra.cpp:3` 卡片；目录行拖入插入 `@log/ `；文件行拖入仍生成 `dijkstra.cpp` 附件卡片。

### 远程绑定同步给模型（2026-12-03）

用户报告：项目已经绑定远程主机，但在对应会话里问模型，模型仍不知道当前绑定的远程目录。

原因有两个：

- Claude 的 `--append-system-prompt` 默认只在会话第一次请求时记录（`--system-prompt-snapshot on`），之后 `--resume` 会沿用旧记录；绑定在会话开始后才配置时，启动参数里的新说明不会生效。
- Codex 的 `developerInstructions` 只在 `thread/start` 时传入，已经存在的 thread 不会更新。

修复：

- Claude 每次 `startTurn` 重新读取 `projectAgentContext`，和进程启动时保存的说明比较；绑定新增、修改或删除时先结束该会话的 CLI，再带最新说明重启（`--resume` 保留历史）。启动参数加 `--system-prompt-snapshot off`，让 `--append-system-prompt` 在每次请求重新生效。
- Codex 在 `ensureThread` 读取说明：新 thread 继续用 `thread/start` 的 `developerInstructions`，并把说明哈希记在 `native.codex.context`；已有 thread 在哈希变化时通过 `thread/inject_items` 注入一条 `role: developer` 的消息。解除绑定时注入「不再有远程绑定，改用本地目录」的说明。旧会话第一次遇到绑定时也会补。
- 前端保存或解除远程目录时的 toast 注明后续对话会自动告知模型。

验证：真实 Claude CLI（隔离数据目录、临时项目，端口 47828）：第一轮无绑定时回复 OK；写入绑定后同一会话第二轮准确回答 `tester@demo.example.invalid` 和 `/srv/demo`，并复述第一轮的暗号（说明 `--resume` 历史保留）；删除绑定后第三轮回「没有」。Codex 用假 app-server 验证：新 thread 不带说明；绑定后注入 `role: developer`；解除后注入改用本地目录；之后新建的 thread 在 `thread/start` 带 `developerInstructions`。真实 Codex app-server 也确认 `thread/inject_items` 接受 developer 消息。

### 桌面版打包（2026-12-03）

用户问：CC GUI 有独立界面，为什么占用那么小；能不能也封装成双击打开的桌面应用。

- 原因：CC GUI 是 JetBrains 插件，界面跑在 IDEA/WebStorm 的 JVM 和浏览器组件里，不单独带运行时。Electron 应用要自带 Chromium + Node，所以通常 100 MB 以上。本项目的网页版已经复用系统 Node.js 和 Edge，只差一个窗口外壳。
- 方案：不做 Electron，改用「C# 启动器 + Edge `--app` 窗口」。`Build-Desktop.ps1` 把运行时需要的文件复制到 `dist/codex-cc/app`，用 .NET Framework 自带的 `csc.exe` 编译一个约 19 KB 的 `winexe`。启动器读同目录的 `desktop.json`，找到 Node.js（配置、PATH、`Program Files\nodejs` 依次尝试），设置 `CC_SIDEBAR_HOME`、`CC_SIDEBAR_PORT`、`CC_SIDEBAR_DEFAULT_PROJECT`、`CC_SIDEBAR_EDGE` 和窗口尺寸，启动 `server.mjs --desktop`；启动失败时用 MessageBox 显示 stderr。
- `server.mjs` 新增 `--desktop`：先 `ensureLocalServer()`（没有服务就启动，旧版本空闲时替换），再用 Edge 的 `--app=http://127.0.0.1:<port>/` 打开无地址栏窗口。窗口使用数据目录的 `desktop-profile` 作为专用浏览器配置，不混入日常 Edge；`--window-size` 默认 `1440,920`。Edge 路径不在常见位置时退回系统默认浏览器。
- 新增 `/favicon.ico` 和 `/assets/claude-code.png` 静态路由（不需要令牌，仍然校验 Host），页面 `<link rel="icon">` 指向它；`assets/claude-code.ico` 由 64×64 PNG 生成 16/24/32/48/64 多尺寸，同时作为 exe 图标和桌面快捷方式图标。
- 默认端口 `47822`、数据目录 `%LOCALAPPDATA%\ClaudeCodeSidebar-dev`，与开发副本共用会话，方便验收；打包脚本可用 `-Port`、`-DataRoot`、`-DefaultProject`、`-NodePath`、`-EdgePath`、`-WindowSize` 覆盖，`-CreateShortcut` 在桌面创建快捷方式。包是冻结的代码快照，改源码后要重新打包。
- 验证：`Build-Desktop.ps1 -CreateShortcut` 成功，包大小 6.5 MB（其中 `vendor/` 6.1 MB），exe 19 KB；双击 exe 退出码 0，健康检查的 revision 从开发服务的 `44719eb…` 换成打包服务的 `febc4ec…`，说明旧服务被正确替换；`/favicon.ico` 返回 200、`image/x-icon`、10759 字节；Edge 进程命令行含 `--app=http://127.0.0.1:47822/`、`--user-data-dir=...\desktop-profile`、`--window-size=1440,920`；窗口标题为 `codex-cc`；桌面快捷方式 `codex-cc.lnk` 已生成。

### 导入改为细转换（2026-12-03）

用户问：导入能否也做成细转换；应用里的对话不进导入列表，是否因为会话绑定了原生 agent 会话。

- 原因：原导入的语义没问题（用原生会话 ID 作为应用会话 ID，绑定来源 `native[agent]`，一次导入），但读取用的是给列表展示的简化版：Claude 只取文字（丢工具、图片、思考），Codex 把工具压成 400 字、丢图片。
- 语义保持不变：导入仍沿用原生会话 ID，`native[agent] = { id, synced: 消息数 }`，`importedFrom: { agent, id }`。导入后来源从导入列表隐藏，重复导入返回 `imported: false`。曾实现过「快照型导入」（新 ID、`native: {}`、可重复导入），用户确认没必要，已还原为原语义。
- 细转换：
  - Claude 按 jsonl 内容块保留 text / thinking / tool_use；tool_result 回填到工具条目，完整参数和输出写入 `uploads/<会话>/tool-data/`，工具结果图片写入 `tool-images/`；用户消息的 base64 图片保留。
  - Codex 保留 message 文字、reasoning 摘要、function_call / custom_tool_call / local_shell_call 的输入和对应输出，结果里的 `input_image` 保存为工具图片；`event_msg` 等重复事件跳过。
  - 两种工具条目与实时会话同形，页面显示工具卡片；`transcriptTurns` 可直接读取。
- 过滤掉斜杠命令 XML、`[Request interrupted by user]`、system-reminder 和 Codex 的环境注入。
- 应用里的会话之所以不出现在导入列表，就是因为它们绑定了原生 agent 会话（`ownedNativeIds` 同时排除已有会话文件名和已绑定的原生 ID）。
- 验证（隔离数据目录、端口 47997，已清理）：导入 Claude 会话 `1943626d…`（date 项目）得到 35 条消息、204 个工具条目、126 条思考、6 组工具图片，204 个 tool-data 文件和 6 个预览文件，session 约 860 KB；再次导入同一 ID 返回 `imported: false`，`list_native_sessions` 在导入后不再列出该来源。导入 Claude 会话 `7614c0e0…`，用户消息里的 8 张图片（png/jpeg）全部保留。导入 Codex 会话 `01a23196…` 得到 20 条消息、229 个工具条目、6 条思考、2 组工具图片（6 个文件）和 229 个 tool-data 文件，约 645 KB；`list_codex_sessions` 导入后不再列出该来源。用 `transcriptTurns` 把 Claude 导入记录转给 Codex，得到 32 轮、约 21.5 万字，工具参数和输出完整。

### 验证结果（测试实例：端口 47823、临时数据目录；测试数据已清理）

- 通过（真实 CLI）：Codex 新会话调用工具读文件；同一会话 Codex → Claude → Codex 来回切换，双方都能复述对方的内容，游标正确；Codex 审批卡片（工作区外写文件，允许后写入成功）；导入 Codex 会话后用 Codex 续聊，以及切到 Claude 续聊；Codex 停止；v1 会话升级和备份；无头 Edge 检查 agent 选择器、选项刷新和回复标注。
- 未验证：给 Codex 发图片（`localImage`）。测试时 Codex 上游很慢（有一轮首 token 等了 333 秒），图片那轮没等到结果。用户说明本机 Codex 暂时无法正常运行，**先不做 Codex 的真实交互测试**。
- 未验证：Codex 进程空闲回收后再 `thread/resume`（导入续聊走过同一段代码），Claude 补增量时携带图片。
- 交接不删减（第 5 点）用假的 `codex app-server` 验证：Node 脚本实现同样的 JSON-RPC，`CC_SIDEBAR_CODEX_EXECUTABLE` 指向 node.exe，项目目录放一个名为 `app-server` 的脚本。验证了：8.5 万字的命令输出完整存进 tool-data（页面只存 2 万字）；切到真实 Claude 后答出第 1999 行的标记；Claude 的 Bash 完整输出和思考过程完整注入给 Codex；其他 thread 的事件被过滤；超出窗口时的摘要和省略逻辑（单元测试）。
- 待确认：Codex app-server 事件里的 `aggregatedOutput` 是完整输出，还是和原生记录一样是交给模型的截断版。本机 Codex 恢复后用超长输出的命令实测。

## 开发分支提交

`36f0cd1` 基线快照 → `c3e456f` 开发副本启动脚本、服务改为 Start-Process 启动 → `6a1a38c` 设计文档 → `f1f40aa` 文件夹选择器修复 → `c165727` 视口撑满 → `fb276e3` 进度文档 → `081726b` 多 agent、会话分叉、`#app` 布局修复、Chat/File 视图、文件编辑、本地/远程目录、xterm + node-pty 终端、toast 反馈、`vendor/` 终端依赖、远程绑定同步和桌面版打包 → 导入细转换。

## 已验证的技术前提

- Claude：把历史写成原生 jsonl 后 `--resume`，能接上上下文。
- Codex：`codex app-server` 的 `thread/inject_items`（Responses API 的 message 条目）能注入历史。流程是 initialize（`experimentalApi: true`）→ `thread/start` 或 `thread/resume` → `inject_items` → `turn/start` → 收 `item/*` 直到 `turn/completed`。
- 本机 Codex CLI：`%LOCALAPPDATA%\OpenAI\Codex\bin\<hash>\codex.exe`（适配器取最新的一个，可用 `CC_SIDEBAR_CODEX_EXECUTABLE` 覆盖），版本 0.171.0-alpha。协议 schema 可用 `codex app-server generate-json-schema --out <dir>` 生成。
- 参考实现：CC GUI 的 IDEA 版（MIT），`ai-bridge/services/codex/codex-appserver-client.js` 和 `docs/codex/app-server.md`。

## 下一步

1. 用户在 47822 上验收：Chat/File 视图、文件编辑与冲突处理、双根文件树（目录名 + 本地/远程标记）、文件与文件夹的新建/重命名/删除、相对/绝对路径复制、右侧文件树 Git 标记与 Git 分节/分组折叠、远程浏览/编辑/Git、底部多标签终端（本地 PTY 与远程 `ssh -tt`、和输入框共用位置、隐藏/恢复）、toast 反馈、远程目录绑定对话框，以及切换 agent、回复标注、旧会话续聊、会话分叉；另外验收导入细转换：导入后显示工具卡片和思考过程、完整工具输出和图片写入 `uploads/<会话>/`、导入后来源从列表消失且重复导入被拒绝、导入会话首次切到其他 agent 时能复述完整历史；另外验收右侧栏常驻「对话」标签与输入框移动、输入框手动隐藏与恢复（顶部开关和发送按钮右侧的隐藏按钮）、文件标签右键和「更多操作」菜单的相对/绝对路径复制、终端选中文字和输入的互相传递、终端标签细滚动条与填充式选中、图片/音频/视频预览、文件标签拖动排序、选中内容拖入输入框生成的上下文卡片，以及目录、文件拖入的引用与附件；远程绑定在会话中途添加、修改或解除后，下一条消息里模型都能说出最新的主机和目录；另外双击桌面快捷方式或 `dist/codex-cc/codex-cc.exe`，确认独立窗口正常打开且复用 47822 的服务和会话。
2. 本机 Codex 恢复后，补测 Codex 的图片输入、空闲回收后续聊、`aggregatedOutput` 是否截断，以及用 Codex 给分叉会话续聊。
3. 用户确认后提交 `multi-agent` 分支，再决定何时合回正式版。
4. 改名：用户要一个表示「统一、可扩展的 agent」的名字。已查过 OneAgent（撞 Dynatrace 的监控产品）和 UniAgent（撞同类产品 UniAgent Public，见下），都不合适，尚未定名。改名要兼容旧的环境变量和数据目录。
5. 参考 UniAgent Public 的 Agent 团队、MCP 互相调用、飞书接手等功能（见下）。

## 扩展功能评估（2026-12-02 用户提出）

用户参考 UniAgent Public，问这些是否也做。建议顺序：

1. **先做「自动选择 agent」**（可理解为 RouterAgent 的轻量版）：复用适配器层，按每条消息或会话特征选 agent 并复用现有切换补增量逻辑，不引入新概念，风险低。
2. **Agent 团队**（同一会话里多个 agent 协作、互相调用）：需要同一会话并行多个 run、消息归属和合并展示，现有 `runs` 是每会话单 run，改动大，放到分叉/自动选择稳定之后。
3. **MCP 互相调用**：本服务已经跑在 MCP 上，思路可行，但同样要先稳定多 agent 协作模型。
4. **飞书 / 微信远程接手**：需要把只监听 `127.0.0.1` 的令牌鉴权服务暴露到外网，安全面大（配对、加密、权限），建议放在桌面版体验稳定后再考虑。
5. **任务看板 / 个人助手**：属于另一个产品方向，暂不做。

## 同类产品

- [UniAgent Public](https://musiczh.github.io/UniAgent/)：macOS（Apple silicon）桌面应用，v1.2.2（2026-12-01）。10 种 agent（Codex 正式支持，其余是 Beta），换 agent 的方式是「分叉」成新会话；另有 Agent 团队、MCP 互相调用、RouterAgent、飞书和微信接手。本项目的差异：Windows 和浏览器可用，同一会话里来回切换。用户决定继续做自己的。

## 注意

- 回复慢（2026-12-02 排查）：用户报告「你好」要 35 秒。原生记录显示 CLI 立刻发出请求，时间全花在等模型网关 `ai-gateway.zytintra.com` 返回首个 token；直接跑 `claude -p` 也随机在 3～80 秒之间，与网页、模型、环境变量都无关。用户反馈「慢」时，先看原生 jsonl 里 user 和 assistant 的时间戳，分清是网关还是本服务。
- 服务从 Claude Code 会话里启动时，子 CLI 会继承 `CLAUDE_CODE_CHILD_SESSION`、`CLAUDE_CODE_SSE_PORT` 等会话变量；`agents/claude.mjs` 的 `sdkCheckpointEnvironment` 现在会去掉它们。正式版没有这个修复。
- 正式版 main 上的改动都没提交，用户没要求提交。
- 两个目录的源码目前都是 LF 换行（README 和 `.ps1` 是 CRLF）。改之前先看文件本身，用 Python 写回时保持原样。
- 用 Python 写 JS 字符串时，`'\n'` 要写成 `'\\n'`。Bash 的 heredoc 里放大段 JS 也容易解析失败，改用 Write 写临时文件再执行。
