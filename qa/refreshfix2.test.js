// The third look at the session refresh: what the merge of the re-review changed or added, in the fake world of
// refresh-harness.js (no Electron, no tmux, no model, no network).
// Run: node qa/refreshfix2.test.js [id prefix]
'use strict';
const H = require('./refresh-harness'), fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { makeWorld, clock, later, touch, setProcs, writeLocal, P, HANDOFF } = H;
const GUARD = require(path.join(__dirname, '..', 'refresh-guard.js'));
let pass = 0, fail = 0; const T = [], test = (id, fn) => T.push([id, fn]);
const ck = (what, ok, info) => { if (ok) pass++; else fail++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${!ok && info !== undefined ? '\n       got: ' + JSON.stringify(info).slice(0, 700) : ''}`); };
const mk = o => { const W = makeWorld(o); W.killCheck = true; W.R.set({ enabled: true }); W.hide = new Set(); W.ctx.getSnap = () => ({ sessions: W.sessions.filter(x => !W.hide.has(x.sid)).map(x => ({ ...x })) }); return W; };
const prot = (name, o = {}, s = {}) => { const W = mk({ protect: { [name]: { quietMin: 0, ...s } }, ...o }), old = W.add(name); old.ctx = 400e3; return [W, old]; };
const fast = async (W, hours) => { for (let i = 0; i < hours * 6; i++) { clock.add(9 * 60e3); await W.tick(); } };
const all = (W, name) => W.sessions.filter(x => x.name === name).map(x => x.role);
const line = (W, sid, content) => { fs.appendFileSync(W.tfile(sid), JSON.stringify({ type: 'assistant', message: { model: 'claude-x', content }, timestamp: new Date().toISOString() }) + '\n'); touch(W.tfile(sid)); };
const tool = (W, sid, name = 'Bash', input = {}) => line(W, sid, [{ type: 'tool_use', name, input }]);
const titles = W => W.alerts.map(a => a.title);
const sentTo = (W, s, re) => W.sent.filter(x => s && x.sid === s.sid && re.test(x.text)).length;
const asked = W => W.sent.filter(x => /REFRESH-HANDOFF-DONE/.test(x.text)).length;
const jf = W => path.join(W.userData, 'refresh-journal.json');
const PR = P('probes'); fs.mkdirSync(PR, { recursive: true });
const script = (n, body) => { const f = path.join(PR, n); fs.writeFileSync(f, '#!/bin/sh\n' + body + '\n', { mode: 0o755 }); return f; };
const work = (s, on) => { s.health = on ? 'working' : 'idle'; s.status = on ? 'busy' : 'idle'; };
const why = p => GUARD.held({ quietMin: 0, ...p }, { health: 'idle', status: 'idle' }, { ps: () => [] }).map(x => x.why).join('; ');

// ---------------- the proof ----------------
test('A1', async () => {
  const [W] = prot('Quiet', { fresh: { first: 'silent' } });
  W.onGo = n => { work(n, true); later(30e3, () => tool(W, n.sid)); later(6 * 60e3, () => { n.health = 'quiet'; }); later(26 * 60e3, () => { W.say(n.sid, 'The long build is done.'); work(n, false); }); };
  await W.tick();
  ck('A1 a first tool call that writes nothing for 25 min and then ends well is a proof: the new one stays, the old one is closed, no alert', all(W, 'Quiet').join() === 'new' && !W.alerts.length && !W.violations.length, [all(W, 'Quiet'), titles(W), W.violations]);
});
test('A2', async () => {
  const [W] = prot('Hang', { fresh: { first: 'silent' } }); W.onGo = n => { work(n, true); later(30e3, () => tool(W, n.sid)); later(6 * 60e3, () => { n.health = 'quiet'; }); };
  await W.tick(); await fast(W, 8);
  ck('A2 a first tool call that never ends: neither is closed, one alert "two copies", nothing more is tried', all(W, 'Hang').length === 2 && W.alerts.length === 1 && /two copies/.test(titles(W)[0]) && asked(W) === 1, [all(W, 'Hang'), titles(W), asked(W)]);
});
test('A3', async () => {
  const [W, s] = prot('Did', { fresh: { first: 'silent' } });
  W.onGo = n => { work(n, true); later(10e3, () => tool(W, n.sid)); later(20e3, () => { work(s, true); W.say(s.sid, 'woke'); }); later(70e3, () => { work(s, false); work(n, false); }); };
  await W.tick(); const n = W.spawned[0].cmd.match(/--session-id (\S+)/)[1];
  ck('A3 the new one used its tools before it was closed: one alert names its conversation, so nothing is done twice', all(W, 'Did').join() === 'old' && W.alerts.length === 1 && W.alerts[0].body.includes(n), [all(W, 'Did'), titles(W)]);
});
test('A4', async () => {
  const [W] = prot('NoJournal'); fs.mkdirSync(jf(W) + '.new');
  await W.tick();
  ck('A4 the journal cannot be written (disk full): no go-ahead is sent, the old one stays', all(W, 'NoJournal').join() === 'old' && !W.live.size && W.log('NoJournal').some(l => /journal could not be written/.test(l)), [all(W, 'NoJournal'), W.live.size]);
});

// ---------------- which copy stays ----------------
test('A9', async () => {
  const [W] = prot('Asks first', { fresh: { first: 'silent' } }); W.onGo = n => later(20e3, () => { tool(W, n.sid, 'AskUserQuestion', {}); n.health = 'waiting'; n.status = 'waiting'; }); await W.tick();
  ck('A9 a question in the first turn is no proof: nothing moves over to the new one (colour, group, keeper scripts), both stay, one alert', !W.remaps.length && all(W, 'Asks first').length === 2 && titles(W).length === 1 && /two copies of Asks first kept/.test(titles(W)[0]), [W.remaps.length, all(W, 'Asks first'), titles(W)]);
});
test('B1', async () => {
  const [W] = prot('Bef'); const s = W.old('Bef'); s.noHandoff = true; later(3 * 60e3, () => { W.sessions = []; W.add('Else'); });
  await W.tick();
  ck('B1 the old one ends before a new one exists: the alert says that it is not running', titles(W).some(t => /Bef is not running/.test(t)) && W.alerts.length === 1, titles(W));
});
test('B2', async () => {
  const [W, s] = prot('Reh'); s.box = 'half a sentence'; W.onEvent = e => { if (e === 'loaded') W.sessions = W.sessions.filter(x => x !== s); };
  const r = await W.R.rehearse(s.sid);
  ck('B2 the old one ends during a rehearsal: the last copy is not closed, one alert', all(W, 'Reh').join() === 'new' && !W.violations.length && W.alerts.length === 1 && /waits for you/.test(titles(W)[0]), [r, all(W, 'Reh'), titles(W), W.violations]);
  const [V, v] = prot('Reh2'); v.box = 'half a sentence'; await V.R.rehearse(v.sid);
  ck('B2 a rehearsal leaves the old one as it was, with the unsent text in its box', all(V, 'Reh2').join() === 'old' && v.box === 'half a sentence' && !V.alerts.length, [all(V, 'Reh2'), v.box, titles(V)]);
});
test('W1', async () => {
  const [W, s] = prot('Named'); s.win = 'named-window'; await W.tick(); const ev = W.events, n = W.neu('Named');
  ck('W1 the new window has its own name until the go-ahead, then the old one\'s', W.spawned[0].title === '(new) named-window' && ev.indexOf('name:new:named-window') > ev.indexOf('verify') && ev.indexOf('name:new:named-window') < ev.indexOf('go') && n && n.win === 'named-window' && !Object.keys(W.T.cfg().win || {}).length, [W.spawned[0].title, ev, n && n.win]);
  writeLocal({ proveFor: 'protected' }); const V = mk(), o = V.add('Plain'); o.ctx = 400e3; await V.tick(); writeLocal(); ck('W1 an ordinary session: the name from the start, no renaming', V.spawned[0].title === 'Plain' && !V.events.some(e => /^name:/.test(e)), V.events);
});
test('W2', async () => {
  const [W, s] = prot('Last'); W.onEvent = e => { if (e === 'loaded') W.sessions = W.sessions.filter(x => x !== s); }; await W.R.rehearse(s.sid);
  const a = W.neu('Last').win; await W.tick(2); ck('W2 the old one ended during the exam: the only one left gets the name', a === '(new) Last' && W.neu('Last').win === 'Last' && !Object.keys(W.T.cfg().win).length, [a, W.neu('Last').win]);
  const [V] = prot('Bad', { fresh: { wrong: true } }); await V.tick(); ck('W2 a failed exam: the old one keeps its name', V.old('Bad') && !V.neu('Bad') && !V.old('Bad').win && !V.events.some(e => /^name:old/.test(e)), V.events);
  V.sessions = V.sessions.filter(x => x.role !== 'new'); await V.tick(70); ck('W2 the closed one is forgotten after an hour', !Object.keys(V.T.cfg().win || {}).some(k => !V.sessions.some(x => x.sid === k) && Date.now() - V.T.cfg().win[k].at > 36e5), V.T.cfg().win);
});
test('B3', async () => {
  const [W, s] = prot('Script', { fresh: { wrong: true } }); let n = null;
  W.onEvent = e => { if (e === 'verify' && !n) { n = W.neu('Script'); later(3e3, () => { work(n, true); tool(W, n.sid); }); later(40 * 60e3, () => work(n, false)); } };
  await W.tick(); const during = all(W, 'Script').length, mid = !!W.neu('Script'); await W.tick(45);
  ck('B3 a script\'s message has the new one at work for 40 min when its check fails: not closed in that turn, one alert', during === 2 && mid && titles(W).filter(t => /second Script is still at work/.test(t)).length === 1, [during, titles(W)]);
  ck('B3 it is closed when that turn is over, the old one stays', !W.sessions.includes(n) && W.sessions.includes(s), all(W, 'Script'));
});
test('B4', async () => {
  const [W] = prot('Miss work', { fresh: { wrong: true } }); let n = null; const t0 = W.ctx.tmux; let was = '';
  W.ctx.tmux = a => { if (a[0] === 'kill-pane' && n && a.includes(n.pane) && W.sessions.includes(n)) was = n.health; return t0(a); };
  W.onEvent = e => { if (e === 'verify' && !n) { n = W.neu('Miss work'); later(3e3, () => { work(n, true); tool(W, n.sid); }); later(60e3, () => W.hide.add(n.sid)); later(66e3, () => W.hide.delete(n.sid)); later(5 * 60e3, () => work(n, false)); } };
  await W.tick();
  ck('B4 the new one is at work and missing from one look: it is still not closed in the middle of that turn', was === 'idle' && all(W, 'Miss work').join() === 'old', [was, all(W, 'Miss work')]);
});
test('B5', async () => {
  const [W, s] = prot('Alive', { fresh: { first: 'silent' } }); s.pid = s.pid0 = process.pid;
  W.onGo = () => later(60e3, () => W.hide.add(s.sid)); await W.tick();
  ck('B5 the old one is in no list any more but its process lives: not taken for ended, nothing is closed, one alert', all(W, 'Alive').length === 2 && /two copies/.test(titles(W).join()) && W.alerts.length === 1, [all(W, 'Alive'), titles(W)]);
});
test('B6', async () => {
  const [W, s] = prot('After'); W.onEvent = e => { if (e === 'exit:old') later(2e3, () => { W.sessions = W.sessions.filter(x => x.name !== 'After'); }); };
  W.add('Else'); await W.tick();
  ck('B6 the new one ends seconds after the old one was closed: the alert says that it is not running', titles(W).some(t => /After is not running/.test(t)), titles(W));
});
test('B7', async () => {
  const kd = fs.mkdtempSync(P('keep-')), kf = path.join(kd, 'keep.sh'); writeLocal({ keepers: [kd] });
  const [W, s] = prot('Keep'); fs.writeFileSync(kf, `claude --resume ${s.sid}\n`); W.onEvent = e => { if (e === 'remap' && W.remaps.length === 1) W.sessions = W.sessions.filter(x => x.role !== 'new'); };
  await W.tick(); await fast(W, 1); const t = fs.readFileSync(kf, 'utf8'), n = W.remaps[0][1]; writeLocal();
  ck('B7 the new one ends right after its proof: the old one stays and its keeper script keeps the old one again (it would start a second copy)', W.sessions.includes(s) && t.includes(s.sid) && !t.includes(n) && W.remaps[1][1] === s.sid, [all(W, 'Keep'), t.trim(), W.remaps.length]);
  ck('B7 one alert says to check it', titles(W).length === 1 && /check Keep/.test(titles(W)[0]), titles(W));
});

// ---------------- a restart in the middle ----------------
test('C2', async () => {
  const [W, s] = prot('Early'); W.onEvent = e => { if (e === 'spawn' && !W.crashes) W.crash(); };
  await W.tick(); await W.tick(2); const left = all(W, 'Early');
  ck('C2 a restart in the second the new one was started: it is identified and closed, only the old one is left', left.join() === 'old' && W.sessions.includes(s), left);
});
test('C3', async () => {
  const [W, s] = prot('Loop once'); line(W, s.sid, [{ type: 'tool_use', name: 'ScheduleWakeup', input: { prompt: '/loop 3h check the queue', delaySeconds: 3 * 3600 } }]);
  let armed = 0; const send0 = W.ctx.sendToSession; W.ctx.sendToSession = async (sid, text) => { const r = await send0(sid, text); if (/^\/loop/.test(text) && ++armed === 1) later(1, () => W.crash()); return r; };
  await W.tick(); await W.tick(60);
  ck('C3 a restart right after the /loop was started again: it is not started a second time', armed === 1 && all(W, 'Loop once').join() === 'new', [armed, all(W, 'Loop once')]);
});
test('C4', async () => {
  const [W, s] = prot('Loop keep', { fresh: { first: 'silent' } }); line(W, s.sid, [{ type: 'tool_use', name: 'ScheduleWakeup', input: { prompt: '/loop 3h check the queue', delaySeconds: 3 * 3600 } }]);
  W.onGo = () => later(30e3, () => { W.sessions = W.sessions.filter(x => x !== s); }); await W.tick();
  ck('C4 the old one ends in the proof and the new one is the only copy: its /loop is started there, one alert "check"', sentTo(W, W.neu('Loop keep'), /^\/loop 3h/) === 1 && titles(W).filter(t => /check Loop keep/.test(t)).length === 1, [W.sent.slice(-2).map(x => x.text.slice(0, 30)), titles(W)]);
});
test('C5', async () => {
  const [W, s] = prot('Loop own'); line(W, s.sid, [{ type: 'tool_use', name: 'ScheduleWakeup', input: { prompt: '/loop 3h check the queue', delaySeconds: 3 * 3600 } }]);
  W.onGo = n => later(40e3, () => tool(W, n.sid, 'ScheduleWakeup', { prompt: '/loop 3h check the queue', delaySeconds: 3 * 3600 })); await W.tick();
  ck('C5 the new one has set the same /loop itself from its handoff: Mesh does not start a second one', sentTo(W, W.neu('Loop own'), /^\/loop/) === 0 && all(W, 'Loop own').join() === 'new', W.sent.slice(-2).map(x => x.text.slice(0, 30)));
});
test('C6', async () => {
  const W = mk({ protect: { Boot: { quietMin: 0 } } }); W.add('Else'); const n = W.add('Boot', { role: 'new' }), up = os.uptime; W.live.add(n.sid); W.say(n.sid, 'Carrying on.'); n.pid = 5;
  fs.writeFileSync(jf(W), JSON.stringify({ name: 'Boot', oldSid: crypto.randomUUID(), oldPid: process.pid, newSid: n.sid, newPid: 7, newPane: n.pane, step: 'prove', contAt: clock.now() - 1000, at: clock.now() }));
  os.uptime = () => 60; clock.add(10 * 60e3); try { await W.tick(); } finally { os.uptime = up; }
  ck('C6 after a reboot the process ids of the journal say nothing: the old one that is not there is gone, the new one stays, one alert', all(W, 'Boot').join() === 'new' && W.alerts.length === 1 && !(W.T.cfg().bothKept || {}).Boot, [all(W, 'Boot'), titles(W)]);
});
test('B8', async () => {
  const [W, s] = prot('Awake'); W.onEvent = e => { if (e === 'remap') { work(s, true); later(50 * 60e3, () => work(s, false)); } };
  await W.tick(); const two = all(W, 'Awake').length, said = titles(W).filter(t => /the old Awake is still at work/.test(t)).length; await W.tick(60);
  ck('B8 the old one is at work again when the new one has proved itself: not closed, one alert says so at once, closed when it is idle', two === 2 && said === 1 && titles(W).filter(t => /still at work/.test(t)).length === 1 && all(W, 'Awake').join() === 'new' && !W.violations.length, [two, titles(W), all(W, 'Awake'), W.violations]);
});
test('B9', async () => {
  const bad = []; let n = 0;
  for (const first of ['new', 'old']) for (let gap = 5; gap <= 150; gap += 5) {      // both end by themselves, one after the other, at every distance
    const [W, s] = prot('Both end', { fresh: { first: 'silent' } }); let fails = 0; const end = r => later(r, () => { W.sessions = W.sessions.filter(x => x.role !== (r === 10e3 ? first : first === 'new' ? 'old' : 'new')); });
    W.R.set({ enabled: true }); W.onGo = () => { end(10e3); end(10e3 + gap * 1000); }; const r = await W.R.now(s.sid, { owner: true }); n++;
    const over = !W.sessions.length && !titles(W).some(t => /not running|waits for you|check Both end/.test(t)); if (over && !(r.ok === false && W.sessions.length)) bad.push(first + ' first, ' + gap + ' s later');
  }
  ck(`B9 both sessions end by themselves 5 to 150 s after each other (${n} orders): when none is left at the end of the refresh, an alert says so`, !bad.length, bad);
});
const loopOf = (W, s) => line(W, s.sid, [{ type: 'tool_use', name: 'ScheduleWakeup', input: { prompt: '/loop 9h check the queue', delaySeconds: 9 * 3600 } }]);
for (const [k, cut] of [['B10', false], ['B11', true]]) test(k, async () => {
  const [W, s] = prot('Loop wait'); loopOf(W, s); W.onEvent = e => { if (e === 'remap') { work(s, true); later(50 * 60e3, () => work(s, false)); } if (cut && e === 'exit:old') later(5e3, () => W.crash()); };
  await W.tick(); await W.tick(20); const early = sentTo(W, W.neu('Loop wait'), /^\/loop/), two = all(W, 'Loop wait').length; await W.tick(80);
  ck(`${k} the old one is held open after the proof: its /loop does not start in the new one meanwhile (never in both), and starts there once when the old one is closed${cut ? ', also when the app restarts in that second' : ''}`,
    two === 2 && early === 0 && sentTo(W, W.neu('Loop wait'), /^\/loop 9h/) === 1 && all(W, 'Loop wait').join() === 'new' && (W.crashes || 0) === (cut ? 1 : 0), [two, early, sentTo(W, W.neu('Loop wait'), /^\/loop/), all(W, 'Loop wait'), W.crashes, titles(W)]);
});
test('B12', async () => {
  const [W, s] = prot('Asks late'); loopOf(W, s); W.onEvent = e => { if (e === 'remap') { const n = W.neu('Asks late'); n.health = 'waiting'; n.status = 'waiting'; } };
  s.ctx = 400e3; await W.tick(); await W.tick(60); const n = W.neu('Asks late'), kept = all(W, 'Asks late').length, said = titles(W).slice(), early = sentTo(W, n, /^\/loop/); n.health = 'idle'; n.status = 'idle'; await W.tick(20);
  ck('B12 the new one stops at a question in the second after its proof: the old one stays with its /loop, one alert; after the answer it is closed and the /loop starts in the new one', kept === 2 && early === 0 && said.length === 1 && /the new Asks late asks a question/.test(said[0]) && all(W, 'Asks late').join() === 'new' && sentTo(W, n, /^\/loop 9h/) === 1, [kept, said, early, all(W, 'Asks late'), sentTo(W, n, /^\/loop/)]);
});
test('B13', async () => {
  const [W, s] = prot('Draft ask'); s.box = 'half a thought'; W.onEvent = e => { if (e === 'remap') { const n = W.neu('Draft ask'); n.health = 'waiting'; n.status = 'waiting'; } }; await W.tick(); const n = W.neu('Draft ask');
  ck('B13 the new one is at a question when the unsent text should come back: nothing is pasted into that question, the text stays in its file and the owner is told where', n && n.box === '' && titles(W).filter(t => /Draft ask unsent text not restored/.test(t)).length === 1 && W.alerts.some(a => /UNSENT-INPUT/.test(a.body)), [n && n.box, titles(W)]);
});
test('C7', async () => {
  const [W, s] = prot('Twice'); W.fresh = {}; let k = 0;
  W.onEvent = e => { if (e === 'remap' && k++ < 2) { work(s, true); later(3 * 60e3, () => work(s, false)); later(20e3, () => W.crash()); } };
  await W.tick(); await W.tick(60);
  ck('C7 two restarts while the busy old one waits to be closed: one copy in the end, the new one, nothing closed in mid-turn', all(W, 'Twice').join() === 'new' && !W.violations.length && W.crashes === 2, [all(W, 'Twice'), W.violations, W.crashes]);
});

const journalOf = (W, name, o, n, step) => { W.live.add(n.sid); n.startCmd = 'exec claude --session-id ' + n.sid;
  fs.writeFileSync(jf(W), JSON.stringify({ name, oldSid: o.sid, oldPane: o.pane, oldPid: o.pid, newSid: n.sid, newPane: n.pane, newPid: n.pid, isH: false, step, contAt: clock.now(), at: clock.now() })); };
test('C9', async () => {
  const W = mk({ protect: { Half: { quietMin: 0 } } }); W.add('Half'); W.add('Half', { role: 'new' }); W.R.set({ enabled: false }); fs.writeFileSync(jf(W), '{"name":"Half","oldSi'); await W.tick(3);
  ck('C9 a half-written journal: told once, at once (also with the automatic refresh off), kept for a look, nothing closed', titles(W).join() === 'Session refresh: look for two copies of a session' && fs.existsSync(jf(W) + '.bad') && all(W, 'Half').length === 2, [titles(W), all(W, 'Half')]);
});
test('C10', async () => {
  const W = mk({ protect: { First: { quietMin: 0 } } }), o = W.add('First'), n = W.add('First', { role: 'new' }), x = W.add('Other'); journalOf(W, 'First', o, n, 'prove');
  const r = await W.R.now(x.sid, { owner: true }); await W.tick(2);
  ck('C10 "Refresh now" of ANOTHER session in the first minute after a restart: refused, so the journal of the interrupted one is not overwritten', r.ok === false && /settled first/.test(r.err) && W.typedInto(x) === 0 && all(W, 'First').length === 1, [r, all(W, 'First')]);
});
for (const [k, step] of [['C11', 'prove'], ['C12', 'verify'], ['C13', 'close']]) test(k, async () => {
  const W = mk({ protect: { Slow: { quietMin: 0 } } }), other = W.add('Else'), o = W.add('Slow'), n = W.add('Slow', { role: 'new' }), up = os.uptime; journalOf(W, 'Slow', o, n, step); if (step === 'close') W.say(n.sid, 'Carrying on.');
  W.sessions = [other]; later(4 * 60e3, () => { o.pid = o.pid0 = 900000; W.sessions.push(o); }); later(6 * 60e3, () => { n.pid = 900001; W.sessions.push(n); });      // a reboot: the window reopens them one by one, minutes later
  W.R.set({ enabled: false }); clock.add(60e3); os.uptime = () => 30; try { await W.tick(); } finally { os.uptime = up; } await fast(W, 2);
  ck(`${k} a reboot at step "${step}", the two come back 4 and 6 minutes later: settled to one, no false "is not running"`, all(W, 'Slow').join() === (step === 'close' ? 'new' : 'old') && !W.violations.length && !titles(W).some(t => /not running|waits for you|two copies/i.test(t)), [all(W, 'Slow'), titles(W), W.violations]);
});

test('C14', async () => {
  const W = mk({ protect: { Alone: { quietMin: 0 } } }), o = W.add('Alone'), n = W.add('Alone', { role: 'new' }); journalOf(W, 'Alone', o, n, 'prove'); W.sessions = []; await W.tick(45);
  ck('C14 a restart in the proof, both have ended and no other session is open at all (an empty list): the owner is told that it is not running', titles(W).join() === 'Session refresh: Alone is not running' && !fs.existsSync(jf(W)), [titles(W), fs.existsSync(jf(W))]);
});

// ---------------- one look that misses a live session ----------------
// The session list can miss a live session once. Here every look of a refresh misses the old or the new one in turn: with a good
// first turn, a failed one, and with a restart in the proof. SWEEP=1 takes every look, the normal run every 29th and all around the closing.
test('S1', async () => {
  const bad = [], step = process.env.SWEEP ? 1 : 29; let runs = 0;
  const run = async (role, k, first, crash) => {
    clock.clear(); setProcs(); const [W, s] = prot('Sweep', { fresh: { first } }, { proveMin: 3 }), get = W.ctx.getSnap; let i = 0, at = 0; W.onEvent = e => { if (!at && /^(kill|exit):/.test(e)) at = i; };      // at: the look before the closing
    W.ctx.getSnap = () => { const g = get(); return ++i === k ? { sessions: g.sessions.filter(x => x.role !== role) } : g; };
    if (crash) W.onGo = () => { if (!W.crashes) later(20e3, () => W.crash()); };
    await W.tick(crash ? 3 : 1); const looks = i; await fast(W, 4); runs++;
    const left = all(W, 'Sweep'), want = first === 'ok' ? 'new' : 'old';
    if (W.violations.length || left.join() !== want) bad.push(`${role} missed at look ${k}, first turn ${first}${crash ? ', restart' : ''}: ${left.join('+') || 'none'} left; ${W.violations.join('; ')} ${titles(W).join('; ')}`);
    return [looks, at];
  };
  for (const first of ['ok', 'silent']) for (const crash of [false, true]) { const [n, at] = await run('nobody', 0, first, crash);
    for (const role of ['old', 'new']) for (let k = 1, from = 1 + (runs % step); k <= n; k++) if ((k - from) % step === 0 || (k >= at - 5 && k <= at + 1)) await run(role, k, first, crash); }
  ck(`S1 ${runs} refreshes, each with one look that misses a live session: always one copy in the end, the right one, nothing closed that must not be`, !bad.length, bad.slice(0, 6).concat(bad.length));
});

test('C8', async () => {
  const [W, s] = prot('Told', { fresh: { first: 'silent' } }); W.onGo = n => { work(n, true); later(10e3, () => tool(W, n.sid)); later(15e3, () => { W.crash(); later(60e3, () => { W.say(n.sid, 'API Error: 529 overloaded', { synthetic: true }); work(n, false); }); }); };
  await W.tick(); W.R.set({ enabled: false }); await W.tick(5); const id = W.spawned[0].cmd.match(/--session-id (\S+)/)[1];
  ck('C8 a restart in the proof, then the first turn ends with an error: the old one stays, and the ONE alert also names the conversation in which the new one used its tools', W.sessions.includes(s) && all(W, 'Told').length === 1 && W.alerts.length === 1 && /rolled back/.test(titles(W)[0]) && W.alerts[0].body.includes(id), [all(W, 'Told'), W.alerts]);
});

// ---------------- entries that wait ----------------
test('D1', async () => {
  const [W, s] = prot('Spread'); W.onEvent = e => { if (e === 'remap') { work(s, true); later(26 * 3600e3, () => work(s, false)); } }; await W.tick();
  const n = W.neu('Spread'); for (let i = 0; i < 24; i++) { await W.tick(3); W.hide.add(n.sid); await W.tick(1); W.hide.delete(n.sid); clock.add(55 * 60e3); }
  await fast(W, 6);
  ck('D1 the new one is missing from one look every hour for a day: never taken for gone, the old one is closed when it is idle', all(W, 'Spread').join() === 'new' && !titles(W).some(t => /check Spread/.test(t)), [all(W, 'Spread'), titles(W)]);
});
test('D2', async () => {
  const W = mk({ protect: { Pair: { quietMin: 0 } } }); W.add('Pair').ctx = 400e3; W.add('Pair').ctx = 400e3; await fast(W, 20);
  ck('D2 two open sessions with a protected name: never a third, at most one alert a day says to close one', !W.spawned.length && W.alerts.length >= 1 && W.alerts.length <= 2 && /Two sessions named Pair/.test(W.alerts[0].body), [W.spawned.length, titles(W)]);
});
test('D3', async () => {
  const [W, s] = prot('Later'), o = W.add('Slow'); W.sessions.reverse(); o.ctx = 400e3; o.noHandoff = true; later(10 * 60e3, () => work(s, true));
  await W.tick();
  ck('D3 a protected session that began to work while the refresh of another one took 30 min: nothing is typed into it', asked(W) === 1 && W.typedInto(s) === 0, [asked(W), W.typedInto(s)]);
});

// ---------------- the guard ----------------
test('E1', async () => {
  const ok = script('ok.sh', 'exit 0'), no = path.join(PR, 'gone.sh'), flag = path.join(PR, 'flag-that-comes-and-goes');
  const err = p => /settings are wrong/.test(why({ probe: p }));
  ck('E1 a busy check whose program is not there is named', err({ cmd: [no] }));
  ck('E1 a script that an interpreter runs and that is not there is named', err({ cmd: ['/usr/bin/python3', '-u', no] }) && err({ cmd: ['sh', no] }));
  ck('E1 a script without its full path is named (the app does not start in your folder)', err({ cmd: ['python3', 'busy.py'] }) && err({ cmd: ['python3', '<folder>/busy.py'] }));
  ck('E1 a file its arguments name may come and go, "-c" takes a command line: no wrong setting', !err({ cmd: [ok, flag] }) && !err({ cmd: ['sh', ok, flag] }) && !err({ cmd: ['/usr/bin/env', 'python3', '-u', ok, flag] }) && !err({ cmd: ['sh', '-c', no + ' x'] }));
  ck('E1 misspelled names are named, also inside "tasks" and "probe"; a name with _ is a comment', /unknown setting "lock"/.test(why({ lock: [] })) && /"tasks.fil"/.test(why({ tasks: { file: '~/x', optional: true, fil: 1 } })) && /"probe.ide"/.test(why({ probe: { cmd: [ok], ide: [0] } })) && why({ _why: 'x' }) === '');
  ck('E1 a number that is none is named', /"quietMin" must be a number/.test(why({ quietMin: 'ten' })));
});
test('E2', async () => {
  GUARD._clearProbeCache(); const [W] = prot('Deaf', {}, { probe: { cmd: [script('hang.sh', 'sleep 20')], timeoutMs: 500 } }); await W.tick(200);
  ck('E2 a busy check that hangs: held, and after three looks exactly one alert', !W.spawned.length && W.alerts.length === 1 && /gives no answer/.test(titles(W)[0]), titles(W));
  GUARD._clearProbeCache(); const [V] = prot('Crash', {}, { probe: { cmd: [script('crash.sh', 'echo "Traceback: no module" >&2; exit 1')] } }); await V.tick(200);
  ck('E2 a busy check that crashes is told the same way (it is not "busy")', !V.spawned.length && V.alerts.length === 1 && /no module/.test(V.alerts[0].body), titles(V));
  GUARD._clearProbeCache(); const [U] = prot('Busyy', {}, { probe: { cmd: [script('busy.sh', 'echo release running; exit 20')] } }); await U.tick(200);
  ck('E2 a busy check that says busy for hours: held, no alert', !U.spawned.length && !U.alerts.length, titles(U));
});
test('E3', async () => {
  const d = fs.mkdtempSync(P('deep-')), a = path.join(d, 'a'), b = path.join(d, 'b'); fs.mkdirSync(path.join(a, 'locks'), { recursive: true }); fs.mkdirSync(path.join(b, 'locks'), { recursive: true });
  const pat = { locks: [path.join(d, '*', 'locks', '*.lock')] }, clear = why(pat); fs.chmodSync(path.join(b, 'locks'), 0o000); const h = why(pat); fs.chmodSync(path.join(b, 'locks'), 0o755);
  ck('E3 a folder behind a wildcard cannot be read: unknown counts as busy (before: "no lock")', clear === '' && /cannot be read/.test(h), [clear, h]);
});
test('E4', async () => {
  GUARD._clearProbeCache(); const flag = P('busy.flag'), pr = { cmd: [script('f.sh', `[ -f "${flag}" ] && exit 20; exit 0`)], idle: [0] };
  const c = await GUARD.probeNow(pr), t = clock.now(); clock.add(-3600e3);
  const back = GUARD.held({ quietMin: 0, probe: pr }, { health: 'idle', status: 'idle' }, {}).length;      // the clock is set back: the answer is from the future
  const mono = performance.now, m0 = mono.call(performance); performance.now = () => m0 + 3601e3; clock.add(3600e3 + 1000); fs.writeFileSync(flag, 'x');      // an hour later the clock shows the same time again
  let again, r; try { again = GUARD.held({ quietMin: 0, probe: pr }, { health: 'idle', status: 'idle' }, {}).length; r = await GUARD.probeNow(pr); } finally { performance.now = mono; fs.unlinkSync(flag); }
  ck('E4 the clock is set back and shows the same time again an hour later: the old "clear" is never used', c === null && back === 1 && again === 1 && r !== null && clock.now() >= t, [c, back, again, r]);
});
test('E5', async () => {
  const load = (text, mode) => { const d = fs.mkdtempSync(P('mn-')); fs.copyFileSync(path.join(__dirname, '..', 'mesh-name.js'), path.join(d, 'mesh-name.js')); const f = path.join(d, 'mesh.local.json'); if (text != null) fs.writeFileSync(f, text); if (mode != null) fs.chmodSync(f, mode);
    const e = console.error; console.error = () => { }; try { return require(path.join(d, 'mesh-name.js')).settingsError; } finally { console.error = e; } };
  const got = [load('{ "name": "X" "protect": {} }'), load('["protect"]'), load('{}', 0o000), load(null), load('{ "protect": { "A": {} } }')];
  ck('E5 a settings file that does not parse, is a list or cannot be opened is an error; a missing one and a good one are not', got.slice(0, 3).every(Boolean) && got.slice(3).every(x => x === ''), got);
  const W = mk(); W.R.set({ enabled: false }); W.ctx.protect = () => { throw new Error(got[0]); }; const s = W.add('Any'); s.ctx = 400e3; await W.tick(5);
  ck('E5 it is told once, also with the automatic refresh off', W.alerts.length === 1 && /settings cannot be read/.test(titles(W)[0]), titles(W));
  W.R.set({ enabled: true }); await fast(W, 5); const r = await W.R.now(s.sid, { owner: true });
  ck('E5 every refresh is held meanwhile, also by hand', !W.spawned.length && r.held === true && W.alerts.length === 1, [W.spawned.length, r, titles(W)]);
});
test('E6', async () => {
  GUARD._clearProbeCache(); const flag = P('ui.flag'), pr = { cmd: [script('ui.sh', `[ -f "${flag}" ] && exit 20; exit 0`)], idle: [0] }, W = mk({ protect: { Butt: { quietMin: 0, probe: pr } } }), s = W.add('Butt');
  const row = () => W.R.settings().list.find(x => x.name === 'Butt'); const a = row(); fs.writeFileSync(flag, 'x'); const r = await W.R.now(s.sid, { owner: true }), b = row(); fs.unlinkSync(flag);
  ck('E6 settings window: a busy check that was not asked in the last minute does not grey out "Refresh now"', a.why === null && a.asks === true, a.why);
  ck('E6 the press asks it: busy = refused, nothing typed, and the window then shows the reason', r.ok === false && r.held && W.typedInto(s) === 0 && /says busy/.test(b.why || ''), [r, b.why]);
  work(s, true); ck('E6 every other signal still shows at once', /turn/.test(row().why || ''), row().why);
});

// ---------------- resume ----------------
const park = (W, name) => { const hd = path.join(P('handoffs'), name); fs.mkdirSync(hd, { recursive: true }); const hf = path.join(hd, 'HANDOFF.md'); fs.writeFileSync(hf, HANDOFF(name));
  return (W.T.cfg().parked[name] = { sid: crypto.randomUUID(), at: clock.now() - 2 * 864e5, handoff: hf, cwd: W.dir, session: 'mesh', title: name, model: null, idleH: 50 }); };
test('F1', async () => {
  const W = mk({ protect: { Res: { quietMin: 0 } } }); W.add('Else'); park(W, 'Res'); W.onEvent = e => { if (e === 'loaded' && !W.crashes) W.crash(); };
  await Promise.race([W.R.unpark('Res'), new Promise(r => { W._crashed = r; })]); W.restart();
  const r1 = await W.R.unpark('Res'), left = !!W.T.cfg().parked.Res;                                      // pressed before the first tick after the restart
  ck('F1 a restart in the middle of a resume, Resume pressed at once: refused, it stays parked', r1.ok === false && left && W.spawned.length === 1, [r1, left]);
  Object.assign(W.neu('Res'), { health: 'waiting', status: 'waiting' });                                       // it sits at a question (a folder to trust): that is no work
  await W.tick(2); const half = all(W, 'Res').length, r2 = await W.R.unpark('Res');
  ck('F1 a minute later the half-loaded one is closed, one alert says to press again, and Resume works', half === 0 && r2.ok === true && all(W, 'Res').length === 1 && titles(W).join() === 'Resume again: Res', [half, r2, titles(W)]);
});
test('F2', async () => {
  const W = mk({ protect: { Orig: { quietMin: 0 } } }), p = park(W, 'Orig'); W.onEvent = e => { if (e === 'loaded') W.add('Orig renamed', { sid: p.sid }); };
  const r = await W.R.unpark('Orig');
  ck('F2 the parked conversation itself comes back under another name during a resume: the resumed copy is closed', r.ok === false && W.sessions.length === 1 && W.sessions[0].sid === p.sid && !W.T.cfg().parked.Orig, [r, W.sessions.map(x => x.name)]);
});

let stuck = null; process.on('beforeExit', () => { if (stuck) { const f = stuck; stuck = null; f(); setTimeout(() => { }, 1); } });
(async () => {
  const only = process.argv[2];
  for (const [id, fn] of T) { if (only && !id.startsWith(only)) continue; clock.clear(); setProcs();
    try { await Promise.race([fn(), new Promise((_, rej) => { stuck = () => rej(new Error('stuck: a promise never settled')); })]); } catch (e) { ck(id + ' threw', false, String(e && e.stack || e).split('\n').slice(0, 3).join(' | ')); } }
  console.log(`refresh merge QA: ${pass} pass, ${fail} fail`); process.exit(fail ? 1 : 0);
})();
