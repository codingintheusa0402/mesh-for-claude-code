// A copy of session-refresh.js as it was before protected sessions (commit db42a75), for the "unchanged for unprotected sessions" comparison.
// Only test hooks are patched in (the fake clock's sleep, no 60 s timer, tick/refresh/cfg exported); no behaviour change.
'use strict';
const { execFileSync } = require('child_process'), fs = require('fs'), os = require('os'), path = require('path');
module.exports = function baseCopy(tag = 'db42a75') {
  const repo = path.join(__dirname, '..'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'refresh-base-'));
  const show = f => execFileSync('git', ['-C', repo, 'show', `${tag}:${f}`], { maxBuffer: 2e7 }).toString();
  let t = show('session-refresh.js');
  const rep = (a, b) => { if (!t.includes(a)) throw new Error('base copy: hook point not found: ' + a.slice(0, 60)); t = t.replace(a, b); };
  rep('const sleep = ms => new Promise(r => setTimeout(r, ms));', 'const sleep = ms => (global.__QA_SLEEP ? global.__QA_SLEEP(ms) : new Promise(r => setTimeout(r, ms)));');
  rep('  setInterval(() => { tick()', '  if (!global.__QA_MANUAL) setInterval(() => { tick()');
  rep('    _test: { compactFallback,', '    _test: { tick, refresh, cfg: () => cfg, compactFallback,');
  fs.writeFileSync(path.join(dir, 'session-refresh.js'), t);
  for (const f of ['lineage.js']) fs.writeFileSync(path.join(dir, f), show(f));
  process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { } });
  return path.join(dir, 'session-refresh.js');
};
