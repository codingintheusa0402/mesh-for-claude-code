// How large a session is: the size a refresh really starts it at, its size right after a compact, no compact that repeats for
// ever, one process list for everything asked in the same moment. Fake world (refresh-harness.js): no app, no tmux, no model.
// Run: node qa/refresh-size.test.js      MESH_REFRESH_MODULE=<copy> tests another copy of session-refresh.js
'use strict';
const H = require('./refresh-harness'), fs = require('fs'), path = require('path');
const { makeWorld, clock, setProcs, writeLocal, P } = H;
let pass = 0, fail = 0; const T = [], ck = (n, c) => { if (c) pass++; else { fail++; console.log('FAIL', n); } }, test = (id, fn) => T.push([id, fn]);
const mk = o => { const W = makeWorld(o); W.R.set({ enabled: true }); return W; };
const has = (W, name, tag) => W.log(name).filter(l => l.includes(' ' + tag + ' ')).length;
const compacts = (W, s) => W.sent.filter(x => x.sid === s.sid && /^\/compact/.test(x.text)).length;
const used = s => { s.lastUseAt = clock.now() - 60e3; };

for (const proved of [false, true]) test('S1 a busy session is refreshed at its cap again, however fast it grew' + (proved ? ' (proven hand-over)' : ''), async () => {
  writeLocal(proved ? {} : { proveFor: 'protected' });
  const W = mk({ fresh: { ctx: 96e3 } }), n = proved ? 'Busy2' : 'Busy1'; W.add(n, { ctx: 250e3 });
  await W.tick(); const a = W.neu(n); ck('S1 refreshed at the cap', !!a && W.spawned.length === 1);
  ck('S1 its start size is noted at the hand-over', (W.T.cfg().last[n] || {}).startCtx === 96e3);
  a.ctx = 150e3; used(a); await W.tick(60); a.ctx = 255e3; used(a); await W.tick(118);
  ck('S1 not again within three hours', W.spawned.length === 1);
  W.fresh = { ctx: 97e3 }; await W.tick(6);
  ck('S1 refreshed again at the cap', W.spawned.length === 2); ck('S1 no wrong alarm', has(W, n, 'FLOOR') === 0 && !W.alerts.some(x => /can't shrink/.test(x.title)));
});
test('S2 a session whose rules alone fill the cap is not refreshed over and over: one alert a day', async () => {
  writeLocal(); const W = mk({ fresh: { ctx: 200e3 } }); W.add('Heavy', { ctx: 260e3 });
  await W.tick(); const a = W.neu('Heavy'); a.ctx = 230e3; used(a); await W.tick(60 * 9);
  ck('S2 one refresh only', W.spawned.length === 1); ck('S2 one alert', W.alerts.filter(x => /can't shrink/.test(x.title)).length === 1);
});
test('S3 the first look within 15 minutes fills a size that was not known at the hand-over; a later look does not', async () => {
  writeLocal({ proveFor: 'protected' }); const W = mk({ fresh: { ctx: 0 } }); W.add('Late', { ctx: 250e3 });
  await W.tick(); const a = W.neu('Late'); ck('S3 not known yet', !W.T.cfg().last.Late.startCtx);
  a.ctx = 91e3; await W.tick(); ck('S3 noted at the first look', W.T.cfg().last.Late.startCtx === 91e3);
  await W.tick(20); delete W.T.cfg().last.Late.startCtx; a.ctx = 200e3; await W.tick(30); ck('S3 a late look is not a start', !W.T.cfg().last.Late.startCtx);
});
test('S4 wrong start sizes of the old version are dropped once, plausible ones stay', async () => {
  writeLocal(); const W = makeWorld(), f = path.join(W.userData, 'session-refresh.json');
  fs.writeFileSync(f, JSON.stringify({ enabled: true, last: { A: { at: 1, to: 'x', startCtx: 255e3 }, B: { at: 1, to: 'y', startCtx: 96e3 } } }));
  W.restart(); ck('S4 dropped', !W.T.cfg().last.A.startCtx); ck('S4 kept', W.T.cfg().last.B.startCtx === 96e3);
  W.T.cfg().last.A.startCtx = 190e3; W.R.set({}); W.restart(); ck('S4 a large one noted from now on stays', W.T.cfg().last.A.startCtx === 190e3);
});
test('S5 no /compact because the process list did not answer once', async () => {
  writeLocal({ compactFallback: { enabled: true, minGapMin: 1 } }); const ps = fs.readFileSync(P('ps'), 'utf8'), W = mk(), s = W.add('Slow', { ctx: 250e3, lastUseAt: clock.now() - 20 * 60e3 });
  fs.writeFileSync(P('ps'), '#!/bin/sh\nexit 1\n'); const r = await W.T.compactFallback(s, clock.now()); fs.writeFileSync(P('ps'), ps);
  ck('S5 nothing typed', !r && compacts(W, s) === 0);
});
test('S6 a compact that changes nothing is tried three times, then one alert; after it shrank it is tried again', async () => {
  writeLocal({ compactFallback: { enabled: true, minGapMin: 180 } }); const W = mk(), s = W.add('Stuck', { ctx: 285e3, lastUseAt: clock.now() - 20 * 60e3 }); W.R.set({ session: 'Stuck', mode: 'exclude' });
  await W.tick(60 * 20); ck('S6 three tries', compacts(W, s) === 3); ck('S6 one alert', W.alerts.filter(x => /does not get smaller/.test(x.title)).length === 1); ck('S6 one line in the log', has(W, 'Stuck', 'STOP') === 1);
  s.ctx = 90e3; await W.tick(2); s.ctx = 240e3; await W.tick(2); ck('S6 tried again after it shrank', compacts(W, s) === 4);
});
test('S6b a compact that could not be sent does not count as a try', async () => {
  writeLocal({ compactFallback: { enabled: true, minGapMin: 180 } }); const W = mk(), s = W.add('Unsent', { ctx: 285e3, lastUseAt: clock.now() - 20 * 60e3 }), send = W.ctx.sendToSession; W.R.set({ session: 'Unsent', mode: 'exclude' });
  W.ctx.sendToSession = async () => ({ ok: false, err: 'no' }); await W.tick(6); W.ctx.sendToSession = send; ck('S6b not counted', !(W.T.cfg().compactTry || {}).Unsent);
  await W.tick(60 * 20); ck('S6b still three real tries', compacts(W, s) === 3);
});
test('S6c an estimated size after a compact does not start the count of tries again', async () => {
  writeLocal({ compactFallback: { enabled: true, minGapMin: 180 } }); const W = mk(), s = W.add('Guess', { ctx: 285e3, lastUseAt: clock.now() - 20 * 60e3 }); W.R.set({ session: 'Guess', mode: 'exclude' });
  for (let i = 0; i < 7; i++) { await W.tick(60 * 3 + 5); s.ctx = 90e3; s.ctxEst = true; await W.tick(3); s.ctx = 285e3; s.ctxEst = false; }      // it looks small until the next real call, which shows the old size again
  ck('S6c three tries', compacts(W, s) === 3); ck('S6c one alert', W.alerts.filter(x => /does not get smaller/.test(x.title)).length === 1);
});
test('S7 compacts that work go on for ever', async () => {
  writeLocal({ compactFallback: { enabled: true, minGapMin: 180 } }); const W = mk(), s = W.add('Works', { ctx: 300e3, lastUseAt: clock.now() - 20 * 60e3 }); W.R.set({ session: 'Works', mode: 'exclude' });
  for (let i = 0; i < 6; i++) { await W.tick(2); s.ctx = 100e3; await W.tick(200); s.ctx = 230e3 + i * 5e3; }
  ck('S7 six compacts', compacts(W, s) === 6); ck('S7 no alert', !W.alerts.length);
});
test('S8 one look at all sessions asks for the process list once, also when it does not answer; the next look asks anew', async () => {
  writeLocal(); const W = mk(), n = P('ps.count'), ps = fs.readFileSync(P('ps'), 'utf8'), count = () => { try { return fs.readFileSync(n, 'utf8').length; } catch { return 0; } };
  const all = Array.from({ length: 19 }, (_, i) => W.add('N' + i)); setProcs(all.map(s => `${s.pid + 5000} ${s.pid} 0.0 /bin/zsh -c source shell-snapshots/x && sleep 100`));
  fs.writeFileSync(P('ps'), ps.replace('#!/bin/sh\n', `#!/bin/sh\nprintf x >> "${n}"\n`)); let l = W.R.settings(); ck('S8 answered for all', l.list.length === 19 && l.list.every(x => /child job|background/.test(x.why || ''))); ck('S8 asked once, not ' + count(), count() === 1);
  W.R.settings(); ck('S8 the next look asks anew', count() === 2); const b = count(); W.T.jobsOf(all[0]); W.T.jobsOf(all[1]); ck('S8 one question per single look', count() === b + 2);
  fs.writeFileSync(P('ps'), `#!/bin/sh\nprintf x >> "${n}"\nexit 1\n`); l = W.R.settings(); ck('S8 a failure is asked once too', count() === b + 3 && l.list.every(x => x.why)); fs.writeFileSync(P('ps'), ps); setProcs();
});
test('S9 the settings file is never half written', async () => {
  writeLocal(); const W = mk(), f = path.join(W.userData, 'session-refresh.json'), w = fs.writeFileSync; let direct = 0;
  fs.writeFileSync = function (p, ...a) { if (p === f) direct++; return w.call(fs, p, ...a); }; try { W.R.set({ session: 'X', mode: 'exclude' }); } finally { fs.writeFileSync = w; }
  ck('S9 written to a second file and renamed', direct === 0 && JSON.parse(fs.readFileSync(f, 'utf8')).sessions.X === 'exclude' && !fs.existsSync(f + '.tmp'));
});
test('S10 the app shows the new size right after a compact', async () => {
  const { Collector } = require('../collector'), c = new Collector(), t = { sid: 'sid-1', isSub: false, msgs: new Map(), file: 'x.jsonl' }, at = n => new Date(clock.now() + n * 1000).toISOString();
  const reply = (id, n, sec) => c.processLine(t, JSON.stringify({ type: 'assistant', message: { id, model: 'claude-x', usage: { input_tokens: 10, cache_read_input_tokens: n - 10, output_tokens: 5 }, content: [] }, timestamp: at(sec) }), true);
  const comp = (post, sec) => c.processLine(t, JSON.stringify({ parentUuid: null, isSidechain: false, type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', timestamp: at(sec), compactMetadata: { trigger: 'manual', preTokens: 620641, postTokens: post } }), true);
  reply('a', 78e3, 1); reply('b', 620e3, 2); ck('S10 before', c.stat('sid-1').lastCtx === 620e3); comp(25406, 3); ck('S10 after a compact', c.stat('sid-1').lastCtx === 25406 + 78e3);
  c.processLine(t, JSON.stringify({ type: 'user', message: { role: 'user', content: 'what is "subtype":"compact_boundary" ?' }, compactMetadata: { postTokens: 1 }, timestamp: at(4) }), true); ck('S10 a text about it changes nothing', c.stat('sid-1').lastCtx === 25406 + 78e3); ck('S10 marked as an estimate', c.stat('sid-1').ctxEst === true);
  reply('c', 104e3, 5); ck('S10 the next call tells the exact size', c.stat('sid-1').lastCtx === 104e3 && !c.stat('sid-1').ctxEst); comp(90e3, 6); ck('S10 never larger than before', c.stat('sid-1').lastCtx === 104e3);
});
test('S11 a parked session that runs again leaves the parked list, everything else stays in it', async () => {
  writeLocal(); const W = makeWorld(), f = path.join(W.userData, 'session-refresh.json'), t = clock.now(), park = (sid, h) => ({ sid, at: t - h * 3600e3, handoff: '/x/HANDOFF.md', idleH: 60 });
  fs.writeFileSync(f, JSON.stringify({ enabled: true, parked: { Back: park('old-1', 48), Away: park('old-2', 48), Closing: park('old-3', 0.05), Fresh: park('old-4', 2), Checked: park('old-5', 5) }, unparking: { name: 'Checked', sid: 'n-5' } }));
  W.restart(); const add = (n, min) => W.add(n, { startedAt: t - min * 60e3, ctx: 90e3 }); add('Back', 600); add('Closing', 5000); const fr = add('Fresh', 1); add('Checked', 200);
  await W.tick(); const left = () => Object.keys(W.T.cfg().parked).sort().join();
  ck('S11 only the one that runs again', left() === 'Away,Checked,Closing,Fresh'); ck('S11 said in the log', W.log('Back').some(l => l.includes('it runs again')));
  await W.tick(15); ck('S11 one that started a minute ago: after ten minutes', !left().includes('Fresh') && left().includes('Away') && left().includes('Closing'));
});
(async () => { for (const [id, fn] of T) { try { setProcs(); clock.clear(); clock.at('10:00'); await fn(); } catch (e) { fail++; console.log('FAIL', id, e.stack.split('\n').slice(0, 3).join(' | ')); } } console.log(`refresh size QA: ${pass} pass, ${fail} fail`); process.exit(fail ? 1 : 0); })();
