import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import pty from './vendor/node-pty/lib/index.js';
import { sshArgs, sshExecutable, shellQuote } from './remote.mjs';

// A real pseudo-terminal: the shell (or an interactive `ssh -tt` session) owns the
// screen, so prompts, colors, line editing, Ctrl+C, full-screen programs and remote
// shell sessions all behave as they do in a desktop terminal. The page renders the
// raw ANSI stream with xterm.js and sends keystrokes back verbatim.
const maxOutput = 1_200_000;
const keepOutput = 1_000_000;

function token() {
  return randomBytes(8).toString('hex');
}

function clamp(value, min, max, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.round(Math.max(min, Math.min(max, number))) : fallback;
}

function cleanEnv(extra) {
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (typeof value === 'string') env[name] = value;
  }
  return { ...env, TERM: 'xterm-256color', COLORTERM: 'truecolor', ...extra };
}

function killProcess(term, force) {
  const child = term.pty;
  if (!child) return;
  if (force && process.platform === 'win32') {
    const pid = child.pid;
    if (pid) spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => {});
  }
  try { child.kill(); } catch {}
  // With conpty.dll, node-pty disposes its conout worker only after one more
  // data event. A shell that already exited never sends any, so dispose it now;
  // otherwise the worker thread keeps the event loop alive after closeAll().
  const agent = child._agent;
  try { agent?._conoutSocketWorker?.dispose(); } catch {}
  try { agent?._outSocket?.destroy(); } catch {}
}

