# Codex 飞书桥接

## 在 Windows 或 macOS 安装

1. 安装 Node.js 24 和 Codex 桌面版。打开 Codex 并登录，再添加希望在飞书访问的本机项目。需要继续有 SSH 绑定的聊天时，额外安装 `remote` Skill。
2. 安装 `npm install -g @larksuite/cli@1.0.100`。在飞书开放平台启用已有应用的机器人和长连接事件接收，订阅 `im.message.receive_v1`。应用需要能接收私聊消息、发送和回复消息。历史导入还会用到消息读取、编辑、转发和附件操作，按实际使用功能配置权限。
3. 用 `lark-cli profile add --help` 查看如何为已有应用创建命名 profile。将 App Secret 通过 `--app-secret-stdin` 交给 CLI 保存。使用该应用下允许操作机器人的个人 `open_id` 作为 `Owner`。
4. 从仓库根目录运行对应平台的命令。填入用户 `open_id`，以及上一步创建的 profile 名称和普通聊天使用的本机目录。

```powershell
python install.py --components feishu-bridge --feishu-owner ou_your_open_id --feishu-profile codex-bridge --feishu-project 'C:/path/to/workspace'
```

```sh
python3 install.py --components feishu-bridge --feishu-owner ou_your_open_id --feishu-profile codex-bridge --feishu-project '/path/to/workspace'
```

已有 `config.json` 会保留。也可复制 `config.example.json` 后手工填写。运行 `node integrations/feishu-codex/bridge.mjs --check` 检查本机 Codex App Server、项目和聊天。`--smoke` 可进一步检查 Codex 推理。这两项检查都无需发送飞书消息。

用 `node integrations/feishu-codex/bridge.mjs` 前台运行，再到飞书机器人私聊输入 `/项目` 验证收发。确认后停止前台实例。换主机时，先停掉旧主机上使用同一飞书应用的桥接实例。Codex 升级后如可执行文件路径发生变化，更新 `config.json` 的 `codex` 字段。

## 登录自启

在对应平台的安装命令中加 `--feishu-autostart`。已有桥接配置时，可只传 `--components feishu-bridge --feishu-autostart`。

- Windows 注册 `Codex Feishu Bridge` 计划任务。可用 `Start-ScheduledTask -TaskName 'Codex Feishu Bridge'` 在当前登录中启动。
- macOS 安装当前用户的 LaunchAgent。下次登录时自动启动，也可在确认前台实例已停止后，用下面的命令在当前登录中加载。

```sh
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/local.ai-agent.feishu-codex.plist"
```

macOS 当前登录中可用 `launchctl bootout "gui/$(id -u)/local.ai-agent.feishu-codex"` 停止此实例。Windows 可在任务计划程序停止或重新启动任务。

## 使用

在飞书打开与已配置机器人的私聊。

- `/项目` 列出项目，`/项目 1` 选择项目。
- `/对话` 列出当前项目最近 20 段对话，`/对话 1` 选择对话。
- `/新建` 在当前项目创建对话。在机器人创建或复用的飞书话题里发文字即可继续。
- `/停止` 中断桥接正在处理的任务。一次运行一轮任务。

可以直接说「列出项目」「切到第二个项目」「打开第一个对话」或「新建对话」。选中对话后，代码任务会原样发到该对话。

项目名称和顺序来自本机 Codex 桌面项目记录。桥接识别 `remote` 技能保存的 SSH 聊天绑定，也兼容旧的 `claude` 技能目录。打开或新建项目对话时，机器人创建或复用同名飞书话题。在话题内发消息会继续对应的 Codex 会话，私聊主界面直接发消息会进入普通聊天。桥接只接受配置中指定的飞书用户在机器人私聊中发送的文字消息。项目聊天使用 `workspace-write` 沙箱和当前本机登录。需要交互审批的操作可以回到电脑端处理。

手机发送请求时，本机需保持登录、联网和唤醒。`bridge.log` 保存诊断信息，`state.json` 保存切换状态和近期消息去重记录。

在 Codex 话题内说「查看历史」，机器人会把完整文字历史从早到晚导入一个独立的飞书话题。每条发言独立显示。再次查询会复用同一个话题，只补发新增发言。单条富文本过长时以 Markdown 附件保留原文。

在 Codex 话题里可以直接问「我们上次聊到哪了？」。机器人会返回「会话历史」话题的链接，同一 Codex 会话复用同一个历史话题。

重新打开已选的 Codex 会话时，默认返回原飞书话题的直达链接。在私聊说「为这段会话新建话题」可另开一个飞书话题，两者仍连接同一段 Codex 会话，并共用一个会话历史话题。

项目、会话和话题的选择支持自然语言。列表出来后可以说「就第二个吧」，也可以用名称、简称或描述。改名、停止任务和查看历史同样支持自然表达。
