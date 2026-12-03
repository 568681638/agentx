// Codex adapter: one long-lived `codex app-server` (JSON-RPC over stdio) per session.
import { spawn } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { attachRaw, clip, transcriptTurns } from './shared.mjs';

const codexHome = () => process.env.CODEX_HOME || join(homedir(), '.codex');
const codexInjected = /^(?:<(?:environment_context|user_instructions|permissions instructions|turn_aborted|collaboration_mode|skill|subagent_notification|user_shell_command)\b|# AGENTS\.md instructions)/;
const modes = ['manual', 'auto', 'bypassPermissions'];
// Characters of transcript handed over at once; Codex models have a 475k-token window.
const contextBudget = 280_000;
const optionPattern = { model: /^[\w.:/-]{0,80}$/, effort: /^[a-z]{0,16}$/ };
// Codex has no plan mode or per-tool rules: "ask" lets it request approval, the other two never ask.
const policies = {
  manual: { approvalPolicy: 'on-request', sandbox: 'workspace-write', sandboxPolicy: { type: 'workspaceWrite' } },
  auto: { approvalPolicy: 'never', sandbox: 'workspace-write', sandboxPolicy: { type: 'workspaceWrite' } },
  bypassPermissions: { approvalPolicy: 'never', sandbox: 'danger-full-access', sandboxPolicy: { type: 'dangerFullAccess' } },
};
const policyOf = session => policies[session.mode] || policies.manual;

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
  await walk(join(codexHome(), 'sessions'));
  await walk(join(codexHome(), 'archived_sessions'));
  return files.sort((a, b) => b.updated - a.updated);
}

