// The phone's live stream and downloads: only what changed goes out (phone/live-diff.js), text is packed, a file the phone has is not sent again,
// the pairing check is tiny. Real phone-server.js with fake sessions, plain node, own port. Run: node qa/phone-live.test.js
'use strict';
process.env.MESH_PHONE_PORT = '47997';
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http'), zlib = require('zlib'), assert = require('assert');
const LD = require('../phone/live-diff'), { createPhoneServer } = require('../phone-server');
let pass = 0, fail = 0; const ck = (n, c, x = '') => { if (c) pass++; else { fail++; console.log('FAIL', n, x); } };
const same = (a, b) => { try { assert.deepStrictEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b))); return true; } catch { return false; } };
// ---- 1. any row of pictures arrives as it was: sessions come, go, change places, share an id, fields appear, vanish, turn null or undefined
let seed = 7; const rnd = n => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
const val = () => [rnd(5), null, undefined, 'x' + rnd(4), '한글 "q" \\ \n ' + rnd(3), [1, { a: rnd(3) }], { b: [rnd(2)] }, true, ''][rnd(9)];
const step = v => { const w = JSON.parse(JSON.stringify(v)); w.t = rnd(1e6); for (let i = rnd(4); i--;) { const k = 'top' + rnd(5); if (rnd(4)) w[k] = val(); else delete w[k]; }
  for (const s of w.sessions) for (let i = rnd(3); i--;) { const k = 'f' + rnd(5); if (rnd(4)) s[k] = val(); else delete s[k]; }
  if (!rnd(5)) w.sessions.splice(rnd(w.sessions.length + 1), 0, { sid: 's' + rnd(6), name: 'n' + rnd(9), log: [{ t: 1, text: 'x' }] }); if (!rnd(6)) w.sessions.splice(rnd(w.sessions.length + 1), 1); if (!rnd(6)) w.sessions.reverse(); return w; };
{ let v = { t: 0, sessions: [{ sid: 's1', name: 'a' }, { sid: 's1', name: 'b' }] }, parts = LD.split(v), st = LD.start(JSON.parse(JSON.stringify(v))), bad = 0;
  for (let i = 0; i < 3000; i++) { v = step(v); const p = LD.split(v); LD.apply(st, JSON.parse(LD.diff(parts, p))); parts = p; if (!same(LD.picture(st), v)) bad++; }
  ck('3000 random changes give the same picture', bad === 0, bad);
  ck('nothing changed = nothing said', LD.diff(parts, LD.split(v)) === '{}');
  const a = LD.picture(st); a.sessions.reverse(); a.sessions.forEach(s => { s.mark = 1; if (s.log) s.log.push(1); }); a.x = 1; ck('what the page does to its copy stays out of the next one', same(LD.picture(st), v));
  let threw = 0; try { LD.apply(LD.start({ sessions: [] }), { u: { gone: { a: 1 } } }); } catch { threw = 1; } ck('a change for an unknown session is an error (the page asks for a whole picture)', threw); }
