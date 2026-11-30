#!/bin/sh
set -eu

if [ "$(uname -s)" != Darwin ]; then
    printf '%s\n' 'This installer is for macOS.' >&2
    exit 1
fi

repo_dir=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd -P)
exec python3 "$repo_dir/install.py" --plugin-only
