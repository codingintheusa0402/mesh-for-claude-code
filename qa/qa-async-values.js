// Static check: a function that gives a Promise, used as if it gave the value (2026-12-24).
// The bug it comes from: main.js handed `claudeBin: () => core.resolveClaude()` (a Promise) to model-fallback.js, which ran
// `execFile(ctx.claudeBin(), ...)`. execFile threw on every probe for 17 days. Plain JavaScript does not check this, and the
// functions a module gets from main.js (ctx.*) are where it hides: the module cannot see what they return.
// What is checked (names are resolved, not guessed, so `spawn` or `request` of another library never counts):
//   1. same file: a function declared async, or whose own body returns a Promise or such a call, called by its bare name
//   2. bound: X.name() where X = require('./file') (or what its factory returned) and name is such a function in that file;
//      in the window's pages also api.name() of the preload bridge (ipcRenderer.invoke)
//   3. handed over: { name: async ... } or { name: () => <1 or 2> } given to another file's factory, then ctx.name() there
// A call is fine when awaited, returned, the value of an arrow, followed by .then/.catch/.finally, inside Promise.all, or a
// statement of its own. It is reported when its Promise is used as a value: a condition, a negation, a property read, a
// comparison, a template part, an argument of another call.
// Run: node qa/qa-async-values.js [-v]      MESH_SRC=<folder> checks another copy. Exit 1: a use that is not on the OK list.
// It first checks itself on a small made-up tree with every shape (exit 2 if it misses one or reports a fine one).
const fs = require('fs'), path = require('path'), os = require('os');
const ROOT = path.resolve(process.env.MESH_SRC || path.join(__dirname, '..')), VERBOSE = process.argv.includes('-v');
const SKIP = /(^|\/)(node_modules|qa|build|dist|out|assets|docs|ios|installer|vendor|graphify-out|\.git)(\/|$)|\.min\.js$/;
// Read by hand and fine as they are: "<file>:<name>" → why the Promise is wanted there
const OK = {
};

