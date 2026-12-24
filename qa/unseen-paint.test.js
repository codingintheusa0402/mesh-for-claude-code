// The window paints every second while someone can see it, every 10 s while nobody can, at once when it is seen again; notices are never late.
// The real functions of renderer/app.js with a counted page. Run: node qa/unseen-paint.test.js
const fs = require('fs'), path = require('path'), src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
let pass = 0, fail = 0; const ck = (n, c, w) => { if (c) pass++; else { fail++; console.log('FAIL', n, w ?? ''); } };
const a = src.indexOf('const UNSEEN_PAINT_MS'), b = src.indexOf('window.api.onTelemetry(onSnap);'); if (a < 0 || b < 0) { console.log('FAIL the functions are not in app.js'); process.exit(1); }
let now = 1e6, painted = 0, notices = 0, listed = ''; const document = { hidden: false }, viz = { offscreen: false, update: s => { painted++; listed = s.n; } }, el = { style: {} };
const names = ['followSelected', 'renderHeader', 'renderList', 'renderToday', 'renderPanel', 'syncPeerTerms', 'syncTermTitles', 'renderRail', 'renderBoard'], NOP = () => { };
const api = new Function('window', 'document', 'viz', '$', 'Date', 'notifyTransitions', ...names, 'let snap = { sessions: [] };' + src.slice(a, b) + 'return { onSnap, paintSnap };')({}, document, viz, () => el, { now: () => now }, () => notices++, ...names.map(() => NOP));
const run = (s, n0) => { for (let i = 0; i < s; i++) { now += 1000; api.onSnap({ sessions: [], n: n0 + i, ready: true }); } };
run(60, 0); ck('seen: every second', painted === 60, painted); ck('notices every second', notices === 60, notices);
painted = notices = 0; viz.offscreen = true; run(60, 100); ck('nobody at the Mac: 6 times a minute', painted === 6, painted); ck('notices still every second', notices === 60, notices);
painted = 0; viz.offscreen = false; document.hidden = true; run(60, 200); ck('covered window: 6 times a minute', painted === 6, painted);
painted = 0; run(3, 300); document.hidden = false; api.paintSnap(); ck('seen again: the newest picture at once', listed === 302, listed); run(5, 400); ck('and every second from then on', painted >= 6, painted);
ck('both ways of being seen again paint at once', /visibilitychange', \(\) => \{ if \(!document\.hidden && paintedAt\) paintSnap\(\); \}/.test(src) && /flushTerm\(t\); if \(paintedAt\) paintSnap\(\); \} \}\);/.test(src));
// the animated profile pictures: the real timer of renderer/avatars.js, 1 second
{ const av = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'avatars.js'), 'utf8'), i = av.indexOf("  setInterval(() => {\n    if (document.hidden || !sheets.length"), j = av.indexOf('}, 100);', i); let tick = null, moved = 0, unseenNow = false, t = 5e6;
  const pic = { _io: 1, _vis: true, dataset: { n: '20', fps: '10', cols: '5', ph: '0' }, style: { set backgroundPosition(v) { moved++; } } };
  new Function('setInterval', 'document', 'sheets', 'io', 'watched', 'posOf', 'Date', av.slice(i, j + 8))(f => { tick = f; }, { hidden: false, body: { classList: { contains: c => c === 'unseen' && unseenNow } } }, [pic], null, new Set(), (n, c) => n + '/' + c, { now: () => t });
  const sec = () => { moved = 0; for (let k = 0; k < 10; k++) { t += 100; tick(); } return moved; };
  ck('animated pictures move while someone is there', sec() >= 9, moved); unseenNow = true; ck('and stand still when nobody is', sec() === 0, moved); unseenNow = false; ck('and go on after that', sec() >= 9, moved); }
console.log(`unseen paint QA: ${pass} pass, ${fail} fail`); process.exit(fail ? 1 : 0);
