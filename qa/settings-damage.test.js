// Damaged settings files (cut JSON, empty, wrong types): the app still starts, the unreadable file is kept as a copy, one alert says so.
// Run: node qa/settings-damage.test.js
'use strict';
const H = require('./refresh-harness'), fs = require('fs'), path = require('path');
const { makeWorld, clock, setProcs, writeLocal } = H;
let pass = 0, fail = 0; const ck = (n, c) => { if (c) pass++; else { fail++; console.log('FAIL', n); } };
const good = JSON.stringify({ enabled: true, time: '05:00', sessions: { Keep: 'exclude' }, last: {} });
const cases = { 'cut JSON': good.slice(0, 30), 'empty': '', 'a list': '[1,2]', 'null': 'null', 'a number': '7', 'sessions is a list': '{"enabled":true,"sessions":["a"]}', 'sessions is text': '{"sessions":"abc"}' };
if (process.argv[2] === '--child') {
  (async () => { setProcs(); clock.clear(); clock.at('10:00'); const W = makeWorld(); W.R.set({ enabled: true }); W.add('Big', { ctx: 350e3 }); await W.tick(3);
    console.log(JSON.stringify({ spawned: W.spawned.length, cantRead: W.alerts.filter(a => /team settings cannot be read/.test(a.title)).length })); process.exit(0); })();
} else (async () => {
  for (const [name, text] of Object.entries(cases)) {
    setProcs(); clock.clear(); clock.at('10:00'); writeLocal();
    const W = makeWorld(), f = path.join(W.userData, 'session-refresh.json'); fs.writeFileSync(f, text); W.restart();
    ck(name + ': starts', !!W.T.cfg()); ck(name + ': a copy of the file is kept', fs.existsSync(f + '.unreadable') && fs.readFileSync(f + '.unreadable', 'utf8') === text);
    ck(name + ': one alert says so', W.alerts.filter(a => /cannot be read/.test(a.title)).length === 1);
    ck(name + ': no garbage session names', !Object.keys(W.T.cfg().sessions).some(k => /^\d+$/.test(k)));
  }
  setProcs(); clock.clear(); clock.at('10:00'); writeLocal(); const W = makeWorld(); fs.writeFileSync(path.join(W.userData, 'session-refresh.json'), good); W.restart();
  ck('good file: no alert, data kept', W.alerts.length === 0 && W.T.cfg().sessions.Keep === 'exclude');
  // the team file (local/session-refresh.json: the exclude list and caps) cannot be read: nothing is refreshed, one alert, never "nothing is excluded".
  // It is read once when the module loads, so each case is a run of its own.
  const cp = require('child_process');
  for (const [name, text] of Object.entries({ cut: '{"ctxCap": 2200', empty: '', list: '[1]', fine: null })) {
    const r = cp.spawnSync(process.execPath, [__filename, '--child'], { encoding: 'utf8', env: { ...process.env, ...(text === null ? {} : { QA_LOCAL_TEXT: text }) } });
    const o = (r.stdout || '').trim().split('\n').pop(); let j = {}; try { j = JSON.parse(o); } catch { }
    if (text === null) ck('team file fine: refreshed, no alert', j.spawned === 1 && j.cantRead === 0); else { ck('team file ' + name + ': no refresh', j.spawned === 0); ck('team file ' + name + ': one alert', j.cantRead === 1); }
  }
  console.log(`settings damage QA: ${pass} pass, ${fail} fail`); process.exit(fail ? 1 : 0);
})().catch(e => { console.log('FAIL', e.stack); process.exit(1); });
