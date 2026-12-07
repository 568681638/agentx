// File icons are VS Code's own Seti theme: the same font glyphs and colours the Explorer uses.
// The font lives in vendor/seti (MIT, from microsoft/vscode). This module is loaded before the
// main page script and exposes window.fileIcons so any panel can reuse it.
(function () {
  const setiIcons = {
    javascript: ['', '#cbcb41'], typescript: ['', '#519aba'],
    javascriptreact: ['', '#519aba'], typescriptreact: ['', '#519aba'],
    python: ['', '#519aba'], go: ['', '#519aba'], rust: ['', '#6d8086'],
    ruby: ['', '#cc3e44'], php: ['', '#a074c4'], java: ['', '#cc3e44'],
    kotlin: ['', '#e37933'], csharp: ['', '#519aba'], c: ['', '#519aba'],
    cpp: ['', '#519aba'], swift: ['', '#e37933'], lua: ['', '#519aba'],
    dart: ['', '#519aba'], r: ['', '#519aba'], html: ['', '#e37933'],
    vue: ['', '#8dc149'], xml: ['', '#e37933'], css: ['', '#519aba'],
    scss: ['', '#f55385'], sass: ['', '#f55385'], less: ['', '#519aba'],
    json: ['', '#cbcb41'], jsonc: ['', '#cbcb41'], yaml: ['', '#a074c4'],
    markdown: ['', '#519aba'], text: ['', '#6d8086'], sql: ['', '#f55385'],
    shellscript: ['', '#8dc149'], powershell: ['', '#519aba'], bat: ['', '#519aba'],
    terraform: ['', '#a074c4'], dockerfile: ['', '#519aba'], makefile: ['', '#e37933'],
    ignore: ['', '#41535b'], properties: ['', '#6d8086'], dotenv: ['', '#6d8086'],
    image: ['', '#a074c4'], svg: ['', '#a074c4'], pdf: ['', '#cc3e44'],
    zip: ['', '#6d8086'], toml: ['', '#6d8086'], csv: ['', '#8dc149'],
    ipynb: ['', '#519aba'],
  };
  const setiExt = {
    js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascriptreact',
    ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'typescriptreact',
    py: 'python', pyi: 'python', go: 'go', rs: 'rust', rb: 'ruby', php: 'php', java: 'java',
    kt: 'kotlin', kts: 'kotlin', cs: 'csharp', c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp', cxx: 'cpp', hpp: 'cpp',
    swift: 'swift', lua: 'lua', dart: 'dart', r: 'r', html: 'html', htm: 'html', vue: 'vue',
    xml: 'xml', xaml: 'xml', plist: 'xml', css: 'css', scss: 'scss', sass: 'sass', less: 'less',
    json: 'json', jsonc: 'jsonc', yaml: 'yaml', yml: 'yaml', toml: 'toml', ini: 'properties',
    cfg: 'properties', conf: 'properties', properties: 'properties', env: 'dotenv',
    md: 'markdown', mdx: 'markdown', rst: 'markdown', txt: 'text', log: 'text',
    sql: 'sql', graphql: 'sql', gql: 'sql', sh: 'shellscript', bash: 'shellscript', zsh: 'shellscript',
    fish: 'shellscript', ps1: 'powershell', psm1: 'powershell', bat: 'bat', cmd: 'bat',
    tf: 'terraform', tfvars: 'terraform', png: 'image', jpg: 'image', jpeg: 'image', gif: 'image',
    webp: 'image', bmp: 'image', ico: 'image', avif: 'image', svg: 'svg', pdf: 'pdf', csv: 'csv',
    zip: 'zip', tar: 'zip', gz: 'zip', '7z': 'zip', rar: 'zip', jar: 'zip', ipynb: 'ipynb',
  };
  const setiNames = {
    dockerfile: 'dockerfile', 'docker-compose.yml': 'dockerfile', 'docker-compose.yaml': 'dockerfile',
    makefile: 'makefile', 'cmakelists.txt': 'makefile',
    '.gitignore': 'ignore', '.gitattributes': 'ignore', '.dockerignore': 'ignore',
    '.editorconfig': 'properties', '.env': 'dotenv', 'package-lock.json': 'json', 'pnpm-lock.yaml': 'yaml',
  };
  const fallback = ['', ''];

  function setiFor(name) {
    const lower = String(name || '').toLowerCase();
    const named = setiNames[lower];
    if (named) return setiIcons[named] || fallback;
    const dot = lower.lastIndexOf('.');
    const lang = dot > 0 ? setiExt[lower.slice(dot + 1)] : '';
    return (lang && setiIcons[lang]) || fallback;
  }

  function fileIcon(name) {
    const [ch, color] = setiFor(name);
    const el = Object.assign(document.createElement('span'), { className: 'seti-ico', textContent: ch });
    el.setAttribute('aria-hidden', 'true');
    if (color) el.style.color = color;
    return el;
  }

  window.fileIcons = { fileIcon, setiFor };
})();
