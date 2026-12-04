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
| 启动 | `node server.mjs --open`（需设 `CC_SIDEBAR_DEFAULT_PROJECT`、`CC_SIDEBAR_CLAUDE_EXECUTABLE`） | `scripts/Start-DevServer.ps1` |

- 多 agent 开发只在开发版里做。正式版只修用户报告的 bug。
- 正式版修复后，要同步到开发分支（见下面的提交记录）。
- 两边共用 Claude Code 的原生会话目录 `~/.claude/projects`；开发版的 Codex 会话也写进用户真实的 `~/.codex/sessions`。
- 重启服务：先 `POST /api/shutdown`（带 Bearer 令牌，令牌在数据目录的 `local-server.json`），再运行 `--open`。服务空闲时，`--open` 也会自动替换旧版本（版本号按 `server.mjs` 和 `agents/*.mjs` 的内容计算）。

## 已完成（正式版和开发版都有）

- 本机 HTTP 服务（`server.mjs --serve`），网页直连，令牌鉴权，校验 Host 头。
- 导入弹窗：按项目分组，默认折叠，来源可切换 Claude Code / Codex。
- 项目信息：项目菜单入口，「全局 / 项目」范围筛选。
- 剪贴板：每条记录是固定高度卡片，可展开（原名「剪贴板历史」，后改为「剪贴板」）。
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
- 操作反馈：常规操作成功不再弹「操作说明」提示；只有错误和连接问题用右下角 toast（错误 7 秒、普通 3.5 秒自动消失，最多 4 条）；`#status` 只负责连接和慢请求提示，不再显示上一操作。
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
- 主区域顶部新增输入框开关（键盘图标）：手动隐藏后底部输入框不再占位，右侧栏可以继续停在「文件」或「Git」；需要输入时切到「对话」，输入框就在那里；再点开关恢复到底部。隐藏状态写入自动重载快照。开关本身始终显示（终端打开时置灰），右侧切到「对话」不会让它消失，隐藏输入框也不会自动切换右侧标签；只有输入框显示时才高亮。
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

### 输入框增高、对话概览、文件搜索/预览、终端路径（2026-12-03）

用户提出五项体验改进，均已实现：

- **全局 SSH 配置**：项目远程目录对话框新增「全局配置」下拉，直接列出 `~/.ssh/config` 里的主机（别名、主机名、用户名、端口），选中后填入别名并提示；也可以把当前连接「保存为」全局配置（`<数据目录>/ssh-profiles.json`，不含远程目录）。服务端新增 `list_ssh_profiles` / `save_ssh_profile` / `delete_ssh_profile`。
- **输入框自动增高**：输入框随行数增长，最高 315px；超过后固定高度并出现滚动（实测 1/4/12/30 行高度为 56/99/272/315px，30 行时 `scrollHeight=663`、`overflow-y:auto`）。
- **对话概览条**：主区域左侧的 `#chat-overview`，每条带文本的用户消息一个刻度，所有刻度等距、等厚（8×3px，像 CC GUI），悬停/聚焦显示「第 N 条消息」和前 200 字预览，点击平滑滚动到该消息；半透明窗口表示当前视口位置，少于 2 条消息时隐藏，窄屏可用。
- **File 视图工具栏**：不再提供「搜索」「保存」按钮，改用 `Ctrl+F` / `Ctrl+S`。只有可编辑的 Markdown 文件显示「编辑 / 预览」两个按钮，二者始终同时显示，切换模式时位置和样式不变；预览按 Markdown 渲染，其他文本仍用编辑器打开，不显示无意义的原文本预览。
- 编辑模式仍用 CodeMirror（加载失败退回 textarea），支持查找/替换、区分大小写、正则、`Ctrl+F`、Enter/Shift+Enter、替换全部，匹配上限 5000；预览只创建文本节点，不注入 HTML，链接只允许 http(s)；两种模式共用未保存缓冲区和冲突提示。终端打开的外部文件作为 `kind: 'path'` 标签，走 `read_path_file` / `write_path_file`（不要求位于项目内、仍做 SHA-256 冲突检测和 BOM/换行保留），支持行号定位、复制绝对路径、拖入输入框作为附件。
- **终端路径 Ctrl+左键**：终端输出按 token 识别路径（可带 `:行:列` 或 `(行,列)`），Ctrl/Cmd+点击调用 `resolve_terminal_path`，本地与远程分别判定文件存在后在上方 File 视图打开，外部文件同样支持。xterm 一行可能被硬换行拆开，link provider 现在沿 `isWrapped` 向上/向下合并整条逻辑行，再把匹配偏移映射回多行范围，避免只拿到 `384293\outside.txt` 这样的尾部片段。
- 窄屏修复：`#file-view` 固定 `grid-template-columns:minmax(0,1fr)`，查找栏允许换行、输入框可收缩；≤900px 时打开文件会自动收起覆盖在内容上的文件面板。

