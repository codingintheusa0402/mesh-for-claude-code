// An error nobody caught is written down and the app goes on (Electron's own answer is a window that stops the whole app until someone clicks it
// away). The real function of main.js with a fake process. Run: node qa/uncaught.test.js
const fs = require('fs'), path = require('path'), { EventEmitter } = require('events'), src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
let pass = 0, fail = 0; const ck = (n, c) => { if (c) pass++; else { fail++; console.log('FAIL', n); } };
const a = src.indexOf('function noteUncaught('), b = src.indexOf('\n}\n', a); if (a < 0) { console.log('FAIL no noteUncaught in main.js'); process.exit(1); }
const noteUncaught = new Function(src.slice(a, b + 2) + '; return noteUncaught;')(), P = new EventEmitter(), L = []; let full = false;
noteUncaught(P, m => { if (full) throw new Error('ENOSPC'); L.push(m); });
P.emit('uncaughtException', new Error('no space left on device')); ck('written down', L.length === 1 && /error nobody caught: Error: no space left/.test(L[0]));
const e = new Error('again'); for (let i = 0; i < 250; i++) P.emit('uncaughtException', e); ck('the same one 250 times is 3 lines', L.length === 4 && /\(201 times\)/.test(L[3]));
P.emit('unhandledRejection', 'plain text'); ck('a promise too', /promise nobody waited for: plain text/.test(L[4])); full = true; let threw = 0; try { P.emit('uncaughtException', new Error('x')); } catch { threw = 1; } ck('a log that cannot be written is no second error', !threw);
ck('it starts once the app is ready, and before that Electron shows its window', /app\.whenReady\(\)\.then\(\(\) => setTimeout\(\(\) => noteUncaught\(process/.test(src) && (src.match(/noteUncaught\(/g) || []).length === 2);
console.log(`uncaught QA: ${pass} pass, ${fail} fail`); process.exit(fail ? 1 : 0);
