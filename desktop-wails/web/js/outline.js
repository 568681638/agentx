// File structure outline, the way an editor's breadcrumb shows symbols.
// Heuristic, dependency-free parsing per language family: enough to list functions,
// classes, JSON keys, markdown headings and YAML/TOML sections with line numbers.
// Loaded before the page script; exposes window.fileOutline.
(function () {
  const MAX = 400;

  const trim = (value, limit) => {
    const text = String(value || '').trim();
    return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
  };

  const indentDepth = () => {
    const stack = [0];
    return indent => {
      while (stack.length > 1 && indent < stack[stack.length - 1]) stack.pop();
      if (indent > stack[stack.length - 1]) stack.push(indent);
      return stack.length - 1;
    };
  };

  // Patterns are matched in order; the first hit on a line wins.
  const codePatterns = [
    [/^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/, '函数'],
    [/^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, '类'],
    [/^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/, '接口'],
    [/^\s*(?:export\s+)?enum\s+([A-Za-z_$][\w$]*)/, '枚举'],
    [/^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=/, '类型'],
    [/^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/, '函数'],
    [/^\s*def\s+([A-Za-z_][\w]*)\s*\(/, '函数'],
    [/^\s*class\s+([A-Za-z_][\w]*)/, '类'],
    [/^\s*(?:async\s+)?func\s+(?:\([^)]*\)\s*)?([A-Za-z_][\w]*)\s*\(/, '函数'],
    [/^\s*type\s+([A-Za-z_][\w]*)\s+(?:struct|interface)\b/, '类型'],
    [/^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_][\w]*)/, '函数'],
    [/^\s*(?:pub\s+)?(?:struct|enum|trait)\s+([A-Za-z_][\w]*)/, '类型'],
    [/^\s*impl(?:\s*<[^>]*>)?\s+([A-Za-z_][\w:<>, ]*)/, '实现'],
    [/^\s*(?:public|private|protected|internal|static|final|abstract|\s)*\s*(?:class|interface|enum|record)\s+([A-Za-z_][\w]*)/, '类型'],
    [/^\s*([A-Za-z_][\w]*)\s*:\s*(?:async\s*)?function\b/, '函数'],
  ];

  const family = path => {
    const name = String(path || '').toLowerCase().split('/').pop();
    const ext = name.includes('.') ? name.split('.').pop() : '';
    if (['js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts'].includes(ext)) return 'code';
    if (['py', 'pyi'].includes(ext)) return 'code';
    if (['go', 'rs', 'java', 'kt', 'kts', 'cs', 'swift', 'dart', 'scala'].includes(ext)) return 'code';
    if (['php', 'rb', 'lua', 'c', 'h', 'cc', 'cpp', 'cxx', 'hpp'].includes(ext)) return 'code';
    if (ext === 'json') return 'json';
    if (['jsonc', 'jsonl'].includes(ext)) return 'json';
    if (['md', 'mdx', 'markdown'].includes(ext)) return 'markdown';
    if (['yaml', 'yml'].includes(ext)) return 'yaml';
    if (['toml', 'ini', 'cfg', 'properties', 'env', 'conf'].includes(ext)) return 'toml';
    if (['css', 'scss', 'sass', 'less'].includes(ext)) return 'css';
    if (['html', 'htm', 'vue', 'svelte', 'xml', 'xaml', 'svg'].includes(ext)) return 'markup';
    if (['sh', 'bash', 'zsh', 'ps1', 'psm1'].includes(ext)) return 'code';
    return '';
  };

  function codeSymbols(text) {
    const depthOf = indentDepth();
    const out = [];
    text.split('\n').forEach((line, index) => {
      if (out.length >= MAX) return;
      if (!line.trim() || line.trimStart().startsWith('//') || line.trimStart().startsWith('*')) return;
      for (const [pattern, kind] of codePatterns) {
        const match = pattern.exec(line);
        if (!match) continue;
        const name = trim(match[1], 80);
        if (!name) return;
        out.push({ name, kind, line: index + 1, depth: depthOf(line.search(/\S/)) });
        return;
      }
    });
    return out;
  }

  function markdownSymbols(text) {
    const out = [];
    let fenced = false;
    text.split('\n').forEach((line, index) => {
      if (/^\s*(```|~~~)/.test(line)) { fenced = !fenced; return; }
      if (fenced || out.length >= MAX) return;
      const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
      if (!match) return;
      out.push({ name: trim(match[2], 80), kind: '标题', line: index + 1, depth: match[1].length - 1 });
    });
    return out;
  }

  // JSON: use a real parse when possible so keys and nesting are exact.
  function jsonSymbols(text) {
    const out = [];
    const walk = (value, depth) => {
      if (out.length >= MAX || depth > 6) return;
      if (Array.isArray(value)) {
        value.slice(0, 40).forEach((item, index) => {
          if (item && typeof item === 'object') {
            out.push({ name: '[' + index + ']', kind: '项', line: 0, depth });
            walk(item, depth + 1);
          }
        });
        return;
      }
      if (!value || typeof value !== 'object') return;
      for (const key of Object.keys(value).slice(0, 200)) {
        out.push({ name: key, kind: '键', line: 0, depth });
        walk(value[key], depth + 1);
      }
    };
    let parsed;
    try { parsed = JSON.parse(text); } catch { parsed = null; }
    if (parsed !== null) {
      walk(parsed, 0);
      // Map each key back to its line by scanning, so the list can jump.
      const cursor = new Map();
      text.split('\n').forEach((line, index) => {
        const match = /"((?:[^"\\]|\\.)+)"\s*:/.exec(line);
        if (!match) return;
        const name = match[1];
        cursor.set(name, (cursor.get(name) || []).concat(index + 1));
      });
      for (const symbol of out) {
        const lines = cursor.get(symbol.name);
        if (lines && lines.length) symbol.line = lines.shift();
      }
      return out;
    }
    // Unparseable (comments, trailing commas): fall back to indentation scanning.
    const depthOf = indentDepth();
    text.split('\n').forEach((line, index) => {
      if (out.length >= MAX) return;
      const match = /^\s*"((?:[^"\\]|\\.)+)"\s*:/.exec(line);
      if (!match) return;
      out.push({ name: trim(match[1], 80), kind: '键', line: index + 1, depth: depthOf(line.search(/\S/)) });
    });
    return out;
  }

  function yamlSymbols(text) {
    const out = [];
    let depth = 0;
    text.split('\n').forEach((line, index) => {
      if (out.length >= MAX || /^\s*#/.test(line)) return;
      const indent = line.search(/\S/);
      if (indent < 0) return;
      const match = /^(\s*)([A-Za-z_][\w.-]*):/.exec(line);
      if (!match) return;
      depth = depthOfLine(depth, indent);
      if (depth > 1) return;
      out.push({ name: match[2], kind: '键', line: index + 1, depth });
    });
    return out;
    function depthOfLine(current, indent) {
      // 0 for the first level, 1 for a nested one; deeper keys are noise here.
      return indent === 0 ? 0 : 1;
    }
  }

  function tomlSymbols(text) {
    const out = [];
    text.split('\n').forEach((line, index) => {
      if (out.length >= MAX) return;
      const section = /^\s*\[+([^\]]+)\]+\s*$/.exec(line);
      if (section) { out.push({ name: trim(section[1], 80), kind: '节', line: index + 1, depth: 0 }); return; }
      if (/^\s/.test(line) && line.trim() && !/^\s*[#;]/.test(line)) return;
      const key = /^([A-Za-z_][\w.-]*)\s*=/.exec(line);
      if (key) out.push({ name: key[1], kind: '键', line: index + 1, depth: 1 });
    });
    return out;
  }

  function cssSymbols(text) {
    const out = [];
    text.split('\n').forEach((line, index) => {
      if (out.length >= MAX) return;
      const selector = /^\s*([^{}/][^{}]*?)\s*\{\s*$/.exec(line);
      if (!selector) return;
      const name = trim(selector[1].replace(/\s+/g, ' '), 80);
      if (!name || name.startsWith('@')) return;
      out.push({ name, kind: '选择器', line: index + 1, depth: 0 });
    });
    return out;
  }

  // VS Code's HTML outline is the element tree: html > head > meta/link/title > body ...
  const voidTags = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link',
    'meta', 'param', 'source', 'track', 'wbr', '!doctype', '!DOCTYPE']);

  function markupSymbols(text) {
    const out = [];
    const stack = [];
    const tagRe = /<!--[\s\S]*?-->|<!doctype[^>]*>|<(\/?)([A-Za-z][\w:.-]*)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>/gi;
    let scanned = 0;
    let line = 1;
    for (const match of text.matchAll(tagRe)) {
      if (out.length >= MAX) break;
      // Count the newlines between the previous match and this one to get its line number.
      for (let i = scanned; i < match.index; i++) if (text.charCodeAt(i) === 10) line++;
      scanned = match.index;
      if (match[0].startsWith('<!--') || match[0].startsWith('<!')) continue; // comments and doctype are not symbols
      const raw = match[2] || 'doctype';
      const name = raw.toLowerCase();
      if (match[1] === '/') {
        // Closing tag: drop back to the matching open element when there is one.
        for (let i = stack.length - 1; i >= 0; i--) {
          if (stack[i] === name) { stack.length = i; break; }
        }
        continue;
      }
      const depth = stack.length;
      if (!voidTags.has(name) || name === '!doctype') {
        out.push({ name, kind: '标签', line, depth: Math.min(depth, 8) });
      } else {
        out.push({ name, kind: '标签', line, depth: Math.min(depth, 8) });
      }
      if (!match[4] && !voidTags.has(name)) stack.push(name);
    }
    return out;
  }

  function analyze(path, text) {
    if (typeof text !== 'string' || !text || text.length > 4_000_000) return [];
    const kind = family(path);
    try {
      switch (kind) {
        case 'code': return codeSymbols(text);
        case 'json': return jsonSymbols(text);
        case 'markdown': return markdownSymbols(text);
        case 'yaml': return yamlSymbols(text);
        case 'toml': return tomlSymbols(text);
        case 'css': return cssSymbols(text);
        case 'markup': return markupSymbols(text);
        default: return [];
      }
    } catch {
      return [];
    }
  }

  window.fileOutline = { analyze };
})();
