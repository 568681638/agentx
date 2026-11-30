#!/usr/bin/env python3
"""Manage and run remote skill bindings through native OpenSSH."""

import argparse
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
import tempfile


ROOT = Path(__file__).resolve().parents[1]
ALIAS = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}')
HOST = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9._-]*')
USER = re.compile(r'[a-zA-Z0-9_][a-zA-Z0-9_.-]*')


def read(path):
    return json.loads(path.read_text(encoding='utf-8-sig')) if path.is_file() else None


def write(path, value, *, exclusive=False):
    path.parent.mkdir(parents=True, exist_ok=True)
    data = json.dumps(value, ensure_ascii=False, indent=2) + '\n'
    if exclusive:
        with path.open('x', encoding='utf-8') as file:
            file.write(data)
        return
    with tempfile.NamedTemporaryFile(dir=path.parent, mode='w', encoding='utf-8', delete=False) as file:
        temp = Path(file.name)
        try:
            file.write(data)
            file.close()
            temp.replace(path)
        finally:
            temp.unlink(missing_ok=True)


def chat_path():
    thread = os.environ.get('CODEX_THREAD_ID', '')
    return ROOT / 'threads' / f'{thread}.json' if re.fullmatch(r'[0-9a-fA-F-]{36}', thread) else None


def host_path(alias):
    if not alias or not ALIAS.fullmatch(alias):
        raise ValueError('Specify a registered --remote alias or bind this chat/workspace.')
    return ROOT / 'hosts' / f'{alias}.json'


def connection_args(connection):
    host, user, port = (connection.get(key) for key in ('sshHost', 'user', 'port'))
    if not HOST.fullmatch(str(host or '')) or (user is not None and not USER.fullmatch(str(user))):
        raise ValueError('Invalid SSH hostname or username.')
    options = ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
               '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3']
    if port is not None:
        if not re.fullmatch(r'[0-9]{1,5}', str(port)) or not 1 <= int(port) <= 65535:
            raise ValueError('SSH port must be between 1 and 65535.')
        options += ['-p', str(port)]
    return [*options, f'{user}@{host}' if user else host, 'bash -s']


def directory_prefix(directory):
    if not directory:
        return b''
    if not directory.startswith('/') or any(char in directory for char in '\0\r\n'):
        raise ValueError('Remote directory must be an absolute Linux path on one line.')
    return f'cd -- {shlex.quote(directory)} || exit\n'.encode()


def ssh(connection, directory, script):
    payload = directory_prefix(directory) + script.replace(b'\r\n', b'\n') + b'\n'
    return subprocess.run(['ssh', *connection_args(connection)], input=payload).returncode


def register(alias):
    connection = read(host_path(alias))
    if connection is None:
        raise ValueError(f'Unknown remote alias: {alias}')
    return connection


def run(args):
    saved_chat = chat_path()
    binding = (read(saved_chat) if saved_chat else None) or read(args.workspace / '.remote-workspace.json')
    legacy = args.workspace / '.dsw-workspace'
    if binding is None and legacy.is_file():
        binding = {'remote': 'dsw', 'directory': legacy.read_text(encoding='utf-8').rstrip('\r\n')}
    binding = binding or {}
    alias = args.remote or binding.get('remote')
    registered = register(alias)
    connection = registered if args.remote else binding.get('connection') or registered
    directory = args.remote_directory
    if directory is None:
        if alias == binding.get('remote'):
            directory = binding.get('directory')
        directory = directory or registered.get('defaultDirectory')
    if sys.stdin.isatty():
        raise ValueError('Pass the remote Bash script on stdin, using a quoted heredoc or input redirection.')
    return ssh(connection, directory, sys.stdin.buffer.read())


def bind(args):
    connection = register(args.remote)
    directory = args.remote_directory
    if directory is None:
        directory = connection.get('defaultDirectory')
    if args.scope == 'chat':
        path = chat_path()
        if not path:
            raise ValueError('Run inside the Codex chat to bind, or use --scope workspace.')
    else:
        workspace = args.workspace.resolve(strict=True)
        if not workspace.is_dir():
            raise ValueError(f'Workspace is not a directory: {workspace}')
        path = workspace / '.remote-workspace.json'
    code = ssh(connection, directory, b'pwd -P')
    if code:
        return code
    write(path, {'remote': args.remote, 'directory': directory, 'connection': connection})
    if args.scope == 'workspace':
        agents = workspace / 'AGENTS.md'
        marker = '<!-- remote workspace -->'
        if not agents.exists() or marker not in agents.read_text(encoding='utf-8'):
            with agents.open('a', encoding='utf-8') as file:
                file.write(f'\n\n{marker}\nUse the remote skill at {ROOT / "SKILL.md"} for repository work '
                           'in this workspace. Pass this workspace to the remote runner. '
                           'Follow explicit local or remote destinations from the user.\n')
    print(f'Saved remote binding to {path}')
    return 0


def manage(args):
    if args.action == 'list':
        print(json.dumps({p.stem: read(p) for p in sorted((ROOT / 'hosts').glob('*.json'))}, indent=2))
    elif args.action == 'remove':
        host_path(args.remote).unlink()
    else:
        connection = {'sshHost': args.ssh_host}
        if args.user is not None:
            connection['user'] = args.user
        if args.port is not None:
            connection['port'] = args.port
        if args.default_directory is not None:
            directory_prefix(args.default_directory)
            connection['defaultDirectory'] = args.default_directory
        connection_args(connection)
        write(host_path(args.remote), connection, exclusive=True)
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    for command, handler in (('run', run), ('bind', bind)):
        sub = commands.add_parser(command)
        sub.add_argument('--workspace', type=Path, default=Path.cwd())
        sub.add_argument('--remote', required=command == 'bind')
        sub.add_argument('--remote-directory')
        sub.set_defaults(handler=handler)
        if command == 'bind':
            sub.add_argument('--scope', choices=('chat', 'workspace'), default='chat')
    hosts = commands.add_parser('hosts').add_subparsers(dest='action', required=True)
    hosts.add_parser('list').set_defaults(handler=manage)
    remove = hosts.add_parser('remove')
    remove.add_argument('remote')
    remove.set_defaults(handler=manage)
    add = hosts.add_parser('add')
    add.add_argument('remote')
    add.add_argument('--ssh-host', required=True)
    add.add_argument('--user')
    add.add_argument('--port', type=int)
    add.add_argument('--default-directory')
    add.set_defaults(handler=manage)
    args = parser.parse_args()
    try:
        return args.handler(args)
    except (OSError, ValueError) as error:
        print(f'remote: {error}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
