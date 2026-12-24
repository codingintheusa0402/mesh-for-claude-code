// Model fallback (2026-11-15): when Opus fails from an outage (repeated 5xx / overloaded / unavailable for 2+ minutes, or the
// public status page shows an Opus/API incident), each Opus session on this Mac is switched to Sonnet with /model; once Opus
// has answered normally for 10+ minutes (a tiny `claude -p` probe every 2 minutes), the sessions are switched back.
//   - only errors an outage causes count: login, sleep, network, usage-limit and safeguard errors never trigger it
//   - a session is switched only at a safe point: nothing typed in its box, no question or other screen up (ctx.ready)
//   - /model also saves the model as the default for NEW sessions (~/.claude/settings.json "model"), so the default is put
//     back exactly as it was right after each switch
//   - one alert when a fallback starts and one when it ends, listing the sessions (the alert command in mesh.local.json)
//   - the state is in <userData>/model-fallback.json; each session in the snapshot carries `fallback` {from,to,at,reason}
// Config (mesh.local.json, optional): "modelFallback": { "enabled": true, "to": "sonnet", "back": "opus", "maxHours": 12 }
// Limit fallback (2026-12-24, separate from the outage logic): for sessions named in the local config
//   "limitFallback": { "at": 100, "backBelow": 50, "<exact session name>": { "from": "claude-fable-5-2", "to": "claude-opus-5-6" } }
// a session on `from` whose own weekly model limit (limits entry kind 'weekly_scoped', label has the family of `from`) shows `at` %
// or more (50 to 100, default 100) is switched to `to` with the literal `/model <to>` at a safe point. It goes back when that limit
// is clearly lower again (under `backBelow` %, default 50: someone reset it early), or when resetsAt has passed and the fresh number
// is under `at`. Back means back: it is moved again only when the limit reaches `at` anew. A session that someone puts back on
// `from` by hand above `at` is left there until the limit is used up. Both numbers can also stand inside one session's entry.
// Skipped (one log line) while `to` or 'All models' is at 100% too, since `to` would be blocked as well. Only `/model <id>` is
// ever typed. Effort is never touched. ctx.getLimits() returns core.usage() ({ limits, at }); stale data (> 15 min) means do
// nothing. No timer of its own: it runs in tick().
// Rules added 2026-12-24, after one session sat on the fallback model for 17 days (the probe threw on every run since 12-07):
//   - every ctx function may be async: its result is always awaited. The probe cannot throw: one that cannot run is a "no"
//   - a switch that is blocked or refused counts once per 2 minutes; after 3 for the same cause it stops with one log line and
//     one alert. It goes on by itself only when the cause changes or is gone: the screen is read for that, nothing is typed
//   - a fallback older than maxHours (a limit fallback: that long past its reset) is closed and nothing is typed for it; one
//     alert names the session, the model it may still be on and its configured model (ctx.configuredModel)
//   - the snapshot's `model` is the model of the session's last answer (`modelAt` = when). Until the session has answered after
//     a switch it says nothing about that switch, so no entry is closed and no /model typed again because of it
//   - the same tick error 5 times: one alert, then one line a day until it has stayed away for 30 minutes
//   - fileLog(): the log is cut to its newer half past 256 KB; a line that repeats the one before it is counted, not written
//   - "/model" can ask "Switch model?" and wait for a person: Mesh answers the question of its own command ("the question", below)
//   - after an outage no session goes back to a model whose weekly limit is used up
// QA hooks: MESH_FALLBACK_PROBE (a command: exit 0 = Opus works), MESH_FALLBACK_STATUS (a JSON file in place of the status page),
// MESH_FALLBACK_LOOK (ms between two looks at a session after "/model" was typed there).
const SJ = require('./safe-json');
const ALIAS = require('./session-alias');   // a session set here under an older name is still found
const READY = require('./pane-ready');      // what is on a session's screen
const fs = require('fs'), path = require('path'), os = require('os'), https = require('https'), { execFile } = require('child_process');

const OUTAGE = /\b5\d\d\b|overloaded|internal server error|temporarily unavailable|service unavailable|capacity|upstream/i;
const NOT_OUTAGE = /log ?in|logged|sleep|ENOTFOUND|ECONN|internet|DNS|usage|limit|credits|safeguard|aup|too long|image|does not support|400\b|401\b|403\b|429\b/i;
const K = +process.env.MESH_FALLBACK_SCALE || 1;          // QA: 0.01 runs the timers 100x faster
const MIN_FOR = 2 * 60e3 * K, BACK_AFTER = 10 * 60e3 * K, PROBE_EVERY = 2 * 60e3 * K, STATUS_EVERY = 3 * 60e3 * K, HOUR = 3600e3 * K;
const TRIES = 3, RETRY_EVERY = 2 * 60e3 * K;               // a blocked or refused switch: 3 counted tries, 2 minutes apart, then it stops
const ERR_ALERT = 5, ERR_QUIET = 30 * 60e3 * K;            // the same tick error 5 times: one alert; over once it stayed away 30 minutes
const MODEL_OK = /^[A-Za-z0-9][\w.\[\]-]{0,63}$/;          // "/model <this>" is the only text ever typed
const LOOK = +process.env.MESH_FALLBACK_LOOK || 800;       // between two looks at a session after "/model" was typed there
const HUNG_MAX = 2;                                        // so many sessions held at a screen Mesh cannot clear: /model goes into no other one

// A log file that cannot grow without bound (the old one reached 1.1 MB: one error line every 2 minutes for 17 days): past
// `max` bytes the older half is dropped, whole lines; a line equal to the one before it is counted and not written again.
function fileLog(file, max = 256 * 1024) {
  let last = null, rep = 0;
  const put = line => {
    try {
      let size = 0; try { size = fs.statSync(file).size; } catch { }
      if (size > max) { const s = fs.readFileSync(file, 'utf8').slice(-(max >> 1)); fs.writeFileSync(file + '.tmp', s.slice(s.indexOf('\n') + 1)); fs.renameSync(file + '.tmp', file); }
      fs.appendFileSync(file, new Date().toISOString() + ' ' + line + '\n');
    } catch { }
  };
  return line => {
    line = String(line).replace(/\s*\n\s*/g, ' ').slice(0, 1000);
    if (line === last) { rep++; return; }
    if (rep) put(`(the line before this one came ${rep} more time${rep > 1 ? 's' : ''})`);
    last = line; rep = 0; put(line);
  };
}

