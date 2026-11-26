#!/usr/bin/env node
// Guard for forgotten `await` after the move to async PostgreSQL (npm run check:await).
// 1) Collects every async function name declared in the server code (function, const fn = async, { name: async },
//    methods, exports.x = async). 2) Flags each call to one of them that is not awaited, returned, chained with
//    .then/.catch, wrapped in Promise.all/allSettled/race, or explicitly fired with `void`. 3) Flags async callbacks
//    passed to .filter/.some/.every/.find/.findIndex/.sort/.forEach/.reduce (they never wait and a Promise is truthy).
// The worst case it prevents: `if (access.canSeeChannel(u, ch))` without await — a Promise is truthy, so access
// would be granted to anyone. Exit code 1 when anything is found.
// Usage: node scripts/check-await.js [--json] [paths…]   (default: src, test, backup.js, reset-password.js, server.js)
const fs = require('fs');
const path = require('path');
const acorn = require('acorn');
const walk = require('acorn-walk');

const ROOT = path.join(__dirname, '..');
const args = process.argv.slice(2);
const asJson = args.includes('--json');
const targets = args.filter((a) => !a.startsWith('--'));
const DEFAULT_ROOTS = ['src', 'test', 'backup.js', 'reset-password.js', 'server.js'];
// async function names are ALWAYS learned from the whole project (a feature calls core functions it doesn't declare);
// only the given paths (or everything) are checked for problems.
const roots = (targets.length ? targets : DEFAULT_ROOTS).map((p) => path.resolve(ROOT, p));
const nameRoots = DEFAULT_ROOTS.map((p) => path.resolve(ROOT, p));

function files(p) {
  if (!fs.existsSync(p)) return [];
  const st = fs.statSync(p);
  if (st.isFile()) return p.endsWith('.js') ? [p] : [];
  return fs.readdirSync(p).flatMap((n) => (n === 'node_modules' || n === 'vendor' || n.startsWith('.') ? [] : files(path.join(p, n))));
}
const list = [...new Set(roots.flatMap(files))];
const nameFiles = [...new Set([...nameRoots.flatMap(files), ...list])];
const checkSet = new Set(list);
const parse = (src, file) => {
  try { return acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true, allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true, locations: true }); } catch (e) {
    try { return acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true, locations: true }); } catch {
      console.error(`No se pudo analizar ${path.relative(ROOT, file)}: ${e.message}`); process.exitCode = 1; return null;
    }
  }
};

// Method names too generic to judge by name alone (Map.get, socket.emit, array.find…): flagged only on db.* / bus.*.
const GENERIC = new Set(['get', 'set', 'has', 'delete', 'add', 'emit', 'on', 'off', 'once', 'all', 'run', 'exec', 'find', 'filter',
  'map', 'push', 'send', 'close', 'open', 'start', 'stop', 'query', 'then', 'catch', 'finally', 'end', 'write', 'read', 'keys',
  'values', 'entries', 'toString', 'json', 'resolve', 'reject', 'next', 'call', 'apply', 'bind', 'list', 'clear', 'sync', 'update',
  'remove', 'render', 'post', 'put', 'patch', 'use', 'save', 'load', 'init', 'create', 'handler', 'fn', 'cb', 'callback', 'ok',
  'connect', 'disconnect', 'listen', 'test', 'describe', 'it', 'before', 'after', 'beforeEach', 'afterEach', 'match', 'replace',
  'join', 'split', 'slice', 'sort', 'reduce', 'forEach', 'some', 'every', 'includes', 'indexOf', 'release', 'tx', 'migrate',
  'resume', 'pause', 'setEncoding', 'abort', 'destroy', 'pipe', 'unref', 'ref']);
const ASYNC_OBJECTS = new Set(['db', 'bus']); // every call on these is async (db.get/all/run/exec/tx/…, bus.emit)
const DB_SYNC = new Set(['array', 'prepare', 'raw', 'url', 'isOpen', 'inTransaction']);

