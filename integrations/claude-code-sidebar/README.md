# Claude Code 集成交接

## 目标和当前状态

用户只想打开 Codex 桌面应用。点击左侧「首页」进入 Codex，点击同一全局左侧导航里的「Claude Code」直接进入独立的 CC 页面。CC 页面有自己的输入框和会话列表，切走再回来可以继续原会话。这个目标不需要分屏、独立桌面客户端，也不需要在 Codex 对话里输入 `@Claude Code`。

**用户已确认 Claude Code 可以固定在 Codex 左侧，作为独立入口常驻。** 日常点击左侧「首页」和「Claude Code」切换。首次固定时，从「插件 → Claude Code → 打开」进入独立页面，在页面右上角 `…` 选择「固定到侧栏」（Pin to sidebar）。如果从左侧 `…` 的「探索」列表能找到 Claude Code，也可以使用对应的图钉。全局入口由插件声明，固定由 Codex 客户端管理。

用户截图已确认独立页面可以渲染。Codex 聊天输入框中的 `@Claude Code` 仍由 Codex 会话处理。测试 CC 对话时，使用独立页面自己的输入框。

## 文件和运行方式

| 文件 | 用途 |
| --- | --- |
| [仓库插件市场](../../.agents/plugins/marketplace.json) | 注册 `ai-agent-local` 和插件源码目录 |
| [插件清单](.codex-plugin/plugin.json) | 定义插件名称、显示名称和本地执行要求 |
| [MCP 配置](.mcp.json) | 启动本机 Node，指定服务器绝对路径及默认项目 |
| [MCP 服务](server.mjs) | 通过 stdio 提供独立页面、历史读取和对话调用 |
| [对话页](chat.html) | 全屏 MCP App，通过消息桥调用同一个本地服务 |

`open_claude_code` 的工具元数据包含 `ui.resourceUri = ui://claude-code/chat.html` 和 `openai/ui.entrypoints = [{ type: "global" }]`。页面调用 `list_sessions`、`read_session` 和 `send_message`，这些工具声明为仅供 App 使用。

后端直接调用本机 Claude Code CLI，继承本机 CLI 的 API 凭据、地址和模型配置，凭据无需写入插件清单或前端。每个会话常驻一个 `claude -p --input-format stream-json` 进程，连续对话复用它（续聊约 1.5 到 3 秒，冷启动约 4 到 7 秒），空闲 10 分钟后回收。页面通过 `set_session_option` 切换权限模式、模型或思考强度。CLI 进程收到变更并确认后，插件保存新的设置。权限模式用于接下来的工具请求，模型和思考强度用于后续模型请求。页面用长轮询 `poll_events` 取流式内容，服务端有变化立即返回。插件的历史保存在 `%LOCALAPPDATA%\ClaudeCodeSidebar\sessions`，上传的附件在同级 `uploads`，项目列表在 `projects.json`，CLI 自己也保存原生会话。默认项目是本机 `ai-agent` 仓库。

## 已实现的功能

