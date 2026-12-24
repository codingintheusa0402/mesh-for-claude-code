// The independent re-review of the session refresh (2026-12-24): tests that try to break it, in the fake world of
// refresh-harness.js. Every line says what must hold; "BREAKS" = the code does not hold it (exit code 1).
// Run: node qa/rereview.test.js [id prefix]
'use strict';
const H = require('./refresh-harness'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { makeWorld, clock, later, touch, setProcs, writeLocal, P, HANDOFF } = H;
const GUARD = require(path.join(__dirname, '..', 'refresh-guard.js'));
let holds = 0, breaks = 0; const T = [];
const must = (id, what, ok, info) => { if (ok) holds++; else breaks++; console.log(`${ok ? 'holds ' : 'BREAKS'} ${id}: ${what}${!ok && info !== undefined ? '\n         got: ' + JSON.stringify(info).slice(0, 700) : ''}`); };
const test = (id, fn) => T.push([id, fn]);
const mk = o => { const W = makeWorld(o); W.R.set({ enabled: true }); W.hide = new Set(); W.ctx.getSnap = () => ({ sessions: W.sessions.filter(x => !W.hide.has(x.sid)).map(x => ({ ...x })) }); return W; };   // as in the app: every look gives new objects, an old one never changes
const over = s => { s.ctx = 400e3; return s; };
const fast = async (W, hours) => { for (let i = 0; i < hours * 6; i++) { clock.add(9 * 60e3); await W.tick(); } };
const copies = (W, name) => W.sessions.filter(x => x.name === name).map(x => x.role + ':' + x.sid.slice(0, 4));
const jf = W => path.join(W.userData, 'refresh-journal.json');
const line = (W, sid, content) => { fs.appendFileSync(W.tfile(sid), JSON.stringify({ type: 'assistant', message: { model: 'claude-x', content }, timestamp: new Date().toISOString() }) + '\n'); touch(W.tfile(sid)); };
const PR = P('probes-rr'); fs.mkdirSync(PR, { recursive: true });
const script = (n, body) => { const f = path.join(PR, n); fs.writeFileSync(f, '#!/bin/sh\n' + body + '\n', { mode: 0o755 }); return f; };
const SLOWIDLE = script('slowidle.sh', 'sleep 0.3; exit 0');
const real = ms => new Promise(r => setTimeout(r, ms));
// an old session that answers like a real one: one prompt at a time, 60 s each, the next one waits in its queue
const queued = (s, W) => { const q = []; let busy = false;
  const work = () => later(60e3, () => { const m = q.shift(); const p = path.join(P('handoffs'), s.name.replace(/ /g, '_'), 'HANDOFF.md'); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, HANDOFF(s.name)); touch(p); W.events.push('handoff');
    W.say(s.sid, `REFRESH-HANDOFF-DONE-${m} ${p}`); if (q.length) work(); else later(2e3, () => { busy = false; s.health = 'idle'; s.status = 'idle'; }); });
  s.brain = (x, text) => { const m = /REFRESH-HANDOFF-DONE-([0-9A-F]+)/.exec(text); if (m) { q.push(m[1]); if (!busy) { busy = true; s.health = 'working'; s.status = 'busy'; work(); } return; }
    if (text === '/exit') { W.events.push('exit:old'); W.sessions = W.sessions.filter(y => y !== s); } }; };

