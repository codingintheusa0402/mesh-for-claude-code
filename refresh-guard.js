// Protected sessions (2026-12-24): the signals that say "do not replace this session now". Used by session-refresh.js for
// the sessions named under "protect" in mesh.local.json. A protected session is never refreshed, parked or compacted
// while one of its signals is on: not by the nightly run, not by the context cap (which otherwise refreshes despite running
// jobs), not by a request file, not by hand. Nothing is sent to it while it is held.
//
//   "protect": { "<exact session name>": {
//     "pane": true,          in a turn, waiting for an answer, a background shell, sub-agents            (false = normal rules only)
//     "jobs": true,          child processes that are not helpers, background tasks shown on its screen  (false = normal rules only)
//     "locks": ["~/x/*.lock"],  path patterns (~, and * or ? inside one path part): any existing path holds it
//     "lockMaxAgeH": 0,      above 0: a lock older than this many hours is ignored (a crashed job left it behind)
//     "procs": ["release\\.py"],  regular expressions: any running process whose command line matches holds it
//     "tasks": { "file": "~/x/TASKS.json", "list": "tasks", "field": "status", "values": ["in_progress"],
//                "holdField": "hold", "updatedField": "updated", "liveMin": 0, "stuckH": 24 },
//                            an open-task file with an entry in progress (tasksInProgress below is the one adapter)
//     "quietMin": 30,        minutes without a prompt, a reply or a transcript write it needs first (0 = off)
//     "reminders": false,    true: reminders set inside the session would end with it, so they hold it
//     "probe": { "cmd": ["python3", "~/x/busy.py"], "idle": [0], "cacheS": 60, "timeoutMs": 5000 },
//                            an own check: an exit code listed in "idle" = clear, anything else (also: it cannot run, it
//                            took longer than timeoutMs, at most 5 s) holds it. It never runs inside a synchronous call:
//                            probeNow() runs it in the background and keeps the answer at most cacheS (at most 60) seconds;
//                            held() only reads that answer, and no answer from the last cacheS seconds holds the session.
//     "park": false,         true = may be closed by the idle park
//     "compact": false,      true = may get the compact fallback
//     "retryMin": 30,        minutes between two looks while it is held
//     "proveMin": 20,        time limit for the first turn of its new session
//     "alert": "file"        stops, warnings and setup errors always go through the app's own alert path; "notify" = every
//                            alert does (also single failed attempts); "file" = single failed attempts stay in the alerts file
//   } }
// A setting of the wrong shape (an unknown or misspelled name, a command that is not a list, a pattern that is not a valid
// regular expression, a lock pattern whose folder does not exist or cannot be read, a task file or a busy check that does not
// exist, an entry with no signal at all) never turns the guard off: it holds the session and is named in the answer (signal
// "config"), so one alert can say what to fix. A name that starts with _ is a comment.
'use strict';
const fs = require('fs'), os = require('os'), path = require('path');
const { execFile } = require('child_process');

const HOME = os.homedir();
const tilde = p => String(p).replace(/^~(?=\/|$)/, HOME);
const short = p => String(p).replace(HOME, '~');

// not there, as opposed to: cannot be looked at (no permission, too many open files), which is unknown and holds the session
const absent = e => e.code === 'ENOENT' || e.code === 'ENOTDIR';
// path patterns: ~ for the home folder, * and ? inside one path part (no **). Returns the existing paths (at most 200);
// errs (a list) gets what could not be looked at.
function glob(pattern, errs = []) {
  const parts = path.resolve(tilde(pattern)).split(path.sep).filter(Boolean);
  let cur = [path.sep];
  for (const part of parts) {
    const next = [];
    if (!/[*?]/.test(part)) { for (const d of cur) next.push(path.join(d, part)); }
    else {
      const re = new RegExp('^' + part.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]') + '$');
      for (const d of cur) { let names = []; try { names = fs.readdirSync(d); } catch (e) { if (!absent(e)) errs.push(`${short(d)} cannot be read (${e.code})`); } for (const n of names) if (re.test(n)) next.push(path.join(d, n)); }
    }
    cur = next.slice(0, 200); if (!cur.length) return [];
  }
  return cur.filter(f => { try { fs.lstatSync(f); return true; } catch (e) { if (!absent(e)) errs.push(`${short(f)} cannot be read (${e.code})`); return false; } });
}

