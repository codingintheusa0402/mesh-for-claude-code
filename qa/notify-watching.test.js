// A finished / error / waiting banner is shown once per event, and NOT for the session you are looking at (window focused and that
// session open). Runs notifyTransitions() from renderer/app.js with stubbed globals. Run: node qa/notify-watching.test.js
'use strict';
const fs = require('fs'), path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
const i = src.indexOf('function notifyTransitions()'), j = src.indexOf('\n}\n', i) + 3;
const body = src.slice(i, j);
let fail = 0; const ck = (n, c) => { if (!c) { fail++; console.log('FAIL', n); } };
function run(focused, selected) {
  const shown = [], prev = new Map([['a', 'working'], ['b', 'working'], ['c', 'working']]), done = new Set();
  const env = { snap: { sessions: [{ sid: 'a', name: 'A', health: 'idle', todayTok: 5 }, { sid: 'b', name: 'B', health: 'error', lastError: 'boom' }, { sid: 'c', name: 'C', health: 'waiting' }] },
    doneSids: done, saveDone() { }, renderList() { }, seen() { }, prevHealth: prev, bell: true, selected, activeTerm: null, fmtTok: n => String(n),
    document: { hasFocus: () => focused, body: { dataset: {} } }, window: { api: { notify: (t, b) => shown.push(t + '|' + b) } } };
  new Function(...Object.keys(env), body + '\nnotifyTransitions(); notifyTransitions();')(...Object.values(env));
  return shown;
}
let s = run(false, 'a'); ck('window not focused: 3 banners, once each', s.length === 3 && s[0].startsWith('✓ A') && s[1].startsWith('⚠ B|boom') && s[2].startsWith('… C'));
s = run(true, 'a'); ck('watching A: no banner for A, the others still come', s.length === 2 && !s.some(x => x.includes('A|')) && s.some(x => x.startsWith('⚠ B')));
s = run(true, 'zzz'); ck('focused but another session open: 3 banners', s.length === 3);
console.log(`notify QA: ${fail ? fail + ' fail' : 'all pass'}`); process.exit(fail ? 1 : 0);