// ---------------- 1. two refreshes at once ----------------
test('N1a', async () => {
  GUARD._clearProbeCache();
  const W = mk({ protect: { Twin: { quietMin: 0, probe: { cmd: [SLOWIDLE], idle: [0] } } } }), s = W.add('Twin'); queued(s, W);
  const a = W.R.now(s.sid, { owner: true }); await real(50); const b = W.R.now(s.sid, { owner: true });   // the second call 50 ms later, while the busy check runs
  const r = await Promise.all([a, b]);
  must('N1a', 'two calls while the busy check runs: the second is refused, one new session', W.spawned.length === 1 && copies(W, 'Twin').length === 1, { r, spawned: W.spawned.length, copies: copies(W, 'Twin'), alerts: W.alerts.map(x => x.title) });
  await fast(W, 12); must('N1a', '12 h later one copy is left', copies(W, 'Twin').length === 1, { copies: copies(W, 'Twin'), toldLive: W.live.size, alerts: W.alerts.map(x => x.title) });
});
test('N1b', async () => {                                    // the same without a probe: no gap
  const W = mk({ protect: { Twin2: { quietMin: 0 } } }), s = W.add('Twin2'); queued(s, W);
  const a = W.R.now(s.sid, { owner: true }); await new Promise(setImmediate); const b = W.R.now(s.sid, { owner: true }); const r = await Promise.all([a, b]);
  must('N1b', 'the same two calls, no busy check set', W.spawned.length === 1 && copies(W, 'Twin2').length === 1, { r, copies: copies(W, 'Twin2') });
});
test('N1c', async () => {                                    // another session's refresh starts inside the gap
  GUARD._clearProbeCache();
  const W = mk({ protect: { Prot: { quietMin: 0, probe: { cmd: [SLOWIDLE], idle: [0] } } } }), s = W.add('Prot'), o = W.add('Other'); queued(s, W); queued(o, W);
  let seen = 0; W.onEvent = e => { if (e === 'handoff') seen++; };
  const a = W.R.now(s.sid, { owner: true }); await real(50); const b = W.R.now(o.sid, { owner: true });
  const r = await Promise.all([a, b]); must('N1c', 'a refresh of another session inside the gap is refused (one journal, one lock)', r.filter(x => x.ok).length === 1, { r: r.map(x => x.ok || x.err) });
});

// ---------------- 2. what counts as proof ----------------
test('N2a', async () => {
  const W = mk({ protect: { Ask: { quietMin: 0 } }, fresh: { first: 'silent' } }), s = over(W.add('Ask'));
  W.onGo = n => { n.health = 'working'; n.status = 'busy'; later(20e3, () => { line(W, n.sid, [{ type: 'tool_use', name: 'AskUserQuestion', input: {} }]); n.health = 'waiting'; n.status = 'waiting'; }); };
  await W.tick(); await W.tick(60);
  must('N2a', 'the new session stops at a question on its screen in its first turn: not proven, the old one stays (or an alert goes out)', !!W.old('Ask') || W.alerts.length > 0, { copies: copies(W, 'Ask'), newIs: (W.neu('Ask') || {}).health, alerts: W.alerts.map(x => x.title), log: W.log('Ask').filter(l => /PROVE|DONE/.test(l)).map(l => l.slice(20, 160)) });
});
test('N2b', async () => {
  const W = mk({ protect: { Hang: { quietMin: 0 } }, fresh: { first: 'silent' } }), s = over(W.add('Hang'));
  W.onGo = n => { n.health = 'working'; n.status = 'busy'; later(20e3, () => line(W, n.sid, [{ type: 'tool_use', name: 'Bash', input: {} }])); later(320e3, () => { n.health = 'quiet'; }); };   // one tool call, then nothing for hours: the tool hangs
  await W.tick(); await W.tick(60);
  must('N2b', 'the new session hangs in its first tool call (nothing written for 19 min): not proven, the old one stays (or an alert goes out)', !!W.old('Hang') || W.alerts.length > 0, { copies: copies(W, 'Hang'), alerts: W.alerts.map(x => x.title), log: W.log('Hang').filter(l => /PROVE/.test(l)).map(l => l.slice(20, 200)) });
});