async function codexThreadNames() {
  const names = new Map();
  const text = await readFile(join(codexHome(), 'session_index.jsonl'), 'utf8').catch(() => '');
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

// Tool output is stored either as a string or as an array of Response API parts.
function codexOutput(output) {
  let parts = output;
  if (parts && typeof parts === 'object' && !Array.isArray(parts)) parts = parts.content ?? parts.output ?? parts;
  if (typeof parts === 'string') {
    try {
      const parsed = JSON.parse(parts);
      if (Array.isArray(parsed)) parts = parsed;
    } catch {}
  }
  if (!Array.isArray(parts)) return { text: typeof parts === 'string' ? parts : String(parts ?? ''), images: [] };
  const text = parts.filter(part => typeof part?.text === 'string').map(part => part.text).join('\n').trim();
  const images = parts.filter(part => part?.type === 'image' || part?.type === 'input_image')
    .map(part => part.image_url ?? part.url).filter(url => typeof url === 'string');
  return { text, images };
}

function codexToolInput(item) {
  if (item.type === 'local_shell_call') return item.action?.command ?? item.action ?? '';
  return item.arguments ?? item.input ?? item.action?.command ?? '';
}

function parsedInput(input) {
  if (typeof input !== 'string') return input;
  try { return JSON.parse(input); } catch { return input; }
}

function codexToolDetail(input) {
  const value = parsedInput(input);
  const command = value?.command ?? value?.cmd ?? value?.file_path ?? value?.path ?? value?.query ?? value?.prompt;
  if (typeof command === 'string' && command) return clip(command.split('\n')[0], 200);
  const text = typeof input === 'string' ? input : JSON.stringify(input ?? '');
  return clip(text.split('\n')[0], 200);
}

// Reads a native Codex rollout into unified messages. Import keeps everything Codex handed to the
// model: text, reasoning summaries, every tool call with its input and output, and images.
async function readCodexChat(file, names, summary = false) {
  const input = createReadStream(file.path, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  const messages = [];
  const tools = new Map();
  let current = null;
  let project = '';
  let firstPrompt = '';
  let model = '';
  const assistant = () => {
    if (!current) current = { role: 'assistant', agent: 'codex', items: [], text: '' };
    if (!current.model && model) current.model = model;
    return current;
  };
  const flush = () => {
    if (!current) return;
    current.text = current.items.filter(item => item.type === 'text').map(item => item.text).join('\n\n').trim();
    if (current.items.length || current.text) messages.push(current);
    current = null;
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
      if (entry.type === 'turn_context') {
        if (typeof item.model === 'string') model = item.model;
        continue;
      }
      if (entry.type !== 'response_item') continue;
      if (item.type === 'message' && item.role === 'user') {
        const text = codexText(item.content);
        const images = Array.isArray(item.content) ? item.content.filter(part => part?.type === 'input_image' || part?.type === 'local_image') : [];
        if ((!text && !images.length) || codexInjected.test(text)) continue;
        if (!firstPrompt) firstPrompt = (text || '[图片]').replace(/\s+/g, ' ').slice(0, 80);
        if (summary && project) break;
        const parsed = [];
        for (const part of images) {
          const match = typeof part.image_url === 'string' && /^data:([^;,]+);base64,(.+)$/.exec(part.image_url);
          if (match && match[2].length <= 8_000_000) parsed.push({ media_type: match[1], data: match[2] });
        }
        if (summary) continue;
        flush();
        messages.push({ role: 'user', text, ...(parsed.length ? { images: parsed } : {}) });
      } else if (summary || !messages.length) {
        continue;
      } else if (item.type === 'message' && item.role === 'assistant') {
        const text = codexText(item.content);
        if (text) assistant().items.push({ type: 'text', text });
      } else if (item.type === 'reasoning') {
        const parts = Array.isArray(item.summary) && item.summary.length ? item.summary : item.content;
        const text = Array.isArray(parts) ? parts.filter(part => typeof part?.text === 'string').map(part => part.text).join('\n\n').trim() : '';
        if (text) assistant().items.push({ type: 'thinking', text, id: randomUUID() });
      } else if (['function_call', 'custom_tool_call', 'local_shell_call', 'mcp_tool_call', 'web_search_call'].includes(item.type)) {
        const rawInput = item.type === 'web_search_call' ? (item.action ?? item.query ?? '') : codexToolInput(item);
        const tool = {
          type: 'tool',
          id: item.call_id ?? item.id ?? randomUUID(),
          name: item.name ?? (item.type === 'local_shell_call' ? 'shell' : item.type === 'web_search_call' ? 'WebSearch' : 'tool'),
          detail: codexToolDetail(rawInput),
          input: clip(typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput, null, 2), 4000),
        };
        attachRaw(tool, { input: parsedInput(rawInput) });
        tools.set(tool.id, tool);
        assistant().items.push(tool);
      } else if (['function_call_output', 'custom_tool_call_output'].includes(item.type)) {
        const tool = tools.get(item.call_id);
        if (!tool) continue;
        const { text, images } = codexOutput(item.output);
        tool.result = clip(text, 20000);
        const exit = /"exit_code"\s*:\s*(-?\d+)/.exec(text);
        tool.isError = Boolean(exit && Number(exit[1]) !== 0);
        if (tool.raw) Object.assign(tool.raw, { result: text + (images.length ? `\n[${images.length} 张图片]` : ''), isError: tool.isError });
        if (!tool.isError && images.length) tool.hideResult = true;
        const sources = images.map(url => {
          const match = /^data:([^;,]+);base64,(.+)$/.exec(url);
          return match ? { type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } } : null;
        }).filter(Boolean);
        if (sources.length) Object.defineProperty(tool, 'toolImages', { value: sources, configurable: true, enumerable: false });
      }
    }
  } finally {
    lines.close();
    input.destroy();
  }
  flush();
  if (!firstPrompt || !project) return null;
  const title = (names.get(file.id) || firstPrompt).slice(0, 80);
  return { id: file.id, title, project, updated: file.updated, messages: summary ? [] : messages };
}

