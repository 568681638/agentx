import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { once } from 'node:events';
import { access, appendFile, link, lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const resourceUri = 'ui://claude-code/chat.html';
const appName = 'codex-cc';
// Codex can reuse an app descriptor from another worker during an update.
const previousResourceUri = /^ui:\/\/claude-code\/chat-v(?:[2-9]|10)\.html$/;
const mimeType = 'text/html;profile=mcp-app';
// CC_SIDEBAR_HOME lets a development copy keep its own sessions, uploads and token.
const directory = join(process.env.CC_SIDEBAR_HOME || join(process.env.LOCALAPPDATA || homedir(), 'ClaudeCodeSidebar'), 'sessions');
const projectsFile = join(directory, '..', 'projects.json');
const namesFile = join(directory, '..', 'project-names.json');
const layoutFile = join(directory, '..', 'project-layout.json');
const clipboardDirectory = join(directory, '..', 'clipboard-history');
const clipboardId = /^\d{13}-[0-9a-f-]{36}\.txt$/;
const clipboardSettings = join(clipboardDirectory, 'settings.json');
const inputTraceControl = join(directory, '..', 'input-trace-until');
const inputTraceLog = join(directory, '..', 'input-trace.jsonl');
const inputTraceTypes = new Set(['ready', 'host-context', 'window-focus', 'window-blur', 'visibility',
  'editor-focus', 'editor-blur', 'focus-reset', 'composition-start', 'composition-update', 'composition-end',
  'key-ime', 'key-other', 'input-composition', 'input-text', 'input-other']);
const defaultClipboardLimit = 10;
let lastClipboardTime = 0;
let clipboardMutation = Promise.resolve();
const uploads = join(directory, '..', 'uploads');
// The local UI service owns all sessions. The Codex page and browsers call it directly;
// the MCP worker only starts it and forwards fallback tool calls.
const localPort = Number(process.env.CC_SIDEBAR_PORT) || 47821;
const localBase = 'http://127.0.0.1:' + localPort;
const localHosts = new Set(['127.0.0.1:' + localPort, 'localhost:' + localPort]);
const localConfigFile = join(directory, '..', 'local-server.json');
const localLogFile = join(directory, '..', 'local-server.log');
const serverSource = fileURLToPath(import.meta.url);
const modes = ['manual', 'plan', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions'];
const imageTypes = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const models = ['', 'sonnet', 'opus', 'haiku'];
const efforts = ['', 'low', 'medium', 'high', 'xhigh', 'max'];
const runs = new Map();
const submissions = new Map();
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
    title: appName,
    description: 'Open the local coding chat workspace.',
    icons,
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { resourceUri }, 'openai/ui': { entrypoints: [{ type: 'global' }] } },
  },
  ...[
    ['list_sessions', {}],
    ['set_project_collapsed', { project: { type: 'string' }, collapsed: { type: 'boolean' } }],
    ['list_native_sessions', { query: { type: 'string' } }],
    ['import_native_session', { id: { type: 'string' } }],
    ['list_codex_sessions', { query: { type: 'string' } }],
    ['import_codex_session', { id: { type: 'string' } }],
    ['read_interface', { revision: { type: 'string' } }],
    ['input_trace', { view: { type: 'string' }, events: { type: 'array', items: { type: 'object', properties: {
      type: { type: 'string' }, at: { type: 'integer' }, focused: { type: 'boolean' }, editor: { type: 'boolean' },
      hidden: { type: 'boolean' }, composing: { type: 'boolean' },
    } } } }],
    ['list_clipboard', { query: { type: 'string' } }],
    ['record_clipboard', { text: { type: 'string' } }],
    ['read_clipboard_entry', { entry: { type: 'string' } }],
    ['delete_clipboard_entry', { entry: { type: 'string' } }],
    ['delete_clipboard_entries', { entries: { type: 'array', items: { type: 'string' } } }],
    ['set_clipboard_limit', { limit: { type: 'integer', minimum: 1 } }],
    ['read_tool_image', { id: { type: 'string' }, image: { type: 'string' } }],
    ['mark_session_read', { id: { type: 'string' }, completedAt: { type: 'number' } }],
    ['rewind_last_turn', { id: { type: 'string' }, checkpoint: { type: 'string' }, confirm: { type: 'boolean' } }],
    ['rewind_to_message', { id: { type: 'string' }, turn: { type: 'integer' }, preview: { type: 'string' } }],
    ['git_review', { id: { type: 'string' }, file: { type: 'string' } }],
    ['read_session', { id: { type: 'string' } }],
    ['send_message', { id: { type: 'string' }, project: { type: 'string' }, message: { type: 'string' }, images: { type: 'array' }, files: { type: 'array' }, mode: { type: 'string' }, model: { type: 'string' }, effort: { type: 'string' } }],
    ['set_session_option', { id: { type: 'string' }, option: { enum: ['mode', 'model', 'effort'] }, value: { type: 'string' } }],
    ['answer_permission', { id: { type: 'string' }, request: { type: 'string' }, allow: { type: 'boolean' }, always: { type: 'boolean' }, answers: { type: 'object' } }],
    ['add_project', { project: { type: 'string' } }],
    ['remove_project', { project: { type: 'string' } }],
    ['pick_folder', {}],
    ['open_folder', { project: { type: 'string' } }],
    ['rename_project', { project: { type: 'string' }, name: { type: 'string' } }],
    ['poll_events', { id: { type: 'string' }, version: { type: 'number' }, turn: { type: 'integer' } }],
    ['stop_message', { id: { type: 'string' } }],
    ['stop_turn', { id: { type: 'string' }, turn: { type: 'integer', minimum: 0 } }],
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

async function clipboardEntries() {
  try {
    const files = await readdir(clipboardDirectory, { withFileTypes: true });
    return files.filter(file => file.isFile() && clipboardId.test(file.name)).map(file => file.name).sort().reverse();
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

const validClipboardLimit = limit => Number.isSafeInteger(limit) && limit >= 1;

async function readClipboardLimit() {
  try {
    const { limit } = JSON.parse(await readFile(clipboardSettings, 'utf8'));
    if (!validClipboardLimit(limit)) throw new Error('剪贴板保留条数配置无效。');
    return limit;
  } catch (error) {
    if (error.code === 'ENOENT') return defaultClipboardLimit;
    throw error;
  }
}

function mutateClipboard(action) {
  const operation = clipboardMutation.then(action);
  clipboardMutation = operation.catch(() => {});
  return operation;
}

function validateClipboardId(entry) {
  return typeof entry === 'string' && clipboardId.test(entry);
}

async function removeClipboardEntry(entry) {
  await unlink(join(clipboardDirectory, entry)).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
}

async function trimClipboard() {
  const entries = await clipboardEntries();
  const expired = entries.slice(await readClipboardLimit());
  await Promise.all(expired.map(removeClipboardEntry));
}

async function setClipboardLimit(limit) {
  if (!validClipboardLimit(limit)) throw new Error('请输入大于 0 的整数。');
  const temporary = clipboardSettings + '.' + randomUUID() + '.tmp';
  await mkdir(clipboardDirectory, { recursive: true });
  try {
    await writeFile(temporary, JSON.stringify({ limit }), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await rename(temporary, clipboardSettings);
  } finally {
    await unlink(temporary).catch(() => {});
  }
  await trimClipboard();
  return { limit };
}

async function recordClipboard(text) {
  if (typeof text !== 'string' || !text) throw new Error('剪贴板条目需要包含文本。');
  lastClipboardTime = Math.max(Date.now(), lastClipboardTime + 1);
  const entry = String(lastClipboardTime).padStart(13, '0') + '-' + randomUUID() + '.txt';
  const temporary = join(clipboardDirectory, entry + '.tmp');
  await mkdir(clipboardDirectory, { recursive: true });
  try {
    await writeFile(temporary, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await rename(temporary, join(clipboardDirectory, entry));
  } finally {
    await unlink(temporary).catch(() => {});
  }
  await trimClipboard();
  return {};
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

// Codex conversations are converted into a native Claude Code transcript under the same ID,
// so the CLI resumes them with full context and the regular native import shows them.
const codexHome = process.env.CODEX_HOME || join(homedir(), '.codex');
const codexInjected = /^(?:<(?:environment_context|user_instructions|permissions instructions|turn_aborted|collaboration_mode|skill|subagent_notification|user_shell_command)\b|# AGENTS\.md instructions)/;
const codexHistoryLimit = 300_000;

async function codexSessionFiles() {
  const files = [];
  const walk = async folder => {
    for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) await walk(path);
      const id = entry.isFile() && /([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.jsonl$/i.exec(entry.name)?.[1];
      const info = id && await stat(path).catch(() => null);
      if (info?.size) files.push({ id: id.toLowerCase(), path, updated: info.mtimeMs });
    }
  };
  await walk(join(codexHome, 'sessions'));
  await walk(join(codexHome, 'archived_sessions'));
  return files.sort((a, b) => b.updated - a.updated);
}

async function codexThreadNames() {
  const names = new Map();
  const text = await readFile(join(codexHome, 'session_index.jsonl'), 'utf8').catch(() => '');
  for (const line of text.split('\n')) {
    try {
      const { id, thread_name: name } = JSON.parse(line);
      if (typeof id === 'string' && typeof name === 'string' && name.trim()) names.set(id.toLowerCase(), name.trim());
    } catch {}
  }
  return names;
}

const codexText = content => Array.isArray(content)
  ? content.filter(part => typeof part?.text === 'string').map(part => part.text).join('\n\n').trim() : '';

async function readCodexChat(file, names, summary = false) {
  const input = createReadStream(file.path, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  const turns = [];
  const tools = new Map();
  let project = '';
  let firstPrompt = '';
  const assistant = () => {
    if (turns.at(-1)?.role !== 'assistant') turns.push({ role: 'assistant', parts: [], timestamp: '' });
    return turns.at(-1);
  };
  try {
    for await (const line of lines) {
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      const item = entry?.payload;
      if (!item) continue;
      if (entry.type === 'session_meta') {
        // Codex may record the same Windows folder with a lowercase drive letter.
        if (typeof item.cwd === 'string' && isAbsolute(item.cwd)) project = item.cwd.replace(/^[a-z](?=:)/, letter => letter.toUpperCase());
        continue;
      }
      if (entry.type !== 'response_item') continue;
      if (item.type === 'message' && item.role === 'user') {
        const text = codexText(item.content);
        const images = Array.isArray(item.content) ? item.content.filter(part => part?.type === 'input_image').length : 0;
        if ((!text && !images) || codexInjected.test(text)) continue;
        if (!firstPrompt) firstPrompt = (text || '[图片]').replace(/\s+/g, ' ').slice(0, 80);
        if (summary && project) break;
        turns.push({ role: 'user', text: [text, images ? `[附带 ${images} 张图片，导入时未保留]` : ''].filter(Boolean).join('\n\n'), timestamp: entry.timestamp });
      } else if (summary || !turns.length) {
        continue;
      } else if (item.type === 'message' && item.role === 'assistant') {
        const text = codexText(item.content);
        if (text) Object.assign(assistant(), { timestamp: entry.timestamp }).parts.push(text);
      } else if (['function_call', 'custom_tool_call', 'local_shell_call'].includes(item.type)) {
        const call = item.arguments ?? item.input ?? item.action?.command ?? '';
        const note = { text: `〔Codex 工具 ${item.name || 'shell'}〕${clip(typeof call === 'string' ? call : JSON.stringify(call), 400)}` };
        assistant().parts.push(note);
        if (item.call_id) tools.set(item.call_id, note);
      } else if (['function_call_output', 'custom_tool_call_output'].includes(item.type)) {
        const note = tools.get(item.call_id);
        const output = typeof item.output === 'string' ? item.output : JSON.stringify(item.output?.content ?? item.output ?? '');
        if (note) note.text += `\n结果：${clip(output, 400)}`;
      }
    }
  } finally {
    lines.close();
    input.destroy();
  }
  if (!firstPrompt || !project) return null;
  const title = (names.get(file.id) || firstPrompt).slice(0, 80);
  return { id: file.id, title, project, updated: file.updated, turns: summary ? [] : turns.map(turn => turn.role === 'user' ? turn
    : { role: 'assistant', timestamp: turn.timestamp, text: turn.parts.map(part => typeof part === 'string' ? part : part.text).join('\n\n') || '（这一轮没有文字回复）' }) };
}

async function listCodexSessions(query) {
  const installed = new Set(await readdir(directory).catch(() => []));
  const names = await codexThreadNames();
  const term = typeof query === 'string' ? query.trim().toLowerCase().slice(0, 200) : '';
  const sessions = [];
  for (const file of await codexSessionFiles()) {
    if (installed.has(file.id + '.json')) continue;
    const chat = await readCodexChat(file, names, true).catch(() => null);
    if (!chat || ![chat.title, chat.project, chat.id].some(value => value.toLowerCase().includes(term))) continue;
    if (sessions.length === 80) return { sessions, hasMore: true };
    const { turns, ...entry } = chat;
    sessions.push(entry);
  }
  return { sessions, hasMore: false };
}

async function importCodexSession(id) {
  if (typeof id !== 'string' || !nativeIdPattern.test(id)) throw new Error('无效的会话 ID。');
  id = id.toLowerCase();
  if (await loadSession(id).then(() => true, error => error.code === 'ENOENT' ? false : Promise.reject(error))) return { id, imported: false };
  if (!(await nativeSessionFiles()).some(entry => entry.id === id)) {
    const file = (await codexSessionFiles()).find(entry => entry.id === id);
    if (!file) throw new Error('找不到这条 Codex 会话。');
    const chat = await readCodexChat(file, await codexThreadNames());
    if (!chat?.turns.length) throw new Error('这条 Codex 会话没有可导入的对话。');
    const project = await resolveProject(chat.project).catch(() => {
      throw new Error('Codex 会话的项目目录已不存在：' + chat.project);
    });
    // Keep the newest turns within budget so the resumed context fits the model window.
    let turns = chat.turns;
    let size = 0;
    let start = turns.length;
    while (start > 0 && size + turns[start - 1].text.length <= codexHistoryLimit) size += turns[--start].text.length;
    while (start < turns.length && turns[start].role !== 'user') start++;
    const omitted = start;
    turns = turns.slice(start);
    if (!turns.length) throw new Error('这条 Codex 会话的单轮内容过长，无法导入。');
    turns[0] = { ...turns[0], text: `[这是从 Codex 导入的会话「${chat.title}」${omitted ? `，较早的 ${omitted} 条记录因长度省略` : ''}。Codex 的工具调用和结果已压缩为摘要。请在此基础上继续。]\n\n` + turns[0].text };
    const lines = [{ type: 'custom-title', customTitle: chat.title, sessionId: id }];
    let parentUuid = null;
    for (const turn of turns) {
      const uuid = randomUUID();
      const message = turn.role === 'user' ? { role: 'user', content: turn.text } : {
        id: 'msg_' + randomUUID().replace(/-/g, ''), type: 'message', role: 'assistant', model: '<synthetic>',
        content: [{ type: 'text', text: turn.text }], stop_reason: 'end_turn', stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      };
      lines.push({ parentUuid, isSidechain: false, type: turn.role, message, uuid, timestamp: turn.timestamp || new Date().toISOString(),
        userType: 'external', entrypoint: 'sdk-cli', cwd: project, sessionId: id });
      parentUuid = uuid;
    }
    const folder = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects', project.replace(/[^a-zA-Z0-9]/g, '-'));
    await mkdir(folder, { recursive: true });
    const target = join(folder, id + '.jsonl');
    const temporary = target + '.' + randomUUID() + '.tmp';
    await writeFile(temporary, lines.map(line => JSON.stringify(line)).join('\n') + '\n', 'utf8');
    try {
      await link(temporary, target).catch(error => {
        if (error.code !== 'EEXIST') throw error;
      });
    } finally {
      await unlink(temporary);
    }
  }
  return await importNativeSession(id);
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

function openWithSystem(target) {
  const [command, args] = process.platform === 'win32' ? ['explorer.exe', [target]] : process.platform === 'darwin' ? ['open', [target]] : ['xdg-open', [target]];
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

const visibleContent = (type, data) => type === 'text' ? data?.text : type === 'thinking' ? data?.thinking : undefined;

function streamContent(run, frame) {
  if (frame?.type === 'message_start') run.streaming.clear();
  const content = frame?.type === 'content_block_start' ? frame.content_block :
    frame?.type === 'content_block_delta' ? frame.delta : null;
  const type = content?.type?.replace(/_delta$/, '');
  const value = visibleContent(type, content);
  if (typeof value !== 'string' || !value) return false;
  let item = run.streaming.get(frame.index);
  if (item?.type !== type) {
    item = { type, text: '', ...(type === 'thinking' ? { id: randomUUID() } : {}) };
    run.streaming.set(frame.index, item);
    run.items.push(item);
  }
  item.text += value;
  return true;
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
    if (event.parent_tool_use_id || !streamContent(run, event.event)) return;
  } else if (event.type === 'assistant') {
    const usage = event.message?.usage;
    if (usage && !event.parent_tool_use_id) run.context = (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);
    for (const block of event.message?.content || []) {
      if (block.type === 'text' || (block.type === 'thinking' && !event.parent_tool_use_id)) {
        const value = visibleContent(block.type, block);
        const streamed = !event.parent_tool_use_id && [...run.streaming].find(([, item]) => item.type === block.type);
        if (streamed) {
          const [index, item] = streamed;
          if (typeof value === 'string' && value) item.text = value;
          run.streaming.delete(index);
        } else if (typeof value === 'string' && value.trim()) {
          run.items.push({ type: block.type, text: value, ...(block.type === 'thinking' ? { id: randomUUID() } : {}) });
        }
      } else if (block.type === 'tool_use') {
        const input = block.input || {};
        const detail = block.name === 'AskUserQuestion' ? input.questions?.[0]?.question : input.command ?? input.file_path ?? input.pattern ?? input.path ?? input.url ?? input;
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
  const title = clean(session.title, 80) || appName;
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
    if (executable) args = ['-title', appName + ' · ' + title, '-message', body, '-open', link];
    else {
      executable = '/usr/bin/osascript';
      args = ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', appName + ' · ' + title, body];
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
    env: { ...process.env, CC_NOTIFICATION_APP_NAME: appName, CC_NOTIFICATION_TITLE: title, CC_NOTIFICATION_BODY: body, CC_NOTIFICATION_LINK: link },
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

async function rewindToMessage({ id, turn, preview }) {
  const { project } = await loadSession(id);
  if (rewindingProjects.has(project) || [...runs.values()].some(run => run.session.project === project && !run.done)) {
    throw new Error('请等这个项目里的回复结束后再回退。');
  }
  if (settingsChanges.has(id)) throw new Error('请等会话设置更新完成后再回退。');
  rewindingProjects.add(project);
  let proc;
  try {
    const session = await loadSession(id);
    const message = Number.isInteger(turn) && turn >= 0 ? session.messages[turn] : null;
    const checkpoint = message?.checkpoint || message?.rewind?.checkpoint;
    if (message?.role !== 'assistant' || message.rewound || message.rewind?.applied ||
        typeof checkpoint !== 'string' || !nativeIdPattern.test(checkpoint)) {
      throw new Error('这轮没有可用的文件检查点，或已经回退。');
    }
    const later = session.messages.slice(turn);
    const known = new Map();
    for (const { rewind } of later) {
      if (!rewind || rewind.applied) continue;
      for (const file of rewind.files) known.set(file.name, file.hash);
    }
    if (!known.size) throw new Error('这个检查点之后没有记录到可回退的文件编辑。');
    proc = procs.get(id);
    if (!proc) {
      proc = await launch(session, true);
      await sendControl(proc, { subtype: 'initialize' });
    }
    clearTimeout(proc.idle);
    const request = { subtype: 'rewind_files', user_message_id: checkpoint };
    const plan = await sendControl(proc, { ...request, dry_run: true }, 30000);
    if (!plan?.canRewind) throw new Error(plan?.error || 'Claude Code 无法读取这个检查点。');
    if (!Array.isArray(plan.filesChanged) || !plan.filesChanged.length) throw new Error('这个检查点没有需要恢复的文件。');
    const files = (await captureRewindFiles(project, plan.filesChanged).catch(() => null))?.sort((a, b) => a.name.localeCompare(b.name));
    if (!files || files.some(file => known.get(file.name) !== file.hash)) {
      throw new Error('有文件已被其他操作修改，或缺少可以核验的记录。请先查看当前 Git 改动。');
    }
    const token = createHash('sha256').update(JSON.stringify([id, turn, checkpoint, session.messages.length, files])).digest('hex');
    if (preview === undefined) return { preview: token, files: files.map(file => file.name) };
    if (preview !== token) throw new Error('文件或会话已变化，请重新预览后再回退。');
    const applied = await sendControl(proc, { ...request, dry_run: false }, 30000);
    if (!applied?.canRewind || applied.skippedLinks) throw new Error(applied?.error || '部分文件可能无法恢复，请查看当前文件。');
    for (const item of later) {
      if (item.rewind) item.rewind.applied = true;
    }
    message.rewound = true;
    await saveSession(session);
    return { applied: true };
  } finally {
    if (proc && procs.get(id) === proc) scheduleIdle(proc);
    rewindingProjects.delete(project);
  }
}

async function gitReview({ id, file }) {
  const { project } = await loadSession(id);
  const runGit = (cwd, args) => exec('git', ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false', ...args], {
    cwd, timeout: 10000, maxBuffer: 2_000_000, windowsHide: true,
  });
  const { stdout: top } = await runGit(project, ['rev-parse', '--show-toplevel']).catch(() => {
    throw new Error('当前项目没有可用的 Git 仓库，请确认 Git 已安装。');
  });
  const root = top.replace(/\r?\n$/, '');
  const { stdout } = await runGit(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']);
  const files = stdout.split('\0').filter(Boolean).map(entry => ({ name: entry.slice(3), status: entry.slice(0, 2) }));
  if (file === undefined) return { root, files };
  const entry = files.find(item => item.name === file);
  if (!entry) throw new Error('该文件的状态已变化，请重新打开 Git 改动。');
  const diffArgs = ['diff', '--no-ext-diff', '--no-textconv', '--no-color'];
  const diff = args => runGit(root, args).then(({ stdout }) => stdout);
  if (entry.status === '??') {
    const untracked = await captureRewindFiles(root, [file]).catch(() => null);
    if (!untracked?.length) return { untracked: '', note: '此未跟踪文件无法安全预览。' };
    const text = await diff([...diffArgs, '--no-index', '--', '/dev/null', file]).catch(error => {
      if (error.code === 1 && typeof error.stdout === 'string') return error.stdout;
      throw error;
    });
    return { untracked: clip(text, 100000) };
  }
  const [staged, working] = await Promise.all([
    entry.status[0] === ' ' ? '' : diff([...diffArgs, '--cached', '--', file]),
    entry.status[1] === ' ' ? '' : diff([...diffArgs, '--', file]),
  ]);
  return { staged: clip(staged, 100000), working: clip(working, 100000) };
}

async function finishRun(run, code) {
  if (run.finishing) return;
  run.finishing = true;
  const { session, proc } = run;
  clearTimeout(run.limit);
  await Promise.all(run.previewWrites || []);
  const written = run.items.filter(item => item.type === 'text').map(item => item.text).join('\n\n').trim();
  if (!written && !run.failed && run.final?.trim()) run.items.push({ type: 'text', text: run.final });
  const notes = run.items.filter(item => item.type === 'note').map(item => item.text).join('\n');
  let text = (!run.failed && run.final) || written || notes;
  const failed = !run.stopped && (code !== 0 || run.failed || !text);
  let note = '';
  if (run.stopped) note = '（已停止）';
  else if (failed) note = run.spawnError || run.final || ('Claude Code 未返回有效回复。' + (proc?.stderr.trim() ? '\n' + proc.stderr.trim().slice(-600) : ''));
  if (note) text = (text ? text + '\n\n' : '') + note;
  const message = { role: 'assistant', text, items: run.items.filter(item => item.type === 'tool' || item.text.trim()) };
  if (run.checkpoint) message.checkpoint = run.checkpoint;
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
    if (procs.get(session.id) === proc) scheduleIdle(proc);
  }
  const next = run.queue.shift();
  if (next) {
    void startRun(session, next, run.queue, run.version + 1);
    return;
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

function scheduleIdle(proc) {
  clearTimeout(proc.idle);
  proc.idle = setTimeout(() => proc.child.kill(), 600_000);
  proc.idle.unref();
}

function sendControl(proc, request, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const request_id = randomUUID();
    const finish = (error, response) => {
      clearTimeout(timeout);
      proc.controls.delete(request_id);
      if (error) reject(error);
      else resolve(response);
    };
    const timeout = setTimeout(() => finish(new Error('Claude Code 未确认请求。')), timeoutMs);
    proc.controls.set(request_id, finish);
    proc.child.stdin.write(JSON.stringify({ type: 'control_request', request_id, request }) + '\n', error => {
      if (error) finish(new Error('无法向 Claude Code 发送请求。'));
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
    if (rewindingProjects.has(session.project)) throw new Error('这个项目正在回退文件。');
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

async function startRun(session, message, queue = [], version = 0) {
  const resume = session.started ?? session.messages.length > 0;
  const turn = session.messages.length;
  session.messages.push(message);
  session.updated = Date.now();
  let proc = procs.get(session.id);
  if (proc && proc.key !== configKey(session)) {
    proc.run = null;
    proc.child.kill();
    procs.delete(session.id);
    proc = null;
  }
  const run = { session, turn, queue, items: [], editPaths: new Map(), editedFiles: new Set(), version, done: false, stopped: false, failed: false, final: null, streaming: new Map(), requests: new Map(), waiters: new Set(), status: '', proc: null };
  runs.set(session.id, run);
  clearTimeout(proc?.idle);
  try {
    await saveSession(session);
    if (proc && procs.get(session.id) !== proc) proc = null;
    proc ??= await launch(session, resume);
    clearTimeout(proc.idle);
    proc.run = run;
    run.proc = proc;
    if (run.stopped) {
      void finishRun(run, 0);
      return;
    }
    run.limit = setTimeout(() => proc.child.kill(), 900_000);
    const images = message.images || [];
    const body = [message.text, ...(message.files || []).map(file => '@' + file.path)].filter(Boolean).join('\n');
    const content = images.length
      ? [...images.map(({ media_type, data }) => ({ type: 'image', source: { type: 'base64', media_type, data } })), ...(body ? [{ type: 'text', text: body }] : [])]
      : body;
    proc.child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n', error => {
      if (error && !run.finishing) {
        run.spawnError = '无法向 Claude Code 发送消息。';
        if (procs.get(session.id) === proc) procs.delete(session.id);
        proc.child.kill();
        void finishRun(run, 1);
      }
    });
  } catch (error) {
    run.spawnError = error.message;
    void finishRun(run, 1);
  }
}

function queuedMessages(run) {
  return (run?.queue || []).map(message => clip(message.text, 140) ||
    [...(message.files || []).map(file => file.name), ...(message.images?.length ? [message.images.length + ' 张图片'] : [])].join('、'));
}

async function submitMessage(id, action) {
  const submission = (submissions.get(id) || Promise.resolve()).catch(() => {}).then(action);
  submissions.set(id, submission);
  try {
    return await submission;
  } finally {
    if (submissions.get(id) === submission) submissions.delete(id);
  }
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
    scanSkills(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), '全局'),
  ]);
  const skills = new Map([...personal, ...project].map(skill => [skill.name, skill]));
  for (const entry of initInfo.get(root)?.skills || []) {
    const name = typeof entry === 'string' ? entry : entry?.name;
    if (typeof name !== 'string' || !name || skills.has(name)) continue;
    skills.set(name, { name, description: clip(entry?.description ?? '', 160), scope: '全局（内置或插件）' });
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
  for (const [scope, file] of [['项目', join(root, 'CLAUDE.md')], ['项目', join(root, '.claude', 'CLAUDE.md')], ['项目（本地）', join(root, 'CLAUDE.local.md')], ['全局', join(homedir(), '.claude', 'CLAUDE.md')]]) {
    const text = await readFile(file, 'utf8').catch(() => null);
    if (text !== null) memory.push({ scope, file, text: clip(text, 6000) });
  }
  const servers = new Map();
  const warnings = [];
  const add = (config, scope) => {
    for (const [name, value] of Object.entries(config?.mcpServers || {})) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      let target = '';
      try { target = value.url ? new URL(value.url).host : basename(String(value.command || '')); } catch {}
      servers.set(name, { name, scope, type: value.type || (value.url ? 'http' : 'stdio'), target });
    }
  };
  const readConfig = async file => {
    try {
      const config = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
      if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Invalid MCP configuration');
      return config;
    } catch (error) {
      if (error.code !== 'ENOENT') warnings.push('无法读取 MCP 配置 ' + file);
      return {};
    }
  };
  const [user, local, skills] = await Promise.all([
    readConfig(join(homedir(), '.claude.json')),
    readConfig(join(root, '.mcp.json')),
    listSkills(root),
  ]);
  add(user, '全局');
  add(user.projects?.[root] || user.projects?.[root.replace(/\\/g, '/')], '项目');
  add(local, '项目');
  const live = new Map((initInfo.get(root)?.mcp || []).map(entry => [entry.name, entry.status]));
  const mcp = [...servers.values()].sort((a, b) => a.name.localeCompare(b.name))
    .map(item => ({ ...item, status: live.get(item.name) || '' }));
  // The page filters by level; scope stays as the detailed label.
  const level = item => ({ ...item, level: item.scope.startsWith('项目') ? 'project' : 'global' });
  return { memory: memory.map(level), skills: skills.map(level), mcp: mcp.map(level), warnings };
}

const safeName = name => basename(String(name)).replace(/[^\p{L}\p{N}._-]/gu, '_').slice(0, 80) || 'file';

async function readInterface(displayedRevision) {
  const source = await readFile(new URL('./chat.html', import.meta.url), 'utf8');
  const revision = createHash('sha256').update(source).digest('hex');
  if (revision === displayedRevision) return { revision };
  const api = JSON.stringify({ base: localBase, token: (await localConfig()).token }).replace(/"/g, '&quot;');
  return { revision, html: source.replace('__CC_INTERFACE_REVISION__', revision).replace('__CC_LOCAL_API__', () => api) };
}

async function inputTrace({ view, events }) {
  const until = Number(await readFile(inputTraceControl, 'utf8').catch(() => '0'));
  if (!Number.isSafeInteger(until) || until <= Date.now()) return { until: 0 };
  if (typeof view === 'string' && /^[a-z0-9]{1,12}$/.test(view) && Array.isArray(events)) {
    const rows = events.slice(-120).filter(event => event && inputTraceTypes.has(event.type) && Number.isSafeInteger(event.at))
      .map(({ type, at, focused, editor, hidden, composing }) =>
        JSON.stringify({ view, type, at, focused: Boolean(focused), editor: Boolean(editor), hidden: Boolean(hidden), composing: Boolean(composing) }));
    if (rows.length) await appendFile(inputTraceLog, rows.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 });
  }
  return { until };
}

async function call(name, args) {
  switch (name) {
    case 'input_trace':
      return await inputTrace(args);
    case 'record_clipboard':
      return await mutateClipboard(() => recordClipboard(args.text));
    case 'set_clipboard_limit':
      return await mutateClipboard(() => setClipboardLimit(args.limit));
    case 'list_clipboard': {
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      const search = query.toLowerCase();
      const limit = await readClipboardLimit();
      const recent = (await clipboardEntries()).slice(0, limit);
      const entries = await Promise.all(recent.map(async entry => {
        const text = await readFile(join(clipboardDirectory, entry), 'utf8').catch(error => {
          if (error.code === 'ENOENT') return null;
          throw error;
        });
        if (text === null || (search && !text.toLowerCase().includes(search))) return null;
        return { entry, preview: clip(text, 180) };
      }));
      return { query, limit, count: recent.length, entries: entries.filter(Boolean) };
    }
    case 'read_clipboard_entry': {
      if (!validateClipboardId(args.entry) ||
          !(await clipboardEntries()).slice(0, await readClipboardLimit()).includes(args.entry)) throw new Error('这条剪贴板记录已过期。');
      return { text: await readFile(join(clipboardDirectory, args.entry), 'utf8') };
    }
    case 'delete_clipboard_entry': {
      if (!validateClipboardId(args.entry)) throw new Error('无效的剪贴板记录。');
      await mutateClipboard(() => removeClipboardEntry(args.entry));
      return {};
    }
    case 'delete_clipboard_entries': {
      if (!Array.isArray(args.entries) || !args.entries.length || !args.entries.every(validateClipboardId)) throw new Error('无效的剪贴板记录。');
      return await mutateClipboard(async () => {
        const entries = [...new Set(args.entries)];
        const results = await Promise.allSettled(entries.map(removeClipboardEntry));
        const deleted = entries.filter((_, index) => results[index].status === 'fulfilled');
        return { deleted, failed: entries.length - deleted.length };
      });
    }
    case 'set_project_collapsed':
      await setProjectCollapsed(args.project, args.collapsed);
      return {};
    case 'list_native_sessions':
      return await listNativeSessions(args.query);
    case 'import_native_session':
      return await importNativeSession(args.id);
    case 'list_codex_sessions':
      return await listCodexSessions(args.query);
    case 'import_codex_session':
      return await importCodexSession(args.id);
    case 'rewind_last_turn':
      return await rewindLastTurn(args);
    case 'rewind_to_message':
      return await rewindToMessage(args);
    case 'git_review':
      return await gitReview(args);
    case 'read_tool_image': {
      if (typeof args.id !== 'string' || !/^[a-f0-9-]{36}$/i.test(args.id)) throw new Error('无效的会话 ID。');
      const match = typeof args.image === 'string' && /^[a-f0-9-]{36}\.(png|jpeg|gif|webp)$/i.exec(args.image);
      if (!match) throw new Error('无效的图像编号。');
      const data = await readFile(join(uploads, args.id, 'tool-images', args.image));
      return { mediaType: 'image/' + match[1].toLowerCase(), data: data.toString('base64') };
    }
    case 'read_interface':
      return await readInterface(args.revision);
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
      const run = runs.get(args.id);
      if (run?.done === false) return { session: run.session, running: true, queued: queuedMessages(run) };
      const loaded = await loadSession(args.id);
      const latest = runs.get(args.id);
      if (latest?.done === false) return { session: latest.session, running: true, queued: queuedMessages(latest) };
      return { session: loaded, running: false, queued: [] };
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
      if (args.mode !== undefined && !modes.includes(args.mode)) throw new Error('不支持的权限模式。');
      if (args.model !== undefined && !models.includes(args.model)) throw new Error('不支持的模型。');
      if (args.effort !== undefined && !efforts.includes(args.effort)) throw new Error('不支持的思考强度。');
      return submitMessage(id, async () => {
        if (settingsChanges.has(id)) throw new Error('会话设置正在更新。');
        const loaded = args.id
          ? await loadSession(id)
          : { id, project: await resolveProject(args.project), title: message.slice(0, 60) || '[文件]', messages: [], started: false };
        if (rewindingProjects.has(loaded.project)) throw new Error('这个项目正在撤销文件改动。');
        const saved = [];
        if (files.length) {
          const folder = join(uploads, id);
          await mkdir(folder, { recursive: true });
          for (const file of files) {
            const path = join(folder, randomUUID() + '-' + safeName(file.name));
            await writeFile(path, Buffer.from(file.data, 'base64'));
            saved.push({ name: file.name.slice(0, 120), path });
          }
        }
        const run = runs.get(id);
        const session = run && (!run.done || run.session.messages.length > loaded.messages.length) ? run.session : loaded;
        if (rewindingProjects.has(session.project)) throw new Error('这个项目正在撤销文件改动。');
        if (settingsChanges.has(id)) throw new Error('会话设置正在更新。');
        const turn = { role: 'user', text: message, ...(images.length ? { images } : {}), ...(saved.length ? { files: saved } : {}) };
        if (run?.done === false) {
          run.queue.push(turn);
          bump(run);
          return { id, queued: true };
        }
        if (args.mode !== undefined) session.mode = args.mode;
        if (args.model !== undefined) session.model = args.model;
        if (args.effort !== undefined) session.effort = args.effort;
        await startRun(session, turn, [], (run?.version ?? -1) + 1);
        return { id, queued: false };
      });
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
      openWithSystem(await resolveProject(args.project));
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
      if (!run.done && run.version === args.version && (args.turn === undefined || run.turn === args.turn)) {
        await waitChange(run, Number.isSafeInteger(args.wait) ? Math.min(Math.max(args.wait, 0), 25000) : 1500);
      }
      const latest = runs.get(args.id) || run;
      const changedTurn = args.turn !== latest.turn;
      return {
        done: latest.done, version: latest.version, status: latest.status, turn: latest.turn, stopping: latest.stopped, queued: queuedMessages(latest),
        ...(changedTurn ? { messages: latest.session.messages.slice(0, latest.turn + 1) } : {}),
        ...(changedTurn || latest.version !== args.version ? { items: latest.items, pending: pendingOf(latest), context: latest.context } : {}),
      };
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
    case 'stop_message':
    case 'stop_turn': {
      if (name === 'stop_turn' && (!Number.isInteger(args.turn) || args.turn < 0)) throw new Error('无法识别要停止的回复。');
      const run = runs.get(args.id);
      if (!run || run.finishing || (name === 'stop_turn' && run.turn !== args.turn)) return { stopped: false };
      if (run.stopped) return { stopped: true };
      run.stopped = true;
      run.requests.clear();
      bump(run);
      const child = run.proc?.child;
      child?.stdin.write(JSON.stringify({ type: 'control_request', request_id: randomUUID(), request: { subtype: 'interrupt' } }) + '\n');
      setTimeout(() => { if (!run.done) child?.kill(); }, 3000).unref();
      return { stopped: true };
    }
    case 'delete_session':
      if (submissions.has(args.id) || runs.get(args.id)?.done === false) throw new Error('这一会话正在处理消息。');
      if (rewindingProjects.has((await loadSession(args.id)).project)) throw new Error('这个项目正在回退文件。');
      if (submissions.has(args.id) || runs.get(args.id)?.done === false) throw new Error('这一会话正在处理消息。');
      procs.get(args.id)?.child.kill();
      await unlink(join(directory, args.id + '.json'));
      await rm(join(uploads, args.id), { recursive: true, force: true });
      return {};
    case 'rename_session': {
      if (runs.get(args.id)?.done === false) throw new Error('回复进行中，暂时不能重命名。');
      const title = typeof args.title === 'string' ? args.title.trim().slice(0, 80) : '';
      if (!title) throw new Error('名称不能为空。');
      const session = await loadSession(args.id);
      if (rewindingProjects.has(session.project)) throw new Error('这个项目正在回退文件。');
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
      return { resources: [{ uri: resourceUri, name: appName, mimeType }] };
    case 'resources/templates/list':
      return { resourceTemplates: [] };
    case 'resources/read':
      if (params.uri !== resourceUri && !previousResourceUri.test(params.uri)) throw new Error('Unknown resource');
      // The page talks to the service directly, so replace an outdated one before serving the page.
      await ensureLocalServer().catch(() => {});
      return {
        contents: [{
          uri: params.uri,
          mimeType,
          text: (await readInterface()).html,
          _meta: {
            ui: { csp: { connectDomains: [localBase] } },
            'openai/widgetCSP': { connect_domains: [localBase] },
            'openai/ui': {
              preferredDisplayMode: 'fullscreen', availableDisplayModes: ['inline', 'fullscreen'],
              permissions: { loopbackNetwork: {} },
            },
          },
        }],
      };
    case 'tools/call':
      try {
        return { content: [], structuredContent: await forward(params.name, params.arguments || {}) };
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: error.message }] };
      }
    default:
      throw Object.assign(new Error('Method not found'), { code: -32601 });
  }
}

let localConfigLoad;
function localConfig() {
  localConfigLoad ??= (async () => {
    await mkdir(join(directory, '..'), { recursive: true });
    const temporary = localConfigFile + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temporary, JSON.stringify({ token: randomBytes(32).toString('hex') }), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      await link(temporary, localConfigFile).catch(error => {
        if (error.code !== 'EEXIST') throw error;
      });
    } finally {
      await unlink(temporary).catch(() => {});
    }
    const config = JSON.parse(await readFile(localConfigFile, 'utf8'));
    if (typeof config.token !== 'string' || !/^[a-f0-9]{64}$/.test(config.token)) throw new Error('本机 CC 服务配置无效，请删除 ' + localConfigFile + ' 后重试。');
    return config;
  })().catch(error => {
    localConfigLoad = undefined;
    throw error;
  });
  return localConfigLoad;
}

const sourceRevision = async () => createHash('sha256').update(await readFile(serverSource)).digest('hex');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function localRequest(method, path, body, timeout) {
  const { token } = await localConfig();
  const data = body === undefined ? '' : JSON.stringify(body);
  return await new Promise((resolve, reject) => {
    const request = httpRequest(localBase + path, {
      method,
      headers: { authorization: 'Bearer ' + token, ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}) },
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => {
        let payload = null;
        try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
        resolve({ status: response.statusCode, payload });
      });
    });
    request.setTimeout(timeout, () => request.destroy(Object.assign(new Error('本机 CC 服务没有响应。'), { code: 'ETIMEDOUT' })));
    request.on('error', reject);
    request.end(data);
  });
}

async function startLocalServer() {
  const health = await localRequest('GET', '/api/health', undefined, 3000).catch(() => null);
  if (health) {
    if (health.payload?.app !== appName) throw new Error(`端口 ${localPort} 已被其他程序占用，可在 .mcp.json 里用 CC_SIDEBAR_PORT 换一个端口。`);
    if (health.status !== 200) throw new Error('本机 CC 服务的访问令牌不一致，请运行重载脚本重启服务。');
    if (health.payload.running || health.payload.revision === await sourceRevision()) return;
    // An idle service started from an older server.mjs is replaced; a busy one keeps running.
    await localRequest('POST', '/api/shutdown', undefined, 3000).catch(() => {});
    for (let attempt = 0; attempt < 50 && await localRequest('GET', '/api/health', undefined, 500).then(() => true, () => false); attempt++) await sleep(100);
  }
  // The service writes its own log. On Windows a child inherits every inheritable handle of its parent,
  // including the Codex stdio pipe, so it is started through Start-Process, which inherits none.
  if (process.platform === 'win32') {
    const quote = value => "'" + value.replace(/'/g, "''") + "'";
    const command = `Start-Process -WindowStyle Hidden -FilePath ${quote(process.execPath)} -ArgumentList ${quote(`"${serverSource}" --serve`)}`;
    await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true, timeout: 15000 });
  } else {
    spawn(process.execPath, [serverSource, '--serve'], { detached: true, stdio: 'ignore' }).unref();
  }
  for (let attempt = 0; attempt < 100; attempt++) {
    await sleep(100);
    const ready = await localRequest('GET', '/api/health', undefined, 1000).catch(() => null);
    if (ready?.status === 200 && ready.payload?.app === appName) return;
  }
  throw new Error('本机 CC 服务没有启动，详见 ' + localLogFile + '。');
}

let localServer;
function ensureLocalServer() {
  localServer ??= startLocalServer().catch(error => {
    localServer = undefined;
    throw error;
  });
  return localServer;
}

async function forward(name, args) {
  for (let attempt = 0; ; attempt++) {
    await ensureLocalServer();
    let response;
    try {
      response = await localRequest('POST', '/api/call', { name, arguments: args }, name === 'pick_folder' ? 620000 : 125000);
    } catch (error) {
      if (attempt || error.code !== 'ECONNREFUSED') throw error;
      localServer = undefined;
      continue;
    }
    if (typeof response.payload?.error === 'string') throw new Error(response.payload.error);
    if (response.status !== 200) throw new Error('本机 CC 服务返回了 HTTP ' + response.status + '。');
    return response.payload.result;
  }
}

function readBody(request, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', chunk => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求内容过大。'));
        request.destroy();
      } else chunks.push(chunk);
    });
    request.on('error', reject);
    request.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new Error('请求内容不是有效的 JSON。')); }
    });
  });
}

