import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { once } from 'node:events';
import { access, link, lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const resourceUri = 'ui://claude-code/chat-v6.html';
const previousResourceUris = ['ui://claude-code/chat.html', 'ui://claude-code/chat-v2.html', 'ui://claude-code/chat-v3.html', 'ui://claude-code/chat-v4.html', 'ui://claude-code/chat-v5.html'];
const mimeType = 'text/html;profile=mcp-app';
const directory = join(process.env.LOCALAPPDATA || homedir(), 'ClaudeCodeSidebar', 'sessions');
const projectsFile = join(directory, '..', 'projects.json');
const namesFile = join(directory, '..', 'project-names.json');
const layoutFile = join(directory, '..', 'project-layout.json');
const uploads = join(directory, '..', 'uploads');
const modes = ['manual', 'plan', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions'];
const imageTypes = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const models = ['', 'sonnet', 'opus', 'haiku'];
const efforts = ['', 'low', 'medium', 'high', 'xhigh', 'max'];
const runs = new Map();
const procs = new Map();
const sessionWrites = new Map();
const settingsChanges = new Set();
const rewindingProjects = new Set();
const fileEditTools = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const sdkCheckpointEnvironment = () => ({ ...process.env, CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING: 'true' });
const exec = promisify(execFile);
const initInfo = new Map();
const fileCache = new Map();
const icons = [{
  src: 'data:image/png;base64,' + await readFile(new URL('./assets/claude-code.png', import.meta.url), 'base64'),
  mimeType: 'image/png',
  sizes: ['64x64'],
}];
const tools = [
  {
    name: 'open_claude_code',
    title: 'Claude Code',
    description: 'Open the local Claude Code chat workspace.',
    icons,
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { resourceUri }, 'openai/ui': { entrypoints: [{ type: 'global' }] } },
  },
  ...[
    ['list_sessions', {}],
    ['set_project_collapsed', { project: { type: 'string' }, collapsed: { type: 'boolean' } }],
    ['list_native_sessions', { query: { type: 'string' } }],
    ['import_native_session', { id: { type: 'string' } }],
    ['read_interface', {}],
    ['read_tool_image', { id: { type: 'string' }, image: { type: 'string' } }],
    ['mark_session_read', { id: { type: 'string' }, completedAt: { type: 'number' } }],
    ['rewind_last_turn', { id: { type: 'string' }, checkpoint: { type: 'string' }, confirm: { type: 'boolean' } }],
    ['read_session', { id: { type: 'string' } }],
    ['send_message', { id: { type: 'string' }, project: { type: 'string' }, message: { type: 'string' }, images: { type: 'array' }, files: { type: 'array' }, mode: { type: 'string' }, model: { type: 'string' }, effort: { type: 'string' } }],
    ['set_session_option', { id: { type: 'string' }, option: { enum: ['mode', 'model', 'effort'] }, value: { type: 'string' } }],
    ['answer_permission', { id: { type: 'string' }, request: { type: 'string' }, allow: { type: 'boolean' }, always: { type: 'boolean' }, answers: { type: 'object' } }],
    ['add_project', { project: { type: 'string' } }],
    ['remove_project', { project: { type: 'string' } }],
    ['pick_folder', {}],
    ['open_folder', { project: { type: 'string' } }],
    ['rename_project', { project: { type: 'string' }, name: { type: 'string' } }],
    ['poll_events', { id: { type: 'string' }, version: { type: 'number' } }],
    ['stop_message', { id: { type: 'string' } }],
    ['delete_session', { id: { type: 'string' } }],
    ['rename_session', { id: { type: 'string' }, title: { type: 'string' } }],
    ['list_files', { project: { type: 'string' }, query: { type: 'string' } }],
    ['list_commands', { project: { type: 'string' } }],
    ['project_info', { project: { type: 'string' } }],
  ].map(([name, properties]) => ({
    name,
    inputSchema: { type: 'object', properties },
    _meta: { ui: { visibility: ['app'] } },
  })),
];

async function loadSession(id) {
  if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/i.test(id)) throw new Error('无效的会话 ID。');
  return JSON.parse(await readFile(join(directory, id + '.json'), 'utf8'));
}

async function saveSession(session) {
  const target = join(directory, session.id + '.json');
  const data = JSON.stringify(session);
  const write = (sessionWrites.get(session.id) || Promise.resolve()).catch(() => {}).then(async () => {
    await mkdir(directory, { recursive: true });
    const temporary = target + '.' + randomUUID() + '.tmp';
    await writeFile(temporary, data, 'utf8');
    await rename(temporary, target);
  });
  sessionWrites.set(session.id, write);
  try {
    await write;
  } finally {
    if (sessionWrites.get(session.id) === write) sessionWrites.delete(session.id);
  }
}

async function allSessions() {
  await mkdir(directory, { recursive: true });
  const names = await readdir(directory);
  return (await Promise.all(names.filter(name => name.endsWith('.json')).map(name => loadSession(name.slice(0, -5)).catch(() => null)))).filter(Boolean);
}

const nativeIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

