// transcript-read.js against the plain way (read the whole file, split it): same lines, same answers, on many random files.
'use strict';
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
const TR = require('../transcript-read');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-test-')), F = n => path.join(dir, n);
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
let ok = 0; const check = (name, f) => { f(); ok++; console.log('ok  ' + name); };
let seed = +process.argv[2] || 1224; const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff, int = n => Math.floor(rnd() * n);
const T0 = Date.parse('2026-12-24T00:00:00Z'), iso = t => new Date(t).toISOString();
const line = (t, what, pad = 0) => JSON.stringify({ type: what === 'user' ? 'user' : 'assistant', message: { content: what === 'user' ? 'hello "type":"assistant" 안녕' + 'x'.repeat(pad)
  : what === 'wake' ? [{ type: 'tool_use', name: 'ScheduleWakeup', input: { delaySeconds: 60 + int(3000), prompt: '/loop check 한글 ' + int(99) } }]
  : [{ type: 'text', text: '답장 reply ' + 'é'.repeat(pad) }] }, ...(t ? { timestamp: iso(t) } : {}) });
const plainSince = (file, since, needle) => fs.readFileSync(file, 'utf8').split('\n').filter(l => l.includes(needle)).filter(l => { const m = /"timestamp":"([^"]+)"/.exec(l); return m && Date.parse(m[1]) >= since; });
const plainWake = file => { let last = null, at = 0; for (const l of fs.readFileSync(file, 'utf8').split('\n')) { if (!l.includes('"ScheduleWakeup"')) continue; try { const j = JSON.parse(l); for (const b of j.message.content || []) if (b.type === 'tool_use' && b.name === 'ScheduleWakeup') { last = b.input || null; at = Date.parse(j.timestamp) || 0; } } catch { } } return { last, at }; };
const since = (file, t, needle) => { const out = []; TR.linesSince(file, t, Buffer.from(needle), l => out.push(l)); return out; };

