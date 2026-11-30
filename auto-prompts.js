// Prompts typed into a session by automation, not by you (2026-11-30): Mesh's own sends (session refresh, model fallback,
// card questions, reports) and every script that uses pane_inject.py (your scripts' wake-ups and relays)
// add a line to ~/.config/mesh/auto_prompts.jsonl: { t, by, h } with h = a hash of the text, whitespace collapsed.
// The transcript can't tell them apart (Claude Code records every typed prompt as human), so the room looks each prompt
// up here and shows a match as an automatic notice instead of your bubble. The text itself is never stored.
// Older prompts, from before the log, are recognised by the wake-line prefixes those scripts use.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const DIR = path.join(os.homedir(), '.config', 'mesh');
const FILE = path.join(DIR, 'auto_prompts.jsonl');
const MAX = 2 * 1024 * 1024, WINDOW = 30 * 60e3;
const hashOf = x => crypto.createHash('sha1').update(String(x).replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 16);
// older prompts (from before the log): your scripts' wake-line prefixes, kept on this Mac in ~/.config/mesh/auto_prefixes.json
// as [["^autopilot: ", "autopilot"], ...]; Mesh's own notices are built in
let pfx = { at: 0, list: [] };
function prefixes() {
  if (Date.now() - pfx.at < 60e3) return pfx.list;
  let list = [[/^\[(Mesh session refresh|session refresh)[\]:]/, 'Mesh'], [/^Verified\. You are now the live session/, 'Mesh'], [/^Read \S*HANDOFF\.md IN FULL/, 'Mesh'], [/^\[Mesh /, 'Mesh']];
  try { list = list.concat(JSON.parse(fs.readFileSync(path.join(DIR, 'auto_prefixes.json'), 'utf8')).map(([re, by]) => [new RegExp(re), String(by)])); } catch { }
  pfx = { at: Date.now(), list }; return list;
}

function log(text, by) {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    try { const st = fs.statSync(FILE); if (st.size > MAX) { const s = fs.readFileSync(FILE, 'utf8'); fs.writeFileSync(FILE, s.slice(s.indexOf('\n', s.length / 2) + 1)); } } catch { }
    fs.appendFileSync(FILE, JSON.stringify({ t: Date.now(), by: String(by || 'Mesh').slice(0, 40), h: hashOf(text) }) + '\n');
  } catch { }
}

let cache = { mtime: -1, map: new Map() };   // h → [{ t, by }]
function ledger() {
  let st; try { st = fs.statSync(FILE); } catch { return cache.map; }
  if (st.mtimeMs === cache.mtime) return cache.map;
  const map = new Map();
  try {
    for (const l of fs.readFileSync(FILE, 'utf8').split('\n')) {
      if (!l) continue; let j; try { j = JSON.parse(l); } catch { continue; }
      if (!j.h) continue; (map.get(j.h) || map.set(j.h, []).get(j.h)).push({ t: j.t, by: j.by });
    }
  } catch { }
  cache = { mtime: st.mtimeMs, map }; return map;
}
// who typed this prompt automatically, or null (yours)
function autoBy(text, t) {
  const x = String(text || '').trim(); if (!x) return null;
  const hits = ledger().get(hashOf(x));
  if (hits) { const h = hits.find(e => !t || Math.abs(e.t - t) < WINDOW); if (h) return h.by || 'automation'; }
  for (const [re, by] of prefixes()) if (re.test(x)) return by;
  return null;
}

module.exports = { log, autoBy, hashOf, FILE };