async function nativeSessionFiles() {
  const root = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects');
  const projects = await readdir(root, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const files = await Promise.all(projects.filter(entry => entry.isDirectory()).map(async entry => {
    const folder = join(root, entry.name);
    const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
    return Promise.all(entries.filter(item => item.isFile() && item.name.endsWith('.jsonl') &&
      nativeIdPattern.test(basename(item.name, '.jsonl'))).map(async item => {
      const path = join(folder, item.name);
      const info = await stat(path).catch(() => null);
      return info?.size ? { id: basename(item.name, '.jsonl'), path, updated: info.mtimeMs } : null;
    }));
  }));
  return files.flat().filter(Boolean).sort((a, b) => b.updated - a.updated);
}

async function readNativeChat(file, summary = false) {
  const input = createReadStream(file.path, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  const messages = [];
  let firstPrompt = '';
  let title = '';
  let project = '';
  try {
    for await (const line of lines) {
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (!entry || entry.isSidechain || entry.sessionId !== file.id) continue;
      if (entry.type === 'custom-title' && typeof entry.customTitle === 'string') title = entry.customTitle;
      if (entry.type !== 'user' && entry.type !== 'assistant') continue;
      if (entry.isMeta || entry.isVisibleInTranscriptOnly || entry.toolUseResult || entry.message?.role !== entry.type) continue;
      const content = entry.message.content;
      const text = (typeof content === 'string' ? content : Array.isArray(content)
        ? content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n\n') : '').trim();
      if (!text || /^<(?:local-command-|command-name>|system-reminder>)/.test(text)) continue;
      if (!project && typeof entry.cwd === 'string' && isAbsolute(entry.cwd)) project = entry.cwd;
      if (entry.type === 'user' && !firstPrompt) firstPrompt = text.replace(/\s+/g, ' ').slice(0, 80);
      if (summary && firstPrompt && project) break;
      if (!summary) messages.push({ role: entry.type, text });
    }
  } finally {
    lines.close();
    input.destroy();
  }
  return firstPrompt && project ? { id: file.id, title: title.trim().slice(0, 80) || firstPrompt, project, updated: file.updated, messages } : null;
}

async function listNativeSessions(query) {
  const installed = new Set(await readdir(directory).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  }));
  const term = typeof query === 'string' ? query.trim().toLowerCase().slice(0, 200) : '';
  const sessions = [];
  const seen = new Set();
  for (const file of await nativeSessionFiles()) {
    if (installed.has(file.id + '.json') || seen.has(file.id)) continue;
    seen.add(file.id);
    const chat = await readNativeChat(file, true).catch(() => null);
    if (!chat || ![chat.title, chat.project, chat.id].some(value => value.toLowerCase().includes(term))) continue;
    if (sessions.length === 80) return { sessions, hasMore: true };
    const { messages, ...entry } = chat;
    sessions.push(entry);
  }
  return { sessions, hasMore: false };
}

async function importNativeSession(id) {
  if (typeof id !== 'string' || !nativeIdPattern.test(id)) throw new Error('无效的会话 ID。');
  const existing = await loadSession(id).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (existing) return { id, imported: false };
  const file = (await nativeSessionFiles()).find(entry => entry.id === id);
  if (!file) throw new Error('找不到这条本机 Claude Code 会话。');
  const chat = await readNativeChat(file);
  if (!chat?.messages.length) throw new Error('这条会话没有可导入的对话。');
  chat.project = await resolveProject(chat.project);
  chat.started = true;
  await mkdir(directory, { recursive: true });
  const target = join(directory, id + '.json');
  const temporary = target + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, JSON.stringify(chat), 'utf8');
  try {
    await link(temporary, target);
    return { id, imported: true };
  } catch (error) {
    if (error.code === 'EEXIST') return { id, imported: false };
    throw error;
  } finally {
    await unlink(temporary);
  }
}

async function readProjects() {
  try { return JSON.parse(await readFile(projectsFile, 'utf8')); } catch { return []; }
}

async function writeProjects(list) {
  await mkdir(directory, { recursive: true });
  await writeFile(projectsFile, JSON.stringify(list), 'utf8');
}

async function readNames() {
  try { return JSON.parse(await readFile(namesFile, 'utf8')); } catch { return {}; }
}

async function readCollapsedProjects() {
  try {
    const value = JSON.parse(await readFile(layoutFile, 'utf8'));
    return Array.isArray(value) ? value.filter(project => typeof project === 'string') : [];
  } catch {
    return [];
  }
}

let layoutWrite = Promise.resolve();
function setProjectCollapsed(project, collapsed) {
  if (typeof project !== 'string' || !isAbsolute(project) || typeof collapsed !== 'boolean') throw new Error('无效的项目折叠状态。');
  const update = layoutWrite.then(async () => {
    const projects = new Set(await readCollapsedProjects());
    if (collapsed) projects.add(project);
    else projects.delete(project);
    await mkdir(directory, { recursive: true });
    const temporary = layoutFile + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temporary, JSON.stringify([...projects]), 'utf8');
      await rename(temporary, layoutFile);
    } finally {
      await unlink(temporary).catch(() => {});
    }
  });
  layoutWrite = update.catch(() => {});
  return update;
}

// 在本机弹出系统的文件夹选择器；取消返回空，不支持的平台抛错，页面会退回到手动输入。
let picking = null;
function pickFolder() {
  picking ??= new Promise((resolve, reject) => {
    let command, args;
    if (process.platform === 'win32') {
      command = 'powershell.exe';
      args = ['-NoProfile', '-STA', '-NonInteractive', '-File', fileURLToPath(new URL('./Pick-ProjectFolder.ps1', import.meta.url)), '-Title', '选择项目文件夹'];
    } else if (process.platform === 'darwin') {
      command = '/usr/bin/osascript';
      args = ['-e', 'POSIX path of (choose folder with prompt "选择项目文件夹")'];
    } else {
      command = 'zenity';
      args = ['--file-selection', '--directory', '--title=选择项目文件夹'];
    }
    const child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let errors = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { errors = (errors + chunk).slice(-500); });
    child.on('error', () => reject(new Error('无法打开文件夹选择器。')));
    const timer = setTimeout(() => child.kill(), 600_000);
    timer.unref();
    child.on('close', code => {
      clearTimeout(timer);
      const cancelled = process.platform === 'darwin' ? errors.includes('(-128)') : process.platform !== 'win32' && code === 1;
      if (cancelled) resolve(null);
      else if (code === 0) resolve(out.trim() || null);
      else reject(new Error('无法打开文件夹选择器。'));
    });
  }).finally(() => { picking = null; });
  return picking;
}

function openFolder(root) {
  const [command, args] = process.platform === 'win32' ? ['explorer.exe', [root]] : process.platform === 'darwin' ? ['open', [root]] : ['xdg-open', [root]];
  const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: false });
  child.on('error', () => {});
  child.unref();
}

async function resolveProject(value) {
  const project = typeof value === 'string' ? value.trim() : '';
  if (!isAbsolute(project) || project.startsWith('\\\\')) throw new Error('请输入本机项目的绝对路径。');
  const resolved = await realpath(project).catch(() => null);
  if (!resolved || !(await stat(resolved)).isDirectory()) throw new Error('项目目录不存在。');
  return resolved;
}

const clip = (value, limit) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value) ?? '';
  return text.length > limit ? text.slice(0, limit) + '…' : text;
};