// ---------------- 3. never close the last copy ----------------
for (const [id, what, prep] of [
  ['N3a', 'the old one ends while the new one loads, then the answers are wrong', W => { W.neu('Lone').wrong = true; }],
  ['N3b', 'the old one ends while the new one loads, then a lock appears before the hand-over', (W, lock) => { later(1, () => fs.writeFileSync(lock, 'x')); }],
]) test(id, async () => {
  const ld = fs.mkdtempSync(P('lk-')), lock = path.join(ld, 'a.lock');
  const W = mk({ protect: { Lone: { quietMin: 0, locks: [path.join(ld, '*.lock')] } } }); W.killCheck = true; const s = over(W.add('Lone')); let f = false;
  W.onEvent = e => { if (e === 'loaded' && !f) { f = true; W.sessions = W.sessions.filter(x => x !== s); W.events.push('die:old'); prep(W, lock); } };
  await W.tick(); await W.tick(30);
  const fa = W.fileAlerts('Lone').slice(-1)[0];
  must(id, what + ': Mesh does not close the last copy', !W.violations.length && copies(W, 'Lone').length === 1, { v: W.violations, copies: copies(W, 'Lone') });
  must(id, 'and if none is left, somebody is told the truth', copies(W, 'Lone').length > 0 || W.alerts.some(a => /not running/.test(a.title + a.body)), { appAlerts: W.alerts.map(x => x.title), fileOnly: fa && fa.body.slice(0, 170) });
});
test('N3c', async () => {
  const W = mk({ protect: { Boot: { quietMin: 0 } } }); W.killCheck = true; const s = over(W.add('Boot')); let f = false;
  W.onEvent = e => { if (e === 'loaded' && !f) { f = true; later(1, () => { W.sessions = W.sessions.filter(x => x !== s); W.events.push('die:old'); W.crash(); }); } };
  await W.tick(); await W.tick(30);
  must('N3c', 'the old one ends and the app restarts while the new one loads: recovery does not close the last copy', !W.violations.length && copies(W, 'Boot').length === 1, { v: W.violations, copies: copies(W, 'Boot'), alerts: W.alerts.map(x => x.title) });
});
test('N3d', async () => {
  const W = mk({ protect: { Both: { quietMin: 0 } }, fresh: { first: 'silent' } }), s = over(W.add('Both'));
  W.onGo = n => { later(10e3, () => { W.sessions = W.sessions.filter(x => x !== s); }); later(40e3, () => { W.sessions = W.sessions.filter(x => x !== n); }); };
  const r = []; const R0 = W.T.refresh; r.push(await R0(s, 'context 400K', { force: true }));
  must('N3d', 'both end by themselves during the proof: the alert says it is not running', W.alerts.some(a => /not running/.test(a.title)), { result: r[0], alerts: W.alerts.map(x => [x.title, x.body.slice(0, 150)]) });
});

// ---------------- 4. one missed look at the session list (a session file read while it is rewritten, a failed folder read) ----------------
test('N4a', async () => {
  const W = mk({ protect: { Glim: { quietMin: 0 } }, fresh: { first: 'silent' } }); const s = over(W.add('Glim'));
  let once = false; W.onGo = () => { W.fresh.first = 'ok'; if (once) return; once = true; later(20 * 60e3, () => W.hide.add(s.sid)); later(20 * 60e3 + 4e3, () => W.hide.delete(s.sid)); };       // the old one is missing from one look, just when the proof times out
  await W.tick(); const c1 = copies(W, 'Glim'), a1 = W.alerts.map(x => x.title); await fast(W, 12);
  must('N4a', 'the old one is missing from ONE look when a failed proof is settled: it is not taken for gone', copies(W, 'Glim').length === 1 || !!(W.T.cfg().bothKept || {}).Glim, { rightAfter: c1, alertsThen: a1, after12h: copies(W, 'Glim'), alerts: W.alerts.map(x => x.title), body: W.alerts[0] && W.alerts[0].body.slice(0, 130) });
});
test('N4b', async () => {
  const W = mk({ protect: { Pend: { quietMin: 0 } } }); const s = over(W.add('Pend'));
  W.onEvent = e => { if (e === 'remap') { s.health = 'working'; s.status = 'busy'; later(40 * 60e3, () => { s.health = 'idle'; s.status = 'idle'; }); } };   // the old one wakes at the swap and works 40 min
  await W.tick(); const pend = !!(W.T.cfg().pendingClose || {})[s.sid];
  await W.tick(5); W.hide.add(s.sid); await W.tick(1); W.hide.delete(s.sid);                         // one look without it
  await fast(W, 24);
  must('N4b', 'the old one waits to be closed and is missing from ONE look: it is still closed later', pend && copies(W, 'Pend').length === 1, { pend, copies: copies(W, 'Pend'), alerts: W.alerts.map(x => x.title) });
});
test('N4c', async () => {
  const W = mk({ protect: { Late: { quietMin: 0 } } }); const s = over(W.add('Late'));
  W.onEvent = e => { if (e === 'remap') { s.health = 'working'; s.status = 'busy'; later(5 * 3600e3, () => { s.health = 'idle'; s.status = 'idle'; }); } };
  await W.tick(); await fast(W, 4);
  must('N4c', 'two copies at work for hours after a swap (the old one woke up): somebody is told', W.alerts.length > 0, { copies: copies(W, 'Late'), oldIs: s.health, pending: !!(W.T.cfg().pendingClose || {})[s.sid], alerts: W.alerts.length, log: W.log('Late').filter(l => /HOLD/.test(l)).map(l => l.slice(20, 140)) });
});