function files(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name), rel = path.relative(ROOT, p);
    if (e.isSymbolicLink() || SKIP.test(rel)) continue;
    if (e.isDirectory()) files(p, out); else if (/\.(js|mjs|cjs|html)$/.test(e.name)) out.push(p);
  }
  return out;
}
// the same text with strings, comments and regex bodies turned to spaces (length and line breaks kept). Code in `${...}` stays.
function blank(src) {
  let out = '', i = 0; const n = src.length, stack = [];
  const sp = s => s.replace(/[^\n]/g, ' ');
  const prev = () => { let j = out.length - 1; while (j >= 0 && /\s/.test(out[j])) j--; return j < 0 ? '' : out[j]; };
  const word = () => { const m = /([A-Za-z_$][\w$]*)\s*$/.exec(out.slice(-30)); return m ? m[1] : ''; };
  while (i < n) {
    const c = src[i], d = src[i + 1], top = stack[stack.length - 1];
    if (top === '`') {
      if (c === '\\') { out += '  '; i += 2; continue; }
      if (c === '`') { stack.pop(); out += c; i++; continue; }
      if (c === '$' && d === '{') { stack.push(0); out += '${'; i += 2; continue; }
      out += c === '\n' ? '\n' : ' '; i++; continue;
    }
    if (c === '/' && d === '/') { const e = src.indexOf('\n', i), end = e < 0 ? n : e; out += sp(src.slice(i, end)); i = end; continue; }
    if (c === '/' && d === '*') { const e = src.indexOf('*/', i + 2), end = e < 0 ? n : e + 2; out += sp(src.slice(i, end)); i = end; continue; }
    if (c === '"' || c === "'") { let j = i + 1; while (j < n && src[j] !== c && src[j] !== '\n') { if (src[j] === '\\') j++; j++; } out += c + sp(src.slice(i + 1, j)) + (src[j] === c ? c : ''); i = Math.min(n, j + 1); continue; }
    if (c === '`') { stack.push('`'); out += c; i++; continue; }
    if (c === '/' && (!prev() || /[(,=:[!&|?{};+\-*%<>~^]/.test(prev()) || (/[A-Za-z]/.test(prev()) && /^(return|typeof|case|do|else|in|of|void|yield|await|delete|new|throw)$/.test(word())))) {
      let j = i + 1, cls = false; while (j < n && src[j] !== '\n' && (cls || src[j] !== '/')) { if (src[j] === '\\') j++; else if (src[j] === '[') cls = true; else if (src[j] === ']') cls = false; j++; }
      if (src[j] === '/') { out += '/' + sp(src.slice(i + 1, j)) + '/'; i = j + 1; continue; }
    }
    if (typeof top === 'number') { if (c === '{') stack[stack.length - 1]++; else if (c === '}') { if (top === 0) { stack.pop(); out += c; i++; continue; } stack[stack.length - 1]--; } }
    out += c; i++;
  }
  return out;
}
const scripts = html => { let out = '', last = 0; const re = /<script\b[^>]*>([\s\S]*?)<\/script>/gi; let m;       // a page's inline scripts, line numbers kept
  while ((m = re.exec(html))) { const a = m.index + m[0].indexOf('>') + 1, b = a + m[1].length; out += html.slice(last, a).replace(/[^\n]/g, ' ') + html.slice(a, b); last = b; }
  return out + html.slice(last).replace(/[^\n]/g, ' '); };
const PAIR = { '(': ')', '[': ']', '{': '}' };
const close = (s, i) => { const o = s[i], c = PAIR[o]; let dep = 0; for (let j = i; j < s.length; j++) { if (s[j] === o) dep++; else if (s[j] === c && --dep === 0) return j; } return -1; };
const open = (s, i) => { const c = s[i], o = { ')': '(', ']': '[', '}': '{' }[c]; let dep = 0; for (let j = i; j >= 0; j--) { if (s[j] === c) dep++; else if (s[j] === o && --dep === 0) return j; } return -1; };
const flat = t => { let out = '', dep = 0; for (const c of t) { if ('([{'.includes(c)) { if (!dep) out += c; dep++; } else if (')]}'.includes(c)) { dep = Math.max(0, dep - 1); if (!dep) out += c; } else if (!dep) out += c; } return out; };   // nested brackets emptied
const topSplit = t => { const parts = []; let dep = 0, a = 0; for (let i = 0; i < t.length; i++) { const c = t[i]; if ('([{'.includes(c)) dep++; else if (')]}'.includes(c)) dep--; else if (c === ',' && !dep) { parts.push([a, i]); a = i + 1; } } parts.push([a, t.length]); return parts; };   // [start, end) of each part
const ID = '[A-Za-z_$][\\w$]*', PROM = '(?:new\\s+Promise\\b|Promise\\s*\\.\\s*(?:all|race|allSettled|any|resolve|reject)\\b|ipcRenderer\\s*\\.\\s*invoke\\b|(?<![\\w$.])fetch\\s*\\(|fs\\s*\\.\\s*promises\\b)';
const REQ = `require\\(\\s*['"](\\.{1,2}\\/[^'"]+)['"]\\s*\\)`;
const RET = new RegExp(`\\breturn\\s+(?:${PROM}|[^;{}]*?\\)\\s*\\.\\s*(?:then|catch|finally)\\s*\\()`);   // the body hands back a Promise

function scan(ROOT) {
  const F = Object.create(null), BRIDGE = Object.create(null);  // rel → { s: blanked, o: original, asyncDecl, plainDecl, fns, bind: var → rel, bare: name → { file, name } }
  for (const f of files(ROOT)) { try { let o = fs.readFileSync(f, 'utf8'); if (f.endsWith('.html')) o = scripts(o); F[path.relative(ROOT, f)] = { s: blank(o), o, asyncDecl: new Set(), asyncProp: new Set(), plainDecl: new Set(), fns: [], bind: Object.create(null), bare: Object.create(null) }; } catch { } }
  const resolve = (from, spec) => { const base = path.normalize(path.join(path.dirname(from), spec)); return [base, base + '.js', path.join(base, 'index.js')].find(p => F[p]) || null; };
  // the function's own returns only: bodies of functions nested in it are emptied first
  const ownBody = (s, b, e) => {
    const t = s.slice(b + 1, e); let out = '';
    for (let i = 0; i < t.length; i++) {
      if (t[i] === '{') {
        const pre = t.slice(0, i).replace(/\s+$/, ''); let fn = /=>$/.test(pre);
        if (!fn && pre.endsWith(')')) { const o = open(pre, pre.length - 1); fn = o >= 0 && !/\b(?:if|for|while|switch|catch|with)\s*$/.test(pre.slice(Math.max(0, o - 12), o)); }
        if (fn) { const c = close(t, i); if (c > 0) { out += '{' + ' '.repeat(c - i - 1) + '}'; i = c; continue; } }
      }
      out += t[i];
    }
    return out;
  };
  for (const [f, x] of Object.entries(F)) {
    const s = x.s; let m;
    // a name bound in scope (function, const x = async) is callable bare; a property or method (x: async, async x()) only as a member
    for (const re of [new RegExp(`\\basync\\s+function\\s*\\*?\\s*(${ID})()`, 'g'), new RegExp(`(?<![\\w$.])(${ID})\\s*([:=])\\s*async\\b`, 'g'), new RegExp(`(?:^|[{,;\\s])async\\s+(?!function\\b)(${ID})\\s*(\\()`, 'g'),
      new RegExp(`(?<![\\w$.])(${ID})\\s*([:=])\\s*(?:\\([^()]*\\)|${ID})\\s*=>\\s*${PROM}`, 'g')]) while ((m = re.exec(s))) (m[2] === ':' || m[2] === '(' ? x.asyncProp : x.asyncDecl).add(m[1]);
    const fn = new RegExp(`(?<!async\\s{1,3})\\bfunction\\s+(${ID})\\s*\\(`, 'g');
    while ((m = fn.exec(s))) {
      const p = close(s, m.index + m[0].length - 1), b = p < 0 ? -1 : s.indexOf('{', p), e = b < 0 ? -1 : close(s, b); if (e < 0) continue;
      const own = ownBody(s, b, e);
      if (RET.test(own)) x.asyncDecl.add(m[1]); else { x.plainDecl.add(m[1]); x.fns.push({ name: m[1], own }); }
    }
    const ar = new RegExp(`(?<![\\w$.])(${ID})\\s*([:=])\\s*(?:\\([^()]*\\)|${ID})\\s*=>\\s*\\{`, 'g');                     // arrows with a body
    while ((m = ar.exec(s))) {
      const b = m.index + m[0].length - 1, e = close(s, b), set = m[2] === ':' ? x.asyncProp : x.asyncDecl; if (e < 0 || set.has(m[1])) continue;
      const own = ownBody(s, b, e);
      if (RET.test(own)) set.add(m[1]); else if (m[2] === '=') x.fns.push({ name: m[1], own });
    }
    const rq = new RegExp(`(?:(?:const|let|var)\\s+)?(${ID})\\s*=\\s*${REQ}`, 'g');
    while ((m = rq.exec(x.o))) { if (!/\S/.test(s.slice(m.index, m.index + m[1].length))) continue; const g = resolve(f, m[2]); if (g) x.bind[m[1]] = g; }
    const ds = new RegExp(`(?:const|let|var)\\s*\\{([^}]*)\\}\\s*=\\s*${REQ}`, 'g');
    while ((m = ds.exec(x.o))) { const g = resolve(f, m[2]); if (g) for (const part of m[1].split(',')) { const [a, b] = part.split(':').map(t => t.trim()); if (a) x.bare[b || a] = { file: g, name: a }; } }
    const br = /exposeInMainWorld\(\s*['"]([\w$]+)['"]/g; while ((m = br.exec(x.o))) BRIDGE[m[1]] = f;
  }
  for (const x of Object.values(F)) {                           // what a factory returned is bound to its file as well: peerLink = createPeer({...})
    let m; const re = new RegExp(`(?<![\\w$.])(${ID})\\s*=\\s*(${ID})\\s*\\(`, 'g');
    while ((m = re.exec(x.s))) if (x.bare[m[2]] && !x.bind[m[1]]) x.bind[m[1]] = x.bare[m[2]].file;
  }
  // does this callee, as written in file f, give a Promise? → the file that says so, or null
  const gives = (f, chain, name) => {
    const x = F[f], c = chain.replace(/\s+/g, '').replace(/\.$/, '');
    const any = (g, n) => F[g].asyncDecl.has(n) || F[g].asyncProp.has(n);
    if (c === 'this') return any(f, name) ? f : null;
    if (!c) return x.asyncDecl.has(name) ? f : x.bare[name] && any(x.bare[name].file, x.bare[name].name) ? x.bare[name].file : null;
    if (x.bind[c]) return any(x.bind[c], name) ? x.bind[c] : null;
    const b = c.replace(/^window\./, ''); if (BRIDGE[b] && BRIDGE[b] !== f && (/^renderer\//.test(f) || f.endsWith('.html')) && any(BRIDGE[b], name)) return BRIDGE[b];
    return null;
  };
  for (let round = 0, grew = true; grew && round < 8; round++) { // handing such a call on gives a Promise too: claudeBin: () => core.resolveClaude(), function f() { return g(); }
    grew = false;
    for (const [f, x] of Object.entries(F)) {
      let m; const re = new RegExp(`(?<![\\w$.])(${ID})\\s*([:=])\\s*(?:\\([^()]*\\)|${ID})\\s*=>\\s*(?:await\\s+)?((?:${ID}\\s*\\.\\s*)*)(${ID})\\s*\\(`, 'g');
      while ((m = re.exec(x.s))) { const set = m[2] === ':' ? x.asyncProp : x.asyncDecl; if (set.has(m[1]) || !gives(f, m[3], m[4])) continue; const p = close(x.s, m.index + m[0].length - 1);
        if (p > 0 && /^\s*(?:[,;})\n]|$|\.\s*(?:then|catch|finally)\b)/.test(x.s.slice(p + 1, p + 30))) { set.add(m[1]); grew = true; } }
      for (const fn of x.fns) {
        if (x.asyncDecl.has(fn.name)) continue; let r, hit = false; const rr = /\breturn\s+([^;]*)/g;
        while (!hit && (r = rr.exec(fn.own))) { const e = flat(r[1]), cr = new RegExp(`(?:^|[?:]|&&|\\|\\|)\\s*((?:${ID}\\s*\\.\\s*)*)(${ID})\\s*\\(\\)\\s*(?=$|[?:}]|\\.\\s*(?:then|catch|finally)\\b)`, 'g'); let c;
          while ((c = cr.exec(e))) if (gives(f, c[1], c[2])) { hit = true; break; } }
        if (hit) { x.asyncDecl.add(fn.name); x.plainDecl.delete(fn.name); grew = true; }
      }
    }
  }
  // 3. handed over to another file's factory: { name: <gives a Promise> }, one level of { group: { name: ... } } too
  const handed = Object.create(null);                           // rel → name → { from, parent }
  const isProm = (f, x, a, b) => {                              // the property value x.s[a, b)
    const expr = x.s.slice(a, b).trim(), orig = x.o.slice(a, b).trim();
    if (/^async\b/.test(expr) || new RegExp(`=>\\s*${PROM}`).test(expr)) return true;
    const am = new RegExp(`^(?:\\([^()]*\\)|${ID})\\s*=>\\s*(?:await\\s+)?((?:${ID}\\s*\\.\\s*)*)(${ID})\\s*\\(`).exec(expr);
    if (am && gives(f, am[1], am[2])) { const p = close(expr, am[0].length - 1); if (p > 0 && /^\s*(?:\.\s*(?:then|catch|finally)\b[\s\S]*)?$/.test(expr.slice(p + 1))) return true; }
    const im = new RegExp(`^((?:${ID}\\s*\\.\\s*)*)(${ID})$`).exec(expr); if (im && gives(f, im[1], im[2])) return true;
    const rm = new RegExp(`^${REQ}\\s*\\.\\s*(${ID})$`).exec(orig); if (rm) { const g = resolve(f, rm[1]); if (g && (F[g].asyncDecl.has(rm[2]) || F[g].asyncProp.has(rm[2]))) return true; }
    return false;
  };
  for (const [f, x] of Object.entries(F)) {
    let m; const re = new RegExp(`(?:${REQ}(?:\\s*\\.\\s*${ID})?|(?<![\\w$.])(${ID})(?:\\s*\\.\\s*${ID})?)\\s*\\(\\s*\\{`, 'g');
    while ((m = re.exec(x.o))) {
      if (!/\S/.test(x.s.slice(m.index, m.index + 3))) continue;
      const g = m[1] ? resolve(f, m[1]) : (x.bare[m[2]] ? x.bare[m[2]].file : x.bind[m[2]]); if (!g || g === f) continue;
      const b = m.index + m[0].length - 1, e = close(x.s, b); if (e < 0) continue;
      const props = (from, to, parent) => { for (const [pa, pb] of topSplit(x.s.slice(from, to))) {
        const part = x.s.slice(from + pa, from + pb), pm = new RegExp(`^(\\s*)(${ID})\\s*(:?)`).exec(part); if (!pm) continue;
        const name = pm[2], va = from + pa + pm[0].length, vb = from + pb, val = x.s.slice(va, vb).trim();
        if (!pm[3]) { if (!val && gives(f, '', name)) (handed[g] = handed[g] || Object.create(null))[name] = { from: f, parent }; continue; }
        if (!parent && val.startsWith('{')) { const o = x.s.indexOf('{', va), c = close(x.s, o); if (c > 0 && !x.s.slice(c + 1, vb).trim()) { props(o + 1, c, name); continue; } }
        if (isProm(f, x, va, vb)) (handed[g] = handed[g] || Object.create(null))[name] = { from: f, parent };
      } };
      props(b + 1, e, null);
    }
  }

  // ---- every call of such a function ----
  const judge = (s, start, end) => {                            // null: fine. else what the Promise is used as
    const pre = s.slice(Math.max(0, start - 300), start).replace(/\s+$/, ''), after = s.slice(end + 1, end + 40);
    if (/(?:^|[^\w$.])await$/.test(pre)) return null;                                                          // awaited: what follows works on the value
    if (/^\s*\.\s*(?:then|catch|finally)\b/.test(after)) return null;
    if (/^\s*(?:\?\.|\.)\s*[A-Za-z_$]/.test(after)) return 'a property is read from it';
    if (/^\s*\[/.test(after)) return 'it is indexed';
    if (/^\s*(?:===|!==|==|!=|>=|<=|>(?!>)|<(?!<)|\+(?![+=])|-(?![-=])|\*|%)/.test(after)) return 'it is compared or computed with';
    if (/^\s*\?(?![.?])/.test(after)) return 'it is the test of a ?: choice';
    if (/^\s*(?:\|\||&&|\?\?)/.test(after)) return 'it is the left side of ||, && or ??';
    if (/(?:^|[^\w$.])(?:return|void|yield)$/.test(pre) || /=>$/.test(pre)) return null;                        // handed on as it is
    if (/!$/.test(pre)) return 'it is negated';
    if (/(?:[^+]\+|[^-]-|\*|%|[=!]==?|[<>]=?)$/.test(pre)) return 'it is compared or computed with';
    for (let at = start, guard = 0; guard < 8; guard++) {       // what the call is part of, going outwards through plain ( ) groups
      let dep = 0, j = at - 1; for (; j >= 0; j--) { const c = s[j]; if (')]}'.includes(c)) dep++; else if ('([{'.includes(c)) { if (!dep) break; dep--; } else if (c === ';' && !dep) break; }
      const stmt = flat(s.slice(j + 1, at)).split(/;|\{\}(?=\s*[A-Za-z_$(])/).pop();
      if (/=>/.test(stmt) || /(?:^|[^\w$.])(?:return|await|void|yield|throw)\b/.test(stmt)) return null;      // the value of an arrow, or handed on
      const op = j >= 0 ? s[j] : ';';
      if (op === '(') {
        const head = s.slice(Math.max(0, j - 80), j).replace(/\s+$/, ''), g = new RegExp(`((?:${ID}\\s*\\.\\s*)*${ID})$`).exec(head);
        if (!g) { if (/[)\]]$/.test(head)) return 'it is an argument of a call'; at = j; continue; }          // a plain group: look further out
        const name = g[1].replace(/\s+/g, '');
        if (/^(?:if|while|switch)$/.test(name)) return `it is the condition of ${name} (...)`;
        if (/^(?:await|return|void|yield|for)$/.test(name)) return null;
        if (/(?:^|\.)(?:then|catch|finally|all|race|allSettled|any|resolve|push|unshift|add|set|concat|handle)$/.test(name)) return null;   // wanted as a Promise there
        return `it is an argument of ${name}(...)`;
      }
      if (op === '[') return null;                              // a list of Promises: Promise.all([...]) and the like
      if (op === '{' && s[j - 1] === '$') return 'it is printed in a template';
      // kept in a variable: fine when that variable is awaited, chained, returned or collected later; else worth a look
      const v = new RegExp(`(?:^|[^\\w$.])(?:(?:const|let|var)\\s+)?(${ID})\\s*=\\s*$`).exec(stmt);
      if (v && at === start) { const n = v[1].replace(/\$/g, '\\$'), rest = s.slice(end, end + 2000);
        if (!new RegExp(`\\bawait\\s+\\(?\\s*${n}\\b|(?<![\\w$.])${n}\\s*\\.\\s*(?:then|catch|finally)\\b|\\breturn\\s+${n}\\b|[\\[(,]\\s*${n}\\s*[\\]),]`).test(rest)) return `LOOK: kept in "${v[1]}" and not awaited after that`; }
      return null;                                              // a statement of its own, a property of an object
    }
    return null;
  };
  const found = [];
  for (const [f, x] of Object.entries(F)) {
    const s = x.s, lines = x.o.split('\n'); let off = 0; const starts = lines.map(l => { const o = off; off += l.length + 1; return o; });
    const lineOf = i => { let a = 0, b = starts.length - 1; while (a < b) { const m = (a + b + 1) >> 1; if (starts[m] <= i) a = m; else b = m - 1; } return a + 1; };
    const re = new RegExp(`(?<![\\w$])((?:${ID}\\s*\\.\\s*)*)(${ID})\\s*\\(`, 'g'); let m;
    while ((m = re.exec(s))) {
      const chain = m[1], name = m[2], c = chain.replace(/\s+/g, '').replace(/\.$/, '');
      let from = null, kind = null, start = m.index;
      if (/\.\s*$/.test(s.slice(Math.max(0, m.index - 24), m.index))) {                                              // a member of some expression: only require('./file').name() can be resolved
        const rm = new RegExp(REQ + '\\s*\\.\\s*$').exec(x.o.slice(Math.max(0, m.index - 160), m.index)), g = rm && !chain ? resolve(f, rm[1]) : null;
        if (!g || !(F[g].asyncDecl.has(name) || F[g].asyncProp.has(name))) continue;
        from = g; kind = 'bound'; start = m.index - rm[0].length;
      } else { from = gives(f, chain, name); kind = from ? (c && c !== 'this' ? 'bound' : 'same file') : null; }
      const h = handed[f] && handed[f][name];
      if (!from && h && !(x.plainDecl.has(name) && !c) && !x.bind[c] && (h.parent ? new RegExp(`(?:^|\\.)${h.parent.replace(/\$/g, '\\$')}$`).test(c) : !c || /^[A-Za-z_$][\w$]*$/.test(c))) { from = h.from; kind = 'handed over'; }
      if (!from) continue;
      const o = m.index + m[0].length - 1, e = close(s, o); if (e < 0) continue;
      const pre = s.slice(Math.max(0, m.index - 40), m.index).replace(/\s+$/, '');
      if (/\b(?:function|async|get|set|static)\s*\*?$/.test(pre) || /^\s*(?:\{|=>)/.test(s.slice(e + 1, e + 12))) continue;    // its declaration
      const why = judge(s, start, e); if (!why) continue;
      const ln = lineOf(m.index), raw = lines[ln - 1] || ''; if (/promise-ok/.test(raw)) continue;
      const col = m.index - starts[ln - 1];
      found.push({ f, ln, name, kind, from, why, text: raw.slice(Math.max(0, col - 70), col + 100).trim() });
    }
  }
  return { found, handed, n: Object.keys(F).length };
}

// ---- the check checks itself first: every shape once, on a made-up tree ----
function selftest() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-')); fs.mkdirSync(path.join(dir, 'renderer'));
  const w = (f, t) => fs.writeFileSync(path.join(dir, f), t);
  w('b.js', `async function fetchThing() { return 1; }
function create(ctx) {
  function run() { require('child_process').execFile(ctx.getBin(), []); }      // BAD b.js getBin
  async function fine() { const bin = await ctx.getBin(); return bin + ctx.plain(); }
  function nest() { if (ctx.cards.ask(1)) return 1; }                           // BAD b.js ask
  function viaReq() { return 'x' + ctx.viaReq(); }                              // BAD b.js viaReq
  return { run, fine, nest, viaReq, later: async () => 1 };
}
module.exports = { fetchThing, create };`);
  w('a.js', `const b = require('./b'); const { create } = require('./b');
async function load() { return 1; }
function wrap() { return load(); }
function either(x) { return x ? wrap() : null; }
const text = 'load() in a string is not a call'; // load() in a comment neither
function c1() { if (load()) return 1; }                                         // BAD a.js load (condition)
function c2() { const n = load().length; return n; }                            // BAD a.js load (property)
function c3() { return \`v=\${wrap()}\`; }                                        // BAD a.js wrap (template)
function c4() { console.log(either(1) === null); }                              // BAD a.js either (compared)
function c5() { const ok = !b.fetchThing(); return ok; }                        // BAD a.js fetchThing (negated)
function ok1() { load(); wrap().then(v => v); return [1].map(x => load()); }
async function ok2() { const v = await load(), p = load(); await Promise.all([load(), b.fetchThing()]); return (await p) + v; }
function ok3(x) { x && load(); new Map().get(1); return x ? load() : wrap(); }
const get = async () => 1; const timers = { setTimeout: async () => 1, async setInterval() { return 2; } }; setTimeout(() => { }, 1) || setInterval(() => { }, 9e9).unref();
async function ok4() { return (await require('./b').fetchThing()) + 1; }
function c7() { return require('./b').fetchThing().n; }                          // BAD a.js fetchThing (property, through require)
const blk = x => { if (x) return new Promise(r => r(1)); return null; };
function viaThen(p) { return other(p).then(v => v); }
function c8() { if (blk(1)) return 1; }                                         // BAD a.js blk (an arrow with a body)
function c9() { return viaThen(1) + 1; }                                        // BAD a.js viaThen (a returned .then chain)
const made = create({ getBin: () => load(), plain: () => 1, cards: { ask: id => b.fetchThing(id), sum: () => 2 }, viaReq: require('./b').fetchThing });
function c6() { return made.later() ? 1 : 2; }                                  // BAD a.js later (test of ?:)
module.exports = { c1, c2, c3, c4, c5, c6, ok1, ok2, ok3, text };`);
  w('preload.js', `const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('api', { ping: () => ipcRenderer.invoke('ping'), name: 'x', sync: () => 1 });`);
  w('renderer/r.js', `async function go() { const v = await api.ping(); if (api.sync()) return v; }
function bad() { if (window.api.ping()) return 1; }                             // BAD renderer/r.js ping`);
  const want = ['a.js:blk', 'a.js:either', 'a.js:fetchThing', 'a.js:fetchThing', 'a.js:later', 'a.js:load', 'a.js:load', 'a.js:viaThen', 'a.js:wrap', 'b.js:ask', 'b.js:getBin', 'b.js:viaReq', 'renderer/r.js:ping'];
  const got = scan(dir).found.filter(x => !/^LOOK/.test(x.why)).map(x => `${x.f}:${x.name}`).sort();
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { }
  if (JSON.stringify(got) === JSON.stringify(want)) return true;
  console.log('async-values QA: the check failed on its own made-up tree\n  wanted: ' + want.join(', ') + '\n  got:    ' + got.join(', ')); return false;
}

if (!selftest()) process.exit(2);
const { found, handed, n } = scan(ROOT);
const look = found.filter(x => /^LOOK/.test(x.why)), real = found.filter(x => !/^LOOK/.test(x.why) && !OK[`${x.f}:${x.name}`]);
if (VERBOSE) for (const x of look) console.log(`look ${x.f}:${x.ln} ${x.name}() [${x.kind}]: ${x.why.slice(6)}\n      ${x.text}`);
if (VERBOSE) for (const [g, o] of Object.entries(handed)) console.log(`handed to ${g}: ${Object.entries(o).map(([k, v]) => `${v.parent ? v.parent + '.' : ''}${k} (${v.from})`).join(', ')}`);
for (const x of real) console.log(`PROMISE USED AS A VALUE ${x.f}:${x.ln} ${x.name}() [${x.kind}, from ${x.from}]: ${x.why}\n      ${x.text}`);
console.log(`async-values QA: ${real.length} use(s) of a Promise as a value in ${n} files (self-check passed, ${Object.keys(OK).length} on the OK list)`);
process.exit(real.length ? 1 : 0);
