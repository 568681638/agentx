#!/bin/sh
set -eu

if [ "$(uname -s)" != Darwin ]; then
    printf '%s\n' 'This installer is for macOS.' >&2
    exit 1
fi

repo_dir=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd -P)

if [ "$#" -eq 0 ]; then
    exec python3 "$repo_dir/install.py" --plugin-only
fi
if [ "$#" -ne 1 ] || [ "$1" != --reload ]; then
    printf 'Usage: %s [--reload]\n' "$0" >&2
    exit 2
fi

exec python3 - "$repo_dir" <<'PY'
import os
from pathlib import Path
import signal
import subprocess
import sys
import time
from urllib.parse import quote
from uuid import uuid4

repo = Path(sys.argv[1])
server = " " + str(repo / "integrations" / "claude-code-sidebar" / "server.mjs")


def processes():
    output = subprocess.check_output(["/bin/ps", "-Aww", "-o", "pid=,ppid=,command="], text=True)
    return [(int(pid), int(parent), command) for pid, parent, command in
            (line.split(None, 2) for line in output.splitlines() if line.strip())]


def worker_ids(table):
    return {
        pid for pid, _, command in table
        if command.endswith(server) and Path(command[:-len(server)]).name == "node"
    }


def idle_workers():
    table = processes()
    workers = worker_ids(table)
    # The detached local service (server.mjs --serve) is replaced by the next worker once it is idle.
    if any(parent in workers and not command.endswith(server + " --serve") for _, parent, command in table):
        raise SystemExit("Wait for Claude Code to finish and its worker to become idle before reloading.")
    return workers


idle_workers()
subprocess.run([sys.executable, str(repo / "install.py"), "--plugin-only"], check=True)
old_workers = idle_workers()
for pid in old_workers:
    try:
        os.kill(pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
for _ in range(30):
    if not (old_workers & worker_ids(processes())):
        break
    time.sleep(0.1)
else:
    raise SystemExit("The previous Claude Code worker did not exit.")

destination = quote("/?reload=" + uuid4().hex, safe="")
subprocess.run(["/usr/bin/open", "codex://plugins/claude-code-sidebar@ai-agent-local/app/open_claude_code?path=" + destination], check=True)
for _ in range(30):
    if worker_ids(processes()) - old_workers:
        print("Reinstalled the CC plugin and confirmed its worker started. Codex was not restarted.")
        break
    time.sleep(0.5)
else:
    raise SystemExit("The plugin is installed. Open codex-cc in Codex to start the worker.")
PY