test('N4d', async () => {
  const W = mk({ protect: { Two: { quietMin: 0 } }, fresh: { first: 'long' } }); const s = over(W.add('Two'));
  W.onGo = () => { W.fresh.first = 'ok'; later(30e3, () => { s.health = 'working'; W.say(s.sid, 'woke'); }); later(90e3, () => { s.health = 'idle'; }); };
  await W.tick(); const kept = !!(W.T.cfg().bothKept || {}).Two; W.hide.add(s.sid); await W.tick(1); W.hide.delete(s.sid); await fast(W, 6);
  must('N4d', 'two kept copies, one is missing from ONE look: no automatic refresh makes a third', kept && W.spawned.length === 1, { kept, spawned: W.spawned.length, copies: copies(W, 'Two'), alerts: W.alerts.map(x => x.title) });
});
test('N4e', async () => {
  const W = mk({ protect: { Nw: { quietMin: 0 } } }); const s = over(W.add('Nw'));
  W.onEvent = e => { if (e === 'remap') { const n = W.neu('Nw'); W.hide.add(n.sid); later(4e3, () => W.hide.delete(n.sid)); s.health = 'working'; later(3e3, () => { s.health = 'idle'; W.hide.add(n.sid); }); later(9e3, () => W.hide.delete(n.sid)); } };
  await W.tick(); await fast(W, 2);
  must('N4e', 'the NEW one is missing from ONE look at the close: the old one is closed later all the same', copies(W, 'Nw').length === 1, { copies: copies(W, 'Nw'), alerts: W.alerts.map(x => [x.title, x.body.slice(0, 90)]) });
});

// ---------------- 5. restarts ----------------
test('N5a', async () => {
  const W = mk({ protect: { Clo: { quietMin: 0 } } }); W.killCheck = true; const s = over(W.add('Clo'));
  W.onEvent = e => { if (e === 'remap' && !W.crashes) { s.health = 'working'; s.status = 'busy'; later(25 * 60e3, () => { s.health = 'idle'; s.status = 'idle'; }); later(20e3, () => W.crash()); } };
  await W.tick(); await W.tick(40);
  must('N5a', 'the app restarts while Mesh waits for the busy old one to close it: it is not closed in the middle of its turn', !W.violations.length, { v: W.violations, step: W.log('Clo').filter(l => /interrupted/.test(l)).map(l => l.slice(20, 130)) });
});
test('N5b', async () => {
  const W = mk({ protect: { Half: { quietMin: 0 } } }); const s = over(W.add('Half'));
  W.onGo = () => later(30e3, () => { fs.writeFileSync(jf(W), ''); W.crash(); });                      // disk full at the last journal write: a zero-byte file
  await W.tick(); await W.tick(60);
  must('N5b', 'the journal is empty or half written after a restart: settled, or somebody is told', copies(W, 'Half').length === 1 || W.alerts.length > 0, { copies: copies(W, 'Half'), alerts: W.alerts.length, log: W.log('Half').slice(-2).map(l => l.slice(20, 120)) });
});
for (const [id, step] of [['N5c', 'prove'], ['N5d', 'verify']]) test(id, async () => {
  const W = mk({ protect: { Reb: { quietMin: 0 } } }); W.killCheck = true; const other = W.add('Else'), old = W.add('Reb'), neu = W.add('Reb', { role: 'new' }); neu.startCmd = 'exec claude --session-id ' + neu.sid;
  fs.writeFileSync(jf(W), JSON.stringify({ name: 'Reb', oldSid: old.sid, oldPane: old.pane, oldPid: old.pid, isH: false, step, contAt: clock.now(), newSid: neu.sid, newPane: neu.pane, at: clock.now() }));
  W.sessions = [other]; later(90e3, () => { old.pid += 5; neu.pid += 5; old.pane = '%9001' + old.pane.slice(1); neu.pane = '%9002' + neu.pane.slice(1); old.startCmd = 'exec claude --resume ' + old.sid; neu.startCmd = 'exec claude --resume ' + neu.sid; W.sessions.push(old, neu); });      // a reboot: the app's reopen brings both back 90 s after its start, others are up first
  await W.tick(3); await fast(W, 12);
  must(id, `reboot at step "${step}", the two copies are reopened 90 s after the app: settled to one, or marked as two`, copies(W, 'Reb').length === 1 || !!(W.T.cfg().bothKept || {}).Reb, { copies: copies(W, 'Reb'), journalLeft: fs.existsSync(jf(W)), alerts: W.alerts.map(x => [x.title, x.body.slice(0, 190)]) });
});
test('N5e', async () => {
  const W = mk({ protect: { Clk: { quietMin: 0 } } }); const old = W.add('Clk'), neu = W.add('Clk', { role: 'new' }); neu.startCmd = 'exec claude --session-id ' + neu.sid; W.live.add(neu.sid);
  fs.writeFileSync(jf(W), JSON.stringify({ name: 'Clk', oldSid: old.sid, oldPane: old.pane, oldPid: old.pid, isH: false, step: 'prove', contAt: clock.now(), newSid: neu.sid, newPane: neu.pane, at: clock.now() }));
  const r = await W.R.now(old.sid, { owner: true }); await fast(W, 12);                             // "Refresh now" in the first minute after the restart, before the recovery ran
  must('N5e', '"Refresh now" before the interrupted refresh was settled: refused, or one copy in the end', copies(W, 'Clk').length === 1, { r, copies: copies(W, 'Clk'), alerts: W.alerts.map(x => x.title) });
});

