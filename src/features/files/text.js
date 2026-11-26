// Text / code helpers: language detection by extension, preview extraction (first lines + line count).
const fs = require('fs');

const PREVIEW_LINES = 5;
const PREVIEW_MAX_CHARS = 2048;
const EXTRACT_MAX_BYTES = 5 * 1024 * 1024;
const SNIPPET_MAX_BYTES = 1024 * 1024;

// highlight.js language ids offered for snippets (label shown in the UI comes from the client).
const LANGUAGES = [
  'plaintext', 'bash', 'c', 'cpp', 'csharp', 'css', 'dart', 'diff', 'dockerfile', 'go', 'graphql', 'ini', 'java', 'javascript',
  'json', 'kotlin', 'lua', 'makefile', 'markdown', 'objectivec', 'perl', 'php', 'powershell', 'python', 'r', 'ruby', 'rust',
  'scala', 'scss', 'shell', 'sql', 'swift', 'typescript', 'vbnet', 'xml', 'yaml',
];
const LANG_SET = new Set(LANGUAGES);

const EXT_LANG = {
  txt: 'plaintext', log: 'plaintext', text: 'plaintext', csv: 'plaintext', tsv: 'plaintext',
  sh: 'bash', bash: 'bash', zsh: 'bash', c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp', cs: 'csharp',
  css: 'css', dart: 'dart', diff: 'diff', patch: 'diff', dockerfile: 'dockerfile', go: 'go', graphql: 'graphql', gql: 'graphql',
  ini: 'ini', toml: 'ini', cfg: 'ini', conf: 'ini', env: 'ini', java: 'java', js: 'javascript', mjs: 'javascript', cjs: 'javascript',
  jsx: 'javascript', json: 'json', kt: 'kotlin', kts: 'kotlin', lua: 'lua', mk: 'makefile', md: 'markdown', markdown: 'markdown',
  m: 'objectivec', pl: 'perl', php: 'php', ps1: 'powershell', psm1: 'powershell', py: 'python', r: 'r', rb: 'ruby', rs: 'rust',
  scala: 'scala', scss: 'scss', sass: 'scss', sql: 'sql', swift: 'swift', ts: 'typescript', tsx: 'typescript', vb: 'vbnet',
  xml: 'xml', html: 'xml', htm: 'xml', svg: 'xml', vue: 'xml', yml: 'yaml', yaml: 'yaml',
};
const SPECIAL_NAMES = { dockerfile: 'dockerfile', makefile: 'makefile', '.env': 'ini', '.gitignore': 'plaintext' };

const extOf = (name) => {
  const n = String(name || '').toLowerCase();
  const i = n.lastIndexOf('.');
  return i > 0 && i < n.length - 1 ? n.slice(i + 1).slice(0, 20) : '';
};

function languageFor(name) {
  const base = String(name || '').toLowerCase().split(/[\\/]/).pop();
  if (SPECIAL_NAMES[base]) return SPECIAL_NAMES[base];
  return EXT_LANG[extOf(base)] || null;
}

// Is this upload a text/code file we can preview?
function isTextLike(name, mime) {
  const m = String(mime || '').toLowerCase();
  if (/^text\//.test(m) || /^application\/(json|xml|javascript|x-sh|x-yaml|sql|x-httpd-php|toml)$/.test(m)) return true;
  return !!languageFor(name);
}

const cleanLang = (l) => (LANG_SET.has(String(l || '')) ? String(l) : null);

// Is this buffer binary? (NUL byte in the first 8 KB or too many invalid sequences)
function looksBinary(buf) {
  const head = buf.subarray(0, 8192);
  if (head.includes(0)) return true;
  const s = head.toString('utf8');
  const bad = (s.match(/�/g) || []).length;
  return s.length > 0 && bad / s.length > 0.01;
}

function previewOf(text) {
  const lines = text.split(/\r\n|\r|\n/);
  const head = lines.slice(0, PREVIEW_LINES).join('\n').slice(0, PREVIEW_MAX_CHARS);
  const lineCount = text.length ? lines.length - (/(\r\n|\r|\n)$/.test(text) ? 1 : 0) : 0;
  return { preview: head, lineCount };
}

// Read a text file from disk and compute {preview, lineCount} (null when not text / too large / binary).
function extract(full, size) {
  try {
    if (size > EXTRACT_MAX_BYTES) {
      const fd = fs.openSync(full, 'r');
      const buf = Buffer.alloc(8192);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      const b = buf.subarray(0, n);
      if (looksBinary(b)) return null;
      return { preview: previewOf(b.toString('utf8')).preview, lineCount: null };
    }
    const buf = fs.readFileSync(full);
    if (looksBinary(buf)) return null;
    return previewOf(buf.toString('utf8').replace(/^﻿/, ''));
  } catch { return null; }
}

module.exports = {
  LANGUAGES, LANG_SET, PREVIEW_LINES, SNIPPET_MAX_BYTES, extOf, languageFor, isTextLike, cleanLang, looksBinary, previewOf, extract,
};