// ---- 2. the real server
const d = fs.mkdtempSync(path.join(os.tmpdir(), 'plive-')); fs.writeFileSync(path.join(d, 'phone.json'), '{"enabled":true,"token":"tok"}');
const log = i => Array.from({ length: 40 }, (_, k) => ({ t: k, kind: 'tool', text: `session ${i} did thing ${k} with some words around it, long enough to weigh something like real life` }));
let snap = { t: 1, machine: 'm', sessions: Array.from({ length: 20 }, (_, i) => ({ sid: 'sid-' + i, name: 'S' + i, health: 'idle', log: log(i), sinceWrite: 1, freq: [1, 2, 3] })) };
const hist = Array.from({ length: 3000 }, (_, i) => ({ sid: 'h' + i, first: 'a first message with some words ' + i, cwd: '/x/y' }));
const ps = createPhoneServer({ userData: d, root: path.join(__dirname, '..'), ptys: new Map(), bind: '127.0.0.1', getSnap: () => snap, getHistory: async () => hist });
const get = (p, headers = {}, tok = 'tok') => new Promise((res, rej) => http.get({ host: '127.0.0.1', port: 47997, path: p + (p.includes('?') ? '&' : '?') + 't=' + tok, headers }, x => { const b = []; x.on('data', c => b.push(c)); x.on('end', () => res({ s: x.statusCode, h: x.headers, b: Buffer.concat(b) })); }).on('error', rej));
const listen = q => new Promise(res => { const c = { ev: [], bytes: 0 }; const r = http.get({ host: '127.0.0.1', port: 47997, path: '/api/events?t=tok' + q }, x => { let t = ''; x.setEncoding('utf8'); c.res = x; x.on('data', s => { c.bytes += Buffer.byteLength(s); t += s; let i; while ((i = t.indexOf('\n\n')) >= 0) { const m = {}; for (const l of t.slice(0, i).split('\n')) { const j = l.indexOf(': '); m[l.slice(0, j)] = l.slice(j + 2); } t = t.slice(i + 2); if (m.event) c.ev.push(m); } }); res(c); }); c.stop = () => r.destroy(); });
const wait = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  await wait(300);
  const now = await listen('&d=1'), old = await listen(''); await wait(100);
  for (let i = 2; i < 32; i++) { snap = { ...snap, t: i, sessions: snap.sessions.map((s, k) => k === i % 20 ? { ...s, health: i % 2 ? 'working' : 'idle', sinceWrite: i } : s) }; ps.broadcast(snap); await wait(8); }
  const late = await listen('&d=1'); snap = { ...snap, t: 99, sessions: snap.sessions.slice(1) }; await wait(50); ps.broadcast(snap); await wait(200);
  const play = c => { let st = null, n = 0; for (const e of c.ev) { if (+e.id !== ++n) return 'gap'; if (e.event === 'telemetry') st = LD.start(JSON.parse(e.data)); else LD.apply(st, JSON.parse(e.data)); } return LD.picture(st); };
  ck('a page that reads changes: one whole picture, then changes, same end', now.ev.length === 32 && now.ev.filter(e => e.event === 'telemetry').length === 1 && same(play(now), snap), now.ev.length);
  ck('a page that came later has the same end', late.ev.length === 2 && same(play(late), snap));
  ck('an older page still gets whole pictures', old.ev.length === 32 && old.ev.every(e => e.event === 'telemetry' && !e.id) && same(JSON.parse(old.ev[31].data), snap));
  ck('at least 20 times less to send', old.bytes / now.bytes > 20, (old.bytes / now.bytes).toFixed(1));
  ps.alert({ title: 'T', body: 'B' }); await wait(80); ck('an alert reaches both and does not count as a picture', [now, old].every(c => c.ev.at(-1).event === 'alert'));
  // a phone that stopped reading: no endless queue, and a whole picture once it reads again
  const slow = await listen('&d=1'); await wait(80); slow.res.pause(); const big = 'x'.repeat(3e5); for (let i = 0; i < 60; i++) { snap = { ...snap, t: 1000 + i, big: big + i }; ps.broadcast(snap); if (i % 10 === 9) await wait(20); }
  const mid = slow.bytes; slow.res.resume(); await wait(300); snap = { ...snap, t: 5000 }; ps.broadcast(snap); await wait(200);
  ck('a phone that stopped reading does not get 60 pictures in a row', slow.bytes < 60 * 3e5 * .6, Math.round(slow.bytes / 1e6) + ' MB'); ck('and ends with the right picture', same(play(slow), snap));
  for (const c of [now, old, late, slow]) c.stop();
  // packed text, files not sent twice, the pairing check
  const plain = await get('/api/history'), gz = await get('/api/history', { 'accept-encoding': 'gzip, deflate' });
  ck('who does not ask gets plain text', !plain.h['content-encoding'] && same(JSON.parse(plain.b), hist)); ck('who asks gets it packed, same content', gz.h['content-encoding'] === 'gzip' && gz.b.length * 4 < plain.b.length && zlib.gunzipSync(gz.b).equals(plain.b));
  const ping = await get('/api/ping', { 'accept-encoding': 'gzip' }); ck('the pairing check is tiny', ping.s === 200 && ping.b.length < 20 && !ping.h['content-encoding']); ck('a wrong key gets 401', (await get('/api/ping', {}, 'bad')).s === 401);
  const f1 = await get('/phone.js'), f2 = await get('/phone.js', { 'accept-encoding': 'gzip' }), f3 = await get('/phone.js', { 'accept-encoding': 'gzip', 'if-none-match': f1.h.etag }), src = fs.readFileSync(path.join(__dirname, '..', 'phone', 'phone.js'));
  ck('a page file: plain, packed, and not again when the phone has it', f1.b.equals(src) && zlib.gunzipSync(f2.b).equals(src) && f3.s === 304 && f3.b.length === 0 && f1.h.etag === f2.h.etag);
  const png = await get('/apple-touch-icon.png', { 'accept-encoding': 'gzip' }); ck('a picture is not packed', png.s === 200 && !png.h['content-encoding']);
  const html = await get('/', { 'accept-encoding': 'gzip' }); ck('the page loads the change reader before phone.js', /live-diff\.js[\s\S]*phone\.js/.test(zlib.gunzipSync(html.b).toString())); ck('and the server has it', (await get('/live-diff.js')).s === 200);
  // the other Mac's question: asks for packed text, reads both kinds
  const { packedText, ASK } = require('../packed-text'), ask = h => new Promise((res, rej) => http.get({ host: '127.0.0.1', port: 47997, path: '/api/history?t=tok', headers: h }, x => packedText(x, t => res({ t, z: x.headers['content-encoding'] }), rej)));
  const p1 = await ask(ASK), p2 = await ask({}); ck('the other Mac reads packed and plain', p1.z === 'gzip' && !p2.z && p1.t === p2.t && p1.t.length > 1e5);
  const cut = http.createServer((q, r) => { r.writeHead(200, { 'Content-Encoding': 'gzip' }); r.end(zlib.gzipSync('hello world '.repeat(999)).subarray(0, 40)); }).listen(0, '127.0.0.1'); await wait(50);
  const e = await new Promise(res => http.get({ host: '127.0.0.1', port: cut.address().port }, x => packedText(x, () => res('done'), er => res('error')))); ck('a cut answer is an error, not a crash', e === 'error'); cut.close();
  ps.setEnabled(false); console.log(`phone live QA: ${pass} pass, ${fail} fail`); process.exit(fail ? 1 : 0);
})();
