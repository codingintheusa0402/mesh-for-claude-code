// Settings files other than the refresh one: written to a second file and renamed (a kill in the middle leaves the last good copy),
// an unreadable one is kept as <file>.unreadable, wrong types never reach the code. Plain node, no app.
// Run: node qa/atomic-settings.test.js
'use strict';
process.env.MESH_PHONE_PORT = '47999';
const fs = require('fs'), os = require('os'), path = require('path'), SJ = require('../safe-json');
let pass = 0, fail = 0; const ck = (n, c) => { if (c) pass++; else { fail++; console.log('FAIL', n); } };
const d = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-')), f = path.join(d, 'x.json');
SJ.writeAtomic(f, '{"a":1}'); ck('written', SJ.readMap(f).a === 1 && !fs.existsSync(f + '.tmp'));
// a kill in the middle of the write: the half file is the second one, the real one stays whole
const w = fs.writeFileSync; fs.writeFileSync = (p, t, ...r) => { w(p, String(t).slice(0, 3), ...r); throw new Error('killed'); };
try { SJ.writeAtomic(f, '{"a":2,"b":[1,2,3]}'); } catch { } finally { fs.writeFileSync = w; }
ck('good copy survives a kill during the write', SJ.readMap(f).a === 1);
for (const [n, t] of [['cut', '{"a":1,"b'], ['empty', ''], ['list', '[1]'], ['null', 'null'], ['number', '5'], ['text', '"abc"']]) {
  fs.writeFileSync(f, t); const m = SJ.readMap(f); ck(n + ': says so', m && typeof m.bad === 'string'); ck(n + ': copy kept', fs.readFileSync(f + '.unreadable', 'utf8') === t);
}
{ const s1 = path.join(d, 'private.json'), real = path.join(d, 'real.json'), ln = path.join(d, 'link.json');
  fs.writeFileSync(s1, '{}', { mode: 0o600 }); SJ.writeAtomic(s1, '{"a":3}'); ck('a private file stays private', (fs.statSync(s1).mode & 0o777) === 0o600 && SJ.readMap(s1).a === 3);
  fs.writeFileSync(real, '{}'); fs.symlinkSync(real, ln); SJ.writeAtomic(ln, '{"a":4}'); ck('a linked file stays a link', fs.lstatSync(ln).isSymbolicLink() && SJ.readMap(real).a === 4); }
ck('missing file is not an error', SJ.readMap(path.join(d, 'none.json')) === null);
// the app's own writers go through it
const src = n => fs.readFileSync(path.join(__dirname, '..', n), 'utf8');
for (const [n, re] of [['main.js', /writeFileSync\((COLORS_FILE|GROUPS_FILE|UI_FILE|TEAM_FILE|LAST_FILE\(\)|CW_F\(\)|BOUNDS_F\(\))/], ['phone-server.js', /writeFileSync\(cfgFile/], ['model-fallback.js', /writeFileSync\(FILE/]]) ck(n + ': no direct write of a settings file', !re.test(src(n)));
// phone.json with a token that is not text: the server makes its own (a number token locks every phone out)
fs.writeFileSync(path.join(d, 'phone.json'), '{"enabled":true,"token":12345}');
const { createPhoneServer } = require('../phone-server'); const ps = createPhoneServer({ userData: d, root: path.join(__dirname, '..'), ptys: new Map(), passive: true });
const t = JSON.parse(fs.readFileSync(path.join(d, 'phone.json'), 'utf8')).token; ck('a token that is a number is replaced', typeof t === 'string' && t.length > 10);
for (const n of ['main.js', 'phone-server.js', 'model-fallback.js']) ck(n + ': safe-json is loaded where it is used', /^(const|let) SJ = require\('\.\/safe-json'\)/m.test(src(n)));
console.log(`atomic settings QA: ${pass} pass, ${fail} fail`); process.exit(fail ? 1 : 0);
