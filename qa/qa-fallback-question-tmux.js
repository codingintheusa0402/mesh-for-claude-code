#!/usr/bin/env node
// QA of the app's side of the "/model" question: main.js' own code (sending into a session, initFallback with ready/screen/enter), run
// outside Electron. The two blocks of main.js are loaded into a sandbox with a made-up snapshot; tmux always talks to a throwaway socket
// (never the live server); a terminal inside the app is a real xterm without a window. The sessions are qa/fake-claude-model.js.
// Run: node qa/qa-fallback-question-tmux.js      (MESH_SRC=<folder> tests another copy of the source)
'use strict';
const fs = require('fs'), path = require('path'), os = require('os'), vm = require('vm'), cp = require('child_process');
const ROOT = path.resolve(__dirname, '..'), SRC = process.env.MESH_SRC ? path.resolve(process.env.MESH_SRC) : ROOT, SOCK = 'mesh-test-fallbackq-' + process.pid;
const TMUXBIN = ['/opt/homebrew/bin/tmux', '/usr/local/bin/tmux', '/usr/bin/tmux'].find(p => fs.existsSync(p));
if (!TMUXBIN) { console.log('SKIP: no tmux on this machine'); process.exit(0); }
process.env.MESH_QA = '1'; process.env.MESH_FALLBACK_SCALE = '0.004'; process.env.MESH_FALLBACK_LOOK = '120';       // 2 min = 0.48 s, 10 min = 2.4 s
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fqt-')), HOME = path.join(TMP, 'home'); fs.mkdirSync(path.join(HOME, '.claude'), { recursive: true }); process.env.HOME = HOME;
process.env.MESH_FALLBACK_STATUS = path.join(TMP, 'none.json'); process.env.MESH_FALLBACK_PROBE = 'false';      // Opus is down until the test says so
const SETTINGS = path.join(HOME, '.claude', 'settings.json'); fs.writeFileSync(SETTINGS, JSON.stringify({ model: 'claude-haiku-5', keep: 1 }, null, 2) + '\n');
const ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !['TMUX', 'TMUX_PANE'].includes(k))); Object.assign(ENV, { LANG: 'en_US.UTF-8', LC_CTYPE: 'en_US.UTF-8', MESH_PANE_LOCK_DIR: path.join(TMP, 'locks') });
const tm = (...a) => cp.execFileSync(TMUXBIN, ['-L', SOCK, ...a], { env: ENV }).toString();
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0; const ck = (n, c, d) => { c ? pass++ : (fail++, console.log('FAIL', n, d === undefined ? '' : JSON.stringify(d).slice(0, 900))); };

// ---- main.js, the send block and the fallback block
const src = fs.readFileSync(path.join(SRC, 'main.js'), 'utf8');
const cut = (from, to) => { const a = src.indexOf(from), b = src.indexOf(to, a); if (a < 0 || b < 0) { console.log('FAIL block not found in main.js:', from); process.exit(1); } return src.slice(a, b); };
const code = cut('// ---------------- control of sessions running in Terminal.app', "ipcMain.handle('dlg:dir'") + '\n' + cut('let fallback = null, fallbackAt = 0;', 'function initRefresh() {');
const alerts = [], tabs = {}, inApp = {};                                          // tabs: tty → a session in a Terminal.app tab; inApp: id → one inside the app
const mesh = { modelFallback: {}, limitFallback: {} };
const isTmux = b => /(^|\/)tmux$/.test(String(b));
const osascript = (args, cb) => {                                                  // what Terminal.app would answer to the app's script
  const t = args.join('\n'), f = tabs[(/tty of t is "([^"]+)"/.exec(t) || [])[1]]; if (!f) return cb(null, 'notfound\n', '');
  const m = /do script ("(?:[^"\\]|\\.)*") in t/.exec(t); if (m) { f.feed(JSON.parse(m[1]) + '\r'); return cb(null, 'ok\n', ''); }
  return cb(null, /return contents of t/.test(t) ? f.text() + '\n' : 'ok\n', '');
};
const fakeProcess = Object.create(process); fakeProcess.env = ENV;
const boxed = {
  fs, path, os, Buffer, console: { log() { }, warn() { }, error() { } }, setTimeout, clearTimeout, process: fakeProcess, IS_WIN: false, HOME, lastSnap: { sessions: [] }, ptys: new Map(), refresher: null,
  execFileSync: (b, a, o) => cp.execFileSync(b, isTmux(b) ? ['-L', SOCK, ...a] : a, { ...(o || {}), env: ENV }),
  execFile: (b, a, o, cb) => /osascript$/.test(b) ? osascript(a, cb || o) : cp.execFile(b, a, o, cb),
  ipcMain: { handle() { }, on() { } }, app: { getPath: () => path.join(TMP, 'data') }, core: { usage: () => ({ limits: [], at: Date.now() }), resolveClaude: async () => '/bin/echo' },
  Notification: class { constructor(o) { alerts.push(o.title + ' | ' + o.body); } show() { } },
  termSnapshot: async id => inApp[id] ? { screen: inApp[id].serialize(), seq: 0 } : null,
  require: m => m === './mesh-name' ? mesh : m === './auto-prompts' ? { log() { } } : m.startsWith('./') ? require(path.join(SRC, m)) : require(m),
};
fs.mkdirSync(path.join(TMP, 'data')); vm.createContext(boxed);
const start = vm.runInContext(code + '\n;(() => { initFallback(); return { fallback, sendToSession }; })', boxed, { filename: 'main.js (send + fallback)' });

