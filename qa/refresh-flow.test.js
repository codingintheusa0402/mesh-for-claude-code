// QA for session-refresh.js against a fake world (qa/refresh-harness.js): no Electron, no tmux, no model, no network.
// Run: node qa/refresh-flow.test.js [id prefix]      e.g. node qa/refresh-flow.test.js D
// Groups: A protected sessions, B verified handoff, C the old session stays until the new one proves itself,
// D no endless retries, E model and effort survive.
'use strict';
const H = require('./refresh-harness'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { makeWorld, clock, later, touch, setProcs, writeLocal, P } = H;
let pass = 0, fail = 0; const T = [];
const ck = (n, c) => { if (c) pass++; else { fail++; console.log('FAIL', n); } };
const test = (id, fn) => T.push([id, fn]);
const mk = o => { const W = makeWorld(o); W.R.set({ enabled: true }); return W; };
const over = s => { s.ctx = 400e3; return s; };                         // past the context cap: the forced trigger
const asked = (W, s) => W.sent.filter(x => x.sid === s.sid && /REFRESH-HANDOFF-DONE/.test(x.text)).length;   // handoff requests typed into it
const got = (W, s, re) => W.sent.some(x => x.sid === s.sid && re.test(x.text));
const lines = (W, name, tag) => W.log(name).filter(l => l.includes(tag + ' ') || l.includes(tag + '  ')).length;
const stopNote = name => path.join(P('handoffs'), name, 'REFRESH-STOPPED.md');

// ---------------- C: the old session stays until the new one has completed a first real turn ----------------
test('C1 the old session is closed only after the new one finished a first real turn', async () => {
  const W = mk(), s = over(W.add('Alpha')); await W.tick();
  const ev = W.events, go = ev.indexOf('go'), reply = ev.indexOf('reply:new', go), exit = ev.indexOf('exit:old');
  ck('C1 go-ahead was sent', go >= 0);
  ck('C1 old closed after the first reply of the new one', reply > go && exit > reply);
  ck('C1 nothing moved before the proof', ev.indexOf('remap') > reply);
  ck('C1 swap recorded', (W.T.cfg().last.Alpha || {}).to === (W.neu('Alpha') || {}).sid && W.remaps.length === 1);
  ck('C1 old gone, new live', !W.old('Alpha') && !!W.neu('Alpha'));
  ck('C1 the old one got only the handoff request and /exit', W.sent.filter(x => x.sid === s.sid).length === 2);
  ck('C1 log says how it was proven', lines(W, 'Alpha', 'PROVE') === 1 && lines(W, 'Alpha', 'DONE') === 1);
});
test('C2 first turn ends with an API error: new one closed, old one stays, one alert', async () => {
  const W = mk({ fresh: { first: 'error' } }), s = over(W.add('Beta')); await W.tick();
  ck('C2 old still there and never told to exit', !!W.old('Beta') && !got(W, s, /^\/exit/));
  ck('C2 new one closed', !W.neu('Beta') && W.events.includes('kill:new'));
  ck('C2 nothing was moved', W.remaps.length === 0 && !W.T.cfg().last.Beta);
  ck('C2 one alert, in the alerts file (single failures do not call the app alert path)', W.alerts.length === 0 && W.fileAlerts('Beta').length === 1 && W.fileAlerts('Beta')[0].kind === 'fail');
  ck('C2 the reason is logged', W.log('Beta').some(l => /FAIL/.test(l) && /error/i.test(l)));
});
test('C3 the new one never answers the go-ahead: closed after the time limit, old one stays', async () => {
  const W = mk({ fresh: { first: 'silent' } }), s = over(W.add('Gamma')); await W.tick();
  ck('C3 old stays', !!W.old('Gamma') && !got(W, s, /^\/exit/)); ck('C3 new closed', !W.neu('Gamma')); ck('C3 one alert (file)', W.alerts.length === 0 && W.fileAlerts('Gamma').length === 1);
});
test('C4 the new one dies after the go-ahead: old one stays', async () => {
  const W = mk({ fresh: { first: 'die' } }), s = over(W.add('Delta')); await W.tick();
  ck('C4 old stays', !!W.old('Delta') && !got(W, s, /^\/exit/)); ck('C4 no swap recorded', !W.T.cfg().last.Delta && W.remaps.length === 0); ck('C4 one alert (file)', W.alerts.length === 0 && W.fileAlerts('Delta').length === 1);
});
test('C5 (F2) the old one starts working during the proof and stays busy: neither is closed, both kept, one alert', async () => {
  const W = mk(); const s = over(W.add('Epsilon')); W.onGo = () => later(20e3, () => { s.health = 'working'; W.events.push('old-works'); });
  await W.tick();
  ck('C5 old kept and never told to exit', !!W.old('Epsilon') && !got(W, s, /^\/exit/));
  ck('C5 the new one was NOT killed (it was told it is live and was mid-turn)', !W.events.includes('kill:new') && !!W.neu('Epsilon'));
  ck('C5 nothing moved', W.remaps.length === 0);
  ck('C5 one alert through the app path: two copies kept', W.alerts.length === 1 && /two copies/.test(W.alerts[0].title));
  await W.tick(120); ck('C5 nothing automatic for that name while both live', asked(W, s) === 1 && W.alerts.length === 1);
});
test('C5b (F2) the old one wakes for a short reminder turn during the proof: the new one is closed only after its own turn ended and the old is idle again', async () => {
  const W = mk(); const s = over(W.add('Eta')); W.onGo = () => later(20e3, () => { s.health = 'working'; W.say(s.sid, 'reminder: checked the queue'); later(60e3, () => { s.health = 'idle'; }); });
  W.killCheck = true; await W.tick();
  ck('C5b the new one was closed (old is the live copy)', W.events.includes('kill:new') && !!W.old('Eta') && !W.neu('Eta'));
  ck('C5b never killed while mid-turn or while the old was busy', !W.violations.length);
  ck('C5b counted as a failure, file alert only', W.fileAlerts('Eta').some(a => a.kind === 'fail') && W.alerts.length === 0);
});
test('C6 a long first turn with replies and no error counts as working at the time limit', async () => {
  const W = mk({ fresh: { first: 'long' } }), s = over(W.add('Zeta')); await W.tick();
  ck('C6 swap done', !W.old('Zeta') && !!W.neu('Zeta') && W.remaps.length === 1);
  ck('C6 log explains', W.log('Zeta').some(l => /PROVE/.test(l) && /still in its first turn/.test(l)));
});
test('C7 an error after the hand-over never closes the new session', async () => {
  const W = mk(); W.reportThrows = true; over(W.add('Reporty One')); await W.tick();
  ck('C7 the new session is alive', !!W.neu('Reporty One')); ck('C7 it was not killed', !W.events.includes('kill:new'));
  ck('C7 a later refresh is not blocked forever', W.R.running() === null);
});
test('C8 recovery never kills a pane it cannot identify (pane ids are reused after a tmux restart)', async () => {
  const W = mk(), by = W.add('Bystander'), old = W.add('Ghosty');
  fs.writeFileSync(path.join(W.userData, 'refresh-journal.json'), JSON.stringify({ name: 'Ghosty', oldSid: old.sid, oldPane: old.pane, isH: false, step: 'verify', newSid: crypto.randomUUID(), newPane: by.pane, at: clock.now() }));
  await W.tick();
  ck('C8 the bystander pane was not killed', W.sessions.includes(by) && !W.killed.includes(by.pane));
  ck('C8 the old session stays', W.sessions.includes(old));
});
test('C9 recovery during the proof: finished when the new one has proven itself', async () => {
  const W = mk(), old = W.add('Provey'), neu = W.add('Provey', { role: 'new' }); neu.startCmd = 'exec claude --session-id ' + neu.sid;
  const contAt = clock.now(); clock.add(30e3); W.say(neu.sid, 'Carrying on.');
  fs.writeFileSync(path.join(W.userData, 'refresh-journal.json'), JSON.stringify({ name: 'Provey', oldSid: old.sid, oldPane: old.pane, isH: false, step: 'prove', contAt, newSid: neu.sid, newPane: neu.pane, at: clock.now() }));
  await W.tick();
  ck('C9 old closed, new kept', !W.sessions.includes(old) && W.sessions.includes(neu)); ck('C9 moved', W.remaps.length === 1 && W.remaps[0][1] === neu.sid);
});
test('C10 recovery during the proof: rolled back when the new one never proved itself', async () => {
  const W = mk(), old = W.add('Stally'), neu = W.add('Stally', { role: 'new' }); neu.startCmd = 'exec claude --session-id ' + neu.sid;
  fs.writeFileSync(path.join(W.userData, 'refresh-journal.json'), JSON.stringify({ name: 'Stally', oldSid: old.sid, oldPane: old.pane, isH: false, step: 'prove', contAt: clock.now(), newSid: neu.sid, newPane: neu.pane, at: clock.now() }));
  await W.tick();
  ck('C10 old kept', W.sessions.includes(old) && !got(W, old, /^\/exit/)); ck('C10 new closed', !W.sessions.includes(neu)); ck('C10 nothing moved', W.remaps.length === 0);
});
test('C11 an old session held open for its jobs is closed by its own pane, not a remembered pane id', async () => {
  const W = mk(), by = W.add('Bystander'), old = W.add('Holdy');
  W.T.cfg().pendingClose = { [old.sid]: { name: 'Holdy', isH: false, pane: by.pane, newSid: 'x', since: clock.now() } };
  await W.tick();
  ck('C11 the old one was told to exit', got(W, old, /^\/exit/)); ck('C11 the bystander pane was not killed', W.sessions.includes(by) && !W.killed.includes(by.pane));
});

// ---------------- B: no refresh without a fresh, verified handoff ----------------
test('B0 a question with a fixed answer from the settings is asked first, word for word, and graded', async () => {
  const q = { q: 'What must stay on, always?', expect: 'The remote control.' };
  writeLocal({ always: { ask: [q, { q: 'no answer given' }] } });
  const W = mk(), s = over(W.add('Fixed')); await W.tick(); const ask = (W.sent.find(x => x.role === 'new' && /VERIFY-DONE/.test(x.text)) || {}).text || '';
  ck('B0 asked first, word for word', ask.includes('\n1. What must stay on, always?\n2. Question 1?')); ck('B0 five at most, none without an answer', ask.includes('5. Question 4?') && !ask.includes('6. ') && !ask.includes('no answer given'));
  ck('B0 the refresh went through with five answers', !W.old('Fixed') && !!W.neu('Fixed') && (W.T.cfg().last.Fixed || {}).checked === 5);
  writeLocal();
});
test('B1 the old session worked again after its handoff: no swap', async () => {
  const W = mk(), s = over(W.add('Stale')); s.afterHandoff = () => later(8e3, () => W.say(s.sid, 'Also answered a relayed question and changed state.'));
  await W.tick();
  ck('B1 old kept', !!W.old('Stale') && !got(W, s, /^\/exit/)); ck('B1 new closed, no go-ahead', !W.neu('Stale') && !W.events.includes('go'));
  ck('B1 reason logged', W.log('Stale').some(l => /FAIL/.test(l) && /after its handoff/.test(l)));
});
test('B2 the handoff file changed after the new session loaded it: no swap', async () => {
  const W = mk(), s = over(W.add('Rewritten')); W.onLoaded = () => fs.appendFileSync(W.handoff, '\n## 10. Added later\nmore state\n');
  await W.tick();
  ck('B2 old kept', !!W.old('Rewritten') && !got(W, s, /^\/exit/)); ck('B2 no go-ahead', !W.events.includes('go'));
});
test('B3 wrong answers twice: no swap, old kept', async () => {
  const W = mk({ fresh: { wrong: true } }), s = over(W.add('Dunce')); await W.tick();
  ck('B3 old kept', !!W.old('Dunce') && !got(W, s, /^\/exit/)); ck('B3 new closed, never told to continue', !W.neu('Dunce') && !W.events.includes('go'));
  ck('B3 asked twice', W.events.filter(e => e === 'verify').length === 2);
});
test('B3a the key calls a right answer wrong: judged by the text itself it counts, no second round', async () => {
  const W = mk({ fresh: { wrong: 'BY-THE-TEXT' } }), s = over(W.add('Strict')); await W.tick();
  ck('B3a the refresh goes through', !W.old('Strict') && !!W.neu('Strict')); ck('B3a asked once', W.events.filter(e => e === 'verify').length === 1);
  ck('B3a the log says so', W.log('Strict').some(l => /CHECK/.test(l) && /right by the text itself/.test(l)));
});
test('B3b a quote that stands nowhere in the text proves nothing', async () => {
  const W = mk({ fresh: { wrong: 'MADE-UP' } }), s = over(W.add('Bluff')); await W.tick();
  ck('B3b old kept, asked twice', !!W.old('Bluff') && !W.neu('Bluff') && W.events.filter(e => e === 'verify').length === 2);
});
test('B4 a handoff that was not saved again for this request is refused', async () => {
  const W = mk(), s = over(W.add('Lazy')); s.keepsOldFile = true;
  const f = path.join(P('handoffs'), 'Lazy', 'HANDOFF.md'); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, H.HANDOFF('Lazy')); touch(f, clock.now() - 2 * 3600e3);
  await W.tick();
  ck('B4 old kept, no new session', !!W.old('Lazy') && W.spawned.length === 0); ck('B4 reason', W.log('Lazy').some(l => /not saved again/.test(l)));
});
test('B5 an empty handoff is refused', async () => {
  const W = mk(), s = over(W.add('Empty')); s.handoffText = '# HANDOFF\n## 1. Purpose\n## 2. Rules\n## 3. How it works\n## 4. Files\n## 5. Schedules\n## 6. State\n## 7. Open tasks\n## 8. Bugs\n## 9. Not saved\n';
  await W.tick();
  ck('B5 no new session', W.spawned.length === 0 && !!W.old('Empty'));
});
const park = async (W, name) => { const s = W.add(name, { lastUseAt: clock.now() - 50 * 3600e3 }); await W.tick(); return s; };
test('B6 resume of a parked session whose handoff is gone: refused, nothing started, entry kept', async () => {
  const W = mk(); await park(W, 'Sleepy');
  ck('B6 parked', !!W.T.cfg().parked.Sleepy && !W.old('Sleepy'));
  fs.unlinkSync(W.T.cfg().parked.Sleepy.handoff); const n = W.spawned.length;
  const r = await W.R.unpark('Sleepy');
  ck('B6 refused', r.ok === false); ck('B6 nothing started', W.spawned.length === n); ck('B6 entry kept', !!W.T.cfg().parked.Sleepy);
});
test('B7 resume of a parked session is verified; wrong answers close it and keep the entry', async () => {
  const W = mk(); await park(W, 'Dozy'); W.fresh = { wrong: true }; const fa0 = W.fileAlerts('Dozy').filter(a => a.kind === 'fail').length;
  const r = await W.R.unpark('Dozy');
  ck('B7 refused after wrong answers', r.ok === false); ck('B7 new session closed', !W.neu('Dozy')); ck('B7 entry kept', !!W.T.cfg().parked.Dozy);
  ck('B7 one alert (file)', W.fileAlerts('Dozy').filter(a => a.kind === 'fail').length === fa0 + 1);
  W.fresh = {}; const r2 = await W.R.unpark('Dozy');
  ck('B7 second try verified and live', r2.ok === true && !!W.neu('Dozy') && !W.T.cfg().parked.Dozy);
  ck('B7 it was asked the questions', W.sent.some(x => x.role === 'new' && /VERIFY-DONE/.test(x.text)) && (W.T.cfg().last.Dozy || {}).checked === 4);
});
test('B8 two resume clicks start one session', async () => {
  const W = mk(); await park(W, 'Twin'); W.appearMs = 5000; const n = W.spawned.length;
  const [a, b] = await Promise.all([W.R.unpark('Twin'), W.R.unpark('Twin')]);
  ck('B8 one started', W.spawned.length === n + 1); ck('B8 one ok, one refused', [a, b].filter(x => x.ok).length === 1);
});
test('B9 a request file goes through the same handoff and verification, then is removed', async () => {
  const W = mk(), s = W.add('Asker'); W.request('Asker'); await W.tick();
  ck('B9 refreshed with a verified handoff', asked(W, s) === 1 && W.events.filter(e => e === 'verify').length === 1 && !!W.neu('Asker'));
  ck('B9 request removed', !W.requestLeft('Asker'));
});

