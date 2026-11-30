---
name: remote
description: Develop over SSH on registered remotes such as dsw and codespace, manage SSH host aliases, or continue work in a chat or workspace with a saved remote binding.
---

# Remote development

Use [Invoke-Remote.ps1](scripts/Invoke-Remote.ps1) from PowerShell with Bash code in -Script, or [invoke-remote.sh](scripts/invoke-remote.sh) from Windows Git Bash with Bash code on stdin. For repository work in a bound chat or workspace, use this runner by default. It starts a fresh SSH session and returns the remote exit code. Inspect the target repository and applicable AGENTS.md before editing.

The runner reads the current chat binding from threads/<CODEX_THREAD_ID>.json. If absent, it checks .remote-workspace.json (or legacy .dsw-workspace) in the local directory passed as -Workspace. A binding holds the registered name, optional remote directory, and SSH connection settings. With no explicit -Remote, the runner uses the saved connection. A one-call -Remote uses hosts/<alias>.json. Older bindings also fall back to that registry. Rebind to refresh saved settings after a host changes.

- Omit -Remote to use the binding. Supply -Remote codespace (or another registered name) to switch for one command. The starting directory comes from an explicit -RemoteDirectory, the saved directory if the binding matches the selected host, or the configured host default. When none is set, SSH chooses the starting directory.
- Supply -RemoteDirectory with an absolute Linux path to override the starting directory for one command. Bash can also cd within the command. These overrides do not rewrite the binding.
- Use [Set-RemoteBinding.ps1](scripts/Set-RemoteBinding.ps1) with -Remote and optionally -RemoteDirectory to verify and save a chat default. Use -Scope Workspace and optionally -Workspace to bind a local launcher directory for future chats.
- Use [Manage-RemoteHost.ps1](scripts/Manage-RemoteHost.ps1) with -Action List to inspect hosts. Use -Action Add -Remote <alias> -SshHost <hostname-or-IP> and optional -User and -Port to register one. Use -Action Remove -Remote <alias> when the user requests removal. Any saved binding to a removed alias returns an error until the alias is restored or the binding is updated.

## macOS

Use Python 3.9+ and native OpenSSH. From a bound chat or workspace:

```sh
python3 ~/.codex/skills/remote/scripts/remote.py run --workspace "$PWD" <<'BASH'
pwd -P
git status --short --branch
BASH
```

On a new Mac, register the SSH alias locally and bind the workspace after OpenSSH can connect in batch mode with the verified host key:

```sh
runner="$HOME/.codex/skills/remote/scripts/remote.py"
python3 "$runner" hosts add my-remote --ssh-host example.com --user my-user
python3 "$runner" bind --scope workspace --workspace "$PWD" --remote my-remote --remote-directory /path/to/repo
```

Use `hosts list` and `hosts remove ALIAS` to manage the registry. Use `bind --scope chat` inside a Codex chat to save a chat binding. For a one-call override, pass `run --remote ALIAS --remote-directory /path/to/repo`. The macOS runner reads the same JSON format as the Windows runner and returns the remote exit code.


## Windows Git Bash

Run the wrapper with a quoted heredoc or redirect an existing Bash script into stdin. It uses the same Windows PowerShell runner, host registry, and bindings. Use the actual Git Bash executable when your shell launcher also exposes WSL as bash.exe.

```bash
bash ~/.codex/skills/remote/scripts/invoke-remote.sh --workspace /d/claude/projects/codex/dsw <<'BASH'
pwd -P
git status --short --branch
BASH
```

The workspace defaults to the current directory. Pass --remote dsw to select a registered host for one call and --remote-directory /absolute/linux/path to override the remote starting directory. The wrapper forwards the remote exit code.


SSH uses batch mode and requires a trusted host key. When a new key needs enrollment, verify its fingerprint with the user or an authoritative source before trusting it. Keep credentials in OpenSSH and its agent.