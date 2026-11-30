import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys


ROOT = Path(__file__).resolve().parent
PLUGIN = ROOT / "integrations" / "claude-code-sidebar"
FEISHU = ROOT / "integrations" / "feishu-codex"


def executable(name):
    found = shutil.which(name)
    if not found:
        raise RuntimeError(f"{name} is not on PATH. Install it before running this script.")
    return str(Path(found).absolute())


def claude_executable():
    if os.name == "nt":
        npm = Path(os.environ.get("APPDATA", Path.home())) / "npm"
        native = npm / "node_modules" / "@anthropic-ai" / "claude-code" / "bin" / "claude.exe"
        if native.is_file():
            return str(native)
        return executable("claude.exe")
    return executable("claude")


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


def main():
    parser = argparse.ArgumentParser(description="Install the local ai-agent components for Codex.")
    parser.add_argument("--plugin-only", action="store_true", help="Install only the Claude Code sidebar.")
    parser.add_argument("--force-skills", action="store_true", help="Replace locally changed repository skill files.")
    parser.add_argument("--feishu-owner", help="Existing Feishu open_id.")
    parser.add_argument("--feishu-profile", help="Existing Lark CLI profile name.")
    parser.add_argument("--feishu-project", type=Path, default=ROOT, help="Project directory for the Feishu bridge.")
    parser.add_argument("--feishu-autostart", action="store_true", help="Register the Feishu bridge as a Windows login task.")
    args = parser.parse_args()
    if bool(args.feishu_owner) != bool(args.feishu_profile):
        parser.error("Provide both --feishu-owner and --feishu-profile.")
    if (args.feishu_owner or args.feishu_autostart) and (os.name != "nt" or args.plugin_only):
        parser.error("Feishu setup is available on Windows during a full install.")
    if args.feishu_autostart and not (args.feishu_owner or (FEISHU / "config.json").is_file()):
        parser.error("Feishu autostart requires an existing or newly configured local bridge.")

    try:
        codex = executable("codex")
        node = executable("node")
        claude = claude_executable()
        if not args.plugin_only:
            skill_command = [sys.executable, str(ROOT / "install-skills.py")]
            if args.force_skills:
                skill_command.append("--force")
            subprocess.run(skill_command, cwd=ROOT, check=True)
        install_plugin(codex, node, claude)
        if args.feishu_owner and not (FEISHU / "config.json").exists():
            subprocess.run([
                executable("powershell.exe"), "-NoProfile", "-File", str(FEISHU / "setup.ps1"),
                "-Owner", args.feishu_owner, "-Profile", args.feishu_profile, "-CodexExecutable", codex,
                "-LocalProject", str(args.feishu_project.expanduser().resolve(strict=True)),
            ], cwd=ROOT, check=True)
        if args.feishu_autostart:
            subprocess.run([executable("powershell.exe"), "-NoProfile", "-File", str(FEISHU / "register-task.ps1")], cwd=ROOT, check=True)
        if not args.plugin_only and not (FEISHU / "config.json").exists():
            print("Feishu is optional. See integrations/feishu-codex/README.md for profile setup.")
        print("Installation complete. Open Claude Code in the Codex desktop app.")
    except (OSError, RuntimeError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"Installation failed: {error}\n")


if __name__ == "__main__":
    main()