// ---------------- A: protected sessions ----------------
const lockDir = () => { const d = fs.mkdtempSync(P('locks-')); return d; };
test('A1 a protected session with a lock is never touched: no trigger, no manual call, one log line', async () => {
  const d = lockDir(), lock = path.join(d, 'release.lock'); fs.writeFileSync(lock, 'release 12');
  const W = mk({ protect: { Earner: { locks: [path.join(d, '*.lock')], quietMin: 0 } } }), s = over(W.add('Earner')); W.request('Earner');
  await W.tick(180);
  ck('A1 nothing typed into it for 3 hours', W.typedInto(s) === 0); ck('A1 no new session', W.spawned.length === 0);
  ck('A1 exactly one log line with the reason', lines(W, 'Earner', 'HOLD') === 1 && W.log('Earner').some(l => /HOLD/.test(l) && /release\.lock/.test(l)));
  ck('A1 no alert', W.alerts.length === 0 && W.fileAlerts('Earner').length === 0);
  const r = await W.R.now(s.sid, { owner: true }), r2 = await W.R.rehearse(s.sid);
  ck('A1 manual refresh refused with the reason', r.ok === false && /protected/.test(r.err) && /lock/.test(r.err));
  ck('A1 rehearsal refused too', r2.ok === false && /protected/.test(r2.err)); ck('A1 still nothing typed', W.typedInto(s) === 0);
  fs.unlinkSync(lock); await W.tick(31);
  ck('A1 refreshed once the lock is gone', asked(W, s) === 1 && !!W.neu('Earner'));
  const cmd = (W.spawned[0] || {}).cmd || '';
  ck('A1/E the new one starts on its configured model and effort', / --model claude-fable-5-2( |$)/.test(cmd) && / --effort xhigh /.test(cmd) && /--settings ~\/earner\/earner\.settings\.json/.test(cmd));
});
test('A2 every signal blocks on its own, and a clear session passes', async () => {
  const d = lockDir(), tf = path.join(d, 'tasks.json');
  fs.writeFileSync(tf, JSON.stringify({ tasks: [] }));
  const W = mk({ protect: { Earner: { quietMin: 30, tasks: { file: tf } } } }), s = over(W.add('Earner'));
  const why = () => W.T.blocker(s, false, true) || '';
  s.lastUseAt = clock.now() - 3 * 3600e3; touch(W.tfile(s.sid), clock.now() - 3 * 3600e3);
  ck('A2 clear at first', why() === '');
  s.health = 'working'; ck('A2 working', /protected/.test(why()) && /turn/.test(why())); s.health = 'waiting'; ck('A2 waiting', /protected/.test(why()) && /wait/.test(why())); s.health = 'idle';
  setProcs([`${s.pid + 500} ${s.pid} 0.0 python3 release.py --publish`]);
  ck('A2 a child job blocks even the forced trigger', /protected/.test(why()) && /child job/.test(why()));
  setProcs([`${s.pid + 501} ${s.pid} 0.0 npx some-mcp-server`]); ck('A2 a helper child does not block', why() === ''); setProcs();
  fs.writeFileSync(tf, JSON.stringify({ tasks: [{ id: 1, title: 'ship v2', status: 'in_progress' }, { id: 2, title: 'old', status: 'done' }] }));
  ck('A2 a task in progress blocks', /protected/.test(why()) && /task/.test(why()) && /ship v2/.test(why()));
  fs.writeFileSync(tf, JSON.stringify({ tasks: [{ id: 1, title: 'ship v2', status: 'done' }] })); ck('A2 finished tasks do not block', why() === '');
  fs.writeFileSync(tf, '{ "tasks": [ {'); ck('A2 an unreadable task file blocks (unknown counts as busy)', /protected/.test(why()) && /task file/.test(why()));
  fs.unlinkSync(tf); ck('A2 (F6) task file missing: held, named as a setup error', /protected/.test(why()) && /task file/.test(why()) && /does not exist/.test(why()));
  fs.writeFileSync(tf, JSON.stringify({ tasks: [] }));
  touch(W.tfile(s.sid), clock.now() - 5 * 60e3); ck('A2 transcript written 5 minutes ago blocks', /protected/.test(why()) && /quiet/.test(why()));
  touch(W.tfile(s.sid), clock.now() - 45 * 60e3); ck('A2 quiet for 45 minutes: clear', why() === '');
});
test('A3 the forced context trigger does not start a refresh while a child job runs', async () => {
  const W = mk({ protect: { Keeper: { quietMin: 0 } } }), s = over(W.add('Keeper')); setProcs([`${s.pid + 500} ${s.pid} 0.0 python3 release.py --publish`]);
  await W.tick(90);
  ck('A3 nothing typed into it', W.typedInto(s) === 0); ck('A3 one log line', lines(W, 'Keeper', 'HOLD') === 1);
  const U = mk(), u = over(U.add('Normal')); setProcs([`${u.pid + 500} ${u.pid} 0.0 python3 job.py`]); await U.tick();
  ck('A3 an unprotected session keeps the old rule (forced despite its job)', asked(U, u) === 1);
});
test('A4 a protected session is never idle-parked and never sent the compact fallback', async () => {
  const W = mk({ protect: { Earner: { quietMin: 0 } } }), s = W.add('Earner', { lastUseAt: clock.now() - 50 * 3600e3 });
  await W.tick(5);
  ck('A4 not parked', !W.T.cfg().parked.Earner && W.typedInto(s) === 0);
  writeLocal({ compactFallback: { enabled: true, minGapMin: 1 } });
  const V = mk({ protect: { Earner: { quietMin: 0 } } }), v = over(V.add('Earner', { lastUseAt: clock.now() - 20 * 60e3 })); V.R.set({ session: 'Earner', mode: 'exclude' });
  const c = await V.T.compactFallback(v, clock.now());
  ck('A4 no /compact typed into it', !c && V.typedInto(v) === 0);
  const U = mk(), u = over(U.add('Normal', { lastUseAt: clock.now() - 20 * 60e3 })); U.R.set({ session: 'Normal', mode: 'exclude' });
  ck('A4 an unprotected session still gets it', !!(await U.T.compactFallback(u, clock.now())) && got(U, u, /^\/compact/));
});
test('A5 a lock that appears during the refresh stops the hand-over', async () => {
  const d = lockDir(), lock = path.join(d, 'release.lock');
  const W = mk({ protect: { Earner: { locks: [path.join(d, '*.lock')], quietMin: 0 } } }), s = over(W.add('Earner')); W.onLoaded = () => fs.writeFileSync(lock, 'release 13');
  await W.tick();
  ck('A5 old kept', !!W.old('Earner') && !got(W, s, /^\/exit/)); ck('A5 no go-ahead, new closed', !W.events.includes('go') && !W.neu('Earner'));
});
test('A6 (F10) a single failed attempt of a protected session goes to the alerts file; the stop goes through the app alert path', async () => {
  const W = mk({ protect: { Earner6: { quietMin: 0 } }, fresh: { first: 'error' } }); over(W.add('Earner6')); await W.tick();
  ck('A6 no call to the app alert path for one failure', W.alerts.length === 0); ck('A6 one line in the alerts file', W.fileAlerts('Earner6').length === 1 && W.fileAlerts('Earner6')[0].kind === 'fail');
  await W.tick(200); ck('A6 after 3 failures: exactly one alert through the app path (the stop)', W.alerts.length === 1 && /stopped/i.test(W.alerts[0].title) && W.fileAlerts('Earner6').filter(a => a.kind === 'stop').length === 1);
  const V = mk({ protect: { Earner6: { quietMin: 0, alert: 'notify' } }, fresh: { first: 'error' } }); over(V.add('Earner6')); await V.tick();
  ck('A6 notify: the app alert path is used', V.alerts.length === 1);
});