// lock and marker files that exist right now (older than lockMaxAgeH: left behind, ignored)
function locksHeld(p, now = Date.now(), errs = []) {
  const max = (+p.lockMaxAgeH || 0) * 3600e3, out = [];
  for (const pat of [].concat(p.locks || [])) for (const f of glob(pat, errs)) {
    if (max) { try { if (now - fs.lstatSync(f).mtimeMs > max) continue; } catch { continue; } }
    if (!out.includes(f)) out.push(f);
  }
  return out;
}

// ---- the task adapter: the ONE place that knows what an open-task file looks like ----
// spec: { file, list = "tasks", field = "status", values = ["in_progress"], holdField = "hold", updatedField = "updated", liveMin = 0, stuckH = 24 }
// The file is JSON: a list of tasks, or an object that holds the list under spec.list. A task is in progress when its
// spec.field is one of spec.values (case, spaces, dashes and underscores do not matter).
//   liveMin > 0: a task in progress that was not updated for that many minutes no longer counts, unless its holdField is true.
//   no file: unknown (a wrong path must not look like "nothing in progress"), unless spec.optional is true. A file that cannot be read or parsed: its .bak is tried; if that fails too the answer is
//   { unknown: why }, and unknown holds the session (never "nothing in progress").
// Returns { open: [{ id, text, hold, ageH }] } or { unknown: 'why' }.
function tasksInProgress(spec, now = Date.now()) {
  if (!spec || !spec.file) return { open: [] };
  const file = tilde(spec.file), key = spec.list || 'tasks';
  let j, err = '';
  for (const f of [file, file + '.bak']) {
    let t; try { t = fs.readFileSync(f, 'utf8'); } catch (e) { if (f === file && e.code === 'ENOENT' && spec.optional === true) return { open: [] }; err = err || (e.code === 'ENOENT' ? 'no backup copy' : String(e.code || e.message)); continue; }
    try { j = JSON.parse(t); break; } catch { err = 'not valid JSON'; }
  }
  if (j === undefined) return { unknown: `task file ${short(file)} cannot be read (${err})` };
  const list = Array.isArray(j) ? j : (j && Array.isArray(j[key]) ? j[key] : null);
  if (!list) return { unknown: `task file ${short(file)} has no "${key}" list` };
  const norm = v => String(v == null ? '' : v).trim().toLowerCase().replace(/[\s_-]+/g, '_');
  const field = spec.field || 'status', values = ([].concat(spec.values || []).length ? [].concat(spec.values) : ['in_progress']).map(norm);
  const holdF = spec.holdField || 'hold', updF = spec.updatedField || 'updated', liveMs = (+spec.liveMin || 0) * 60e3;
  const open = [];
  for (const t of list) {
    if (!t || typeof t !== 'object' || !values.includes(norm(t[field]))) continue;
    const at = Date.parse(t[updF]) || 0, age = at ? now - at : null;            // no time on it: age unknown, counts as live
    if (liveMs && !t[holdF] && age != null && age > liveMs) continue;
    open.push({ id: String(t.id == null ? '' : t.id), text: String(t.text || t.title || t.name || '').replace(/\s+/g, ' ').slice(0, 80), hold: !!t[holdF], ageH: age == null ? null : Math.round(age / 360e3) / 10 });
  }
  return { open };
}

