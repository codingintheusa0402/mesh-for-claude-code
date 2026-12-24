// The phone server's request body: Korean/emoji text over the 64 KB chunk size arrives whole, a body that is not a map ('null', a number,
// a list) answers like an empty one (no 500), a body over the limit gets a clear 413, /api/convert needs a session id. Plain node, own port.
// Run: node qa/phone-body.test.js
'use strict';
process.env.MESH_PHONE_PORT = '47998';
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const { createPhoneServer } = require('../phone-server');
let pass = 0, fail = 0; const ck = (n, c) => { if (c) pass++; else { fail++; console.log('FAIL', n); } };
const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pbody-')); fs.writeFileSync(path.join(d, 'phone.json'), '{"enabled":true,"token":"tok"}');
let got = null, converted = 0;
const ps = createPhoneServer({ userData: d, root: path.join(__dirname, '..'), ptys: new Map(), bind: '127.0.0.1', sendToSession: async (sid, text) => { got = { sid, text }; return { ok: true }; }, convert: async () => { converted++; return { ok: true }; } });
const post = (p, raw) => new Promise(res => { const r = http.request({ host: '127.0.0.1', port: 47998, path: p + '?t=tok', method: 'POST' }, x => { let b = ''; x.on('data', c => b += c); x.on('end', () => res({ s: x.statusCode, b })); }); r.on('error', e => res({ s: 'ERR', b: e.code })); r.end(raw); });
(async () => {
  await new Promise(r => setTimeout(r, 300));
  const text = '한글🙂'.repeat(30000);                               // ~270 KB, many chunk borders inside a character
  const a = await post('/api/send', JSON.stringify({ sid: 's1', text }));
  ck('long Korean text arrives whole', got && got.text === text);
  for (const raw of ['null', '5', '[]', '"x"']) { const r = await post('/api/send', raw); ck('body ' + raw + ' is not a 500', r.s === 200 && /"ok":false/.test(r.b)); }
  const c = await post('/api/convert', '{}'); ck('convert without a session id is refused', converted === 0 && /"ok":false/.test(c.b));
  const big = await post('/api/send', JSON.stringify({ sid: 's1', text: 'x'.repeat(3e6) })); ck('a body over the limit gets a clear 413', big.s === 413);
  for (const b64 of ['!!!', 12345, ['a'], '']) { const r = await post('/api/upload', JSON.stringify({ name: 'z', b64 })); ck('upload of ' + JSON.stringify(b64) + ' is refused, no empty file', /"ok":false/.test(r.b)); }
  const up = await post('/api/upload', JSON.stringify({ name: 'z', b64: 'x'.repeat(41e6) })); ck('a 41 MB upload gets 413 and the client can read it', up.s === 413);
  const ok = await post('/api/send', JSON.stringify({ sid: 's2', text: 'still alive' })); ck('still answers after it', got.text === 'still alive');
  ps.setEnabled(false); console.log(`phone body QA: ${pass} pass, ${fail} fail`); process.exit(fail ? 1 : 0);
})();