// ---------- 运行状态：版本号变化时唤醒长轮询 ----------
function bump(run) {
  run.version++;
  if (run.timer) return;
  run.timer = setTimeout(() => {
    run.timer = null;
    const waiting = [...run.waiters];
    run.waiters.clear();
    waiting.forEach(wake => wake());
  }, 30);
}

function waitChange(run, ms) {
  return new Promise(resolve => {
    const wake = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { run.waiters.delete(wake); resolve(); }, ms);
    run.waiters.add(wake);
  });
}

function pendingOf(run) {
  return [...run.requests].map(([id, request]) => {
    const input = request.input || {};
    const base = { id, toolUseId: request.tool_use_id, tool: request.display_name || request.tool_name, canAlways: Boolean(request.permission_suggestions?.length) };
    if (request.tool_name === 'AskUserQuestion') {
      return { ...base, kind: 'question', questions: (input.questions || []).slice(0, 4).map(q => ({
        header: clip(q.header || '', 40),
        question: clip(q.question || '', 400),
        multiSelect: Boolean(q.multiSelect),
        options: (q.options || []).slice(0, 8).map(o => ({ label: clip(o.label || '', 120), description: clip(o.description || '', 300) })),
      })) };
    }
    if (request.tool_name === 'ExitPlanMode') return { ...base, kind: 'plan', plan: clip(input.plan || '', 8000) };
    return {
      ...base,
      kind: 'tool',
      detail: clip(input.command ?? input.file_path ?? input.pattern ?? input.path ?? input.url ?? '', 300),
      input: clip(JSON.stringify(input, null, 2), 1500),
    };
  });
}

// 把 CLI 的 stream-json 事件整理成页面可直接渲染的条目。
function ingest(proc, event) {
  const run = proc.run;
  const session = run.session;
  if (event.type === 'system' && event.subtype === 'init') {
    session.started = true;
    session.resolved = event.model || session.resolved;
    initInfo.set(session.project, { skills: event.skills || [], mcp: event.mcp_servers || [], commands: event.slash_commands || [] });
    return;
  } else if (event.type === 'system' && event.subtype === 'status') {
    run.status = event.compact_result ? '' : (event.status === 'compacting' ? '正在压缩上下文…' : '');
  } else if (event.type === 'system' && event.subtype === 'compact_boundary') {
    const before = event.compact_metadata?.pre_tokens;
    run.items.push({ type: 'note', text: '已压缩上下文' + (before ? '（压缩前 ' + before + ' tokens）' : '') });
  } else if (event.type === 'stream_event') {
    const delta = event.event?.type === 'content_block_delta' ? event.event.delta : null;
    if (delta?.type !== 'text_delta') return;
    if (!run.streaming) {
      run.streaming = { type: 'text', text: '' };
      run.items.push(run.streaming);
    }
    run.streaming.text += delta.text;
  } else if (event.type === 'assistant') {
    const usage = event.message?.usage;
    if (usage && !event.parent_tool_use_id) run.context = (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);
    for (const block of event.message?.content || []) {
      if (block.type === 'text') {
        if (run.streaming) run.streaming.text = block.text;
        else if (block.text.trim()) run.items.push({ type: 'text', text: block.text });
        run.streaming = null;
      } else if (block.type === 'tool_use') {
        const input = block.input || {};
        const detail = block.name === 'AskUserQuestion' ? input.questions?.[0]?.question : input.command ?? input.file_path ?? input.pattern ?? input.path ?? input.url ?? input;
        run.streaming = null;
        const item = { type: 'tool', id: block.id, name: block.name, detail: clip(typeof detail === 'string' ? detail.split('\n')[0] : detail, 200) };
        if (!event.parent_tool_use_id && fileEditTools.has(block.name)) {
          const path = input.file_path ?? input.notebook_path;
          if (typeof path === 'string' && path) run.editPaths.set(block.id, path);
        }
        if (!['Write', 'Edit', 'MultiEdit', 'TodoWrite', 'AskUserQuestion'].includes(block.name)) item.input = clip(typeof (input.command ?? input.prompt) === 'string' ? (input.command ?? input.prompt) : JSON.stringify(input, null, 2), 4000);
        if (block.name === 'Write' && typeof input.content === 'string') item.content = clip(input.content, 20000);
        if (block.name === 'Edit' && typeof input.new_string === 'string') item.diff = { old: clip(input.old_string ?? '', 3000), new: clip(input.new_string, 3000) };
        if (block.name === 'MultiEdit' && Array.isArray(input.edits)) item.diff = { old: clip(input.edits.map(edit => edit.old_string ?? '').join('\n⋯\n'), 3000), new: clip(input.edits.map(edit => edit.new_string ?? '').join('\n⋯\n'), 3000) };
        if (block.name === 'TodoWrite' && Array.isArray(input.todos)) item.todos = input.todos.slice(0, 30).map(todo => ({ content: clip(todo.content || '', 200), status: todo.status }));
        run.items.push(item);
      }
    }
  } else if (event.type === 'user') {
    const content = Array.isArray(event.message?.content) ? event.message.content : [];
    if (!run.checkpoint && event.isReplay === true && !event.parent_tool_use_id &&
        typeof event.uuid === 'string' && !content.some(block => block.type === 'tool_result')) run.checkpoint = event.uuid;
    for (const block of content) {
      const tool = block.type === 'tool_result' && run.items.find(item => item.id === block.tool_use_id);
      if (!tool) continue;
      const parts = Array.isArray(block.content) ? block.content.filter(part => part.type === 'text').map(part => part.text ?? '').join('\n') : block.content;
      tool.result = clip(parts ?? '', 20000);
      tool.isError = Boolean(block.is_error);
      if (!tool.isError && run.editPaths.has(tool.id)) run.editedFiles.add(run.editPaths.get(tool.id));
      if (!tool.isError && (tool.content !== undefined || tool.diff)) tool.hideResult = true;
      const images = Array.isArray(block.content) ? block.content.filter(part => part.type === 'image') : [];
      if (!tool.isError && images.length && tool.imageCount === undefined) {
        tool.imageCount = images.length;
        run.previewWrites ??= [];
        const write = saveToolImages(run, images).then(previews => {
          tool.images = previews;
          if (!run.done) bump(run);
        });
        run.previewWrites.push(write);
      }
    }
  } else if (event.type === 'control_request' && event.request?.subtype === 'can_use_tool') {
    run.requests.set(event.request_id, event.request);
  } else if (event.type === 'control_cancel_request') {
    run.requests.delete(event.request_id);
  } else if (event.type === 'result') {
    run.final = typeof event.result === 'string' ? event.result : null;
    run.failed = Boolean(event.is_error);
    run.cost = event.total_cost_usd;
    run.duration = event.duration_ms;
    run.window = Object.values(event.modelUsage || {})[0]?.contextWindow;
    proc.run = null;
    void finishRun(run, 0);
    return;
  } else {
    return;
  }
  bump(run);
}