验证（无头 Edge + 隔离数据目录，端口 47981，测试数据已清理）：23 项 CDP 检查全部通过，包括 README 搜索/替换/预览切换、notes.txt 查找计数与下一个、Ctrl+F、本地终端 Ctrl+点击打开项目外 `outside.txt:2` 并定位到第 2 行且可编辑；SSH 对话框从真实 `~/.ssh/config` 列出 3 个主机，选择后填入别名；1180px 与 560px、浅色与深色截图布局正常，查找栏在窄屏换行且无横向溢出；概览条 6 条消息刻度点击可滚动（3325 → 1350，当前刻度随之更新），悬停提示正常；内联脚本 `node --check` 通过。

已知限制：终端 `cd` 后不会把新工作目录同步给页面，终端里打印的相对路径仍按打开终端时的 cwd 解析；绝对路径不受影响。

### 左侧工具栏、SSH 全局配置与界面细节（2026-12-03）

用户提出 8 项界面修正，并追加对话概览条的样式要求，均已实现：

- **左侧竖向工具栏**：`#directory` 改为 42px 活动栏 + 面板。活动栏在折叠时也常驻，「会话目录」「SSH 全局配置」各占一项，选中项用 `--soft` 底色和左侧强调线。顶部会话目录开关移到 Chat 左边，展开时高亮，折叠时不高亮；活动栏按钮与顶部开关同步。
- **SSH 全局配置**：活动栏第二项打开独立面板。支持直接粘贴整条命令（如 `ssh root@host -p 22`、带引号参数、`-p/-l/-i/-o`、`--`），`remote.mjs` 的 `parseSshCommand` 负责解析，`~/` 私钥会展开为绝对路径；名称可留空，服务端按别名或 `user@host:port` 自动生成。列表显示名称和目标，提供「项目…」（填入当前项目的远程目录对话框）、「复制」命令、「删除」；同时合并 `~/.ssh/config` 的主机，应用内保存的配置写入 `<数据目录>/ssh-profiles.json`。页面里另有一份 `parseSshCommandFields` 兼容解析：提交时同时发送 `command` 和解析后的 `kind/host/user/port/identityFile`，这样在旧的服务进程上也能保存一行命令；新服务仍以自己重新解析的 `command` 为准。
- **File 视图工具栏**：去掉「搜索」「保存」按钮（保留 `Ctrl+F` / `Ctrl+S`）；只有可编辑的 Markdown 显示「编辑 / 预览」，两个按钮始终同时出现，切换时位置和样式不变；预览按 Markdown 渲染，其他文本不提供无意义的原文本预览。编辑器、查找、冲突处理和外部 `kind:'path'` 文件逻辑不变。
- **去掉操作说明提示**：`tell()` 改为静默，常规成功操作不再弹 toast；错误和连接问题仍用右下角 toast，`#status` 只显示连接状态。
- **输入框开关**：顶部键盘开关始终显示（终端打开时置灰），右侧切到「对话」不会让它消失；隐藏输入框不会自动切换右侧标签；只有输入框显示时才高亮，隐藏时取消高亮。
- **终端 Ctrl+V**：xterm 的 `attachCustomKeyEventHandler` 不再把 Ctrl+V 交给 xterm 发送 `^V`，改为在 `term.textarea` 捕获原生 `paste` 事件并调用 `term.paste()`。本地终端实测粘贴命令并回车能正常执行；远程终端走同一段处理。
- **剪贴板命名**：标题、搜索框和关闭按钮统一为「剪贴板」。
- **对话概览条**：刻度改为与 CC GUI 一致的等距、等厚（8×3px），不再按位置变化宽度或间距；悬停/聚焦提示和 `aria-label` 都带「第 N 条消息」，后面接预览；点击定位逻辑不变。
- **窄屏布局**：≤600px 时目录列默认 182px（42px 活动栏 + 原有 140px 内容宽度），不再把 SSH 表单挤到不可用；`#ssh-panel` 的卡片在窄栏把「项目…/复制/删除」换到名称下方，长主机和名称用省略号截断，面板无横向滚动。
- **回归修复**：SSH 表单是文档里的第一个 `<form>`，原先消息提交用 `document.querySelector('form').onsubmit`，结果把发送处理器绑到了 SSH 表单上——SSH 保存无反应、消息表单失去 submit。现在明确绑定 `composerForm.onsubmit`。