test('N5f', async () => {
  const W = mk({ protect: { Lp: { quietMin: 0 } } }); const s = over(W.add('Lp'));
  line(W, s.sid, [{ type: 'tool_use', name: 'ScheduleWakeup', input: { prompt: '/loop 3h check the queue', delaySeconds: 3 * 3600 } }]);
  W.onGo = () => { if (!W.crashes) later(30e3, () => W.crash()); };
  await W.tick(); await W.tick(90); const n = W.neu('Lp');
  must('N5f', 'the app restarts during the proof of a session with a /loop: the loop runs again in the new one, or somebody is told', !!n && (W.sent.some(x => x.sid === n.sid && /^\/loop/.test(x.text)) || W.alerts.some(a => /loop/i.test(a.title + a.body))), { copies: copies(W, 'Lp'), typedIntoNew: n && W.sent.filter(x => x.sid === n.sid).map(x => x.text.slice(0, 24)), alerts: W.alerts.map(x => x.title) });
});

// ---------------- 6. the guard ----------------
test('N6a', async () => {
  GUARD._clearProbeCache(); const flag = P('busy.flag'), pr = { cmd: [script('flag.sh', `[ -f "${flag}" ] && { echo release running; exit 20; }; exit 0`)], idle: [0] };
  const W = mk({ protect: { Jump: { quietMin: 0, probe: pr } } }), s = W.add('Jump');
  const c = await GUARD.probeNow(pr); clock.add(-2 * 3600e3); fs.writeFileSync(flag, 'x'); clock.add(60 * 60e3);         // the clock is set back 2 h; an hour later a release runs
  const r = await W.R.now(s.sid, { owner: true }); fs.unlinkSync(flag);
  must('N6a', 'the clock is set back: an old "clear" answer of the busy check is not used an hour later', c === null && r.ok === false, { r, typed: W.typedInto(s) });
});
test('N6b', async () => {
  const ld = fs.mkdtempSync(P('lk-')), lock = path.join(ld, 'a.lock');
  const W = mk({ protect: { Ren: { quietMin: 0, locks: [path.join(ld, '*.lock')] } } }), s = over(W.add('Ren'));
  W.onEvent = e => { if (e === 'verify') { const i = W.sessions.findIndex(x => x.sid === s.sid); W.sessions[i] = { ...W.sessions[i], name: 'Ren old' }; fs.writeFileSync(lock, 'x'); } };   // the owner renames the old window; a release starts
  await W.tick();
  must('N6b', 'renamed during its refresh: the guard before the hand-over still counts', !W.sent.some(x => /^Verified\./.test(x.text)), { events: W.events.slice(-6), log: W.log('Ren').slice(-1) });
});
test('N6c', async () => {
  const dir = fs.mkdtempSync(P('lkd-')); fs.writeFileSync(path.join(dir, 'x.lock'), 'x'); fs.chmodSync(dir, 0o000);
  const h = GUARD.held({ quietMin: 0, locks: [path.join(dir, '*.lock')] }, { health: 'idle', status: 'idle' }, { ps: () => [] }); fs.chmodSync(dir, 0o755);
  must('N6c', 'a lock folder that cannot be read holds the session', h.length > 0, h);
  const h2 = GUARD.held({ quietMin: 0, lock: [path.join(dir, '*.lock')] }, { health: 'idle', status: 'idle' }, { ps: () => [] });
  must('N6c', 'a misspelled setting ("lock" for "locks") is named', h2.length > 0, h2);
});
test('N6d', async () => {
  const W = mk(); W.ctx.protect = () => ['Lst']; const s = over(W.add('Lst')); await W.tick();
  must('N6d', '"protect" written as a list instead of a map: held or an alert', W.spawned.length === 0 || W.alerts.length > 0, { spawned: W.spawned.length, alerts: W.alerts.length });
  // a team file that does not parse (a comma missing after the protect block was pasted in): what does the app see?
  const d = fs.mkdtempSync(P('mn-')); fs.copyFileSync(path.join(__dirname, '..', 'mesh-name.js'), path.join(d, 'mesh-name.js')); fs.writeFileSync(path.join(d, 'mesh.local.json'), '{ "name": "X Mesh" "protect": { "Earner": { "locks": [] } } }');
  let said = ''; const e0 = console.error, w0 = console.warn; console.error = console.warn = (...a) => { said += a.join(' '); }; const m = require(path.join(d, 'mesh-name.js')); console.error = e0; console.warn = w0;
  must('N6d', 'mesh.local.json does not parse: the app says so instead of running with nothing protected', !!m.protect || !!said, { protect: m.protect, name: m.name, said });
});
test('N6e', async () => {
  const ld = fs.mkdtempSync(P('lk-')), lock = path.join(ld, 'rel.lock');
  const W = mk({ protect: { Rel: { quietMin: 0, locks: [path.join(ld, '*.lock')] } }, fresh: { first: 'silent' } }), s = over(W.add('Rel'));
  W.onGo = n => { n.health = 'working'; n.status = 'busy'; later(20e3, () => { fs.writeFileSync(lock, 'x'); line(W, n.sid, [{ type: 'tool_use', name: 'Bash', input: {} }]); });   // it starts a detached release
    later(30e3, () => { s.health = 'working'; s.status = 'busy'; W.say(s.sid, 'alert answered'); }); later(60e3, () => { s.health = 'idle'; s.status = 'idle'; }); later(90e3, () => { W.say(n.sid, 'Release started, it runs by itself.'); n.health = 'idle'; n.status = 'idle'; }); };
  await W.tick();
  must('N6e', 'the proof fails while a release started by the new one is running (its lock is there): the new one is not closed', !!W.neu('Rel'), { copies: copies(W, 'Rel'), log: W.log('Rel').slice(-2).map(l => l.slice(20, 200)) });
});