async function notifyReplyComplete(session) {
  if (!['darwin', 'win32'].includes(process.platform)) return;
  const names = await readNames();
  const clean = (value, limit) => Array.from(String(value || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()).slice(0, limit).join('');
  const title = clean(session.title, 80) || 'Claude Code 会话';
  const project = clean(names?.[session.project] || basename(session.project), 48);
  const body = project ? project + ' · 回复已完成' : '回复已完成';
  const destination = '/?' + new URLSearchParams({ session: session.id }).toString();
  const link = 'codex://plugins/claude-code-sidebar@ai-agent-local/app/open_claude_code?path=' + encodeURIComponent(destination);
  let executable;
  let args;
  if (process.platform === 'darwin') {
    const candidates = [process.env.CC_SIDEBAR_TERMINAL_NOTIFIER, '/opt/homebrew/bin/terminal-notifier', '/usr/local/bin/terminal-notifier'];
    for (const candidate of candidates) {
      if (!candidate || !isAbsolute(candidate)) continue;
      if (await access(candidate, constants.X_OK).then(() => true, () => false)) {
        executable = candidate;
        break;
      }
    }
    if (executable) args = ['-title', 'Claude Code · ' + title, '-message', body, '-open', link];
    else {
      executable = '/usr/bin/osascript';
      args = ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', 'Claude Code · ' + title, body];
    }
  } else if (process.platform === 'win32' && process.env.SystemRoot) {
    executable = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    args = ['-NoProfile', '-NonInteractive', '-File', fileURLToPath(new URL('./Show-ReplyNotification.ps1', import.meta.url))];
  } else {
    return;
  }
  const worker = spawn(executable, args, {
    windowsHide: true,
    stdio: 'ignore',
    env: { ...process.env, CC_NOTIFICATION_TITLE: title, CC_NOTIFICATION_BODY: body, CC_NOTIFICATION_LINK: link },
  });
  worker.on('error', () => {});
  worker.unref();
}

async function saveToolImages(run, images) {
  const folder = join(uploads, run.session.id, 'tool-images');
  const previews = [];
  for (const { source } of images.slice(0, 5)) {
    if (source?.type !== 'base64' || !imageTypes.includes(source.media_type) ||
        typeof source.data !== 'string' || !source.data || source.data.length > 8_000_000 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(source.data)) continue;
    const data = Buffer.from(source.data, 'base64');
    if ((run.previewBytes || 0) + data.length > 16_000_000) break;
    run.previewBytes = (run.previewBytes || 0) + data.length;
    const file = randomUUID() + '.' + source.media_type.split('/')[1];
    try {
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, file), data);
      previews.push(file);
    } catch {
      // The original tool result remains available if a preview cannot be saved.
    }
  }
  return previews;
}

async function captureRewindFiles(project, paths) {
  const files = new Map();
  for (const path of paths) {
    const absolute = resolve(project, path);
    const name = relative(project, absolute);
    if (!name || name === '..' || name.startsWith('..' + sep) || isAbsolute(name) ||
        name.split(sep).some(part => part.toLowerCase() === '.git')) throw new Error('撤销范围超出项目。');
    if (files.has(name)) continue;
    const info = await lstat(absolute);
    if (!info.isFile() || info.nlink !== 1 || info.size > 16_000_000 ||
        relative(absolute, await realpath(absolute))) throw new Error('无法安全验证文件：' + name);
    const hash = createHash('sha256').update(await readFile(absolute)).digest('hex');
    files.set(name, { name, hash });
  }
  return [...files.values()];
}

async function rewindLastTurn({ id, checkpoint, confirm }) {
  const session = await loadSession(id);
  const project = session.project;
  if (rewindingProjects.has(project) || [...runs.values()].some(run => run.session.project === project && !run.done)) {
    throw new Error('请等这个项目里的回复结束后再撤销。');
  }
  rewindingProjects.add(project);
  try {
    const current = await loadSession(id);
    const message = current.messages.at(-1);
    const rewind = message?.role === 'assistant' && message.rewind;
    if (!rewind || rewind.applied || rewind.checkpoint !== checkpoint ||
        !/^[a-f0-9-]{36}$/i.test(checkpoint)) throw new Error('这轮改动已撤销，或它已不是最近一轮。');
    const names = rewind.files.map(file => file.name);
    if (confirm === true) {
      const proc = procs.get(id);
      if (proc) {
        const closed = once(proc.child, 'close');
        proc.child.kill();
        await closed;
      }
    }
    const verified = await captureRewindFiles(project, names).catch(() => null);
    if (!verified || verified.some((file, index) => file.hash !== rewind.files[index].hash)) {
      throw new Error('有文件在回复完成后发生了变化，已阻止撤销。请先查看这些文件的当前改动。');
    }
    if (confirm !== true) return { files: names };
    const { stdout } = await exec(await findExecutable(), ['-p', '--resume', id, '--rewind-files', checkpoint], {
      cwd: project, env: sdkCheckpointEnvironment(), timeout: 30_000, windowsHide: true,
    });
    if (!stdout.includes('Files rewound')) throw new Error('Claude Code 未确认文件已恢复。');
    rewind.applied = true;
    await saveSession(current);
    return { files: names, applied: true };
  } finally {
    rewindingProjects.delete(project);
  }
}

