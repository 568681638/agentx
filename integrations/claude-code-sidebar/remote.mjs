import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

// A project binding stores one optional SSH remote beside its local directory.
// Aliases use ~/.ssh/config; manual targets are passed to ssh directly.
export const remoteAliasPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const hostPattern = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const userPattern = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

export function normalizeRemote(value) {
  if (!value || typeof value !== 'object') throw new Error('远程连接配置无效。');
  const directory = typeof value.directory === 'string' ? value.directory.trim() : '';
  if (!directory.startsWith('/') || /[\0\r\n]/.test(directory)) {
    throw new Error('远程目录必须是绝对路径，例如 /home/me/project。');
  }
  if (value.kind === 'manual') {
    const host = typeof value.host === 'string' ? value.host.trim() : '';
    if (!hostPattern.test(host)) throw new Error('远程主机名或 IP 无效。');
    const user = typeof value.user === 'string' ? value.user.trim() : '';
    if (user && !userPattern.test(user)) throw new Error('远程用户名无效。');
    const port = value.port === undefined || value.port === '' ? 22 : Number(value.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('远程端口无效。');
    const identityFile = typeof value.identityFile === 'string' ? value.identityFile.trim() : '';
    if (identityFile && (!isAbsolute(identityFile) || /[\0\r\n]/.test(identityFile))) {
      throw new Error('私钥文件必须是本机绝对路径。');
    }
    return {
      kind: 'manual', host, user, port,
      ...(identityFile ? { identityFile } : {}),
      directory,
    };
  }
  const alias = typeof value.alias === 'string' ? value.alias.trim() : '';
  if (!remoteAliasPattern.test(alias)) {
    throw new Error('SSH 别名无效。只能使用字母、数字、点、下划线和连字符。');
  }
  return { kind: 'alias', alias, directory };
}

export function remoteTarget(remote) {
  return remote.kind === 'manual' ? (remote.user ? remote.user + '@' : '') + remote.host : remote.alias;
}

// A global SSH profile is a connection the user saved once and can apply to any
// project binding. It reuses the binding validation but has no directory.
export function normalizeSshProfile(value) {
  if (!value || typeof value !== 'object') throw new Error('SSH 配置无效。');
  const name = typeof value.name === 'string' ? value.name.trim() : '';
  if (!name || name.length > 64 || /[\0\r\n]/.test(name)) throw new Error('请填写配置名称（不超过 64 个字符）。');
  const { directory, ...connection } = normalizeRemote({ ...value, directory: '/' });
  void directory;
  const id = typeof value.id === 'string' && /^[a-f0-9-]{36}$/i.test(value.id) ? value.id : randomUUID();
  return { id, name, ...connection };
}

function sshCommandTokens(text) {
  const tokens = [];
  const pattern = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
  for (const match of text.matchAll(pattern)) {
    const value = match[1] !== undefined ? match[1].replace(/\\(["\\])/g, '$1') : match[2] !== undefined ? match[2] : match[3];
    if (value) tokens.push(value);
  }
  return tokens;
}

// Accept a pasted command such as `ssh root@host -p 2222` so the user does not
// have to split it into host/user/port fields by hand. Only connection fields
// are extracted; options that change ssh behavior are ignored.
export function parseSshCommand(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw new Error('请粘贴一条 SSH 命令。');
  const tokens = sshCommandTokens(text);
  if (!tokens.length) throw new Error('请粘贴一条 SSH 命令。');
  if (tokens[0].toLowerCase() === 'ssh') tokens.shift();
  if (!tokens.length) throw new Error('SSH 命令里缺少主机。');
  let user = '';
  let port = 22;
  let identityFile = '';
  let host = '';
  const takesValue = new Set(['-b', '-c', '-D', '-E', '-e', '-F', '-I', '-J', '-L', '-m', '-O', '-o', '-Q', '-R', '-S', '-W', '-w']);
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token === '--') {
      const rest = tokens.slice(index + 1).filter(item => !item.startsWith('-'));
      if (rest.length !== 1) throw new Error('SSH 命令里只能包含一个主机。');
      host = rest[0];
      break;
    }
    if (token === '-p') {
      port = Number(tokens[++index]);
      continue;
    }
    if (token === '-l') {
      user = tokens[++index] || '';
      continue;
    }
    if (token === '-i') {
      identityFile = tokens[++index] || '';
      continue;
    }
    if (/^-p\d+$/.test(token)) { port = Number(token.slice(2)); continue; }
    if (/^-l.+/.test(token)) { user = token.slice(2); continue; }
    if (/^-i.+/.test(token)) { identityFile = token.slice(2); continue; }
    if (takesValue.has(token)) { index++; continue; }
    if (token.startsWith('-')) continue;
    if (host) throw new Error('SSH 命令里只能包含一个主机。');
    host = token;
  }
  if (!host) throw new Error('SSH 命令里缺少主机。');
  const at = host.lastIndexOf('@');
  if (at > 0) {
    user = host.slice(0, at);
    host = host.slice(at + 1);
  }
  if (identityFile.startsWith('~/')) identityFile = join(homedir(), identityFile.slice(2));
  const result = { kind: 'manual', host };
  if (user) result.user = user;
  if (Number.isInteger(port) && port !== 22) result.port = port;
  if (identityFile) result.identityFile = identityFile;
  return result;
}

// Hosts already configured in ~/.ssh/config are offered as suggestions, so the
// user never has to retype an alias that ssh already understands.
export async function readSshConfigHosts() {
  let text;
  try {
    text = await readFile(join(homedir(), '.ssh', 'config'), 'utf8');
  } catch {
    return [];
  }
  const blocks = [];
  let current = null;
  const finish = () => {
    if (current?.names.length) blocks.push(current);
    current = null;
  };
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const match = /^([A-Za-z][A-Za-z0-9]*)(?:\s*=\s*|\s+)(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const value = match[2].trim();
    if (key === 'host') {
      finish();
      current = { names: value.split(/\s+/).filter(Boolean), values: {} };
      continue;
    }
    if (current && !(key in current.values)) current.values[key] = value;
  }
  finish();
  const seen = new Set();
  const profiles = [];
  for (const block of blocks) {
    for (const name of block.names) {
      if (!remoteAliasPattern.test(name) || seen.has(name)) continue;
      seen.add(name);
      const port = Number(block.values.port);
      const hint = [
        block.values.user ? block.values.user + '@' : '',
        block.values.hostname || name,
        Number.isInteger(port) && port > 0 && port !== 22 ? ':' + port : '',
      ].join('');
      profiles.push({ id: 'config:' + name, name, kind: 'alias', alias: name, hint, source: 'config' });
    }
  }
  return profiles;
}

export function remoteLabel(remote) {
  if (remote.kind === 'manual') return (remote.user ? remote.user + '@' : '') + remote.host + (remote.port && remote.port !== 22 ? ':' + remote.port : '');
  return remote.alias;
}

export function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

export function sshArgs(remote, { tty = false } = {}) {
  const args = [
    tty ? '-tt' : '-T',
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ConnectTimeout=8',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
  ];
  if (remote.kind === 'manual') {
    if (remote.port && remote.port !== 22) args.push('-p', String(remote.port));
    if (remote.identityFile) args.push('-i', remote.identityFile);
  }
  args.push(remoteTarget(remote));
  return args;
}

export function sshExecutable() {
  if (process.platform === 'win32') {
    const candidate = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe');
    if (existsSync(candidate)) return candidate;
  }
  return 'ssh';
}

// A long-lived `ssh ... bash -s` channel per remote, like the connection that
// VS Code Remote keeps open. Commands are framed with a random marker, so
// browsing a remote tree costs one round trip instead of a new SSH handshake.
const channels = new Map();
const CHANNEL_IDLE_MS = 10 * 60_000;

function channelKey(remote) {
  return [remote.kind, remoteTarget(remote), remote.port || '', remote.identityFile || ''].join('\0');
}

function abortError() {
  const error = new Error('远程操作已取消。');
  error.name = 'AbortError';
  return error;
}

class RemoteChannel {
  constructor(remote) {
    this.remote = remote;
    this.key = channelKey(remote);
    this.child = null;
    this.pending = Buffer.alloc(0);
    this.active = null;
    this.queue = Promise.resolve();
    this.channelStderr = [];
    this.dead = false;
    this.spawnError = null;
    this.idleTimer = null;
    this.start();
  }

  start() {
    let child;
    try {
      child = spawn(sshExecutable(), [...sshArgs(this.remote), 'bash', '-s'], {
        windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      this.spawnError = error;
      return;
    }
    this.child = child;
    child.on('error', error => {
      this.spawnError = new Error(error.code === 'ENOENT'
        ? '未找到 ssh 命令，请先安装 OpenSSH。'
        : '无法启动 ssh：' + error.message);
      this.fail(this.spawnError);
    });
    child.stdout.on('data', chunk => this.onStdout(chunk));
    child.stderr.on('data', chunk => {
      // With per-command redirection this is the SSH process itself talking
      // (connection failures, permission problems), so keep it for errors.
      this.channelStderr.push(chunk);
      if (this.channelStderr.length > 64) this.channelStderr.shift();
    });
    child.on('close', code => {
      const text = Buffer.concat(this.channelStderr).toString('utf8').trim();
      this.fail(new Error(text || ('远程连接已关闭（退出码 ' + code + '）。')));
    });
    child.stdin.on('error', () => {});
  }

  fail(error) {
    if (this.dead) return;
    this.close();
    this.spawnError = this.spawnError || error;
    const active = this.active;
    this.active = null;
    if (active) active.handle(error);
  }

  close() {
    this.dead = true;
    clearTimeout(this.idleTimer);
    if (channels.get(this.key) === this) channels.delete(this.key);
    try { this.child?.stdin.end(); } catch {}
    try { this.child?.kill(); } catch {}
  }

  scheduleIdle() {
    clearTimeout(this.idleTimer);
    if (this.dead) return;
    this.idleTimer = setTimeout(() => this.close(), CHANNEL_IDLE_MS);
    this.idleTimer.unref?.();
  }

  frame(token, script) {
    const quote = shellQuote(this.remote.directory);
    return '__cc_err_file=$(mktemp 2>/dev/null || printf "/tmp/.cc-err-%s" "$$-$RANDOM")\n' +
      '(\n' +
      'export LANG=C LC_ALL=C\n' +
      'exec 2>"$__cc_err_file"\n' +
      'cd -- ' + quote + ' || { printf "远程目录不存在或无法进入。\\n" >&2; exit 90; }\n' +
      script + '\n' +
      ')\n' +
      '__cc_status=$?\n' +
      'if [ -s "$__cc_err_file" ]; then printf "\\036' + token + ':E\\036"; cat -- "$__cc_err_file"; printf "\\036\\n"; fi\n' +
      'rm -f -- "$__cc_err_file" 2>/dev/null\n' +
      'printf "\\036' + token + ':%d\\036\\n" "$__cc_status"\n';
  }

  run(script, options) {
    const task = () => this.exec(script, options);
    const result = this.queue.then(task, task);
    this.queue = result.catch(() => {});
    return result;
  }

  exec(script, { timeout = 20000, maxBuffer = 8_000_000, signal } = {}) {
    if (this.spawnError) return Promise.reject(this.spawnError);
    if (this.dead) return Promise.reject(new Error('远程连接已关闭。'));
    if (signal?.aborted) return Promise.reject(abortError());
    const token = randomBytes(8).toString('hex');
    clearTimeout(this.idleTimer);
    return new Promise((resolve, reject) => {
      const entry = {
        token, reject, timer: null, detach: null, settled: false, maxBuffer,
        handle: null,
      };
      entry.handle = (error, value) => {
        if (entry.settled) return;
        entry.settled = true;
        clearTimeout(entry.timer);
        entry.detach?.();
        if (this.active === entry) this.active = null;
        this.scheduleIdle();
        if (error) reject(error); else resolve(value);
      };
      entry.timer = setTimeout(() => {
        entry.handle(new Error('远程操作超时，请检查网络或远程主机。'));
        this.close();
      }, timeout);
      entry.timer.unref?.();
      if (signal) {
        const onAbort = () => {
          entry.handle(abortError());
          this.close();
        };
        signal.addEventListener('abort', onAbort, { once: true });
        entry.detach = () => signal.removeEventListener('abort', onAbort);
      }
      this.active = entry;
      this.pending = Buffer.alloc(0);
      this.channelStderr = [];
      this.child.stdin.write(this.frame(token, script), error => {
        if (error) {
          entry.handle(new Error('远程连接已断开。'));
          this.close();
        }
      });
    });
  }

  onStdout(chunk) {
    const entry = this.active;
    if (!entry) return;
    this.pending = Buffer.concat([this.pending, chunk]);
    if (this.pending.length > entry.maxBuffer + 65536) {
      entry.handle(new Error('远程返回的内容过大。'));
      this.close();
      return;
    }
    const marker = Buffer.from('\x1e' + entry.token + ':');
    const statusAt = this.pending.lastIndexOf(marker);
    if (statusAt < 0) return;
    const kindEnd = this.pending.indexOf(0x1e, statusAt + marker.length);
    if (kindEnd < 0) return;
    const kind = this.pending.subarray(statusAt + marker.length, kindEnd).toString('latin1');
    if (!/^\d+$/.test(kind)) return; // The stderr block came first; wait for the exit marker.
    let consumed = kindEnd + 1;
    if (this.pending[consumed] === 0x0a) consumed += 1;
    const code = Number(kind);
    let stdout = this.pending.subarray(0, statusAt);
    let stderr = Buffer.alloc(0);
    const errMarker = Buffer.from('\x1e' + entry.token + ':E\x1e');
    const errAt = stdout.lastIndexOf(errMarker);
    if (errAt >= 0) {
      const errEnd = stdout.indexOf(0x1e, errAt + errMarker.length);
      if (errEnd >= 0) {
        stderr = stdout.subarray(errAt + errMarker.length, errEnd);
        stdout = stdout.subarray(0, errAt);
      }
    }
    this.pending = this.pending.subarray(consumed);
    if (code !== 0) {
      const message = stderr.toString('utf8').trim() || ('远程命令执行失败（退出码 ' + code + '）。');
      const failure = new Error(message);
      failure.code = code;
      failure.stdout = stdout;
      failure.stderr = stderr.toString('utf8').trim();
      entry.handle(failure);
      return;
    }
    entry.handle(null, { stdout, stderr: stderr.toString('utf8').trim(), code });
  }
}

function channelFor(remote) {
  const key = channelKey(remote);
  const existing = channels.get(key);
  if (existing && !existing.dead) return existing;
  const channel = new RemoteChannel(remote);
  channels.set(key, channel);
  return channel;
}

export function closeRemoteChannels() {
  for (const channel of [...channels.values()]) channel.close();
  channels.clear();
}

// Runs a POSIX shell script over SSH from the bound directory. The script is piped on stdin,
// so it never has to be quoted into the ssh command line.
export function runRemote(remote, script, options = {}) {
  return channelFor(remote).run(script, options);
}

export async function testRemote(value) {
  const remote = normalizeRemote(value);
  const { stdout } = await runRemote(remote, 'printf "OK\\n"; pwd -P', { timeout: 15000 });
  const [first, ...rest] = stdout.toString('utf8').trim().split(/\r?\n/);
  if (first !== 'OK') throw new Error('远程主机没有按预期返回结果。');
  return { remote, label: remoteLabel(remote), directory: rest.join('\n') || remote.directory };
}

// ---------- 远程文件系统：全部经由 ssh 上的 bash 完成 ----------
// The project path is validated by the caller (relative, no "..", no ".git").
// It is still shell-quoted here so a hostile name cannot change the script.
function enterScript(path) {
  return path ? 'cd -- ' + shellQuote(path) + ' || { printf "远程子目录不存在或无法进入。\\n" >&2; exit 90; }\n' : '';
}

const hardlinkScript = 'n=$(stat -c %h -- "$f" 2>/dev/null || stat -f %l -- "$f" 2>/dev/null || echo 1)\n';

export async function listRemote(remote, path) {
  const script = enterScript(path) +
    'printf "ROOT\\t%s\\0" "$PWD"\n' +
    'shopt -s nullglob dotglob\n' +
    'i=0\n' +
    'for f in ./*; do\n' +
    '  if [ -L "$f" ]; then continue; fi\n' +
    '  if [ -d "$f" ]; then t=d; elif [ -f "$f" ]; then t=f; else continue; fi\n' +
    '  i=$((i+1))\n' +
    '  if [ "$i" -gt 2001 ]; then printf "TRUNC\\0"; break; fi\n' +
    '  printf "%s\\t%s\\0" "$t" "${f#./}"\n' +
    'done\n';
  const { stdout } = await runRemote(remote, script, { timeout: 20000 });
  const parts = stdout.toString('utf8').split('\0').filter(Boolean);
  let root = '';
  const entries = [];
  for (const part of parts) {
    const tab = part.indexOf('\t');
    const kind = tab < 0 ? part : part.slice(0, tab);
    const value = tab < 0 ? '' : part.slice(tab + 1);
    if (kind === 'ROOT') root = value;
    else if (kind === 'TRUNC') continue;
    else if (kind === 'd' || kind === 'f') entries.push({ name: value, dir: kind === 'd' });
  }
  return { root, entries: entries.slice(0, 2000), truncated: entries.length > 2000 };
}

export async function readRemote(remote, path, limit) {
  const script = 'f=' + shellQuote(path) + '\n' +
    'if [ -L "$f" ]; then printf "文件是符号链接，已拒绝读取。\\n" >&2; exit 91; fi\n' +
    'if [ ! -e "$f" ]; then printf "文件不存在。\\n" >&2; exit 92; fi\n' +
    'if [ ! -f "$f" ]; then printf "这不是普通文件。\\n" >&2; exit 92; fi\n' +
    hardlinkScript +
    '[ "$n" = 1 ] || { printf "文件存在硬链接，已拒绝读取。\\n" >&2; exit 94; }\n' +
    'size=$(wc -c < "$f")\n' +
    'printf "SIZE\\t%s\\n" "$size"\n' +
    '[ "$size" -le ' + Number(limit) + ' ] || { printf "TOOBIG\\n" >&2; exit 93; }\n' +
    'printf "DATA\\n"\n' +
    'base64 < "$f"\n';
  const { stdout } = await runRemote(remote, script, { timeout: 30000, maxBuffer: Math.max(8_000_000, Number(limit) * 2) });
  const text = stdout.toString('latin1');
  const sizeEnd = text.indexOf('\n');
  if (sizeEnd < 0) throw new Error('远程主机返回的文件内容无效。');
  const sizeLine = text.slice(0, sizeEnd);
  if (!sizeLine.startsWith('SIZE\t')) throw new Error('远程主机返回的文件内容无效。');
  const size = Number(sizeLine.slice(5));
  const dataStart = text.indexOf('DATA\n', sizeEnd + 1);
  if (dataStart < 0) throw new Error('远程主机返回的文件内容无效。');
  const base64 = text.slice(dataStart + 5).replace(/\s+/g, '');
  return { size, buffer: Buffer.from(base64, 'base64') };
}

export async function hashRemote(remote, path) {
  const script = 'f=' + shellQuote(path) + '\n' +
    'if [ -L "$f" ]; then printf "LINK\\n" >&2; exit 91; fi\n' +
    'if [ ! -e "$f" ]; then printf "MISSING\\n"; exit 0; fi\n' +
    'if [ ! -f "$f" ]; then printf "NOTFILE\\n" >&2; exit 92; fi\n' +
    hardlinkScript +
    '[ "$n" = 1 ] || { printf "HARDLINK\\n" >&2; exit 94; }\n' +
    'if command -v sha256sum >/dev/null 2>&1; then h=$(sha256sum -- "$f" | cut -d" " -f1)\n' +
    'elif command -v shasum >/dev/null 2>&1; then h=$(shasum -a 256 -- "$f" | cut -d" " -f1)\n' +
    'else printf "远程主机缺少 sha256sum。\\n" >&2; exit 95; fi\n' +
    'printf "HASH\\t%s\\n" "$h"\n';
  const { stdout } = await runRemote(remote, script, { timeout: 30000 });
  const value = stdout.toString('utf8').trim();
  if (value === 'MISSING') return { exists: false, hash: null };
  if (!value.startsWith('HASH\t')) throw new Error('远程主机没有返回文件校验值。');
  return { exists: true, hash: value.slice(5) };
}

// Creating, deleting and renaming stay inside the bound directory. Paths are validated
// by the caller (relative, no "..", no ".git"); every value is shell-quoted here too.
export async function createRemoteFile(remote, path) {
  const script = 'f=' + shellQuote(path) + '\n' +
    'p=$(dirname -- "$f")\n' +
    '[ -d "$p" ] || { printf "上级文件夹不存在。\\n" >&2; exit 97; }\n' +
    'if [ -e "$f" ] || [ -L "$f" ]; then printf "已存在同名文件或文件夹。\\n" >&2; exit 96; fi\n' +
    '(set -C; : > "$f") || { printf "创建文件失败。\\n" >&2; exit 98; }\n' +
    'printf "OK\\n"\n';
  await runRemote(remote, script);
}

export async function createRemoteDir(remote, path) {
  const script = 'f=' + shellQuote(path) + '\n' +
    'p=$(dirname -- "$f")\n' +
    '[ -d "$p" ] || { printf "上级文件夹不存在。\\n" >&2; exit 97; }\n' +
    'if [ -e "$f" ] || [ -L "$f" ]; then printf "已存在同名文件或文件夹。\\n" >&2; exit 96; fi\n' +
    'mkdir -- "$f" || { printf "创建文件夹失败。\\n" >&2; exit 98; }\n' +
    'printf "OK\\n"\n';
  await runRemote(remote, script);
}

export async function removeRemotePath(remote, path) {
  const script = 'f=' + shellQuote(path) + '\n' +
    'if [ -L "$f" ]; then printf "无法删除符号链接。\\n" >&2; exit 94; fi\n' +
    'if [ ! -e "$f" ]; then printf "文件或文件夹不存在。\\n" >&2; exit 92; fi\n' +
    'rm -rf -- "$f" || { printf "删除失败。\\n" >&2; exit 98; }\n' +
    'printf "OK\\n"\n';
  await runRemote(remote, script);
}

export async function renameRemotePath(remote, from, to) {
  const script = 'src=' + shellQuote(from) + '\n' +
    'dst=' + shellQuote(to) + '\n' +
    'if [ -L "$src" ]; then printf "无法重命名符号链接。\\n" >&2; exit 94; fi\n' +
    '[ -e "$src" ] || { printf "文件或文件夹不存在。\\n" >&2; exit 92; }\n' +
    'if [ -e "$dst" ] || [ -L "$dst" ]; then printf "已存在同名文件或文件夹。\\n" >&2; exit 96; fi\n' +
    'dp=$(dirname -- "$dst")\n' +
    '[ -d "$dp" ] || { printf "上级文件夹不存在。\\n" >&2; exit 97; }\n' +
    'case "$dst" in "$src"/*) printf "不能移动到自己的子目录。\\n" >&2; exit 99;; esac\n' +
    'mv -- "$src" "$dst" || { printf "重命名失败。\\n" >&2; exit 98; }\n' +
    'printf "OK\\n"\n';
  await runRemote(remote, script);
}

export async function writeRemote(remote, path, buffer) {
  const data = buffer.toString('base64');
  const script = 'f=' + shellQuote(path) + '\n' +
    'd=$(dirname -- "$f")\n' +
    '[ -d "$d" ] || { printf "目标文件夹不存在。\\n" >&2; exit 97; }\n' +
    'if [ -e "$f" ] || [ -L "$f" ]; then\n' +
    '  if [ -L "$f" ]; then printf "文件是符号链接，已拒绝写入。\\n" >&2; exit 91; fi\n' +
    '  [ -f "$f" ] || { printf "这不是普通文件。\\n" >&2; exit 92; }\n' +
    hardlinkScript +
    '  [ "$n" = 1 ] || { printf "文件存在硬链接，已拒绝写入。\\n" >&2; exit 94; }\n' +
    '  mode=$(stat -c %a -- "$f" 2>/dev/null || stat -f %Lp -- "$f" 2>/dev/null || true)\n' +
    'fi\n' +
    'tmp="$f.cc-' + randomSuffix() + '.tmp"\n' +
    'trap \'rm -f -- "$tmp"\' EXIT\n' +
    'if printf aGk= | base64 -d >/dev/null 2>&1; then b64="base64 -d"\n' +
    'elif printf aGk= | base64 -D >/dev/null 2>&1; then b64="base64 -D"\n' +
    'else b64="openssl base64 -d"; fi\n' +
    'printf "%s" "' + data + '" | $b64 > "$tmp" || { printf "写入临时文件失败。\\n" >&2; exit 98; }\n' +
    (data ? '[ -s "$tmp" ] || { printf "base64 解码失败。\\n" >&2; exit 98; }\n' : '') +
    '[ -n "${mode:-}" ] && chmod "$mode" "$tmp"\n' +
    'mv -f -- "$tmp" "$f" || { printf "替换文件失败。\\n" >&2; exit 98; }\n' +
    'trap - EXIT\n' +
    'printf "OK\\n"\n';
  await runRemote(remote, script, { timeout: 60000, maxBuffer: 1_000_000 });
  return { saved: true };
}

function randomSuffix() {
  return Math.random().toString(16).slice(2, 10);
}

export async function gitRemoteStatus(remote) {
  const script = 'root=$(git rev-parse --show-toplevel 2>/dev/null) || { printf "当前项目没有可用的 Git 仓库，请确认远程主机已安装 Git。\\n" >&2; exit 96; }\n' +
    'printf "ROOT\\t%s\\n" "$root"\n' +
    'git -C "$root" --no-optional-locks --literal-pathspecs -c core.fsmonitor=false status --porcelain=v1 -z --untracked-files=all --no-renames\n';
  const { stdout } = await runRemote(remote, script, { timeout: 30000, maxBuffer: 8_000_000 });
  const newline = stdout.indexOf(10);
  if (newline < 0) throw new Error('远程 Git 没有返回仓库路径。');
  const root = stdout.subarray(0, newline).toString('utf8');
  if (!root.startsWith('ROOT\t')) throw new Error('远程 Git 没有返回仓库路径。');
  const files = stdout.subarray(newline + 1).toString('utf8').split('\0').filter(Boolean)
    .map(entry => ({ name: entry.slice(3), status: entry.slice(0, 2) }));
  return { root: root.slice(5), files };
}

export async function gitRemoteDiff(remote, file, kind) {
  const base = 'git --no-optional-locks --literal-pathspecs -c core.fsmonitor=false diff --no-ext-diff --no-textconv --no-color';
  const target = shellQuote(file);
  const command = kind === 'untracked'
    ? base + ' --no-index -- /dev/null ' + target + ' || code=$?\n' +
      '[ "${code:-0}" -le 1 ] || exit "${code:-1}"\n'
    : base + ' ' + (kind === 'staged' ? '--cached ' : '') + '-- ' + target + '\n';
  const script = 'root=$(git rev-parse --show-toplevel 2>/dev/null) || { printf "当前项目没有可用的 Git 仓库。\\n" >&2; exit 96; }\n' +
    'cd -- "$root" || exit 90\n' + command;
  const { stdout } = await runRemote(remote, script, { timeout: 30000, maxBuffer: 4_000_000 });
  return stdout;
}