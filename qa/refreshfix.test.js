// QA for the refresh fixes of 2026-12-24 (review-refresh F1-F12, orchestrator decisions 1-6), in the fake world of
// qa/refresh-harness.js: no Electron, no tmux server, no model, no network. Every test here fails on the code at tag qa-base.
// Run: node qa/refreshfix.test.js [id prefix]       e.g. node qa/refreshfix.test.js P     (P = the hand-over property test)
'use strict';
const H = require('./refresh-harness'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { execFileSync } = require('child_process');
const { makeWorld, clock, later, touch, setProcs, writeLocal, P, HANDOFF } = H;
const ROOT = path.join(__dirname, '..');
const GUARD = require(process.env.MESH_GUARD_MODULE || path.join(ROOT, 'refresh-guard.js'));
let pass = 0, fail = 0; const T = [];
const ck = (n, c, info) => { if (c) pass++; else { fail++; console.log('FAIL', n, info !== undefined ? JSON.stringify(info).slice(0, 600) : ''); } };
const test = (id, fn) => T.push([id, fn]);
const mk = o => { const W = makeWorld(o); W.R.set({ enabled: true }); return W; };
const over = s => { s.ctx = 400e3; return s; };
const asked = (W, s) => W.sent.filter(x => x.sid === s.sid && /REFRESH-HANDOFF-DONE/.test(x.text)).length;
const lines = (W, name, tag) => W.log(name).filter(l => l.includes(' ' + tag + ' ')).length;
const fast = async (W, hours) => { for (let i = 0; i < hours * 6; i++) { clock.add(9 * 60e3); await W.tick(); } };   // 10-minute steps
// probe scripts
const PR = P('probes'); fs.mkdirSync(PR, { recursive: true });
const script = (n, body) => { const f = path.join(PR, n); fs.writeFileSync(f, '#!/bin/sh\n' + body + '\n', { mode: 0o755 }); return f; };
const BUSY = script('busy.sh', 'echo \'{"state":"hard","why":["release in flight"]}\'; exit 20');
const IDLE = script('idle.sh', 'echo \'{"state":"idle"}\'; exit 0');
const HANG = script('hang.sh', 'sleep 30; exit 0');
const GARB = script('garbage.sh', 'echo "%%%garbage"; exit 3');

// ---------------- G: the busy probe and the protect settings (decision 4, F6) ----------------
test('G1 (F6) a hanging probe is killed at 5 s, never blocks the main thread, and holds the session', async () => {
  if (typeof GUARD.probeNow !== 'function') return ck('G1 the probe runs in the background (probeNow)', false);
  GUARD._clearProbeCache();
  let beats = 0; const iv = setInterval(() => beats++, 100);
  const t0 = H.real.Date.now(), r = await GUARD.probeNow({ cmd: [HANG], timeoutMs: 60000 }), ms = H.real.Date.now() - t0; clearInterval(iv);
  ck('G1 capped at 5 s although timeoutMs says 60 s (measured ' + ms + ' ms)', ms >= 4500 && ms < 6500);
  ck('G1 the main thread kept running meanwhile', beats >= 30, beats);
  ck('G1 held: did not answer', /did not answer/.test(r || ''), r);
});
test('G2 (F6) every probe failure holds; an answer is kept at most 60 s', async () => {
  if (typeof GUARD.probeNow !== 'function') return ck('G2 probeNow exists', false);
  GUARD._clearProbeCache();
  ck('G2 missing file: held', /could not run/.test(await GUARD.probeNow({ cmd: [path.join(PR, 'nope.sh')] }) || ''));
  ck('G2 non-zero exit with garbage: held', /says busy \(exit 3/.test(await GUARD.probeNow({ cmd: [GARB] }) || ''));
  ck('G2 busy exit 20: held', /exit 20/.test(await GUARD.probeNow({ cmd: [BUSY], idle: [0, 10] }) || ''));
  const pr = { cmd: [IDLE], cacheS: 600 };
  ck('G2 idle exit 0: clear', (await GUARD.probeNow(pr)) === null && GUARD.probeRead(pr) === null);
  clock.add(61e3);
  ck('G2 61 s later the answer is too old (cacheS 600 is capped at 60): held', /no answer from the last 60 s/.test(GUARD.probeRead(pr) || ''));
  ck('G2 held() with no fresh answer: held, nothing is run synchronously', GUARD.held({ pane: false, jobs: false, quietMin: 0, probe: pr }, {}, {}).some(x => x.signal === 'probe'));
});
test('G3 (F6) a protect setting of the wrong shape holds the session and names the error', async () => {
  const s = { health: 'idle', status: 'idle' }, held = p => GUARD.held({ quietMin: 0, ...p }, s, { ps: () => [] });
  const why = p => held(p).map(x => x.why).join(' | ');
  ck('G3 probe cmd as a string', /probe\.cmd/.test(why({ probe: { cmd: 'python3 busy.py' } })), why({ probe: { cmd: 'python3 busy.py' } }));
  ck('G3 probe cmd an empty list', /probe\.cmd/.test(why({ probe: { cmd: [] } })));
  ck('G3 an invalid process pattern', /not a valid regular expression/.test(why({ procs: ['release(\\.py'] })));
  ck('G3 a lock pattern whose folder does not exist', /does not exist/.test(why({ locks: [P('no-such-dir', '*.lock')] })));
  ck('G3 a task file that does not exist', /task file .* does not exist/.test(why({ tasks: { file: P('nope', 'TASKS.json') } })));
  ck('G3 an entry with no signal at all', /no signal at all/.test(why({ pane: false, jobs: false })));
  ck('G3 a correct entry with nothing going on is clear', held({ locks: [P('probes', '*.lock')], procs: ['release\\.py'] }).length === 0);
});
test('G4 (decision 4) a protected session with a broken setting: held, one alert that names it, nothing typed', async () => {
  const W = mk({ protect: { Broken: { quietMin: 0, probe: { cmd: 'python3 /x/busy.py' } } } }), s = over(W.add('Broken'));
  await fast(W, 3);
  ck('G4 nothing typed into it', W.typedInto(s) === 0 && W.spawned.length === 0);
  ck('G4 exactly one alert through the app path, naming the setting', W.alerts.length === 1 && /probe\.cmd/.test(W.alerts[0].body), W.alerts);
});

// ---------------- H: a protected session whose probe says busy is held on every trigger (sandbox case b, as a unit test) ----------------
test('H1 probe busy: held on the context, usage, nightly, request, Refresh now, rehearse, park, compact triggers and across a restart', async () => {
  GUARD._clearProbeCache();
  writeLocal({ compactFallback: { enabled: true, minGapMin: 1 } });
  const W = mk({ protect: { Guarded: { quietMin: 0, probe: { cmd: [BUSY], idle: [0, 10] }, park: true, compact: true } } });
  const s = over(W.add('Guarded')); s.lastUseAt = clock.now() - 20 * 60e3;
  await W.tick(5);                                                         // context trigger + compact fallback
  W.request('Guarded'); await fast(W, 1);                                  // request file
  s.ctx = 100e3; s.todayTok = 900e6; W.T.cfg().tok.Guarded = { '2000-01-01': 1e6, '2000-01-02': 1e6, '2000-01-03': 1e6 }; await fast(W, 1);   // usage trigger
  clock.at('04:05'); s.lastUseAt = clock.now() - 3600e3; await W.tick(30);   // nightly
  const r1 = await W.R.now(s.sid, { owner: true }), r2 = await W.R.rehearse(s.sid);
  s.lastUseAt = clock.now() - 50 * 3600e3; await fast(W, 7);               // idle park (park: true)
  W.crash(); await W.tick(3);                                              // the app restarts in the middle
  ck('H1 nothing typed into it, no new session, no /compact', W.typedInto(s) === 0 && W.spawned.length === 0 && !W.events.some(e => /^compact/.test(e)), W.sent.map(x => x.text.slice(0, 40)));
  ck('H1 Refresh now and rehearse refused with the probe as reason', r1.ok === false && r2.ok === false && /busy check/.test(r1.err) && /busy check/.test(r2.err), [r1, r2]);
  ck('H1 held lines in the log', lines(W, 'Guarded', 'HOLD') >= 1);
  writeLocal();
});

// ---------------- U: unprotected sessions are handed over exactly as before protected sessions (commit db42a75, decision 1) ----------------
test('U1 (decision 1) unprotected session: the same typed lines, order, close and loop timing as the code before it (commit db42a75)', async () => {
  let base; try { base = require('./refreshfix-base')(); } catch (e) { return ck('U1 a copy of the earlier code (git show)', false, e.message); }
  const TMP = path.join(__dirname, '.tmp'); fs.mkdirSync(TMP, { recursive: true });   // outside /tmp and /var: the old code refuses handoffs there
  for (const sc of ['plain', 'loop', 'jobs', 'wrong']) {
    const run = env => JSON.parse(execFileSync(process.execPath, [path.join(__dirname, 'refreshfix-unprot.js'), sc], { env: { ...process.env, TMPDIR: TMP, ...env }, stdio: ['ignore', 'pipe', 'ignore'] }).toString());
    const now = run({}), then = run({ MESH_REFRESH_MODULE: base });
    for (const k of ['typed', 'events', 'times', 'loopAt', 'killed', 'end']) ck(`U1 ${sc}: ${k} unchanged`, JSON.stringify(now[k]) === JSON.stringify(then[k]), { now: now[k], then: then[k] });
    if (sc === 'plain') ck('U1 plain: the run really swapped (old closed at the go-ahead, new live)', now.end.join() === 'new' && now.times.includes('exit:old@0s'), now);
    if (sc === 'loop') ck('U1 loop: re-armed 90 s after the go-ahead, before the old one closed (as before)', now.loopAt === '90s', now);
  }
});

// ---------------- P: the hand-over invariant as a property over scripted event orders (decision 3) ----------------
// Protected session "Prot". One disruption at one point of the run, alone or followed 20 s later by an app restart.
// Checked at every close Mesh makes (harness W.killCheck): Mesh never closes the last live session of the name; a new
// session that was told it is live is closed only when the old one is alive, idle and the same process, and never in the
// middle of its turn; /exit is never typed into a busy session. At the end: at least one session alive (unless one ended
// by itself), and no alert title twice.
const POINTS = [['handoff', 0], ['loaded', 0], ['verify', 0], ['go', 0], ['go', 30e3], ['go', 95e3], ['remap', 0]];
const DISRUPT = ['none', 'oldDies', 'newDies', 'newError', 'newSilent', 'oldWakesShort', 'oldWakesLong', 'oldPid', 'guardBusy', 'restart'];
async function scenario(point, d, withRestart) {
  const ld = fs.mkdtempSync(P('lk-')), lock = path.join(ld, 'job.lock');
  const W = mk({ protect: { Prot: { quietMin: 0, locks: [path.join(ld, '*.lock')] } } }); W.killCheck = true;
  const s = over(W.add('Prot'));
  const old = () => W.sessions.find(x => x.name === 'Prot' && x.role === 'old'), neu = () => W.sessions.find(x => x.name === 'Prot' && x.role === 'new');
  const act = {
    none() { },
    oldDies() { const o = old(); if (o) { W.sessions = W.sessions.filter(x => x !== o); W.events.push('die:old'); } },
    newDies() { const n = neu(); if (n) { W.sessions = W.sessions.filter(x => x !== n); W.events.push('die:new'); } },
    newError() { const n = neu(); if (!n) W.fresh.first = 'error'; else if (!W.live.has(n.sid)) n.first = 'error'; else { W.say(n.sid, 'API Error: 529 overloaded', { synthetic: true }); n.health = 'idle'; } },
    newSilent() { const n = neu(); if (!n) W.fresh.first = 'silent'; else if (!W.live.has(n.sid)) n.first = 'silent'; },
    oldWakesShort() { const o = old(); if (!o) return; o.health = 'working'; W.say(o.sid, 'reminder: checked the queue'); later(60e3, () => { o.health = 'idle'; }); },
    oldWakesLong() { const o = old(); if (!o) return; o.health = 'working'; W.say(o.sid, 'reminder: long job'); later(25 * 60e3, () => { o.health = 'idle'; }); },
    oldPid() { const o = old(); if (o) o.pid += 77; },
    guardBusy() { fs.writeFileSync(lock, 'x'); later(2 * 3600e3, () => { try { fs.unlinkSync(lock); } catch { } }); },
    restart() { W.crash(); },
  };
  let fired = false;
  W.onEvent = e => { if (fired || e !== point[0]) return; fired = true; later(point[1] || 1, () => { W.events.push('X:' + d); act[d](); if (withRestart && d !== 'restart') later(20e3, () => W.crash()); }); };
  await W.tick(); await fast(W, 6);
  const alive = W.sessions.filter(x => x.name === 'Prot');
  const titles = W.alerts.map(a => a.title), dupes = titles.filter((t, i) => titles.indexOf(t) !== i);
  const tag = `${point[0]}${point[1] ? '+' + point[1] / 1000 + 's' : ''} ${d}${withRestart ? '+restart' : ''}`;
  return { tag, W, ok: !W.violations.length && (alive.length >= 1 || W.events.includes('die:new') || W.events.includes('die:old')) && !dupes.length,
    why: { v: W.violations, alive: alive.map(x => x.role), dupes, ev: W.events.filter(e => !/^(send|reply):/.test(e)).slice(-30) } };
}
test('P1 (decision 3) no event order makes Mesh close both, close a live-told new session unsafely, or type /exit into a busy one', async () => {
  let n = 0, bad = [];
  for (const pt of POINTS) for (const d of DISRUPT) for (const rs of [false, true]) {
    if (rs && d === 'restart') continue;
    const r = await scenario(pt, d, rs); n++; if (!r.ok) bad.push([r.tag, r.why]);
  }
  ck(`P1 all ${n} event orders keep the invariant`, bad.length === 0, bad.slice(0, 3));
  console.log(`P1: ${n} event orders run, ${bad.length} broke the invariant`);
});

// ---------------- F: one test per review finding ----------------
test('F1 the old session ends during the proof and the new one fails its first turn: the new one stays (never both gone)', async () => {
  const W = mk({ protect: { Solo: { quietMin: 0 } }, fresh: { first: 'error' } }); W.killCheck = true; const s = over(W.add('Solo'));
  W.onGo = () => later(10e3, () => { W.sessions = W.sessions.filter(x => x !== s); W.events.push('die:old'); });
  await W.tick();
  const n = W.neu('Solo');
  ck('F1 the new session is alive and was not killed', !!n && !W.events.includes('kill:new'), W.events.slice(-12));
  ck('F1 the swap is recorded (it is the session now)', n && (W.T.cfg().last.Solo || {}).to === n.sid && W.remaps.length === 1);
  ck('F1 one alert through the app path says to check it', W.alerts.length === 1 && /check Solo/.test(W.alerts[0].title), W.alerts);
  ck('F1 no invariant broken', !W.violations.length, W.violations);
});
test('F3 the guard is re-checked on the session as it is NOW (a new snapshot object), just before the hand-over', async () => {
  const W = mk({ protect: { Fresh3: { quietMin: 0 } } }), s = over(W.add('Fresh3'));
  W.onEvent = e => { if (e === 'verify') { const i = W.sessions.findIndex(x => x.sid === s.sid); if (i >= 0) W.sessions[i] = { ...W.sessions[i], subagents: 2 }; } };   // the next poll: a new object, sub-agents running
  await W.tick();
  ck('F3 no go-ahead was sent', !W.sent.some(x => /^Verified\./.test(x.text)));
  ck('F3 held at the hand-over, logged with the reason', W.log('Fresh3').some(l => /HOLD/.test(l) && /sub-agents/.test(l) && /just before the hand-over/.test(l)), W.log('Fresh3').slice(-4));
  ck('F3 the old session is kept, the new one closed', W.sessions.some(x => x.sid === s.sid) && !W.neu('Fresh3'));
});
test('F4 a guard that trips just before every hand-over: 3 attempts, then stop with one alert; no handoff request while held', async () => {
  const ld = fs.mkdtempSync(P('lk4-')), lock = path.join(ld, 'a.lock');
  const W = mk({ protect: { Flappy: { quietMin: 0, locks: [path.join(ld, '*.lock')] } } }), s = over(W.add('Flappy'));
  W.onEvent = e => { if (e === 'loaded') { fs.writeFileSync(lock, 'x'); later(40 * 60e3, () => { try { fs.unlinkSync(lock); } catch { } }); } };
  const asks = []; const send0 = W.ctx.sendToSession;
  W.ctx.sendToSession = async (sid, text) => { if (/REFRESH-HANDOFF-DONE/.test(text)) asks.push(fs.existsSync(lock)); return send0(sid, text); };
  await fast(W, 10);
  ck('F4 three handoffs asked in ten hours, not twenty', asked(W, s) === 3, asked(W, s));
  ck('F4 stopped once, one alert (the stop)', lines(W, 'Flappy', 'STOP') === 1 && W.alerts.length === 1 && /stopped/i.test(W.alerts[0].title), W.alerts.map(a => a.title));
  ck('F4 never asked for a handoff while the lock was there', asks.every(x => x === false), asks);
});
test('F5 compact allowed ("compact": true) but the guard holds: no /compact', async () => {
  writeLocal({ compactFallback: { enabled: true, minGapMin: 1 } });
  const ld = fs.mkdtempSync(P('lk5-')); fs.writeFileSync(path.join(ld, 'x.lock'), 'x');
  const W = mk({ protect: { Compy: { quietMin: 0, compact: true, locks: [path.join(ld, '*.lock')] } } }), s = over(W.add('Compy')); s.lastUseAt = clock.now() - 30 * 60e3;
  await W.tick(10);
  ck('F5 nothing typed, no /compact', W.typedInto(s) === 0 && !W.events.some(e => /^compact/.test(e)));
  writeLocal();
});
test('F7 an app restart in the middle of a recovery that is proving: the journal is still there and the second start settles it', async () => {
  const W = mk({ protect: { Jour: { quietMin: 0 } } }); W.killCheck = true;
  const old = W.add('Jour'), neu = W.add('Jour', { role: 'new' }); neu.startCmd = 'exec claude --session-id ' + neu.sid; W.live.add(neu.sid);
  fs.writeFileSync(path.join(W.userData, 'refresh-journal.json'), JSON.stringify({ name: 'Jour', oldSid: old.sid, oldPane: old.pane, oldPid: old.pid, isH: false, step: 'prove', contAt: clock.now(), newSid: neu.sid, newPane: neu.pane, at: clock.now() }));
  later(5 * 60e3, () => W.crash()); later(9 * 60e3, () => W.say(neu.sid, 'Carrying on: the queue is next.'));
  await W.tick(30);
  // the line "interrupted at" is written once a recovery has decided: the copy that crashed in its proof never got there
  ck('F7 the second start settled it (the first one crashed in its proof)', W.crashes === 1 && W.log('Jour').filter(l => /RECOV/.test(l) && /interrupted/.test(l)).length === 1, W.log('Jour'));
  ck('F7 settled: the new one stays, the old one closed, one session left', W.sessions.filter(x => x.name === 'Jour').map(x => x.role).join() === 'new', W.sessions.filter(x => x.name === 'Jour').map(x => x.role));
  ck('F7 journal gone afterwards', !fs.existsSync(path.join(W.userData, 'refresh-journal.json')));
  ck('F7 no invariant broken', !W.violations.length, W.violations);
});
test('F8 resume of a parked protected session fails again and again: 3 tries, then refused with one alert', async () => {
  const W = mk({ protect: { Dozer: { quietMin: 0, park: true } } }); W.fresh = { wrong: true };
  const hd = path.join(P('handoffs'), 'Dozer'); fs.mkdirSync(hd, { recursive: true }); const hf = path.join(hd, 'HANDOFF.md'); fs.writeFileSync(hf, HANDOFF('Dozer'));
  W.T.cfg().parked.Dozer = { sid: crypto.randomUUID(), at: clock.now(), handoff: hf, cwd: W.dir, session: 'mesh', title: 'Dozer', model: null, idleH: 50 };
  const rs = []; for (let i = 0; i < 5; i++) rs.push(await W.R.unpark('Dozer'));
  ck('F8 three sessions started, not five', W.spawned.length === 3, W.spawned.length);
  ck('F8 tries 4 and 5 refused, saying why', rs.slice(3).every(r => r.ok === false && /stopped after 3/.test(r.err)), rs.slice(3));
  ck('F8 one alert through the app path (the stop)', W.alerts.length === 1 && /Resume stopped/.test(W.alerts[0].title), W.alerts.map(a => a.title));
  ck('F8 still parked', !!W.T.cfg().parked.Dozer);
  W.R.set({ clearStuck: 'Dozer' }); W.fresh = {}; const r6 = await W.R.unpark('Dozer');
  ck('F8 cleared by hand: resumed', r6.ok === true && !W.T.cfg().parked.Dozer, r6);
});
test('F9 the old session gets busy right after the proof: /exit only once it is idle again, by its live pane', async () => {
  const W = mk({ protect: { Late: { quietMin: 0 } } }); W.killCheck = true; const s = over(W.add('Late'));
  W.onEvent = e => { if (e === 'remap') { s.health = 'working'; later(3 * 60e3, () => { s.health = 'idle'; }); } };
  await W.tick(); await W.tick(10);
  ck('F9 no /exit into a busy session', !W.violations.length, W.violations);
  ck('F9 the old one was closed in the end, the new one is live', !W.old('Late') && !!W.neu('Late'));
});
test('F10 a stop and a warning of a protected session go through the app alert path (digest command), never only to the file', async () => {
  const W = mk({ protect: { Loud: { quietMin: 0, alert: 'file' } } }); W.neverAppears = true; over(W.add('Loud'));
  await fast(W, 4);
  ck('F10 one app alert (the stop) even with alert "file"', W.alerts.length === 1 && /stopped/i.test(W.alerts[0].title), W.alerts);
  ck('F10 the failures before it are in the file', W.fileAlerts('Loud').filter(a => a.kind === 'fail').length === 2);
});
test('F11 restore model: set or fallback model if any, else the transcript\'s last model (a model picked by hand survives)', async () => {
  const LF = require(path.join(ROOT, 'launch-flags.js'));
  if (typeof LF.restoreModel !== 'function') return ck('F11 launch-flags.restoreModel exists', false);
  const tf = P('tr-f11.jsonl'); fs.writeFileSync(tf, [{ message: { model: 'claude-opus-5-5' } }, { message: { model: 'claude-sonnet-5-5' } }].map(x => JSON.stringify(x)).join('\n') + '\n');
  ck('F11 nothing set: the transcript\'s last model', LF.restoreModel({ model: null }, tf) === 'claude-sonnet-5-5');
  ck('F11 a set (or fallback) model wins', LF.restoreModel({ model: 'opus' }, tf) === 'opus');
  ck('F11 no transcript: no --model', LF.restoreModel({ model: null }, P('none.jsonl')) === null);
  const uf = P('ud-f11.json'), lf = P('local-f11.json');
  fs.writeFileSync(lf, JSON.stringify({ model: { A: 'haiku' }, launchArgs: { A: '--effort high' } })); fs.writeFileSync(uf, JSON.stringify({ model: { A: 'sonnet' } }));
  ck('F11 before the refresh module is up, the app\'s own model setting is read too', JSON.stringify(LF.fromFile(lf, 'A', uf)) === JSON.stringify({ model: 'sonnet', args: '--effort high' }));
  const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  ck('F11 main.js restore uses restoreModel with the resumed id', /--resume\\s\+\(\[\\w-\]\{8,\}\)/.test(main) && /LF\.restoreModel\(lf, core\.findTranscript\(rsid\)\)/.test(main));
});
test('F12 the phone API passes the owner override only for the other Mac\'s window click (X-Mesh-Peer), never from a plain request', async () => {
  const ps = fs.readFileSync(path.join(ROOT, 'phone-server.js'), 'utf8'), pr = fs.readFileSync(path.join(ROOT, 'peer.js'), 'utf8');
  ck('F12 phone-server requires the peer header for owner', /owner: b\.owner === true && req\.headers\['x-mesh-peer'\] === 'window'/.test(ps));
  ck('F12 peer.js sets the header only when the forwarded body carries owner: true', /body && body\.owner === true \? \{ 'X-Mesh-Peer': 'window' \}/.test(pr));
  ck('F12 the phone page has no refresh call that could pass owner', !fs.readdirSync(path.join(ROOT, 'phone')).some(f => /\.(js|html)$/.test(f) && /api\/refresh/.test(fs.readFileSync(path.join(ROOT, 'phone', f), 'utf8'))));
});

(async () => {
  const only = process.argv[2];
  for (const [id, fn] of T) { if (only && !id.startsWith(only)) continue; clock.clear(); setProcs(); try { await fn(); } catch (e) { fail++; console.log('FAIL', id, 'threw:', e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e); } }
  console.log(`refreshfix QA: ${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
})();
