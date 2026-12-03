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
PLUGIN = ROOT
FEISHU = ROOT / "feishu-codex"
FEISHU_JOB = "local.ai-agent.feishu-codex"
SKILLS = ("feishu-cli", "remote")
COMPONENTS = (*SKILLS, "codex-cc", "feishu-bridge")


def codex_home():
    return Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex").expanduser().resolve()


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


def add_marketplace(codex, codex_env):
    command = [codex, "plugin", "marketplace", "add", "."]
    result = subprocess.run(command, cwd=ROOT, env=codex_env, text=True, capture_output=True)
    if result.returncode == 0:
        sys.stdout.write(result.stdout)
        return
    message = result.stdout + result.stderr
    # Moving the repository changes the marketplace root. Codex refuses to add the
    # same marketplace name from a new path until the old registration is removed.
    if "different source" not in message:
        sys.stdout.write(result.stdout)
        sys.stderr.write(result.stderr)
        raise subprocess.CalledProcessError(result.returncode, command)
    subprocess.run([codex, "plugin", "marketplace", "remove", "ai-agent-local"], cwd=ROOT, env=codex_env, check=True)
    print(f"Re-pointed marketplace ai-agent-local at {ROOT}")
    subprocess.run(command, cwd=ROOT, env=codex_env, check=True)


def install_plugin(codex, node, claude):
    home = codex_home()
    home.mkdir(parents=True, exist_ok=True)
    codex_env = {**os.environ, "CODEX_HOME": str(home)}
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
    add_marketplace(codex, codex_env)
    subprocess.run([codex, "plugin", "add", "claude-code-sidebar@ai-agent-local"], cwd=ROOT, env=codex_env, check=True)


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
        "codexHome": str(codex_home()),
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
    parser = argparse.ArgumentParser(
        description="Install uni-agent and the local Codex components.",
        epilog="By default, install both skills and codex-cc. The Feishu bridge requires an existing "
               "configuration or --feishu-owner and --feishu-profile.",
    )
    selection = parser.add_mutually_exclusive_group()
    selection.add_argument("--components", nargs="+", action="extend", metavar="NAME",
                           help=f"Install only these space- or comma-separated components: {', '.join(COMPONENTS)}.")
    selection.add_argument("--all", action="store_true", help="Install every component, including the Feishu bridge.")
    selection.add_argument("--plugin-only", action="store_true", help="Alias for --components codex-cc.")
    parser.add_argument("--force-skills", action="store_true", help="Replace locally changed repository skill files.")
    parser.add_argument("--feishu-owner", help="Existing Feishu open_id.")
    parser.add_argument("--feishu-profile", help="Existing Lark CLI profile name.")
    parser.add_argument("--feishu-project", type=Path, help="Project directory for the Feishu bridge (default: repository root).")
    parser.add_argument("--feishu-autostart", action="store_true", help="Configure the Feishu bridge to start at login.")
    args = parser.parse_args()
    config_path = FEISHU / "config.json"
    feishu_options = (
        args.feishu_owner is not None or args.feishu_profile is not None
        or args.feishu_project is not None or args.feishu_autostart
    )
    if args.components is not None:
        components = {name.strip() for entry in args.components for name in entry.split(",")}
        unknown = components.difference(COMPONENTS)
        if unknown:
            parser.error(f"Unknown component(s): {', '.join(repr(name) for name in sorted(unknown))}. "
                         f"Choose from {', '.join(COMPONENTS)}.")
    elif args.all:
        components = set(COMPONENTS)
    elif args.plugin_only:
        components = {"codex-cc"}
    else:
        # Preserve the original no-selection command and existing Feishu setup invocations.
        components = set(COMPONENTS if feishu_options else (*SKILLS, "codex-cc"))

    skills = [name for name in SKILLS if name in components]
    install_cc = "codex-cc" in components
    install_feishu = "feishu-bridge" in components
    existing_bridge = install_feishu and config_path.is_file()
    create_bridge = install_feishu and not existing_bridge
    if args.force_skills and not skills:
        parser.error("--force-skills requires at least one selected skill.")
    if feishu_options and not install_feishu:
        parser.error("Feishu options require --components feishu-bridge or --all.")
    if (args.feishu_owner is None) != (args.feishu_profile is None):
        parser.error("Provide both --feishu-owner and --feishu-profile.")
    if args.feishu_owner is not None and (not re.fullmatch(r"ou_[A-Za-z0-9_]+", args.feishu_owner) or not args.feishu_profile.strip()):
        parser.error("Provide a valid Feishu open_id and a non-empty Lark CLI profile.")
    if install_feishu and sys.platform not in ("win32", "darwin"):
        parser.error("Feishu setup is available on Windows and macOS.")
    if create_bridge and not args.feishu_owner:
        parser.error("The Feishu bridge requires an existing config.json or --feishu-owner and --feishu-profile.")

    try:
        codex = codex_executable() if install_cc or create_bridge else None
        node = executable("node") if install_cc or create_bridge or args.feishu_autostart else None
        claude = claude_executable() if install_cc else None
        config = None
        if create_bridge:
            config = feishu_config(args.feishu_owner, args.feishu_profile, args.feishu_project or ROOT, codex, node)
        if skills:
            skill_command = [sys.executable, str(ROOT / "install-skills.py"), "--skills", *skills]
            if args.force_skills:
                skill_command.append("--force")
            subprocess.run(skill_command, cwd=ROOT, check=True)
        if install_cc:
            install_plugin(codex, node, claude)
        if config is not None:
            Path(config["codexHome"]).mkdir(parents=True, exist_ok=True)
            with config_path.open("x", encoding="utf-8") as stream:
                stream.write(json.dumps(config, ensure_ascii=False, indent=2) + "\n")
            print(f"Created Feishu configuration: {config_path}")
        elif existing_bridge:
            print(f"Kept existing Feishu configuration: {config_path}")
        if args.feishu_autostart:
            register_feishu_at_login(node)
        print("Installation complete." + (" Open uni-agent in the Codex desktop app." if install_cc else ""))
    except (OSError, RuntimeError, ValueError, plistlib.InvalidFileException, subprocess.CalledProcessError) as error:
        parser.exit(1, f"Installation failed: {error}\n")


if __name__ == "__main__":
    main()