验证（无头 Edge，隔离实例 47981 + 临时数据目录，用后关闭）：22 项界面检查全过——工具栏顺序与高亮、活动栏切换、SSH 面板显示/隐藏、一行 `ssh tester@example.invalid -p 2200` 保存并由服务端解析、输入框开关常驻/高亮反转/隐藏后右侧仍停在「对话」、概览 4 个刻度等距（12.5/37.5/62.5/87.5）且均为 8×3px、提示以「第 1 条消息」开头、README 工具栏只有「编辑」「预览」、顶部目录开关折叠后活动栏仍可见且宽度 42px、剪贴板命名。另有 4 项接线/终端检查：SSH 与消息表单的 submit 处理器已分离；本地终端就绪后派发原生 `paste` 事件，输入 `echo PASTE_OK`、回车后终端出现 `PASTE_OK`，且没有 `^V`。1280px 与 560px、浅色与深色截图均无页面横向溢出；`node --check` 对 `server.mjs`、`remote.mjs` 和内联脚本全部通过。还在 47822 的旧服务进程上用无头 Edge 保存过一行 `ssh fallbackprobe@127.0.0.1 -p 6554`（无名称，自动命名），确认客户端兼容解析生效并删除该临时配置。之后 47822 空闲（`running:0`）时已重启到新代码，revision 从 `9f0cce33…` 换为 `517cbda4…`；再用 `save_ssh_profile` 只传 `command` 验证服务端解析出 `parseprobe@127.0.0.1:6555`，随后删除该临时配置。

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

1. 用户在 47822 上验收：Chat/File 视图、文件编辑与冲突处理、双根文件树（目录名 + 本地/远程标记）、文件与文件夹的新建/重命名/删除、相对/绝对路径复制、右侧文件树 Git 标记与 Git 分节/分组折叠、远程浏览/编辑/Git、底部多标签终端（本地 PTY 与远程 `ssh -tt`、和输入框共用位置、隐藏/恢复）、toast 反馈、远程目录绑定对话框，以及切换 agent、回复标注、旧会话续聊、会话分叉；另外验收导入细转换：导入后显示工具卡片和思考过程、完整工具输出和图片写入 `uploads/<会话>/`、导入后来源从列表消失且重复导入被拒绝、导入会话首次切到其他 agent 时能复述完整历史；另外验收右侧栏常驻「对话」标签与输入框移动、输入框手动隐藏与恢复（顶部开关和发送按钮右侧的隐藏按钮）、文件标签右键和「更多操作」菜单的相对/绝对路径复制、终端选中文字和输入的互相传递、终端标签细滚动条与填充式选中、图片/音频/视频预览、文件标签拖动排序、选中内容拖入输入框生成的上下文卡片，以及目录、文件拖入的引用与附件；远程绑定在会话中途添加、修改或解除后，下一条消息里模型都能说出最新的主机和目录；另外验收左侧活动栏（会话目录/SSH 全局配置、粘贴一行 SSH 命令保存并可命名/复制/引用）、File 工具栏只对 Markdown 显示「编辑/预览」、概览条等距刻度和「第 N 条消息」提示、顶部输入框开关在右侧「对话」打开时仍显示且高亮状态正确、终端 Ctrl+V 粘贴；另外双击桌面快捷方式或 `dist/codex-cc/codex-cc.exe`，确认独立窗口正常打开且复用 47822 的服务和会话。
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

## 2026-12-03：uni-agent 改名、双输入框、终端滚动条