// ---------------- D: no endless retries ----------------
test('D1 the real case: unsent text in a pane stuck in tmux view-mode, with a standing refresh request', async () => {
  const W = mk(), s = W.add('Drafty', { box: 'did we re', mode: true, modeSticky: true }); W.request('Drafty', '~8 h generation (age 122.1 h, compactions 2); Macs idle');
  await W.tick(3 * 1440);                                                  // three days of minute ticks
  ck('D1 three failed attempts, not one every 30 minutes', lines(W, 'Drafty', 'FAIL') === 3);
  ck('D1 stopped once, with one explanation', lines(W, 'Drafty', 'STOP') === 1 && fs.existsSync(stopNote('Drafty')));
  const note = fs.existsSync(stopNote('Drafty')) ? fs.readFileSync(stopNote('Drafty'), 'utf8') : '';
  ck('D1 the explanation names the cause and the fix', /scroll mode/.test(note) && /press q/i.test(note));
  ck('D1 one alert in all: the stop (the two failures before it are in the alerts file)', W.alerts.length === 1 && /stopped/i.test(W.alerts[0].title) && W.fileAlerts('Drafty').filter(a => a.kind === 'fail').length === 2);
  ck('D1 no text key was sent into the pane', W.keys.filter(k => k.pane === s.pane && k.key !== 'cancel').length === 0);
  ck('D1 the text is still in the box', s.box === 'did we re');
  ck('D1 the list shows it as stopped', (W.R.settings().list.find(x => x.name === 'Drafty') || {}).stuck === 3);
  // D2 the cause goes away: tries resume by themselves and the text ends up in the new session
  s.mode = false; s.modeSticky = false; await W.tick(31);
  ck('D2 tried again once the pane left the mode', lines(W, 'Drafty', 'RETRY') === 1 && asked(W, s) === 1);
  ck('D2 refreshed, text typed back into the new session (not sent)', !!W.neu('Drafty') && W.neu('Drafty').box === 'did we re' && !W.old('Drafty'));
  ck('D2 stop cleared', !(W.T.cfg().stuck || {})[s.sid] && !fs.existsSync(stopNote('Drafty')) && !W.requestLeft('Drafty'));
});
test('D3 unsent text that cannot be cleared: stops after 3, tries again when the text changes', async () => {
  const W = mk(), s = W.add('Sticky', { box: 'half a thought', stickyBox: true }); W.request('Sticky');
  await W.tick(600);
  ck('D3 three attempts', lines(W, 'Sticky', 'FAIL') === 3 && lines(W, 'Sticky', 'STOP') === 1);
  s.box = ''; s.stickyBox = false; await W.tick(31);
  ck('D3 text gone: refreshed', lines(W, 'Sticky', 'RETRY') === 1 && !!W.neu('Sticky'));
});
test('D4 a new session that never appears: 3 handoffs, then stop; survives a restart; cleared by hand or by a settings change', async () => {
  const W = mk(), s = over(W.add('Noshow')); W.neverAppears = true;
  await W.tick(600);                                                       // ten hours
  ck('D4 three handoffs asked, not twenty', asked(W, s) === 3); ck('D4 stopped once', lines(W, 'Noshow', 'STOP') === 1);
  ck('D4 alerts: one stop (failures 1 and 2 in the file only)', W.alerts.length === 1 && /stopped/i.test(W.alerts[0].title));
  const R2 = require(process.env.MESH_REFRESH_MODULE || '../session-refresh.js').createRefresh(W.ctx); W.R = R2; W.T = R2._test;   // the app restarts
  await W.tick(120);
  ck('D4 still stopped after a restart', asked(W, s) === 3);
  const m = await W.R.now(s.sid, { owner: true });
  ck('D4 a refresh by hand is allowed and resets the count (it fails the same way, no app alert)', asked(W, s) === 4 && m.ok === false && W.alerts.length === 1 && lines(W, 'Noshow', 'RETRY') === 1);
  await W.tick(600); ck('D4 after the reset: 2 more automatic tries, then it stops again with one more alert', asked(W, s) === 6 && lines(W, 'Noshow', 'STOP') === 2 && W.alerts.length === 2);
  W.R.set({ session: 'Noshow', clearStuck: true }); await W.tick(31);
  ck('D4 cleared by hand: one more try', asked(W, s) === 7);
  await W.tick(600); ck('D4 and it stops again after 3', asked(W, s) === 9 && lines(W, 'Noshow', 'STOP') === 3);
  writeLocal({ note: 'the team changed a setting' }); await W.tick(31);
  ck('D4 a changed settings file allows new tries', asked(W, s) === 10);
});
test('D5 being blocked is not a failure', async () => {
  const W = mk(), s = W.add('Busy'); W.request('Busy'); s.health = 'working';
  await W.tick(600);
  ck('D5 no stop, no failure counted', lines(W, 'Busy', 'STOP') === 0 && !(W.T.cfg().stuck || {})[s.sid] && W.alerts.length === 0);
  s.health = 'idle'; await W.tick(31); ck('D5 refreshed when idle', !!W.neu('Busy'));
});

