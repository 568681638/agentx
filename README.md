# ai-agent

用这个仓库在 Windows 或 macOS 上配置 Codex 自定义技能、Claude Code 侧栏插件和飞书桥接。

Codex 内的 Claude Code 对话插件及交接记录见 [Claude Code 集成](integrations/claude-code-sidebar/README.md)。

## 一键安装

先安装 Python 3.9+、Node.js 24、Codex 桌面版和 Claude Code CLI。若脚本找不到 Codex 桌面版附带的 CLI，把 Codex CLI 加到 PATH。在仓库根目录运行对应命令。

```powershell
python install.py
```

```sh
python3 install.py
```

| 模块 | Windows | macOS |
| --- | --- | --- |
| Codex 技能 | 安装 `feishu-cli` 和 `remote` | 安装相同技能，SSH 使用原生 OpenSSH |
| Claude Code 侧栏 | 生成 MCP 配置、登记市场并安装插件 | 同左 |
| 飞书桥接 | 传入飞书身份和 profile 后生成配置，可注册 Windows 登录任务 | 传入相同参数后生成配置，可配置 macOS LaunchAgent |

只装 Claude Code 插件可加 `--plugin-only`。首次使用时，从 Codex 插件页打开 Claude Code，再用页面右上角菜单固定到侧栏。插件通过原路径读取仓库文件，安装后请保留克隆目录。

飞书桥接需要本机已有可用的 Lark CLI profile 和该应用下的用户 `open_id`。配置桥接时，把下面的参数加到对应平台的安装命令中。

```powershell
python install.py --feishu-owner ou_your_open_id --feishu-profile codex-bridge --feishu-project 'C:/path/to/workspace'
```

```sh
python3 install.py --feishu-owner ou_your_open_id --feishu-profile codex-bridge --feishu-project '/path/to/workspace'
```

已有桥接配置会保留。需要配置下次登录时自动启动，可加 `--feishu-autostart`。飞书 profile、通知权限和 SSH 主机登记在各自的本机环境完成。[飞书桥接](integrations/feishu-codex/README.md) · [SSH 远程开发](skills/remote/SKILL.md)

## 安装 Codex 技能

克隆仓库后，在仓库根目录用 Python 3.9 或更新版本运行：

```sh
python install-skills.py
```

macOS 上可用 `python3`。脚本安装 `feishu-cli` 和 `remote` 到 `$CODEX_HOME/skills`，未设置 `CODEX_HOME` 时使用 `~/.codex/skills`。如有本机修改，脚本会列出冲突。核对后可用 `--force` 更新技能源码。重新打开 Codex 或开始一段新聊天，使其加载技能。

### 飞书 CLI

```sh
npm install -g @larksuite/cli@1.0.100
lark-cli --version
```

在新机按需配置飞书应用和身份。可用 `lark-cli config init --help` 和 `lark-cli skills read lark-shared` 查看本机版本的操作说明。桥接使用独立或已有的命名 profile，具体步骤见 [飞书桥接](integrations/feishu-codex/README.md)。

### SSH 远程开发

在新机配置 OpenSSH 和 SSH agent，并确认目标主机指纹。按 [remote 技能](skills/remote/SKILL.md) 重新登记主机别名和绑定工作区。以下是 Windows 示例，路径以默认 Codex 目录为例：

```powershell
$remoteScripts = Join-Path $HOME '.codex/skills/remote/scripts'
& "$remoteScripts/Manage-RemoteHost.ps1" -Action Add -Remote my-remote -SshHost example.com -User my-user
& "$remoteScripts/Set-RemoteBinding.ps1" -Scope Workspace -Workspace 'C:/path/to/workspace' -Remote my-remote -RemoteDirectory '/path/to/repo'
```

主机登记保存在技能目录下的 `hosts/`，聊天绑定保存在 `threads/`。仓库保存技能源码、桥接源码和配置模板。本机的 Codex 登录、飞书应用密钥、SSH 凭据、聊天历史、主机登记和桥接运行数据都由各自的工具在本机管理。
