// QA (integration of session aliases and refresh guards): a protected session that was renamed stays protected.
// "protect" in the local config is keyed by session name; the session now shows under a newer name (session-alias.js).
// Before the merge fix protectOf looked up the shown name only, so a rename dropped every guard of that session.
// Run: node qa/qa-protect-alias.js      (fake world from qa/refresh-harness.js: no Electron, no tmux, no model, no network)
'use strict';
process.env.MESH_ALIASES_JSON = JSON.stringify({ 'Earner Two': ['Earner'] });   // shown name first, older name after
const H = require('./refresh-harness'), fs = require('fs'), path = require('path');
const { makeWorld, clock, setProcs, writeLocal, P } = H;
let pass = 0, fail = 0;
const ck = (n, c) => { if (c) pass++; else { fail++; console.log('FAIL', n); } };

(async () => {
  setTimeout(() => { console.log('TIMEOUT: a test hung'); process.exit(2); }, 120e3).unref();
  for (const [label, key, shown] of [['old name in config, new name shown', 'Earner', 'Earner Two'], ['new name in config, old name shown', 'Earner Two', 'Earner']]) {
    clock.clear(); clock.at('10:00'); setProcs(); writeLocal();
    const d = fs.mkdtempSync(P('locks-')), lock = path.join(d, 'release.lock'); fs.writeFileSync(lock, 'release 12');
    const W = makeWorld({ protect: { [key]: { locks: [path.join(d, '*.lock')], quietMin: 0 } } }); W.R.set({ enabled: true });
    const s = W.add(shown); s.ctx = 400e3;                 // past the context cap: the forced trigger
    await W.tick(60);
    ck(label + ': nothing typed into it', W.typedInto(s) === 0);
    ck(label + ': no new session', W.spawned.length === 0);
    const r = await W.R.now(s.sid, { owner: true });
    ck(label + ': manual refresh refused as protected', r.ok === false && /protected/.test(r.err || ''));
  }
  // control: a session with no alias and no protect entry is still refreshed (the fix protects only the named session)
  clock.clear(); clock.at('10:00'); setProcs(); writeLocal();
  const W = makeWorld({ protect: { Earner: { quietMin: 0, locks: ['/nonexistent-dir-for-qa/*.lock'] } } }); W.R.set({ enabled: true });
  const o = W.add('Other'); o.ctx = 400e3; await W.tick(60);
  ck('an unrelated session is still refreshed', W.sent.some(x => x.sid === o.sid && /REFRESH-HANDOFF-DONE/.test(x.text)));
  // the model set for a renamed session is used when it is restored or started under its older name (launch-flags restore path)
  clock.clear(); clock.at('10:00'); setProcs(); writeLocal();
  const M = makeWorld({}); M.R.set({ enabled: true }); M.R.set({ session: 'Earner', model: 'haiku' });   // set under either name: stored under the shown name
  ck('launchFor finds the model by the older name', (M.R.launchFor('Earner') || {}).model === 'haiku');
  ck('launchFor finds the model by the shown name', (M.R.launchFor('Earner Two') || {}).model === 'haiku');
  ck('launchFor gives nothing for an unrelated session', !(M.R.launchFor('Other') || {}).model);
  console.log(`protect alias QA: ${pass} pass, ${fail} fail`); process.exit(fail ? 1 : 0);
})();