test('N6f', async () => {
  for (const [k, cmd] of [['a', ['/nope/busy_probe.py']], ['b', ['python3', '/nope/busy_probe.py']]]) { GUARD._clearProbeCache();
    const W = mk({ protect: { ['Dead' + k]: { quietMin: 0, probe: { cmd, idle: [0, 10] } } } }), s = over(W.add('Dead' + k)); await fast(W, 30);
    must('N6f', `the busy check is not there (${cmd.join(' ')}): held AND somebody is told once`, W.spawned.length === 0 && W.alerts.length === 1, { spawned: W.spawned.length, alerts: W.alerts.length, log: W.log('Dead' + k).filter(l => /HOLD/.test(l)).slice(-1).map(l => l.slice(20, 170)) }); }
});
test('N3e', async () => {
  const W = mk({ protect: { Al: { quietMin: 0 } }, fresh: { wrong: true } }); const s = over(W.add('Al')); let mid = null;
  W.onEvent = e => { if (e === 'verify') { const n = W.neu('Al'); if (n && !mid) later(4e3, () => { n.health = 'working'; n.status = 'busy'; line(W, n.sid, [{ type: 'tool_use', name: 'Bash', input: {} }]); later(20 * 60e3, () => { n.health = 'idle'; n.status = 'idle'; }); }); } if (e === 'kill:new' && mid === null) mid = W.lastKilled; };
  const t0 = W.tmux; W.ctx.tmux = a => { if (a[0] === 'kill-pane') { const x = W.sessions.find(y => y.pane === a[a.indexOf('-t') + 1]); W.lastKilled = x && x.health; } return t0(a); };
  await W.tick();
  must('N3e', 'a message typed by a script into the new window (same window name) has it at work when its check fails: it is not closed in the middle of that turn', W.lastKilled !== 'working', { newWas: W.lastKilled, log: W.log('Al').filter(l => /FAIL/.test(l)).map(l => l.slice(20, 120)) });
});