// ---------------- E: model and effort survive ----------------
test('E1 a routine session stays on its cheaper configured model, whatever it ran on before', async () => {
  const W = mk(), s = over(W.add('Routine', { model: 'claude-fable-5-2' })); await W.tick();
  const cmd = (W.spawned[0] || {}).cmd || '';
  ck('E1 --model haiku', / --model haiku( |$)/.test(cmd)); ck('E1 its launch flags', /--strict-mcp-config --mcp-config ~\/empty-mcp\.json/.test(cmd));
  const V = mk(), v = over(V.add('Earner')); V.fallback.Earner = 'claude-opus-5-6'; await V.tick();
  ck('E1 an active fallback wins while it lasts', / --model claude-opus-5-6( |$)/.test((V.spawned[0] || {}).cmd || ''));
});
test('E2 no configured model and none in the snapshot: the transcript decides, not the CLI default', async () => {
  const W = mk(), s = over(W.add('Plain', { model: 'claude-sonnet-5-5' })); W.say(s.sid, 'earlier work'); s.model = '';
  s.lastUseAt = clock.now() - 3600e3; await W.tick();
  ck('E2 --model from its transcript', / --model claude-sonnet-5-5( |$)/.test((W.spawned[0] || {}).cmd || ''));
});
test('E3 the resume path gets the same model and flags as a refresh', async () => {
  const W = mk(); let LF = null; try { LF = require('../launch-flags.js'); } catch { }
  ck('E3 launch-flags.js exists', !!LF); if (!LF) return;
  const lf = W.R.launchFor('Routine');
  ck('E3 launchFor gives model and flags', lf.model === 'haiku' && lf.args === '--strict-mcp-config --mcp-config ~/empty-mcp.json');
  ck('E3 nothing configured: nothing added', W.R.launchFor('Nobody').model === null && W.R.launchFor('Nobody').args === '');
  W.fallback.Routine = 'claude-opus-5-6'; ck('E3 a fallback in force wins', W.R.launchFor('Routine').model === 'claude-opus-5-6'); W.fallback = {};
  const base = "--dangerously-skip-permissions --remote-control --resume 11111111-2222-3333-4444-555555555555";
  const f = LF.sessionFlags(base, { model: lf.model, extra: lf.args });
  ck('E3 resume flags carry --model', f === base + ' --model haiku --strict-mcp-config --mcp-config ~/empty-mcp.json');
  ck('E3 a model already in the flags is kept', LF.sessionFlags(base + ' --model opus', { model: 'haiku' }) === base + ' --model opus');
  ck('E3 nothing added twice', LF.sessionFlags(f, { model: lf.model, extra: lf.args }) === f);
  ck('E3 unsafe values are dropped', LF.sessionFlags(base, { model: 'x; rm -rf ~', extra: "--settings 'a b'; ls" }) === base);
  ck('E3 the name is read from the flags', LF.nameIn("--remote-control 'My Session' --resume x", 'Title') === 'My Session' && LF.nameIn('--resume x', 'Title') === 'Title');
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  ck('E3 main.js uses both for every Claude session it starts', /require\('\.\/launch-flags'\)/.test(main) && /refresher\.launchFor\(/.test(main) && /sessionFlags\(/.test(main));
});
test('E4 a resumed (unparked) session comes back on its configured model', async () => {
  const W = mk(); await park(W, 'Routine'); const n = W.spawned.length; await W.R.unpark('Routine');
  ck('E4 --model haiku on resume', / --model haiku( |$)/.test((W.spawned[n] || {}).cmd || ''));
});

(async () => {
  const only = process.argv[2]; setTimeout(() => { console.log('TIMEOUT: a test hung'); process.exit(2); }, 240e3).unref();
  for (const [id, fn] of T) {
    if (only && !id.startsWith(only)) continue;
    clock.clear(); clock.at('10:00'); setProcs(); writeLocal();
    try { await fn(); } catch (e) { fail++; console.log('FAIL', id, '- threw:', String((e && e.stack) || e).split('\n').slice(0, 3).join(' | ')); }
  }
  console.log(`refresh flow QA: ${pass} pass, ${fail} fail`); process.exit(fail ? 1 : 0);
})();