// ---- sessions
let n = 0; const q = x => "'" + String(x).replace(/'/g, "'\\''") + "'";
const file = p => { try { return fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
async function pane(name, ...args) {
  const log = path.join(TMP, `p${++n}.jsonl`), cmd = [process.execPath, path.join(__dirname, 'fake-claude-model.js'), '--log', log, '--settings', SETTINGS, '--name', name, ...args].map(q).join(' ');
  const [id, pid, tty] = tm(...(n === 1 ? ['-f', '/dev/null', 'new-session', '-d', '-s', 'base', '-x', '109', '-y', '49'] : ['new-window', '-d', '-t', 'base:']), '-P', '-F', '#{pane_id}|#{pane_pid}|#{pane_tty}', cmd).trim().split('|');
  for (let i = 0; i < 200 && !file(log).length; i++) await sleep(25);
  return { sid: name + '-sid', name, pane: id, pid: +pid, tty, ev: () => file(log) };
}
const view = (s, x) => ({ sid: s.sid, name: s.name, pid: s.pid || process.pid, pane: s.pane, tty: s.tty, owner: s.owner, kind: s.kind || 'interactive', startedAt: 1, model: 'claude-opus-5-5', modelAt: 1, status: 'idle', health: 'error', errors5m: 3, lastError: 'API Error: 529 overloaded', ...x });
const show = (list, x) => { boxed.lastSnap = { sessions: list.map(s => view(s, x)) }; };
const count = (s, k, f = () => true) => s.ev().filter(e => e.k === k && f(e)).length;
const until = async (fb, cond, ms = 40000) => { const end = Date.now() + ms; while (Date.now() < end && !cond()) { await fb.tick(); await sleep(60); } return !!cond(); };
const openAsks = fb => Object.values(fb.state().asked || {}).filter(r => !r.through).length;
const def = () => JSON.parse(fs.readFileSync(SETTINGS, 'utf8'));

(async () => {
  try {
    // 1. three sessions in tmux, all asked: moved and back, one Enter each
    const a = await pane('Alpha'), b = await pane('Beta', '--late', '700'), c = await pane('Gamma', '--late', '60'), three = [a, b, c];
    let api = start(); show(three);
    ck('tmux: an outage moves all three', await until(api.fallback, () => three.every(s => count(s, 'set', e => e.id === 'sonnet') === 1)), three.map(s => s.ev())); await until(api.fallback, () => !openAsks(api.fallback));
    ck('tmux: one /model and one Enter each, no stray key', three.every(s => count(s, 'submit') === 1 && count(s, 'answer', e => e.yes) === 1 && !count(s, 'empty-enter') && !count(s, 'key-on-question')), three.map(s => s.ev()));
    ck('tmux: every record closed, the default as it was, no alert but ON', !openAsks(api.fallback) && def().model === 'claude-haiku-5' && def().keep === 1 && alerts.every(x => /^Model fallback ON/.test(x)), [api.fallback.state().asked, def(), alerts]);
    process.env.MESH_FALLBACK_PROBE = 'true'; show(three, { model: 'claude-sonnet-5-6', modelAt: Date.now(), health: 'idle', errors5m: 0, lastError: '' });
    ck('tmux: all three back on Opus', await until(api.fallback, () => three.every(s => count(s, 'set', e => e.id === 'opus') === 1)), three.map(s => s.ev())); await until(api.fallback, () => !openAsks(api.fallback));
    ck('tmux: again one /model and one Enter each', three.every(s => count(s, 'submit') === 2 && count(s, 'answer', e => e.yes) === 2 && !count(s, 'empty-enter')) && def().model === 'claude-haiku-5', [three.map(s => s.ev()), def()]);

    // 2. the app goes away with the question on its way, and the terminal is scrolled back when it returns
    process.env.MESH_FALLBACK_PROBE = 'false'; const asks = async (s, go) => { fs.writeFileSync(go, ''); for (let i = 0; i < 600 && !count(s, 'asks'); i++) await sleep(25); };
    alerts.length = 0; const go = path.join(TMP, 'go1'), d = await pane('Delta', '--hold', go); show([d]); await until(api.fallback, () => count(d, 'submit') === 1);
    await asks(d, go); tm('copy-mode', '-t', d.pane);
    ck('restart: the question is up, the pane is scrolled back, nothing pressed', count(d, 'asks') === 1 && !count(d, 'answer') && tm('display-message', '-p', '-t', d.pane, '#{pane_in_mode}').trim() === '1');
    api = start(); ck('restart: a new run of the app answers it', await until(api.fallback, () => count(d, 'set', e => e.id === 'sonnet') === 1) && count(d, 'submit') === 1 && count(d, 'answer') === 1, d.ev()); await until(api.fallback, () => def().model === 'claude-haiku-5');
    ck('restart: the default as it was', def().model === 'claude-haiku-5', def());

    // 3. screens that are not ours
    const e = await pane('Epsilon', '--draft', 'half a thought'), f = await pane('Zeta', '--permit'); show([e, f]); await until(api.fallback, () => false, 1500);
    ck('others: unsent text: nothing typed', !count(e, 'submit') && !count(e, 'empty-enter'), e.ev()); ck('others: a permission question: no key', !count(f, 'answer') && !count(f, 'key-on-question') && !count(f, 'submit'), f.ev());
    const go2 = path.join(TMP, 'go2'), g = await pane('Eta', '--hold', go2); show([g]); await until(api.fallback, () => count(g, 'submit') === 1); await asks(g, go2);
    tm('send-keys', '-t', g.pane, 'Down'); for (let i = 0; i < 600 && !/\u276f 2\. No/.test(tm('capture-pane', '-p', '-t', g.pane)); i++) await sleep(25);
    await until(api.fallback, () => alerts.some(x => /Eta/.test(x)));
    ck('others: a person moved the mark to "No": no key', count(g, 'asks') === 1 && !count(g, 'answer') && alerts.some(x => /Answer the question in Eta/.test(x) && /"No" marked/.test(x)), [g.ev(), alerts]);

    // 4. sessions outside tmux: a terminal inside the app (a real xterm), a Terminal.app tab, one that cannot be read
    global.self = global; global.window = global; const { FakeClaude } = require('./fake-claude-model.js');
    let X = null; try { X = { T: require(path.join(ROOT, 'node_modules/@xterm/xterm')).Terminal, S: require(path.join(ROOT, 'node_modules/@xterm/addon-serialize')).SerializeAddon }; } catch { console.log('note: no xterm here, the in-app terminal is not tested'); }
    const mkFake = (name, o) => { const ev = [], f = new FakeClaude({ name, late: 150, settings: SETTINGS, events: ev, cols: 90, ...o }); return { f, s: { sid: name + '-sid', name, ev: () => ev } }; };
    if (X) {
      const term = new X.T({ cols: 90, rows: 30, allowProposedApi: true }), ser = new X.S(); term.loadAddon(ser); const { f, s } = mkFake('Theta', { out: t => term.write(t) }); f.draw(); await sleep(50);
      inApp.t1 = { serialize: () => ser.serialize({ scrollback: 1500 }) }; boxed.ptys.set('t1', { proc: { write: d => f.feed(d), rows: 30, cols: 90 } }); s.owner = 't1'; show([s]); api = start();
      ck('in the app: asked and answered', await until(api.fallback, () => count(s, 'set', x => x.id === 'sonnet') === 1) && count(s, 'submit') === 1 && count(s, 'answer', x => x.yes) === 1, s.ev()); await until(api.fallback, () => !openAsks(api.fallback));
      ck('in the app: closed, the default as it was', !openAsks(api.fallback) && def().model === 'claude-haiku-5', [api.fallback.state().asked, def()]);
      const h = mkFake('Iota', { out: t => term.write(t), buf: 'half a thought' }); h.f.draw(); await sleep(50); boxed.ptys.get('t1').proc.write = x => h.f.feed(x); h.s.owner = 't1'; show([h.s]); api = start(); await until(api.fallback, () => false, 900);
      ck('in the app: nothing typed into a half-written message', !h.s.ev().length, h.s.ev());
    }
    const k = mkFake('Kappa'); tabs['/dev/ttys901'] = k.f; k.s.tty = '/dev/ttys901'; show([k.s]); api = start();
    ck('a Terminal.app tab: asked and answered', await until(api.fallback, () => count(k.s, 'set', x => x.id === 'sonnet') === 1) && count(k.s, 'submit') === 1 && count(k.s, 'answer', x => x.yes) === 1, k.s.ev());
    alerts.length = 0; const l = { sid: 'Lambda-sid', name: 'Lambda', tty: '/dev/ttys902', ev: () => [] }; show([l]); api = start(); await until(api.fallback, () => alerts.length > 0);
    ck('a session nobody can read: not typed into, not counted as moved, one alert', !Object.values(api.fallback.state().active).some(x => x.name === 'Lambda') && alerts.length === 1 && /Lambda was not moved/.test(alerts[0]) && /cannot be read/.test(alerts[0]), [alerts, api.fallback.state().active]);
  } catch (e) { fail++; console.log('FAIL threw:', e.stack); }
  try { tm('kill-server'); } catch { } try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { }
  try { fs.rmSync(path.join(ENV.TMUX_TMPDIR || '/tmp', 'tmux-' + process.getuid(), SOCK), { force: true }); } catch { }      // tmux leaves the socket file of a closed server behind
  console.log(`fallback-question tmux QA: ${pass} pass, ${fail} fail`); process.exit(fail || !pass ? 1 : 0);
})();
