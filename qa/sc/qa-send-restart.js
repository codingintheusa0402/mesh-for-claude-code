#!/usr/bin/env node
// A message with an id goes in exactly once, also when the app dies while it types it. The send code of main.js runs in a child process that
// is killed at a random moment; a new one gets the same message with the same id, as a phone does that never heard the answer (some of those
// are killed too). Real tmux on a throwaway socket, sessions are fake_claude.py with a transcript. No network, no model.
// Usage: node qa/sc/qa-send-restart.js [rounds]      (MAIN_JS=<path> tests another copy of main.js; SEED=<n>)
'use strict';
const fs = require('fs'), path = require('path'), os = require('os'), vm = require('vm'), cp = require('child_process');
const ROOT = path.resolve(__dirname, '..', '..'), SOCK = 'mesh-test-sendrestart';
const TMUXBIN = ['/opt/homebrew/bin/tmux', '/usr/local/bin/tmux', '/usr/bin/tmux'].find(p => fs.existsSync(p)) || 'tmux';
if (process.argv[2] === 'child') {                                  // one run of the app: send (or ask), say the answer, end
  const c = JSON.parse(process.argv[3]), src = fs.readFileSync(process.env.MAIN_JS || path.join(ROOT, 'main.js'), 'utf8'), isTmux = b => /(^|\/)tmux$/.test(String(b));
  const a = src.indexOf('// ---------------- control of sessions running in Terminal.app'), b = src.indexOf("ipcMain.handle('dlg:dir'");
  const box = { fs, path, os, Buffer, console: { log() { }, warn() { }, error() { } }, setTimeout, clearTimeout, process, IS_WIN: false, HOME: c.dir, ptys: new Map(), ipcMain: { handle() { }, on() { } },
    execFileSync: (bin, args, o) => cp.execFileSync(bin, isTmux(bin) ? ['-L', SOCK, ...args] : args, { ...(o || {}), env: { ...process.env, TMUX: '', TMUX_PANE: '' } }), execFile: (bin, args, o, cb) => cp.execFile(bin, isTmux(bin) ? ['-L', SOCK, ...args] : args, o, cb),
    app: { getPath: () => c.dir }, core: { findTranscript: () => c.tr }, lastSnap: { sessions: [{ sid: c.sid, name: 'P', pid: c.pid, pane: c.pane, tty: c.tty, kind: 'cli', startedAt: 0 }] },
    require: m => m === './auto-prompts' ? { log() { } } : require(m.startsWith('./') ? path.join(ROOT, m) : m) };
  vm.createContext(box); const api = vm.runInContext(src.slice(a, b) + '\n;({ sendToSession, sentState })', box);
  (c.ask ? api.sentState(c.sid, c.id) : api.sendToSession(c.sid, c.text, { human: true, id: c.id })).then(r => { process.stdout.write(JSON.stringify(r) + '\n'); setTimeout(() => process.exit(0), c.ask ? 0 : 30); });
  return;
}
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-re-')), ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !['TMUX', 'TMUX_PANE'].includes(k)));
Object.assign(ENV, { PANE_INJECT_TMUX_L: SOCK, MESH_PANE_LOCK_DIR: path.join(TMP, 'locks'), LANG: 'en_US.UTF-8', LC_CTYPE: 'en_US.UTF-8' });
const tm = (...a) => { try { return cp.execFileSync(TMUXBIN, ['-L', SOCK, ...a], { env: ENV, stdio: ['ignore', 'pipe', 'ignore'] }).toString(); } catch { return null; } };
const sleep = ms => new Promise(r => setTimeout(r, ms)), ROUNDS = +process.argv[2] || 24;
let seed = +process.env.SEED || 5; const rnd = n => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648 * n;
const run = (c, killAt) => new Promise(res => { const p = cp.spawn(process.execPath, [__filename, 'child', JSON.stringify(c)], { env: ENV, stdio: ['ignore', 'pipe', 'inherit'] }); let o = ''; p.stdout.on('data', d => o += d);
  const t = killAt == null ? null : setTimeout(() => p.kill('SIGKILL'), killAt); p.on('close', () => { clearTimeout(t); let r = null; try { r = JSON.parse(o.trim().split('\n').pop()); } catch { } res(r); }); });
