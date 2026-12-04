// Claude Code adapter: one long-lived `claude -p` stream-json process per session.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createReadStream, readFileSync } from 'node:fs';
import { once } from 'node:events';
import { access, appendFile, mkdir, readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { attachRaw, clip, transcriptTurns } from './shared.mjs';

export const nativeIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const modes = ['manual', 'plan', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions'];
const efforts = ['', 'low', 'medium', 'high', 'xhigh', 'max'];
// One user message can legitimately wait on long remote jobs. The CLI, gateway
// and tools enforce their own request timeouts; the Stop button ends a stalled
// turn. A whole-turn cap is off by default and can be opted into for automation.
const turnLimitMs = Number(process.env.CC_SIDEBAR_TURN_TIMEOUT_MS) > 0 ? Number(process.env.CC_SIDEBAR_TURN_TIMEOUT_MS) : 0;
const fileEditTools = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
// Characters of transcript handed over at once; current Claude models have a 1M-token window.
const contextBudget = 600_000;
const claudeHome = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
const modelAliases = [
  { value: 'sonnet', label: 'Sonnet 5.5' },
  { value: 'opus', label: 'Opus 5.5' },
  { value: 'haiku', label: 'Haiku 5.5' },
];
// Claude Code builds its /model picker from the user's settings. Read the same
// list so models added for a custom gateway stay selectable in this app too.
// Reading on demand also picks up settings changes without restarting the service.
function modelChoices() {
  const choices = new Map([['', { value: '' }], ...modelAliases.map(model => [model.value, model])]);
  try {
    const settings = JSON.parse(readFileSync(join(claudeHome(), 'settings.json'), 'utf8'));
    for (const option of settings?.modelPicker?.options || []) {
      const value = typeof option?.model === 'string' ? option.model.trim() : '';
      if (!value || value.length > 200) continue;
      const label = typeof option?.label === 'string' ? option.label.trim().slice(0, 80) : '';
      choices.set(value, { value, ...(label ? { label } : {}) });
    }
  } catch {
    // No user settings or unreadable JSON: the built-in aliases still work.
  }
  return [...choices.values()];
}
const modelValues = () => new Set(modelChoices().map(model => model.value));

function readSettings(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

// Inherit the permission mode Claude Code itself would use for this project.
// This is discovery, not a policy override: user settings first, then the
// project's .claude/settings.json and settings.local.json.
function permissionDefault(project) {
  const files = [join(claudeHome(), 'settings.json')];
  if (project) files.push(join(project, '.claude', 'settings.json'), join(project, '.claude', 'settings.local.json'));
  let mode = 'default';
  for (const file of files) {
    const settings = readSettings(file);
    if (typeof settings?.permissions?.defaultMode === 'string') mode = settings.permissions.defaultMode;
  }
  return mode === 'default' ? 'manual' : (modes.includes(mode) ? mode : 'manual');
}
// The service may be started from inside a Claude Code session; its CLIs must not inherit that
// session's identity, IDE connection or messaging channel.
const inheritedSessionVariables = ['CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_SSE_PORT', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN'];
export function sdkCheckpointEnvironment() {
  const environment = { ...process.env, CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING: 'true' };
  for (const name of inheritedSessionVariables) delete environment[name];
  return environment;
}

// The Claude Code session that holds this conversation. Sessions created by this app reuse their own ID.
export const claudeId = session => session.native?.claude?.id ?? session.id;

export async function nativeSessionFiles() {
  const root = join(claudeHome(), 'projects');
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

const injectedText = /^(?:<(?:local-command-|command-name>|command-message>|system-reminder>)|\[Request interrupted by user)/;

// The same item shape the live event stream produces, so imported tool calls render like new ones.
function toolItem(block) {
  const input = block.input || {};
  const detail = block.name === 'AskUserQuestion' ? input.questions?.[0]?.question : input.command ?? input.file_path ?? input.pattern ?? input.path ?? input.url ?? input;
  const item = { type: 'tool', id: block.id, name: block.name, detail: clip(typeof detail === 'string' ? detail.split('\n')[0] : detail, 200) };
  if (!['Write', 'Edit', 'MultiEdit', 'TodoWrite', 'AskUserQuestion'].includes(block.name)) item.input = clip(typeof (input.command ?? input.prompt) === 'string' ? (input.command ?? input.prompt) : JSON.stringify(input, null, 2), 4000);
  if (block.name === 'Write' && typeof input.content === 'string') item.content = clip(input.content, 20000);
  if (block.name === 'Edit' && typeof input.new_string === 'string') item.diff = { old: clip(input.old_string ?? '', 3000), new: clip(input.new_string ?? '', 3000) };
  if (block.name === 'MultiEdit' && Array.isArray(input.edits)) item.diff = { old: clip(input.edits.map(edit => edit.old_string ?? '').join('\n⋯\n'), 3000), new: clip(input.edits.map(edit => edit.new_string ?? '').join('\n⋯\n'), 3000) };
  if (block.name === 'TodoWrite' && Array.isArray(input.todos)) item.todos = input.todos.slice(0, 30).map(todo => ({ content: clip(todo.content || '', 200), status: todo.status }));
  attachRaw(item, { input });
  return item;
}

// Reads a native Claude transcript into unified messages. Import keeps everything Claude handed to
// the model: text, thinking, every tool call with its complete input and output, and images.
async function readNativeChat(file, summary = false) {
  const input = createReadStream(file.path, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  const messages = [];
  const tools = new Map();
  let current = null;
  let firstPrompt = '';
  let title = '';
  let project = '';
  const assistant = model => {
    if (!current) current = { role: 'assistant', agent: 'claude', items: [], text: '' };
    if (!current.model && model && model !== '<synthetic>') current.model = model;
    return current;
  };
  const flush = () => {
    if (!current) return;
    current.text = current.items.filter(item => item.type === 'text').map(item => item.text).join('\n\n').trim();
    messages.push(current);
    current = null;
  };
  try {
    for await (const line of lines) {
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (!entry || entry.isSidechain || entry.sessionId !== file.id) continue;
      if (entry.type === 'custom-title' && typeof entry.customTitle === 'string') title = entry.customTitle;
      if (entry.type !== 'user' && entry.type !== 'assistant') continue;
      if (entry.isMeta || entry.isVisibleInTranscriptOnly || entry.message?.role !== entry.type) continue;
      if (!project && typeof entry.cwd === 'string' && isAbsolute(entry.cwd)) project = entry.cwd;
      if (summary && firstPrompt && project) break;
      const content = entry.message.content;
      const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
      if (summary) {
        if (entry.type === 'user' && !firstPrompt) {
          const text = blocks.filter(block => block.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n\n').trim();
          if (text && !injectedText.test(text)) firstPrompt = text.replace(/\s+/g, ' ').slice(0, 80);
        }
        continue;
      }
      if (entry.type === 'assistant') {
        for (const block of blocks) {
          if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
            assistant(entry.message.model).items.push({ type: 'text', text: block.text.trim() });
          } else if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) {
            assistant(entry.message.model).items.push({ type: 'thinking', text: block.thinking.trim(), id: randomUUID() });
          } else if (block.type === 'tool_use' && typeof block.id === 'string') {
            const item = toolItem(block);
            tools.set(item.id, item);
            assistant(entry.message.model).items.push(item);
          }
        }
        continue;
      }
      let text = '';
      const images = [];
      for (const block of blocks) {
        if (block.type === 'tool_result') {
          const tool = tools.get(block.tool_use_id);
          if (!tool) continue;
          const parts = Array.isArray(block.content) ? block.content.filter(part => part?.type === 'text').map(part => part.text ?? '').join('\n') : block.content;
          tool.result = clip(parts ?? '', 20000);
          tool.isError = Boolean(block.is_error);
          const toolImages = Array.isArray(block.content)
            ? block.content.filter(part => part?.type === 'image' && part.source?.type === 'base64' && typeof part.source.data === 'string')
            : [];
          if (tool.raw) Object.assign(tool.raw, { result: (parts ?? '') + (toolImages.length ? `\n[${toolImages.length} 张图片]` : ''), isError: tool.isError });
          if (!tool.isError && (tool.content !== undefined || tool.diff)) tool.hideResult = true;
          if (toolImages.length) Object.defineProperty(tool, 'toolImages', { value: toolImages, configurable: true, enumerable: false });
        } else if (block.type === 'text' && typeof block.text === 'string') {
          const value = block.text.trim();
          if (value && !injectedText.test(value)) text = text ? text + '\n\n' + value : value;
        } else if (block.type === 'image' && block.source?.type === 'base64' && typeof block.source.data === 'string' &&
                   typeof block.source.media_type === 'string' && block.source.data.length <= 8_000_000) {
          images.push({ media_type: block.source.media_type, data: block.source.data });
        }
      }
      // Tool results arrive as user entries too; only actual user speech starts a new turn.
      if (!text && !images.length) continue;
      if (entry.toolUseResult) continue;
      if (!firstPrompt) firstPrompt = (text || '[图片]').replace(/\s+/g, ' ').slice(0, 80);
      flush();
      messages.push({ role: 'user', text, ...(images.length ? { images } : {}) });
    }
  } finally {
    lines.close();
    input.destroy();
  }
  flush();
  return firstPrompt && project ? { id: file.id, title: title.trim().slice(0, 80) || firstPrompt, project, updated: file.updated, messages } : null;
}

export function createClaudeAgent({ uploads, bump, finishRun, saveToolImages, initInfo, raw, projectContext }) {
  const procs = new Map();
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

  async function stop(id) {
    const proc = procs.get(id);
    if (!proc) return;
    proc.run = null;
    procs.delete(id);
    const closed = once(proc.child, 'close');
    proc.child.kill();
    await closed;
  }

  // 每个会话常驻一个 CLI 进程，连续对话复用它，省去重复启动和重建缓存的时间。
  // context 是项目的远程绑定说明；绑定变化时 startTurn 会重启进程，让新说明生效。
  function userContent(message) {
    const images = message.images || [];
    const body = [message.text, ...(message.files || []).map(file => '@' + file.path)].filter(Boolean).join('\n');
    return images.length
      ? [...images.map(({ media_type, data }) => ({ type: 'image', source: { type: 'base64', media_type, data } })), ...(body ? [{ type: 'text', text: body }] : [])]
      : body;
  }

  async function launch(session, resume, id = claudeId(session), context) {
    await mkdir(uploads, { recursive: true });
    const mode = modes.includes(session.mode) ? session.mode : 'manual';
    const resolvedContext = context ?? (await projectContext?.(session.project).catch(() => '') || '');
    const args = [
      '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      '--permission-prompt-tool', 'stdio', '--permission-mode', mode, '--allow-dangerously-skip-permissions', '--replay-user-messages',
      // --append-system-prompt 默认只在会话第一次请求时记录，之后 --resume 会沿用旧记录。
      // 远程绑定可能在 session 中途变化，关闭快照让每次启动的说明都真正生效。
      '--system-prompt-snapshot', 'off',
      ...(session.model && modelValues().has(session.model) ? ['--model', session.model] : []),
      ...(efforts.includes(session.effort) && session.effort ? ['--effort', session.effort] : []),
      ...(resume ? ['--resume', id] : ['--session-id', id]),
      '--add-dir', uploads,
      ...(resolvedContext ? ['--append-system-prompt', resolvedContext] : []),
    ];
    const child = spawn(await findExecutable(), args, { cwd: session.project, env: sdkCheckpointEnvironment(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const proc = { child, id, key: configKey(session), context: resolvedContext, run: null, stderr: '', cost: 0, idle: null, controls: new Map() };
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

  // A steered message archives what was already produced. The CLI may resend
  // that whole assistant block after the turn; only keep the part produced
  // after the new user message.
  function withoutArchived(run, type, value) {
    const archived = (run.archivedItems || []).filter(item => item.type === type && typeof item.text === 'string' && item.text);
    if (!archived.length || typeof value !== 'string') return value;
    const text = value.trim();
    const joined = archived.map(item => item.text).join('').trim();
    if (joined && text.startsWith(joined)) return text.slice(joined.length).trimStart();
    // Streaming can leave the last archived chunk slightly ahead or behind the
    // CLI's replay. Remove the longest suffix/prefix overlap as well.
    const limit = Math.min(joined.length, text.length);
    for (let size = limit; size >= 8; size--) {
      if (joined.slice(-size) === text.slice(0, size)) return text.slice(size).trimStart();
    }
    let prefix = '';
    for (const item of archived) {
      if (text.startsWith(item.text) && item.text.length > prefix.length) prefix = item.text;
    }
    return prefix ? text.slice(prefix.length).trimStart() : value;
  }

  // 把 CLI 的 stream-json 事件整理成页面可直接渲染的条目。
  function ingest(proc, event) {
    const run = proc.run;
    const session = run.session;
    if (event.type === 'system' && event.subtype === 'init') {
      session.native ??= {};
      session.native.claude ??= { id: proc.id, synced: run.turn };
      session.resolved = event.model || session.resolved;
      run.model = event.model || run.model;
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
          const value = withoutArchived(run, block.type, visibleContent(block.type, block));
          const streamed = !event.parent_tool_use_id && [...run.streaming].find(([, item]) => item.type === block.type);
          if (streamed) {
            const [index, item] = streamed;
            if (typeof value === 'string' && value) item.text = value;
            run.streaming.delete(index);
          } else if (typeof value === 'string' && value.trim()) {
            run.items.push({ type: block.type, text: value, ...(block.type === 'thinking' ? { id: randomUUID() } : {}) });
          }
        } else if (block.type === 'tool_use') {
          if ((run.archivedItems || []).some(item => item.id === block.id)) continue;
          if (!event.parent_tool_use_id && fileEditTools.has(block.name)) {
            const path = block.input?.file_path ?? block.input?.notebook_path;
            if (typeof path === 'string' && path) run.editPaths.set(block.id, path);
          }
          run.items.push(toolItem(block));
        }
      }
    } else if (event.type === 'user') {
      const content = Array.isArray(event.message?.content) ? event.message.content : [];
      if (event.isReplay === true && !event.parent_tool_use_id &&
          !content.some(block => block.type === 'tool_result')) {
        const text = replayText(event.message?.content);
        const inputs = run.inputs || [];
        let index = text ? inputs.findIndex(input => replayText(userContent(input.message)) === text) : 0;
        if (index >= 0 && index < inputs.length) {
          const [input] = inputs.splice(index, 1);
          if (input.steered) consumeSteered(run, input.message, event);
          else if (!run.checkpoint && typeof event.uuid === 'string') run.checkpoint = event.uuid;
        }
      }
      for (const block of content) {
        const tool = block.type === 'tool_result' && [...run.items, ...(run.archivedItems || [])].find(item => item.id === block.tool_use_id);
        if (!tool) continue;
        const parts = Array.isArray(block.content) ? block.content.filter(part => part.type === 'text').map(part => part.text ?? '').join('\n') : block.content;
        tool.result = clip(parts ?? '', 20000);
        tool.isError = Boolean(block.is_error);
        const imageCount = Array.isArray(block.content) ? block.content.filter(part => part.type === 'image').length : 0;
        if (tool.raw) Object.assign(tool.raw, { result: (parts ?? '') + (imageCount ? `\n[${imageCount} 张图片]` : ''), isError: tool.isError });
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

  function pending(id, request) {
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
  }

  function respond(run, requestId, request, { allow, always, answers }) {
    let response;
    if (request.tool_name === 'AskUserQuestion') {
      const given = Object.fromEntries(Object.entries(answers || {}).map(([question, value]) => [String(question), Array.isArray(value) ? value.join(', ') : String(value)]));
      response = allow === false ? { behavior: 'deny', message: '用户没有回答这个问题。' } : { behavior: 'allow', updatedInput: { ...request.input, answers: given } };
    } else if (allow) {
      response = { behavior: 'allow', updatedInput: request.input, ...(always && request.permission_suggestions?.length ? { updatedPermissions: request.permission_suggestions } : {}) };
    } else {
      response = { behavior: 'deny', message: '用户拒绝了这次操作。' };
    }
    run.proc.child.stdin.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } }) + '\n');
  }

  function interrupt(run) {
    const child = run.proc?.child;
    child?.stdin.write(JSON.stringify({ type: 'control_request', request_id: randomUUID(), request: { subtype: 'interrupt' } }) + '\n');
    setTimeout(() => { if (!run.done) child?.kill(); }, 3000).unref();
  }

  async function transcriptFile(session, id) {
    const found = (await nativeSessionFiles()).find(entry => entry.id === id);
    return found?.path ?? join(claudeHome(), 'projects', session.project.replace(/[^a-zA-Z0-9]/g, '-'), id + '.jsonl');
  }

  async function lastEntry(path) {
    const text = await readFile(path, 'utf8').catch(() => '');
    const lines = text.split('\n');
    for (let index = lines.length - 1; index >= 0; index--) {
      try {
        const entry = JSON.parse(lines[index]);
        if (typeof entry?.uuid === 'string' && !entry.isSidechain) return entry.uuid;
      } catch {}
    }
    return null;
  }

  // Appends the turns Claude has not seen to its native transcript, so `--resume` continues with them.
  async function catchUp(session, upto) {
    const native = session.native?.claude;
    const from = native?.synced ?? 0;
    if (from >= upto) return;
    const fresh = !native;
    const turns = await transcriptTurns(session.messages.slice(from, upto), 'claude', { fresh, budget: contextBudget, read: item => raw.read(session.id, item) });
    let id = native?.id ?? session.id;
    if (fresh && (await nativeSessionFiles()).some(entry => entry.id === id)) id = randomUUID();
    if (turns.length) {
      await stop(session.id);
      const path = await transcriptFile(session, id);
      let parentUuid = fresh ? null : await lastEntry(path);
      const lines = fresh ? [{ type: 'custom-title', customTitle: session.title, sessionId: id }] : [];
      for (const turn of turns) {
        const uuid = randomUUID();
        const text = turn.text || '[图片]';
        const content = turn.role === 'user' && turn.images.length
          ? [...turn.images.map(({ media_type, data }) => ({ type: 'image', source: { type: 'base64', media_type, data } })), { type: 'text', text }]
          : text;
        const message = turn.role === 'user' ? { role: 'user', content } : {
          id: 'msg_' + randomUUID().replace(/-/g, ''), type: 'message', role: 'assistant', model: '<synthetic>',
          content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
        };
        lines.push({ parentUuid, isSidechain: false, type: turn.role, message, uuid, timestamp: new Date().toISOString(),
          userType: 'external', entrypoint: 'sdk-cli', cwd: session.project, sessionId: id });
        parentUuid = uuid;
      }
      await mkdir(join(path, '..'), { recursive: true });
      await appendFile(path, lines.map(line => JSON.stringify(line)).join('\n') + '\n', 'utf8');
    } else if (fresh) {
      return;
    }
    session.native ??= {};
    session.native.claude = { id, synced: upto };
  }

  async function startTurn(run, message) {
    const { session } = run;
    await catchUp(session, run.turn);
    // 远程绑定可能在会话进行中新增、修改或删除。CLI 的 --append-system-prompt 只在启动时读取，
    // 所以下一轮发现说明变了就重启这个会话的进程，保证模型每次都拿到最新绑定。
    const context = await projectContext?.(session.project).catch(() => '') || '';
    let proc = procs.get(session.id);
    if (proc && (proc.key !== configKey(session) || proc.context !== context)) {
      proc.run = null;
      proc.child.kill();
      procs.delete(session.id);
      proc = null;
    }
    clearTimeout(proc?.idle);
    proc ??= await launch(session, Boolean(session.native?.claude), undefined, context);
    clearTimeout(proc.idle);
    proc.run = run;
    run.proc = proc;
    if (run.stopped) {
      void finishRun(run, 0);
      return;
    }
    if (turnLimitMs) run.limit = setTimeout(() => {
      run.timedOut = true;
      if (procs.get(session.id) === proc) procs.delete(session.id);
      proc.child.kill();
    }, turnLimitMs);
    const content = userContent(message);
    noteInput(run, message, false);
    proc.child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n', error => {
      if (error && !run.finishing) {
        run.spawnError = '无法向 Claude Code 发送消息。';
        if (procs.get(session.id) === proc) procs.delete(session.id);
        proc.child.kill();
        void finishRun(run, 1);
      }
    });
  }

  // When a message arrives mid-answer, keep the part already produced above it and
  // start a fresh live block below, matching the terminal: user, partial reply,
  // new user message, continuation.
  function splitPartialAnswer(run) {
    const items = run.items.filter(item => item.type === 'tool' || (typeof item.text === 'string' && item.text.trim()));
    if (!items.length) return;
    const text = items.filter(item => item.type === 'text').map(item => item.text).join('\n\n').trim();
    const message = { role: 'assistant', agent: 'claude',
      ...(run.model || run.session.resolved ? { model: run.model || run.session.resolved } : {}),
      text, items, partial: true };
    if (run.checkpoint) message.checkpoint = run.checkpoint;
    run.session.messages.push(message);
    run.archivedItems = [...(run.archivedItems || []), ...items];
    run.items = [];
    run.streaming.clear();
  }

  // The CLI echoes each stdin message when it reads it. Compare the text so an
  // unrelated replay can never consume a queued message out of order.
  function replayText(value) {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.filter(block => block.type === 'text').map(block => block.text ?? '').join('\n');
    return '';
  }

  // Every user message written to this run's stdin is replayed by the CLI when it
  // actually reads it. Keep the write order so a queued steer can be matched even
  // when the replay carries no text.
  function noteInput(run, message, steered) {
    (run.inputs ??= []).push({ message, steered });
    if (steered) (run.steered ??= []).push(message);
  }

  // A steered message is only inserted into the transcript when the CLI consumes
  // it. Everything produced up to that point belongs above the new user message.
  function consumeSteered(run, message, event) {
    const index = (run.steered || []).indexOf(message);
    if (index >= 0) run.steered.splice(index, 1);
    splitPartialAnswer(run);
    // The continuation belongs to the steered user message's checkpoint.
    if (typeof event.uuid === 'string') run.checkpoint = event.uuid;
    run.session.messages.push(message);
    run.session.updated = Date.now();
    run.turn = run.session.messages.length - 1;
  }

  async function sendInput(run, message) {
    const proc = run.proc;
    if (!proc || run.done || run.finishing) return false;
    const sent = await new Promise(resolve => {
      proc.child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: userContent(message) } }) + '\n',
        error => resolve(!error));
    });
    if (!sent) return false;
    // The CLI may keep it queued for a while; show it in the queue until the
    // replay event confirms that it was consumed.
    noteInput(run, message, true);
    return true;
  }

  function release(run) {
    const proc = run.proc;
    if (!proc) return;
    proc.run = null;
    if (procs.get(run.session.id) === proc) scheduleIdle(proc);
  }

  function validate(option, value) {
    if (option === 'model') return modelValues().has(value);
    return { mode: modes, effort: efforts }[option]?.includes(value) ?? false;
  }

  // Applies a setting to the running CLI when it is already started with the current settings.
  async function setOption(session, option, value, active) {
    const proc = procs.get(session.id);
    if (active && !proc) throw new Error('Claude Code 进程已结束，请稍后重试。');
    if (proc && proc.key === configKey(session)) {
      const request = {
        mode: { subtype: 'set_permission_mode', mode: value === 'manual' ? 'default' : value },
        model: { subtype: 'set_model', model: value || 'default' },
        effort: { subtype: 'apply_flag_settings', settings: { effortLevel: value || null } },
      }[option];
      const applied = await sendControl(proc, request);
      const previousKey = configKey(session);
      const actual = option === 'mode' ? (applied?.mode === 'default' ? 'manual' : (applied?.mode ?? value)) : value;
      session[option] = actual;
      if (proc.key === previousKey) proc.key = configKey(session);
      return actual;
    }
    if (active) throw new Error('Claude Code 进程正在启动，请稍后重试。');
    session[option] = value;
    return value;
  }

  async function listHistory(query, owned) {
    const term = typeof query === 'string' ? query.trim().toLowerCase().slice(0, 200) : '';
    const sessions = [];
    const seen = new Set();
    for (const file of await nativeSessionFiles()) {
      if (owned.has(file.id) || seen.has(file.id)) continue;
      seen.add(file.id);
      const chat = await readNativeChat(file, true).catch(() => null);
      if (!chat || ![chat.title, chat.project, chat.id].some(value => value.toLowerCase().includes(term))) continue;
      if (sessions.length === 80) return { sessions, hasMore: true };
      const { messages, ...entry } = chat;
      sessions.push(entry);
    }
    return { sessions, hasMore: false };
  }

  async function readHistory(id) {
    const file = (await nativeSessionFiles()).find(entry => entry.id === id);
    if (!file) throw new Error('找不到这条本机 Claude Code 会话。');
    const chat = await readNativeChat(file);
    if (!chat?.messages.length) throw new Error('这条会话没有可导入的对话。');
    // The native session already holds this history, so it is marked as fully synced.
    return { ...chat, native: { id, synced: chat.messages.length } };
  }

  return {
    id: 'claude', label: 'Claude Code', procs,
    findExecutable, launch, sendControl, scheduleIdle, stop,
    options: async () => ({ modes, models: modelChoices(), efforts }),
    validate, startTurn, sendInput, release, pending, respond, interrupt, setOption, defaults: project => ({ mode: permissionDefault(project) }), listHistory, readHistory,
    dispose: id => procs.get(id)?.child.kill(),
    disposeAll: () => { for (const proc of procs.values()) proc.child.kill(); },
  };
}