async function finishRun(run, code) {
  if (run.finishing) return;
  run.finishing = true;
  const { session, proc } = run;
  clearTimeout(run.limit);
  await Promise.all(run.previewWrites || []);
  const written = run.items.filter(item => item.type === 'text').map(item => item.text).join('\n\n').trim();
  const notes = run.items.filter(item => item.type === 'note').map(item => item.text).join('\n');
  let text = (!run.failed && run.final) || written || notes;
  const failed = !run.stopped && (code !== 0 || run.failed || !text);
  let note = '';
  if (run.stopped) note = '（已停止）';
  else if (failed) note = run.spawnError || run.final || ('Claude Code 未返回有效回复。' + (proc?.stderr.trim() ? '\n' + proc.stderr.trim().slice(-600) : ''));
  if (note) text = (text ? text + '\n\n' : '') + note;
  const message = { role: 'assistant', text, items: run.items.filter(item => item.type === 'tool' || item.text.trim()) };
  if (run.checkpoint && run.editedFiles.size) {
    const files = await captureRewindFiles(session.project, run.editedFiles).catch(() => null);
    if (files?.length) message.rewind = { checkpoint: run.checkpoint, files };
  }
  if (note) message.note = note;
  if (failed) message.error = true;
  let turnCost = 0;
  if (typeof run.cost === 'number' && proc) {
    turnCost = Math.max(0, run.cost - (proc.cost || 0));
    proc.cost = run.cost;
  }
  if (run.duration) message.meta = { ms: run.duration, cost: turnCost };
  session.usage = { cost: (session.usage?.cost || 0) + turnCost, context: run.context ?? session.usage?.context, window: run.window ?? session.usage?.window };
  session.messages.push(message);
  session.updated = Date.now();
  if (!failed && !run.stopped) session.completedAt = session.updated;
  await saveSession(session).catch(() => {});
  run.requests.clear();
  run.done = true;
  bump(run);
  if (!failed && !run.stopped) void notifyReplyComplete(session).catch(() => {});
  if (proc) {
    proc.run = null;
    clearTimeout(proc.idle);
    proc.idle = setTimeout(() => proc.child.kill(), 600_000);
    proc.idle.unref();
  }
  setTimeout(() => {
    if (runs.get(session.id) === run) runs.delete(session.id);
  }, 300_000).unref();
}