(async () => {
  tm('new-session', '-d', '-s', 'base', '-x', '150', '-y', '40', 'sleep 9999'); const P = [];
  for (let i = 0; i < 3; i++) { const log = path.join(TMP, i + '.log'), tr = path.join(TMP, `sid-${i}.jsonl`), dir = path.join(TMP, 'data' + i); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(tr, '');
    const id = tm('new-window', '-d', '-t', 'base:', '-P', '-F', '#{pane_id}', `python3 '${path.join(__dirname, 'fake_claude.py')}' --log '${log}' --transcript '${tr}'`).trim(), [pid, tty] = tm('display', '-p', '-t', id, '#{pane_pid}|#{pane_tty}').trim().split('|');
    P.push({ pane: id, pid: +pid, tty, sid: 'sid-' + i, log, tr, dir }); }
  await sleep(900); const all = [], one = async i => { const p = P[i % 3], long = rnd(1) < .4, text = `message ${i} of the test${long ? ' ' + 'long text '.repeat(300) : ''}${rnd(1) < .3 ? '\nsecond line' : ''}`, c = { ...p, id: 'm' + i, text }; all.push({ p, text, i });
    const T = [], go = async k => { const t0 = Date.now(), r = await run(c, k); T.push(`${new Date(t0).toISOString().slice(17, 23)}+${Date.now() - t0}${k == null ? '' : ' kill@' + Math.round(k)} ${r ? JSON.stringify(r) : '-'}`); return r; }; all.at(-1).trace = T; let r = await go(rnd(1700)), tries = 1; const asked = r ? null : await run({ ...c, ask: true }); while (!(r && r.ok) && tries < 9) { r = await go(rnd(1) < .3 ? rnd(1700) : null); tries++; } const e = all.find(m => m.i === i); Object.assign(e, { ok: !!(r && r.ok), asked, err: r && r.err, tries }); };
  for (let i = 0; i < ROUNDS; i += 3) await Promise.all([0, 1, 2].map(k => one(i + k)));      // three sessions side by side, one message at a time in each
  await sleep(400); let twice = 0, never = 0, other = 0, wrong = 0;
  for (const m of all) { const n = fs.readFileSync(m.p.log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(e => e.k === 'submit' && e.text.startsWith(`message ${m.i} of`)); if (n.length > 1) { twice++; if (process.env.V) console.log('TWICE', m.i, m.tries, JSON.stringify(m.asked), 'want', m.text.length, 'got', n.map(e => e.text.length + '@' + (e.t || '')), JSON.stringify(fs.readFileSync(path.join(TMP, m.p.sid + '.jsonl'), 'utf8').split('\n').filter(l => l.includes(`message ${m.i} of`)).map(l => [l.slice(0, 70), l.length])), m.trace); } if (!n.length) never++; if (!m.ok) wrong++;
    if (n[0] && n[0].text.replace(/\s+/g, ' ').trim() !== m.text.replace(/\s+/g, ' ').trim()) other++; }
  const cutIn = all.filter(m => m.asked && m.asked.known).length, cutOut = all.filter(m => m.asked && !m.asked.known).length;
  // the same words under two ids are two messages; a second restart later the ids are still known
  const p = P[0], a = await run({ ...p, id: 'x1', text: 'ok' }), b = await run({ ...p, id: 'x2', text: 'ok' }), again = await run({ ...p, id: 'x1', text: 'ok' }), st = await run({ ...p, id: 'x2', ask: true }), no = await run({ ...p, id: 'x9', ask: true }); await sleep(200);
  const oks = fs.readFileSync(p.log, 'utf8').split('\n').filter(l => /"k": "submit", "text": "ok"/.test(l)).length;
  tm('kill-window', '-a', '-t', 'base:0'); for (const x of P) try { process.kill(x.pid); } catch { } const base = tm('display', '-p', '-t', 'base:', '#{pane_pid}'); if (base) try { process.kill(+base.trim()); } catch { }
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`${ROUNDS} messages, the app killed while sending: twice ${twice}, never ${never}, changed ${other}, no answer in the end ${wrong} (asked after the kill: ${cutIn} were in, ${cutOut} were not)`);
  if (process.env.V) for (const m of all) console.log(m.i, m.p.sid, m.text.length, m.ok, m.tries, m.err || '', JSON.stringify(m.asked));
  const pass = !twice && !never && !other && !wrong && a.ok && b.ok && again.ok && again.again === true && oks === 2 && st.known && !no.known;
  if (!pass) console.log(JSON.stringify({ a, b, again, oks, st, no })); console.log(pass ? '1 passed, 0 failed' : '0 passed, 1 failed'); process.exit(pass ? 0 : 1);
})();
