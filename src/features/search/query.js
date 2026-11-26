// Search query language (Slack-compatible, with Spanish aliases).
//   words, "exact phrases", -exclude, -"exclude phrase"
//   in:#canal  in:@persona  from:@persona  from:me  to:me  to:@persona
//   before:AAAA-MM-DD  after:…  on:…  during:(AAAA | AAAA-MM | mes | today | yesterday | week | month | year)
//   has:link has:file has:pin has:reaction has::emoji:   is:thread is:saved
// Spanish aliases: en: de: para: antes: despues:/después: el: durante: tiene: es:
// parse() is pure: it only splits text; names/channels/dates are resolved by the engine.

const KEY_ALIASES = {
  in: 'in', en: 'in',
  from: 'from', de: 'from',
  to: 'to', para: 'to',
  before: 'before', antes: 'before',
  after: 'after', despues: 'after', 'después': 'after',
  on: 'on', el: 'on',
  during: 'during', durante: 'during',
  has: 'has', tiene: 'has',
  is: 'is', es: 'is',
};

const HAS_ALIASES = {
  link: 'link', links: 'link', enlace: 'link', enlaces: 'link', url: 'link',
  file: 'file', files: 'file', archivo: 'file', archivos: 'file',
  pin: 'pin', pins: 'pin', pinned: 'pin', fijado: 'pin', fijados: 'pin', anclado: 'pin',
  reaction: 'reaction', reactions: 'reaction', 'reacción': 'reaction', reaccion: 'reaction', reacciones: 'reaction',
};
const IS_ALIASES = {
  thread: 'thread', threads: 'thread', hilo: 'thread', hilos: 'thread',
  saved: 'saved', guardado: 'saved', guardados: 'saved', later: 'saved',
  pinned: 'pin', fijado: 'pin',
};

const norm = (s) => String(s || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

// Split raw text into tokens: {neg, key, value, quoted}
function tokenize(input) {
  const s = String(input || '').slice(0, 500);
  const out = [];
  let i = 0;
  const readQuoted = () => { // s[i] === '"'
    const end = s.indexOf('"', i + 1);
    const v = end === -1 ? s.slice(i + 1) : s.slice(i + 1, end);
    i = end === -1 ? s.length : end + 1;
    return v;
  };
  const readWord = () => { const st = i; while (i < s.length && !/\s/.test(s[i])) i++; return s.slice(st, i); };
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length) break;
    let neg = false;
    if (s[i] === '-' && i + 1 < s.length && !/\s/.test(s[i + 1])) { neg = true; i++; }
    if (s[i] === '"') { out.push({ neg, key: null, value: readQuoted(), quoted: true }); continue; }
    const m = /^([A-Za-zÀ-ÿ]+):(?=\S)/.exec(s.slice(i, i + 20));
    const key = m ? KEY_ALIASES[norm(m[1])] : null;
    if (m && key) {
      i += m[0].length;
      if (s[i] === '"') out.push({ neg, key, value: readQuoted(), quoted: true });
      else out.push({ neg, key, value: readWord(), quoted: false });
      continue;
    }
    out.push({ neg, key: null, value: readWord(), quoted: false });
  }
  return out;
}

// Word pieces the FTS tokenizer would produce (letters/numbers).
const pieces = (v) => String(v || '').match(/[\p{L}\p{N}]+/gu) || [];

function parse(input) {
  const q = {
    words: [], phrases: [], negWords: [], negPhrases: [],
    in: [], notIn: [], from: [], notFrom: [], to: [],
    before: null, after: null, on: null, during: null,
    has: new Set(), hasEmoji: [], is: new Set(),
    unknown: [],
  };
  for (const t of tokenize(input)) {
    if (!t.key) {
      const p = pieces(t.value);
      if (!p.length) continue;
      const asPhrase = t.quoted || p.length > 1;
      if (t.neg) (asPhrase ? q.negPhrases : q.negWords).push(asPhrase ? p.join(' ') : p[0]);
      else (asPhrase ? q.phrases : q.words).push(asPhrase ? p.join(' ') : p[0]);
      continue;
    }
    const v = t.value.trim();
    if (!v) continue;
    switch (t.key) {
      case 'in': (t.neg ? q.notIn : q.in).push(v); break;
      case 'from': (t.neg ? q.notFrom : q.from).push(v); break;
      case 'to': if (!t.neg) q.to.push(v); break;
      case 'before': case 'after': case 'on': case 'during':
        if (!t.neg) q[t.key] = v; break;
      case 'has': {
        if (t.neg) break;
        const em = /^:([\w+\-]+):$/.exec(v);
        if (em) { q.hasEmoji.push(em[1]); break; }
        if (/^\p{Extended_Pictographic}/u.test(v)) { q.hasEmoji.push(v); break; }
        const h = HAS_ALIASES[norm(v)];
        if (h) q.has.add(h); else q.unknown.push(`has:${v}`);
        break;
      }
      case 'is': {
        if (t.neg) break;
        const x = IS_ALIASES[norm(v)];
        if (x === 'pin') q.has.add('pin'); else if (x) q.is.add(x); else q.unknown.push(`is:${v}`);
        break;
      }
      default: break;
    }
  }
  q.words = [...new Set(q.words)].slice(0, 20);
  q.phrases = [...new Set(q.phrases)].slice(0, 10);
  return q;
}

const hasText = (q) => q.words.length > 0 || q.phrases.length > 0;
const hasModifiers = (q) => !!(q.in.length || q.notIn.length || q.from.length || q.notFrom.length || q.to.length || q.before
  || q.after || q.on || q.during || q.has.size || q.hasEmoji.length || q.is.size);
// Only message-level filters (not meaningful for channel / people search).
const hasMessageOnlyFilters = hasModifiers;

// tsquery expressions (PostgreSQL full text, used with search.TSQUERY = to_tsquery('simple', bz_fold(?))).
// Every word / phrase is made only of letters and digits (pieces()), so no tsquery syntax can be injected.
// Positive terms: words as prefix terms (word:*), phrases exact (a <-> b), all AND-ed (like the FTS5 expression).
const tsPhrase = (p) => { const w = pieces(p); return w.length > 1 ? `(${w.join(' <-> ')})` : (w[0] || ''); };
function ftsMatch(q, { prefix = true } = {}) {
  const parts = [];
  for (const w of q.words) { const x = tsPhrase(w); if (x) parts.push(prefix && !x.startsWith('(') ? `${x}:*` : x); }
  for (const p of q.phrases) { const x = tsPhrase(p); if (x) parts.push(x); }
  return parts.join(' & ');
}
// Excluded terms (exact words / phrases), OR-ed: the row is dropped when any of them matches.
function ftsExclude(q) {
  return [...q.negWords, ...q.negPhrases].map(tsPhrase).filter(Boolean).join(' | ');
}

// Terms for client-side highlighting (normalized, no negatives).
const highlightTerms = (q) => [...q.phrases, ...q.words].map(norm).filter(Boolean);

module.exports = { tokenize, parse, pieces, norm, hasText, hasModifiers, hasMessageOnlyFilters, ftsMatch, ftsExclude, highlightTerms, KEY_ALIASES };