// ---------------------------------------------------------------- pass 1: async names
const asyncNames = new Set();
const syncNames = new Set();
const asts = new Map();
for (const f of nameFiles) {
  const src = fs.readFileSync(f, 'utf8');
  const ast = parse(src, f);
  if (!ast) continue;
  asts.set(f, { ast, src });
  walk.full(ast, (n) => {
    const isFn = (v) => v && (v.type === 'FunctionExpression' || v.type === 'ArrowFunctionExpression');
    const note = (name, fn) => { if (name) (fn.async ? asyncNames : syncNames).add(name); };
    if (n.type === 'FunctionDeclaration' && n.id) note(n.id.name, n);
    if (n.type === 'VariableDeclarator' && n.id.type === 'Identifier' && isFn(n.init)) note(n.id.name, n.init);
    if (n.type === 'Property' && !n.computed && isFn(n.value) && n.key) note(n.key.name || n.key.value, n.value);
    if (n.type === 'MethodDefinition' && n.key && !n.computed) note(n.key.name, n.value);
    if (n.type === 'AssignmentExpression' && n.left.type === 'MemberExpression' && !n.left.computed && isFn(n.right)) note(n.left.property.name, n.right);
  });
}
// A name counts as async only when no synchronous function anywhere shares it (otherwise it is ambiguous)…
for (const n of syncNames) asyncNames.delete(n);
// …except calls on a core module (access.x, auth.x, rt.x…): those are resolved exactly against that module's file.
const CORE_DIR = path.join(ROOT, 'src', 'core');
const MODULE_ALIASES = { rt: 'realtime', realtime: 'realtime' };
const asyncByModule = new Map();
for (const f of fs.existsSync(CORE_DIR) ? fs.readdirSync(CORE_DIR) : []) {
  if (!f.endsWith('.js')) continue;
  const mod = f.slice(0, -3);
  const ast = parse(fs.readFileSync(path.join(CORE_DIR, f), 'utf8'), path.join(CORE_DIR, f));
  if (!ast) continue;
  const set = new Set();
  walk.full(ast, (n) => {
    const isAsync = (v) => v && (v.type === 'FunctionExpression' || v.type === 'ArrowFunctionExpression') && v.async;
    if (n.type === 'FunctionDeclaration' && n.async && n.id) set.add(n.id.name);
    if (n.type === 'VariableDeclarator' && n.id.type === 'Identifier' && isAsync(n.init)) set.add(n.id.name);
    if (n.type === 'Property' && !n.computed && isAsync(n.value) && n.key) set.add(n.key.name || n.key.value);
  });
  asyncByModule.set(mod, set);
}
const moduleFor = (obj) => {
  if (!obj) return null;
  if (Object.hasOwn(MODULE_ALIASES, obj)) return MODULE_ALIASES[obj];
  return asyncByModule.has(obj) ? obj : null;
};

