# ai-agent

用这个仓库在新电脑恢复 Codex 自定义技能和飞书桥接。技能可安装到 Windows 或 macOS，飞书桥接按现有 Windows Codex 桌面版环境配置。

Codex 内的 Claude Code 对话插件及交接记录见 [Claude Code 集成](integrations/claude-code-sidebar/README.md)。

## 一键安装

先确认 Python 3.9+、Node.js、Codex CLI 和 Claude Code CLI 已安装，然后在仓库根目录运行：

```sh
python install.py
```

macOS 如没有 `python` 命令，改用 `python3 install.py`。脚本安装仓库技能，生成本机插件配置，登记本地插件市场并安装 Claude Code 侧栏插件。只装插件可加 `--plugin-only`。打开 Codex 后，从插件页首次打开 Claude Code，并用页面右上角菜单固定到侧栏。

飞书桥接需要已存在的飞书账号配置和 Lark CLI profile。在 Windows 可用同一个安装脚本配置它：

```powershell
python install.py --feishu-owner ou_your_open_id --feishu-profile codex-bridge --feishu-project 'C:/path/to/workspace'
```

已有飞书桥接配置会保留。需要注册登录自启时加 `--feishu-autostart`。机器人权限和凭据配置见 [飞书桥接](integrations/feishu-codex/README.md)。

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
