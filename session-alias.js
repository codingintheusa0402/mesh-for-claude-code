// One session, several names.
//   mesh.local.json: "aliases": { "<name shown>": ["<other name>", "<older name>"] }      (QA: MESH_ALIASES_JSON)
// A renamed session keeps what was stored under its old name (refresh mode, model, launch flags, handoff folder,
// lineage, picture): the old name stays an alias. Every name of an entry means the same session, and the app shows
// the first one (the entry's key). Names match exactly first, then without regard to case.
// A live file (setFile: <data folder>/aliases.json, the same map or { "aliases": { ... } }) is merged over the bundled
// setting and re-read when it changes, so an alias can be added or dropped without a restart. An empty list drops one.
// With no alias set every function here answers exactly as the plain name would: nothing changes for anyone.
const fs = require('fs'), path = require('path');

let forced = null;                                         // set(): tests
let liveFile = null, liveAt = 0, liveMtime = -1, liveMap = null;
let memo = { a: undefined, b: undefined, t: null }, ver = 0;
const isMap = o => !!o && typeof o === 'object' && !Array.isArray(o);
const clean = n => typeof n === 'string' ? n.trim() : '';
const own = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);

function bundled() { try { const a = require('./mesh-name').aliases; return isMap(a) ? a : null; } catch { return null; } }
function live() {
  if (!liveFile) return null;
  const now = Date.now(); if (now - liveAt < 2000) return liveMap; liveAt = now;
  let m; try { m = fs.statSync(liveFile).mtimeMs; } catch { liveMtime = -1; liveMap = null; return null; }   // no file: no live aliases
  if (m === liveMtime) return liveMap;
  try { const j = JSON.parse(fs.readFileSync(liveFile, 'utf8')), a = isMap(j) && isMap(j.aliases) ? j.aliases : j; liveMap = isMap(a) ? a : null; liveMtime = m; }
  catch { }                                                // half-written or broken: keep the last good one, try again next time
  return liveMap;
}
function table() {
  const env = forced ? '' : process.env.MESH_ALIASES_JSON || '';
  const a = forced || env || bundled(), b = forced || env ? null : live();
  if (memo.t && memo.a === a && memo.b === b) return memo.t;
  let src = {};
  if (forced) src = forced; else if (env) { try { src = JSON.parse(env); } catch { src = {}; } } else src = { ...(a || {}), ...(b || {}) };
  const groups = [], by = new Map();
  for (const [shown, others] of Object.entries(isMap(src) ? src : {})) {
    const list = [shown, ...(Array.isArray(others) ? others : [others])].map(clean).filter(Boolean);
    if (!clean(shown) || by.has(clean(shown).toLowerCase())) continue;          // a name belongs to one entry only: the first one that lists it
    const g = []; for (const n of list) if (!by.has(n.toLowerCase()) && !g.some(x => x.toLowerCase() === n.toLowerCase())) g.push(n);
    if (g.length < 2) continue;                                                 // nothing else to call it: not an alias
    for (const n of g) by.set(n.toLowerCase(), g); groups.push(g);
  }
  memo = { a, b, t: { groups, by } }; ver++;
  return memo.t;
}

const group = name => (typeof name === 'string' && table().by.get(name.trim().toLowerCase())) || null;
// every name of the session, the shown one first ([name] when it has no alias)
const names = name => group(name) || [name];
// the name the app shows
const display = name => { const g = group(name); return g ? g[0] : name; };
const same = (a, b) => a === b || (!!group(a) && group(a) === group(b));
const any = (name, test) => names(name).some(n => test(n));
// sessions of a list that go by this name (either name finds the one session)
const find = (list, name) => (list || []).filter(s => s && same(s.name, name));

// the key a setting of this session is stored under in a { name: value } map: the name as given, else the shown name,
// else an older name; when none is there yet, the shown name
function keyOf(map, name) {
  if (own(map, name)) return name;
  const g = group(name); if (!g) return name;
  for (const n of g) if (own(map, n)) return n;
  return g[0];
}
const pick = (map, name) => (map == null ? undefined : map[keyOf(map, name)]);

// { name: value } maps of a settings object: what sits under an older name moves to the shown name (kept as it is when
// the shown name already has its own). Plain data in, plain data out. Returns how many entries moved.
function rekey(obj, fields) {
  const t = table(); let n = 0; if (!t.groups.length || !isMap(obj)) return 0;
  for (const f of fields || []) {
    const m = obj[f]; if (!isMap(m)) continue;
    for (const g of t.groups) {
      if (own(m, g[0])) continue;
      const k = g.slice(1).find(x => own(m, x)); if (k === undefined) continue;
      m[g[0]] = m[k]; delete m[k]; n++;
    }
  }
  return n;
}
// a copy of a { name: value } map in which every name of a session has the value one of them has (pictures: the
// window may ask under either name). The map itself is returned when there is nothing to add.
function spread(map) {
  const t = table(); if (!t.groups.length || !isMap(map)) return map;
  let out = map;
  for (const g of t.groups) { const k = g.find(n => own(map, n)); if (k === undefined) continue;
    for (const n of g) if (!own(map, n)) { if (out === map) out = { ...map }; out[n] = map[k]; } }
  return out;
}
// the session's folder under base: a renamed session keeps the folder it already has (older names first), and a
// session with no folder yet gets one under the shown name
function dir(base, name, slug) {
  const g = group(name); if (!g) return path.join(base, slug(name));
  for (const n of [...g.slice(1), g[0]]) { const d = path.join(base, slug(n)); try { if (fs.statSync(d).isDirectory()) return d; } catch { } }
  return path.join(base, slug(g[0]));
}
// a session of the snapshot: shown under its display name; aka = its other names, nameWas = what it called itself
function apply(s) {
  const g = s && group(s.name); if (!g) return false;
  s.aka = g.slice(1);
  if (s.name === g[0]) return false;
  s.nameWas = s.name; s.name = g[0];
  return true;
}

module.exports = { names, display, same, any, find, keyOf, pick, rekey, spread, dir, apply,
  groups: () => table().groups.map(g => g.slice()),
  version: () => { table(); return ver; },                 // changes whenever the aliases do
  setFile: f => { liveFile = f || null; liveAt = 0; liveMtime = -1; liveMap = null; },
  set: m => { forced = isMap(m) ? m : null; memo.t = null; } };   // tests: use this map only (null = back to the settings)