- **改名**：窗口标题、侧栏品牌（「会话目录」）、服务健康检查的 `app`、通知、`Build-Desktop.ps1`、`DesktopLauncher.cs`、`Start-DevServer.ps1`、`Show-ReplyNotification.ps1` 和插件 `displayName` 全部改为 `uni-agent`；环境变量、数据目录和插件 ID 保持不变。图标换成白字 UA 的 `assets/uni-agent.png/.ico`，旧的 `claude-code.png/.ico` 删除，`/favicon.ico`、`/assets/uni-agent.png`、插件 logo 和 Reload 脚本的清单都已跟着改。
- **目录开关**：删掉 Chat 左边重复的展开/折叠按钮。活动栏的「会话目录」在已打开时再点一次即可折叠，`.codex-plugin`、普通页面和窄屏共用同一逻辑。
- **活动栏图标**：会话目录改用对话气泡轮廓，和「会话列表」的语义一致。
- **双输入框**：底部表单固定在原位；右侧「对话」标签里是第二个副本。两边的文字、光标选区、附件、agent/模式/模型/强度标签、发送按钮的可用状态和占位文字全部同步，任一边都能发送；弹窗补全按当前焦点的那一边定位。发送框和终端仍共用底部位置（终端打开时底部表单由 CSS 隐藏）。右侧标签、宽度和副本显示完全由用户决定（关闭按钮、切到「对话」标签），终端打开不会切标签、不会展开面板、也不会强制打开副本；顶部键盘开关只管底部位置：普通时显示/隐藏底部输入框，终端占位时点击会隐藏终端面板（进程保留）并显示底部输入框，全程不碰右侧。隐藏底部输入框不切换右侧标签，也不影响右侧副本。
- **终端滚动条**：xterm 自带的滚动条是淡出的浮层，没有可滚动范围。现在在 `term.buffer.active.baseY > 0` 时给 `.term-screen` 加 `data-scrollable`，固定显示 10px 轨道（浅色 `#e3ddd6`/深色 `#3d3731`）和 6px 滑块（`#a89a8e`/`#776a60`），颜色与发送框滚动条一致；没有 scrollback 时不显示。

验证：无头 Edge 在 47822 上跑 35 项检查，34 项通过；唯一失败是测试仍假设关闭终端会回到「文件」，实际用户先手动切到「对话」后应保留「对话」，产品行为正确。覆盖改名/图标/目录折叠、双输入框双向同步含选区和附件、底部隐藏不切标签、终端期间顶部开关只控制底部副本且不影响右侧副本、右侧副本关闭后终端打开仍保持关闭、关闭终端恢复底部输入框；另用 PowerShell 输出 150 行后截图确认轨道和滑块可见。47822 在 `running:0` 时重启，健康检查从 `{"app":"codex-cc"}` 变为 `uni-agent`（revision `840fcea1…`），`/favicon.ico` 返回 200/`image/x-icon`/27472 字节，`/assets/uni-agent.png` 返回 200/`image/png`。桌面包已重新构建到 `dist/uni-agent`（`chat.html`、`server.mjs`、图标与源码哈希一致），桌面快捷方式改为 `uni-agent.lnk`，旧的 `dist/codex-cc` 和 `codex-cc.lnk` 已移除；新包继续使用 `%LOCALAPPDATA%\ClaudeCodeSidebar-dev`，12 个会话全部保留。改动尚未提交。

## 2026-12-03：右侧彻底解耦、Git 列表/树状视图、终端标签滚动提示

- **右侧完全由用户控制**：去掉「打开终端自动切到右侧『对话』并展开面板」和「关闭终端恢复原标签」两段逻辑（`chatAutoTab` 变量一并删除）。现在打开、隐藏、关闭终端只影响主栏底部位置，右侧标签、宽度、输入框副本保持用户当前状态；唯一例外是用户从终端菜单主动「插入到输入框」时，才会切到「对话」并展开面板。
- **顶部输入框开关**：终端占用底部时，按钮显示「显示输入框」，点击会隐藏终端面板（PTY 进程保留），并显示底部输入框、聚焦；再次打开终端用终端按钮。普通状态仍是显示/隐藏底部输入框。该按钮不会修改右侧的标签、折叠状态或副本可见性。
- **概览条**：切换到 File 主视图时直接隐藏消息历史概览和提示气泡，不再浮在文件视图上；切回 Chat 时重建并恢复显示。
- **Git 列表/树状视图**：Git 面板右上角新增「列表 | 树状」分段开关，默认列表（原行为）。树状视图按「已暂存 / 更改 / 未跟踪」分组，各自把该组的改动路径建成目录树，只显示有改动的目录和文件，未改动内容一律不出现；目录行显示后代改动文件数，可折叠，文件行复用原状态字母、点击打开 diff、拖动引用。两端或分组切换都不改变数据源，叶子文件集合与列表视图完全一致。
- **终端标签横向滚动**：滚动条总高仍为 8px，但轨道和滑块上下各内缩 2px，只绘制中间 4px，整体和之前一样扁；轨道用比滑块更浅的 `#e3ddd6`/`#3d3731`，滑块仍是 `#a89a8e`/`#776a60`，既明确可滚动范围又能区分滑块。标签溢出后，若用户把选中的标签滚出可视区，滚动条对应一侧出现 6px 主题色圆点，提示向左/向右滚动才能看到当前标签；标签重新可见或没有溢出时圆点消失，滚动、窗口缩放、标签重绘都会重新计算。
- **终端标签右键菜单**：右键任一终端标签可关闭当前标签、关闭其他标签、关闭右侧全部、关闭左侧全部、关闭全部标签（二次确认）；按点击位置弹出，方向项在没有标签时禁用，并显示将关闭的数量。
- **File 视图高度修复**：查找栏隐藏时（`display:none`）不再参与网格自动排布，改成给文件标签、查找栏、内容区、状态栏显式指定 `grid-row`。此前隐藏查找栏会让内容区落到 `auto` 行，CodeMirror 高度变成 0，看起来像文件没有内容。