module.exports = function createFallback(ctx) {
  // ctx: userData, getSnap(), sendToSession(sid, text, opts), alert(title, body), claudeBin(), log(line), conf, getLimits(),
  //      ready(sid) → { ok: true } | { ok: false, why } | { ok: true, unseen: true } (its screen cannot be read here),
  //      configuredModel(name) → text, dialogOn(sid) (older hosts: used only when ready is missing),
  //      screen(sid) → { text } (its screen now, colours kept) | { why }, enter(sid, same) → reads the screen once more and
  //      presses Enter only if same(text) holds: { ok } | { ok: false, changed: true }. Without these two nobody answers "/model".
  //      Any of them may return a Promise: every result is awaited.
  const conf = Object.assign({ enabled: true, to: 'sonnet', back: 'opus', maxHours: 12 }, ctx.conf || {});
  // 12 hours: longer than an outage lasts plus the wait for a safe point, short enough that the session has not been moved,
  // refreshed or given another model meanwhile. Past it, typing /model would be a guess: close and tell instead.
  const STALE = (+conf.maxHours > 0 ? +conf.maxHours : 12) * HOUR;
  const FILE = path.join(ctx.userData, 'model-fallback.json'), SETTINGS = path.join(os.homedir(), '.claude', 'settings.json');
  let st = { limit: {}, active: {}, tries: {}, asked: {}, stay: {}, startedAt: 0, alerted: false, okSince: 0, lastProbe: 0, incident: null, statusAt: 0, ended: [], err: null };
  { const m = SJ.readMap(FILE); if (m && !m.bad) Object.assign(st, m); }
  for (const k of ['limit', 'active', 'tries', 'asked', 'stay']) if (!st[k] || typeof st[k] !== 'object' || Array.isArray(st[k])) st[k] = {};
  if (!Array.isArray(st.ended)) st.ended = [];
  const save = () => { try { SJ.writeAtomic(FILE, JSON.stringify(st, null, 1)); } catch { } };
  const firstErr = {};                         // sid -> first time an outage error was seen (cleared after 5 quiet minutes)
  const log = m => { try { ctx.log && ctx.log(m); } catch { } };
  const alert = (title, body) => { try { ctx.alert && ctx.alert(title, body); } catch { } };
  const noted = {}, once = (key, m) => { if (noted[key] !== m) { noted[key] = m; log(m); } };      // one line per change, not per tick
  const isOpus = m => /opus/i.test(m || '');
  const outageErr = s => s.errors5m > 0 && OUTAGE.test(s.lastError || '') && !NOT_OUTAGE.test(s.lastError || '');
  const eligible = s => s && !s.onPeer && !s.watchOnly && s.kind !== 'hermes' && s.kind !== 'agent' && s.engine !== 'ollama' && !s.headless;
  const hm = t => { try { return new Date(t).toLocaleString('sv-SE').slice(0, 16); } catch { return new Date(t).toISOString().slice(0, 16); } };
  const ago = ms => ms >= 36 * HOUR ? Math.round(ms / (24 * HOUR)) + ' days' : Math.max(1, Math.round(ms / HOUR)) + ' h';
  const fam = id => (String(id || '').toLowerCase().replace(/^claude-/, '').match(/[a-z]{3,}/) || [''])[0];      // claude-opus-5-6, opus[1m] → opus
  const onModel = (m, id) => !!fam(id) && String(m || '').toLowerCase().includes(fam(id));
  const modelIs = (s, id) => onModel(s.model, id);
  // Has the session answered since the switch `e`? Only then does its `model` say which model it is on now.
  const answered = (s, e) => !!s.model && ((+s.modelAt || 0) > (e.at || 0) || s.model !== (e.was != null ? e.was : e.from));
  const endEpisode = () => { st = { ...st, active: {}, startedAt: 0, alerted: false, okSince: 0, ended: [] }; };
  const dropTries = prefix => { let ch = false; for (const k of Object.keys(st.tries)) if (k.startsWith(prefix)) { delete st.tries[k]; ch = true; } if (ch) save(); };
  const forget = key => { if (st.tries[key]) { delete st.tries[key]; save(); } };
  const midTurn = s => s.status === 'busy' || s.health === 'working' || s.health === 'quiet';   // 'error' can hide a turn that still runs: status says it
  // one switch takes seconds: by the time a session's turn comes, the tick's picture of it can be a minute old
  const fresh = async s => { const sn = await ctx.getSnap(); return ((sn && sn.sessions) || []).find(x => x.sid === s.sid && !x.onPeer) || null; };

  // ---- the question ----
  // When the conversation is cached, Claude Code answers a typed "/model <id>" with "Switch model?" and waits for a person: the
  // input box is gone and the session stands still (2026-12-24: one for 4.4 hours). In an outage that would be every Opus session.
  // Mesh typed the command, so Mesh answers: one Enter, only when pane-ready.js finds exactly that question, "Yes" is the marked
  // line and it names the model family Mesh typed. Every other screen is left alone.
  //   st.asked[sid]: the /model typed here last for a session and not seen through yet. Written before the first key, so a restart
  //   in between still knows who typed it. Every tick looks again: the question can come late (a loaded Mac, a command that waited
  //   for the end of a turn). It is closed at the first sign that the command is through, so a /model that a person types later is
  //   never taken for ours. Three Enters without effect, or three ticks with a screen Mesh does not answer: one alert, no more keys.
  const watched = !!(ctx.screen && ctx.enter), nap = ms => new Promise(res => setTimeout(res, ms));
  async function look(sid) {
    let t = null; try { t = await ctx.screen(sid); } catch { }
    return t && typeof t.text === 'string' ? READY.look(t.text) : { kind: 'unread', why: (t && t.why) || 'its screen could not be read' };
  }
  const ours = (v, r) => v.kind === 'ask' && v.yes && onModel(v.to, r.model) && onModel(v.body, r.model);
  const hung = () => Object.values(st.asked).filter(r => r.open && !r.through);
  const recent = r => Date.now() - (r.through || r.at) < 75 * LOOK;               // for a minute, a default that turns into this model is its doing
  function through(sid, r, say) {
    if (r.told) say = 'the screen that held it is gone, it can go on';
    r.open = false; r.through = Date.now(); save(); if (say) log(`${r.tag} ${r.name}: ${say}`);
  }
  // /model saves the default for new sessions too: put that one key back, whatever else changed meanwhile stays. any: right after a
  // key of ours every change of it counts, later only a change to the model we typed. True when it had turned into that model.
  const savedModel = () => { try { const j = JSON.parse(fs.readFileSync(SETTINGS, 'utf8')); return 'model' in j ? { model: j.model } : {}; } catch { return null; } };
  function putBack(r, any) {
    if (!r.keep) return false;
    try {
      const j = JSON.parse(fs.readFileSync(SETTINGS, 'utf8')), its = onModel(j.model, r.model); if (j.model === r.keep.model || !(any || its)) return false;
      if (r.keep.model === undefined) delete j.model; else j.model = r.keep.model;
      const file = fs.realpathSync(SETTINGS); fs.writeFileSync(file + '.tmp', JSON.stringify(j, null, 2) + '\n', { mode: fs.statSync(file).mode & 0o777 }); fs.renameSync(file + '.tmp', file);
      return its;
    } catch { return false; }
  }
  // Up to `looks` looks at a session after "/model" went in, and one answer at most: the next Enter waits for the next tick, or on a
  // slow Mac a second one could land on whatever comes after the question. typed: right after the typing, so wait before the first
  // look. Closes the record when the command is through. Returns the last look.
  async function follow(sid, r, looks, typed) {
    let v, give = 0, pressed = false, saved = false, more = 1;
    for (let i = 0; i < looks; i++) {
      if (i || typed) await nap(LOOK);
      if (typed && putBack(r, true)) saved = true;
      v = await look(sid);
      if (ours(v, r)) {
        r.open = r.up = true;
        if (give-- > 0) continue;                                                // an Enter has three looks to work
        if (pressed || r.n >= TRIES) break;
        pressed = true; r.keep = savedModel() || r.keep; r.n++; save();
        let e = null; try { e = await ctx.enter(sid, text => ours(READY.look(text), r)); } catch { }
        if (e && e.changed) r.n--;                                               // it was gone by then: nothing was pressed
        give = 2; looks = i + 5; typed = true; continue;
      }
      r.open = v.kind === 'ask' || v.kind === 'other'; if (v.kind === 'ask') r.up = true;
      // through: the question was up and is gone, the default was rewritten, or "Set model to <it>" stands above the input box
      if (v.kind !== 'box' || !(r.up || saved || (!r.old && onModel(v.set, r.model)))) continue;
      if (!saved && r.keep && r.keep.model !== r.model && more-- > 0) { looks = Math.max(looks, i + 2); continue; }   // the default is written a moment later
      through(sid, r, r.n ? `Claude Code asked "Switch model?" after /model ${r.model}: answered Yes` : ''); break;
    }
    return v;
  }
  async function askTick(snap, now) {
    // a switch typed by a version that kept no such record: taken over once
    for (const [sid, a, name, tag] of [...Object.entries(st.active).map(([sid, a]) => [sid, a, a.name, 'FALLBACK']), ...Object.entries(st.limit).map(([n, e]) => [e.sid, e, n, 'LIMIT-FALLBACK'])]) {
      if (a.asked) continue; a.asked = true;
      if (sid && !st.asked[sid] && now - (a.at || 0) < STALE) st.asked[sid] = { name, model: a.to, tag, at: a.at || 0, was: a.was != null ? a.was : a.from, n: 0, keep: null };
      save();
    }
    for (const [sid, r] of Object.entries(st.asked)) {
      if (recent(r)) putBack(r);
      if (r.through) { if (!recent(r)) { delete st.asked[sid]; save(); } continue; }
      const s = (snap.sessions || []).find(x => x.sid === sid && !x.onPeer);
      if (!s) { r.open = false; r.gone = r.gone || now; if (now - r.gone > 5 * 60e3 * K) { delete st.asked[sid]; save(); } continue; }     // ended; right after a start the list may not be complete yet
      r.gone = 0;
      if (onModel(s.model, r.model) && ((+s.modelAt || 0) > r.at || !onModel(r.was, r.model))) { through(sid, r); continue; }               // it answers on that model
      if (now - r.at > STALE) { through(sid, r, `no sign for ${Math.round(STALE / HOUR)} h that /model ${r.model} is through: not watched any more`); continue; }
      if (now - r.at > 10 * 60e3 * K && now - (r.looked || 0) < 60e3 * K) continue;                                                          // later once a minute is enough
      r.looked = now;
      const v = await follow(sid, r, 1, false); if (r.through) continue;
      if (v.kind === 'box') {
        r.odd = 0; if (midTurn(s)) continue;                                     // typed mid-turn: the command, and its question, can wait for the turn to end
        r.stuck = v.text === '/model ' + r.model;                                // it never left the input box: trySwitch counts that and says so
        // the input box is there and no question came for 2 minutes, or someone types something else there: ours is through
        if (!r.stuck && (v.text || ((r.calm = (r.calm || 0) + 1) >= 5 && now - r.at > 2 * 60e3 * K))) through(sid, r);
      } else if (r.open && !r.told && (ours(v, r) ? r.n >= TRIES : (r.odd = (r.odd || 0) + 1) >= TRIES)) {
        r.told = true; save();
        const rest = hung().length >= HUNG_MAX ? ' Until one of the waiting sessions is free, Mesh types /model into no other one.' : '';
        if (ours(v, r)) {
          log(`${r.tag} ${r.name}: "Switch model?" is still open after ${TRIES} tries: stopped, alert sent`);
          alert(`Press Enter in ${r.name}: it waits at "Switch model?"`, `Open ${r.name} and press Enter on "1. Yes, switch to ${v.to}". Mesh typed "/model ${r.model}" there at ${hm(r.at)} and pressed Enter ${TRIES} times, but the question is still open. The session stands still until it is answered. Mesh has stopped trying.${rest}`);
        } else {
          const why = v.kind === 'other' ? v.why : v.yes ? `"Switch model?" asks about ${v.to}` : '"Switch model?" is up with "No" marked';
          log(`${r.tag} ${r.name}: the input box is not back after /model ${r.model} (${why}): nothing pressed, alert sent`);
          alert(`Answer the question in ${r.name}`, `Open ${r.name} and answer what is on its screen. Mesh typed "/model ${r.model}" there at ${hm(r.at)} and the input box has not come back since: ${why}. Mesh answers only its own "Switch model?" with "Yes" marked, so it pressed nothing.${rest}`);
        }
      }
    }
  }

  // Type "/model <model>" and see it through. The default for new sessions is put back exactly as it was before.
  async function switchModel(s, model, tag) {
    for (const x of Object.values(st.asked)) if (recent(x)) putBack(x);          // what an earlier /model of ours left there is not the owner's default
    const sid = s.sid, before = watched ? await look(sid) : {};
    const r = { name: s.name, model, tag, at: Date.now(), was: s.model || '', n: 0, keep: savedModel(), old: onModel(before.set, model) };
    if (watched) { st.asked[sid] = r; save(); }
    const a = await ctx.sendToSession(sid, '/model ' + model, { now: true });   // now: refuse at once if text sits in the box (trySwitch counts it); before, each try waited 2 minutes there
    if (a && a.ok === false) {                                                   // refused: nothing was typed, so no record and nothing to put back
      if (/did not take it/.test(a.err || '')) r.stuck = true; else delete st.asked[sid];         // (this one was typed: it is still in the box and can go in later)
      if (watched) save();
      return a;
    }
    if (watched) await follow(sid, r, 10, true);
    else for (let i = 0; i < 10 && r.keep; i++) { await nap(LOOK); if (putBack(r, true)) break; }
    return a;
  }

  // What stops "/model" from being typed into this session right now (null: nothing). The screen is read, nothing is typed.
  // A limit job is stricter: it never types into a screen that cannot be read, or into a session that waits for an answer.
  async function blocker(s, limitJob) {
    try {
      if (limitJob && s.health === 'waiting') return 'it is waiting for an answer';
      if (ctx.ready) {
        const r = await ctx.ready(s.sid);
        if (r && r.ok === false) return String(r.why || 'its screen is not ready');
        if ((limitJob || watched) && (!r || r.unseen)) return 'its screen cannot be read from here';      // and nobody would see its question
        return null;
      }
      if (limitJob && ctx.dialogOn && await ctx.dialogOn(s.sid)) return 'a dialog is on screen, needs Kevin';
      return null;
    } catch (e) { return 'its screen could not be checked: ' + String((e && e.message) || e).slice(0, 80); }
  }
  // One switch job = one session and one direction (key). Gives the session as it was when /model was typed and taken, else null.
  // typed: the screen looked ready, /model was typed and the session refused it (false: the screen was not ready, nothing typed)
  function failed(key, s, why, job, now, typed) {
    const cause = String(why).replace(/\s+/g, ' ').slice(0, 160);
    let t = st.tries[key];
    if (!t || t.cause !== cause) t = st.tries[key] = { cause, typed: !!typed, n: 0, last: t ? t.last : 0, stopped: false, told: (t && t.told) || [], seen: now, looked: now };   // another cause: count again from 1
    if (t.stopped || now - t.last < RETRY_EVERY) return;
    t.n++; t.last = now;
    if (t.n === 1) log(`${job.tag} ${s.name}: ${job.not} (${cause})`);
    if (t.n >= TRIES) {
      t.stopped = true;
      log(`${job.tag} ${s.name}: stopped after ${TRIES} tries, ${job.not.replace(' yet', '')}: ${cause}. ${job.stays} Tried again only when that changes.`);
      if (!t.told.includes(cause)) {
        t.told = t.told.concat(cause).slice(-8);
        alert(job.title, `Look at ${s.name}: ${cause}. Mesh tried ${TRIES} times to type "/model ${job.model}" there and has stopped. ${job.stays} When that is cleared, Mesh does it by itself.`);
      }
    }
    save();
  }
  async function trySwitch(key, s, model, job, now) {
    const q = st.asked[s.sid]; if (q && q.open) return null;                      // held at a screen after the last /model: askTick works on it, and says so
    if (hung().length >= HUNG_MAX) { once('hung', `${job.tag}: ${hung().map(r => r.name).join(' and ')} wait at a screen after /model: it is typed into no other session until one is free`); return null; }
    noted.hung = null;
    s = await fresh(s); if (!s || (job.limit ? midTurn(s) : s.health === 'working')) return null;
    // One at a time: until the last /model is through, its question can still come (it can wait for the end of a turn). A second one
    // behind it would take over the record, and nobody would know the first one's question. (stuck: it is still in the input box)
    if (q && !q.through && !q.stuck) return null;
    const t = st.tries[key];
    if (t) { t.seen = now; if (t.stopped && now - (t.looked || 0) < RETRY_EVERY) return null; t.looked = now; }   // stopped: one look every 2 minutes
    job.model = model;
    const why = MODEL_OK.test(String(model)) ? await blocker(s, job.limit) : `"${String(model).slice(0, 40)}" in the config is not a model name`;
    if (why) { failed(key, s, why, job, now, false); return null; }
    // The screen is ready. A try that was typed and refused is not repeated at the next tick: the next one after 2 minutes,
    // and none once the job has stopped (nothing on the screen says the session would take it now).
    if (t && t.typed && (t.stopped || now - t.last < RETRY_EVERY)) return null;
    let err = null;
    try { const r = await switchModel(s, model, job.tag); if (r && r.ok === false) err = r.err || 'the session did not take it'; }
    catch (e) { err = 'typing failed: ' + String((e && e.message) || e).slice(0, 100); }
    if (err) { failed(key, s, err, job, now, true); return null; }
    if (st.tries[key]) delete st.tries[key];
    return s;
  }

  function statusPage() {
    if (process.env.MESH_FALLBACK_STATUS) { try { return Promise.resolve(JSON.parse(fs.readFileSync(process.env.MESH_FALLBACK_STATUS, 'utf8'))); } catch { return Promise.resolve(null); } }
    return new Promise(res => {
      const rq = https.get('https://status.anthropic.com/api/v2/summary.json', { timeout: 10000 }, r => {
        let d = ''; r.on('data', c => d += c); r.on('end', () => { try { res(JSON.parse(d)); } catch { res(null); } });
      });
      rq.on('error', () => res(null)); rq.on('timeout', () => { rq.destroy(); res(null); });
    });
  }
  // an incident that affects Opus or the API itself (not "operational", not a resolved one)
  function incidentOf(j) {
    if (!j) return null;
    const comp = (j.components || []).filter(c => /opus|claude api|api\b|claude code/i.test(c.name || '') && /major_outage|partial_outage/.test(c.status || ''));
    const inc = (j.incidents || []).filter(i => i.status !== 'resolved' && /opus|api|elevated errors|outage|unavailable/i.test(i.name || ''));
    if (!comp.length && !inc.length) return null;
    return (inc[0] && inc[0].name) || comp.map(c => `${c.name}: ${c.status}`).join(', ');
  }
  // Does Opus answer? ctx.claudeBin() gives a Promise in the app. Until 2026-12-24 it went into execFile as it was: execFile
  // threw, and from 12-07 on every probe ended the tick with an error, so nothing was ever switched back. The path is awaited
  // now and nothing in here can throw. The call is a lean one (no user settings, no MCP servers, its own empty folder).
  let probeSaid = '';
  const probeNote = m => { if (m === probeSaid) return; const was = probeSaid; probeSaid = m; log(m ? `FALLBACK probe: Opus is not working yet (${m})` : was ? 'FALLBACK probe: Opus answers again' : null); };
  async function probe() {
    try {
      if (process.env.MESH_FALLBACK_PROBE) return await new Promise(res => execFile('/bin/sh', ['-c', process.env.MESH_FALLBACK_PROBE], { timeout: 90000 }, e => res(!e)));
      const bin = await ctx.claudeBin();
      if (typeof bin !== 'string' || !bin) { probeNote('no claude command to ask with'); return false; }
      const cwd = path.join(ctx.userData, 'fallback-probe'); try { fs.mkdirSync(cwd, { recursive: true }); } catch { }
      return await new Promise(res => execFile(bin, ['-p', '--model', conf.back, '--no-session-persistence', '--output-format', 'text', '--setting-sources', 'project', '--strict-mcp-config', 'Reply with the single word OK.'],
        { cwd: fs.existsSync(cwd) ? cwd : os.tmpdir(), timeout: 90000, env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: 'mesh-fallback-probe' } }, (e, out) => {
          const ok = !e && /\bOK\b/i.test(String(out));
          probeNote(ok ? '' : !e ? 'it answered, but not with OK' : e.killed ? 'no answer in 90 s' : typeof e.code === 'string' ? 'the check could not start: ' + e.code : 'the check ended with code ' + e.code);
          res(ok);
        }));
    } catch (e) { probeNote('the check could not run: ' + String((e && e.message) || e).slice(0, 120)); return false; }
  }

  // ---- old entries: closed, never typed for ----
  const outOld = (a, now) => now - (a.at || 0) > STALE;
  const limOld = (e, now) => now > (e.resetsAt || (e.at || 0) + 7 * 24 * HOUR) + STALE;      // a weekly limit resets within 7 days
  const dflt = () => { try { const m = JSON.parse(fs.readFileSync(SETTINGS, 'utf8')).model; return m ? `${m} (the default for new sessions)` : ''; } catch { return ''; } };
  async function closeStale(snap, now) {
    const old = [];
    for (const [sid, a] of Object.entries(st.active)) if (outOld(a, now)) { old.push({ name: a.name, sid, from: a.from, to: a.to, at: a.at }); delete st.active[sid]; delete st.tries['out<' + sid]; }
    for (const [name, e] of Object.entries(st.limit)) if (limOld(e, now)) { old.push({ name, sid: e.sid, from: e.from, to: e.to, at: e.at, limit: true }); delete st.limit[name]; delete st.tries['lim<' + name]; }
    if (!old.length) return;
    if (!Object.keys(st.active).length) endEpisode();
    save();
    const parts = [];
    for (const o of old) {
      let cfg = ''; try { cfg = ctx.configuredModel ? await ctx.configuredModel(o.name) : ''; } catch { }
      cfg = String(cfg || dflt() || 'not set');
      const here = ((snap && snap.sessions) || []).some(x => (o.limit ? ALIAS.same(x.name, o.name) : x.sid === o.sid) && !x.onPeer);
      const what = `moved from ${o.from} to ${o.to} on ${hm(o.at)} (${ago(now - o.at)} ago) and never moved back`;
      log(`${o.limit ? 'LIMIT-FALLBACK' : 'FALLBACK'} ${o.name}: old entry closed, nothing typed. It was ${what}. It may still be on ${o.to}. Its configured model: ${cfg}${here ? '' : '. It is not running now'}`);
      parts.push(`${o.name} was ${what}${here ? '' : ' (it is not running now)'}. It may still be on ${o.to}. Its configured model: ${cfg}.`);
    }
    alert(`Check the model of ${old.map(o => o.name).join(', ')}: an old fallback was closed`,
      `${parts.join(' ')} Mesh closed ${old.length > 1 ? 'these entries' : 'this entry'} and typed nothing. To move a session, type /model <name> in its terminal while its input box is empty.`);
  }

  // ---- limit fallback ----
  const LIM_STALE = 15 * 60e3 * K;
  const limitsNow = async () => { const u = ctx.getLimits && await ctx.getLimits(); return u && Array.isArray(u.limits) && u.limits.length && Date.now() - (u.at || 0) < LIM_STALE ? u : null; };
  const scopedOf = (u, model) => u && fam(model) && u.limits.find(l => l.kind === 'weekly_scoped' && String(l.label || '').toLowerCase().includes(fam(model)));
  const usedUp = (u, model, at = 100) => { const l = scopedOf(u, model); return !!l && l.used >= at; };
  // the two numbers: beside the session names in "limitFallback", or inside one session's entry `c`
  function marks(c) {
    const get = (key, lo, hi, dflt) => {
      const o = [c, conf.limitFallback].find(x => x && x[key] != null && typeof x[key] !== 'object'); if (!o) return dflt;
      const n = typeof o[key] === 'string' && !o[key].trim() ? NaN : +o[key]; if (n >= lo && n <= hi) return n;
      once('cfg' + key, `LIMIT-FALLBACK config: "${key}": ${JSON.stringify(o[key])} is not allowed (${lo} to ${hi}), ${dflt} is used`); return dflt;
    };
    const at = get('at', 50, 100, 100); return { at, below: get('backBelow', 1, at - 1, Math.min(50, at - 10)) };      // a gap between the two, or it would swing
  }
  async function limitTick(snap, now) {
    const map = conf.limitFallback; if (!map || typeof map !== 'object') return;
    const u = await limitsNow(); if (!u) return;
    const all = u.limits.find(l => l.kind === 'weekly_all');
    for (const [name, c] of Object.entries(map)) {
      if (!c || !c.from || !c.to) continue;
      const s = ((snap.sessions) || []).find(x => ALIAS.same(x.name, name) && eligible(x)); if (!s || st.active[s.sid]) continue;
      const scoped = scopedOf(u, c.from), { at, below } = marks(c); if (!scoped) continue;
      const e = st.limit[name], full = scoped.used >= 100;
      if (!e) {
        if (scoped.used < at && st.stay[name]) { delete st.stay[name]; save(); }
        if (!modelIs(s, c.from) || !(scoped.used >= at)) { noted['all' + name] = null; forget('lim>' + name); continue; }
        if (st.stay[name] && !full) continue;                                    // someone put it back on `from` above `at`: that choice holds until the limit is used up
        if ((all && all.used >= 100) || usedUp(u, c.to)) { once('all' + name, `LIMIT-FALLBACK ${name}: ${scoped.label} is at ${Math.round(scoped.used)}%, but the limit of ${all && all.used >= 100 ? 'all models' : c.to} is used up, ${c.to} would be blocked too: not switched`); continue; }
        if (midTurn(s)) continue;
        const got = await trySwitch('lim>' + name, s, c.to, { tag: 'LIMIT-FALLBACK', limit: true, not: 'not switched yet', title: `Limit fallback: ${name} was not moved to ${c.to}`,
          stays: full ? `Its ${scoped.label} weekly limit is used up, so it cannot work on ${c.from} until it is moved.` : `Its ${scoped.label} weekly limit is at ${Math.round(scoped.used)}%: it works on ${c.from} only until that is used up.` }, now);
        if (!got) continue;
        delete st.stay[name];
        st.limit[name] = { sid: s.sid, from: c.from, to: c.to, at: Date.now(), was: got.model || '', resetsAt: scoped.resetsAt || 0, label: scoped.label, asked: true };
        save(); log(`LIMIT-FALLBACK ${name}: ${c.from} → ${c.to} (${scoped.label} weekly limit ${Math.round(scoped.used)}%, resets ${scoped.resetsAt ? new Date(scoped.resetsAt).toISOString() : '?'})`);
      } else {
        // Its model field is the model of its last answer. Before 2026-12-24 "still shows the old model 3 minutes after the
        // switch" was read as "switched back by hand": the entry was closed and /model typed again, every 3 minutes, until the
        // session's next answer. Now the field counts only once the session has answered after the switch.
        const told = answered(s, e);
        if (told && modelIs(s, c.from) && !modelIs(s, c.to)) {
          const hold = scoped.used >= at && !full; if (hold) st.stay[name] = now;
          delete st.limit[name]; delete st.tries['lim<' + name]; save(); log(`LIMIT-FALLBACK ${name}: already back on ${c.from}, fallback closed${hold ? `. ${scoped.label} is at ${Math.round(scoped.used)}%: left there until it is used up` : ''}`); continue;
        }
        if (told && !modelIs(s, c.to)) { delete st.limit[name]; delete st.tries['lim<' + name]; save(); log(`LIMIT-FALLBACK ${name}: now on ${s.model}, not on ${c.to} any more: left as it is, fallback closed`); continue; }
        // moved, and since then errors only: the new model may not work here (a wrong name in the config, no access). Said once.
        if (!told && !e.warned && now - e.at > 6 * 60e3 * K && s.errors5m >= 2) {
          e.warned = true; save(); log(`LIMIT-FALLBACK ${name}: no answer on ${c.to} since the switch, only errors: ${(s.lastError || '').slice(0, 120)}`);
          alert(`Limit fallback: ${name} fails on ${c.to}`, `Look at ${name}: it was moved to ${c.to} at ${hm(e.at)} and has not answered since, only errors (${(s.lastError || 'no text').slice(0, 140)}). If the model name is wrong, correct limitFallback in the local config and type /model with a working model there.`);
        }
        // Back: the reset time has passed and the fresh number is under `at`, or the number is clearly lower again before that (the
        // limit was reset by hand). 0 % is also how a missing number reads (core.js), so 0 counts only when a newer reading says it too.
        if (scoped.used > 0) delete e.zero; else if (!e.zero) { e.zero = u.at; save(); }
        const reset = !!e.resetsAt && now > e.resetsAt && scoped.used < at, early = !reset && scoped.used < below && (scoped.used > 0 || u.at > e.zero);
        if ((!reset && !early) || midTurn(s)) continue;
        if (!(await trySwitch('lim<' + name, s, c.from, { tag: 'LIMIT-FALLBACK', limit: true, not: 'not switched back yet', title: `Limit fallback: ${name} is not back on ${c.from}`,
          stays: `It stays on ${c.to}.` }, now))) continue;
        delete st.limit[name]; save(); log(`LIMIT-FALLBACK ${name}: limit reset${early ? ' early' : ''} (${scoped.label} ${Math.round(scoped.used)}%), ${c.to} → ${c.from}`);
      }
    }
  }

  // ---- a tick that keeps failing must be seen ----
  // The count is not reset by a tick that works: the 12-07 error came on one tick in eight (when the probe was due) and the
  // seven good ticks between would have hidden it. A streak ends when the error has stayed away for 30 minutes.
  const errs = {};
  function tickErr(tag, e, now) {
    const msg = String((e && e.message) || e).replace(/\s+/g, ' ').slice(0, 300);
    let r = errs[tag]; if (!r || r.msg !== msg || now - r.last > ERR_QUIET) r = errs[tag] = { msg, n: 0, since: now, told: false, noted: now };
    r.n++; r.last = now;
    if (r.n === 1) log(`${tag} error: ${msg}`);
    else if (!r.told && r.n >= ERR_ALERT) {
      r.told = true; r.noted = now; st.err = { tag, msg, n: r.n, since: r.since, at: now }; save();
      log(`${tag} error: ${msg} (${r.n} times since ${hm(r.since)}: alert sent, more of them are counted, not logged)`);
      const on = [...Object.values(st.active).map(a => `${a.name} on ${a.to}`), ...Object.entries(st.limit).map(([n, l]) => `${n} on ${l.to}`)];
      alert(`Model fallback check is failing: ${msg.slice(0, 70)}`, `Have Mesh's model fallback looked at: its check ended with the same error ${r.n} times since ${hm(r.since)} (${msg}). ${on.length ? 'Waiting to be moved back: ' + on.join(', ') + '. ' : ''}Sessions are not switched reliably while it fails. Details: model-fallback.log in the app's data folder.`);
    } else if (r.told && now - r.noted > 24 * HOUR) { r.noted = now; st.err = { tag, msg, n: r.n, since: r.since, at: now }; save(); log(`${tag} error still happening: ${msg} (${r.n} times since ${hm(r.since)})`); }
  }
  function errSweep(now) {
    for (const [tag, r] of Object.entries(errs)) if (now - r.last > ERR_QUIET) { if (r.told) log(`${tag} error has stayed away for 30 minutes (${r.n} times in all): ${r.msg}`); delete errs[tag]; }
    if (st.err && !(errs[st.err.tag] && errs[st.err.tag].told) && now - (st.err.at || 0) > ERR_QUIET) { st.err = null; save(); }
  }

  let busy = false;
  async function tick() {
    if (busy || (!conf.enabled && !Object.keys(st.asked).length)) return; busy = true;      // switched off: a question still open is seen through all the same
    const now = Date.now();
    try {
      errSweep(now);
      let snap = await ctx.getSnap(); if (!snap) return;
      if (watched) { try { await askTick(snap, now); } catch (e) { tickErr('FALLBACK question', e, now); } snap = (await ctx.getSnap()) || snap; }      // first: a session that stands still
      if (!conf.enabled) return;
      for (const [k, t] of Object.entries(st.tries)) if (now - (t.seen || t.last || 0) > 24 * HOUR) delete st.tries[k];
      await closeStale(snap, now);
      try { await limitTick(snap, now); } catch (e) { tickErr('LIMIT-FALLBACK', e, now); }
      const ss = (snap.sessions || []).filter(eligible);
      if (now - st.statusAt > STATUS_EVERY) { st.statusAt = now; st.incident = incidentOf(await statusPage()); }
      for (const s of ss) {
        if (outageErr(s)) firstErr[s.sid] = firstErr[s.sid] || now;
        else if (firstErr[s.sid] && !s.errors5m) delete firstErr[s.sid];
      }
      // 1. switch to the fallback
      const failing = ss.filter(s => outageErr(s) && now - firstErr[s.sid] >= MIN_FOR && s.errors5m >= 2);
      const anyOutage = failing.length > 0 || !!st.incident, lims = await limitsNow().catch(() => null);
      // the sessions named in limitFallback come last: should the question ever look different and hold a session, it is not one of them
      const named = s => ALIAS.pick(conf.limitFallback, s.name) ? 1 : 0;
      if (!anyOutage) dropTries('out>');
      else if (usedUp(lims, conf.to)) once('tofull', `FALLBACK: Opus is failing, but the weekly limit of ${conf.to} is used up: no session is moved`);
      else for (const s of [...ss].sort((a, b) => named(a) - named(b))) {
        if (st.active[s.sid] || s.health === 'working') continue;
        // The model it is really on. After a move by its own limit its report still names the old one until it answers: a session
        // moved off Opus is not part of an Opus outage, and going "back to Opus" after it would end on a used-up limit.
        const l = ALIAS.pick(st.limit, s.name), on = (l && !answered(s, l) ? l.to : s.model) || '';
        const why = failing.includes(s) ? `Opus errors for ${Math.round((now - firstErr[s.sid]) / 60e3)} min: ${(s.lastError || '').slice(0, 80)}`
          : st.incident ? `status page: ${st.incident}` : `Opus is failing in ${failing.map(f => f.name).join(', ')}`;
        if (!isOpus(on) && !(firstErr[s.sid] && /<synthetic>/.test(on))) continue;
        if (!st.incident && !failing.includes(s) && !outageErr(s)) continue;       // without an incident only the sessions that fail are moved
        const got = await trySwitch('out>' + s.sid, s, conf.to, { tag: 'FALLBACK', not: 'not switched yet', title: `Model fallback: ${s.name} was not moved to ${conf.to}`,
          stays: `It stays on ${on || 'its model'} while Opus is failing.` }, now); if (!got) continue;
        st.active[s.sid] = { name: s.name, from: on || conf.back, to: conf.to, at: Date.now(), was: got.model || '', mid: got.status === 'busy', asked: true, reason: why };
        if (!st.startedAt) { st.startedAt = now; st.alerted = false; }
        st.okSince = 0; save(); log(`FALLBACK ${s.name}: Opus → ${conf.to} (${why})`);
      }
      if (st.startedAt && !Object.keys(st.active).length) { endEpisode(); save(); }
      if (st.startedAt && !st.alerted && now - st.startedAt > 60e3 * K) {      // one alert, after a minute to gather the sessions
        // a session whose /model was typed but not seen through yet (open question, or still unconfirmed) is named, not counted as moved
        const act = Object.values(st.active), pend = sid => st.asked[sid] && !st.asked[sid].through;
        const names = Object.entries(st.active).map(([sid, a]) => a.name + (!pend(sid) ? '' : st.asked[sid].open ? ' (still waits at a question)' : ' (not confirmed yet)'));
        const moved = Object.keys(st.active).filter(sid => !pend(sid)).length, held = names.length - moved;
        alert(`Model fallback ON: ${moved} session(s) moved to ${conf.to}${held ? `, ${held} not confirmed yet` : ''}`, `Opus is failing (${String(act[0].reason || '').slice(0, 120)}). Switched: ${names.join(', ')}. They go back to Opus after it works for 10 min.`);
        st.alerted = true; save();
      }
      // 2. switch back once Opus works for 10 minutes (and the status page is clear)
      if (Object.keys(st.active).length) {
        const waiting = st.okSince && now - st.okSince >= BACK_AFTER;                // Opus is fine, only a safe point is missing: ask less often
        if (now - st.lastProbe > (waiting ? 5 : 1) * PROBE_EVERY) {
          st.lastProbe = now; const ok = !st.incident && await probe();
          st.okSince = ok ? (st.okSince || now) : 0; save();
        }
        if (st.okSince && now - st.okSince >= BACK_AFTER) {
          for (const [sid, a] of Object.entries(st.active)) {
            const s = (snap.sessions || []).find(x => x.sid === sid);
            if (!s) { delete st.active[sid]; delete st.tries['out<' + sid]; st.ended.push(a.name); continue; }               // ended or refreshed meanwhile
            // it has answered on another model since a clean switch: someone moved it by hand, and that choice stays
            if (!a.mid && answered(s, a) && !onModel(s.model, a.to)) { delete st.active[sid]; delete st.tries['out<' + sid]; log(`FALLBACK ${a.name}: now on ${s.model}, not on ${a.to} any more: left as it is`); continue; }
            if (s.health === 'working') continue;
            // back to the model its own limit fallback had put it on, else to Opus; never to one whose weekly limit is used up
            const l = ALIAS.pick(st.limit, s.name), back = l ? l.to : /opus/i.test(a.from) ? conf.back : a.from, c = ALIAS.pick(conf.limitFallback, s.name);
            if (usedUp(lims, back, c && fam(c.from) === fam(back) ? marks(c).at : 100)) { once('full' + sid, `FALLBACK ${a.name}: Opus works again, but the weekly limit of ${back} is used up: it stays on ${a.to} for now`); continue; }
            const got = await trySwitch('out<' + sid, s, back, { tag: 'FALLBACK', not: 'not switched back yet', title: `Model fallback: ${a.name} is not back on ${back}`,
              stays: `It stays on ${a.to}.` }, now); if (!got) continue;
            if (l) { l.at = Date.now(); l.was = got.model || ''; }                // on the limit's model again: what it said during the outage does not count
            delete st.active[sid]; st.ended.push(a.name); log(`FALLBACK ${a.name}: back to Opus`);
          }
          if (!Object.keys(st.active).length) {
            const mins = Math.round((now - st.startedAt) / 60e3), names = [...new Set(st.ended)];
            if (st.alerted && names.length) alert(`Model fallback OFF: back on Opus`, `Opus worked normally for 10 min. Switched back after ${mins} min: ${names.join(', ')}.`);
            endEpisode();
          }
          save();
        }
      }
    } catch (e) { tickErr('FALLBACK', e, now); } finally { busy = false; }
  }

  return {
    tick,
    decorate(snap) { for (const s of (snap && snap.sessions) || []) { if (st.active[s.sid]) s.fallback = st.active[s.sid]; else { const l = !s.onPeer && ALIAS.pick(st.limit, s.name); if (l) s.fallback = { from: l.from, to: l.to, at: l.at, reason: 'limit' }; } } },
    remap(from, to) { delete st.asked[from]; if (st.active[from]) { st.active[to] = st.active[from]; delete st.active[from]; delete st.tries['out<' + from]; save(); } },
    // a refresh during a fallback starts on the fallback model; an entry too old to act on (closed at the next tick) says nothing
    // (a session can have both: then the outage came second, and its model is the one it is on)
    modelFor(name) { const now = Date.now(), l = ALIAS.pick(st.limit, name); return Object.values(st.active).some(a => ALIAS.same(a.name, name) && !outOld(a, now)) ? conf.to : l && !limOld(l, now) ? l.to : null; },
    state: () => JSON.parse(JSON.stringify(st)),
  };
};
module.exports.OUTAGE = OUTAGE; module.exports.NOT_OUTAGE = NOT_OUTAGE; module.exports.fileLog = fileLog; module.exports.TRIES = TRIES;
