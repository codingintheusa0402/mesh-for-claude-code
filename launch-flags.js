// The model and extra flags of a Claude session, added the same way wherever Mesh starts one (2026-12-24).
// A refresh and an unpark already started the new session with "--model <its configured model>" and its launch flags.
// A restore (the app reopens its sessions after a restart or a reboot: "claude --resume <id>") added the flags but no model,
// so the session came back on whatever model its conversation used last: a fallback model that was in force at the time,
// or one somebody picked by hand. With this, every start of a named session uses the model set for it (or the fallback
// model while a fallback is in force) and its launch flags; a session with nothing set is started exactly as before.
'use strict';
const fs = require('fs');

const OK_MODEL = /^(opus|sonnet|haiku|fable|claude-[\w.-]+)$/;
const OK_ARGS = /^[\w\s.:/~=,@+-]+$/;          // plain flags and paths only: nothing with quotes or shell characters

// the session name inside a flag string (-n, --name or --remote-control 'name'), else the fallback
function nameIn(flags, fallback) {
  return (/(?:^|\s)(?:-n|--name|--remote-control)\s+'([^']+)'/.exec(String(flags || '')) || [])[1] || fallback || '';
}

// flags + " --model X" (unless the flags already name a model) + the extra flags (unless already there). Unsafe values are dropped.
function sessionFlags(flags, o = {}) {
  let f = String(flags || '').trim();
  const model = String(o.model || '').trim(), extra = String(o.extra || '').trim();
  if (model && OK_MODEL.test(model) && !/(^|\s)--model(\s|=)/.test(f)) f += ' --model ' + model;
  if (extra && OK_ARGS.test(extra) && !f.includes(extra)) f += ' ' + extra;
  return f.trim();
}

// before the refresh module is up: the same two settings read straight from the team file ({ model: {name: id}, launchArgs: {name: flags} })
// and, when given, the app's own refresh settings (<userData>/session-refresh.json), whose model map wins as in the module
function fromFile(file, name, userFile) {
  let model = null, args = '';
  try { const L = JSON.parse(fs.readFileSync(file, 'utf8')); model = (L.model || {})[name] || null; args = String((L.launchArgs || {})[name] || '').trim(); } catch { }
  if (userFile) try { const U = JSON.parse(fs.readFileSync(userFile, 'utf8')); if ((U.model || {})[name]) model = U.model[name]; if (!args && (U.launchArgs || {})[name]) args = String(U.launchArgs[name]).trim(); } catch { }
  return { model, args };
}
// the last model a conversation really used (its transcript), for a restore of a session with no model set (2026-12-24):
// a model the owner picked by hand inside the session survives an app restart
function transcriptModel(file) {
  try {
    if (!file) return null;
    const fd = fs.openSync(file, 'r'), size = fs.fstatSync(fd).size, len = Math.min(size, 1 << 20), b = Buffer.alloc(len);
    fs.readSync(fd, b, 0, len, size - len); fs.closeSync(fd);
    const all = b.toString('utf8').match(/"model":"claude-[\w.-]+"/g) || [];
    return all.length ? all[all.length - 1].slice(9, -1) : null;
  } catch { return null; }
}
// the model for a restore ("claude --resume <id>"): set or fallback model if there is one, else the transcript's last model
const restoreModel = (lf, transcriptFile) => (lf && lf.model) || transcriptModel(transcriptFile) || null;

module.exports = { nameIn, sessionFlags, fromFile, transcriptModel, restoreModel, OK_MODEL, OK_ARGS };
