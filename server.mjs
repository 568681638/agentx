import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { once } from 'node:events';
import { access, appendFile, cp, link, lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { claudeId, createClaudeAgent, nativeIdPattern, sdkCheckpointEnvironment } from './agents/claude.mjs';
import { createCodexAgent } from './agents/codex.mjs';
import { clip, rawStore } from './agents/shared.mjs';
import { normalizeRemote, normalizeSshProfile, parseSshCommand, readSshConfigHosts, remoteLabel, runRemote, shellQuote, testRemote,
  hashRemote, listRemote, readRemote, writeRemote, gitRemoteDiff, gitRemoteStatus,
  createRemoteFile, createRemoteDir, removeRemotePath, renameRemotePath,
  closeRemoteChannels } from './remote.mjs';
import { createTerminals } from './terminal.mjs';

const resourceUri = 'ui://claude-code/chat.html';
const appName = 'uni-agent';
const turnLimitMinutes = () => Math.round((Number(process.env.CC_SIDEBAR_TURN_TIMEOUT_MS) > 0 ? Number(process.env.CC_SIDEBAR_TURN_TIMEOUT_MS) : 0) / 60000);
// Codex can reuse an app descriptor from another worker during an update.
const previousResourceUri = /^ui:\/\/claude-code\/chat-v(?:[2-9]|10)\.html$/;
const mimeType = 'text/html;profile=mcp-app';
// CC_SIDEBAR_HOME lets a development copy keep its own sessions, uploads and token.
const directory = join(process.env.CC_SIDEBAR_HOME || join(process.env.LOCALAPPDATA || homedir(), 'ClaudeCodeSidebar'), 'sessions');
const projectsFile = join(directory, '..', 'projects.json');
const namesFile = join(directory, '..', 'project-names.json');
const layoutFile = join(directory, '..', 'project-layout.json');
const remotesFile = join(directory, '..', 'project-remotes.json');
const sshProfilesFile = join(directory, '..', 'ssh-profiles.json');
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
const imageTypes = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const runs = new Map();
// A notification click asks the already-open page to switch sessions. The action
// is stored until a page polls for it, so it also works while the app starts up.
let pendingUiAction = null;
const submissions = new Map();
const sessionWrites = new Map();
const settingsChanges = new Set();
const rewindingProjects = new Set();
const exec = promisify(execFile);
const initInfo = new Map();
const raw = rawStore(uploads);
const terminals = createTerminals();
const agents = {
  claude: createClaudeAgent({ uploads, bump, finishRun, saveToolImages, initInfo, raw, projectContext: project => projectAgentContext(project) }),
  codex: createCodexAgent({ uploads, bump, finishRun, raw, projectContext: project => projectAgentContext(project) }),
};
const { procs } = agents.claude;
const fileCache = new Map();
const icons = [{
  src: 'data:image/png;base64,' + await readFile(new URL('./assets/uni-agent.png', import.meta.url), 'base64'),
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
    ['list_agents', {}],
    ['take_ui_action', {}],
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
    ['git_review', { id: { type: 'string' }, file: { type: 'string' }, root: { enum: ['local', 'remote'] } }],
    ['git_status', { project: { type: 'string' }, root: { enum: ['local', 'remote'] } }],
    ['git_diff', { project: { type: 'string' }, file: { type: 'string' }, root: { enum: ['local', 'remote'] } }],
    ['list_dir', { project: { type: 'string' }, path: { type: 'string' }, root: { enum: ['local', 'remote'] } }],
    ['read_project_file', { project: { type: 'string' }, path: { type: 'string' }, base64: { type: 'boolean' }, root: { enum: ['local', 'remote'] } }],
    ['write_project_file', { project: { type: 'string' }, path: { type: 'string' }, text: { type: 'string' }, hash: { type: 'string' }, eol: { enum: ['lf', 'crlf'] }, bom: { type: 'boolean' }, force: { type: 'boolean' }, root: { enum: ['local', 'remote'] } }],
    ['create_project_file', { project: { type: 'string' }, path: { type: 'string' }, root: { enum: ['local', 'remote'] } }],
    ['create_project_dir', { project: { type: 'string' }, path: { type: 'string' }, root: { enum: ['local', 'remote'] } }],
    ['delete_project_path', { project: { type: 'string' }, path: { type: 'string' }, root: { enum: ['local', 'remote'] } }],
    ['rename_project_path', { project: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, root: { enum: ['local', 'remote'] } }],
    ['reveal_project_path', { project: { type: 'string' }, path: { type: 'string' } }],
    ['get_project_remote', { project: { type: 'string' } }],
    ['set_project_remote', { project: { type: 'string' }, remote: { type: 'object' } }],
    ['remove_project_remote', { project: { type: 'string' } }],
    ['test_project_remote', { remote: { type: 'object' } }],
    ['list_ssh_profiles', {}],
    ['save_ssh_profile', { profile: { type: 'object' } }],
    ['delete_ssh_profile', { id: { type: 'string' } }],
    ['resolve_terminal_path', { project: { type: 'string' }, root: { enum: ['local', 'remote'] }, cwd: { type: 'string' }, text: { type: 'string' } }],
    ['read_path_file', { project: { type: 'string' }, path: { type: 'string' }, base64: { type: 'boolean' }, media: { type: 'boolean' }, root: { enum: ['local', 'remote'] } }],
    ['write_path_file', { project: { type: 'string' }, path: { type: 'string' }, text: { type: 'string' }, hash: { type: 'string' }, eol: { enum: ['lf', 'crlf'] }, bom: { type: 'boolean' }, force: { type: 'boolean' }, root: { enum: ['local', 'remote'] } }],
    ['terminal_open', { project: { type: 'string' }, root: { enum: ['local', 'remote'] }, cwd: { type: 'string' }, cols: { type: 'integer' }, rows: { type: 'integer' } }],
    ['terminal_input', { id: { type: 'string' }, data: { type: 'string' } }],
    ['terminal_resize', { id: { type: 'string' }, cols: { type: 'integer' }, rows: { type: 'integer' } }],
    ['terminal_run', { id: { type: 'string' }, command: { type: 'string' } }],
    ['terminal_poll', { id: { type: 'string' }, offset: { type: 'number' }, wait: { type: 'integer' } }],
    ['terminal_interrupt', { id: { type: 'string' } }],
    ['terminal_close', { id: { type: 'string' } }],
    ['read_session', { id: { type: 'string' } }],
    ['send_message', { id: { type: 'string' }, project: { type: 'string' }, message: { type: 'string' }, images: { type: 'array' }, files: { type: 'array' }, agent: { type: 'string' }, mode: { type: 'string' }, model: { type: 'string' }, effort: { type: 'string' } }],
    ['set_session_option', { id: { type: 'string' }, option: { enum: ['agent', 'mode', 'model', 'effort'] }, value: { type: 'string' } }],
    ['answer_permission', { id: { type: 'string' }, request: { type: 'string' }, allow: { type: 'boolean' }, always: { type: 'boolean' }, answers: { type: 'object' } }],
    ['add_project', { project: { type: 'string' } }],
    ['remove_project', { project: { type: 'string' } }],
    ['pick_folder', {}],
    ['open_folder', { project: { type: 'string' } }],
    ['open_external', { url: { type: 'string' } }],
    ['rename_project', { project: { type: 'string' }, name: { type: 'string' } }],
    ['poll_events', { id: { type: 'string' }, version: { type: 'number' }, turn: { type: 'integer' } }],
    ['stop_message', { id: { type: 'string' } }],
    ['stop_turn', { id: { type: 'string' }, turn: { type: 'integer', minimum: 0 } }],
    ['delete_session', { id: { type: 'string' } }],
    ['rename_session', { id: { type: 'string' }, title: { type: 'string' } }],
    ['fork_session', { id: { type: 'string' }, turn: { type: 'integer', minimum: 0 }, agent: { type: 'string' } }],
    ['list_files', { project: { type: 'string' }, query: { type: 'string' } }],
    ['list_commands', { project: { type: 'string' } }],
    ['project_info', { project: { type: 'string' } }],
  ].map(([name, properties]) => ({
    name,
    inputSchema: { type: 'object', properties },
    _meta: { ui: { visibility: ['app'] } },
  })),
];

const sessionBackups = join(directory, '..', 'sessions-v1-backup');
const checkedBackups = new Set();

// Version 2 keeps one transcript per session and records which native agent sessions have seen it.
// Older sessions were plain Claude Code sessions whose ID is the Claude session ID.
function upgradeSession(session) {
  if (session.version === 2) return session;
  const { started, ...rest } = session;
  const native = (started ?? session.messages?.length > 0) ? { claude: { id: session.id, synced: session.messages.length } } : {};
  return { ...rest, version: 2, agent: 'claude', options: {}, native,
    messages: (session.messages || []).map(message => message.role === 'assistant' && !message.agent ? { ...message, agent: 'claude' } : message) };
}

async function loadSession(id) {
  if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/i.test(id)) throw new Error('无效的会话 ID。');
  return upgradeSession(JSON.parse(await readFile(join(directory, id + '.json'), 'utf8')));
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
    if (!checkedBackups.has(session.id)) {
      // Keep the original version 1 file before it is first rewritten in the new format.
      const previous = await readFile(target, 'utf8').catch(() => null);
      if (previous !== null && JSON.parse(previous).version !== 2) {
        await mkdir(sessionBackups, { recursive: true });
        await writeFile(join(sessionBackups, session.id + '.json'), previous, { encoding: 'utf8', flag: 'wx' }).catch(error => {
          if (error.code !== 'EEXIST') throw error;
        });
      }
      checkedBackups.add(session.id);
    }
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

const agentOf = id => agents[id] || agents.claude;

// Native sessions that an app session is actively continuing are not offered for import again.
async function ownedNativeIds(agent) {
  const owned = new Set((await readdir(directory).catch(() => [])).filter(name => name.endsWith('.json')).map(name => name.slice(0, -5).toLowerCase()));
  for (const session of await allSessions()) {
    const id = session.native?.[agent]?.id;
    if (typeof id === 'string') owned.add(id.toLowerCase());
  }
  return owned;
}

async function listHistory(agent, query) {
  return await agentOf(agent).listHistory(query, await ownedNativeIds(agent));
}

// Imported history becomes an ordinary session. The source agent resumes its own native session;
// any other agent receives the fine-converted transcript the first time it is used.
async function importSession(agent, id) {
  if (typeof id !== 'string' || !nativeIdPattern.test(id)) throw new Error('无效的会话 ID。');
  if (agent === 'codex') id = id.toLowerCase();
  const exists = await loadSession(id).then(() => true, error => error.code === 'ENOENT' ? false : Promise.reject(error));
  if (exists || (await ownedNativeIds(agent)).has(id.toLowerCase())) return { id, imported: false };
  const chat = await agentOf(agent).readHistory(id);
  const project = await resolveProject(chat.project).catch(() => {
    throw new Error('会话的项目目录已不存在：' + chat.project);
  });
  const items = chat.messages.flatMap(message => message.items || []);
  // Tool output and images live in their own files, so the transcript stays small.
  await saveImportedImages(id, items);
  await raw.save(id, items).catch(error => void serviceLog('Could not save imported tool details: ' + error.message));
  const session = {
    version: 2, id, title: chat.title, project, updated: chat.updated || Date.now(), agent,
    mode: 'manual', model: '', effort: '', options: {}, native: { [agent]: chat.native },
    messages: chat.messages, importedFrom: { agent, id },
  };
  await mkdir(directory, { recursive: true });
  const target = join(directory, id + '.json');
  const temporary = target + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, JSON.stringify(session), 'utf8');
  try {
    await link(temporary, target);
    checkedBackups.add(id);
    return { id, imported: true };
  } catch (error) {
    if (error.code === 'EEXIST') return { id, imported: false };
    throw error;
  } finally {
    await unlink(temporary);
  }
}