// an own check of the team: a command whose exit code says idle or busy. It never blocks the app: probeNow() runs it in
// the background (at most 5 s, then it is killed) and keeps the answer; probeRead() only reads an answer that is at most
// cacheS (default and at most 60) seconds old. No such answer = held. Every failure (cannot start, killed, garbage) = held.
const probeCache = new Map(), probeRuns = new Map();
const probeKey = pr => JSON.stringify(pr && pr.cmd);
const probeTtl = pr => Math.min(60, Math.max(1, pr.cacheS == null ? 60 : +pr.cacheS || 1)) * 1000;
const probeTimeout = pr => Math.min(5000, Math.max(500, +pr.timeoutMs || 5000));
// young enough by the wall clock AND by a clock nobody can set: after the time was set back an old "clear" must not count again
const probeFresh = (pr, c, now) => !!c && now >= c.at && now - c.at < probeTtl(pr) && performance.now() - c.mono < probeTtl(pr);
function probeNow(pr, now = Date.now()) {
  if (!pr || !Array.isArray(pr.cmd) || !pr.cmd.length || pr.cmd.some(x => typeof x !== 'string')) return Promise.resolve(null);
  const key = probeKey(pr), c = probeCache.get(key);
  if (probeFresh(pr, c, now)) return Promise.resolve(c.r);
  if (probeRuns.has(key)) return probeRuns.get(key);
  const idle = [].concat(pr.idle == null ? [0] : pr.idle).map(Number);
  const run = new Promise(res => {
    let child; try {
      child = execFile(tilde(pr.cmd[0]), pr.cmd.slice(1).map(tilde), { timeout: probeTimeout(pr), killSignal: 'SIGKILL', maxBuffer: 1e6 }, (e, out, err) => {
        const code = !e ? 0 : typeof e.code === 'number' ? e.code : -1, line = String(out || '').split('\n').find(l => l.trim()) || '';
        const said = String(err || '').trim().split('\n').pop();         // an error text and no answer: the check itself failed (a missing script, a traceback)
        const r = e && (e.killed || e.signal) ? `its busy check did not answer within ${probeTimeout(pr) / 1000} s (unknown counts as busy)`
          : idle.includes(code) ? null : code === -1 ? `its busy check could not run (${String(e && (e.code || e.message)).slice(0, 60)}; unknown counts as busy)`
          : !line && said ? `its busy check failed (exit ${code}: ${said.trim().slice(0, 120)}; unknown counts as busy)`
          : `its busy check says busy (exit ${code}${line ? ': ' + line.trim().slice(0, 140) : ''})`;
        res(r);
      });
      child.stdin && child.stdin.end();
    } catch (e) { res(`its busy check could not run (${String(e.message).slice(0, 60)}; unknown counts as busy)`); }
  }).then(r => { probeCache.set(key, { at: Date.now(), mono: performance.now(), r }); probeRuns.delete(key); return r; });
  probeRuns.set(key, run);
  return run;
}
function probeRead(pr, now = Date.now()) {
  if (!pr) return null;
  const c = probeCache.get(probeKey(pr));
  if (!probeFresh(pr, c, now)) return 'its busy check has no answer from the last ' + Math.round(probeTtl(pr) / 1000) + ' s (unknown counts as busy)';
  return c.r;
}
// back-compat name: the cached answer only (never runs anything)
const probe = probeRead;

// settings of the wrong shape: each one is named; any of them holds the session (never "clear")
const NAMES = { '': ['enabled', 'pane', 'jobs', 'locks', 'lockMaxAgeH', 'procs', 'tasks', 'quietMin', 'reminders', 'probe', 'park', 'compact', 'retryMin', 'proveMin', 'alert'],
  tasks: ['file', 'list', 'field', 'values', 'holdField', 'updatedField', 'liveMin', 'stuckH', 'optional'], probe: ['cmd', 'idle', 'cacheS', 'timeoutMs'] };
