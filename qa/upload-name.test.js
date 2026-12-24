// An uploaded file keeps the letters of its name (Korean, Japanese, accents): "사진 최종 1.jpg" must not become "_ _ 1.jpg".
// Dangerous characters (slashes, quotes, control) are still replaced. Plain node, own port. Run: node qa/upload-name.test.js
'use strict';
process.env.MESH_PHONE_PORT = '47997';
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const { createPhoneServer } = require('../phone-server');
let pass = 0, fail = 0; const ck = (n, c) => { if (c) pass++; else { fail++; console.log('FAIL', n); } };
const d = fs.mkdtempSync(path.join(os.tmpdir(), 'upname-')); fs.writeFileSync(path.join(d, 'phone.json'), '{"enabled":true,"token":"tok"}');
const ps = createPhoneServer({ userData: d, root: path.join(__dirname, '..'), ptys: new Map(), bind: '127.0.0.1', sendToSession: async () => ({ ok: true }) });
const post = (p, raw) => new Promise(res => { const r = http.request({ host: '127.0.0.1', port: 47997, path: p + '?t=tok', method: 'POST' }, x => { let b = ''; x.on('data', c => b += c); x.on('end', () => res(JSON.parse(b))); }); r.end(raw); });
(async () => {
  await new Promise(r => setTimeout(r, 300));
  const up = async name => (await post('/api/upload', JSON.stringify({ name, b64: Buffer.from('data').toString('base64') }))).path;
  const a = await up('사진 최종 1.jpg'); ck('Korean name kept', a && path.basename(a).endsWith('-사진 최종 1.jpg'));
  const b = await up('résumé 日本.pdf'); ck('accents and Japanese kept', b && path.basename(b).endsWith('-résumé 日本.pdf'));
  const c = await up('a/b"c;d$e.txt'); ck('slash, quote, ; and $ replaced', c && /-b_c_d_e\.txt$/.test(c));
  const e = await up('../../x.png'); ck('no path escape', e && path.dirname(e).endsWith('claude-mesh-paste') && /-x\.png$/.test(e));
  ps.setEnabled(false); console.log(`upload name QA: ${pass} pass, ${fail} fail`); process.exit(fail ? 1 : 0);
})();
