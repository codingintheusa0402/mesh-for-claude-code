#!/usr/bin/env node
// Mesh's own send code (main.js: sendToSession, extSend, the desktop room's ext:send, submitWhenSettled, the pane lock),
// run outside Electron: the block of main.js between "control of sessions running in Terminal.app" and dlg:dir is loaded
// into a sandbox with a fake snapshot and a tmux that always talks to a throwaway socket (never the live server).
// The sessions are qa/sc/fake_claude.py, which logs every prompt it receives. No network, no model.
// Usage: node qa/sc/qa-send-paths.js [-v]       (MAIN_JS=<path> tests another copy of main.js)
'use strict';
const fs = require('fs'), path = require('path'), os = require('os'), vm = require('vm'), cp = require('child_process');
const ROOT = path.resolve(__dirname, '..', '..');
const MAIN = process.env.MAIN_JS || path.join(ROOT, 'main.js');
const FAKE = path.join(__dirname, 'fake_claude.py');
const PI = process.env.PANE_INJECT || path.join(ROOT, 'local', 'qa', 'sc', 'pane_inject.py');   // the scripts' typing helper, if this install has it
const SOCK = 'mesh-test-sessioncontrol-js';
const TMUXBIN = ['/opt/homebrew/bin/tmux', '/usr/local/bin/tmux', '/usr/bin/tmux'].find(p => fs.existsSync(p)) || 'tmux';
const V = process.argv.includes('-v');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-js-'));
const ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !['TMUX', 'TMUX_PANE'].includes(k)));
Object.assign(ENV, { PANE_INJECT_TMUX_L: SOCK, MESH_PANE_LOCK_DIR: path.join(TMP, 'locks'), LANG: 'en_US.UTF-8', LC_CTYPE: 'en_US.UTF-8', HOME: path.join(TMP, 'home') });
fs.mkdirSync(ENV.HOME); fs.mkdirSync(path.join(TMP, 'bin')); fs.symlinkSync(TMUXBIN, path.join(TMP, 'bin', 'tmux'));
ENV.PATH = path.join(TMP, 'bin') + path.delimiter + ENV.PATH;
const tm = (...a) => { try { return cp.execFileSync(TMUXBIN, ['-L', SOCK, ...a], { env: ENV }).toString(); } catch (e) { return null; } };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail) => { results.push([name, !!ok]); console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok && !V ? '' : '  ' + JSON.stringify(detail).slice(0, 700))); };

// ---- load the send block of main.js into a sandbox
const src = fs.readFileSync(MAIN, 'utf8');
const a = src.indexOf('// ---------------- control of sessions running in Terminal.app'), b = src.indexOf("ipcMain.handle('dlg:dir'");
if (a < 0 || b < a) { console.log('FAIL could not find the send block in main.js'); process.exit(1); }
const handlers = {};
const isTmux = bin => /(^|\/)tmux$/.test(String(bin));
// Terminal.app: osa.says = what the script answers; 'hang' = it never does (only a time limit ends the call)
const osa = { says: '', calls: 0 };
const fakeOsa = (o, cb) => { osa.calls++; if (osa.says !== 'hang') return void setTimeout(() => cb(null, osa.says + '\n', ''), 20); if (o.timeout) setTimeout(() => cb(Object.assign(new Error('timed out'), { killed: true }), '', ''), 60); };
const fakeProcess = Object.create(process); fakeProcess.env = ENV;
const box = {
  fs, path, os, Buffer, console: V ? console : { log() { }, warn() { }, error() { } }, setTimeout, clearTimeout, process: fakeProcess, IS_WIN: false, HOME: ENV.HOME,
  execFileSync: (bin, args, o) => cp.execFileSync(bin, isTmux(bin) ? ['-L', SOCK, ...args] : args, { ...(o || {}), env: { ...((o && o.env) || ENV), TMUX: '', TMUX_PANE: '' } }),
  execFile: (bin, args, o, cb) => /osascript$/.test(bin) ? fakeOsa(typeof o === 'function' ? {} : o, cb || o) : cp.execFile(bin, isTmux(bin) ? ['-L', SOCK, ...args] : args, o, cb),
  ipcMain: { handle: (n, f) => { handlers[n] = f; }, on: (n, f) => { handlers[n] = f; } },
  ptys: new Map(), lastSnap: { sessions: [] },
  app: { getPath: () => TMP }, core: { findTranscript: () => null },
  require: m => m === './auto-prompts' ? { log() { } } : require(m.startsWith('./') ? path.join(ROOT, m) : m),
};
vm.createContext(box);
const api = vm.runInContext(src.slice(a, b) + '\n;({ sendToSession, extSend, claudeDraft, paneChoice, newestOf: typeof newestOf === "function" ? newestOf : null, sentState: typeof sentState === "function" ? sentState : null })', box, { filename: 'main.js(send block)' });