let executable;
function findExecutable() {
  executable ??= (async () => {
    const configured = process.env.CC_SIDEBAR_CLAUDE_EXECUTABLE;
    if (configured) {
      if (!isAbsolute(configured)) throw new Error('Claude Code CLI 的配置路径必须是绝对路径。');
      await access(configured);
      return configured;
    }
    const npmNative = join(process.env.APPDATA || homedir(), 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
    return process.platform === 'win32' ? access(npmNative).then(() => npmNative, () => 'claude.exe') : 'claude';
  })();
  return executable;
}

const configKey = session => [session.mode, session.model, session.effort].join('|');

function sendControl(proc, request) {
  return new Promise((resolve, reject) => {
    const request_id = randomUUID();
    const finish = (error, response) => {
      clearTimeout(timeout);
      proc.controls.delete(request_id);
      if (error) reject(error);
      else resolve(response);
    };
    const timeout = setTimeout(() => finish(new Error('Claude Code 未确认设置变更。')), 8000);
    proc.controls.set(request_id, finish);
    proc.child.stdin.write(JSON.stringify({ type: 'control_request', request_id, request }) + '\n', error => {
      if (error) finish(new Error('无法向 Claude Code 发送设置变更。'));
    });
  });
}

async function setSessionOption(id, option, value) {
  const allowed = { mode: modes, model: models, effort: efforts };
  if (!Object.hasOwn(allowed, option) || !allowed[option].includes(value)) throw new Error('不支持的会话设置。');
  if (settingsChanges.has(id)) throw new Error('会话设置正在更新。');
  settingsChanges.add(id);
  try {
    const run = runs.get(id);
    const active = run && !run.done;
    const session = active ? run.session : await loadSession(id);
    const proc = procs.get(id);
    let actual = value;
    if (active && !proc) throw new Error('Claude Code 进程已结束，请稍后重试。');
    if (proc && proc.key === configKey(session)) {
      const request = {
        mode: { subtype: 'set_permission_mode', mode: value === 'manual' ? 'default' : value },
        model: { subtype: 'set_model', model: value || 'default' },
        effort: { subtype: 'apply_flag_settings', settings: { effortLevel: value || null } },
      }[option];
      const applied = await sendControl(proc, request);
      if (option === 'mode') actual = applied?.mode === 'default' ? 'manual' : (applied?.mode ?? value);
    } else if (active) {
      throw new Error('Claude Code 进程正在启动，请稍后重试。');
    }
    const previousKey = configKey(session);
    session[option] = actual;
    if (option === 'model') delete session.resolved;
    if (proc?.key === previousKey) proc.key = configKey(session);
    await saveSession(session);
    return { mode: session.mode, model: session.model, effort: session.effort, resolved: session.resolved };
  } finally {
    settingsChanges.delete(id);
  }
}

// 每个会话常驻一个 CLI 进程，连续对话复用它，省去重复启动和重建缓存的时间。
async function launch(session, resume) {
  await mkdir(uploads, { recursive: true });
  const mode = modes.includes(session.mode) ? session.mode : 'manual';
  const args = [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--permission-prompt-tool', 'stdio', '--permission-mode', mode, '--allow-dangerously-skip-permissions', '--replay-user-messages',
    ...(models.includes(session.model) && session.model ? ['--model', session.model] : []),
    ...(efforts.includes(session.effort) && session.effort ? ['--effort', session.effort] : []),
    ...(resume ? ['--resume', session.id] : ['--session-id', session.id]),
    '--add-dir', uploads,
  ];
  const child = spawn(await findExecutable(), args, { cwd: session.project, env: sdkCheckpointEnvironment(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const proc = { child, key: configKey(session), run: null, stderr: '', cost: 0, idle: null, controls: new Map() };
  child.stderr.setEncoding('utf8').on('data', chunk => { proc.stderr = (proc.stderr + chunk).slice(-4000); });
  child.stdin.on('error', () => {});
  let closed = false;
  const close = (code, spawnError) => {
    if (closed) return;
    closed = true;
    clearTimeout(proc.idle);
    for (const finish of proc.controls.values()) finish(new Error('Claude Code 已退出，设置变更未确认。'));
    if (procs.get(session.id) === proc) procs.delete(session.id);
    const run = proc.run;
    proc.run = null;
    if (run && !run.done) {
      if (spawnError) run.spawnError = spawnError;
      void finishRun(run, code ?? 1);
    }
  };
  child.on('error', () => close(1, '无法启动本机 Claude Code CLI。'));
  child.on('close', code => close(code));
  createInterface({ input: child.stdout.setEncoding('utf8') }).on('line', line => {
    try {
      const event = JSON.parse(line);
      if (event.type === 'control_response') {
        const { subtype, request_id, response, error } = event.response;
        proc.controls.get(request_id)?.(subtype === 'success' ? null : new Error(error || 'Claude Code 拒绝了设置变更。'), response);
      } else if (proc.run) {
        ingest(proc, event);
      }
    } catch {}
  });
  procs.set(session.id, proc);
  return proc;
}

async function startRun(session, body, images, resume) {
  if (rewindingProjects.has(session.project)) throw new Error('这个项目正在撤销文件改动。');
  let proc = procs.get(session.id);
  if (proc && proc.key !== configKey(session)) {
    proc.run = null;
    proc.child.kill();
    procs.delete(session.id);
    proc = null;
  }
  const run = { session, items: [], editPaths: new Map(), editedFiles: new Set(), version: 0, done: false, stopped: false, failed: false, final: null, streaming: null, requests: new Map(), waiters: new Set(), status: '', proc: null };
  runs.set(session.id, run);
  try {
    await saveSession(session);
    proc ??= await launch(session, resume);
  } catch (error) {
    runs.delete(session.id);
    throw error;
  }
  clearTimeout(proc.idle);
  proc.run = run;
  run.proc = proc;
  run.limit = setTimeout(() => proc.child.kill(), 900_000);
  const content = images.length
    ? [...images.map(({ media_type, data }) => ({ type: 'image', source: { type: 'base64', media_type, data } })), ...(body ? [{ type: 'text', text: body }] : [])]
    : body;
  proc.child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n');
}

// ---------- 补全：@ 文件、斜杠命令 ----------
const skipDirs = new Set(['node_modules', '.git', 'dist', 'build', '__pycache__', '.venv', 'venv', 'target', '.next', '.cache', '.idea', '.vscode']);

async function walk(root) {
  const out = [];
  async function go(dir, rel, depth) {
    if (out.length >= 8000 || depth > 6) return;
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (skipDirs.has(entry.name) || (entry.name.startsWith('.') && !['.claude', '.github'].includes(entry.name))) continue;
      const path = rel ? rel + '/' + entry.name : entry.name;
      if (entry.isDirectory()) {
        out.push({ path: path + '/', dir: true });
        await go(join(dir, entry.name), path, depth + 1);
      } else if (entry.isFile()) {
        out.push({ path });
      }
      if (out.length >= 8000) return;
    }
  }
  await go(root, '', 0);
  return out;
}

async function listFiles(project, query) {
  const root = await resolveProject(project);
  let cached = fileCache.get(root);
  if (!cached || Date.now() - cached.time > 20_000) {
    cached = { time: Date.now(), list: await walk(root) };
    fileCache.set(root, cached);
  }
  const q = String(query || '').toLowerCase();
  const scored = [];
  for (const entry of cached.list) {
    const lower = entry.path.toLowerCase();
    const name = lower.replace(/\/$/, '').split('/').at(-1);
    const score = !q ? 0 : name.startsWith(q) ? 0 : name.includes(q) ? 1 : lower.includes(q) ? 2 : -1;
    if (score >= 0) scored.push({ ...entry, score });
  }
  scored.sort((a, b) => a.score - b.score || a.path.split('/').length - b.path.split('/').length || a.path.length - b.path.length);
  return scored.slice(0, 30).map(({ path, dir }) => ({ path, dir: Boolean(dir) }));
}

async function describe(file) {
  try {
    const text = (await readFile(file, 'utf8')).replace(/\r\n/g, '\n');
    const front = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] || '';
    return clip(/^description:\s*(.+)$/m.exec(front)?.[1]?.replace(/^["']|["']$/g, '') || '', 160);
  } catch {
    return '';
  }
}

async function scanCommands(root, scope) {
  const found = [];
  const commandDir = join(root, 'commands');
  for (const entry of await readdir(commandDir, { withFileTypes: true }).catch(() => [])) {
    if (entry.isFile() && entry.name.endsWith('.md')) found.push({ name: entry.name.slice(0, -3), description: await describe(join(commandDir, entry.name)), scope });
  }
  return found;
}

async function scanSkills(root, scope) {
  const found = [];
  const skillDir = join(root, 'skills');
  for (const entry of await readdir(skillDir, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const file = join(skillDir, entry.name, 'SKILL.md');
    if (!(await stat(file).catch(() => null))?.isFile()) continue;
    found.push({ name: entry.name, description: await describe(file), scope });
  }
  return found;
}

async function listSkills(root) {
  const [project, personal] = await Promise.all([
    scanSkills(join(root, '.claude'), '项目'),
    scanSkills(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), '个人'),
  ]);
  const skills = new Map([...personal, ...project].map(skill => [skill.name, skill]));
  for (const entry of initInfo.get(root)?.skills || []) {
    const name = typeof entry === 'string' ? entry : entry?.name;
    if (typeof name !== 'string' || !name || skills.has(name)) continue;
    skills.set(name, { name, description: clip(entry?.description ?? '', 160), scope: 'Claude Code' });
  }
  return [...skills.values()].sort((a, b) => a.name.localeCompare(b.name));
}

const localCommands = [
  { name: 'clear', description: '开始一个新会话', scope: '界面', local: true },
  { name: 'model', description: '切换模型', scope: '界面', local: true },
  { name: 'effort', description: '设置思考强度', scope: '界面', local: true },
  { name: 'rename', description: '重命名当前会话', scope: '界面', local: true },
  { name: 'memory', description: '查看 CLAUDE.md 记忆文件', scope: '界面', local: true },
  { name: 'mcp', description: '查看 MCP 服务', scope: '界面', local: true },
  { name: 'compact', description: '压缩上下文，可附带说明', scope: '内置' },
  { name: 'init', description: '为项目生成 CLAUDE.md', scope: '内置' },
  { name: 'context', description: '查看上下文占用', scope: '内置' },
  { name: 'cost', description: '查看本会话用量与费用', scope: '内置' },
  { name: 'security-review', description: '对当前改动做安全审查', scope: '内置' },
];

async function listCommands(project) {
  const root = await resolveProject(project);
  const skills = await listSkills(root);
  const found = [
    ...localCommands,
    ...(await scanCommands(join(root, '.claude'), '项目')),
    ...skills.filter(skill => skill.scope === '项目'),
    ...(await scanCommands(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), '个人')),
    ...skills.filter(skill => skill.scope !== '项目'),
  ];
  const seen = new Set();
  return found.filter(item => !seen.has(item.name) && seen.add(item.name));
}

async function projectInfo(project) {
  const root = await resolveProject(project);
  const memory = [];
  for (const [scope, file] of [['项目', join(root, 'CLAUDE.md')], ['项目', join(root, '.claude', 'CLAUDE.md')], ['项目（本地）', join(root, 'CLAUDE.local.md')], ['个人', join(homedir(), '.claude', 'CLAUDE.md')]]) {
    const text = await readFile(file, 'utf8').catch(() => null);
    if (text !== null) memory.push({ scope, file, text: clip(text, 6000) });
  }
  const servers = new Map();
  const add = (config, scope) => {
    for (const [name, value] of Object.entries(config?.mcpServers || {})) {
      let target = '';
      try { target = value.url ? new URL(value.url).host : basename(String(value.command || '')); } catch {}
      servers.set(name, { name, scope, type: value.type || (value.url ? 'http' : 'stdio'), target });
    }
  };
  const user = JSON.parse(await readFile(join(homedir(), '.claude.json'), 'utf8').catch(() => '{}'));
  add(user, '个人');
  add(user.projects?.[root] || user.projects?.[root.replace(/\\/g, '/')], '项目');
  add(JSON.parse(await readFile(join(root, '.mcp.json'), 'utf8').catch(() => '{}')), '项目');
  const live = initInfo.get(root)?.mcp || [];
  return { memory, skills: await listSkills(root), mcp: [...servers.values()].map(item => ({ ...item, status: live.find(entry => entry.name === item.name)?.status || '' })) };
}

const safeName = name => basename(String(name)).replace(/[^\p{L}\p{N}._-]/gu, '_').slice(0, 80) || 'file';

async function call(name, args) {
  switch (name) {
    case 'set_project_collapsed':
      await setProjectCollapsed(args.project, args.collapsed);
      return {};
    case 'list_native_sessions':
      return await listNativeSessions(args.query);
    case 'import_native_session':
      return await importNativeSession(args.id);
    case 'rewind_last_turn':
      return await rewindLastTurn(args);
    case 'read_tool_image': {
      if (typeof args.id !== 'string' || !/^[a-f0-9-]{36}$/i.test(args.id)) throw new Error('无效的会话 ID。');
      const match = typeof args.image === 'string' && /^[a-f0-9-]{36}\.(png|jpeg|gif|webp)$/i.exec(args.image);
      if (!match) throw new Error('无效的图像编号。');
      const data = await readFile(join(uploads, args.id, 'tool-images', args.image));
      return { mediaType: 'image/' + match[1].toLowerCase(), data: data.toString('base64') };
    }
    case 'read_interface':
      return { html: await readFile(new URL('./chat.html', import.meta.url), 'utf8') };
    case 'open_claude_code':
      return { ready: true };
    case 'list_sessions': {
      const sessions = await allSessions();
      const defaultProject = process.env.CC_SIDEBAR_DEFAULT_PROJECT || fileURLToPath(new URL('../../', import.meta.url));
      const projects = [...new Set([...(await readProjects()), ...sessions.map(item => item.project)])];
      if (!projects.length) projects.push(defaultProject);
      return {
        defaultProject,
        projects,
        collapsedProjects: await readCollapsedProjects(),
        names: await readNames(),
        sessions: await Promise.all(sessions.sort((a, b) => b.updated - a.updated).map(async ({ id, title, project, updated, mode, completedAt }) => {
          const readAt = completedAt && Number(await readFile(join(uploads, id, 'read-at'), 'utf8').catch(() => '0'));
          return { id, title, project, updated, mode, completedAt, unread: Boolean(completedAt && completedAt > (readAt || 0)), running: runs.get(id)?.done === false };
        })),
      };
    }
    case 'read_session': {
      const loaded = await loadSession(args.id);
      return { session: loaded, running: runs.get(args.id)?.done === false };
    }
    case 'set_session_option':
      return setSessionOption(args.id, args.option, args.value);
    case 'mark_session_read': {
      const session = await loadSession(args.id);
      if (!session.completedAt || session.completedAt !== args.completedAt) return { marked: false };
      const folder = join(uploads, session.id);
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, 'read-at'), String(session.completedAt), 'utf8');
      return { marked: true };
    }
    case 'send_message': {
      const message = typeof args.message === 'string' ? args.message.trim() : '';
      const images = Array.isArray(args.images) ? args.images : [];
      const files = Array.isArray(args.files) ? args.files : [];
      if (images.length > 5 || images.some(image => !imageTypes.includes(image?.media_type) || typeof image.data !== 'string' || image.data.length > 8_000_000)) throw new Error('一次最多 5 个文件，单个不超过约 5 MB。');
      if (files.length > 5 || files.some(file => typeof file?.name !== 'string' || typeof file.data !== 'string' || file.data.length > 7_000_000)) throw new Error('一次最多 5 个文件，每个不超过约 5 MB。');
      if ((!message && !images.length && !files.length) || message.length > 32_000) throw new Error('请输入 1 到 32000 字的消息。');
      const id = args.id || randomUUID();
      if (runs.get(id)?.done === false) throw new Error('这一会话正在回复。');
      if (settingsChanges.has(id)) throw new Error('会话设置正在更新。');
      if (args.mode !== undefined && !modes.includes(args.mode)) throw new Error('不支持的权限模式。');
      if (args.model !== undefined && !models.includes(args.model)) throw new Error('不支持的模型。');
      if (args.effort !== undefined && !efforts.includes(args.effort)) throw new Error('不支持的思考强度。');
      const session = args.id
        ? await loadSession(id)
        : { id, project: await resolveProject(args.project), title: message.slice(0, 60) || '[文件]', messages: [], started: false };
      const resume = session.started ?? session.messages.length > 0;
      if (args.mode !== undefined) session.mode = args.mode;
      if (args.model !== undefined) session.model = args.model;
      if (args.effort !== undefined) session.effort = args.effort;
      const saved = [];
      for (const [index, file] of files.entries()) {
        const folder = join(uploads, id);
        await mkdir(folder, { recursive: true });
        const path = join(folder, Date.now() + '-' + index + '-' + safeName(file.name));
        await writeFile(path, Buffer.from(file.data, 'base64'));
        saved.push({ name: String(file.name).slice(0, 120), path });
      }
      const body = [message, ...saved.map(file => '@' + file.path)].filter(Boolean).join('\n');
      session.messages.push({ role: 'user', text: message, ...(images.length ? { images } : {}), ...(saved.length ? { files: saved } : {}) });
      session.updated = Date.now();
      await startRun(session, body, images, resume);
      return { id };
    }
    case 'add_project': {
      const project = await resolveProject(args.project);
      const list = await readProjects();
      if (!list.includes(project)) await writeProjects([...list, project]);
      return { project };
    }
    case 'pick_folder':
      return { project: await pickFolder() };
    case 'open_folder':
      openFolder(await resolveProject(args.project));
      return {};
    case 'rename_project': {
      const project = await resolveProject(args.project);
      const names = await readNames();
      const name = typeof args.name === 'string' ? args.name.trim().slice(0, 60) : '';
      if (name) names[project] = name; else delete names[project];
      await mkdir(directory, { recursive: true });
      await writeFile(namesFile, JSON.stringify(names), 'utf8');
      return { name };
    }
    case 'remove_project': {
      if ((await allSessions()).some(item => item.project === args.project)) throw new Error('该项目下还有会话，请先删除会话。');
      await writeProjects((await readProjects()).filter(item => item !== args.project));
      return {};
    }
    case 'poll_events': {
      const run = runs.get(args.id);
      if (!run) return { done: true, version: -1 };
      if (!run.done && run.version === args.version) await waitChange(run, 1500);
      return { done: run.done, version: run.version, status: run.status, ...(run.version === args.version ? {} : { items: run.items, pending: pendingOf(run), context: run.context }) };
    }
    case 'answer_permission': {
      const run = runs.get(args.id);
      const request = run?.requests.get(args.request);
      if (!run || run.done || !request) throw new Error('这个请求已失效。');
      let response;
      if (request.tool_name === 'AskUserQuestion') {
        const answers = Object.fromEntries(Object.entries(args.answers || {}).map(([question, value]) => [String(question), Array.isArray(value) ? value.join(', ') : String(value)]));
        response = args.allow === false ? { behavior: 'deny', message: '用户没有回答这个问题。' } : { behavior: 'allow', updatedInput: { ...request.input, answers } };
      } else if (args.allow) {
        response = { behavior: 'allow', updatedInput: request.input, ...(args.always && request.permission_suggestions?.length ? { updatedPermissions: request.permission_suggestions } : {}) };
      } else {
        response = { behavior: 'deny', message: '用户拒绝了这次操作。' };
      }
      run.proc.child.stdin.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: args.request, response } }) + '\n');
      run.requests.delete(args.request);
      bump(run);
      return {};
    }
    case 'stop_message': {
      const run = runs.get(args.id);
      if (run && !run.done) {
        run.stopped = true;
        run.requests.clear();
        bump(run);
        const child = run.proc?.child;
        child?.stdin.write(JSON.stringify({ type: 'control_request', request_id: randomUUID(), request: { subtype: 'interrupt' } }) + '\n');
        setTimeout(() => { if (!run.done) child?.kill(); }, 3000).unref();
      }
      return {};
    }
    case 'delete_session':
      if (runs.get(args.id)?.done === false) throw new Error('这一会话正在回复。');
      await loadSession(args.id);
      procs.get(args.id)?.child.kill();
      await unlink(join(directory, args.id + '.json'));
      await rm(join(uploads, args.id), { recursive: true, force: true });
      return {};
    case 'rename_session': {
      if (runs.get(args.id)?.done === false) throw new Error('回复进行中，暂时不能重命名。');
      const title = typeof args.title === 'string' ? args.title.trim().slice(0, 80) : '';
      if (!title) throw new Error('名称不能为空。');
      const session = await loadSession(args.id);
      session.title = title;
      await saveSession(session);
      return { title };
    }
    case 'list_files':
      return { files: await listFiles(args.project, args.query) };
    case 'list_commands':
      return { commands: await listCommands(args.project) };
    case 'project_info':
      return await projectInfo(args.project);
    default:
      throw new Error('未知工具。');
  }
}

