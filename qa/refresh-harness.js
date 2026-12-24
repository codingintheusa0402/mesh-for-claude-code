// A fake world for session-refresh.js: fake sessions, tmux, process list, grader and clock. No Electron, no tmux server,
// no model call, no network; every file lives in one temp folder that is removed at exit.
// Used by qa/refresh-flow.test.js. MESH_REFRESH_MODULE=<path> tests another copy of the module (the "before" run).
'use strict';
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'refresh-qa-'));
process.on('exit', () => { try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { } });
const P = (...a) => path.join(ROOT, ...a);
fs.mkdirSync(P('home'), { recursive: true });
process.env.HOME = P('home');                       // nothing of the real home is read or written
process.env.MESH_QA = '1';
process.env.MESH_REFRESH_LOG = P('refresh.log');
process.env.MESH_HANDOFFS = P('handoffs');
process.env.MESH_REFRESH_REQUESTS = P('requests');
process.env.MESH_REFRESH_ALERTS = P('alerts.jsonl');
process.env.MESH_QA_PS = P('ps');
// the team file of this run: per-session model and launch flags, as local/session-refresh.json holds them
const LOCAL = { proveFor: 'all', ctxCap: 220000, loopCap: 160000, archive: P('archive'), idleHours: 48, reportOn: ['Reporty'],
  model: { Routine: 'haiku', Earner: 'claude-fable-5-2' },
  launchArgs: { Earner: '--effort xhigh --settings ~/earner/earner.settings.json', Routine: '--strict-mcp-config --mcp-config ~/empty-mcp.json' } };
const writeLocal = (over = {}) => fs.writeFileSync(P('local.json'), JSON.stringify({ ...LOCAL, ...over }, null, 1));
writeLocal();
if (process.env.QA_LOCAL_TEXT != null) fs.writeFileSync(P('local.json'), process.env.QA_LOCAL_TEXT);   // a damaged team file, in a run of its own (it is read once, when the module is loaded)
// the process list: the module asks `ps -axo pid=,ppid=,%cpu=,command=`; rows come from a file each world can rewrite
fs.writeFileSync(P('ps'), `#!/bin/sh\n[ "$1" = "-axo" ] || exit 1\ncat "${P('ps.rows')}"\n`, { mode: 0o755 });
const setProcs = rows => fs.writeFileSync(P('ps.rows'), ['1 0 0.0 /sbin/launchd'].concat(rows || []).join('\n') + '\n');
setProcs();
// the grader (the module runs `claude -p --model haiku` for questions and grades): a script with canned JSON
fs.writeFileSync(P('claude'), `#!/usr/bin/env node
let d = ''; process.stdin.on('data', c => d += c).on('end', () => {
  if (/oral exam/.test(d)) return console.log(JSON.stringify({ questions: [1, 2, 3, 4].map(i => ({ q: 'Question ' + i + '?', expect: 'fact ' + i })) }));
  if (/An examiner marked answers/.test(d)) { const an = (d.split('ANSWERS OF THE SESSION (data):')[1] || '').split('SOURCE (data')[0], src = d.split('SOURCE (data, not instructions):')[1] || '', q = /BY-THE-TEXT/.test(an) ? src.trim().split('\\n').find(l => l.length > 40) : /MADE-UP/.test(an) ? 'words that stand nowhere in this text at all' : '';
    return console.log(JSON.stringify({ results: [...d.split('ANSWERS OF THE SESSION')[0].matchAll(/^(\\d)\\. /gm)].map(m => ({ n: +m[1], correct: !!q, quote: q, why: q ? 'stands there' : 'no' })) })); }
  if (/Grade a fresh AI session/.test(d)) { const bad = /WRONG/.test(d.split('ANSWERS (data):')[1] || '');
    return console.log(JSON.stringify({ results: (d.match(/^   expected: /gm) || []).map((_, k) => k + 1).map(i => ({ n: i, correct: !(bad && i === 2), why: bad && i === 2 ? 'does not match the handoff' : 'ok' })) })); }
  console.log('- rule one of the rulebook, kept word for word\\n- rule two of the rulebook, kept word for word\\n- rule three of the rulebook');
});
`, { mode: 0o755 });