const serviceLog = text => appendFile(localLogFile, new Date().toISOString() + ' ' + text + '\n', 'utf8').catch(() => {});

async function serveLocal() {
  process.on('uncaughtException', error => serviceLog(error.stack || String(error)).finally(() => process.exit(1)));
  process.on('unhandledRejection', error => void serviceLog('Unhandled rejection: ' + (error?.stack || error)));
  const { token } = await localConfig();
  const revision = await sourceRevision();
  const expected = Buffer.from(token);
  const authorized = value => {
    const given = Buffer.from(typeof value === 'string' ? value : '');
    return given.length === expected.length && timingSafeEqual(given, expected);
  };
  // The bearer token is the only credential, so any origin (Codex iframes use an opaque one) may call the API.
  const cors = {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'authorization, content-type',
    'access-control-allow-methods': 'GET, POST',
    'access-control-allow-private-network': 'true',
    'access-control-max-age': '600',
  };
  const send = (response, status, payload) => {
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...cors });
    response.end(JSON.stringify(payload));
  };
  const active = () => submissions.size + [...runs.values()].filter(run => !run.done).length;
  // The page embeds the API token. Other sites cannot read it: the Host check blocks DNS rebinding,
  // the page has no CORS headers, and it refuses to be framed.
  const page = async (request, response, url) => {
    if (url.searchParams.has('token')) {
      url.searchParams.delete('token');
      response.writeHead(303, { location: url.pathname + url.search, 'cache-control': 'no-store' });
      return response.end();
    }
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
      'x-frame-options': 'DENY', 'content-security-policy': "frame-ancestors 'none'", 'referrer-policy': 'no-referrer',
    });
    response.end((await readInterface()).html);
  };
  const server = createServer(async (request, response) => {
    try {
      // Rejecting other Host headers blocks DNS rebinding from web pages.
      if (!localHosts.has(request.headers.host)) return send(response, 403, { error: 'Forbidden host.' });
      const url = new URL(request.url, localBase);
      if (request.method === 'OPTIONS') {
        response.writeHead(204, cors);
        return response.end();
      }
      if (url.pathname === '/' && request.method === 'GET') return await page(request, response, url);
      if (!url.pathname.startsWith('/api/')) return send(response, 404, { error: 'Not found.' });
      if (!authorized(/^Bearer (\S+)$/.exec(request.headers.authorization || '')?.[1])) return send(response, 401, { app: appName, error: '本机 CC 服务的访问令牌无效。' });
      if (url.pathname === '/api/health' && request.method === 'GET') return send(response, 200, { app: appName, revision, running: active() });
      if (url.pathname === '/api/shutdown' && request.method === 'POST') {
        if (active()) return send(response, 409, { error: 'Claude Code 仍在回复，稍后再重启本机服务。' });
        send(response, 200, {});
        server.close();
        setTimeout(() => process.exit(0), 100);
        return;
      }
      if (url.pathname === '/api/call' && request.method === 'POST') {
        const { name, arguments: args } = await readBody(request, 64_000_000);
        try {
          return send(response, 200, { result: await call(name, args || {}) });
        } catch (error) {
          return send(response, 200, { error: error.message });
        }
      }
      send(response, 404, { error: 'Not found.' });
    } catch (error) {
      if (response.headersSent) response.destroy();
      else send(response, 400, { error: error.message });
    }
  });
  server.requestTimeout = 0;
  server.on('error', error => {
    serviceLog(error.code === 'EADDRINUSE' ? `Port ${localPort} is already in use.` : error.stack || String(error)).finally(() => process.exit(1));
  });
  server.listen(localPort, '127.0.0.1', () => void serviceLog('codex-cc listening on ' + localBase));
}

const killAll = () => { for (const proc of procs.values()) proc.child.kill(); };
process.on('exit', killAll);

if (process.argv.includes('--serve')) {
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(0));
  await serveLocal();
} else if (process.argv.includes('--open')) {
  await ensureLocalServer();
  openWithSystem(localBase + '/');
} else {
  for await (const line of createInterface({ input: process.stdin })) {
    let request;
    try { request = JSON.parse(line); } catch { continue; }
    if (!Object.hasOwn(request, 'id')) continue;
    const respond = payload => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...payload }) + '\n');
    void handle(request).then(result => respond({ result }), error => respond({ error: { code: error.code === -32601 ? -32601 : -32603, message: error.message } }));
  }
  killAll();
  process.exit(0);
}