验证：无头 Edge 在 47822 上跑 58 项检查全部通过。新增覆盖：打开文件后内容区高度 561px、CodeMirror 528px（此前为 0）；Chat/File 切换时概览条显隐；终端打开不改变右侧标签（仍停在「文件」）、顶部开关隐藏终端并恢复底部输入框且右侧完全不动；Git 默认列表、树状叶子与列表路径完全一致、只生成包含改动的目录、目录折叠/展开、切回列表；终端标签轨道比滑块浅且同为 8px、选中标签在左/右时圆点分别在左/右且间距 2px、标签可见后圆点隐藏；右键菜单项齐全、首项禁用「关闭左侧全部」、关闭右侧后只剩一个标签、方向项全部禁用、关闭全部需二次确认并隐藏面板。另截图确认 Git 树（缩进 6/19/32/45px）与终端标签圆点位置。改动尚未提交。

## 2026-12-03：发送框关闭按钮移到右上角

- 底部发送框和右侧「对话」里的两个 `composer-close` 都改为绝对定位在输入框右上角（`top:5px; right:5px`，28px 热区），不再挤在底部工具条里和发送按钮相邻；工具条现在以发送按钮收尾，左右更平衡。
- 输入框右侧内边距加到 34px，附件缩略图行也留出同样的右侧空间，长文本和图片都不会钻到按钮下面；两个副本共用同一套 `:is(#composer-close, [data-role=composer-close])` 样式，右侧副本此前缺少的尺寸/悬停样式一并补齐。
- 验证：无头 Edge 测量按钮相对发送框右边 6px、上边 6px，输入框文本区距按钮左缘 25px；截图确认第一行长文本不会与按钮重叠；原有 58 项检查全部通过。改动尚未提交。

## 2026-12-03：仓库改名为 uni-agent，项目提升到根目录

- **远程仓库**：`568681638/codex-toolkit` 已通过 GitHub API 改名为 `568681638/uni-agent`，本地 `origin` 同步改为 `https://github.com/568681638/uni-agent.git`；旧地址由 GitHub 自动跳转。
- **根目录结构**：uni-agent 的应用文件从 `integrations/claude-code-sidebar/` 整体上移到仓库根目录：`chat.html`、`server.mjs`、`remote.mjs`、`terminal.mjs`、`agents/`、`assets/`、`desktop/`、`vendor/`、`.codex-plugin/`、`AGENTS.md` 和两个运行时 PowerShell 辅助脚本（`Pick-ProjectFolder.ps1`、`Show-ReplyNotification.ps1`）。`docs/` 成为顶层文档目录，`Build-Desktop.ps1`、`Start-DevServer.ps1`、`Reload-ClaudeCodeSidebar.ps1`、`Install-ClaudeCodeSidebar-mac.sh` 移入 `scripts/`；`integrations/feishu-codex/` 改为根目录 `feishu-codex/`。`skills/`、`install.py`、`install-skills.py` 保留在根目录。
- **路径更新**：插件市场源码指向 `./`；`install.py` 的 `PLUGIN` 指向仓库根、飞书目录指向 `feishu-codex/`；三个 PowerShell 脚本和 macOS 脚本改为从 `scripts/` 的父目录解析仓库根；`Build-Desktop.ps1` 的输出改到根目录 `dist/uni-agent`；`.gitignore` 改为忽略根目录 `.mcp.json`、`dist/` 和 `feishu-codex` 的运行文件。`server.mjs` 本来就按自身位置解析 `assets/`、`vendor/`、`chat.html` 和辅助脚本，文件一起上移后无需修改。
- **安装器兼容移动后的仓库**：Codex 会拒绝把同名 marketplace 从新路径再注册一次。`install.py` 现在识别这个错误，先移除 `ai-agent-local` 的旧登记，再用当前仓库根重新注册，然后重装插件；换目录或换 worktree 后不必手工清理 Codex 配置。
- **文档**：根 `README.md` 换成 uni-agent 的说明并更新路径；旧的工具包 README 保存为 `docs/toolkit.md`，飞书桥接说明里的路径同步更新。插件内部 ID、市场名、环境变量和数据目录保持不变，已安装插件和会话不需要迁移。
- 验证：Node/Python/PowerShell/shell 语法检查通过；用临时数据目录在 47901 启动根目录的 `server.mjs --serve`，`/`、`/assets/uni-agent.png`、`/vendor/xterm/xterm.js` 均返回 200，鉴权接口按预期返回 401；`scripts/Build-Desktop.ps1` 从根目录重新打包成功，包内 `chat.html` 与源码哈希一致。提交为 `a6f8089`，已快进合入 `main` 并推送到改名后的 `origin`。