const INTERPRETER = /(^|\/)(python[\d.]*|node|ruby|perl|sh|bash|zsh)$/;
function configErrors(p) {
  const out = [], isStrList = v => Array.isArray(v) && v.every(x => typeof x === 'string');
  if (!p || typeof p !== 'object') return ['its protect entry is not an object'];
  if (p.unreadable) return [`the protect settings cannot be read (${p.unreadable})`];      // session-refresh.js protectOf: every session is held then
  for (const [part, names] of Object.entries(NAMES)) { const o = part ? p[part] : p;
    if (o && typeof o === 'object') for (const k of Object.keys(o)) if (!names.includes(k) && !k.startsWith('_')) out.push(`unknown setting "${part ? part + '.' : ''}${k}"`); }
  for (const k of ['lockMaxAgeH', 'quietMin', 'retryMin', 'proveMin']) if (p[k] != null && !(+p[k] >= 0)) out.push(`"${k}" must be a number`);
  if (p.locks != null) {
    if (!(typeof p.locks === 'string' || isStrList(p.locks))) out.push('"locks" must be a list of path patterns');
    else for (const pat of [].concat(p.locks)) {
      const parts = path.resolve(tilde(pat)).split(path.sep), i = parts.findIndex(x => /[*?]/.test(x));
      const dir = (i < 0 ? parts.slice(0, -1) : parts.slice(0, i)).join(path.sep) || path.sep;
      try { fs.readdirSync(dir); } catch (e) { out.push(`lock pattern ${short(pat)}: folder ${short(dir)} ${absent(e) ? 'does not exist' : `cannot be read (${e.code})`}`); }
    }
  }
  if (p.procs != null) {
    if (!(typeof p.procs === 'string' || isStrList(p.procs))) out.push('"procs" must be a list of regular expressions');
    else for (const x of [].concat(p.procs)) { try { new RegExp(x); } catch { out.push(`process pattern ${JSON.stringify(x).slice(0, 60)} is not a valid regular expression`); } }
  }
  if (p.tasks != null) {
    if (!p.tasks || typeof p.tasks !== 'object' || typeof p.tasks.file !== 'string' || !p.tasks.file) out.push('"tasks" needs a "file" path');
    else if (p.tasks.values != null && !(typeof p.tasks.values === 'string' || isStrList(p.tasks.values))) out.push('"tasks.values" must be a list');
    else if (p.tasks.optional !== true && !fs.existsSync(tilde(p.tasks.file))) out.push(`task file ${short(p.tasks.file)} does not exist`);
  }
  if (p.probe != null) {
    if (!p.probe || typeof p.probe !== 'object' || !isStrList(p.probe.cmd) || !p.probe.cmd.length) out.push('"probe.cmd" must be a list like ["python3", "/path/check.py"]');
    else {
      if (p.probe.idle != null && !([].concat(p.probe.idle).length && [].concat(p.probe.idle).every(x => Number.isInteger(+x)))) out.push('"probe.idle" must be a list of exit codes');
      // the program, and the script an interpreter runs (its other arguments may name files that come and go)
      const cmd = /(^|\/)env$/.test(p.probe.cmd[0]) ? p.probe.cmd.slice(1) : p.probe.cmd, args = cmd.slice(1);
      const script = INTERPRETER.test(cmd[0] || '') && !args.some(a => /^-[cem]$/.test(a)) ? args.find(a => !a.startsWith('-') && /[./]/.test(a)) : null;
      if (script && !/^[~/]/.test(script)) out.push(`busy check ${script}: write its full path`);
      for (const f of [cmd[0], script]) if (f && /^[~/]/.test(f) && !fs.existsSync(tilde(f))) out.push(`busy check ${short(tilde(f))} does not exist`);
    }
  }
  const any = p.pane !== false || p.jobs !== false || p.locks || p.procs || p.tasks || p.probe || p.reminders || (p.quietMin == null ? 30 : +p.quietMin) > 0;
  if (!any) out.push('it has no signal at all (pane, jobs, locks, procs, tasks, probe, reminders and quietMin are all off)');
  return out;
}