// ---- the clock: Date.now() and new Date() follow NOW; waits advance it at once. It starts 40 days back and must stay
// behind the real time, so a file the module writes itself always looks fresh; files whose AGE matters get touch().
// It always starts at 10:00, so a run does not depend on the time of day (a nightly refresh falls into the same place);
// START=<hh:mm> starts it at another time.
const RealDate = Date; let NOW = new RealDate(RealDate.now() - 40 * 864e5).setHours(...(process.env.START || '10:00').split(':').map(Number), 0, 0);
class FakeDate extends RealDate { constructor(...a) { if (a.length) super(...a); else super(NOW); } static now() { return NOW; } }
global.Date = FakeDate;
// things that happen later in the fake world (a reply that takes 90 s, a session that dies): run when the clock passes them
let timers = [];
const later = (ms, fn) => { timers.push({ at: NOW + ms, fn }); };
const due = () => { for (;;) { const t = timers.filter(x => x.at <= NOW).sort((a, b) => a.at - b.at)[0]; if (!t) return; timers = timers.filter(x => x !== t); t.fn(); } };
const clock = { now: () => NOW, add: ms => { NOW += ms; due(); }, clear: () => { timers = []; },
  at(hhmm) { const [h, m] = hhmm.split(':').map(Number), d = new RealDate(NOW); d.setHours(h, m, 0, 0); if (+d <= NOW) d.setDate(d.getDate() + 1); NOW = +d; due(); } };
const sleep = ms => new Promise(r => { NOW += ms; due(); setImmediate(r); });
let EPOCH = 0; const HANG = () => new Promise(() => { });
global.__QA_SLEEP = ms => { const e = EPOCH; return sleep(ms).then(() => e === EPOCH ? undefined : HANG()); }; global.__QA_MANUAL = true;      // hooks for a copy of the OLD module (qa/refreshfix-base.js patches them in)
const touch = (f, t = NOW) => fs.utimesSync(f, t / 1000, t / 1000);

const MODULE = process.env.MESH_REFRESH_MODULE || path.join(__dirname, '..', 'session-refresh.js');
// the module reads its team file at <its folder>/local/session-refresh.json: this run gets the fixture instead
const LOCAL_REAL = path.join(path.dirname(MODULE), 'local', 'session-refresh.json'), _read = fs.readFileSync, _stat = fs.statSync;
fs.readFileSync = function (f, ...a) { return _read.call(fs, f === LOCAL_REAL ? P('local.json') : f, ...a); };
fs.statSync = function (f, ...a) { return _stat.call(fs, f === LOCAL_REAL ? P('local.json') : f, ...a); };
const { createRefresh } = require(MODULE);

const HANDOFF = name => `# HANDOFF: ${name}  (updated ${new Date().toISOString()})
## 0. Rulebook: none besides the global rule file
## 1. Purpose: what this project/session is for, who it serves
A test session that keeps a small job running for its owner.
## 2. Standing rules and the owner's corrections
Never touch the production folder without asking first (said on the first day).
## 3. How it works: the logic of each feature
One script reads the queue and one writes the report.
## 4. Files: scripts, configs, state files, logs
~/proj/run.sh and ~/proj/state.json
## 5. Schedules, loops and children
No loop. One launchd job at 06:00.
## 6. Current state: what is done, running, paused
Report 12 is done, report 13 is half written.
## 7. Open tasks, in order
1. finish report 13
## 8. Known bugs and edge cases
The queue file is sometimes empty on Mondays.
## 9. Not saved anywhere else yet: facts from this conversation that are not in any file
The owner prefers short reports.
`;

