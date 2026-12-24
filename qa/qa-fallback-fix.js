// QA for the 2026-12-24 model-fallback fixes: fake ctx only, a fake `claude` command, no app, no session, no network.
// Run: node qa/qa-fallback-fix.js [probe|stale|retry|limit|flood|log|screen]      (no argument: all groups)
// MESH_SRC=<folder> tests another copy of the source (the old code must fail every group).
const fs = require('fs'), os = require('os'), path = require('path');
const SRC = process.env.MESH_SRC || path.join(__dirname, '..');
process.env.MESH_FALLBACK_SCALE = '0.001';        // 2 min = 120 ms, 10 min = 600 ms, 1 h = 3.6 s
process.env.MESH_QA = '1';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-'));
process.env.HOME = path.join(TMP, 'home'); fs.mkdirSync(process.env.HOME);                 // ~/.claude/settings.json is read: keep off the real one
process.env.MESH_FALLBACK_STATUS = path.join(TMP, 'no-status.json');                       // no status page, no network
const bin = (name, body) => { const p = path.join(TMP, name); fs.writeFileSync(p, '#!/bin/sh\n' + body + '\n', { mode: 0o755 }); return p; };
const BIN_OK = bin('claude-ok', 'echo OK'), BIN_DOWN = bin('claude-down', 'echo "API Error: 529 Overloaded" >&2; exit 1');
const create = require(path.join(SRC, 'model-fallback.js'));
const only = process.argv[2];
let pass = 0, fail = 0; const ck = (n, c) => { c ? pass++ : (fail++, console.log('FAIL', n)); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const run = async (fb, ms, gap = 25) => { const end = Date.now() + ms; while (Date.now() < end) { await fb.tick(); await sleep(gap); } };
const until = async (fb, cond, ms = 5000, gap = 25) => { const end = Date.now() + ms; while (Date.now() < end && !cond()) { await fb.tick(); await sleep(gap); } return cond(); };
const DAY = 24 * 3600e3, H = 3.6e3;               // H: one scaled hour in ms
const sess = (name, model, extra) => ({ sid: name + '-sid', name, model, status: 'idle', health: 'idle', errors5m: 0, lastError: '', ...extra });
const lim = (fable, all, resetsAt = Date.now() + 3600e3) => [{ label: 'All models', kind: 'weekly_all', used: all, resetsAt }, { label: 'Fable', kind: 'weekly_scoped', used: fable, resetsAt }];
const LF = { limitFallback: { Alpha: { from: 'claude-fable-5-2', to: 'claude-opus-5-6' } } };
const active = (at, name = 'Alpha') => ({ active: { [name + '-sid']: { name, from: 'claude-opus-5-5', to: 'sonnet', at, reason: 'Opus errors for 5 min: API Error: 529 Overloaded' } }, startedAt: at, alerted: true, okSince: 0, lastProbe: 0, incident: null, statusAt: 0, ended: [] });
// The fake app. block[sid]: what is on that session's screen (ready says no; sendToSession refuses, as the app's does).
// refuse[sid]: the screen looks ready but the session does not take the text.
const mk = (conf = {}, o = {}) => {
  const dir = fs.mkdtempSync(path.join(TMP, 'ud-')); const sent = [], logs = [], alerts = [], calls = { send: 0, ready: 0 };
  const w = { sessions: [], limits: [], block: {}, refuse: {}, unseen: false };
  if (o.state) fs.writeFileSync(path.join(dir, 'model-fallback.json'), JSON.stringify(o.state));
  const ctx = { userData: dir, getSnap: () => ({ sessions: w.sessions }),
    sendToSession: async (sid, t) => { calls.send++; const why = w.block[sid] || w.refuse[sid]; if (why) return { ok: false, err: why }; sent.push([sid, t]); return { ok: true }; },
    ready: async sid => { calls.ready++; return w.block[sid] ? { ok: false, why: w.block[sid] } : w.unseen ? { ok: true, unseen: true } : { ok: true }; },
    alert: (t, b) => alerts.push(t + ' | ' + b), log: l => logs.push(l), claudeBin: o.claudeBin || (async () => BIN_OK),   // a Promise, as in the app
    getLimits: async () => ({ limits: w.limits, at: Date.now() }), configuredModel: async () => 'claude-fable-5-2 (the default for new sessions)', conf };
  return { fb: create(ctx), w, sent, logs, alerts, calls, ctx, dir };
};

const groups = {
  // 1. the probe: the claude path comes as a Promise; a probe that cannot run is a "no", never a crash
  async probe() {
    delete process.env.MESH_FALLBACK_PROBE;                                      // the real probe path (the QA hook hid the bug)
    let t = mk({}, { state: active(Date.now() - 50) }); t.w.sessions = [sess('Alpha', 'claude-sonnet-5-6')];
    await until(t.fb, () => t.sent.length > 0, 6000);
    ck('probe: no tick error with a Promise path', !t.logs.some(l => /error/i.test(l)));
    ck('probe: back to Opus after it answered for 10 min', t.sent.length === 1 && t.sent[0][0] === 'Alpha-sid' && t.sent[0][1] === '/model opus');
    ck('probe: entry closed, OFF alert', !Object.keys(t.fb.state().active).length && t.alerts.length === 1 && /Model fallback OFF/.test(t.alerts[0]));
    for (const [label, claudeBin] of [['Opus still down', async () => BIN_DOWN], ['path lookup rejects', async () => { throw new Error('no login shell'); }], ['no path', async () => undefined], ['not a program', async () => path.join(TMP, 'missing')]]) {
      t = mk({}, { state: active(Date.now() - 50), claudeBin }); t.w.sessions = [sess('Alpha', 'claude-sonnet-5-6')];
      await run(t.fb, 900);
      ck(`probe (${label}): a "no", not a crash`, !t.logs.some(l => /FALLBACK error/.test(l)) && t.sent.length === 0 && !!t.fb.state().active['Alpha-sid']);
      ck(`probe (${label}): said once why`, t.logs.filter(l => /FALLBACK probe: Opus is not working yet/.test(l)).length === 1 && t.logs.length === 1);
    }
  },
  // 2. an entry far older than an outage is closed: nothing typed, one line, one alert with the configured model
  async stale() {
    process.env.MESH_FALLBACK_PROBE = 'true';                                    // Opus answers: the old code types /model opus after 10 min
    const old = Date.now() - 17 * DAY;
    let t = mk({}, { state: active(old) }); t.w.sessions = [sess('Alpha', 'claude-sonnet-5-6')];
    ck('stale: a refresh no longer starts on the fallback model', t.fb.modelFor('Alpha') === null);
    await run(t.fb, 1200);
    ck('stale: nothing typed, nothing sent to the session', t.calls.send === 0 && t.sent.length === 0);
    ck('stale: one alert: session, fallback model, model before, configured model', t.alerts.length === 1 && /Alpha/.test(t.alerts[0]) && /may still be on sonnet/.test(t.alerts[0]) && /claude-opus-5-5/.test(t.alerts[0]) && /configured model: claude-fable-5-2 \(the default for new sessions\)/.test(t.alerts[0]));
    ck('stale: one log line', t.logs.length === 1 && /Alpha: old entry closed, nothing typed/.test(t.logs[0]));
    ck('stale: state cleared and saved', !Object.keys(t.fb.state().active).length && !t.fb.state().startedAt && !Object.keys(JSON.parse(fs.readFileSync(path.join(t.dir, 'model-fallback.json'), 'utf8')).active).length);
    const again = create(t.ctx); await run(again, 300); ck('stale: a restart says nothing more', t.alerts.length === 1 && t.logs.length === 1 && t.sent.length === 0);
    // the limit: 12 h. 10 h old is still acted on, 13 h old is not
    t = mk({}, { state: active(Date.now() - 10 * H) }); t.w.sessions = [sess('Alpha', 'claude-sonnet-5-6')];
    ck('stale: 10 h old is switched back as usual', await until(t.fb, () => t.sent.length === 1, 6000) && t.sent[0][1] === '/model opus' && t.fb.modelFor('Alpha') === null);
    t = mk({}, { state: active(Date.now() - 13 * H) }); t.w.sessions = [sess('Alpha', 'claude-sonnet-5-6')]; await run(t.fb, 900);
    ck('stale: 13 h old is closed, nothing typed', t.sent.length === 0 && t.alerts.length === 1 && /an old fallback was closed/.test(t.alerts[0]));
    // a limit fallback 12 h past its reset, and a session that is gone
    t = mk(LF, { state: { limit: { Alpha: { sid: 'Alpha-sid', from: 'claude-fable-5-2', to: 'claude-opus-5-6', at: old, resetsAt: old + 3 * DAY, label: 'Fable' } } } });
    t.w.sessions = [sess('Alpha', 'claude-opus-5-6')]; t.w.limits = lim(5, 20); await run(t.fb, 400);
    ck('stale (limit): closed, nothing typed, one alert', t.sent.length === 0 && t.alerts.length === 1 && /may still be on claude-opus-5-6/.test(t.alerts[0]) && !t.fb.state().limit.Alpha && t.fb.modelFor('Alpha') === null);
    t = mk({}, { state: active(old, 'Gone') }); await run(t.fb, 300);
    ck('stale: a session that is not running is named as such', t.alerts.length === 1 && /Gone/.test(t.alerts[0]) && /not running now/.test(t.alerts[0]) && t.sent.length === 0);
  },
  // 3. a refused switch: 3 tries, then stop, explain, alert once; the count starts again when the cause changes
  async retry() {
    process.env.MESH_FALLBACK_PROBE = 'true';
    let t = mk({}, { state: active(Date.now() - 100) }); t.w.sessions = [sess('Alpha', 'claude-sonnet-5-6')]; t.w.block['Alpha-sid'] = 'unsent text in its input box';
    await run(t.fb, 2200);
    ck('back: nothing typed into a box with text', t.sent.length === 0);
    ck('back: at most 3 tries reach the session', t.calls.send <= 3);
    ck('back: one alert that explains', t.alerts.length === 1 && /Alpha is not back on opus/.test(t.alerts[0]) && /unsent text in its input box/.test(t.alerts[0]) && /stays on sonnet/.test(t.alerts[0]));
    ck('back: two log lines, first failure and stop', t.logs.length === 2 && /not switched back yet \(unsent text/.test(t.logs[0]) && /stopped after 3 tries/.test(t.logs[1]));
    const looks = t.calls.ready; await run(t.fb, 600);
    ck('back: stopped means one look per 2 min and no line', t.calls.ready - looks <= 7 && t.logs.length === 2 && t.alerts.length === 1);
    const fb2 = create(t.ctx); await run(fb2, 500); ck('back: a restart does not start over', t.alerts.length === 1 && t.logs.length === 2);
    t.w.block['Alpha-sid'] = 'it is waiting for you to pick an option'; await run(fb2, 900);
    ck('back: another cause is counted from 1 and explained once', t.alerts.length === 2 && /pick an option/.test(t.alerts[1]) && t.logs.length === 4);
    t.w.block['Alpha-sid'] = 'unsent text in its input box'; await run(fb2, 900);
    ck('back: a cause already explained is not alerted again', t.alerts.length === 2 && t.sent.length === 0);
    delete t.w.block['Alpha-sid'];
    ck('back: cause gone: switched by itself, once', await until(fb2, () => t.sent.length > 0, 3000) && t.sent.length === 1 && t.sent[0][1] === '/model opus');
    await run(fb2, 200); ck('back: state clean after it', !Object.keys(fb2.state().active).length && !Object.keys(fb2.state().tries).length && t.sent.length === 1);
    // to the fallback
    t = mk(); t.w.sessions = [sess('Beta', 'claude-opus-5-5', { errors5m: 3, lastError: 'API Error: 529 overloaded', health: 'error' })]; t.w.block['Beta-sid'] = 'unsent text in its input box';
    await run(t.fb, 1500);
    ck('to: at most 3 tries, nothing typed', t.calls.send <= 3 && t.sent.length === 0 && !t.fb.state().active['Beta-sid']);
    ck('to: one alert that explains', t.alerts.length === 1 && /Beta was not moved to sonnet/.test(t.alerts[0]) && /unsent text/.test(t.alerts[0]));
    delete t.w.block['Beta-sid'];
    ck('to: cause gone: switched', await until(t.fb, () => t.sent.length > 0, 3000) && t.sent[0][1] === '/model sonnet' && !!t.fb.state().active['Beta-sid']);
    // the session refuses although its screen looked ready
    t = mk(); t.w.sessions = [sess('Beta', 'claude-opus-5-5', { errors5m: 3, lastError: 'API Error: 529 overloaded', health: 'error' })]; t.w.refuse['Beta-sid'] = 'pasted, but the session did not take it';
    await run(t.fb, 1500);
    ck('to: a session that refuses gets 3 tries, not more', t.calls.send === 3 && t.alerts.length === 1 && /did not take it/.test(t.alerts[0]));
  },
  // 4. the limit fallback: same 3 tries; strict about the screen; the model field lags a switch
  async limit() {
    let t = mk(LF); t.w.sessions = [sess('Alpha', 'claude-fable-5-2')]; t.w.limits = lim(100, 40);
    t.w.block['Alpha-sid'] = 'no input box on its screen (a question, a menu or another screen is up)';
    await run(t.fb, 1200);
    ck('limit: a screen that is not the input box is never typed into', t.calls.send === 0 && t.sent.length === 0 && !t.fb.state().limit.Alpha);
    ck('limit: one alert, says what it costs', t.alerts.length === 1 && /Alpha was not moved to claude-opus-5-6/.test(t.alerts[0]) && /cannot work on claude-fable-5-2 until it is moved/.test(t.alerts[0]));
    ck('limit: two log lines', t.logs.length === 2);
    delete t.w.block['Alpha-sid'];
    ck('limit: screen clear: switched', await until(t.fb, () => t.sent.length > 0, 3000) && t.sent[0][1] === '/model claude-opus-5-6' && !!t.fb.state().limit.Alpha);
    t = mk(LF); t.w.sessions = [sess('Alpha', 'claude-fable-5-2')]; t.w.limits = lim(100, 40); t.w.refuse['Alpha-sid'] = 'its input box already has unsent text';
    await run(t.fb, 1200);
    ck('limit: a session that refuses gets 3 tries, not more', t.calls.send === 3 && t.alerts.length === 1);
    t = mk(LF); t.w.sessions = [sess('Alpha', 'claude-fable-5-2')]; t.w.limits = lim(100, 40); t.w.unseen = true; await run(t.fb, 300);
    ck('limit: a screen that cannot be read is never typed into', t.calls.send === 0);
    t = mk(LF); t.w.sessions = [sess('Alpha', 'claude-fable-5-2', { status: 'busy', health: 'error', errors5m: 1 })]; t.w.limits = lim(100, 40); await run(t.fb, 300);
    ck('limit: mid-turn (busy, shown as error) waits, no count', t.calls.send === 0 && t.logs.length === 0 && t.alerts.length === 0);
    t = mk({ limitFallback: { Alpha: { from: 'claude-fable-5-2', to: 'opus; rm -rf x' } } }); t.w.sessions = [sess('Alpha', 'claude-fable-5-2')]; t.w.limits = lim(100, 40); await run(t.fb, 600);
    ck('limit: only a model name is ever typed', t.calls.send === 0 && t.alerts.length === 1 && /not a model name/.test(t.alerts[0]));
    // the lag: the session has not answered since the switch, so its model field still shows the old model
    t = mk(LF); t.w.sessions = [sess('Alpha', 'claude-fable-5-2', { modelAt: Date.now() - 5000 })]; t.w.limits = lim(100, 40, Date.now() + 700);
    await t.fb.tick(); ck('lag: switched', t.sent.length === 1 && t.sent[0][1] === '/model claude-opus-5-6');
    await run(t.fb, 500);                                                         // the old grace was 3 min (180 ms here)
    ck('lag: /model is not typed again while the session has not answered', t.sent.length === 1 && !!t.fb.state().limit.Alpha && t.fb.modelFor('Alpha') === 'claude-opus-5-6');
    t.w.limits = lim(3, 5, Date.now() + 7 * DAY);
    ck('lag: after the reset it goes back, once', await until(t.fb, () => t.sent.length > 1, 3000) && t.sent[1][1] === '/model claude-fable-5-2');
    await run(t.fb, 300); ck('lag: nothing more after it', t.sent.length === 2 && !t.fb.state().limit.Alpha && t.alerts.length === 0);
    // moved, then only errors: said once
    t = mk(LF); t.w.sessions = [sess('Alpha', 'claude-fable-5-2', { modelAt: Date.now() - 5000 })]; t.w.limits = lim(100, 40); await t.fb.tick();
    await sleep(420); Object.assign(t.w.sessions[0], { errors5m: 3, health: 'error', lastError: 'API Error: 404 model: claude-opus-5-6' }); await run(t.fb, 300);
    ck('limit: no answer on the new model, only errors: one alert', t.sent.length === 1 && t.alerts.length === 1 && /Alpha fails on claude-opus-5-6/.test(t.alerts[0]) && /404/.test(t.alerts[0]));
  },
  // 5. a tick that keeps throwing: one alert, a few lines, also when good ticks come between
  async flood() {
    let t = mk(); let boom = true; t.ctx.getSnap = () => { if (boom) throw new Error('boom'); return { sessions: [] }; };
    for (let i = 0; i < 40; i++) await t.fb.tick();
    ck('flood: 40 failing ticks, 2 log lines', t.logs.length === 2 && /FALLBACK error: boom/.test(t.logs[0]));
    ck('flood: one alert', t.alerts.length === 1 && /boom/.test(t.alerts[0]));
    ck('flood: shown in the state file', (JSON.parse(fs.readFileSync(path.join(t.dir, 'model-fallback.json'), 'utf8')).err || {}).msg === 'boom');
    boom = false; await sleep(1900); await t.fb.tick();
    ck('flood: gone for 30 min: one closing line, state clean', t.logs.length === 3 && /stayed away/.test(t.logs[2]) && !t.fb.state().err && t.alerts.length === 1);
    t = mk(); let i = 0; t.ctx.getSnap = () => { if (i++ % 8 === 0) throw new Error('The "file" argument must be of type string. Received an instance of Promise'); return { sessions: [] }; };
    for (let k = 0; k < 48; k++) await t.fb.tick();
    ck('flood: one bad tick in eight (the 12-07 pattern) still alerts once', t.alerts.length === 1 && t.logs.length === 2);
    t = mk(LF); t.w.sessions = [sess('Alpha', 'claude-fable-5-2')]; t.ctx.getLimits = () => { throw new Error('limits boom'); };
    for (let k = 0; k < 30; k++) await t.fb.tick();
    ck('flood: the limit check too', t.logs.length === 2 && /LIMIT-FALLBACK error: limits boom/.test(t.logs[0]) && t.alerts.length === 1);
  },
  // 6. the log file is bounded
  async log() {
    ck('log: fileLog exists', typeof create.fileLog === 'function'); if (typeof create.fileLog !== 'function') return;
    const f = path.join(TMP, 'a.log'), lg = create.fileLog(f, 20000);
    for (let i = 0; i < 3000; i++) lg('line ' + i + ' ' + 'x'.repeat(60));
    let s = fs.readFileSync(f, 'utf8');
    ck('log: 3,000 lines stay under the cap', s.length <= 20200 && /line 2999 /.test(s) && !/ line 0 /.test(s) && /^\d{4}-\d\d-\d\dT/.test(s));
    const g = path.join(TMP, 'b.log'), lg2 = create.fileLog(g);
    for (let i = 0; i < 500; i++) lg2('FALLBACK error: same'); lg2('next');
    s = fs.readFileSync(g, 'utf8').trim().split('\n');
    ck('log: a repeated line is counted, not written', s.length === 3 && /same$/.test(s[0]) && /came 499 more times/.test(s[1]) && /next$/.test(s[2]));
    const big = path.join(TMP, 'c.log'); fs.writeFileSync(big, '2026-12-07T07:24:45.496Z FALLBACK error: The "file" argument must be of type string. Received an instance of Promise\n'.repeat(10205));
    create.fileLog(big)('hello'); s = fs.readFileSync(big, 'utf8');
    ck('log: a file that is already too big is cut at the first write', s.length < 140000 && /hello\n$/.test(s) && s.startsWith('2026-12-07T'));
  },
  // 7. the screen check: only the empty input box is "ready"
  async screen() {
    let check; try { check = require(path.join(SRC, 'pane-ready.js')).check; } catch { }
    ck('screen: pane-ready.js exists', typeof check === 'function'); if (typeof check !== 'function') return;
    const R = '\x1b[38;5;244m' + '\u2500'.repeat(90), top = R + ' Alpha \u2500\x1b[39m', bot = R + '\x1b[39m', M = '\x1b[39m\u276f';
    const foot = '  \x1b[38;5;248mOpus 5.5 | $2.07 | ctx 22%\x1b[39m\n  \x1b[38;5;211m\u23f5\u23f5 bypass permissions on\x1b[38;5;248m (shift+tab to cycle)\x1b[39m';
    const talk = '  You have hit your limit \u00b7 resets 4pm \u00b7 /upgrade to increase your usage limit.\n  Press Enter to continue (y/n) said the tool.\n\n';
    const box = inner => talk + top + '\n' + inner + '\n' + bot + '\n' + foot;
    const no = (name, screen, re) => { const r = check(screen); ck('screen: ' + name, r.ok === false && re.test(r.why)); };
    ck('screen: empty box is ready, whatever the conversation above says', check(box(M + ' ')).ok === true);
    ck('screen: empty box with a dim hint is ready', check(box(M + ' \x1b[2mTry "fix the tests"\x1b[22m')).ok === true);
    no('typed text', box(M + ' did we re'), /unsent text/);
    no('typed text over three lines', box(M + ' first line\n  second line\n  third'), /unsent text/);
    no('box on a sub-agent', box(M + ' \x1b[2mMessage @general-purpose\u2026\x1b[22m'), /sub-agent @general-purpose/);
    no('limit menu (pick-one list, the box is gone)', talk + ' What do you want to do?\n\n \u276f 1. Stop and wait for limit to reset\n   2. Switch to Opus 5.6\n   3. Add funds to continue with usage credits\n   4. Upgrade your plan\n\n Enter to confirm \u00b7 Esc to cancel', /no input box/);
    no('the same menu in a frame', talk + '\u256d' + '\u2500'.repeat(60) + '\u256e\n\u2502 \u276f 1. Stop and wait for limit to reset  \u2502\n\u2502   2. Switch to Opus 5.6  \u2502\n\u2570' + '\u2500'.repeat(60) + '\u256f', /no input box/);
    no('a list of 12 options', talk + ' Pick one\n \u276f 1. a\n' + Array.from({ length: 11 }, (_, i) => `   ${i + 2}. option`).join('\n'), /no input box/);
    no('a list between two rules', talk + bot + '\n\u276f 1. Yes, use usage credits\n  2. No\n' + bot, /unsent text|no input box/);
    no('sign-in prompt', ' Browser did not open? Use the url below to sign in\n\n https://example.invalid/oauth\n\n Paste code here if prompted >', /no input box/);
    no('shell command mode', talk + top + '\n\x1b[39m! \n' + bot + '\n' + foot, /no input box/);
    no('a list under the box has the focus', box(M + ' ') + '\n  \u276f \u25ef build-agent  running\n    \u25ef test-agent  done', /list under its input box/);
    no('a key hint under the box', box(M + ' ') + '\n  Enter to select \u00b7 Esc to cancel', /takes keys/);
    no('a shell prompt, no Claude Code', 'user@host ~ %\n\u276f ', /no input box/);
    no('an empty screen', '', /no input box/);
  },
};
(async () => {
  for (const [name, fn] of Object.entries(groups)) { if (only && only !== name) continue; try { await fn(); } catch (e) { fail++; console.log('FAIL', name, 'threw:', e.message); } }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { }
  console.log(`fallback-fix QA${only ? ' (' + only + ')' : ''}: ${pass} pass, ${fail} fail`); process.exit(fail || !pass ? 1 : 0);
})();
