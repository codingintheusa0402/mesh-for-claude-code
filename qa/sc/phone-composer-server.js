// The real phone server and phone page with two fake sessions, for qa/sc/qa-phone-composer.py. No app, no tmux, no model.
// stdin: one JSON line per order { answer: {...} | null, delay } = what the next sends get (null = the connection is cut);
//   { set: { sid: { field: value } }, drop: true } = fields of a session change (drop: this one message gets lost on its way); { old: true } = a server that
//   does not know changes, only whole pictures; { list: [[sid, name, pane, prevSid]...] } = the sessions from now on; { sent: { known, ok } } = what /api/sent says.
// stdout: one JSON line per thing that reached the app: { send, text, id } or { raw, term }.
'use strict';
const fs = require('fs'), path = require('path'), os = require('os');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-pc-')), PORT = +process.argv[2] || 47990, TOKEN = 'test-' + 'x'.repeat(16);
process.env.MESH_PHONE_PORT = String(PORT); process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
fs.writeFileSync(path.join(TMP, 'phone.json'), JSON.stringify({ enabled: true, token: TOKEN }));
const say = o => process.stdout.write(JSON.stringify(o) + '\n'); let plan = { answer: { ok: true }, delay: 0 }, sentSays = { known: false, ok: false };
const pty = id => ({ proc: { cols: 60, rows: 20, write: d => say({ raw: String(d), term: id }) }, buf: 'terminal ' + id + '\r\n' });
const session = (sid, name, pane) => ({ sid, name, pane, tty: '/dev/ttys9' + sid.length, kind: 'cli', health: 'idle', status: 'idle', model: 'claude-x', family: 'opus', cwd: '/tmp', todayTok: 0, todayUsd: 0, tps: 0, ctx: 1000, ctxMax: 200000, spark: [], log: [], roots: [], turns: 1, lastUseAt: Date.now() });
const snap = { ready: true, at: Date.now(), sessions: [session('s-a', 'Alpha', '%1'), session('s-bb', 'Beta', '%2')], totals: {}, today: {}, models: [] };
const { createPhoneServer } = require('../../phone-server.js');
const srv = createPhoneServer({ root: path.resolve(__dirname, '..', '..'), userData: TMP, getSnap: () => snap, ptyBus: new (require('events'))(), ptys: new Map([['%1', pty('%1')], ['%2', pty('%2')]]), peer: null,
  sentState: async (sid, id) => { say({ asked: sid, id }); return sentSays; }, chat: async () => ({ items: [] }), stamps: () => [], getHistory: async () => [],
  sendToSession: async (sid, text, o) => { const p = plan; say({ send: sid, text, id: o.id }); await new Promise(r => setTimeout(r, p.delay || 0)); return p.answer || { ok: true }; } });
const http = require('http'), emit = http.Server.prototype.emit;                    // answer null: the message arrived, but the phone never hears so
let dropNext = false, oldServer = false;
http.Server.prototype.emit = function (ev, req, res) {
  if (ev === 'request' && /^\/api\/events/.test(req.url)) { say({ stream: /[?&]d=1/.test(req.url) ? 'changes' : 'whole' }); if (oldServer) req.url = req.url.replace('d=1', 'd=0'); const w = res.write; res.write = function (t) { if (dropNext && /event: change/.test(t)) { dropNext = false; return true; } return w.apply(this, arguments); }; }
  if (ev === 'request' && plan.answer === null && /^\/api\/send/.test(req.url)) res.end = () => { req.socket.destroy(); return res; }; return emit.apply(this, arguments); };
require('readline').createInterface({ input: process.stdin }).on('line', l => { const o = JSON.parse(l); if (o.set) { snap.sessions = snap.sessions.map(x => o.set[x.sid] ? { ...x, ...o.set[x.sid] } : x); dropNext = !!o.drop; srv.broadcast(snap); } else if (o.old != null) oldServer = o.old; else if (o.list) { snap.sessions = o.list.map(([sid, name, pane, prevSid]) => ({ ...session(sid, name, pane), prevSid })); srv.broadcast(snap); } else if (o.sent) sentSays = o.sent; else plan = o; say({ planned: true }); }).on('close', () => { srv.setEnabled(false); process.exit(0); });
setTimeout(() => say({ url: `http://127.0.0.1:${PORT}/?t=${TOKEN}` }), 300);