// p: the session's settings; s: the session as the snapshot shows it;
// env: { now, jobs: [{ kind, cmd }], background: 'text', activityAt: ms, ps: () => [command lines] | null, phase }
// phase 'handover' (inside a refresh, just before the new session is told to continue): the quiet time is not asked for,
// because the handoff the session just wrote is itself activity. Every other signal still counts.
// phase 'show' (the session list in the settings window): a busy check that was not asked in the last minute is left out; it
// is asked when a refresh is really started.
// Returns [] when the session may be replaced, else [{ signal, why, long, deaf }]. long: a signal that may never end by itself
// (what to do about it); deaf: a check gave no answer, and unknown counts as busy.
function held(p, s, env = {}) {
  const out = [], now = env.now || Date.now(), add = (signal, why, more) => out.push({ signal, why, ...(more || {}) });
  const bad = configErrors(p); if (bad.length) add('config', 'its protect settings are wrong (' + bad.join('; ') + '): held until they are fixed', { config: bad });
  if (bad.length && !(p && typeof p === 'object')) return out;
  if (p.pane !== false) {
    if (s.health === 'working' || s.status === 'busy') add('pane', 'it is in the middle of a turn');
    else if (s.health === 'waiting' && s.status !== 'shell') add('pane', 'it waits for an answer');
    else if (s.status === 'shell') add('pane', 'it runs a background shell');
    if (s.subagents) add('pane', 'its sub-agents are running');
  }
  if (p.jobs !== false) {
    const js = env.jobs || [];
    if (js.length) add('jobs', `${js.length} child job(s) running (${js.slice(0, 3).map(j => String(j.cmd || j.kind || '').slice(0, 60)).join('; ')})`);
    else if (env.background) add('jobs', 'background tasks (' + env.background + ')');
  }
  const errs = [], locks = (typeof p.locks === 'string' || Array.isArray(p.locks)) ? locksHeld(p, now, errs) : [];
  if (locks.length) add('lock', `lock ${short(locks[0])}${locks.length > 1 ? ' and ' + (locks.length - 1) + ' more' : ''}`);
  else if (errs.length) add('lock', `lock path ${errs[0]}; unknown counts as busy`, { deaf: true });
  const pats = [].concat(p.procs || []).map(x => { try { return new RegExp(x); } catch { return null; } }).filter(Boolean);
  if (pats.length) {
    const rows = env.ps ? env.ps() : null;
    if (!rows) add('procs', 'the process list did not answer (unknown counts as busy)', { deaf: true });
    else { const hit = rows.find(c => pats.some(re => re.test(c))); if (hit) add('procs', 'a job is running (' + String(hit).slice(0, 80) + ')'); }
  }
  if (p.tasks) {
    const t = tasksInProgress(p.tasks, now);
    if (t.unknown) add('task', t.unknown + ' (unknown counts as busy)', { deaf: true });
    else if (t.open.length) {
      const o = t.open[0], lim = p.tasks.stuckH == null ? 24 : +p.tasks.stuckH, old = t.open.filter(x => lim > 0 && x.ageH != null && x.ageH > lim);
      add('task', `task in progress: ${o.id ? o.id + ' ' : ''}"${o.text}"${t.open.length > 1 ? ' and ' + (t.open.length - 1) + ' more' : ''}`,
        old.length ? { long: `${old[0].id || 'A task'} has been in progress for ${Math.round(old[0].ageH)} h: close or update that task if it is done` } : null);
    }
  }
  if (p.reminders) {
    const n = (s.roots || []).filter(r => r && r.kind === 'cron').length;
    if (n) add('reminders', `${n} reminder(s) set inside the session would end with it`);
  }
  const quiet = p.quietMin == null ? 30 : +p.quietMin;
  if (quiet > 0 && env.phase !== 'handover' && env.activityAt && now - env.activityAt < quiet * 60e3)
    add('activity', `it was active ${Math.max(0, Math.round((now - env.activityAt) / 60e3))} min ago (it needs ${quiet} quiet minutes)`);
  if (p.probe && (env.phase !== 'show' || probeFresh(p.probe, probeCache.get(probeKey(p.probe)), now))) {      // the cached answer only: probeNow() runs it, in the background
    const r = probeRead(p.probe, now); if (r) add('probe', r, /says busy/.test(r) ? null : { deaf: true });
  }
  return out;
}

module.exports = { glob, locksHeld, tasksInProgress, probe, probeNow, probeRead, configErrors, held, _clearProbeCache: () => { probeCache.clear(); probeRuns.clear(); } };