check('200 random files: the same lines as reading the whole file, for four start times each', () => {
  for (let k = 0; k < 200; k++) {
    const f = F('r' + k); let t = T0, s = ''; const n = int(60);
    for (let i = 0; i < n; i++) { t += int(120e3); s += line(rnd() < 0.1 ? 0 : t, ['user', 'reply', 'wake'][int(3)], rnd() < 0.05 ? int(9e3) : int(80)) + '\n'; if (rnd() < 0.03) s += '\n'; if (rnd() < 0.03) s += 'not json "ScheduleWakeup" "type":"assistant"\n'; }
    if (rnd() < 0.4) s = s.slice(0, -1 - int(30)); fs.writeFileSync(f, s);
    for (const at of [0, T0, T0 + int(60 * 60e3), t]) for (const w of ['"type":"assistant"', '"tool_use"']) assert.deepStrictEqual(since(f, at, w), plainSince(f, at, w));
    assert.deepStrictEqual(TR.lastWakeup(f), plainWake(f));
  }
});
check('a file larger than several pieces, lines longer than a piece, Korean and accents across the cuts', () => {
  const f = F('big'); let t = T0; const fd = fs.openSync(f, 'w');
  for (let i = 0; i < 400; i++) { t += 60e3; fs.writeSync(fd, line(t, ['user', 'reply', 'wake'][i % 3], i === 77 || i === 301 ? 5 << 20 : 40e3 + int(40e3)) + '\n'); }
  fs.closeSync(fd); assert(fs.statSync(f).size > 30e6);
  for (const at of [0, T0 + 100 * 60e3, T0 + 300 * 60e3, T0 + 301 * 60e3 + 1, t - 5000, t, t + 1]) assert.deepStrictEqual(since(f, at, '"type":"assistant"'), plainSince(f, at, '"type":"assistant"'));
  assert.deepStrictEqual(TR.lastWakeup(f), plainWake(f));
  let n = 0; TR.scan(f, 0, null, () => n++); assert.strictEqual(n, 400);
});
check('two writers mixed up by a few seconds: nothing is missed', () => {
  const f = F('mix'); const fd = fs.openSync(f, 'w');
  for (let i = 0; i < 3000; i++) fs.writeSync(fd, line(T0 + i * 10e3 - (i % 7 === 3 ? 40e3 : 0), 'reply', 6e3) + '\n'); fs.closeSync(fd);
  for (const i of [10, 1500, 2990]) assert.deepStrictEqual(since(f, T0 + i * 10e3, '"type":"assistant"'), plainSince(f, T0 + i * 10e3, '"type":"assistant"'));
});
check('a growing file is read on from where it stopped, also when the last line was cut in the middle', () => {
  const f = F('grow'); fs.writeFileSync(f, ''); assert.deepStrictEqual(TR.lastWakeup(f), { last: null, at: 0 });
  for (let i = 0, t = T0; i < 300; i++) { t += 5000; const l = line(t, ['user', 'reply', 'wake'][int(3)], int(300)) + '\n', c = int(l.length); fs.appendFileSync(f, l.slice(0, c)); if (i % 2) TR.lastWakeup(f); fs.appendFileSync(f, l.slice(c)); assert.deepStrictEqual(TR.lastWakeup(f), plainWake(f)); }
});
check('an unchanged file is not opened again; a grown one costs only its new bytes', () => {
  const f = F('grow'), open = fs.openSync, read = fs.readSync; let opens = 0, bytes = 0;
  fs.openSync = (...a) => { opens++; return open(...a); }; fs.readSync = (...a) => { const n = read(...a); bytes += n; return n; };
  try { TR.lastWakeup(f); assert.strictEqual(opens, 0); fs.appendFileSync(f, line(T0 + 9e9, 'wake') + '\n'); opens = bytes = 0; const r = TR.lastWakeup(f); assert.strictEqual(r.at, T0 + 9e9); assert(bytes < 1000, 'read ' + bytes); }
  finally { fs.openSync = open; fs.readSync = read; }
});
check('a file that was replaced or became shorter is read from the start', () => {
  const f = F('swap'); fs.writeFileSync(f, line(T0, 'wake') + '\n' + line(T0 + 1, 'wake') + '\n'); assert.strictEqual(TR.lastWakeup(f).at, T0 + 1);
  fs.writeFileSync(f, line(T0 + 5, 'reply') + '\n'); assert.strictEqual(TR.lastWakeup(f).last, null);
  fs.writeFileSync(F('new'), line(T0 + 7, 'wake') + '\n' + 'x'.repeat(5000) + '\n'); fs.renameSync(F('new'), f); assert.strictEqual(TR.lastWakeup(f).at, T0 + 7);
});
check('old lines that are written again after newer ones do not hide the newer ones', () => {
  const f = F('again'), big = i => line(T0 + i, 'reply', 6e3) + '\n', at = T0 + 9e6; let old = ''; for (let i = 0; i < 900; i++) old += big(i); fs.writeFileSync(f, old);
  assert.deepStrictEqual(since(f, at, '"type":"assistant"'), []); fs.appendFileSync(f, line(at + 5, 'reply') + '\n' + old + old);
  const got = since(f, at, '"type":"assistant"'); assert.strictEqual(got.length, 1); assert.deepStrictEqual(got, plainSince(f, at, '"type":"assistant"'));
});
check('a file that was written anew in the same place is read from its beginning', () => {
  const f = F('inplace'); fs.writeFileSync(f, line(T0, 'wake') + '\n'); assert.strictEqual(TR.lastWakeup(f).at, T0); const ino = fs.statSync(f).ino;
  let s = ''; for (let i = 0; i < 40; i++) s += line(T0 + 10 + i, 'reply', 400) + '\n'; fs.writeFileSync(f, s); assert.strictEqual(fs.statSync(f).ino, ino); fs.utimesSync(f, new Date(), new Date(Date.now() + 5000)); assert.strictEqual(TR.lastWakeup(f).last, null);
});
check('a file that cannot be read throws (the callers decide), and is not remembered as empty', () => {
  assert.throws(() => TR.lastWakeup(F('missing'))); assert.throws(() => TR.linesSince(F('missing'), 0, null, () => { }));
  fs.writeFileSync(F('missing'), line(T0, 'wake') + '\n'); assert.strictEqual(TR.lastWakeup(F('missing')).at, T0);
});
check('the reader remembers at most 100 files', () => { for (let i = 0; i < 130; i++) { fs.writeFileSync(F('m' + i), line(T0 + i, 'wake') + '\n'); TR.lastWakeup(F('m' + i)); } assert(TR._seen.size <= 100); });
console.log(ok + ' checks, 0 failed');