// ---------------- 7. resume, unsent text ----------------
const park = (W, name) => { const hd = path.join(P('handoffs'), name); fs.mkdirSync(hd, { recursive: true }); const hf = path.join(hd, 'HANDOFF.md'); fs.writeFileSync(hf, HANDOFF(name));
  W.T.cfg().parked[name] = { sid: crypto.randomUUID(), at: clock.now() - 17 * 864e5, handoff: hf, cwd: W.dir, session: 'mesh', title: name, model: null, idleH: 77 }; };
test('N7a', async () => {
  const W = mk({ protect: { Back: { quietMin: 0 } } }); park(W, 'Back');
  let k = 0; W.onEvent = e => { if (e === 'loaded' && !k++) W.add('Back', { role: 'old' }); };                          // while the resume is verified, the app's reopen brings the real one back (an old parked record, see R18)
  const r = await W.R.unpark('Back'); await fast(W, 6);
  must('N7a', 'the real session comes back while a parked record is resumed: no second copy goes live', copies(W, 'Back').length === 1, { r, copies: copies(W, 'Back'), alerts: W.alerts.map(x => x.title) });
});
test('N7b', async () => {
  const W = mk({ protect: { Mid: { quietMin: 0 } } }); park(W, 'Mid'); W.onEvent = e => { if (e === 'loaded' && !W.crashes) later(1, () => W.crash()); };
  await Promise.race([W.R.unpark('Mid'), new Promise(r => { W._crashed = r; })]); await W.tick(3); const r2 = await W.R.unpark('Mid');
  const n = W.sessions.find(x => x.name === 'Mid');
  must('N7b', 'the app restarts during a verified resume: the half-loaded session is not taken as the resumed one', !(n && !W.T.cfg().parked.Mid && !W.sent.some(x => x.sid === n.sid && /^Verified/.test(x.text))), { r2, parkedLeft: !!W.T.cfg().parked.Mid, session: n && n.role, lastTyped: W.sent.slice(-1)[0].text.slice(0, 60), alerts: W.alerts.length });
});
test('N7c', async () => {
  const W = mk({ protect: { Box: { quietMin: 0 } }, fresh: { first: 'silent' } }), s = over(W.add('Box')); s.box = 'half a sentence of the owner';
  await W.tick();
  must('N7c', 'a failed proof puts the unsent text back into the old session (as every other failure does)', !!W.old('Box') && W.old('Box').box === 'half a sentence of the owner', { box: W.old('Box') && W.old('Box').box, alerts: W.alerts.map(x => x.title) });
});

// ---------------- 8. own checks that the fixes do hold ----------------
test('H-F1', async () => { const W = mk({ protect: { S1: { quietMin: 0 } }, fresh: { first: 'die' } }); W.killCheck = true; over(W.add('S1')); await W.tick();
  must('H-F1', 'the new one dies in the proof: the old one stays, one copy', copies(W, 'S1').length === 1 && !!W.old('S1') && !W.violations.length, W.violations); });
test('H-F2', async () => { const W = mk({ protect: { S2: { quietMin: 0 } }, fresh: { first: 'silent' } }); W.killCheck = true; const s = over(W.add('S2'));
  W.onGo = n => { n.status = 'shell'; n.health = 'waiting'; line(W, n.sid, []); later(30e3, () => { s.health = 'working'; W.say(s.sid, 'woke'); }); later(90e3, () => { s.health = 'idle'; }); };
  await W.tick(); must('H-F2', 'the old one woke, the new one runs a background shell: both kept, one alert', copies(W, 'S2').length === 2 && W.alerts.length === 1 && !W.violations.length, { c: copies(W, 'S2'), a: W.alerts.map(x => x.title), v: W.violations }); });
