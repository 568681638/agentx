#!/usr/bin/env bash
# Windows Git Bash entry point. Send the remote Bash program on stdin.
set -euo pipefail

usage() {
    echo 'Usage: invoke-remote.sh [--workspace PATH] [--remote ALIAS] [--remote-directory LINUX_PATH] < script.bash'
}

workspace=$PWD
args=()
while (($#)); do
    case "$1" in
        --workspace|--remote|--remote-directory)
            if (($# < 2)) || [[ -z "$2" || "$2" == --* ]]; then
                usage >&2
                exit 2
            fi
            case "$1" in
                --workspace) workspace=$2 ;;
                --remote) args+=(-Remote "$2") ;;
                --remote-directory) args+=(-RemoteDirectory "$2") ;;
            esac
            shift 2
            ;;
        -h|--help) usage; exit 0 ;;
        *) usage >&2; exit 2 ;;
    esac
done
if [[ -t 0 ]]; then
    usage >&2
    exit 2
fi

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
runner=$(cygpath -aw "$script_dir/Invoke-Remote.ps1")
workspace=$(cygpath -aw "$workspace")
# Prefer the Windows SSH client and its agent when available.
windows_ssh=$(cygpath -au "${WINDIR:-C:/Windows}/System32/OpenSSH")
if [[ -x "$windows_ssh/ssh.exe" ]]; then
    export PATH="$windows_ssh:$PATH"
fi
# The workspace and runner are already Windows paths. Leave Linux paths unchanged.
export MSYS2_ARG_CONV_EXCL='*'
exec powershell.exe -NoLogo -NoProfile -NonInteractive -File "$runner" -ReadScriptFromStdin -Workspace "$workspace" "${args[@]}"