// ---- fake sessions in panes of the test server
let n = 0;
function pane(fakeArgs = [], session = 'base') {
  const name = 'p' + (++n), log = path.join(TMP, name + '.jsonl');
  const q = x => "'" + String(x).replace(/'/g, "'\\''") + "'";
  const id = tm('new-window', '-d', '-t', session + ':', '-n', name, '-P', '-F', '#{pane_id}', [q(process.env.PYTHON || 'python3'), q(FAKE), '--log', q(log), ...fakeArgs.map(q)].join(' ')).trim();
  const [pid, tty] = tm('display', '-p', '-t', id, '#{pane_pid}|#{pane_tty}').trim().split('|');
  return { id, log, tty, pid: +pid, sid: 'sid-' + name, name };
}
async function ready(p) { for (let i = 0; i < 100; i++) { if ((tm('capture-pane', '-p', '-t', p.id) || '').includes('\u276f')) return; await sleep(50); } }
const events = p => { try { return fs.readFileSync(p.log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
const submits = p => events(p).filter(e => e.k === 'submit').map(e => e.text);
function snap(...ps) { box.lastSnap = { sessions: ps.map(p => ({ sid: p.sid, name: p.sname || p.name, pid: p.spid || p.pid, pane: p.id, tty: p.tty, kind: 'cli', startedAt: p.startedAt || 0 })) }; }

function bigText(N = 6000) {
  const parts = ['Relay test: 한국어 문장과 English words mixed together. ', 'emoji 😀🎉👍🏽🇰🇷 ', 'shell $HOME $(id -u) `whoami` ', 'quotes "double" \'single\' ',
    'back\\slash \\n \\\\ \\t ', 'tab\there\t', 'percent %s %d 100% ', 'glob * ? [a-z] {x,y} ~ ', 'redirect > < >> | & ; ', 'hash # bang ! caret ^ ', '\n',
    '/slash at a line start\n', '- dash list item\n', '  indented line\n', '@mention <tag> &amp; \u00a0nbsp\u200bzwsp '];
  let s = '', i = 0; while (s.length < N) s += parts[i++ % parts.length];
  return Array.from(s).slice(0, N).join('').replace(/\n+$/, '') + 'END';
}

(async () => {
  tm('kill-server');
  tm('-f', '/dev/null', 'new-session', '-d', '-s', 'base', '-x', '200', '-y', '50', 'sleep 100000');
  const msg = bigText();
  try {
    let p = pane(); await ready(p); snap(p);
    let r = await api.sendToSession(p.sid, msg, { human: true });
    check('sendToSession: 6,000 mixed characters arrive exactly once, byte for byte', r.ok !== false && JSON.stringify(submits(p)) === JSON.stringify([msg]), { r, got: submits(p).map(x => x.length) });

    p = pane(['--settle-ms', '1500']); await ready(p); snap(p);
    r = await api.sendToSession(p.sid, msg, {});
    check('same when the first Enter after the paste is lost: exactly once', r.ok !== false && JSON.stringify(submits(p)) === JSON.stringify([msg]), { r, got: submits(p).map(x => x.length) });

    p = pane(); await ready(p); snap(p);
    const shorts = ['- dash list item', '-t %0 not an option', '/rename Test Name', '$HOME `id` "q" \\ end $(x)', 'emoji 😀 한국어 문장', 'a\ttab inside', '!not a shell command', '# not a memory note', '한'.repeat(300)];
    const rs = []; for (const t of shorts) rs.push(await api.sendToSession(p.sid, t, { human: true }));
    const got = submits(p);
    check('short texts: leading "-", "/", shell characters, a tab, emoji, 300 Korean characters arrive unchanged',
      rs.every(x => x.ok !== false) && JSON.stringify(got) === JSON.stringify(shorts), { rs: rs.map(x => x.ok === false ? x.err.slice(0, 80) : 'ok'), got });

    p = pane(); await ready(p); snap(p);
    const tap = 'double tap: this goes once';
    const [r1, r2] = await Promise.all([api.sendToSession(p.sid, tap, { human: true }), api.sendToSession(p.sid, tap, { human: true })]);
    check('a double tap (same text twice at once): delivered once, both callers told ok', r1.ok !== false && r2.ok !== false && JSON.stringify(submits(p)) === JSON.stringify([tap]), { r1, r2, got: submits(p) });

    p = pane(); await ready(p); snap(p);
    const A = 'phone message A ' + 'a'.repeat(30), B = 'relay message B ' + 'b'.repeat(30);
    const [ra, rb] = await Promise.all([api.sendToSession(p.sid, A, { human: true }), api.sendToSession(p.sid, B, {})]);
    check('two different senders at once: two separate prompts, none merged', ra.ok !== false && rb.ok !== false && JSON.stringify(submits(p).sort()) === JSON.stringify([A, B].sort()), { ra, rb, got: submits(p) });

    p = pane(); await ready(p); snap(p);
    const C = 'wake line C ' + 'c'.repeat(30), D = 'relay line D ' + 'd'.repeat(30);
    const [rc, rd] = await Promise.all([api.sendToSession(p.sid, C, {}), api.sendToSession(p.sid, D, {})]);
    check('two automatic sends at once: two separate prompts, none merged', rc.ok !== false && rd.ok !== false && JSON.stringify(submits(p).sort()) === JSON.stringify([C, D].sort()), { rc, rd, got: submits(p) });

    p = pane(['--choice']); await ready(p); snap(p);
    r = await handlers['ext:send']({}, p.tty, 'hello from the desktop room');
    const ch = events(p).filter(e => e.k === 'choice');
    check('desktop room while a pick-one question is open: refused, no option picked', r.ok === false && ch.length === 0 && submits(p).length === 0, { r, ch });

    p = pane(['--draft', 'half typed by a person']); await ready(p); snap(p);
    r = await api.sendToSession(p.sid, 'an automated line', { now: true });
    check('automation with a draft in the box: refused at once, draft kept, nothing merged',
      r.ok === false && submits(p).length === 0 && api.claudeDraft(p.id) === 'half typed by a person', { r, got: submits(p), d: api.claudeDraft(p.id) });

    p = pane(); await ready(p); snap(p);
    tm('copy-mode', '-t', p.id);
    r = await api.sendToSession(p.sid, 'quick reply while the pane was scrolled', { human: true });
    check('pane in copy mode: the short message arrives whole', r.ok !== false && JSON.stringify(submits(p)) === JSON.stringify(['quick reply while the pane was scrolled']), { r, got: submits(p) });

    p = pane(['--settle-ms', '6000']); await ready(p); snap(p);
    const pr = api.sendToSession(p.sid, 'y'.repeat(1200) + ' end', {});
    await sleep(1500); tm('kill-pane', '-t', p.id);
    r = await pr;
    check('pane killed mid-send: reported as not delivered', r.ok === false && submits(p).length === 0, { r });

    p = pane(); await ready(p);
    const other = pane(); await ready(other);
    p.spid = 999999; snap(p); box.lastSnap.sessions[0].tty = other.tty; box.lastSnap.sessions[0].pane = other.id;   // the session ended; its tty now belongs to another pane
    r = await api.sendToSession(p.sid, 'meant for a session that just ended', { human: true });
    check('a session that ended (its tty reused by another pane): refused, the other session gets nothing', r.ok === false && submits(other).length === 0, { r, got: submits(other) });

    if (!fs.existsSync(PI)) console.log('SKIP Mesh and pane_inject.py at the same moment (no pane_inject.py here; set PANE_INJECT)');
    else { p = pane(); await ready(p); snap(p);
    const M = 'from Mesh ' + 'm'.repeat(40), S = 'from a script ' + 's'.repeat(40);
    const child = cp.spawn(process.env.PYTHON || 'python3', [PI, p.id, '--wait', '30'], { env: ENV });
    child.stdin.end(S);
    const exit = new Promise(res => child.on('exit', c => res(c)));
    const [rm, ce] = await Promise.all([api.sendToSession(p.sid, M, { human: true }), exit]);
    check('Mesh and pane_inject.py at the same moment: two separate prompts', rm.ok !== false && ce === 0 && JSON.stringify(submits(p).sort()) === JSON.stringify([M, S].sort()), { rm, ce, got: submits(p) }); }

    const L = [{ sid: 'old', name: 'Main', startedAt: 1 }, { sid: 'new', name: 'Main', startedAt: 5 }, { sid: 'x', name: 'Other', startedAt: 9 }];
    const g = api.newestOf ? api.newestOf(L, x => x.name === 'Main') : L.find(x => x.name === 'Main');
    check('report target: of two live sessions with the same name, the newest gets it', g && g.sid === 'new', { g });

    p = pane(); await ready(p); snap(p);
    const [i1, i2] = [await api.sendToSession(p.sid, 'with an id', { human: true, id: 'm-1' }), await api.sendToSession(p.sid, 'with an id', { human: true, id: 'm-1' })];
    check('a retry with the same message id after it went through: not sent again', i1.ok !== false && i2.ok !== false && submits(p).length === 1, { i1, i2, got: submits(p) });

    p = pane(); await ready(p); snap(p); let mixed = 0; const all = [];
    for (let k = 0; k < 3; k++) { const m = [1, 2, 3, 4, 5, 6].map(i => `round ${k} message ${i}`); all.push(...m); await Promise.all(m.map(t => api.sendToSession(p.sid, t, { human: true }))); }
    check('six quick messages of yours arrive in the order you sent them (3 rounds)', JSON.stringify(submits(p)) === JSON.stringify(all), { got: submits(p) });

    p = pane(['--draft', 'half typed by a person']); await ready(p); snap(p);
    const auto = api.sendToSession(p.sid, 'an automated line that waits for the box', {}); await sleep(600);
    const tq = Date.now(), yours = await api.sendToSession(p.sid, 'your own message', { human: true }), took = Date.now() - tq; await auto;
    check('your message does not wait behind an automated one that waits for your half-typed text', yours.ok !== false && took < 30000 && JSON.stringify(submits(p)) === JSON.stringify(['your own message', 'an automated line that waits for the box']), { took, got: submits(p) });

    p = pane(); await ready(p); snap(p);
    await Promise.all([api.sendToSession(p.sid, 'ok', { human: true, id: 'a-1' }), api.sendToSession(p.sid, 'ok', { human: true, id: 'a-2' }), api.sendToSession(p.sid, 'ok', { human: true, id: 'a-2' })]);
    check('the same words under two message ids are two messages, under one id they are one', submits(p).length === 2, { got: submits(p) });

    // a session in a Terminal.app tab (no pane of ours has its tty)
    box.lastSnap = { sessions: [{ sid: 'sid-tab', name: 'Tab', pid: process.pid, tty: '/dev/ttys987', kind: 'cli', startedAt: 1 }] }; const tab = (t, id) => Promise.race([api.sendToSession('sid-tab', t, { human: true, id }), sleep(3000).then(() => 'never')]);
    osa.says = 'notfound'; const t1 = await tab('to a tab that is gone', 't-1'); check('no terminal found: that is not sent, with the reason', t1.ok === false && t1.out === 'notfound' && /not found/.test(t1.err), t1);
    const st1 = api.sentState ? await api.sentState('sid-tab', 't-1') : null; osa.says = ''; const n0 = osa.calls, t2 = await tab('to a tab that is gone', 't-1'), t3 = await tab('to a tab that is gone', 't-1');
    check('a refused message tries again under its own id, and once it is in it is not sent again', t2.ok === true && t3.ok === true && osa.calls === n0 + 1, { t2, t3, calls: osa.calls - n0 });
    const st2 = api.sentState ? await api.sentState('sid-tab', 't-1') : null, st3 = api.sentState ? await api.sentState('sid-tab', 'other') : null; check('it can be asked whether a message arrived: refused no, sent yes, unknown no', JSON.stringify([st1, st2, st3]) === JSON.stringify([{ known: false, ok: false }, { known: true, ok: true }, { known: false, ok: false }]), [st1, st2, st3]);
    osa.says = 'hang'; const h1 = await tab('while Terminal hangs', 't-2'); osa.says = ''; const h2 = await tab('the next one', 't-3');
    check('a Terminal that does not answer: not sent after the time limit, and the next message goes out', h1.ok === false && /did not answer/.test(h1.err) && h2.ok === true, { h1, h2 });
  } finally {
    tm('kill-server');
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { }
  }
  const bad = results.filter(x => !x[1]).length;
  console.log(`${results.length - bad} passed, ${bad} failed`);
  process.exit(bad ? 1 : 0);
})().catch(e => { console.log('FAIL crashed: ' + (e && e.stack || e)); tm('kill-server'); process.exit(1); });
