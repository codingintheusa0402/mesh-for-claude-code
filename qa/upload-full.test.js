// A phone upload on a full disk: a clear reason (not a bare 500), and no half-written 0-byte file left in the paste folder.
// Plain node, own port. Run: node qa/upload-full.test.js
'use strict';
process.env.MESH_PHONE_PORT = '47997';
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const real = fs.writeFileSync; let full = false;
fs.writeFileSync = function (f, ...a) { if (full && String(f).includes('claude-mesh-paste')) { real.call(fs, f, ''); const e = new Error('ENOSPC: no space left on device, write'); e.code = 'ENOSPC'; throw e; } return real.call(fs, f, ...a); };
const { createPhoneServer } = require('../phone-server');
let pass = 0, fail = 0; const ck = (n, c) => { if (c) pass++; else { fail++; console.log('FAIL', n); } };
const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pfull-')); real.call(fs, path.join(d, 'phone.json'), '{"enabled":true,"token":"tok"}');
const ps = createPhoneServer({ userData: d, root: path.join(__dirname, '..'), ptys: new Map(), bind: '127.0.0.1' });
const post = (p, raw) => new Promise(res => { const r = http.request({ host: '127.0.0.1', port: 47997, path: p + '?t=tok', method: 'POST' }, x => { let b = ''; x.on('data', c => b += c); x.on('end', () => res({ s: x.statusCode, b })); }); r.end(raw); });
(async () => {
  await new Promise(r => setTimeout(r, 300));
  const dir = path.join(os.tmpdir(), 'claude-mesh-paste'), before = new Set(fs.existsSync(dir) ? fs.readdirSync(dir) : []);
  const ok = await post('/api/upload', JSON.stringify({ name: 'a.txt', b64: 'aGVsbG8=' })); ck('upload with room works', /"ok":true/.test(ok.b));
  full = true;
  const r = await post('/api/upload', JSON.stringify({ name: 'big.bin', b64: 'aGVsbG8=' }));
  ck('full disk: answers ok:false with a reason, not a 500', r.s === 200 && /"ok":false/.test(r.b) && /no free disk space/.test(r.b));
  const left = fs.readdirSync(dir).filter(f => !before.has(f) && fs.statSync(path.join(dir, f)).size === 0);
  ck('full disk: no 0-byte file left behind', left.length === 0);
  full = false; const again = await post('/api/upload', JSON.stringify({ name: 'a.txt', b64: 'aGVsbG8=' })); ck('works again with room', /"ok":true/.test(again.b));
  ps.setEnabled(false); console.log(`upload-full QA: ${pass} pass, ${fail} fail`); process.exit(fail ? 1 : 0);
})();
