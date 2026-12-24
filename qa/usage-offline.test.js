// Plan usage: when the usage request fails (offline, timeout, DNS), the limits of the last status-line payload still show.
// Before: the failed request jumped past the fallback and the usage view showed no limits at all. Plain node, fake HOME.
// Run: node qa/usage-offline.test.js
'use strict';
const fs = require('fs'), os = require('os'), path = require('path');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'usoff-')); process.env.HOME = home;
fs.mkdirSync(path.join(home, '.claude', 'state'), { recursive: true });
const now = Math.floor(Date.now() / 1000);
fs.writeFileSync(path.join(home, '.claude', 'state', 'mesh-statusline.json'), JSON.stringify({ rate_limits: { five_hour: { used_percentage: 97, resets_at: now + 7200 }, seven_day: { used_percentage: 41, resets_at: now + 259200 } } }));
let fetches = 0; global.fetch = async () => { fetches++; throw new TypeError('fetch failed'); };
const { createCore } = require('../core');
const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'usoff-ud-'));
const c = createCore({ userData: ud, getToken: async () => 'fake-token' });
let fail = 0; const ck = (n, v) => { if (!v) { fail++; console.log('FAIL', n); } };
(async () => {
  const u = await c.refreshUsage(true);
  ck('the request was tried', fetches === 1);
  ck('limits come from the status line', u && u.src === 'statusline' && u.limits.length === 2);
  ck('session 97 %, week 41 %', u && u.limits[0].used === 97 && u.limits[1].used === 41);
  // a real answer is never replaced by the status line's old number (error answer or timeout), its week's end is respected
  const real = end => ({ ok: true, json: async () => ({ limits: [{ kind: 'weekly_all', percent: 65, resets_at: new Date(end).toISOString() }, { kind: 'weekly_scoped', percent: 44, scope: { model: { display_name: 'Fable' } }, resets_at: new Date(end).toISOString() }] }) });
  global.fetch = async () => real(Date.now() + 3 * 86400e3); const a = await c.refreshUsage(true), at = a.at; ck('real answer', a.src === 'api' && a.limits.length === 2);
  for (const f of [async () => ({ ok: false, status: 429 }), async () => { throw new TypeError('fetch failed'); }]) { global.fetch = f; const k = await c.refreshUsage(true); ck('the real answer stays, with its own time', k.src === 'api' && k.limits[0].used === 65 && k.limits[1].used === 44 && k.at === at); }
  global.fetch = async () => real(Date.now() - 1000); await c.refreshUsage(true); global.fetch = async () => ({ ok: false, status: 500 }); ck('its week is over: the status line fills in', (await c.refreshUsage(true)).src === 'statusline');
  console.log(`usage offline QA: ${fail ? fail + ' fail' : 'all pass'}`); process.exit(fail ? 1 : 0);
})();