export function createTerminals() {
  const terminals = new Map();

  function notify(term) {
    term.version += 1;
    for (const wake of term.waiters.splice(0)) wake();
  }

  function push(term, text) {
    if (!text) return;
    term.output += text;
    if (term.output.length > maxOutput) {
      const drop = term.output.length - keepOutput;
      term.output = term.output.slice(drop);
      term.start += drop;
    }
    notify(term);
  }

  function finish(term, exitCode, signal) {
    if (term.closed || term.destroyed) return;
    term.alive = false;
    term.closed = true;
    term.exitCode = Number.isFinite(Number(exitCode)) ? Number(exitCode) : null;
    term.signal = signal || '';
    // Let the last shell output (including the prompt) settle before the notice.
    setTimeout(() => {
      push(term, '\r\n\x1b[90m[进程已退出' + (term.exitCode === null ? '' : '，退出码 ' + term.exitCode) + ']\x1b[0m\r\n');
      notify(term);
    }, 30);
  }

  function attach(term, child) {
    term.pty = child;
    term.alive = true;
    child.onData(data => push(term, data));
    child.onExit(({ exitCode, signal }) => finish(term, exitCode, signal));
  }

  function startLocal(term) {
    const windows = process.platform === 'win32';
    const file = windows ? 'powershell.exe' : (process.env.SHELL || '/bin/bash');
    const args = windows ? ['-NoLogo'] : ['-l'];
    const child = pty.spawn(file, args, {
      name: 'xterm-256color',
      cols: term.cols,
      rows: term.rows,
      cwd: term.cwd,
      env: cleanEnv({}),
      // Prefer the bundled conpty.dll; the legacy conhost path forks a helper that
      // prints AttachConsole errors on Node 24 when the shell has already exited.
      ...(windows ? { useConptyDll: true } : {}),
    });
    attach(term, child);
    term.title = windows ? 'PowerShell' : file.split('/').at(-1);
  }

  function startRemote(term) {
    const remote = term.remote;
    const command = 'cd -- ' + shellQuote(remote.directory) + ' && exec "${SHELL:-/bin/bash}" -l';
    const child = pty.spawn(sshExecutable(), [...sshArgs(remote, { tty: true }), command], {
      name: 'xterm-256color',
      cols: term.cols,
      rows: term.rows,
      cwd: process.env.USERPROFILE || process.env.HOME || undefined,
      env: cleanEnv({}),
      ...(process.platform === 'win32' ? { useConptyDll: true } : {}),
    });
    attach(term, child);
  }

  function open({ root, remote, cwd, cols, rows, title }) {
    const id = token();
    const width = clamp(cols, 20, 500, 100);
    const height = clamp(rows, 8, 200, 24);
    const directory = root === 'remote' ? remote?.directory : cwd;
    if (!directory) throw new Error('终端目录无效。');
    const term = {
      id, root, remote, title: title || '', output: '', start: 0,
      version: 0, waiters: [], alive: false, closed: false, exitCode: null, signal: '',
      cwd: directory, cols: width, rows: height,
    };
    terminals.set(id, term);
    try {
      if (root === 'remote') startRemote(term);
      else startLocal(term);
    } catch (error) {
      terminals.delete(id);
      throw new Error('无法启动终端：' + (error.code === 'ENOENT' ? '找不到 shell 或 ssh 命令' : error.message));
    }
    return {
      id,
      root,
      title: term.title || (root === 'remote' ? '远程' : '终端'),
      label: root === 'remote' ? remote.directory : cwd,
      cwd: term.cwd,
      cols: term.cols,
      rows: term.rows,
    };
  }

  function get(id) {
    const term = terminals.get(id);
    if (!term) throw new Error('终端已关闭，请重新打开。');
    return term;
  }

  function input(id, data) {
    const term = get(id);
    if (typeof data !== 'string') throw new Error('终端输入无效。');
    if (!term.alive || term.closed) throw new Error('终端进程已结束，请重新打开。');
    term.pty.write(data);
    return { written: data.length };
  }

  function run(id, command) {
    if (typeof command !== 'string' || !command.trim()) throw new Error('请输入命令。');
    return input(id, command + '\r');
  }

  function resize(id, cols, rows) {
    const term = get(id);
    const width = clamp(cols, 20, 500, term.cols);
    const height = clamp(rows, 8, 200, term.rows);
    if (width === term.cols && height === term.rows) return { cols: width, rows: height };
    term.cols = width;
    term.rows = height;
    if (term.alive && !term.closed) {
      try { term.pty.resize(width, height); } catch {}
    }
    return { cols: width, rows: height };
  }

  async function poll(id, offset, wait) {
    const term = get(id);
    const position = Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0;
    const snapshot = () => {
      const from = Math.max(position, term.start);
      return {
        data: term.output.slice(from - term.start),
        offset: term.start + term.output.length,
        start: term.start,
        cwd: term.cwd,
        running: term.alive && !term.closed,
        title: term.title,
        cols: term.cols,
        rows: term.rows,
        ...(from > position ? { truncated: true } : {}),
        ...(term.closed ? { closed: true, exitCode: term.exitCode, signal: term.signal } : {}),
      };
    };
    if (term.start + term.output.length > position || term.closed) return snapshot();
    const timeout = Math.min(Math.max(Number(wait) || 25000, 1000), 25000);
    await new Promise(resolve => {
      let done = false;
      const wake = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(wake, timeout);
      term.waiters.push(wake);
    });
    return snapshot();
  }

  function interrupt(id) {
    const term = get(id);
    if (term.alive && !term.closed) term.pty.write('\x03');
    return { interrupted: term.alive && !term.closed };
  }

  function destroy(term) {
    // A terminal that already reported its exit needs no taskkill, but its
    // ConPTY agent still owns worker sockets, so always release the PTY. The
    // `destroyed` flag keeps a late onExit from pushing another notice.
    const running = term.alive && !term.closed;
    term.destroyed = true;
    term.closed = true;
    term.alive = false;
    killProcess(term, running);
    for (const wake of term.waiters.splice(0)) wake();
  }

  function close(id) {
    const term = terminals.get(id);
    if (!term) return { closed: false };
    terminals.delete(id);
    destroy(term);
    return { closed: true };
  }

  function closeAll() {
    for (const term of terminals.values()) destroy(term);
    terminals.clear();
  }

  return { open, input, run, resize, poll, interrupt, close, closeAll };
}