// A fork is an independent copy of the transcript up to one reply. Both sessions keep going on
// their own: the fork gets fresh native agent sessions, so the branches never write to each other.
async function forkSession({ id, turn, agent }) {
  if (settingsChanges.has(id) || submissions.has(id) || runs.get(id)?.done === false) throw new Error('回复进行中，暂时不能分叉。');
  const source = await loadSession(id);
  if (rewindingProjects.has(source.project)) throw new Error('这个项目正在回退文件。');
  if (!source.messages.length) throw new Error('这个会话还没有内容，无法分叉。');
  if (turn !== undefined && (!Number.isInteger(turn) || turn < 0 || turn >= source.messages.length)) throw new Error('无法识别要分叉的位置。');
  if (agent !== undefined && !Object.hasOwn(agents, agent)) throw new Error('不支持的 agent。');
  const forkId = randomUUID();
  // File checkpoints belong to the source's Claude session and cannot be used from the fork.
  const messages = structuredClone(source.messages.slice(0, turn === undefined ? source.messages.length : turn + 1))
    .map(message => {
      const copy = { ...message };
      delete copy.checkpoint;
      delete copy.rewind;
      return copy;
    });
  const from = join(uploads, source.id);
  const to = join(uploads, forkId);
  // Attachments and complete tool details are copied, so the fork keeps working if the source is deleted.
  const copied = await cp(from, to, { recursive: true, force: false }).then(() => true, error => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  if (copied) for (const message of messages) for (const file of message.files || []) {
    if (typeof file.path === 'string' && file.path.startsWith(from + sep)) file.path = to + file.path.slice(from.length);
  }
  const fork = {
    version: 2, id: forkId, title: Array.from(source.title || '未命名会话').slice(0, 70).join('') + '（分叉）',
    project: source.project, updated: Date.now(),
    agent: source.agent, mode: source.mode, model: source.model, effort: source.effort,
    ...(source.resolved ? { resolved: source.resolved } : {}),
    options: structuredClone(source.options || {}), native: {}, messages,
    ...(source.usage?.cost ? { usage: { cost: source.usage.cost } } : {}),
  };
  if (agent !== undefined) switchAgent(fork, agent);
  await saveSession(fork);
  return { id: forkId, title: fork.title, agent: fork.agent };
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

// Project remotes are keyed by the canonical local project path. The local folder stays
// the project identity for sessions; the remote is an optional second view of the same work.
async function readProjectRemotes() {
  try {
    const value = JSON.parse(await readFile(remotesFile, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

let remoteWrites = Promise.resolve();
function writeProjectRemotes(value) {
  const update = remoteWrites.then(async () => {
    await mkdir(directory, { recursive: true });
    const temporary = remotesFile + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temporary, JSON.stringify(value, null, 2), 'utf8');
      await rename(temporary, remotesFile);
    } finally {
      await unlink(temporary).catch(() => {});
    }
  });
  remoteWrites = update.catch(() => {});
  return update;
}

async function projectRemote(project) {
  const map = await readProjectRemotes();
  const value = map[project];
  if (!value) return null;
  try {
    return normalizeRemote(value);
  } catch {
    return null;
  }
}

async function requireProjectRemote(project) {
  const root = await resolveProject(project);
  const remote = await projectRemote(root);
  if (!remote) throw new Error('这个项目还没有绑定远程目录。');
  return remote;
}

async function setProjectRemote(project, value) {
  const root = await resolveProject(project);
  const remote = normalizeRemote(value);
  const map = await readProjectRemotes();
  map[root] = remote;
  await writeProjectRemotes(map);
  return { project: root, remote, label: remoteLabel(remote) };
}

async function removeProjectRemote(project) {
  const root = await resolveProject(project);
  const map = await readProjectRemotes();
  if (!map[root]) return { removed: false };
  delete map[root];
  await writeProjectRemotes(map);
  return { removed: true };
}

// ---------- 全局 SSH 配置缓存 ----------
// Saved once, applied to any project. Entries from ~/.ssh/config are shown as
// suggestions but are not written to the cache until the user saves them.
async function readSshProfiles() {
  try {
    const value = JSON.parse(await readFile(sshProfilesFile, 'utf8'));
    return Array.isArray(value?.profiles) ? value.profiles : [];
  } catch {
    return [];
  }
}

let sshProfileWrites = Promise.resolve();
function writeSshProfiles(profiles) {
  const update = sshProfileWrites.then(async () => {
    await mkdir(directory, { recursive: true });
    const temporary = sshProfilesFile + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temporary, JSON.stringify({ profiles }, null, 2), 'utf8');
      await rename(temporary, sshProfilesFile);
    } finally {
      await unlink(temporary).catch(() => {});
    }
  });
  sshProfileWrites = update.catch(() => {});
  return update;
}

function sshProfileKey(profile) {
  return profile.kind === 'alias'
    ? 'alias:' + profile.alias
    : ['manual', profile.user || '', profile.host, profile.port || 22, profile.identityFile || ''].join(':');
}

async function listSshProfiles() {
  const saved = (await readSshProfiles())
    .map(profile => {
      try {
        return { ...normalizeSshProfile(profile), source: 'saved' };
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  const known = new Set(saved.map(sshProfileKey));
  let suggested = [];
  try {
    suggested = (await readSshConfigHosts()).filter(profile => !known.has(sshProfileKey(profile)));
  } catch {
    suggested = [];
  }
  return { profiles: [...saved, ...suggested] };
}

async function saveSshProfile(value) {
  if (!value || typeof value !== 'object') throw new Error('SSH 配置无效。');
  // The sidebar accepts a pasted ssh command; split it here so the browser and
  // the stored profile agree on host/user/port.
  let input = value;
  if (typeof value.command === 'string' && value.command.trim()) {
    input = { ...parseSshCommand(value.command), name: typeof value.name === 'string' ? value.name.trim() : '' };
  }
  if (typeof input.name !== 'string' || !input.name.trim()) {
    const target = input.kind === 'alias'
      ? input.alias
      : (input.user ? input.user + '@' : '') + input.host + (input.port && input.port !== 22 ? ':' + input.port : '');
    input = { ...input, name: String(target || 'SSH').slice(0, 64) };
  }
  const profile = normalizeSshProfile(input);
  const profiles = (await readSshProfiles()).filter(item => item && typeof item === 'object');
  const index = profiles.findIndex(item => item.id === profile.id || item.name === profile.name);
  if (index >= 0) {
    profile.id = typeof profiles[index].id === 'string' ? profiles[index].id : profile.id;
    profiles[index] = profile;
  } else {
    profiles.push(profile);
  }
  await writeSshProfiles(profiles);
  return { profile, ...(await listSshProfiles()) };
}

async function deleteSshProfile(id) {
  if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/i.test(id)) throw new Error('只能删除应用里保存的 SSH 配置。');
  const profiles = (await readSshProfiles()).filter(item => item && typeof item === 'object');
  const next = profiles.filter(item => item.id !== id);
  if (next.length !== profiles.length) await writeSshProfiles(next);
  return { deleted: next.length !== profiles.length, ...(await listSshProfiles()) };
}

// Extra system context for a new agent process/thread. The agent still runs on this
// machine; this only explains that the project's remote copy is reached over SSH.
async function projectAgentContext(project) {
  let root;
  let remote;
  try {
    root = await resolveProject(project);
    remote = await projectRemote(root);
  } catch {
    return '';
  }
  if (!remote) return '';
  const target = remote.kind === 'manual'
    ? (remote.user ? remote.user + '@' : '') + remote.host
    : remote.alias;
  const ssh = ['ssh', '-T'];
  if (remote.kind === 'manual') {
    if (remote.port && remote.port !== 22) ssh.push('-p', String(remote.port));
    if (remote.identityFile) ssh.push('-i', shellQuote(remote.identityFile));
  }
  ssh.push(shellQuote(target));
  const cd = 'cd -- ' + shellQuote(remote.directory);
  return [
    '## Remote project binding',
    '',
    'The user configured this remote binding in the app for this project. It is authoritative for every conversation in this project. If an earlier message in this conversation mentions a different remote binding, this one replaces it.',
    '',
    'This project has two working copies:',
    '- Local (where you run): ' + root,
    '- Remote over SSH: ' + remoteLabel(remote) + ':' + remote.directory,
    '',
    'When the user asks about or edits this project, operate on the remote working copy through SSH. Do not start another agent, Node process, or Claude/Codex CLI on the remote host.',
    'Run commands like:',
    '  ' + ssh.join(' ') + ' ' + shellQuote(cd + ' && <command>'),
    'Run git in the remote directory as well (for example `git -C` inside the remote shell). The local copy is still available when the user explicitly asks for it.',
  ].join('\n');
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

// Edge is installed with Windows, so a desktop window costs nothing beyond a shortcut.
async function edgeExecutable() {
  if (process.env.CC_SIDEBAR_EDGE) return process.env.CC_SIDEBAR_EDGE;
  if (process.platform !== 'win32') return '';
  for (const base of [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA]) {
    if (!base) continue;
    const candidate = join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe');
    if (await access(candidate).then(() => true, () => false)) return candidate;
  }
  return '';
}

// --app opens a chromeless window with its own taskbar entry; the dedicated profile keeps
// app history and cache out of the user's normal browser profile.
// The packaged launcher registers the uni-agent:// protocol. Prefer it for
// notifications whenever the desktop package is present, so a click focuses the
// standalone app instead of the Codex plugin.
function desktopLauncherPath() {
  if (process.platform !== 'win32') return '';
  for (const candidate of [new URL('../uni-agent.exe', import.meta.url), new URL('./dist/uni-agent/uni-agent.exe', import.meta.url)]) {
    try {
      const file = fileURLToPath(candidate);
      if (existsSync(file)) return file;
    } catch {}
  }
  return '';
}

async function openDesktopWindow(target) {
  const edge = await edgeExecutable();
  if (!edge) return openWithSystem(target);
  const size = /^\d{3,5},\d{3,5}$/.test(process.env.CC_SIDEBAR_WINDOW_SIZE || '') ? process.env.CC_SIDEBAR_WINDOW_SIZE : '1280,800';
  const position = /^-?\d{1,5},-?\d{1,5}$/.test(process.env.CC_SIDEBAR_WINDOW_POSITION || '') ? process.env.CC_SIDEBAR_WINDOW_POSITION : '';
  const child = spawn(edge, [
    '--app=' + target,
    '--user-data-dir=' + join(directory, '..', 'desktop-profile'),
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=' + size,
    ...(position ? ['--window-position=' + position] : []),
  ], { detached: true, stdio: 'ignore', windowsHide: false });
  child.on('error', () => openWithSystem(target));
  child.unref();
}

// ShellExecute can land in a different Edge profile than the one the user is
// signed into. When Edge is the default browser, open the URL explicitly in
// Edge's last-used profile (for example "Profile 2"); otherwise use the normal
// system handler.
async function openInUserBrowser(url) {
  if (process.platform === 'win32') {
    let progId = '';
    try {
      const { stdout } = await exec('reg.exe', ['query', 'HKCU\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\https\UserChoice', '/v', 'ProgId']);
      progId = /MSEdgeHTM/i.test(stdout) ? 'edge' : '';
    } catch {}
    if (progId) {
      const edge = await edgeExecutable();
      let profile = '';
      try {
        const state = JSON.parse(await readFile(join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Edge', 'User Data', 'Local State'), 'utf8'));
        if (typeof state?.profile?.last_used === 'string') profile = state.profile.last_used;
      } catch {}
      if (edge && profile) {
        const child = spawn(edge, ['--profile-directory=' + profile, url], { detached: true, stdio: 'ignore', windowsHide: false });
        child.on('error', () => openWithSystem(url));
        child.unref();
        return;
      }
    }
  }
  openWithSystem(url);
}

async function resolveProject(value) {
  const project = typeof value === 'string' ? value.trim() : '';
  if (!isAbsolute(project) || project.startsWith('\\\\')) throw new Error('请输入本机项目的绝对路径。');
  const resolved = await realpath(project).catch(() => null);
  if (!resolved || !(await stat(resolved)).isDirectory()) throw new Error('项目目录不存在。');
  return resolved;
}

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
  return [...run.requests].map(([id, request]) => run.adapter.pending(id, request));
}

async function notifyReplyComplete(session) {
  if (!['darwin', 'win32'].includes(process.platform)) return;
  const names = await readNames();
  const clean = (value, limit) => Array.from(String(value || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()).slice(0, limit).join('');
  const title = clean(session.title, 80) || appName;
  const project = clean(names?.[session.project] || basename(session.project), 48);
  const body = project ? project + ' · 回复已完成' : '回复已完成';
  const destination = '/?' + new URLSearchParams({ session: session.id }).toString();
  const link = process.platform === 'win32' && desktopLauncherPath()
    ? 'uni-agent://session/' + encodeURIComponent(session.id)
    : 'codex://plugins/claude-code-sidebar@ai-agent-local/app/open_claude_code?path=' + encodeURIComponent(destination);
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

async function writeToolImages(sessionId, images, state) {
  const folder = join(uploads, sessionId, 'tool-images');
  const previews = [];
  for (const { source } of images.slice(0, 5)) {
    if (source?.type !== 'base64' || !imageTypes.includes(source.media_type) ||
        typeof source.data !== 'string' || !source.data || source.data.length > 8_000_000 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(source.data)) continue;
    const data = Buffer.from(source.data, 'base64');
    if ((state.previewBytes || 0) + data.length > 16_000_000) break;
    state.previewBytes = (state.previewBytes || 0) + data.length;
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

async function saveToolImages(run, images) {
  return writeToolImages(run.session.id, images, run);
}

// Imported tool results may carry images too; they are stored next to the copied transcript.
async function saveImportedImages(sessionId, items) {
  const state = {};
  for (const item of items) {
    const images = item.toolImages;
    if (!Array.isArray(images) || !images.length) continue;
    const previews = await writeToolImages(sessionId, images, state);
    if (previews.length) {
      item.images = previews;
      if (item.imageCount === undefined) item.imageCount = images.length;
    }
  }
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
    const { stdout } = await exec(await agents.claude.findExecutable(), ['-p', '--resume', claudeId(current), '--rewind-files', checkpoint], {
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
      proc = await agents.claude.launch(session, true);
      await agents.claude.sendControl(proc, { subtype: 'initialize' });
    }
    clearTimeout(proc.idle);
    const request = { subtype: 'rewind_files', user_message_id: checkpoint };
    const plan = await agents.claude.sendControl(proc, { ...request, dry_run: true }, 30000);
    if (!plan?.canRewind) throw new Error(plan?.error || 'Claude Code 无法读取这个检查点。');
    if (!Array.isArray(plan.filesChanged) || !plan.filesChanged.length) throw new Error('这个检查点没有需要恢复的文件。');
    const files = (await captureRewindFiles(project, plan.filesChanged).catch(() => null))?.sort((a, b) => a.name.localeCompare(b.name));
    if (!files || files.some(file => known.get(file.name) !== file.hash)) {
      throw new Error('有文件已被其他操作修改，或缺少可以核验的记录。请先查看当前 Git 改动。');
    }
    const token = createHash('sha256').update(JSON.stringify([id, turn, checkpoint, session.messages.length, files])).digest('hex');
    if (preview === undefined) return { preview: token, files: files.map(file => file.name) };
    if (preview !== token) throw new Error('文件或会话已变化，请重新预览后再回退。');
    const applied = await agents.claude.sendControl(proc, { ...request, dry_run: false }, 30000);
    if (!applied?.canRewind || applied.skippedLinks) throw new Error(applied?.error || '部分文件可能无法恢复，请查看当前文件。');
    for (const item of later) {
      if (item.rewind) item.rewind.applied = true;
    }
    message.rewound = true;
    await saveSession(session);
    return { applied: true };
  } finally {
    if (proc && procs.get(id) === proc) agents.claude.scheduleIdle(proc);
    rewindingProjects.delete(project);
  }
}

async function gitContext(project) {
  const runGit = (cwd, args) => exec('git', ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false', ...args], {
    cwd, timeout: 10000, maxBuffer: 2_000_000, windowsHide: true,
  });
  const { stdout: top } = await runGit(project, ['rev-parse', '--show-toplevel']).catch(() => {
    throw new Error('当前项目没有可用的 Git 仓库，请确认 Git 已安装。');
  });
  return { root: top.replace(/\r?\n$/, ''), runGit };
}

async function gitStatus({ project, root: scope }) {
  if (scope === 'remote') {
    const remote = await requireProjectRemote(project);
    const { root, files } = await gitRemoteStatus(remote);
    return { root, files, remote: true, prefix: posix.relative(root, remote.directory) };
  }
  const local = await resolveProject(project);
  const { root, runGit } = await gitContext(local);
  const { stdout } = await runGit(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']);
  const files = stdout.split('\0').filter(Boolean).map(entry => ({ name: entry.slice(3), status: entry.slice(0, 2) }));
  return { root, files, prefix: relative(root, local).split(sep).join('/') };
}

async function reviewRemoteGit(remote, file) {
  const { root, files } = await gitRemoteStatus(remote);
  if (file === undefined) return { root, files, remote: true };
  const entry = files.find(item => item.name === file);
  if (!entry) throw new Error('该文件的状态已变化，请重新打开 Git 改动。');
  if (entry.status === '??') {
    const stdout = await gitRemoteDiff(remote, file, 'untracked');
    return { untracked: clip(stdout.toString('utf8'), 100000), remote: true };
  }
  const [staged, working] = await Promise.all([
    entry.status[0] === ' ' ? '' : gitRemoteDiff(remote, file, 'staged').then(value => value.toString('utf8')),
    entry.status[1] === ' ' ? '' : gitRemoteDiff(remote, file, 'working').then(value => value.toString('utf8')),
  ]);
  return { staged: clip(staged, 100000), working: clip(working, 100000), remote: true };
}

async function reviewGit(project, file, scope) {
  if (scope === 'remote') return await reviewRemoteGit(await requireProjectRemote(project), file);
  const { root, runGit } = await gitContext(await resolveProject(project));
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

async function gitReview({ id, file, root }) {
  const { project } = await loadSession(id);
  return await reviewGit(project, file, root);
}

async function gitDiff({ project, file, root }) {
  return await reviewGit(project, file, root);
}

// ---------- 文件浏览：目录树、只读预览和保存 ----------
const hiddenName = name => name.startsWith('.') && !['.claude', '.github'].includes(name);

// Resolve a page-supplied relative path without letting it escape the project.
function projectPath(root, value, { allowRoot = false } = {}) {
  const text = typeof value === 'string' ? value.trim().replace(/\\/g, '/') : '';
  const name = text.replace(/^\/+/, '');
  if (!name) {
    if (allowRoot) return { name: '', absolute: root };
    throw new Error('请选择项目里的文件。');
  }
  if (isAbsolute(name) || name.split('/').some(part => part === '..' || part.toLowerCase() === '.git')) {
    throw new Error('路径超出项目范围。');
  }
  const absolute = resolve(root, name);
  const rel = relative(root, absolute);
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw new Error('路径超出项目范围。');
  return { name: rel.split(sep).join('/'), absolute };
}

// Remote paths are validated as plain relative POSIX paths. The remote shell reads the
// script from stdin and every path is quoted, but rejecting ".." keeps the view inside
// the bound directory even if a remote command misbehaves.
function remoteRelative(value, { allowRoot = false } = {}) {
  const text = typeof value === 'string' ? value.trim().replace(/\\/g, '/') : '';
  const name = text.replace(/^\/+/, '').replace(/\/{2,}/g, '/');
  if (!name) {
    if (allowRoot) return '';
    throw new Error('请选择项目里的文件。');
  }
  if (/[\0\r\n]/.test(name) || name.split('/').some(part => part === '..' || part.toLowerCase() === '.git')) {
    throw new Error('路径超出项目范围。');
  }
  return name;
}

function textDetails(buffer) {
  const bom = buffer.length >= 3 && buffer[0] === 0xEF && buffer[1] === 0xBB && buffer[2] === 0xBF;
  const body = bom ? buffer.subarray(3) : buffer;
  const sample = body.subarray(0, 200000).toString('utf8');
  return { hash: createHash('sha256').update(buffer).digest('hex'), bom, eol: sample.includes('\r\n') ? 'crlf' : 'lf', body };
}

// The page edits normalized "\n" text; saving restores the file's own line endings and BOM.
function encodeEditedText(text, eol, bom) {
  let value = String(text ?? '').replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  if (eol === 'crlf') value = value.replace(/\n/g, '\r\n');
  if (bom === true) value = '﻿' + value;
  return Buffer.from(value, 'utf8');
}

async function listDir({ project, path, root: scope }) {
  if (scope === 'remote') {
    const remote = await requireProjectRemote(project);
    const name = remoteRelative(path, { allowRoot: true });
    const { root, entries, truncated } = await listRemote(remote, name);
    const found = [];
    for (const entry of entries) {
      if (skipDirs.has(entry.name) || hiddenName(entry.name)) continue;
      const child = name ? name + '/' + entry.name : entry.name;
      if (entry.dir) found.push({ name: entry.name, path: child + '/', dir: true });
      else found.push({ name: entry.name, path: child, dir: false });
    }
    found.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, undefined, { numeric: true }));
    return { root, path: name, entries: found.slice(0, 2000), truncated: truncated || found.length > 2000, remote: true };
  }
  const root = await resolveProject(project);
  const target = projectPath(root, path, { allowRoot: true });
  const info = await lstat(target.absolute);
  if (!info.isDirectory()) throw new Error('这不是文件夹。');
  const found = [];
  for (const entry of await readdir(target.absolute, { withFileTypes: true })) {
    if (skipDirs.has(entry.name) || hiddenName(entry.name)) continue;
    if (entry.isSymbolicLink()) continue;
    const child = target.name ? target.name + '/' + entry.name : entry.name;
    if (entry.isDirectory()) found.push({ name: entry.name, path: child + '/', dir: true });
    else if (entry.isFile()) found.push({ name: entry.name, path: child, dir: false });
  }
  found.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, undefined, { numeric: true }));
  return { root, path: target.name, entries: found.slice(0, 2000), truncated: found.length > 2000 };
}

async function readProjectFile({ project, path, base64, media, root: scope }) {
  // Media preview needs more room than an attachment; it is never sent to an agent.
  const limit = media === true ? 20_000_000 : base64 === true ? 5_000_000 : 2_000_000;
  const tooBig = '文件超过 ' + Math.round(limit / 1e6) + ' MB，' + (base64 === true ? '请改用 @ 引用。' : '暂不支持预览。');
  let name;
  let size;
  let buffer;
  if (scope === 'remote') {
    const remote = await requireProjectRemote(project);
    name = remoteRelative(path);
    try {
      ({ size, buffer } = await readRemote(remote, name, limit));
    } catch (error) {
      if (error.code === 93) throw new Error(tooBig);
      throw error;
    }
  } else {
    const root = await resolveProject(project);
    const target = projectPath(root, path);
    name = target.name;
    const info = await lstat(target.absolute).catch(error => {
      if (error.code === 'ENOENT') throw new Error('文件不存在。');
      throw error;
    });
    if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1) throw new Error('无法安全读取文件：' + target.name);
    if (info.size > limit) throw new Error(tooBig);
    if (relative(target.absolute, await realpath(target.absolute))) throw new Error('无法安全读取文件：' + target.name);
    size = info.size;
    buffer = await readFile(target.absolute);
  }
  if (base64 === true || media === true) return { path: name, size, data: buffer.toString('base64') };
  if (buffer.subarray(0, 8000).includes(0)) return { path: name, size, binary: true };
  const { hash, bom, eol, body } = textDetails(buffer);
  const text = body.toString('utf8');
  const clipped = text.length > 400000;
  return { path: name, size, text: clipped ? text.slice(0, 400000) : text, clipped,
    editable: !clipped, hash, bom, eol, ...(scope === 'remote' ? { remote: true } : {}) };
}

async function writeProjectFile({ project, path, text, hash, eol, bom, force, root: scope }) {
  const buffer = encodeEditedText(text, eol, bom);
  if (buffer.length > 5_000_000) throw new Error('文件超过 5 MB，暂不支持保存。');
  const forced = force === true;
  if (!forced && typeof hash !== 'string') throw new Error('缺少文件校验值，请重新读取文件。');
  const digest = createHash('sha256').update(buffer).digest('hex');
  if (scope === 'remote') {
    const remote = await requireProjectRemote(project);
    const name = remoteRelative(path);
    const current = await hashRemote(remote, name);
    if (!current.exists) return { saved: false, missing: true };
    if (!forced && current.hash !== hash) return { saved: false, conflict: true, hash: current.hash };
    await writeRemote(remote, name, buffer);
    return { saved: true, path: name, size: buffer.length, hash: digest, remote: true };
  }
  const root = await resolveProject(project);
  const target = projectPath(root, path);
  const info = await lstat(target.absolute).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!info || info.isSymbolicLink() || !info.isFile() || info.nlink !== 1) throw new Error('无法安全写入文件：' + target.name);
  if (relative(target.absolute, await realpath(target.absolute))) throw new Error('无法安全写入文件：' + target.name);
  const current = await readFile(target.absolute);
  if (!forced && createHash('sha256').update(current).digest('hex') !== hash) {
    return { saved: false, conflict: true, hash: createHash('sha256').update(current).digest('hex') };
  }
  const temporary = join(dirname(target.absolute), '.' + basename(target.absolute) + '.' + randomUUID() + '.tmp');
  try {
    await writeFile(temporary, buffer, { mode: info.mode });
    await rename(temporary, target.absolute);
  } finally {
    await unlink(temporary).catch(() => {});
  }
  return { saved: true, path: target.name, size: buffer.length, hash: digest };
}

// ---------- 终端里打印的文件路径 ----------
// The terminal decides what exists; the page only asks about a path the user
// Ctrl+clicked. A path may sit anywhere on this machine or the bound remote,
// not just inside the project, so these endpoints skip the project containment
// check that read_project_file applies.
const printedPathLine = /^(.*?)(?:\((\d+),(\d+)\)|:(\d+)(?::(\d+))?)$/;

function parsePrintedPath(value) {
  const raw = typeof value === 'string' ? value.trim().slice(0, 4096) : '';
  const text = raw.replace(/^['"]|['"]$/g, '');
  if (!text) throw new Error('没有可打开的文件路径。');
  const match = printedPathLine.exec(text);
  if (!match) return { path: text, line: 0, column: 0 };
  return {
    path: match[1],
    line: Number(match[2] || match[4] || 0),
    column: Number(match[3] || match[5] || 0),
  };
}

async function resolveTerminalPath({ project, root: scope, cwd, text }) {
  const projectRoot = await resolveProject(project);
  const printed = parsePrintedPath(text);
  const target = printed.path;
  if (scope === 'remote') {
    const remote = await requireProjectRemote(projectRoot);
    const base = typeof cwd === 'string' && cwd.startsWith('/') ? cwd : remote.directory;
    const candidates = [...new Set((target.startsWith('/')
      ? [target]
      : [posix.join(base, target), posix.join(remote.directory, target)]).map(item => posix.normalize(item)))];
    const script = 'for f in ' + candidates.map(shellQuote).join(' ') + '; do\n' +
      '  if [ -f "$f" ]; then printf "FOUND\\t%s\\n" "$f"; break; fi\n' +
      'done\n';
    const { stdout } = await runRemote(remote, script);
    const found = stdout.toString('utf8').trim().replace(/^FOUND\t/, '');
    if (!found) throw new Error('远程主机上找不到这个文件：' + target);
    const rel = posix.relative(remote.directory, found);
    const inProject = Boolean(rel) && !rel.startsWith('..') && !posix.isAbsolute(rel);
    return { root: 'remote', absolute: found, inProject, path: inProject ? rel : found,
      line: printed.line, column: printed.column };
  }
  const candidates = [];
  if (isAbsolute(target)) {
    candidates.push(resolve(target));
  } else {
    const base = typeof cwd === 'string' && isAbsolute(cwd) ? cwd : projectRoot;
    candidates.push(resolve(base, target), resolve(projectRoot, target));
  }
  let found = null;
  for (const candidate of [...new Set(candidates)]) {
    const info = await stat(candidate).catch(() => null);
    if (info?.isFile()) {
      found = candidate;
      break;
    }
  }
  if (!found) throw new Error('找不到这个文件：' + target);
  const rel = relative(projectRoot, found);
  const inProject = Boolean(rel) && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
  return { root: 'local', absolute: found, inProject,
    path: inProject ? rel.split(sep).join('/') : found,
    line: printed.line, column: printed.column };
}

async function readPathFile({ project, path, base64, media, root: scope }) {
  const limit = media === true ? 20_000_000 : base64 === true ? 5_000_000 : 2_000_000;
  const tooBig = '文件超过 ' + Math.round(limit / 1e6) + ' MB，暂不支持预览。';
  let size;
  let buffer;
  if (scope === 'remote') {
    const remote = await requireProjectRemote(project);
    if (typeof path !== 'string' || !path.startsWith('/') || /[\0\r\n]/.test(path)) throw new Error('远程文件路径无效。');
    try {
      ({ size, buffer } = await readRemote(remote, path, limit));
    } catch (error) {
      if (error.code === 93) throw new Error(tooBig);
      throw error;
    }
  } else {
    if (typeof path !== 'string' || !isAbsolute(path) || /[\0\r\n]/.test(path)) throw new Error('文件路径无效。');
    const info = await stat(path).catch(() => null);
    if (!info) throw new Error('文件不存在。');
    if (!info.isFile()) throw new Error('这不是普通文件。');
    if (info.size > limit) throw new Error(tooBig);
    size = info.size;
    buffer = await readFile(path);
  }
  if (base64 === true || media === true) return { path, size, data: buffer.toString('base64'), external: true };
  if (buffer.subarray(0, 8000).includes(0)) return { path, size, binary: true, external: true };
  const { hash, bom, eol, body } = textDetails(buffer);
  const text = body.toString('utf8');
  const clipped = text.length > 400000;
  return { path, size, text: clipped ? text.slice(0, 400000) : text, clipped,
    editable: !clipped, hash, bom, eol, external: true, ...(scope === 'remote' ? { remote: true } : {}) };
}

async function writePathFile({ project, path, text, hash, eol, bom, force, root: scope }) {
  const buffer = encodeEditedText(text, eol, bom);
  if (buffer.length > 5_000_000) throw new Error('文件超过 5 MB，暂不支持保存。');
  const forced = force === true;
  if (!forced && typeof hash !== 'string') throw new Error('缺少文件校验值，请重新读取文件。');
  const digest = createHash('sha256').update(buffer).digest('hex');
  if (scope === 'remote') {
    const remote = await requireProjectRemote(project);
    if (typeof path !== 'string' || !path.startsWith('/') || /[\0\r\n]/.test(path)) throw new Error('远程文件路径无效。');
    const current = await hashRemote(remote, path);
    if (!current.exists) return { saved: false, missing: true };
    if (!forced && current.hash !== hash) return { saved: false, conflict: true, hash: current.hash };
    await writeRemote(remote, path, buffer);
    return { saved: true, path, size: buffer.length, hash: digest, remote: true };
  }
  if (typeof path !== 'string' || !isAbsolute(path) || /[\0\r\n]/.test(path)) throw new Error('文件路径无效。');
  const info = await stat(path).catch(() => null);
  if (!info || !info.isFile()) throw new Error('文件不存在。');
  const real = await realpath(path);
  const current = await readFile(real);
  if (!forced && createHash('sha256').update(current).digest('hex') !== hash) {
    return { saved: false, conflict: true, hash: createHash('sha256').update(current).digest('hex') };
  }
  const temporary = join(dirname(real), '.' + basename(real) + '.' + randomUUID() + '.tmp');
  try {
    await writeFile(temporary, buffer, { mode: info.mode });
    await rename(temporary, real);
  } finally {
    await unlink(temporary).catch(() => {});
  }
  return { saved: true, path, size: buffer.length, hash: digest };
}

// ---------- 文件树操作：新建、重命名、删除、在资源管理器中显示 ----------
async function assertLocalParent(root, absolute) {
  const parent = dirname(absolute);
  const info = await lstat(parent).catch(error => {
    if (error.code === 'ENOENT') throw new Error('上级文件夹不存在。');
    throw error;
  });
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('上级路径不是普通文件夹。');
  if (relative(parent, await realpath(parent))) throw new Error('上级路径包含符号链接，已拒绝操作。');
}

async function assertLocalTargetFree(root, absolute) {
  const info = await lstat(absolute).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (info) throw new Error('已存在同名文件或文件夹。');
}

async function createProjectFile({ project, path, root: scope }) {
  if (scope === 'remote') {
    const remote = await requireProjectRemote(project);
    const name = remoteRelative(path);
    await createRemoteFile(remote, name);
    return { created: true, path: name, remote: true };
  }
  const root = await resolveProject(project);
  const target = projectPath(root, path);
  await assertLocalParent(root, target.absolute);
  await assertLocalTargetFree(root, target.absolute);
  await writeFile(target.absolute, Buffer.alloc(0), { flag: 'wx' });
  return { created: true, path: target.name };
}

async function createProjectDir({ project, path, root: scope }) {
  if (scope === 'remote') {
    const remote = await requireProjectRemote(project);
    const name = remoteRelative(path);
    await createRemoteDir(remote, name);
    return { created: true, path: name, remote: true };
  }
  const root = await resolveProject(project);
  const target = projectPath(root, path);
  await assertLocalParent(root, target.absolute);
  await assertLocalTargetFree(root, target.absolute);
  await mkdir(target.absolute);
  return { created: true, path: target.name };
}

async function deleteProjectPath({ project, path, root: scope }) {
  if (scope === 'remote') {
    const remote = await requireProjectRemote(project);
    const name = remoteRelative(path);
    await removeRemotePath(remote, name);
    return { deleted: true, path: name, remote: true };
  }
  const root = await resolveProject(project);
  const target = projectPath(root, path);
  const info = await lstat(target.absolute).catch(error => {
    if (error.code === 'ENOENT') throw new Error('文件或文件夹不存在。');
    throw error;
  });
  if (info.isSymbolicLink()) throw new Error('无法删除符号链接。');
  if (relative(target.absolute, await realpath(target.absolute))) throw new Error('路径包含符号链接，已拒绝删除。');
  await rm(target.absolute, { recursive: info.isDirectory(), force: false });
  return { deleted: true, path: target.name };
}

async function renameProjectPath({ project, from, to, root: scope }) {
  if (scope === 'remote') {
    const remote = await requireProjectRemote(project);
    const source = remoteRelative(from);
    const target = remoteRelative(to);
    if (target === source) return { renamed: true, from: source, to: target, remote: true };
    await renameRemotePath(remote, source, target);
    return { renamed: true, from: source, to: target, remote: true };
  }
  const root = await resolveProject(project);
  const source = projectPath(root, from);
  const target = projectPath(root, to);
  if (target.name === source.name) return { renamed: true, from: source.name, to: target.name };
  if (target.name.startsWith(source.name + '/')) throw new Error('不能移动到自己的子目录。');
  const info = await lstat(source.absolute).catch(error => {
    if (error.code === 'ENOENT') throw new Error('文件或文件夹不存在。');
    throw error;
  });
  if (info.isSymbolicLink()) throw new Error('无法重命名符号链接。');
  if (relative(source.absolute, await realpath(source.absolute))) throw new Error('路径包含符号链接，已拒绝重命名。');
  await assertLocalParent(root, target.absolute);
  await assertLocalTargetFree(root, target.absolute);
  await rename(source.absolute, target.absolute).catch(error => {
    if (error.code === 'EINVAL' || error.code === 'EPERM') throw new Error('无法重命名到这个位置。');
    throw new Error('重命名失败：' + error.message);
  });
  return { renamed: true, from: source.name, to: target.name };
}

async function revealProjectPath({ project, path }) {
  const root = await resolveProject(project);
  const target = projectPath(root, path, { allowRoot: true });
  const info = await lstat(target.absolute).catch(error => {
    if (error.code === 'ENOENT') throw new Error('文件或文件夹不存在。');
    throw error;
  });
  let command;
  let args;
  if (process.platform === 'win32') {
    command = 'explorer.exe';
    args = ['/select,' + target.absolute];
  } else if (process.platform === 'darwin') {
    command = 'open';
    args = ['-R', target.absolute];
  } else {
    command = 'xdg-open';
    args = [info.isDirectory() ? target.absolute : dirname(target.absolute)];
  }
  const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: false });
  child.on('error', () => {});
  child.unref();
  return { revealed: true, path: target.name };
}

async function getProjectRemote(project) {
  const root = await resolveProject(project);
  const remote = await projectRemote(root);
  return { project: root, remote, label: remote ? remoteLabel(remote) : null };
}

async function finishRun(run, code) {
  if (run.finishing) return;
  run.finishing = true;
  const { session, proc, adapter } = run;
  clearTimeout(run.limit);
  await Promise.all(run.previewWrites || []);
  const written = run.items.filter(item => item.type === 'text').map(item => item.text).join('\n\n').trim();
  if (!written && !run.failed && run.final?.trim()) run.items.push({ type: 'text', text: run.final });
  const notes = run.items.filter(item => item.type === 'note').map(item => item.text).join('\n');
  let text = (!run.failed && run.final) || written || notes;
  const failed = !run.stopped && (code !== 0 || run.failed || !text);
  let note = '';
  const stderr = (proc?.stderr || '').split('\n').filter(line => !line.startsWith('[claude-code:unrecognized_model]')).join('\n').trim();
  if (run.stopped) note = '（已停止）';
  else if (failed) note = run.spawnError || run.final || (run.timedOut
    ? '回复超过 ' + Math.max(1, turnLimitMinutes()) + ' 分钟未完成，已终止；可以继续发送消息。'
    : adapter.label + ' 未返回有效回复。' + (code ? '（退出码 ' + code + '）' : '') + (stderr ? '\n' + stderr.slice(-600) : ''));
  if (note) text = (text ? text + '\n\n' : '') + note;
  const model = run.model || session.resolved;
  const message = { role: 'assistant', agent: adapter.id, ...(model ? { model } : {}), text, items: run.items.filter(item => item.type === 'tool' || item.text.trim()) };
  if (run.checkpoint) message.checkpoint = run.checkpoint;
  if (run.checkpoint && run.editedFiles.size) {
    const files = await captureRewindFiles(session.project, run.editedFiles).catch(() => null);
    if (files?.length) message.rewind = { checkpoint: run.checkpoint, files };
  }
  if (note) message.note = note;
  if (failed) message.error = true;
  // The page only shows shortened tool details; the complete ones go to files for the next agent.
  await raw.save(session.id, message.items).catch(error => void serviceLog('Could not save tool details: ' + error.message));
  let turnCost = 0;
  if (typeof run.cost === 'number' && proc) {
    turnCost = Math.max(0, run.cost - (proc.cost || 0));
    proc.cost = run.cost;
  }
  if (run.duration) message.meta = { ms: run.duration, cost: turnCost };
  session.usage = { cost: (session.usage?.cost || 0) + turnCost, context: run.context ?? session.usage?.context, window: run.window ?? session.usage?.window };
  session.messages.push(message);
  // The native session has now seen the whole transcript, including this reply.
  const native = session.native?.[adapter.id];
  if (native) native.synced = session.messages.length;
  session.updated = Date.now();
  if (!failed && !run.stopped) session.completedAt = session.updated;
  await saveSession(session).catch(() => {});
  run.requests.clear();
  run.done = true;
  bump(run);
  if (!failed && !run.stopped) void notifyReplyComplete(session).catch(() => {});
  adapter.release(run);
  const next = run.queue.shift();
  if (next) {
    void startRun(session, next, run.queue, run.version + 1);
    return;
  }
  setTimeout(() => {
    if (runs.get(session.id) === run) runs.delete(session.id);
  }, 300_000).unref();
}

const fallbackAgentDefaults = { mode: 'manual', model: '', effort: '' };

// New sessions and agent switches start from the underlying agent's own
// configuration when it exposes defaults; the app only supplies a fallback.
function agentDefaultsFor(agent, project) {
  const adapter = agents[agent];
  const defaults = adapter?.defaults?.(project) || {};
  const result = { ...fallbackAgentDefaults };
  for (const option of Object.keys(result)) {
    if (adapter?.validate(option, defaults[option])) result[option] = defaults[option];
  }
  return result;
}

// Each agent keeps its own settings in the session, so switching back restores them.
function switchAgent(session, agent) {
  if (!Object.hasOwn(agents, agent)) throw new Error('不支持的 agent。');
  if (session.agent === agent) return;
  session.options ??= {};
  session.options[session.agent] = { mode: session.mode, model: session.model, effort: session.effort, resolved: session.resolved };
  const saved = session.options[agent] || {};
  const defaults = agentDefaultsFor(agent, session.project);
  for (const option of Object.keys(fallbackAgentDefaults)) {
    session[option] = agents[agent].validate(option, saved[option]) ? saved[option] : defaults[option];
  }
  session.agent = agent;
  if (saved.resolved) session.resolved = saved.resolved;
  else delete session.resolved;
}

const sessionSettings = session => ({ agent: session.agent, mode: session.mode, model: session.model, effort: session.effort, resolved: session.resolved });

async function setSessionOption(id, option, value) {
  if (!['agent', 'mode', 'model', 'effort'].includes(option)) throw new Error('不支持的会话设置。');
  if (settingsChanges.has(id)) throw new Error('会话设置正在更新。');
  settingsChanges.add(id);
  try {
    const run = runs.get(id);
    const active = run && !run.done;
    const session = active ? run.session : await loadSession(id);
    if (rewindingProjects.has(session.project)) throw new Error('这个项目正在回退文件。');
    if (option === 'agent') {
      if (active || submissions.has(id)) throw new Error('回复进行中，暂时不能切换 agent。');
      switchAgent(session, value);
    } else {
      const adapter = agentOf(session.agent);
      if (!adapter.validate(option, value)) throw new Error('不支持的会话设置。');
      await adapter.setOption(session, option, value, active);
      if (option === 'model') delete session.resolved;
    }
    await saveSession(session);
    return sessionSettings(session);
  } finally {
    settingsChanges.delete(id);
  }
}

async function startRun(session, message, queue = [], version = 0) {
  const adapter = agentOf(session.agent);
  const turn = session.messages.length;
  session.messages.push(message);
  session.updated = Date.now();
  const run = { session, adapter, agent: adapter.id, turn, queue, items: [], editPaths: new Map(), editedFiles: new Set(), version, done: false, stopped: false, failed: false, final: null, streaming: new Map(), requests: new Map(), waiters: new Set(), status: '', proc: null };
  runs.set(session.id, run);
  try {
    await saveSession(session);
    await adapter.startTurn(run, message);
  } catch (error) {
    run.spawnError = error.message;
    void finishRun(run, 1);
  }
}

function queuedMessages(run) {
  return [...(run?.steered || []), ...(run?.queue || [])].map(message => clip(message.text, 140) ||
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
  const api = JSON.stringify({ base: localBase, token: (await localConfig()).token, desktop: Boolean(desktopLauncherPath()) }).replace(/"/g, '&quot;');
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
    case 'list_agents':
      return { agents: await Promise.all(Object.values(agents).map(async adapter => {
        try {
          return { id: adapter.id, label: adapter.label, ...(await adapter.options()), ...(adapter.sendInput ? { steer: true } : {}), ...(adapter.defaults ? { defaults: adapter.defaults() } : {}) };
        } catch (error) {
          return { id: adapter.id, label: adapter.label, error: error.message };
        }
      })) };
    case 'take_ui_action': {
      const action = pendingUiAction;
      pendingUiAction = null;
      return { action };
    }
    case 'list_native_sessions':
      return await listHistory('claude', args.query);
    case 'import_native_session':
      return await importSession('claude', args.id);
    case 'list_codex_sessions':
      return await listHistory('codex', args.query);
    case 'import_codex_session':
      return await importSession('codex', args.id);
    case 'rewind_last_turn':
      return await rewindLastTurn(args);
    case 'rewind_to_message':
      return await rewindToMessage(args);
    case 'git_review':
      return await gitReview(args);
    case 'git_status':
      return await gitStatus(args);
    case 'git_diff':
      return await gitDiff(args);
    case 'list_dir':
      return await listDir(args);
    case 'read_project_file':
      return await readProjectFile(args);
    case 'write_project_file':
      return await writeProjectFile(args);
    case 'create_project_file':
      return await createProjectFile(args);
    case 'create_project_dir':
      return await createProjectDir(args);
    case 'delete_project_path':
      return await deleteProjectPath(args);
    case 'rename_project_path':
      return await renameProjectPath(args);
    case 'reveal_project_path':
      return await revealProjectPath(args);
    case 'get_project_remote':
      return await getProjectRemote(args.project);
    case 'set_project_remote': {
      const project = await resolveProject(args.project);
      await testRemote(args.remote);
      return await setProjectRemote(project, args.remote);
    }
    case 'remove_project_remote':
      return await removeProjectRemote(args.project);
    case 'test_project_remote':
      return await testRemote(args.remote);
    case 'list_ssh_profiles':
      return await listSshProfiles();
    case 'save_ssh_profile':
      return await saveSshProfile(args.profile);
    case 'delete_ssh_profile':
      return await deleteSshProfile(args.id);
    case 'resolve_terminal_path':
      return await resolveTerminalPath(args);
    case 'read_path_file':
      return await readPathFile(args);
    case 'write_path_file':
      return await writePathFile(args);
    case 'terminal_open': {
      const project = await resolveProject(args.project);
      const size = { cols: args.cols, rows: args.rows };
      if (args.root === 'remote') {
        const remote = await projectRemote(project);
        if (!remote) throw new Error('这个项目还没有绑定远程目录。');
        return terminals.open({ root: 'remote', remote, ...size, title: remoteLabel(remote) });
      }
      let cwd = project;
      if (args.cwd) {
        const target = projectPath(project, args.cwd, { allowRoot: true });
        if (!(await stat(target.absolute).catch(() => null))?.isDirectory()) throw new Error('终端的工作目录不存在。');
        cwd = target.absolute;
      }
      return terminals.open({ root: 'local', cwd, ...size });
    }
    case 'terminal_input':
      return terminals.input(args.id, args.data);
    case 'terminal_resize':
      return terminals.resize(args.id, args.cols, args.rows);
    case 'terminal_run':
      return terminals.run(args.id, args.command);
    case 'terminal_poll':
      return await terminals.poll(args.id, args.offset, args.wait);
    case 'terminal_interrupt':
      return terminals.interrupt(args.id);
    case 'terminal_close':
      return terminals.close(args.id);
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
        sessions: await Promise.all(sessions.sort((a, b) => b.updated - a.updated).map(async ({ id, title, project, updated, agent, mode, completedAt, messages }) => {
          const readAt = completedAt && Number(await readFile(join(uploads, id, 'read-at'), 'utf8').catch(() => '0'));
          return { id, title, project, updated, agent, mode, completedAt, messageCount: messages.length, unread: Boolean(completedAt && completedAt > (readAt || 0)), running: runs.get(id)?.done === false };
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
      if (args.agent !== undefined && !Object.hasOwn(agents, args.agent)) throw new Error('不支持的 agent。');
      return submitMessage(id, async () => {
        if (settingsChanges.has(id)) throw new Error('会话设置正在更新。');
        const loaded = args.id ? await loadSession(id) : await (async () => {
          const project = await resolveProject(args.project);
          const agent = args.agent || 'claude';
          return { version: 2, id, project, title: message.slice(0, 60) || '[文件]',
            agent, ...agentDefaultsFor(agent, project), options: {}, native: {}, messages: [] };
        })();
        if (rewindingProjects.has(loaded.project)) throw new Error('这个项目正在撤销文件改动。');
        const target = agentOf(args.agent ?? loaded.agent);
        if (args.mode !== undefined && !target.validate('mode', args.mode)) throw new Error('不支持的权限模式。');
        if (args.model !== undefined && !target.validate('model', args.model)) throw new Error('不支持的模型。');
        if (args.effort !== undefined && !target.validate('effort', args.effort)) throw new Error('不支持的思考强度。');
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
          if (run.adapter.sendInput && await run.adapter.sendInput(run, turn)) {
            await saveSession(run.session);
            bump(run);
            return { id, queued: false, steered: true };
          }
          run.queue.push(turn);
          bump(run);
          return { id, queued: true };
        }
        if (args.agent !== undefined) switchAgent(session, args.agent);
        if (args.mode !== undefined) session.mode = args.mode;
        if (args.model !== undefined && args.model !== session.model) {
          session.model = args.model;
          delete session.resolved;
        }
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
    case 'open_external': {
      let url;
      try { url = new URL(typeof args.url === 'string' ? args.url.trim() : ''); } catch { throw new Error('无效的链接。'); }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('只支持 http/https 链接。');
      await openInUserBrowser(url.href);
      return { opened: true };
    }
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
        done: latest.done, version: latest.version, agent: latest.agent, status: latest.status, turn: latest.turn, stopping: latest.stopped, queued: queuedMessages(latest),
        ...(changedTurn ? { messages: latest.session.messages.slice(0, latest.turn + 1) } : {}),
        ...(changedTurn || latest.version !== args.version ? { items: latest.items, pending: pendingOf(latest), context: latest.context } : {}),
      };
    }
    case 'answer_permission': {
      const run = runs.get(args.id);
      const request = run?.requests.get(args.request);
      if (!run || run.done || !request) throw new Error('这个请求已失效。');
      run.adapter.respond(run, args.request, request, args);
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
      run.adapter.interrupt(run);
      return { stopped: true };
    }
    case 'delete_session':
      if (submissions.has(args.id) || runs.get(args.id)?.done === false) throw new Error('这一会话正在处理消息。');
      if (rewindingProjects.has((await loadSession(args.id)).project)) throw new Error('这个项目正在回退文件。');
      if (submissions.has(args.id) || runs.get(args.id)?.done === false) throw new Error('这一会话正在处理消息。');
      for (const adapter of Object.values(agents)) adapter.dispose(args.id);
      await unlink(join(directory, args.id + '.json'));
      await rm(join(uploads, args.id), { recursive: true, force: true });
      return {};
    case 'fork_session':
      return await forkSession(args);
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

// The service is replaced when any of its sources change.
const sourceRevision = async () => {
  const hash = createHash('sha256').update(await readFile(serverSource));
  for (const name of ['claude.mjs', 'codex.mjs', 'shared.mjs']) hash.update(await readFile(new URL('./agents/' + name, import.meta.url)));
  hash.update(await readFile(new URL('./remote.mjs', import.meta.url)));
  hash.update(await readFile(new URL('./terminal.mjs', import.meta.url)));
  return hash.digest('hex');
};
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
      if (url.pathname.startsWith('/vendor/') && request.method === 'GET') {
        const vendorRoot = fileURLToPath(new URL('./vendor/', import.meta.url));
        const name = decodeURIComponent(url.pathname.slice('/vendor/'.length));
        const file = resolve(vendorRoot, name);
        if (!file.startsWith(vendorRoot) || !/\.(?:js|css)$/i.test(file)) return send(response, 404, { error: 'Not found.' });
        const body = await readFile(file).catch(() => null);
        if (!body) return send(response, 404, { error: 'Not found.' });
        response.writeHead(200, {
          'content-type': file.toLowerCase().endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8',
          'cache-control': 'public, max-age=86400', 'x-content-type-options': 'nosniff',
        });
        return response.end(body);
      }
      if ((url.pathname === '/favicon.ico' || url.pathname === '/assets/uni-agent.png') && request.method === 'GET') {
        const icon = url.pathname === '/favicon.ico';
        const body = await readFile(new URL(icon ? './assets/uni-agent.ico' : './assets/uni-agent.png', import.meta.url)).catch(() => null);
        if (!body) return send(response, 404, { error: 'Not found.' });
        response.writeHead(200, {
          'content-type': icon ? 'image/x-icon' : 'image/png',
          'cache-control': 'public, max-age=86400', 'x-content-type-options': 'nosniff',
        });
        return response.end(body);
      }
      if (!url.pathname.startsWith('/api/')) return send(response, 404, { error: 'Not found.' });
      if (!authorized(/^Bearer (\S+)$/.exec(request.headers.authorization || '')?.[1])) return send(response, 401, { app: appName, error: '本机 CC 服务的访问令牌无效。' });
      if (url.pathname === '/api/health' && request.method === 'GET') return send(response, 200, { app: appName, revision, running: active() });
      if (url.pathname === '/api/shutdown' && request.method === 'POST') {
        if (active()) return send(response, 409, { error: '仍有回复在进行，稍后再重启本机服务。' });
        send(response, 200, {});
        server.close();
        setTimeout(() => process.exit(0), 100);
        return;
      }
      if (url.pathname === '/api/ui/open-session' && request.method === 'POST') {
        const body = await readBody(request, 10_000).catch(() => ({}));
        const id = typeof body?.id === 'string' ? body.id : '';
        if (!/^[A-Za-z0-9._-]{1,128}$/.test(id)) return send(response, 400, { error: 'Invalid session id.' });
        pendingUiAction = { type: 'open_session', id };
        return send(response, 200, {});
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
  server.listen(localPort, '127.0.0.1', () => void serviceLog('uni-agent listening on ' + localBase));
}

const killAll = () => { for (const adapter of Object.values(agents)) adapter.disposeAll(); terminals.closeAll(); closeRemoteChannels(); };
process.on('exit', killAll);

if (process.argv.includes('--serve')) {
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(0));
  await serveLocal();
} else if (process.argv.includes('--open')) {
  await ensureLocalServer();
  openWithSystem(localBase + '/');
} else if (process.argv.includes('--desktop')) {
  // Used by the packaged launcher: make sure the service is up, then open the chromeless window.
  await ensureLocalServer();
  const startSession = /^[A-Za-z0-9._-]{1,128}$/.test(process.env.CC_SIDEBAR_START_SESSION || '')
    ? process.env.CC_SIDEBAR_START_SESSION : '';
  if (startSession) {
    // If a window is already open, ask it to switch; the URL below covers a cold start.
    await localRequest('POST', '/api/ui/open-session', { id: startSession }, 3000).catch(() => {});
  }
  await openDesktopWindow(localBase + (startSession ? '/?session=' + encodeURIComponent(startSession) : '/'));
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