## 2026-12-03：同步 Claude 模型列表、通知点击回到 uni-agent 会话

- **模型列表**：Claude 适配器不再只硬编码 `sonnet / opus / haiku`。每次读取选项时从 `CLAUDE_CONFIG_DIR/settings.json`（默认 `~/.claude/settings.json`）的 `modelPicker.options` 读取自定义模型和显示名，与内置别名合并；`--model`、`set_model` 和 `set_session_option` 的校验都使用这份动态列表。终端里配置的 DeepSeek 模型现在会出现在底部和侧栏的模型菜单、`/model` 补全以及回复的模型标注里；改设置后无需重启服务，下一次读取选项就会生效。
- **通知点击**：桌面启动器注册 `uni-agent://` 协议。存在桌面包时，回复完成通知的链接改为 `uni-agent://session/<会话 ID>`；点击后启动器把会话 ID 交给本机服务，服务记录一个待处理的 UI 动作，打开或聚焦 uni-agent 窗口。已打开的页面每 2 秒取一次 `take_ui_action`，用现有的链接会话逻辑切到对应会话；如果窗口未打开，`--desktop` 同时用 `?session=` 启动窗口，冷启动也能直达。找不到桌面包时保留原来的 Codex 深链接。
- 验证：直接调用 Claude 适配器的 `options()` 和临时服务上的 `list_agents` 都返回 `DeepSeek V4.1 Flash`、`DeepSeek V4 Pro`；`set_option` 校验接受这两个 ID、拒绝未知值。临时服务上 POST `/api/ui/open-session` 后 `take_ui_action` 返回一次动作、再次调用返回 null，非法 ID 返回 400。桌面启动器用 csc 重新编译通过并注册协议，注册命令指向新的 `dist/uni-agent/uni-agent.exe`。实时服务仍有回复在跑，模型列表和通知跳转会在服务重启、页面获得焦点重载后生效。

## 2026-12-03：桌面窗口默认尺寸与位置

- 默认窗口从 `1440,920` 改为 `1280,800`，启动器再按当前主屏工作区的 92% 设上限，并把窗口居中；高分屏缩放或小屏下不会再把界面底部/右侧裁掉。实测本机工作区 `1280x672`，窗口落在 `51,27`、`1177x618`。
- `--window-position` 和 `--window-size` 都从启动器传给 `server.mjs --desktop`；启动器引用 `System.Windows.Forms`/`System.Drawing` 读取工作区，构建脚本已加对应 csc 引用。

## 2026-12-03：DeepSeek 模型可用，修正长回复超时误报

- 复现结论：`deepseek-v4-pro[1m]` / `deepseek-v4.1-flash-1017[1m]` 由 CLI 直接调用、在应用里新开会话、二次续聊、切换模型、以及恢复 41 万 token 的长会话都能正常返回。stderr 的 `[claude-code:unrecognized_model]` 是 CLI 对自定义模型的无害提示，不是请求失败原因；之前它被拼进错误正文，看起来像模型配置错误。
- 真正的问题是每轮 15 分钟的安全上限：远程构建、`sleep` 和轮询经常超过 15 分钟，进程被杀后本轮没有结果；下一次发送有时还会复用一个正在退出的进程，快速报“未返回有效回复”。现在默认**不设整轮总时长上限**：一条消息可以一直等待远程任务，底层 CLI/网关和各个工具仍各自有请求超时，用户也可以随时点停止。需要给自动化或无人值守任务加保险时，可用 `CC_SIDEBAR_TURN_TIMEOUT_MS` 主动开启；开启后超时会明确显示“回复超过 N 分钟未完成，已终止；可以继续发送消息”，并先把进程从会话里移除，下一条消息会启动新的 CLI。
- 失败提示只保留过滤掉 `unrecognized_model` 后的 stderr，并带退出码，便于区分真正的 CLI 错误。
- 验证：临时服务用 `CC_SIDEBAR_TURN_TIMEOUT_MS=5000` 跑 `sleep 30`，第一轮得到明确的超时提示，紧接的第二轮正常返回 `ok`；桌面包重新构建并从新包重启，健康检查 revision 为 `648eb37b…`。