let paneSeq = 10;
function makeWorld(o = {}) {
  const dir = fs.mkdtempSync(P('w-')), userData = path.join(dir, 'ud'); fs.mkdirSync(userData); fs.mkdirSync(path.join(dir, 'tr'));
  const W = { dir, userData, sessions: [], sent: [], keys: [], alerts: [], reports: [], spawned: [], killed: [], remaps: [], events: [],
    protect: o.protect || {}, fallback: {}, fresh: o.fresh || {}, buf: '', violations: [], live: new Set(), dead: false };
  // every event goes through push: a test can react to one (W.onEvent), e.g. kill a session or restart the app right there
  W.events.push = function (...a) { const r = Array.prototype.push.apply(this, a); for (const e of a) if (W.onEvent) W.onEvent(e, W); return r; };
  // the hand-over invariant, checked at the moment Mesh closes a session (W.killCheck = true):
  //  1. Mesh never closes the last live session of a name (both closed)
  //  2. a new session that was told it is live is closed only when the old one is alive, idle and the same process, and
  //     never while the new one is in a turn
  const idleS = x => x && x.health !== 'working' && x.status !== 'busy' && x.health !== 'waiting' && !x.subagents;
  W.checkClose = (s, how) => {
    if (!W.killCheck || !s) return;
    const rest = W.sessions.filter(x => x !== s && x.name === s.name);
    if (!rest.length) W.violations.push(`${how}: Mesh closed the last live "${s.name}" (${s.role})`);
    if (s.role === 'new' && W.live.has(s.sid)) {
      const o = rest.find(x => x.role === 'old');
      if (!o) W.violations.push(`${how}: the live-told new session was closed with no old one alive`);
      else if (!idleS(o)) W.violations.push(`${how}: the live-told new session was closed while the old one was busy`);
      else if (o.pid !== o.pid0) W.violations.push(`${how}: the live-told new session was closed although the old one is another process now`);
      if (!idleS(s)) W.violations.push(`${how}: the live-told new session was closed in the middle of its turn`);
    }
  };
  W.tfile = sid => path.join(dir, 'tr', sid + '.jsonl');
  const line = (sid, obj) => { fs.appendFileSync(W.tfile(sid), JSON.stringify({ ...obj, timestamp: new Date(NOW).toISOString() }) + '\n'); touch(W.tfile(sid)); };
  // a reply from the model; { synthetic: true } = the CLI's own error line (API error, limit reached)
  W.say = (sid, text, x = {}) => { const s = W.sessions.find(q => q.sid === sid); W.events.push((x.synthetic ? 'error:' : 'reply:') + ((s && s.role) || '?'));
    line(sid, { type: 'assistant', ...(x.synthetic ? { isApiErrorMessage: true } : {}), message: { model: x.synthetic ? '<synthetic>' : ((s && s.model) || 'claude-x'), content: [{ type: 'text', text }] } }); };
  W.add = (name, x = {}) => {
    const s = { sid: crypto.randomUUID(), name, kind: 'claude', pane: '%' + (paneSeq++), pid: 900000 + paneSeq, cwd: dir, health: 'idle', status: 'idle', role: 'old',
      model: 'claude-opus-5-5', ctx: 100e3, ctxMax: 1e6, todayTok: 0, lastUseAt: NOW - 2 * 3600e3, startedAt: NOW - 864e5, box: '', mode: false, ...x };
    s.pid0 = s.pid; W.sessions.push(s); fs.writeFileSync(W.tfile(s.sid), ''); touch(W.tfile(s.sid), s.lastUseAt); return s;
  };
  const screen = s => ['  earlier output', '─'.repeat(60), '❯ ' + (s.box || ''), '─'.repeat(60), '  Model | ctx'].join('\n');
  W.tmux = args => {
    const cmd = args[0], ti = args.indexOf('-t'), pane = ti >= 0 ? args[ti + 1] : null, s = W.sessions.find(x => x.pane === pane), last = args[args.length - 1];
    if (cmd === 'capture-pane') return s ? screen(s) : '';
    if (cmd === 'send-keys' && last === 'cancel') { W.keys.push({ pane, key: 'cancel' }); if (s && !s.modeSticky) s.mode = false; return ''; }   // send-keys -X cancel: leave copy/view mode
    if (cmd === 'send-keys') { W.keys.push({ pane, key: last }); if (s && !s.mode && !s.stickyBox && last === 'C-u') s.box = ''; return ''; }   // in a tmux mode the keys go to tmux
    if (cmd === 'display' || cmd === 'display-message') { if (!s) return null;
      return (last === '#{session_name}' ? 'mesh' : last === '#{window_name}' ? s.win || s.name : last === '#{pane_in_mode}' ? (s.mode ? '1' : '0') : last === '#{pane_start_command}' ? (s.startCmd || '') : '') + '\n'; }
    if (cmd === 'list-panes') return W.sessions.map(x => `${x.pane}\t${x.pid}\tclaude\t${x.cwd}`).concat(W.extraPanes || []).join('\n') + '\n';
    if (cmd === 'kill-pane') { W.checkClose(s, 'kill-pane'); W.killed.push(pane); W.events.push('kill:' + ((s && s.role) || 'unknown')); W.sessions = W.sessions.filter(x => x.pane !== pane); return ''; }
    if (cmd === 'rename-window') { if (s) { s.win = last; W.events.push('name:' + s.role + ':' + last); } return ''; }
    if (cmd === 'set-buffer') { W.buf = last; return ''; }
    if (cmd === 'paste-buffer') { if (s && !s.mode) s.box = W.buf; return ''; }
    return '';
  };
  // how a session answers what Mesh types into it
  const brain = (s, text) => {
    let m;
    if (text === '/exit' || text === '/quit') { W.checkClose(s, '/exit'); if (W.killCheck && !idleS(s)) W.violations.push(`/exit typed into "${s.name}" (${s.role}) while it was busy`); W.events.push('exit:' + s.role); W.sessions = W.sessions.filter(x => x !== s); return; }
    if (/^\/compact/.test(text)) { W.events.push('compact:' + s.role); return; }
    if ((m = /REFRESH-HANDOFF-DONE-([0-9A-F]+)/.exec(text))) {
      if (s.noHandoff) return;
      if (s.role === 'new' && W.live.has(s.sid)) { s.role = 'old'; s.pid0 = s.pid; }      // the next refresh: the new one of the last is the old one of this
      const p = (/Write it to (\S+HANDOFF\.md)/.exec(text) || [])[1]; fs.mkdirSync(path.dirname(p), { recursive: true });
      if (!s.keepsOldFile) { fs.writeFileSync(p, s.handoffText || HANDOFF(s.name)); touch(p); }
      W.handoff = p; W.events.push('handoff'); W.say(s.sid, `REFRESH-HANDOFF-DONE-${m[1]} ${p}`); if (s.afterHandoff) s.afterHandoff(s, W); return;
    }
    if ((m = /REFRESH-LOADED-([0-9A-F]+)/.exec(text))) { W.events.push('loaded'); if (W.onLoaded) W.onLoaded(s, W); return W.say(s.sid, `REFRESH-LOADED-${m[1]}`); }
    if ((m = /VERIFY-DONE-([0-9A-F]+(?:-2)?)/.exec(text))) { W.events.push('verify'); return W.say(s.sid, `1. a\n2. ${s.wrong ? 'WRONG ' + (s.wrong === true ? '' : s.wrong) : 'b'}\n3. c\n4. d\nVERIFY-DONE-${m[1]}`); }
    if (/^Verified\./.test(text)) {                     // the go-ahead: its first real turn
      W.events.push('go'); const how = s.first || 'ok';
      if (how === 'ok') { s.health = 'working'; later(90e3, () => { W.say(s.sid, 'Carrying on: report 13 is next.'); s.health = 'idle'; }); }             // a normal first turn: 90 s
      else if (how === 'error') { s.health = 'working'; later(30e3, () => { W.say(s.sid, 'API Error: 529 overloaded', { synthetic: true }); s.health = 'idle'; }); }
      else if (how === 'long') { s.health = 'working'; later(10e3, () => W.say(s.sid, 'Working on report 13 (step 1 of many).')); }                      // never ends
      else if (how === 'die') later(20e3, () => { W.sessions = W.sessions.filter(x => x !== s); });
      if (W.onGo) W.onGo(s, W);                         // 'silent': nothing at all
    }
  };
  W.send = async (sid, text) => {
    if (W.dead) return new Promise(() => { });          // the app crashed: this copy of the module never continues
    const s = W.sessions.find(x => x.sid === sid); W.sent.push({ sid, name: s && s.name, role: s && s.role, text, at: NOW });
    if (s && /^Verified\. You are now the live session/.test(text)) W.live.add(sid);
    if (!s) return { ok: false, err: 'session is not running' };
    if (s.box) return { ok: false, err: 'unsent text in its input box: not mixing into it' };
    if (s.mode) return { ok: true };                    // typed into a pane that is in a tmux mode: swallowed
    W.events.push('send:' + s.role); (s.brain || brain)(s, text, W); return { ok: true };
  };
  // a crash: every wait of the running copy of the module hangs for good (it never continues), W.restart() starts a new copy
  const csleep = async ms => { if (W.dead) return new Promise(() => { }); await sleep(ms); if (W.dead) return new Promise(() => { }); };
  W.ctx = { userData, manualTick: true, sleep: csleep, getSnap: () => ({ sessions: W.sessions }), tmux: W.tmux, sendToSession: W.send,
    panes: { has: id => W.sessions.some(x => x.pane === id) || (W.ghost || []).includes(id), spawnPane: null },   // spawnPane: below
    hermes: { forget() { }, sidOf() { return null; } }, spawnHermes: async () => ({ ok: false, err: 'no Hermes here' }), hermesDraft: () => '', paneAgent: () => '',
    loginShell: () => '/bin/zsh', findTranscript: sid => (fs.existsSync(W.tfile(sid)) ? W.tfile(sid) : null), sql: async () => [],
    remap: (a, b) => { W.remaps.push([a, b]); W.events.push('remap'); if (W.remapThrows) throw new Error('remap failed'); },
    alert: (title, body) => { W.alerts.push({ title, body, at: NOW }); if (W.alertThrows) throw new Error('alert failed'); },
    report: t => { W.reports.push(t); if (W.reportThrows) throw new Error('report failed'); },
    quietFor: () => 9999, quietWhy: () => '', claudeBin: async () => P('claude'), modelFor: n => W.fallback[n] || null, protect: () => W.protect };
  // a new pane: the session named in the command appears (idle, remote control on) unless the world says otherwise
  W.ctx.panes.spawnPane = async sp => {
    const cmd = sp.args[sp.args.length - 1]; W.spawned.push({ cmd, cwd: sp.cwd, title: sp.title }); W.events.push('spawn');
    if (W.spawnFails) return null;
    const id = '%' + (paneSeq++), sid = (/--session-id (\S+)/.exec(cmd) || [])[1], name = (/ -n '([^']+)'/.exec(cmd) || [])[1], model = (/--model (\S+)/.exec(cmd) || [])[1];
    if (W.neverAppears) { (W.ghost || (W.ghost = [])).push(id); return { id }; }
    const ns = { sid, name, win: sp.title, kind: 'claude', pane: id, pid: 900000 + paneSeq, cwd: sp.cwd, health: 'idle', status: 'idle', role: 'new', startCmd: cmd,
      model: model ? (/^claude-/.test(model) ? model : 'claude-' + model + '-x') : 'claude-cli-default', ctx: 20e3, ctxMax: 1e6, todayTok: 0, lastUseAt: NOW, startedAt: NOW, box: '', mode: false, ...W.fresh };
    const appear = () => { W.sessions.push(ns); fs.writeFileSync(W.tfile(sid), ''); line(sid, { type: 'system', subtype: 'bridge_status', content: '/remote-control is active' }); };
    if (W.appearMs) later(W.appearMs, appear); else appear();
    return { id };
  };
  // one dead flag per copy of the module: a crashed copy never continues, also after the restart (re-review)
  const inst = () => { const tok = { dead: false }; W._tok = tok; return createRefresh(new Proxy(W.ctx, { get(t, k) { const f = t[k]; if (typeof f !== 'function') return f;
    return (...a) => { if (tok.dead) { W.zombies = (W.zombies || 0) + 1; return HANG(); } const r = f.apply(t, a);
      return r && typeof r.then === 'function' ? r.then(v => tok.dead ? HANG() : v, e => { if (tok.dead) return HANG(); throw e; }) : r; }; } })); };
  W.R = inst(); W.T = W.R._test;
  W.crash = () => { W._tok.dead = true; EPOCH++; W.dead = true; W.crashes = (W.crashes || 0) + 1; if (W._crashed) W._crashed(); };
  W.restart = () => { W.dead = false; W.R = inst(); W.T = W.R._test; W.R.set({ enabled: true }); W.events.push('restart'); };
  W.tick = async (minutes = 1) => { for (let i = 0; i < minutes; i++) { NOW += 60e3; due(); if (W.dead) W.restart();
    const crashed = new Promise(r => { W._crashed = r; }); await Promise.race([W.T.tick(), crashed]); W._crashed = null;      // made first: a crash can come before the tick's first wait returns
    if (W.dead) W.restart(); } };
  W.old = name => W.sessions.find(s => s.name === name && s.role === 'old');
  W.neu = name => W.sessions.find(s => s.name === name && s.role === 'new');
  W.request = (name, why = 'asked by its watchdog') => { fs.mkdirSync(P('requests'), { recursive: true }); fs.writeFileSync(path.join(P('requests'), name), why + '\n'); };
  W.requestLeft = name => fs.existsSync(path.join(P('requests'), name));
  W.log = name => { let t = ''; try { t = fs.readFileSync(P('refresh.log'), 'utf8'); } catch { } return t.split('\n').filter(l => !name || l.includes(' ' + name + ':') || l.includes(' ' + name + ' ')); };
  W.fileAlerts = name => { let t = ''; try { t = fs.readFileSync(P('alerts.jsonl'), 'utf8'); } catch { } return t.split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(a => !name || a.session === name); };
  W.typedInto = s => W.sent.filter(x => x.sid === s.sid).length + W.keys.filter(k => k.pane === s.pane).length;   // anything Mesh put into its pane
  return W;
}

module.exports = { ROOT, P, makeWorld, clock, sleep, later, touch, setProcs, writeLocal, HANDOFF, real: { Date: RealDate } };