- 会话：按项目分组的会话树、搜索、项目和会话行各有一个常显的 `⋯` 按钮，右键同样弹出菜单：项目可新建会话、重命名（只改显示名称，存在 `project-names.json`）、复制路径、在资源管理器中打开、移除；会话可重命名（也可双击或 `/rename`）、复制项目路径、删除（需二次确认）、回复中可停止。回复进行中切走再回来可续接。「＋ 项目」直接弹出系统文件夹选择器（Windows 用 PowerShell 的 FolderBrowserDialog，macOS 用 osascript，Linux 用 zenity），失败时退回手动输入路径。
- 对话：流式输出、工具调用卡片、停止（先发 interrupt，3 秒后兜底杀进程）、简易 Markdown。
- 权限：6 种模式（每次询问、计划、自动接受编辑、自动判断、仅允许已授权、完全放行）。逐条审批用 `--permission-prompt-tool stdio` 协议，页面弹卡片允许、本会话都允许、拒绝。
- CC 特性：AskUserQuestion 提问卡片、ExitPlanMode 计划审批、TodoWrite 清单（当前 CLI 无此工具，出现时才渲染）、`/compact`、`/context`、`/cost` 与自定义命令及技能透传、`/clear` `/model` `/effort` `/rename` `/memory` `/mcp` 在界面内处理。
- 输入：`/` 命令补全、`@` 文件和文件夹补全（项目内，最多六层）、粘贴、拖入或选择文件（图片压缩到长边 1568px，其余每个不超过约 5 MB 并存到 `uploads` 以 `@路径` 引用；图片和文件合计最多 5 个，界面里统一称「文件」）。权限模式、模型、思考强度是与对话框同风格的自定义下拉菜单；模型显示具体版本（Sonnet 5.5 等），默认模型显示 CLI 实际解析出的版本。页面拿不到本机文件夹路径，所以不支持拖入文件夹，项目内文件夹用 `@` 引用。
- 用量：每轮用时和费用、会话累计费用、上下文占用。
- 项目信息：查看 CLAUDE.md 和 MCP 服务，只显示名称、类型和主机，不显示参数或环境变量。
- 页面右上角「刷新」可热加载新界面，无需重启 Codex。`server.mjs` 有改动时仍需重装插件并重启 Codex。

## 验证方法

用 Chromium 加 CDP 在本机跑通了整套流程：测试台把页面放进 iframe，把 `postMessage` 桥接到真实的 `server.mjs`，再用真实 CLI 驱动。覆盖补全、粘贴和拖入、发送、提问和权限卡片、停止、`/compact`、重命名、项目信息。该测试台没有入库，需要时重写。Codex 客户端里的实际表现，包括 iframe 里的粘贴事件，仍需桌面端验收。

## 本机安装与检查

此前排查的 Windows Codex 软件包版本为 `26.1120.6357.0`。从仓库根目录执行：

```powershell
python install.py --plugin-only
```

安装器生成包含当前机器 Node、Claude Code 和仓库绝对路径的 `.mcp.json`，这份本机文件由 Git 忽略。换电脑或移动仓库后重新运行安装器。排查期间曾在 Windows 本机启用 Codex 的实验开关 `enable_mcp_apps`，尚未验证关闭它之后的表现。

### 开发时刷新

在 CC 侧栏底部点「导入会话」，按首条消息、项目路径或会话 ID 查找本机 Claude Code CLI 的历史。点选后只导入该条会话，自动打开，并继续使用其原会话 ID 和原项目目录。已存在的会话不会重复导入。导入页显示对话文本，工具输出和附件仍保留在原生 CLI 历史中。Windows 里的「＋ 项目」使用资源管理器风格的系统文件夹选择器。

最近一轮有可恢复的 Claude 文件编辑时，回复底部提供「撤销文件改动」。先查看受影响的文件，再确认恢复。插件调用 Claude Code 原生检查点，只处理该轮可验证的文件。若文件后来被修改，插件会拒绝恢复。较早的历史轮次、Bash 改动和外部操作不在撤销范围内。向上滚动阅读历史时，可使用「最新回复」按钮回到底部。

CC 工具返回图像时，对应卡片显示「已查看 N 张图像」。展开时才读取保存在本机的预览，重新打开会话后仍可查看。双击缩略图打开大图，用按钮或左右方向键切换同组图片，在「原始大小」和「适应窗口」间切换查看细节。旧记录若未保存图像数据，无法补出预览。会话行右侧用同一个位置显示回复中的转圈或完成后的未读圆点。未读状态在会话可见且获得焦点后清除。

回复下方的「多选消息」按钮紧挨「复制整条消息」，用户消息右上角也有多选入口。勾选后点击「复制所选」，会按对话顺序复制文本，并附上发言者、附件名及图像数量。