## 2026-12-03：回复中发送新消息改为透传给 Claude CLI

- 之前应用把运行中的新消息放在服务端队列，等整轮结束才发；长任务下就像“必须手动停止”。终端里的 Claude Code 是把新消息直接写进运行中的 CLI，由 CLI 决定在当前模型步骤后插入，所以不需要 Ctrl+C。
- 现在 Claude 适配器新增 `sendInput`：运行中收到新消息时直接写进同一个 CLI 的 stdin，并把它追加到会话、推进当前 turn；服务端不再排队，`list_agents` 返回 `steer: true`，输入框的发送提示显示「发送消息并插入当前回复」。Codex 没有 `sendInput`，仍走原来的服务端队列。
- 语义上以 CLI 为准：当前这一轮可能被新消息改变或取代，UI 会保留第一条用户消息，最终回复对应最新输入。中途插入不会额外弹提示，也不需要点停止。
- 验证：无头页面先发 `sleep 8` 的消息，1.5 秒后发第二条，队列面板保持为空，约 28 秒后直接显示第二条的回复 `second`，全程没有点停止；服务端日志显示第二条返回 `steered: true`，会话消息为“第一条用户消息 / 第二条用户消息 / 一条助手回复”，与终端 CLI 的行为一致。
- 顺带修了桌面包重建：`Build-Desktop.ps1` 现在递归比较文件哈希，相同就跳过，正在运行的终端占用 `conpty.node` 时也不会让构建失败。

## 2026-12-03：剪贴板只记录剪切，新会话继承底层默认权限

- **剪贴板**：移除了 `copy` 事件监听和 `copyText()` 里的 `record_clipboard` 调用，只保留可信的 `cut` 事件。Ctrl+C、应用里的复制按钮、右键复制都不会再写入剪贴板历史；只有 Ctrl+X 剪切的内容会记录。空状态提示改为「还没有剪切记录」。升级前已存在的记录不主动删除，清空后即只剩剪切内容。
- **默认权限**：Claude 适配器读取 `~/.claude/settings.json` 以及项目 `.claude/settings.json`、`settings.local.json` 的 `permissions.defaultMode`，按「用户 → 项目 → 本地」覆盖；`default` 映射为应用的「每次询问」。`list_agents` 返回 `defaults.mode`，新会话和切换 agent 时由服务端使用该默认值，页面也用同一个值初始化权限选择器；Codex 等没有暴露默认值的 agent 仍回退到「每次询问」。
- 验证：无头页面默认权限显示「完全放行」，与 Claude 设置一致；在输入框里 Ctrl+C 后剪贴板记录数为 0，Ctrl+X 后为 1 且内容正确、输入框文本被剪走。临时服务上新会话不传 `mode` 时 `session.mode` 为 `bypassPermissions`。

## 2026-12-04：消息链接右键复制

- 右键消息里的 `http(s)` 链接时，消息菜单顶部新增「复制链接」和「打开链接」；复制走现有的 `copyText()`（不会写入只记录剪切的剪贴板历史），打开复用链接自己的点击逻辑（Codex 宿主走 `ui/open-link`，独立页面走浏览器新窗口）。
- 验证：临时会话里渲染一段带 `https://example.com/path?x=1` 的回复，右键链接后菜单前两项为「复制链接」「打开链接」，后面仍是复制整条消息、多选等原有操作。

## 2026-12-04：外部链接改用系统默认浏览器

- 桌面版用 Edge 的独立 `--user-data-dir` 打开无边框窗口，页面里的 `target=_blank` 也会留在这个专用配置里，所以之前点链接会打开一个没有登录态的新浏览器。
- 服务端新增 `open_external` 工具，只接受 http/https，用 `openWithSystem` 交给系统默认浏览器；页面 API 配置增加 `desktop` 标记，桌面版的外部链接改走这个工具，Codex 宿主仍走 `ui/open-link`。文件预览里的链接和「在浏览器中打开」也走同一逻辑。
- 验证：临时页面里 `desktop=true`；点击消息链接时 `window.open` 没有被调用，拦截到发往服务的 `open_external` 请求，参数为原始 `https://example.com/path?x=1`。这样会打开用户平时用的浏览器配置，而不是应用的 `desktop-profile`。

