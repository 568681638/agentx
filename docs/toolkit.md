# 工具包（历史模块）

仓库主体已经改为 [uni-agent](../README.md)，本文件保留早先的安装说明。一键安装器仍然可用：它安装仓库主体（模块名沿用 `codex-cc`）、SSH / 飞书 Skill 和飞书桥接。

用这个仓库在 Windows 或 macOS 上配置 Codex 自定义技能、uni-agent 侧栏插件和飞书桥接。

## 一键安装

在仓库根目录运行安装器。Windows 用 `python`，macOS 用 `python3`。用 `--components` 选择模块，列表可用空格或逗号分隔。

```powershell
python install.py --components remote
python install.py --components remote codex-cc
```

```sh
python3 install.py --components feishu-cli
python3 install.py --components remote,codex-cc
```

| 模块名 | 安装内容 | 安装依赖 |
| --- | --- | --- |
| `remote` | SSH 远程开发 Skill | Python 3.9+ |
| `feishu-cli` | 飞书 CLI Skill | Python 3.9+ |
| `codex-cc` | uni-agent 侧栏插件（历史模块名） | Python 3.9+、Node.js、Codex CLI、Claude Code CLI |
| `feishu-bridge` | 飞书桥接配置，支持 Windows 计划任务或 macOS LaunchAgent | Python 3.9+、Node.js 24、Codex CLI、Lark CLI 和飞书身份配置 |

`--all` 选择全部四个模块。首次配置飞书桥接时需提供已有 Lark CLI profile 对应的用户 `open_id` 和 profile 名称。已有桥接配置时，直接运行 `python install.py --all` 或 `python3 install.py --all` 即可。

Windows 全装示例

```powershell
python install.py --all --feishu-owner ou_your_open_id --feishu-profile codex-bridge --feishu-project 'C:/path/to/workspace'
```

macOS 只配置飞书桥接示例

```sh
python3 install.py --components feishu-bridge --feishu-owner ou_your_open_id --feishu-profile codex-bridge --feishu-project '/path/to/workspace'
```

不带任何参数时延用原来的默认组合，安装两个 Skill 和 uni-agent。`--plugin-only` 仍可用于只装 uni-agent。首次使用插件时，从 Codex 插件页打开 uni-agent，再用页面右上角菜单固定到侧栏。安装后请保留克隆目录，插件通过原路径读取文件。

已有桥接配置会保留。选中飞书桥接时加 `--feishu-autostart` 可配置登录自启。飞书 profile 和 SSH 主机登记在各自的本机环境完成。[飞书桥接](../feishu-codex/README.md) · [SSH 远程开发](../skills/remote/SKILL.md)

## 安装 Codex 技能

克隆仓库后，在仓库根目录用 Python 3.9 或更新版本运行：

```sh
python install-skills.py
```

macOS 上可用 `python3`。脚本默认安装两个 Skill，也可用 `--skills remote` 或 `--skills feishu-cli` 单独选择。安装位置是 `$CODEX_HOME/skills`，未设置 `CODEX_HOME` 时使用 `~/.codex/skills`。如有本机修改，脚本会列出冲突。核对后可用 `--force` 更新选中的技能源码。重新打开 Codex 或开始一段新聊天，使其加载技能。

### 飞书 CLI

```sh
npm install -g @larksuite/cli@1.0.100
lark-cli --version
```

在新机按需配置飞书应用和身份。可用 `lark-cli config init --help` 和 `lark-cli skills read lark-shared` 查看本机版本的操作说明。桥接使用独立或已有的命名 profile，具体步骤见 [飞书桥接](../feishu-codex/README.md)。

### SSH 远程开发

在新机配置 OpenSSH 和 SSH agent，并确认目标主机指纹。按 [remote 技能](../skills/remote/SKILL.md) 重新登记主机别名和绑定工作区。以下是 Windows 示例，路径以默认 Codex 目录为例：

```powershell
$remoteScripts = Join-Path $HOME '.codex/skills/remote/scripts'
& "$remoteScripts/Manage-RemoteHost.ps1" -Action Add -Remote my-remote -SshHost example.com -User my-user
& "$remoteScripts/Set-RemoteBinding.ps1" -Scope Workspace -Workspace 'C:/path/to/workspace' -Remote my-remote -RemoteDirectory '/path/to/repo'
```

主机登记保存在技能目录下的 `hosts/`，聊天绑定保存在 `threads/`。仓库保存技能源码、桥接源码和配置模板。本机的 Codex 登录、飞书应用密钥、SSH 凭据、聊天历史、主机登记和桥接运行数据都由各自的工具在本机管理。
