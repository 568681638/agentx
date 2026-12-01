import argparse
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import subprocess
import sys


ROOT = Path(__file__).resolve().parent
PLUGIN = ROOT / "integrations" / "claude-code-sidebar"
FEISHU = ROOT / "integrations" / "feishu-codex"
FEISHU_JOB = "local.ai-agent.feishu-codex"


def executable(name, candidates=()):
    found = shutil.which(name)
    if not found:
        found = next((path for path in candidates if path.is_file() and os.access(path, os.X_OK)), None)
    if not found:
        raise RuntimeError(f"Could not find {name}. Install it and make it available on PATH.")
    return str(Path(found).absolute())


def codex_executable():
    if os.name == "nt":
        bin_dir = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local") / "OpenAI" / "Codex" / "bin"
        cached = sorted(bin_dir.glob("*/codex.exe"), key=lambda path: path.stat().st_mtime, reverse=True)
        return executable("codex.exe", cached)
    if sys.platform == "darwin":
        return executable("codex", (
            applications / app / "Contents" / "Resources" / entry
            for applications in (Path("/Applications"), Path.home() / "Applications")
            for app in ("ChatGPT.app", "Codex.app")
            for entry in ("codex-cli/bin/codex", "codex")
        ))
    return executable("codex")


def claude_executable():
    home_bin = Path.home() / ".local" / "bin"
    if os.name == "nt":
        npm = Path(os.environ.get("APPDATA", Path.home())) / "npm"
        native = npm / "node_modules" / "@anthropic-ai" / "claude-code" / "bin" / "claude.exe"
        return executable("claude.exe", (native, home_bin / "claude.exe"))
    return executable("claude", (home_bin / "claude",))


def install_plugin(codex, node, claude):
    env = {
        "CC_SIDEBAR_DEFAULT_PROJECT": str(ROOT),
        "CC_SIDEBAR_CLAUDE_EXECUTABLE": claude,
    }
    notifier = shutil.which("terminal-notifier")
    if sys.platform == "darwin" and notifier:
        env["CC_SIDEBAR_TERMINAL_NOTIFIER"] = str(Path(notifier).absolute())
    config = {"mcpServers": {"claude-code-sidebar": {
        "command": node,
        "args": [str(PLUGIN / "server.mjs")],
        "tool_timeout_sec": 130,
        "env": env,
    }}}
    (PLUGIN / ".mcp.json").write_text(json.dumps(config, indent=2) + "\n", encoding="utf-8")
    subprocess.run([codex, "plugin", "marketplace", "add", "."], cwd=ROOT, check=True)
    subprocess.run([codex, "plugin", "add", "claude-code-sidebar@ai-agent-local"], cwd=ROOT, check=True)