- 进一步修正：Windows 的 ShellExecute 不一定落在用户常用的 Edge 配置上。`open_external` 现在先检查默认浏览器是否为 Edge；是则读取 `User Data/Local State` 的 `profile.last_used`（用户这里是 `Profile 2`，带 `568681638@qq.com` 账号），用 `msedge --profile-directory=<profile> <url>` 显式打开。实测链接打开在「用户配置 2」窗口；其他默认浏览器继续走系统处理。

## 2026-12-04：修复回复中插入的消息短暂消失

- 回复进行中把新消息透传给 CLI 后，服务端已经把它追加进会话，但页面在 `send_message` 返回后只更新了内存里的 session，没有立即重绘；如果此时正好有一个旧的 `poll_events` 响应到达，它会把 `session.messages` 覆盖回旧快照，看起来就是刚发的消息消失了。
- 现在发送成功后立即 `render()`；`watch` 只接受 `turn` 不小于当前进度的 `messages` 快照，落后的在途响应不会再覆盖新消息。服务端和 CLI 的数据一直是完整的。
- 验证：无头页面发第一条 `sleep 8` 后 1.5 秒发第二条，t+1 就能看到两条用户消息，第一条完成后第二条自动回复 `second`，两条用户消息全程都在。

## 2026-12-04：回复中插入消息改为“已完成部分在上，新消息在中间”

- 之前透传消息时只把用户消息追加到会话，页面把整轮的所有输出放在最后，于是新消息落在上一条消息下面、当前回复上面，看起来像原回复丢了。
- 现在 `sendInput` 在追加新消息前，先把当前已经产生的思考/工具/文字保存成一条 `partial: true` 的助手消息，再追加用户消息并清空当前 live 条目；页面按「用户 → 已完成回复 → 新用户消息 → 继续回复」渲染，和终端 CC 一致。被移动的工具条目仍保留在 `archivedItems` 里，后续工具结果还能更新。
- 同时修复了发送后未立即重绘、以及迟到的旧 `poll_events` 快照覆盖新消息的问题（只接受 turn 不小于当前进度的消息）。
- 验证：无头页面先在第一条运行 10 秒后发送第二条，顺序为 user1 / assistant(Bash sleep 8) / user2 / 正在回复；结束时第二条回复 `second`，第一条的已完成部分仍在上方。

## 2026-12-04：去掉追加内容的重叠部分

- 追加消息时 CLI 会在后续的 assistant 事件里重放整段内容，导致「已回复部分」的尾部在继续回复块里又出现一次（通常只重叠少量字符）。现在 `withoutArchived` 除了去掉完整前缀，还会查找 archived 文本后缀与新文本前缀的最长重叠（至少 8 个字符）并剪掉；同一个 tool_use id 也不会再重复插入。

## 2026-12-04：追加消息按 CLI 实际消费时插入

- 之前 `sendInput` 一写入 stdin 就把消息插入会话，看起来像 CLI 已经处理了；实际 CLI 可能把它压着，等当前工具步骤结束才读。终端里能看到这段排队，应用却看不到，造成了时序差异。
- 现在追加消息写入 stdin 后先进入 `run.steered`，页面在输入框上方显示「N 条消息排队中」；CLI 的 `--replay-user-messages` 在真正读取该消息时会回放一条 `isReplay: true` 的 `user` 事件，应用按写入顺序和文本匹配到它，这时才把当前已产生的回复归档为 partial、插入用户消息并继续。快速被读取时队列只闪一下；被压在工具步骤后面时，队列会一直显示到 CLI 读取为止。
- 服务器 `queuedMessages` 同时包含应用侧队列（Codex）和 CLI 侧待消费的追加消息，`read_session`/`poll_events` 都会带上；页面刷新或切走再回来仍能看到排队状态。
- 验证：服务端接口和真实 CLI 下，10 秒工具执行期间发送追加消息，`read_session.queued` 有该消息而 `messages` 没有；工具结束后 CLI 回放该消息，队列清空，顺序为 user1 / assistant(partial, 工具) / user2 / assistant(`收到追加`)。无头页面同样验证了排队面板出现、1 秒后仍在、工具结束后消息移入对话。