async function handle({ method, params }) {
  switch (method) {
    case 'initialize':
      return { protocolVersion: params.protocolVersion, capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'claude-code-sidebar', version: '0.5.0', icons } };
    case 'ping':
      return {};
    case 'tools/list':
      return { tools };
    case 'resources/list':
      return { resources: [{ uri: resourceUri, name: 'Claude Code', mimeType }] };
    case 'resources/templates/list':
      return { resourceTemplates: [] };
    case 'resources/read':
      if (params.uri !== resourceUri && !previousResourceUris.includes(params.uri)) throw new Error('Unknown resource');
      return {
        contents: [{
          uri: params.uri,
          mimeType,
          text: await readFile(new URL('./chat.html', import.meta.url), 'utf8'),
          _meta: { 'openai/ui': { preferredDisplayMode: 'fullscreen', availableDisplayModes: ['inline', 'fullscreen'] } },
        }],
      };
    case 'tools/call':
      try {
        return { content: [], structuredContent: await call(params.name, params.arguments || {}) };
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: error.message }] };
      }
    default:
      throw Object.assign(new Error('Method not found'), { code: -32601 });
  }
}

const killAll = () => { for (const proc of procs.values()) proc.child.kill(); };
process.on('exit', killAll);

for await (const line of createInterface({ input: process.stdin })) {
  let request;
  try { request = JSON.parse(line); } catch { continue; }
  if (!Object.hasOwn(request, 'id')) continue;
  const respond = payload => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...payload }) + '\n');
  void handle(request).then(result => respond({ result }), error => respond({ error: { code: error.code === -32601 ? -32601 : -32603, message: error.message } }));
}
killAll();
process.exit(0);