def feishu_config(owner, profile, project, codex, node):
    subprocess.run([node, "-e", "require('node:sqlite').DatabaseSync"], check=True)
    if os.name == "nt":
        npm = Path(executable("npm.cmd")).parent / "node_modules" / "npm" / "bin" / "npm-cli.js"
        npm_command = [node, str(npm)]
    else:
        npm_command = [executable("npm")]
    npm_root = subprocess.check_output([*npm_command, "root", "--global"], encoding="utf-8").strip()
    runner = Path(npm_root).resolve() / "@larksuite" / "cli" / "scripts" / "run.js"
    if not runner.is_file():
        raise RuntimeError("Install Lark CLI with npm install -g @larksuite/cli@1.0.100.")
    project = project.expanduser().resolve(strict=True)
    if not project.is_dir():
        raise RuntimeError("The Feishu project must be a directory.")
    return {
        "owner": owner,
        "profile": profile,
        "codex": codex,
        "larkRunner": str(runner),
        "codexHome": str(Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex").expanduser().resolve()),
        "localProject": str(project),
    }


def register_feishu_at_login(node):
    if os.name == "nt":
        subprocess.run([
            executable("powershell.exe"), "-NoProfile", "-File", str(FEISHU / "register-task.ps1"),
            "-NodeExecutable", node,
        ], cwd=ROOT, check=True)
        return

    path = Path.home() / "Library" / "LaunchAgents" / f"{FEISHU_JOB}.plist"
    log = str(FEISHU / "bridge.log")
    search_path = dict.fromkeys((str(Path(node).parent), *os.get_exec_path(), *os.defpath.split(os.pathsep)))
    job = {
        "Label": FEISHU_JOB,
        "ProgramArguments": [node, str(FEISHU / "bridge.mjs")],
        "WorkingDirectory": str(FEISHU),
        "EnvironmentVariables": {"PATH": os.pathsep.join(search_path)},
        "RunAtLoad": True,
        "KeepAlive": {"SuccessfulExit": False},
        "ThrottleInterval": 15,
        "StandardOutPath": log,
        "StandardErrorPath": log,
    }
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        with path.open("xb") as stream:
            plistlib.dump(job, stream)
    except FileExistsError:
        with path.open("rb") as stream:
            existing = plistlib.load(stream)
        if not isinstance(existing, dict) or any(existing.get(key) != job[key] for key in ("Label", "ProgramArguments", "WorkingDirectory")):
            raise RuntimeError(f"A Feishu LaunchAgent already exists at {path} with a different command.")
    print(f"Feishu LaunchAgent configured for the next login: {path}")


def main():
    parser = argparse.ArgumentParser(description="Install the local ai-agent components for Codex.")
    parser.add_argument("--plugin-only", action="store_true", help="Install only the Claude Code sidebar.")
    parser.add_argument("--force-skills", action="store_true", help="Replace locally changed repository skill files.")
    parser.add_argument("--feishu-owner", help="Existing Feishu open_id.")
    parser.add_argument("--feishu-profile", help="Existing Lark CLI profile name.")
    parser.add_argument("--feishu-project", type=Path, default=ROOT, help="Project directory for the Feishu bridge.")
    parser.add_argument("--feishu-autostart", action="store_true", help="Configure the Feishu bridge to start at login.")
    args = parser.parse_args()
    config_path = FEISHU / "config.json"
    wants_feishu = args.feishu_owner is not None or args.feishu_profile is not None or args.feishu_autostart
    if (args.feishu_owner is None) != (args.feishu_profile is None):
        parser.error("Provide both --feishu-owner and --feishu-profile.")
    if args.feishu_owner is not None and (not re.fullmatch(r"ou_[A-Za-z0-9_]+", args.feishu_owner) or not args.feishu_profile.strip()):
        parser.error("Provide a valid Feishu open_id and a non-empty Lark CLI profile.")
    if wants_feishu and (args.plugin_only or sys.platform not in ("win32", "darwin")):
        parser.error("Feishu setup requires a full install on Windows or macOS.")
    if args.feishu_autostart and not (args.feishu_owner or config_path.is_file()):
        parser.error("Feishu autostart requires an existing or newly configured local bridge.")

    try:
        codex = codex_executable()
        node = executable("node")
        claude = claude_executable()
        existing_bridge = config_path.is_file()
        config = None
        if args.feishu_owner and not existing_bridge:
            config = feishu_config(args.feishu_owner, args.feishu_profile, args.feishu_project, codex, node)
        if not args.plugin_only:
            skill_command = [sys.executable, str(ROOT / "install-skills.py")]
            if args.force_skills:
                skill_command.append("--force")
            subprocess.run(skill_command, cwd=ROOT, check=True)
        install_plugin(codex, node, claude)
        if config is not None:
            with config_path.open("x", encoding="utf-8") as stream:
                stream.write(json.dumps(config, ensure_ascii=False, indent=2) + "\n")
            print(f"Created Feishu configuration: {config_path}")
        elif existing_bridge and not args.plugin_only:
            print(f"Kept existing Feishu configuration: {config_path}")
        if args.feishu_autostart:
            register_feishu_at_login(node)
        if not args.plugin_only and not config_path.is_file():
            print("Feishu requires --feishu-owner and --feishu-profile. See integrations/feishu-codex/README.md.")
        print("Installation complete. Open Claude Code in the Codex desktop app.")
    except (OSError, RuntimeError, ValueError, plistlib.InvalidFileException, subprocess.CalledProcessError) as error:
        parser.exit(1, f"Installation failed: {error}\n")


if __name__ == "__main__":
    main()