export function createCodexAgent({ uploads, bump, finishRun, raw, projectContext }) {
  const procs = new Map();
  let executable;
  let modelCache = null;

  function findExecutable() {
    executable ??= (async () => {
      const configured = process.env.CC_SIDEBAR_CODEX_EXECUTABLE;
      if (configured) {
        if (!isAbsolute(configured)) throw new Error('Codex CLI 的配置路径必须是绝对路径。');
        await access(configured);
        return configured;
      }
      // The Codex app keeps its CLI in versioned folders; use the newest one.
      const candidates = [];
      if (process.platform === 'win32') {
        const root = join(process.env.LOCALAPPDATA || homedir(), 'OpenAI', 'Codex', 'bin');
        for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
          const path = join(root, entry.name, 'codex.exe');
          const info = entry.isDirectory() && await stat(path).catch(() => null);
          if (info) candidates.push({ path, time: info.mtimeMs });
        }
      } else if (process.platform === 'darwin') {
        const path = '/Applications/Codex.app/Contents/Resources/codex';
        const info = await stat(path).catch(() => null);
        if (info) candidates.push({ path, time: info.mtimeMs });
      }
      return candidates.sort((a, b) => b.time - a.time)[0]?.path ?? (process.platform === 'win32' ? 'codex.exe' : 'codex');
    })();
    return executable;
  }

  function rpc(proc, method, params, timeoutMs = 60_000) {
    return new Promise((resolve, reject) => {
      const id = proc.next++;
      const timeout = setTimeout(() => {
        proc.calls.delete(id);
        reject(new Error('Codex 没有响应 ' + method + '。'));
      }, timeoutMs);
      proc.calls.set(id, (error, result) => {
        clearTimeout(timeout);
        proc.calls.delete(id);
        if (error) reject(error);
        else resolve(result);
      });
      proc.child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    });
  }

  const reply = (proc, id, payload) => proc.child.stdin.write(JSON.stringify({ id, ...payload }) + '\n');

  function scheduleIdle(proc) {
    clearTimeout(proc.idle);
    proc.idle = setTimeout(() => proc.child.kill(), 600_000);
    proc.idle.unref();
  }

  async function start(cwd, key) {
    const child = spawn(await findExecutable(), ['app-server'], { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const proc = { child, key, next: 1, calls: new Map(), threads: new Set(), run: null, stderr: '', idle: null };
    child.stderr.setEncoding('utf8').on('data', chunk => { proc.stderr = (proc.stderr + chunk).slice(-4000); });
    child.stdin.on('error', () => {});
    let closed = false;
    const close = (code, spawnError) => {
      if (closed) return;
      closed = true;
      clearTimeout(proc.idle);
      for (const finish of proc.calls.values()) finish(new Error(spawnError || 'Codex 已退出。'));
      if (key && procs.get(key) === proc) procs.delete(key);
      const run = proc.run;
      proc.run = null;
      if (run && !run.done) {
        if (spawnError) run.spawnError = spawnError;
        void finishRun(run, code ?? 1);
      }
      if (spawnError) executable = undefined;
    };
    child.on('error', () => close(1, '无法启动本机 Codex CLI。'));
    child.on('close', code => close(code));
    createInterface({ input: child.stdout.setEncoding('utf8') }).on('line', line => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message.method === undefined) {
        const error = message.error && new Error(message.error.message || 'Codex 拒绝了请求。');
        proc.calls.get(message.id)?.(error, message.result);
      } else if (message.id !== undefined) {
        request(proc, message);
      } else {
        try { notify(proc, message); } catch {}
      }
    });
    if (key) procs.set(key, proc);
    await rpc(proc, 'initialize', { clientInfo: { name: 'codex-cc', title: 'codex-cc', version: '0.5.0' }, capabilities: { experimentalApi: true } }, 30_000);
    child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
    return proc;
  }

  const ownEvent = (run, params) => run && params?.threadId === run.threadId && (!run.codexTurn || !params.turnId || params.turnId === run.codexTurn);

  function streamed(run, itemId, type) {
    let item = run.streamItems.get(itemId);
    if (!item) {
      item = { type, text: '', ...(type === 'thinking' ? { id: randomUUID() } : {}) };
      run.streamItems.set(itemId, item);
      run.items.push(item);
    }
    return item;
  }

  function toolItem(item) {
    switch (item.type) {
      case 'commandExecution': {
        const command = item.commandActions?.[0]?.command || item.command || '';
        return { name: 'Shell', detail: clip(command.split('\n')[0], 200), input: clip(item.command || '', 4000) };
      }
      case 'fileChange': {
        const changes = item.changes || [];
        return { name: 'Edit', detail: clip(changes.map(change => change.path).join(', '), 200),
          input: clip(changes.map(change => change.path + '\n' + (change.diff || '')).join('\n\n'), 4000) };
      }
      case 'mcpToolCall':
        return { name: item.server + '.' + item.tool, detail: clip(JSON.stringify(item.arguments ?? {}), 200), input: clip(JSON.stringify(item.arguments ?? {}, null, 2), 4000) };
      case 'dynamicToolCall':
        return { name: item.tool, detail: clip(JSON.stringify(item.arguments ?? {}), 200), input: clip(JSON.stringify(item.arguments ?? {}, null, 2), 4000) };
      case 'webSearch':
        return { name: 'WebSearch', detail: clip(item.query || '', 200) };
      case 'collabAgentToolCall':
        return { name: 'Agent', detail: clip((item.prompt || '').split('\n')[0], 200), input: clip(item.prompt || '', 4000) };
      case 'imageView':
        return { name: 'ImageView', detail: clip(item.path || '', 200) };
      case 'imageGeneration':
        return { name: 'ImageGeneration', detail: clip(item.revisedPrompt || '', 200) };
      default:
        return null;
    }
  }

  // The complete input and output of a tool call, kept for handing the session to another agent.
  function fullInput(item) {
    switch (item.type) {
      case 'commandExecution': return item.command || '';
      case 'fileChange': return (item.changes || []).map(change => change.path + '\n' + (change.diff || '')).join('\n\n');
      case 'mcpToolCall': case 'dynamicToolCall': return item.arguments ?? {};
      case 'webSearch': return item.query || '';
      case 'collabAgentToolCall': return item.prompt || '';
      case 'imageView': return item.path || '';
      case 'imageGeneration': return item.revisedPrompt || '';
      default: return '';
    }
  }

  function fullResult(item) {
    switch (item.type) {
      case 'commandExecution':
        return [item.aggregatedOutput ?? (item.status === 'declined' ? '已拒绝。' : ''), typeof item.exitCode === 'number' ? '退出码：' + item.exitCode : ''].filter(Boolean).join('\n');
      case 'fileChange': return item.status === 'completed' ? '已应用改动。' : item.status === 'declined' ? '已拒绝。' : '未能应用改动。';
      case 'mcpToolCall': return item.error?.message ?? (item.result?.content || []).map(part => part?.text ?? (part?.type ? `[${part.type}]` : '')).filter(Boolean).join('\n');
      case 'dynamicToolCall': return (item.contentItems || []).map(part => part?.text ?? (part?.type ? `[${part.type}]` : '')).filter(Boolean).join('\n');
      case 'webSearch': return (item.results || []).map(result => [result.title, result.url, result.snippet].filter(Boolean).join('\n')).join('\n\n');
      case 'imageGeneration': return item.failure ? String(item.failure) : (item.savedPath || '');
      default: return '';
    }
  }

  function finishTool(tool, item) {
    if (tool.raw) tool.raw.result = fullResult(item);
    if (item.type === 'commandExecution') {
      tool.result = clip(item.aggregatedOutput ?? (item.status === 'declined' ? '已拒绝。' : ''), 20000);
      tool.isError = item.status === 'failed' || item.status === 'declined' || (typeof item.exitCode === 'number' && item.exitCode !== 0);
    } else if (item.type === 'fileChange') {
      tool.isError = item.status !== 'completed';
      tool.result = tool.isError ? (item.status === 'declined' ? '已拒绝。' : '未能应用改动。') : '已应用改动。';
      if (!tool.isError) tool.hideResult = true;
    } else if (item.type === 'mcpToolCall') {
      tool.isError = Boolean(item.error) || item.status === 'failed';
      tool.result = clip(item.error?.message ?? (item.result?.content || []).map(part => part?.text ?? '').filter(Boolean).join('\n'), 20000);
    } else if (item.type === 'dynamicToolCall') {
      tool.isError = item.success === false;
      tool.result = clip((item.contentItems || []).map(part => part?.text ?? '').filter(Boolean).join('\n'), 20000);
    } else if (item.type === 'webSearch') {
      tool.result = clip((item.results || []).map(result => [result.title, result.url].filter(Boolean).join(' ')).join('\n'), 4000);
    } else if (item.type === 'imageGeneration') {
      tool.isError = Boolean(item.failure);
      tool.result = item.failure ? String(item.failure) : (item.savedPath || '');
    }
  }

  function notify(proc, { method, params }) {
    const run = proc.run;
    if (!ownEvent(run, params)) return;
    if (method === 'item/agentMessage/delta') {
      streamed(run, params.itemId, 'text').text += params.delta;
    } else if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
      streamed(run, params.itemId, 'thinking').text += params.delta;
    } else if (method === 'item/reasoning/summaryPartAdded') {
      const item = run.streamItems.get(params.itemId);
      if (item?.text) item.text += '\n\n';
    } else if (method === 'item/started') {
      const { item } = params;
      const tool = toolItem(item);
      if (!tool) return;
      const entry = { type: 'tool', id: item.id, ...tool };
      attachRaw(entry, { input: fullInput(item) });
      run.items.push(entry);
    } else if (method === 'item/completed') {
      const { item } = params;
      if (item.type === 'agentMessage') {
        if (typeof item.text === 'string' && item.text) streamed(run, item.id, 'text').text = item.text;
      } else if (item.type === 'reasoning') {
        const text = [...(item.summary || []), ...(run.streamItems.has(item.id) ? [] : item.content || [])].filter(part => typeof part === 'string').join('\n\n');
        if (text.trim() && !run.streamItems.get(item.id)?.text) streamed(run, item.id, 'thinking').text = text;
      } else if (item.type === 'plan' && item.text) {
        run.items.push({ type: 'note', text: item.text });
      } else if (item.type === 'contextCompaction') {
        run.items.push({ type: 'note', text: '已压缩上下文' });
      } else {
        const tool = run.items.find(entry => entry.type === 'tool' && entry.id === item.id);
        if (tool) finishTool(tool, item);
        else return;
      }
    } else if (method === 'thread/tokenUsage/updated') {
      const last = params.tokenUsage?.last;
      if (last) run.context = (last.inputTokens || 0) + (last.outputTokens || 0);
      if (params.tokenUsage?.modelContextWindow) run.window = params.tokenUsage.modelContextWindow;
    } else if (method === 'serverRequest/resolved') {
      run.requests.delete(String(params.requestId));
    } else if (method === 'error') {
      if (params.willRetry) run.status = '重试中：' + clip(params.error?.message || '', 120);
      else run.errorText = params.error?.message;
    } else if (method === 'model/rerouted') {
      run.model = params.toModel || params.model || run.model;
      return;
    } else if (method === 'turn/completed') {
      if (run.codexTurn && params.turn?.id !== run.codexTurn) return;
      const turn = params.turn || {};
      run.failed = turn.status === 'failed';
      run.final = run.failed ? (turn.error?.message || run.errorText || 'Codex 回复失败。') : null;
      run.duration = turn.durationMs ?? Date.now() - run.startedAt;
      proc.run = null;
      void finishRun(run, 0);
      return;
    } else {
      return;
    }
    if (method !== 'error') run.status = '';
    bump(run);
  }

  // Approval and question requests from Codex become the page's permission cards.
  function request(proc, message) {
    const run = proc.run;
    const { method, params } = message;
    const key = String(message.id);
    let view;
    if (method === 'item/commandExecution/requestApproval') {
      view = { kind: 'tool', tool: 'Shell', detail: clip(params.command || '', 300),
        input: clip([params.command, params.cwd && '目录：' + params.cwd, params.reason && '原因：' + params.reason].filter(Boolean).join('\n'), 1500), canAlways: true };
    } else if (method === 'item/fileChange/requestApproval') {
      const tool = run?.items.find(entry => entry.type === 'tool' && entry.id === params.itemId);
      view = { kind: 'tool', tool: 'Edit', detail: tool?.detail || params.grantRoot || '', input: clip([params.reason, tool?.input].filter(Boolean).join('\n\n'), 1500), canAlways: true };
    } else if (method === 'item/tool/requestUserInput') {
      view = { kind: 'question', questions: (params.questions || []).slice(0, 4).map(question => ({
        id: question.id,
        header: clip(question.header || '', 40),
        question: clip(question.question || '', 400),
        multiSelect: false,
        options: (question.options || []).slice(0, 8).map(option => ({ label: clip(option.label || '', 120), description: clip(option.description || '', 300) })),
      })) };
    }
    if (!view || !ownEvent(run, params)) {
      const decline = { 'item/commandExecution/requestApproval': { decision: 'decline' }, 'item/fileChange/requestApproval': { decision: 'decline' } }[method];
      return reply(proc, message.id, decline ? { result: decline } : { error: { code: -32601, message: 'codex-cc 不支持这个请求。' } });
    }
    run.requests.set(key, { view, rpcId: message.id, method });
    bump(run);
  }

  const pending = (id, request) => ({ id, ...request.view });

  function respond(run, requestId, request, { allow, always, answers }) {
    let result;
    if (request.method === 'item/tool/requestUserInput') {
      result = { answers: Object.fromEntries(request.view.questions.map(question => {
        const value = allow === false ? [] : answers?.[question.question];
        return [question.id, { answers: (Array.isArray(value) ? value : value ? [String(value)] : []).map(String) }];
      })) };
    } else {
      result = { decision: allow ? (always ? 'acceptForSession' : 'accept') : 'decline' };
    }
    reply(run.proc, request.rpcId, { result });
  }

  function interrupt(run) {
    const proc = run.proc;
    if (proc && run.threadId && run.codexTurn) void rpc(proc, 'turn/interrupt', { threadId: run.threadId, turnId: run.codexTurn }, 5000).catch(() => {});
    setTimeout(() => { if (!run.done) proc?.child.kill(); }, 3000).unref();
  }

  async function ensureThread(session, proc) {
    const native = session.native?.codex;
    const { approvalPolicy, sandbox } = policyOf(session);
    const params = { cwd: session.project, approvalPolicy, sandbox, model: session.model || null };
    const context = await projectContext?.(session.project).catch(() => '') || '';
    const contextState = context ? createHash('sha256').update(context).digest('hex') : 'none';
    if (!native) {
      const started = await rpc(proc, 'thread/start', { ...params, ...(context ? { developerInstructions: context } : {}) });
      session.native ??= {};
      session.native.codex = { id: started.thread.id, synced: 0, context: contextState };
      proc.threads.add(started.thread.id);
      session.resolved = started.model || session.resolved;
      return session.native.codex;
    }
    if (!proc.threads.has(native.id)) {
      const resumed = await rpc(proc, 'thread/resume', { ...params, threadId: native.id, excludeTurns: true });
      proc.threads.add(native.id);
      session.resolved = resumed.model || session.resolved;
    }
    // thread/resume 不接受 developerInstructions。已有线程在绑定新增、修改或删除后，
    // 用一条 developer 消息把最新说明写进线程的模型可见历史；旧会话第一次遇到绑定时也会补。
    // 旧会话本来就没有绑定（context 为空且没有记录）时不用注入。
    if (native.context === undefined && !context) native.context = contextState;
    if (native.context !== contextState) {
      const update = context || [
        '## Remote project binding',
        '',
        'This project no longer has a remote directory binding. Use the local working copy at ' + session.project + '.',
      ].join('\n');
      await rpc(proc, 'thread/inject_items', {
        threadId: native.id,
        items: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: update }] }],
      });
      native.context = contextState;
    }
    return session.native.codex;
  }

  const imageExtension = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

  // Injects the turns Codex has not seen into its thread as Responses API messages.
  async function catchUp(session, proc, native, upto) {
    if (native.synced >= upto) return;
    const turns = await transcriptTurns(session.messages.slice(native.synced, upto), 'codex', {
      fresh: native.synced === 0, budget: contextBudget, read: item => raw.read(session.id, item),
    });
    const items = turns.map(turn => turn.role === 'user' ? {
      type: 'message', role: 'user',
      content: [...turn.images.map(image => ({ type: 'input_image', image_url: 'data:' + image.media_type + ';base64,' + image.data })),
        { type: 'input_text', text: turn.text || '[图片]' }],
    } : { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: turn.text }] });
    if (items.length) await rpc(proc, 'thread/inject_items', { threadId: native.id, items });
    native.synced = upto;
  }

  async function startTurn(run, message) {
    const { session } = run;
    let proc = procs.get(session.id);
    clearTimeout(proc?.idle);
    proc ??= await start(session.project, session.id);
    clearTimeout(proc.idle);
    proc.run = run;
    run.proc = proc;
    run.streamItems = new Map();
    const native = await ensureThread(session, proc);
    run.threadId = native.id;
    run.model = session.resolved;
    await catchUp(session, proc, native, run.turn);
    if (run.stopped) {
      void finishRun(run, 0);
      return;
    }
    const input = [];
    if (message.images?.length) {
      const folder = join(uploads, session.id, 'codex-images');
      await mkdir(folder, { recursive: true });
      for (const image of message.images) {
        const path = join(folder, randomUUID() + '.' + (imageExtension[image.media_type] || 'png'));
        await writeFile(path, Buffer.from(image.data, 'base64'));
        input.push({ type: 'localImage', path });
      }
    }
    const body = [message.text, ...(message.files || []).map(file => '[附件] ' + file.path)].filter(Boolean).join('\n');
    if (body) input.push({ type: 'text', text: body, text_elements: [] });
    const { approvalPolicy, sandboxPolicy } = policyOf(session);
    run.startedAt = Date.now();
    run.limit = setTimeout(() => proc.child.kill(), 900_000);
    const started = await rpc(proc, 'turn/start', {
      threadId: native.id, input, approvalPolicy, sandboxPolicy,
      ...(session.model ? { model: session.model } : {}), ...(session.effort ? { effort: session.effort } : {}),
    });
    run.codexTurn ??= started?.turn?.id;
  }

  function release(run) {
    const proc = run.proc;
    if (!proc) return;
    proc.run = null;
    if (procs.get(run.session.id) === proc) scheduleIdle(proc);
  }

  function validate(option, value) {
    if (option === 'mode') return modes.includes(value);
    return typeof value === 'string' && Boolean(optionPattern[option]?.test(value));
  }

  // Codex reads its settings at the start of every turn, so a change applies from the next turn.
  async function setOption(session, option, value) {
    session[option] = value;
    return value;
  }

  async function options() {
    if (!modelCache || Date.now() - modelCache.time > 600_000) {
      const proc = await start(homedir());
      try {
        const { data } = await rpc(proc, 'model/list', {}, 30_000);
        modelCache = { time: Date.now(), data: (data || []).filter(model => !model.hidden) };
      } finally {
        proc.child.kill();
      }
    }
    const models = [{ value: '' }, ...modelCache.data.map(model => ({ value: model.id, label: model.displayName || model.id, hint: clip(model.description || '', 120) }))];
    const efforts = ['', ...new Set(modelCache.data.flatMap(model => (model.supportedReasoningEfforts || []).map(effort => effort.reasoningEffort)))];
    return { modes, models, efforts };
  }

  async function listHistory(query, owned) {
    const names = await codexThreadNames();
    const term = typeof query === 'string' ? query.trim().toLowerCase().slice(0, 200) : '';
    const sessions = [];
    for (const file of await codexSessionFiles()) {
      if (owned.has(file.id)) continue;
      const chat = await readCodexChat(file, names, true).catch(() => null);
      if (!chat || ![chat.title, chat.project, chat.id].some(value => value.toLowerCase().includes(term))) continue;
      if (sessions.length === 80) return { sessions, hasMore: true };
      const { messages, ...entry } = chat;
      sessions.push(entry);
    }
    return { sessions, hasMore: false };
  }

  async function readHistory(id) {
    const file = (await codexSessionFiles()).find(entry => entry.id === id);
    if (!file) throw new Error('找不到这条 Codex 会话。');
    const chat = await readCodexChat(file, await codexThreadNames());
    if (!chat?.messages.length) throw new Error('这条 Codex 会话没有可导入的对话。');
    // The thread already holds this history, so it is marked as fully synced.
    return { ...chat, native: { id, synced: chat.messages.length } };
  }

  return {
    id: 'codex', label: 'Codex', procs,
    options, validate, startTurn, release, pending, respond, interrupt, setOption, listHistory, readHistory,
    dispose: id => procs.get(id)?.child.kill(),
    disposeAll: () => { for (const proc of procs.values()) proc.child.kill(); },
  };
}
