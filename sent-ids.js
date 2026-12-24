// Which messages went in, also across a restart of this app. A message from a phone or from the other Mac's room carries its sender's own id,
// and a sender that never heard the answer asks again with the same id. This run of the app remembers ids in memory (main.js); after a crash or
// an update nothing knew them any more and the message was typed a second time (2026-12-25: 9 of 20). So an id is noted here before the first
// key is typed and marked when the message is in; for a try that was cut off in between, the session's own transcript tells.
'use strict';
const SJ = require('./safe-json'), TR = require('./transcript-read');
const DAY = 864e5, MAX = 300;

// The words of a message, without what Claude Code rewrites: pictures and files become tokens, line breaks spaces.
const words = t => String(t || '').normalize('NFC').replace(/\[(?:Image|Pasted text)[^\]]*\]/g, ' ').replace(/(^|\s)["']?~?\/(?:\\.|[^\s"'\\])*\/(?:\\.|[^\s"'\\])*["']?/g, ' ').replace(/\s+/g, ' ').trim();
const files = t => [...String(t || '').matchAll(/\/([^\s\/"']+\.\w{2,5})(?=["'\s]|$)/g)].map(m => m[1]);
// what a transcript line says a person typed: a prompt, one that waits behind the running turn, or one that was taken into it
function typed(j) {
  if (j.type === 'queue-operation') return j.operation === 'enqueue' ? String(j.content || '') : null;
  if (j.type === 'attachment') { const a = j.attachment || {}, p = a.type === 'queued_command' && a.prompt; return !p ? null : typeof p === 'string' ? p : p.map(b => b.text || '').join(' '); }
  if (j.type !== 'user' || j.isSidechain) return null;
  const c = j.message && j.message.content; if (typeof c === 'string') return c;
  const l = (Array.isArray(c) ? c : []).filter(b => b.type === 'text'); return l.length ? l.map(b => b.text).join(' ') : null;
}
function same(text, line) {
  let j; try { j = JSON.parse(line); } catch { return false; }
  const t = typed(j); if (t == null) return false;
  const want = words(text), got = words(t);
  if (!want) { const f = files(text); return f.length > 0 && f.every(x => t.includes(x)); }                       // only pictures or files: by their names
  if (/^\/\w/.test(want)) return got === want || t.includes('<command-name>' + want.split(' ')[0] + '</command-name>');
  return got === want || (want.length >= 20 && got.includes(want));                                               // a short text must be all of it: "ok" stands in many
}

module.exports = function createSentIds({ file, transcript }) {
  let m = null;
  const all = () => { if (!m) { const r = SJ.readMap(file); m = r && !r.bad ? r : {}; } return m; };
  const save = () => {
    const now = Date.now(), ks = Object.keys(m).filter(k => { const ok = m[k] && now - m[k].at < DAY; if (!ok) delete m[k]; return ok; });
    if (ks.length > MAX) for (const k of ks.sort((a, b) => m[a].at - m[b].at).slice(0, ks.length - MAX)) delete m[k];
    try { SJ.writeAtomic(file, JSON.stringify(m)); } catch { }
  };
  // did the text go in since then? Looked at twice, because a session writes a prompt down a moment after it took it
  const look = (sid, e) => { const f = transcript(sid); let hit = false; if (f) try { TR.linesSince(f, e.at - 500, null, l => { hit = hit || same(e.text, l); }); } catch { } return hit; };
  return {
    get: k => { const e = all()[k]; return e && Date.now() - e.at < DAY ? e : null; },
    begin: (k, text) => { all()[k] = { at: Date.now(), text: String(text).slice(0, 4000) }; save(); },
    done: k => { all()[k] = { at: (m[k] && m[k].at) || Date.now(), in: 1 }; save(); },
    drop: k => { if (all()[k]) { delete m[k]; save(); } },
    wentIn: async (sid, e) => { if (e.in || look(sid, e)) return true; await new Promise(r => setTimeout(r, 800)); return look(sid, e); },
  };
};
module.exports.same = same;