Windows 和 macOS 上，插件后台会在 CC 成功完成回复时发送系统通知。标题显示会话名，正文显示项目名和「回复已完成」。项目优先用插件里的自定义显示名。通知不包含回复正文。Windows 调用 `Show-ReplyNotification.ps1`，使用独立的 `ClaudeCodeSidebar` 应用标识，点通知可打开 Codex 内的 CC 页面。macOS 用 AppleScript 的 `display notification`，由系统分配通知来源和处理点击。通知显示受系统通知设置和专注模式影响。失败和手动停止不会发送完成通知。已有后台进程需重载才能启用。

Windows 通知可直接打开对应会话。macOS 通知也支持相同的跳转，使用 Homebrew 安装 `brew install terminal-notifier` 后即可启用。未安装时保留 AppleScript 通知。已有通知继续使用发出时的链接。

### macOS 安装

确认终端里的 `node`、`claude`、`codex` 都可用，然后在仓库根目录运行：

```sh
sh integrations/claude-code-sidebar/Install-ClaudeCodeSidebar-mac.sh
```

该脚本调用仓库的一键安装器，只安装插件。macOS 通知需要在已登录的图形桌面环境中运行。

### Windows 和 macOS 重载

修改后端、插件配置或同时修改前后端时，从仓库根目录运行重载脚本：

```powershell
& .\integrations\claude-code-sidebar\Reload-ClaudeCodeSidebar.ps1
```

```sh
sh integrations/claude-code-sidebar/Install-ClaudeCodeSidebar-mac.sh --reload
```

两套脚本都会重装插件、重启空闲的 CC MCP 后台，再用深链接打开页面。Codex 保持打开。若后台还有 Claude CLI 子进程，脚本会退出，等子进程结束后可重试。

只修改 `chat.html` 时，也可以点 CC 页面内左上角的「刷新」。按钮通过仅供 App 使用的 `read_interface` 工具读取磁盘上的新页面，并恢复当前会话和草稿。CC 正在运行时请等当前操作结束后再刷新。这个按钮仅重新加载页面。

验证记录：

- 独立启动的 Codex App Server 通过 `mcpServerStatus/list` 发现了已安装插件、`global` 元数据和页面资源。
- 通过本机 CC API 完成两轮对话。第二轮复述了第一轮内容，服务端可以重新读取四条已保存的消息。
- Windows 客户端收到下面的深链接后，诊断探针观察到 `tools/list`、`resources/read` 和 `tools/call:open_claude_code`。这证明请求抵达插件，但不证明全局图标常驻。
- 新版默认项目和 HTML 资源已在服务器层验证。新版的实际桌面渲染和交互仍需验收。
- 用户已确认左侧入口可以常驻。完全退出后重新打开 Codex、从固定入口进入原会话并续聊，这条完整流程尚未单独复测。

```text
codex://plugins/claude-code-sidebar@ai-agent-local/app/open_claude_code
```

## 接手后先做什么

1. **先做桌面回归检查。** 完全退出并重开 Codex，从左侧固定入口打开 CC。确认默认项目、最近项目和历史搜索可用，发两轮消息，切回首页再返回，验证原会话仍可续聊。
2. **继续完善独立对话页。** 下一步候选：TodoWrite 之外的任务类工具展示、会话导出、消息分支或回退、diff 预览。`poll_events` 目前每次返回全部条目，超长回复可改成按下标增量。延用本机已有的 CC API、模型和原生会话 ID。
3. **只有入口回归时再排查注册。** 先确认插件仍启用以及客户端是否保留了固定设置。若固定菜单或入口消失，在同一客户端版本和模式下用官方 Bits & Bolts 示例对照，优先使用同为本地市场、stdio MCP 的版本。上面的深链接可帮助确认页面能否打开。

参考资料：[Sidebar Apps](https://developers.openai.com/plugins/build/extensions#sidebar-apps)、[全局入口与深链接规范](https://github.com/openai/mcp-extensions/blob/main/docs/spec.md)、[Bits & Bolts 示例](https://github.com/openai/mcp-extensions)、[Codex App Server](https://learn.chatgpt.com/docs/app-server)。
