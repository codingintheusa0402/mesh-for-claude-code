// Crew teammates in a session (read-only): the crew tool keeps ~/.mesh/crew/<sid>/state.json (who is on the crew and what
// each one is doing) and log.jsonl (every ask / reply / error, append-only). This file only READS them, for the session
// header chips (snapshot: session.crew) and the chat room (items with k:'crew', merged by time into the transcript tail).
// Cost: no timer; one stat of the crew root per snapshot (a machine without a crew folder stops there), one stat per
// session that has a folder, and only the last 128 KB of a log is read, again only when its size or time changed.
// sid is checked against a strict pattern and the resolved path must stay inside the root (no path tricks).
const fs = require('fs'), os = require('os'), path = require('path');
const root = () => process.env.MESH_CREW_DIR || path.join(os.homedir(), '.mesh', 'crew');
const SID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/, TAIL = 128 * 1024, KEEP = 60, MAX_TEXT = 20000;
const cache = new Map();   // sid → { sig, value }
let rootOk = { at: 0, ok: false };

function dirFor(sid) {
  if (typeof sid !== 'string' || !SID.test(sid)) return null;
  const r = root(), d = path.resolve(r, sid);
  return path.dirname(d) === path.resolve(r) ? d : null;
}
const statOf = f => { try { const s = fs.statSync(f); return s.size + ':' + Math.round(s.mtimeMs); } catch { return ''; } };
const str = (v, n) => typeof v === 'string' ? v.slice(0, n) : '';
const when = v => { const t = typeof v === 'number' ? v : Date.parse(v); return Number.isFinite(t) ? (t < 1e11 ? t * 1000 : t) : 0; };
function cleanMates(m) {
  const out = []; if (!m || typeof m !== 'object') return out;
  for (const [name, x] of Object.entries(m).slice(0, 8)) {
    if (!x || typeof x !== 'object') continue;
    out.push({ name: str(name, 24), engine: str(x.engine, 12), model: str(x.model, 40), status: ['idle', 'working', 'error'].includes(x.status) ? x.status : 'idle', turns: +x.turns || 0, lastAt: when(x.lastAt) });
  }
  return out;
}
function readTail(file) {
  let fd; try { fd = fs.openSync(file, 'r'); } catch { return []; }
  try {
    const st = fs.fstatSync(fd), start = Math.max(0, st.size - TAIL), b = Buffer.alloc(st.size - start);
    fs.readSync(fd, b, 0, b.length, start);
    const lines = b.toString('utf8').split('\n'); if (start > 0) lines.shift();
    const out = [];
    for (const l of lines) {
      if (!l) continue; let j; try { j = JSON.parse(l); } catch { continue; }
      const dir = j.dir === 'ask' || j.dir === 'reply' || j.dir === 'error' ? j.dir : null, t = when(j.at); if (!dir || !t) continue;
      out.push({ id: 'c' + t + ':' + str(j.mate, 24) + ':' + dir, t, k: 'crew', mate: str(j.mate, 24), engine: str(j.engine, 12), model: str(j.model, 40), dir, x: str(j.text, MAX_TEXT), ms: +j.ms || 0, tok: +j.tok || 0 });
    }
    return out.slice(-KEEP);
  } finally { fs.closeSync(fd); }
}
// { mates, items } for a session, or null when it has no crew folder
function read(sid) {
  const d = dirFor(sid); if (!d) return null;
  const sf = path.join(d, 'state.json'), lf = path.join(d, 'log.jsonl'), sig = statOf(sf) + '|' + statOf(lf);
  if (sig === '|') { cache.delete(sid); return null; }
  const c = cache.get(sid); if (c && c.sig === sig) return c.value;
  let state = null; try { state = JSON.parse(fs.readFileSync(sf, 'utf8')); } catch { }
  const value = { mates: cleanMates(state && state.mates), items: readTail(lf) };
  cache.delete(sid); cache.set(sid, { sig, value }); if (cache.size > 60) cache.delete(cache.keys().next().value);
  return value;
}
// the crew root exists at all (checked at most every 5 s, so a snapshot of 40 sessions costs one stat)
function hasRoot() { const n = Date.now(); if (n - rootOk.at > 5000) { try { rootOk = { at: n, ok: fs.statSync(root()).isDirectory() }; } catch { rootOk = { at: n, ok: false }; } } return rootOk.ok; }
// snapshot: s.crew = [{ name, engine, model, status }] for each session with a crew folder
function annotate(snapshot) {
  if (!hasRoot()) return;
  for (const s of snapshot.sessions || []) {
    if (s.onPeer || s.remoteSid) continue;
    const r = read(s.sid); if (r && r.mates.length) s.crew = r.mates; else if (s.crew) delete s.crew;
  }
}
// chat items: the transcript tail with the crew's asks / replies merged in by time
function merge(sid, items) {
  if (!hasRoot() || !Array.isArray(items)) return items;
  const r = read(sid); if (!r || !r.items.length) return items;
  const out = items.slice(), first = out.find(m => m.t);
  for (const c of r.items) {
    if (first && c.t < first.t) continue;                       // older than the transcript window shown
    let i = out.length; while (i > 0 && out[i - 1].t && out[i - 1].t > c.t) i--;   // after everything not newer (items without a time stay put)
    out.splice(i, 0, c);
  }
  return out;
}
module.exports = { read, annotate, merge, dirFor };
