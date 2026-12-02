// Helpers shared by the server and the agent adapters.
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const agentLabels = { claude: 'Claude Code', codex: 'Codex' };

export const clip = (value, limit) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value) ?? '';
  return text.length > limit ? text.slice(0, limit) + '…' : text;
};

const asText = value => typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? '';

// Tool items carry their complete input and output in `raw`. It is not enumerable, so it never
// reaches the page through polling; when the turn ends it is written to its own file.
export function attachRaw(item, raw) {
  Object.defineProperty(item, 'raw', { value: raw, writable: true, configurable: true, enumerable: false });
  return raw;
}

export function rawStore(uploads) {
  const folder = sessionId => join(uploads, sessionId, 'tool-data');
  return {
    async save(sessionId, items) {
      for (const item of items) {
        if (!item.raw || item.rawRef) continue;
        const name = randomUUID() + '.json';
        await mkdir(folder(sessionId), { recursive: true });
        await writeFile(join(folder(sessionId), name), JSON.stringify(item.raw), 'utf8');
        item.rawRef = name;
      }
    },
    async read(sessionId, item) {
      if (!/^[0-9a-f-]{36}\.json$/.test(item.rawRef || '')) return null;
      return JSON.parse(await readFile(join(folder(sessionId), item.rawRef), 'utf8').catch(() => 'null'));
    },
  };
}

const userText = message => [message.text, ...(message.files || []).map(file => '[附件] ' + file.path)].filter(Boolean).join('\n');

// One part per item, in the order the agent produced them. `brief` is only used when the
// transcript does not fit the target's context window.
async function assistantParts(message, read) {
  const parts = [];
  for (const item of message.items || []) {
    if (item.type === 'text' && item.text?.trim()) parts.push({ full: item.text.trim() });
    else if (item.type === 'thinking' && item.text?.trim()) {
      const full = '〔思考〕\n' + item.text.trim();
      parts.push({ full, brief: '' });
    } else if (item.type === 'note' && item.text?.trim()) parts.push({ full: '〔' + item.text.trim() + '〕' });
    else if (item.type === 'tool') {
      const raw = await read(item).catch(() => null);
      // Records written before full storage only have the shortened fields shown on the page.
      const input = raw?.input ?? item.input ?? item.content ?? (item.diff ? '原文：\n' + item.diff.old + '\n改为：\n' + item.diff.new : item.detail) ?? '';
      const result = raw?.result ?? item.result ?? '';
      const isError = raw?.isError ?? item.isError;
      const head = `〔工具调用：${item.name}〕`;
      const full = [head, '参数：\n' + asText(input), (isError ? '输出（出错）：\n' : '输出：\n') + asText(result)].join('\n');
      parts.push({ full, brief: clip(`${head}${item.detail || ''}${result ? ' → ' + asText(result).replace(/\s+/g, ' ') : ''}`, 400) });
    }
  }
  if (!parts.length && message.text?.trim()) parts.push({ full: message.text.trim() });
  else if (message.note) parts.push({ full: message.note });
  return parts;
}

const size = turn => turn.parts.reduce((total, part) => total + (part.brief !== undefined && turn.briefed ? part.brief : part.full).length, 0);
const render = turn => turn.parts.map(part => turn.briefed && part.brief !== undefined ? part.brief : part.full).filter(Boolean).join('\n\n');

// Converts unified messages into alternating turns another agent can read. Everything the session
// recorded is passed on: messages, images, thinking, every tool call with its complete input and
// output. Only when the turns exceed `budget` characters are the oldest tool calls shortened,
// and after that the oldest turns left out.
export async function transcriptTurns(messages, target, { fresh = false, budget = 300_000, read = async () => null } = {}) {
  const turns = [];
  for (const message of messages) {
    if (message.role === 'assistant' && message.error && !message.items?.length) continue;
    let parts;
    if (message.role === 'user') {
      const text = userText(message);
      parts = text ? [{ full: text }] : [];
    } else {
      parts = await assistantParts(message, read);
      const agent = message.agent || 'claude';
      if (parts.length && agent !== target) parts.unshift({ full: `[${agentLabels[agent] || agent} 的回复]` });
    }
    const images = message.role === 'user' ? (message.images || []) : [];
    if (!parts.length && !images.length) continue;
    const last = turns.at(-1);
    if (last?.role === message.role) {
      last.parts.push(...parts);
      last.images.push(...images);
    } else {
      turns.push({ role: message.role, parts, images: [...images], briefed: false });
    }
  }
  let total = turns.reduce((sum, turn) => sum + size(turn), 0);
  for (const turn of turns.slice(0, -1)) {
    if (total <= budget) break;
    if (!turn.parts.some(part => part.brief !== undefined)) continue;
    const before = size(turn);
    turn.briefed = true;
    total -= before - size(turn);
  }
  let start = 0;
  while (start < turns.length - 1 && total > budget) total -= size(turns[start++]);
  if (fresh) while (start < turns.length - 1 && turns[start].role !== 'user') start++;
  const briefed = turns.slice(start).filter(turn => turn.briefed).length;
  const kept = turns.slice(start).map(turn => ({ role: turn.role, text: render(turn), images: turn.images }));
  const notes = [start ? `较早的 ${start} 段记录超出上下文窗口，已省略。` : '', briefed ? `较早的 ${briefed} 段里，工具调用已压缩为摘要。` : ''].join('');
  if (kept.length && (fresh || notes)) {
    const sources = [...new Set(messages.filter(message => message.role === 'assistant').map(message => agentLabels[message.agent || 'claude']))];
    const header = fresh
      ? `[以下是此前的对话记录${sources.length ? '（' + sources.join('、') + '）' : ''}，包含思考过程和每次工具调用的参数与输出。${notes}请在此基础上继续。]`
      : `[${notes}]`;
    kept[0].text = header + '\n\n' + kept[0].text;
  }
  return kept;
}