// ---------------------------------------------------------------- pass 2: call sites
const findings = [];
const objName = (callee) => {
  let o = callee.object;
  while (o && o.type === 'MemberExpression') o = o.property; // ctx.db.get -> db
  return o && o.type === 'Identifier' ? o.name : null;
};
function isAsyncCall(n) {
  if (n.type !== 'CallExpression') return null;
  const c = n.callee;
  if (c.type === 'Identifier') return asyncNames.has(c.name) && !GENERIC.has(c.name) ? c.name : null;
  if (c.type === 'MemberExpression' && !c.computed) {
    const name = c.property.name;
    const on = objName(c);
    if (on === 'bus') return name === 'emit' ? 'bus.emit' : null; // bus.on/once/off register listeners (sync)
    if (on && ASYNC_OBJECTS.has(on)) return on === 'db' && DB_SYNC.has(name) ? null : `${on}.${name}`;
    if (on === 'Promise' || on === 'console' || on === 'JSON' || on === 'Object' || on === 'Math') return null;
    const mod = moduleFor(on);
    if (mod && mod !== 'bus') return asyncByModule.get(mod).has(name) ? `${on}.${name}` : null;
    if (asyncNames.has(name) && !GENERIC.has(name)) return `${on ? on + '.' : ''}${name}`;
  }
  return null;
}
const PROMISE_COMBINATORS = new Set(['all', 'allSettled', 'race', 'any']);
function handled(anc) {
  // anc: ancestors, last = the call itself
  for (let i = anc.length - 2; i >= 0; i--) {
    const p = anc[i]; const child = anc[i + 1];
    switch (p.type) {
      case 'AwaitExpression': return true;
      case 'ReturnStatement': return true;
      case 'ArrowFunctionExpression': if (p.body === child) return true; return false; // concise arrow returns it
      case 'UnaryExpression': return p.operator === 'void';
      case 'MemberExpression':
        if (p.object === child && !p.computed && ['then', 'catch', 'finally'].includes(p.property.name)) return true;
        return false;
      case 'CallExpression':
        if (p.callee.type === 'MemberExpression' && objName(p.callee) === 'Promise' && PROMISE_COMBINATORS.has(p.callee.property.name)) return true;
        // assert.rejects(promise) / assert.doesNotReject(promise) consume the promise
        if (p.callee.type === 'MemberExpression' && !p.callee.computed && ['rejects', 'doesNotReject'].includes(p.callee.property.name)) return true;
        return false;
      case 'ArrayExpression': continue; // [a(), b()] inside Promise.all(...)
      case 'ConditionalExpression': if (p.test === child) return false; continue; // cond ? await x : y — keep climbing for the branches
      case 'LogicalExpression': return false; // promise used as a truthy value
      case 'SequenceExpression': continue;
      case 'VariableDeclarator': return /promise|pending|job$/i.test(p.id && p.id.name || '');
      case 'AssignmentExpression': return /promise|pending/i.test(p.left && p.left.name || '');
      case 'ExpressionStatement': return false; // fire-and-forget without void
      case 'Property': case 'ObjectExpression': return false; // { x: asyncCall() } — promise stored in a value
      default: return false;
    }
  }
  return false;
}
const ARRAY_SYNC = new Set(['filter', 'some', 'every', 'find', 'findIndex', 'findLast', 'findLastIndex', 'sort', 'forEach', 'reduce', 'reduceRight', 'flatMap']);

for (const [f, { ast, src }] of asts) {
  if (!checkSet.has(f)) continue;
  const lines = src.split(/\r?\n/);
  const rel = path.relative(ROOT, f).replace(/\\/g, '/');
  walk.ancestor(ast, {
    CallExpression(n, _st, anc) {
      // async callbacks given to sync array helpers
      if (n.callee.type === 'MemberExpression' && !n.callee.computed && ARRAY_SYNC.has(n.callee.property.name)) {
        const cb = n.arguments[0];
        if (cb && (cb.type === 'ArrowFunctionExpression' || cb.type === 'FunctionExpression') && cb.async) {
          findings.push({ file: rel, line: n.loc.start.line, col: n.loc.start.column + 1, kind: 'async-callback',
            what: `.${n.callee.property.name}(async …) no espera: el callback devuelve una promesa`, code: (lines[n.loc.start.line - 1] || '').trim().slice(0, 160) });
        }
      }
      const name = isAsyncCall(n);
      if (!name) return;
      if (handled(anc)) return;
      findings.push({ file: rel, line: n.loc.start.line, col: n.loc.start.column + 1, kind: 'not-awaited', what: `${name}() sin await`, code: (lines[n.loc.start.line - 1] || '').trim().slice(0, 160) });
    },
  });
}

// optional allow-list: lines ending with  // await-ok: <reason>
const kept = findings.filter((x) => {
  const line = fs.readFileSync(path.join(ROOT, x.file), 'utf8').split(/\r?\n/)[x.line - 1] || '';
  return !/\/\/\s*await-ok\b/.test(line);
});

if (asJson) console.log(JSON.stringify({ asyncNames: asyncNames.size, findings: kept }, null, 1));
else {
  for (const x of kept) console.log(`${x.file}:${x.line}:${x.col}  ${x.what}\n    ${x.code}`);
  console.log(`\ncheck:await — ${list.length} archivos, ${asyncNames.size} funciones async conocidas, ${kept.length} problema(s).`);
}
if (kept.length) process.exitCode = 1;
