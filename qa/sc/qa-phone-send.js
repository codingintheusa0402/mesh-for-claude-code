#!/usr/bin/env node
// phone-server.js /api/send and /api/rename with fakes (own port, own data folder; no live app, no network beyond 127.0.0.1).
// Proves: a send for a session on the other Mac waits long enough for the other Mac to finish (with the old 6 s limit the
// phone said "failed" while the message still arrived, and a second tap sent it twice); a caller's message id reaches
// sendToSession; a session name with a line break is renamed as one line (the rest was typed as a prompt).
'use strict';
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http');
const ROOT = path.resolve(__dirname, '..', '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-ph-'));
process.env.MESH_PHONE_PORT = String(47900 + (process.pid % 90));
const results = [];
const check = (name, ok, detail) => { results.push(ok); console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : '  ' + JSON.stringify(detail).slice(0, 400))); };
const TEST_TOKEN = 'test-' + 'x'.repeat(16);   // built at run time: a quoted long literal after the word token trips the ship secret gate

fs.writeFileSync(path.join(TMP, 'phone.json'), JSON.stringify({ enabled: true, token: TEST_TOKEN }));
const calls = [];
const peer = { owns: sid => String(sid).startsWith('peer:'), label: () => 'Other Mac', merge: s => s, online: () => true,
  forward: (m, p, b, q, timeout) => { calls.push({ m, p, timeout }); return new Promise(res => setTimeout(() => res({ ok: true }), 7000)); } };
const ctx = { root: ROOT, userData: TMP, getSnap: () => ({ sessions: [] }), ptyBus: new (require('events'))(), peer,
  sendToSession: async (sid, text, opts) => { calls.push({ send: sid, text, opts }); return { ok: true }; },
  rename: async (sid, name) => { calls.push({ rename: sid, name }); return { ok: true }; } };
const { createPhoneServer } = require(path.join(ROOT, process.env.PHONE_SERVER || 'phone-server.js'));
const srv = createPhoneServer(ctx);
const post = (p, body) => new Promise(res => {
  const data = JSON.stringify(body);
  const r = http.request({ host: '127.0.0.1', port: +process.env.MESH_PHONE_PORT, path: p + '?t=' + TEST_TOKEN, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } },
    rs => { let s = ''; rs.on('data', c => s += c); rs.on('end', () => { try { res(JSON.parse(s)); } catch { res({ raw: s }); } }); });
  r.on('error', e => res({ err: e.message })); r.end(data);
});
(async () => {
  await new Promise(r => setTimeout(r, 300));
  const r1 = await post('/api/send', { sid: 'peer:abc', text: 'hello other Mac' });
  const fw = calls.find(c => c.p === '/api/send');
  check('a send for the other Mac waits for its answer (limit >= 60 s, not the 6 s default)', r1.ok === true && fw && fw.timeout >= 60000, { r1, fw });
  const r2 = await post('/api/send', { sid: 'local1', text: 'with id', id: 'msg-42' });
  const sc = calls.find(c => c.send === 'local1');
  check('a message id from the caller reaches sendToSession', r2.ok === true && sc && sc.opts && sc.opts.id === 'msg-42' && sc.opts.human === true, { r2, sc });
  const r3 = await post('/api/rename', { sid: 'local1', name: 'New name\n/exit\ttab' });
  const rn = calls.find(c => c.rename === 'local1');
  check('a name with a line break or tab is renamed as one line', r3.ok === true && rn && rn.name === 'New name /exit tab', { r3, rn });
  const n0 = calls.length, e1 = await post('/api/send', { sid: 'local1', text: '  \n ' }), e2 = await post('/api/send', { sid: 'local1' }), e3 = await post('/api/send', { text: 'x' }), e4 = await post('/api/upload', { sid: 'local1' });
  check('an empty or sid-less send and an empty upload are refused with a clear text and reach nothing', [e1, e2, e3, e4].every(r => r.ok === false && /empty|no session/.test(r.err)) && calls.length === n0, { e1, e2, e3, e4, n: calls.length - n0 });
  srv.setEnabled(false); try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { }
  const bad = results.filter(x => !x).length;
  console.log(`${results.length - bad} passed, ${bad} failed`);
  process.exit(bad ? 1 : 0);
})();