test('H-F3', async () => { const W = mk({ protect: { S3: { quietMin: 0, reminders: true } } }), s = over(W.add('S3'));
  W.onEvent = e => { if (e === 'verify') { const i = W.sessions.findIndex(x => x.sid === s.sid); W.sessions[i] = { ...W.sessions[i], roots: [{ kind: 'cron', at: clock.now() }] }; } };
  await W.tick(); must('H-F3', 'a reminder set during the refresh holds the hand-over', !W.sent.some(x => /^Verified\./.test(x.text)) && copies(W, 'S3').length === 1); });
test('H-F4', async () => { const ld = fs.mkdtempSync(P('lk-')), lock = path.join(ld, 'a.lock'), W = mk({ protect: { S4: { quietMin: 0, locks: [path.join(ld, '*.lock')] } } }), s = over(W.add('S4'));
  W.onEvent = e => { if (e === 'loaded') { fs.writeFileSync(lock, 'x'); later(40 * 60e3, () => { try { fs.unlinkSync(lock); } catch { } }); } };
  await fast(W, 2); const n1 = (W.T.cfg().stuck[s.sid] || {}).n; W.crash(); W.restart(); await fast(W, 10); const asks = W.sent.filter(x => x.sid === s.sid && /REFRESH-HANDOFF-DONE/.test(x.text)).length;
  must('H-F4', 'the count of held hand-overs survives an app restart: 3 handoffs in all, one alert', asks === 3 && W.alerts.length === 1, { n1, asks, alerts: W.alerts.map(x => x.title) }); });
test('H-F5', async () => { GUARD._clearProbeCache(); writeLocal({ compactFallback: { enabled: true, minGapMin: 1 } });
  const W = mk({ protect: { S5: { quietMin: 0, compact: true, probe: { cmd: [script('hang2.sh', 'sleep 20')], timeoutMs: 600 } } } }), s = over(W.add('S5')); s.lastUseAt = clock.now() - 40 * 60e3; await W.tick(6); writeLocal();
  must('H-F5', 'compact allowed, the busy check hangs: no /compact', W.typedInto(s) === 0 && !W.events.some(e => /^compact/.test(e))); });
test('H-F7', async () => { const W = mk({ protect: { S7: { quietMin: 0 } } }); W.killCheck = true; const s = over(W.add('S7')); W.fresh.first = 'silent'; let n = 0;
  W.onGo = x => { later(30e3, () => W.crash()); later(6 * 60e3, () => W.crash()); later(11 * 60e3, () => W.say(x.sid, 'Carrying on.')); };
  await W.tick(); await W.tick(60); must('H-F7', 'two restarts during the proof: settled to the new one, nothing unsafe', copies(W, 'S7').length === 1 && !!W.neu('S7') && !W.violations.length, { c: copies(W, 'S7'), v: W.violations }); });
test('H-F8', async () => { const W = mk({ protect: { S8: { quietMin: 0 } } }); W.fresh = { wrong: true }; park(W, 'S8'); await W.R.unpark('S8'); await W.R.unpark('S8'); W.crash(); W.restart(); await W.tick(2); await W.R.unpark('S8'); const r = await W.R.unpark('S8');
  must('H-F8', 'failed resumes are counted across an app restart', r.ok === false && /stopped after 3/.test(r.err) && W.spawned.length === 3, { r, sp: W.spawned.length }); });
test('H-F9', async () => { const W = mk({ protect: { S9: { quietMin: 0 } } }); W.killCheck = true; const s = over(W.add('S9'));
  W.onEvent = e => { if (e === 'remap') { s.health = 'waiting'; s.status = 'waiting'; later(3 * 3600e3, () => { s.health = 'idle'; s.status = 'idle'; }); } };
  await W.tick(); await fast(W, 2); const two = copies(W, 'S9').length; await fast(W, 3); must('H-F9', 'a question on the old screen at the close: closed only after it is answered', two === 2 && copies(W, 'S9').length === 1 && !W.violations.length, { two, c: copies(W, 'S9'), v: W.violations }); });

(async () => {
  const only = process.argv[2];
  for (const [id, fn] of T) { if (only && !id.startsWith(only)) continue; clock.clear(); setProcs(); try { await fn(); } catch (e) { breaks++; console.log('BREAKS', id, 'threw:', e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e); } }
  console.log(`re-review: ${holds} hold, ${breaks} break`); process.exit(breaks ? 1 : 0);
})();
