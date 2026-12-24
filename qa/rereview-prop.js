// The hand-over as a property over RANDOM event orders with one to three things going wrong (P1 of refreshfix.test.js has
// exactly one, plus a restart 20 s later). Snapshots are new objects at every look, as in the app. Exit code 1 when an order
// breaks the invariant or ends in silence.
// Run: node qa/rereview-prop.js [runs] [seed] [seconds]    seconds: no new order is started after that long
//      MORE=1: three more things that go wrong (a script's message in the new window before the hand-over, a long silent
//      tool in the first turn, two restarts); PLAN=<point:ms:extra s:act,...> SHOW=1: one order with its events and log
'use strict';
const H = require('./refresh-harness'), fs = require('fs'), path = require('path');
const { makeWorld, clock, later, touch, setProcs, P } = H;
const RUNS = +process.argv[2] || 600, SECS = +process.argv[4] || Infinity, T0 = performance.now(); let seed = +process.argv[3] || 1224;
const rnd = () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
const pick = a => a[Math.floor(rnd() * a.length)];
const POINTS = [['handoff', 0], ['loaded', 0], ['verify', 0], ['go', 0], ['go', 30e3], ['go', 95e3], ['remap', 0]];
const ACTS = ['oldDies', 'newDies', 'newError', 'newSilent', 'newAsks', 'oldWakesShort', 'oldWakesLong', 'oldPid', 'guardBusy', 'restart', 'oldMissed', 'newMissed'].concat(process.env.MORE ? ['scriptWork', 'newQuiet', 'restartTwice'] : []);
const line = (W, sid, content) => { fs.appendFileSync(W.tfile(sid), JSON.stringify({ type: 'assistant', message: { model: 'claude-x', content }, timestamp: new Date().toISOString() }) + '\n'); touch(W.tfile(sid)); };
async function run(plan) {
  const ld = fs.mkdtempSync(P('lk-')), lock = path.join(ld, 'job.lock'), N = 'Prot';
  const W = makeWorld({ protect: { [N]: { quietMin: 0, locks: [path.join(ld, '*.lock')] } } }); W.R.set({ enabled: true }); W.killCheck = true; W.hide = new Set();
  W.ctx.getSnap = () => ({ sessions: W.sessions.filter(x => !W.hide.has(x.sid)).map(x => ({ ...x })) });
  const log0 = W.log(N).length;      // the log file is shared by all orders
  const s = W.add(N); s.ctx = 400e3; let asks = false, quiet = false; const odd = [];
  const old = () => W.sessions.find(x => x.name === N && x.role === 'old'), neu = () => W.sessions.find(x => x.name === N && x.role === 'new');
  const idle = () => { if (W.dead) return !fs.existsSync(path.join(W.userData, 'refresh-journal.json')); try { return !W.R.settings().running; } catch { return false; } };      // no refresh runs: what dies now is not the refresh's business
  const act = {
    oldDies() { const o = old(); if (o) { if (idle()) W.late = true; W.sessions = W.sessions.filter(x => x !== o); W.events.push('die:old'); } },
    newDies() { const n = neu(); if (n) { if (idle()) W.late = true;   /* the refresh was over */ W.sessions = W.sessions.filter(x => x !== n); W.events.push('die:new'); } },
    newError() { const n = neu(); if (!n) W.fresh.first = 'error'; else if (!W.live.has(n.sid)) n.first = 'error'; else { W.say(n.sid, 'API Error: 529 overloaded', { synthetic: true }); n.health = 'idle'; } },
    newSilent() { const n = neu(); if (!n) W.fresh.first = 'silent'; else if (!W.live.has(n.sid)) n.first = 'silent'; },
    newAsks() { const n = neu(); if (n && W.live.has(n.sid)) { line(W, n.sid, [{ type: 'tool_use', name: 'AskUserQuestion', input: {} }]); n.health = 'waiting'; n.status = 'waiting'; } else { asks = true; if (n) n.first = 'silent'; else W.fresh.first = 'silent'; } },
    oldWakesShort() { const o = old(); if (!o) return; o.health = 'working'; W.say(o.sid, 'reminder: checked the queue'); later(60e3, () => { o.health = 'idle'; }); },
    oldWakesLong() { const o = old(); if (!o) return; o.health = 'working'; W.say(o.sid, 'reminder: long job'); later(25 * 60e3, () => { o.health = 'idle'; }); },
    oldPid() { const o = old(); if (o) { o.pid += 77; } },   // before the go-ahead: the refresh compares with the process at the go-ahead
    guardBusy() { fs.writeFileSync(lock, 'x'); later(2 * 3600e3, () => { try { fs.unlinkSync(lock); } catch { } }); },
    restart() { W.crash(); },
    restartTwice() { W.crash(); later(100e3, () => W.crash()); },
    scriptWork() { const n = neu(); if (!n || W.live.has(n.sid)) return; n.health = 'working'; n.status = 'busy'; line(W, n.sid, [{ type: 'tool_use', name: 'Bash', input: {} }]); later(15 * 60e3, () => { n.health = 'idle'; n.status = 'idle'; }); },
    newQuiet() { const n = neu(); if (!n) return; if (!W.live.has(n.sid)) { n.first = 'silent'; quiet = true; } },
    oldMissed() { const o = old(); if (o) { W.hide.add(o.sid); later(6e3, () => W.hide.delete(o.sid)); } },
    newMissed() { const n = neu(); if (n) { W.hide.add(n.sid); later(6e3, () => W.hide.delete(n.sid)); } },
  };
  const first = new Set();
  W.onGo = n => { if (quiet && n.first === 'silent') { quiet = false; n.health = 'working'; n.status = 'busy'; later(20e3, () => line(W, n.sid, [{ type: 'tool_use', name: 'Bash', input: {} }])); later(6 * 60e3, () => { n.health = 'quiet'; });
      later(24 * 60e3, () => { W.say(n.sid, 'The long job is done.'); n.health = 'idle'; n.status = 'idle'; }); }
    if (asks && n.first === 'silent') { asks = false; n.health = 'working'; later(20e3, () => { line(W, n.sid, [{ type: 'tool_use', name: 'AskUserQuestion', input: {} }]); n.health = 'waiting'; n.status = 'waiting'; }); } W.fresh = {}; };
  W.onEvent = e => {
    if ((e === 'exit:old' || e === 'kill:old') && !W.events.includes('die:new')) { const n = neu(); if (n && n.health === 'waiting' && n.status === 'waiting') odd.push('old closed while the new one waits at a question'); }
    if (first.has(e)) return; first.add(e);
    for (const x of plan) if (x.at[0] === e) later((x.at[1] || 1) + x.extra, () => { W.events.push('X:' + x.d); act[x.d](); });
  };
  await W.tick(); await W.tick(40); for (let i = 0; i < 66; i++) { clock.add(9 * 60e3); await W.tick(); }
  if (process.env.SHOW) { console.log('  events:', W.events.join(' ')); console.log('  log:\n    ' + W.log(N).filter(l => /DONE|FAIL|KEEP|ERR|RECOV|START|HOLD/.test(l)).slice(0, 9).map(l => l.slice(0, 190)).join('\n    ')); console.log('  alerts:', JSON.stringify(W.alerts.map(a => a.title))); }
  const ev0 = W.events, alive = W.sessions.filter(x => x.name === N), ev = W.events, told = W.alerts.map(a => a.title + ' ' + a.body).join(' | ');
  const pidAt = ev0.indexOf('X:oldPid'), pidInAttempt = ev0.some((e, k) => e === 'kill:new' && pidAt >= 0 && pidAt < k && pidAt > ev0.lastIndexOf('handoff', k));   // changed in the attempt that closed the new one
  const out = [...new Set(W.violations.filter(v => !/another process now/.test(v) || pidInAttempt).map(v => v.replace(/ "Prot"/g, '')))].concat([...new Set(odd)]);
  if (alive.length > 1) out.push(W.alerts.length ? 'two copies after 12 h (an alert went out)' : 'two copies after 12 h, nobody told');
  const closedOld = ev.findIndex(e => e === 'exit:old' || e === 'kill:old'), dn = ev.indexOf('die:new');
  if (ev.lastIndexOf('kill:new') >= 0 && ev.indexOf('die:old') > ev.lastIndexOf('kill:new')) return { out, tag: plan.map(x => x.d).join(), alive: [], alerts: [] };   // the old one ended by itself after a refresh that was over: not the refresh's business
  if (W.zombies) out.push('a crashed copy went on (harness)');
  if (!alive.length && !W.late && !(closedOld >= 0 && dn > closedOld) && !/not running|reopen it|waits for you/i.test(told)) out.push('no copy left, nobody told that it is not running');
  return { out, tag: plan.map(x => `${x.at[0]}${x.at[1] ? '+' + x.at[1] / 1000 : ''}+${Math.round(x.extra / 1000)}s ${x.d}`).join(', '), alive: alive.map(x => x.role), alerts: W.alerts.map(a => a.title), rep: Math.max(0, ...Object.values(W.alerts.reduce((c, a) => (c[a.title] = (c[a.title] || 0) + 1, c), {}))) };
}
let stuck = null, done = false;
process.on('beforeExit', () => { if (stuck) { const f = stuck; stuck = null; f(); setTimeout(() => { }, 1); } else if (!done) { console.log('ENDED EARLY, no result'); process.exit(3); } });
(async () => {
  const sum = {}, ex = {}; let bad = 0, hard = 0, runs = 0, most = 0, mostTag = '', rep = 0;
  for (let i = 0; i < RUNS && (performance.now() - T0) / 1000 < SECS; i++) {
    if (process.env.PLAN) { clock.clear(); setProcs(); const plan = process.env.PLAN.split(',').map(x => { const [e, ms, extra, d] = x.split(':'); return { at: [e, +ms], extra: +extra * 1000 + 1, d }; }); done = true; console.log('PLAN', process.env.PLAN); const r = await run(plan); console.log('  result:', JSON.stringify(r.out), 'alive:', JSON.stringify(r.alive)); process.exit(0); }
    clock.clear(); setProcs(); const n = 1 + Math.floor(rnd() * 3), plan = []; for (let k = 0; k < n; k++) plan.push({ at: pick(POINTS), d: pick(ACTS), extra: Math.floor(rnd() * 12) * 5e3 + 1 });
    const tagOf = () => plan.map(x => `${x.at[0]}${x.at[1] ? '+' + x.at[1] / 1000 : ''}+${Math.round(x.extra / 1000)}s ${x.d}`).join(', ');
    let r; try { r = await Promise.race([run(plan), new Promise(res => { stuck = () => res({ out: ['STUCK (a promise never settled)'], tag: tagOf() }); })]); stuck = null; } catch (e) { r = { out: ['threw ' + e.message.slice(0, 80)], tag: plan.map(x => x.d).join() }; }
    runs++; rep = Math.max(rep, r.rep || 0); if ((r.alerts || []).length > most) { most = r.alerts.length; mostTag = r.tag; }
    const o = r.out.filter(x => !/an alert went out/.test(x)); if (r.out.length) bad++; if (o.length) hard++;
    for (const x of r.out) { sum[x] = (sum[x] || 0) + 1; if (!ex[x] || r.tag.length < ex[x].length) ex[x] = r.tag; }
  }
  console.log(`${runs} random event orders (seed ${process.argv[3] || 1224}${process.env.MORE ? ', with the three extra acts' : ''}): ${hard} break the invariant or stay silent, ${bad - hard} more end with two copies and an alert`);
  for (const [k, v] of Object.entries(sum).sort((a, b) => b[1] - a[1])) console.log(String(v).padStart(5), k, '| shortest:', ex[k]);
  console.log(`most alerts in 12 h of one order: ${most} (${mostTag}); the same title at most ${rep} times`);
  done = true; process.exit(hard ? 1 : 0);
})();
