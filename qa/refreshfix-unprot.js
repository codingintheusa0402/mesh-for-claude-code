// One scripted refresh of an UNPROTECTED session in the fake world, printed as a behaviour table (JSON): every line typed
// into a session (in order, nonces and ids blanked), when the old session was told to exit and its pane closed, and when
// the /loop was re-armed, all relative to the go-ahead. qa/refreshfix.test.js runs it twice: against this code and
// against the code before protected sessions (commit db42a75) (MESH_REFRESH_MODULE=<a copy of it>), and the two tables must be equal.
// Scenario (argv[2]): "loop" (idle, with a live /loop), "jobs" (a child job keeps the old one open: pendingClose),
// "plain" (no loop, no jobs).
'use strict';
const H = require('./refresh-harness'), fs = require('fs');
const { makeWorld, clock, writeLocal, setProcs } = H;
const sc = process.argv[2] || 'plain';
(async () => {
  writeLocal({ proveFor: 'protected' });                // the default: only protected sessions get the proven hand-over
  const W = makeWorld({ protect: { SomeoneElse: { quietMin: 0 } } }); W.R.set({ enabled: true });
  const s = W.add('Plain'); s.ctx = 400e3;               // past the context cap: the context trigger (forced, like before)
  if (sc === 'loop') {                                   // a live /loop whose next tick is 59 minutes away
    fs.appendFileSync(W.tfile(s.sid), JSON.stringify({ type: 'assistant', timestamp: new Date(clock.now() - 60e3).toISOString(),
      message: { content: [{ type: 'tool_use', name: 'ScheduleWakeup', input: { prompt: '/loop 60m check the queue', delaySeconds: 3600 } }] } }) + '\n');
  }
  if (sc === 'wrong') W.fresh = { wrong: true };      // wrong answers: the new one is closed, the old one stays
  if (sc === 'jobs') setProcs([`${s.pid + 500} ${s.pid} 0.0 python3 long_job.py`]);
  const tl = []; W.onEvent = e => tl.push([e, clock.now()]);
  await W.tick();
  if (sc === 'jobs') { setProcs(); await W.tick(3); }      // the job ends: pendingClose closes the old one
  const go = (tl.find(([e]) => e === 'go') || tl[0] || [])[1] || 0, rel = t => Math.round((t - go) / 1000);
  const norm = x => String(x).replace(/[0-9A-F]{6}\b/g, 'NONCE').replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, 'UUID').replace(/\/[^\s]*refresh-qa-[^\s]*/g, 'PATH').slice(0, 400);
  const out = {
    typed: W.sent.map(x => `${x.role}: ${norm(x.text)}`),
    events: tl.map(([e]) => e).filter(e => !/^reply:|^send:/.test(e)),
    times: tl.filter(([e]) => /^(go|exit:old|kill:old|kill:new|spawn)$/.test(e)).map(([e, t]) => `${e}@${rel(t)}s`),
    loopAt: (W.sent.find(x => /^\/loop/.test(x.text)) || {}).at != null ? rel(W.sent.find(x => /^\/loop/.test(x.text)).at) + 's' : null,
    log: process.env.QA_LOG ? W.log('Plain').slice(-6) : undefined, killed: W.killed.length, end: W.sessions.filter(x => x.name === 'Plain').map(x => x.role),
  };
  process.stdout.write(JSON.stringify(out) + '\n');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(2); });
