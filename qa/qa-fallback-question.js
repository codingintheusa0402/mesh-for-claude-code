// QA for the question "/model" itself can ask ("Switch model?", 2026-12-24), the limit marks and the outage/limit overlap.
// Fake sessions that draw Claude Code's real screens, read keys and save the default model as it does. No app, no tmux, no network.
// Run: node qa/qa-fallback-question.js [screen|answer|never|late|restart|giveup|outage|overlap|marks]      (no argument: all groups)
// MESH_SRC=<folder> tests another copy of the source (the code before this change must fail every group).
const fs = require('fs'), os = require('os'), path = require('path');
const SRC = process.env.MESH_SRC || path.join(__dirname, '..');
process.env.MESH_FALLBACK_SCALE = '0.001';        // 2 min = 120 ms, 10 min = 600 ms
process.env.MESH_FALLBACK_LOOK = '4';             // 0.8 s between two looks = 4 ms
process.env.MESH_QA = '1';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fq-'));
process.env.HOME = path.join(TMP, 'home'); fs.mkdirSync(path.join(process.env.HOME, '.claude'), { recursive: true });
const SETTINGS = path.join(process.env.HOME, '.claude', 'settings.json');
process.env.MESH_FALLBACK_STATUS = path.join(TMP, 'no-status.json');       // no network
const opus = works => { process.env.MESH_FALLBACK_PROBE = works ? 'true' : 'false'; }; opus(true);                       // does Opus answer when asked?
const create = require(path.join(SRC, 'model-fallback.js')), READY = require(path.join(SRC, 'pane-ready.js'));
const only = process.argv[2];
let pass = 0, fail = 0; const ck = (n, c, d) => { c ? pass++ : (fail++, console.log('FAIL', n, d === undefined ? '' : JSON.stringify(d).slice(0, 600))); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const run = async (fb, ms, gap = 12) => { const end = Date.now() + ms; while (Date.now() < end) { await fb.tick(); await sleep(gap); } };
const until = async (fb, cond, ms = +process.env.MESH_QA_WAIT || 25000, gap = 12) => { const end = Date.now() + ms; while (Date.now() < end && !cond()) { await fb.tick(); await sleep(gap); } return !!cond(); };

// ---- the screens
const RULE = '\u2500'.repeat(72), NAME = { opus: 'Opus 5.6', sonnet: 'Sonnet 5.6', fable: 'Fable 5.2' };
const famOf = id => (/fable|opus|sonnet/.exec(String(id)) || ['opus'])[0];
const REAL = ['  Switch model?', '  Your next response will be slower and use more tokens', '  This conversation is cached for the current model. Switching to Opus', '  5.6 means the full history gets re-read.',
  '  \u276f 1. Yes, switch to Opus 5.6', '    2. No, go back', '  enter to confirm \u00b7 esc to cancel'].join('\n');            // as captured from a live session, 2026-12-24
const ask = (to, o = {}) => ['  ' + RULE.slice(2), '  \x1b[1mSwitch model?\x1b[22m', '  \x1b[2mYour next response will be slower and use more tokens\x1b[22m', '',
  `  This conversation is cached for the current model. Switching to ${to}`, `  ${o.words || 'means the full history gets re-read.'}`, '',
  `  ${o.no ? ' ' : '\u276f'} 1. Yes, switch to ${to}`, `  ${o.no ? '\u276f' : ' '} 2. No, go back`, '', '  \x1b[2menter to confirm \u00b7 esc to cancel\x1b[22m'].join('\n');
const PERMIT = '  Bash command\n\n    rm -rf build\n\n  Do you want to proceed?\n  \u276f 1. Yes\n    2. No\n\n  enter to confirm \u00b7 esc to cancel';
const LIMIT = '  What do you want to do?\n\n  \u276f 1. Stop and wait for limit to reset\n    2. Add funds to continue with usage credits\n\n  enter to confirm \u00b7 esc to cancel';
const box = (name, typed = '') => `\x1b[38;5;244m${RULE} ${name} \u2500\x1b[39m\n\u276f\u00a0${typed}\n\x1b[38;5;244m${RULE}\x1b[39m\n  Opus 5.6 | $2.07 | ctx 22%\n  \u23f5\u23f5 bypass permissions on (shift+tab to cycle)`;

// ---- a session: draws a screen, takes a line and Enter, answers on the model it is on
class Fake {
  constructor(name, model, o = {}) { Object.assign(this, { name, sid: name + '-sid', model, told: model, modelAt: Date.now() - 5000, status: 'idle', health: 'idle', errors5m: 0, lastError: '', asks: true, hold: false, deaf: false, how: '', talk: '  some earlier talk', up: '', draft: '', pressed: 0, typed: [] }, o); }
  screen() { return this.talk + '\n\n' + (this.up || box(this.name, this.draft)); }
  set(id) { this.model = id; this.talk += `\n\u276f /model ${id}\n  \u23bf  Set model to ${NAME[famOf(id)]} and saved as your default for new sessions`;
    if (fs.existsSync(SETTINGS)) { const j = JSON.parse(fs.readFileSync(SETTINGS, 'utf8')); j.model = id; fs.writeFileSync(SETTINGS, JSON.stringify(j, null, 2) + '\n'); } }
  line(t) {                                        // a line and its Enter, from Mesh or from a person
    const m = /^\/model (\S+)$/.exec(t); if (!m) return;
    if (!this.asks) return this.set(m[1]);
    const show = () => { if (this.status === 'busy') return setTimeout(show, 5); this.want = m[1]; const to = NAME[famOf(m[1])];
      this.up = this.how === 'no' ? ask(to, { no: true }) : this.how === 'family' ? ask(NAME[famOf(m[1]) === 'sonnet' ? 'opus' : 'sonnet']) : this.how === 'other' ? PERMIT : this.how === 'words' ? ask(to, { words: 'draws from your paid usage credits.' }) : ask(to); };
    this.hold ? this.held = show : show();
  }
  release() { this.held(); }                       // hold: the question comes now, not right after the line
  enter() { this.pressed++; if (!this.up || this.deaf) return; const w = this.want; this.up = ''; this.want = ''; if (w) this.set(w); }      // "Yes" is the marked line
  person(key) { const w = this.want; this.up = ''; this.want = ''; if (key === '1') this.set(w); }
  answer() { this.told = this.model; this.modelAt = Date.now(); }                                                                           // one more reply: the report follows the real model
  view() { return { sid: this.sid, name: this.name, model: this.told, modelAt: this.modelAt, status: this.status, health: this.health, errors5m: this.errors5m, lastError: this.lastError }; }
}
const down = s => Object.assign(s, { errors5m: 3, lastError: 'API Error: 529 overloaded', health: 'error' }), up = s => Object.assign(s, { errors5m: 0, health: 'idle' });
const lim = (fable, o = {}) => [{ label: 'All models', kind: 'weekly_all', used: o.all || 40, resetsAt: 0 }, { label: 'Fable', kind: 'weekly_scoped', used: fable, resetsAt: o.resetsAt || Date.now() + 3600e3 }, ...(o.opus == null ? [] : [{ label: 'Opus', kind: 'weekly_scoped', used: o.opus, resetsAt: 0 }]), ...(o.sonnet == null ? [] : [{ label: 'Sonnet', kind: 'weekly_scoped', used: o.sonnet, resetsAt: 0 }])];
const F = 'claude-fable-5-2', O = 'claude-opus-5-6', O5 = 'claude-opus-5-5', S = 'claude-sonnet-5-5';
const MAP = x => ({ limitFallback: { ...x, Alpha: { from: F, to: O } } });
const saved = () => JSON.parse(fs.readFileSync(SETTINGS, 'utf8'));
const mk = (sessions, conf = {}, o = {}) => {
  fs.writeFileSync(SETTINGS, JSON.stringify({ first: 1, model: 'claude-haiku-5', last: [1, 2] }, null, 2) + '\n');
  const dir = o.dir || fs.mkdtempSync(path.join(TMP, 'ud-')), logs = [], alerts = [], w = { sessions, limits: [], at: null, onType: null };
  if (o.state) fs.writeFileSync(path.join(dir, 'model-fallback.json'), JSON.stringify(o.state));
  const get = sid => w.sessions.find(s => s.sid === sid);
  const ctx = { userData: dir, getSnap: () => ({ sessions: w.sessions.map(s => s.view()) }), alert: (t, b) => alerts.push(t + ' | ' + b), log: l => logs.push(l), claudeBin: async () => '/bin/echo',
    sendToSession: async (sid, t) => { const s = get(sid); if (w.onType) w.onType(sid, t); if (s.up) return { ok: false, err: 'it is waiting for you to pick an option (shown in its room)' }; if (s.draft) return { ok: false, err: 'its input box already has unsent text' }; s.typed.push(t); if (s.how === 'left') { s.draft = t; return { ok: true }; } if (s.how === 'stuck') { s.draft = t; return { ok: false, err: 'pasted, but the session did not take it (it is still in its input box)' }; } s.line(t); await sleep(1); return { ok: true }; },
    ready: async sid => READY.check(get(sid).screen()), screen: async sid => ({ text: get(sid).screen() }),
    enter: async (sid, same) => { const s = get(sid); if (!same(s.screen())) return { ok: false, changed: true }; s.enter(); return { ok: true }; },
    getLimits: async () => ({ limits: w.limits, at: w.at || Date.now() }), configuredModel: async () => 'claude-opus-5-5', conf };
  return { fb: create(ctx), again: () => create(ctx), w, ctx, logs, alerts, dir, disk: () => JSON.parse(fs.readFileSync(path.join(dir, 'model-fallback.json'), 'utf8')) };
};
const open = fb => Object.values(fb.state().asked || {}).filter(r => !r.through).length;
const clean = (t, ...ss) => ss.every(s => !s.up) && open(t.fb) === 0 && t.alerts.filter(a => !/^Model fallback (ON|OFF)/.test(a)).length === 0 && saved().model === 'claude-haiku-5' && saved().first === 1;

const groups = {
  // 1. exactly this question, on the screen now
  async screen() {
    const q = READY.modelQuestion; ck('screen: the check exists', typeof q === 'function'); if (typeof q !== 'function') return;
    const yes = (n, t) => { const r = q(t); ck('screen: ' + n, !!r && r.yes === true && r.to === 'Opus 5.6', r); }, not = (n, t) => { const r = q(t); ck('screen: ' + n, !(r && r.yes), r); };
    yes('the real screen', REAL); yes('the real screen under a conversation', '\u276f /model claude-opus-5-6\n\n' + REAL + '\n\n\n');
    yes('with blank lines, colours and a rule above', 'talk\n' + ask('Opus 5.6'));
    yes('a no-break space after the mark, capitals in the key line', REAL.replace('\u276f ', '\u276f\u00a0').replace('enter to', 'Enter to').replace('esc to', 'Esc to'));
    yes('a narrow pane: every line wrapped', '  Switch model?\n  Your next response will be\n  slower and use more tokens\n\n  This conversation is cached\n  for the current model.\n  Switching to Opus 5.6 means\n  the full history gets\n  re-read.\n\n  \u276f 1. Yes, switch to Opus\n       5.6\n    2. No, go back\n\n  enter to confirm \u00b7 esc to\n  cancel');
    yes('a wide pane: no line wrapped', REAL.replace('Opus\n  5.6', 'Opus 5.6'));
    yes('background agents listed under it', REAL + '\n\n  \u25cf main\n  \u25ef build-agent  running');
    yes('as the window hands over an in-app terminal', READY.fromXterm('\x1b[38;5;174m\u276f\x1b[0m /model claude-opus-5-6\r\n\r\n\x1b[38;5;153m' + RULE + '\r\n\x1b[2C\x1b[39;1mSwitch model?\r\n\x1b[0m  \x1b[2mYour next response will be slower and use more tokens\r\n\r\n\x1b[0m  This conversation is cached for the current model. Switching to \x1b[1mOpus\r\n\x1b[0m  \x1b[1m5.6\x1b[0m means the full history gets re-read.\r\n\r\n  \x1b[38;5;153m\u276f\x1b[1C\x1b[39;2m1.\x1b[0m \x1b[38;5;153mYes, switch to Opus 5.6\r\n\x1b[4C\x1b[39;2m2.\x1b[0m No, go back\r\n\r\n  \x1b[2menter to confirm \u00b7 esc to cancel\x1b[0m'));
    const no = q(ask('Opus 5.6', { no: true })); ck('screen: "No" is the marked line', !!no && no.yes === false, no);
    const fam = q(ask('Sonnet 5.6')); ck('screen: names the model it asks about', !!fam && fam.to === 'Sonnet 5.6', fam);
    not('a permission question', PERMIT); not('the limit menu', LIMIT); not('an empty screen', ''); not('the input box', box('Alpha'));
    not('the same options about paid credits', ask('Opus 5.6', { words: 'draws from your paid usage credits.' }));
    not('one more sentence in it', REAL.replace('re-read.', 're-read. It draws from your usage credits.'));
    not('a third option', REAL.replace('    2. No, go back', '    2. No, go back\n    3. Always'));
    not('another dialog with "Yes, switch to"', '  Switch marketplace?\n\n  \u276f 1. Yes, switch to Opus 5.6\n    2. No, go back\n\n  enter to confirm \u00b7 esc to cancel');
    not('another key confirms', REAL.replace('enter to confirm', 'space to confirm'));
    not('quoted in the conversation, input box under it', REAL + '\n\n' + box('Alpha'));
    not('quoted, a half-typed shell command under it', REAL + '\n\n' + RULE + '\n! rm -rf build\n' + RULE);
    not('quoted, another question under it', REAL + '\n\n' + PERMIT);
    not('quoted, the program has ended', REAL + '\n\nuser@host ~ % rm -rf build');
    not('the list of agents under it has the focus', REAL + '\n\n  \u276f \u25ef build-agent  running');
    not('not all of it on the screen', REAL.split('\n').slice(1).join('\n')); not('still being drawn', REAL.split('\n').slice(0, 5).join('\n'));
    const l = READY.look('\u276f /model opus\n  \u23bf  Set model to Fable 5.2 and saved\n\u276f /model opus\n  \u23bf  Set model to Opus 5.6 and saved as your default\n\n' + box('Alpha')); ck('screen: the last "Set model to" above the box', l.kind === 'box' && l.ok && l.set === 'Opus 5.6', l);
    ck('screen: typed text is reported', READY.look(box('Alpha', 'hello there')).text === 'hello there'); ck('screen: any other screen is "other"', READY.look(PERMIT).kind === 'other');
  },
  // 2. all four ways /model is typed: one Enter each, the default for new sessions as it was
  async answer() {
    let a = new Fake('Alpha', O5), t = mk([a]); down(a);
    ck('answer: outage: answered', await until(t.fb, () => a.model === 'sonnet') && a.pressed === 1 && a.typed.length === 1 && clean(t, a), [a.pressed, a.typed, t.alerts, saved()]);
    ck('answer: outage: entry kept, one line says so', !!t.fb.state().active['Alpha-sid'] && t.logs.filter(l => /asked "Switch model\?" after \/model sonnet: answered Yes/.test(l)).length === 1, t.logs);
    up(a); a.answer();
    ck('answer: back from it', await until(t.fb, () => a.model === 'opus') && a.pressed === 2 && a.typed[1] === '/model opus' && clean(t, a), [a.pressed, a.typed, t.alerts]);
    await run(t.fb, 500); ck('answer: nothing more after it', a.pressed === 2 && a.typed.length === 2 && !Object.keys(t.fb.state().active).length && !Object.keys(t.fb.state().asked).length, t.fb.state());
    a = new Fake('Alpha', F); t = mk([a], MAP()); t.w.limits = lim(100);
    ck('answer: weekly limit', await until(t.fb, () => a.model === O) && a.pressed === 1 && clean(t, a) && !!t.fb.state().limit.Alpha, [a.pressed, a.typed, t.alerts]);
    a.answer(); await run(t.fb, 100); t.w.limits = lim(3);
    ck('answer: back after its reset', await until(t.fb, () => a.model === F) && a.pressed === 2 && a.typed[1] === '/model ' + F && clean(t, a) && !t.fb.state().limit.Alpha, [a.pressed, a.typed, t.alerts]);
    a = new Fake('Alpha', F, { asks: false }); t = mk([a], MAP()); t.w.limits = lim(100); await until(t.fb, () => a.model === O); await run(t.fb, 100);
    ck('answer: no question: no Enter, closed at once', a.pressed === 0 && a.typed.length === 1 && clean(t, a), [a.pressed, open(t.fb), t.alerts, saved()]);
    a = new Fake('Alpha', F, { asks: false }); t = mk([a], MAP()); fs.writeFileSync(SETTINGS, JSON.stringify({ model: O })); t.w.limits = lim(100); await t.fb.tick();
    ck('answer: the default is that model already: closed at once by the line on the screen', a.model === O && open(t.fb) === 0 && saved().model === O, [a.model, open(t.fb), saved()]);
    fs.chmodSync(SETTINGS, 0o600); a = new Fake('Alpha', F); const j = { first: 1, model: 'claude-haiku-5', last: [1, 2] }; t = mk([a], MAP()); fs.chmodSync(SETTINGS, 0o600); t.w.limits = lim(100); await until(t.fb, () => a.model === O); await run(t.fb, 60);
    ck('answer: the settings file keeps its other keys and its mode', JSON.stringify(saved()) === JSON.stringify(j) && (fs.statSync(SETTINGS).mode & 0o777) === 0o600, [saved(), fs.statSync(SETTINGS).mode & 0o777]);
  },
  // 3. whatever is not exactly our own question gets no key
  async never() {
    for (const [how, re] of [['no', /"No" marked/], ['family', /asks about Sonnet 5\.6/], ['other', /no input box/], ['words', /no input box/]]) {
      const a = new Fake('Alpha', F, { how }), t = mk([a], MAP()); t.w.limits = lim(100); await until(t.fb, () => t.alerts.length); await run(t.fb, 200);
      ck(`never (${how}): /model once, no Enter, the screen stays`, a.pressed === 0 && a.typed.length === 1 && !!a.up, [a.pressed, a.typed]);
      ck(`never (${how}): one alert that says what is there`, t.alerts.length === 1 && /Answer the question in Alpha/.test(t.alerts[0]) && re.test(t.alerts[0]), t.alerts);
    }
    // /model typed by a person: no record, or ours is long through
    let a = new Fake('Alpha', O5), t = mk([a]); a.line('/model sonnet'); await run(t.fb, 200);
    ck('never: a person typed /model, Mesh never did', a.pressed === 0 && !!a.up && !t.alerts.length);
    opus(false); a = new Fake('Alpha', O5, { asks: false }); t = mk([a]); down(a); await until(t.fb, () => a.model === 'sonnet'); await run(t.fb, 40); a.asks = true; a.line('/model sonnet'); await run(t.fb, 200);
    ck('never: a person types the same /model after ours was through', a.pressed === 0 && !!a.up && !t.alerts.some(x => /question/i.test(x)), [a.pressed, t.alerts]); opus(true);
    a = new Fake('Alpha', F); t = mk([a], MAP()); t.w.limits = lim(100); let seen = 0; t.w.onType = () => { seen++; a.draft = '/model ' + O; }; await until(t.fb, () => seen); a.draft = ''; a.line('/model ' + O); await run(t.fb, 200);
    ck('never: a person was typing that very command: refused, and their question is theirs', a.pressed === 0 && a.typed.length === 0 && !!a.up, [a.pressed, a.typed]);
    // the screen changes between the look and the key
    a = new Fake('Alpha', F); t = mk([a], MAP()); t.w.limits = lim(100); const enter = t.ctx.enter; t.ctx.enter = async (sid, same) => { a.up = PERMIT; a.want = ''; return enter(sid, same); }; await run(t.fb, 100);
    ck('never: the question gave way to another one just before the key', a.pressed === 0 && a.up === PERMIT, a.pressed);
  },
  // 4. the question comes late
  async late() {
    let a = new Fake('Alpha', F, { hold: true }), t = mk([a], MAP()); t.w.limits = lim(100); await t.fb.tick();
    ck('late: typed, nothing on the screen yet, still watched', a.typed.length === 1 && a.pressed === 0 && !a.up && open(t.fb) === 1);
    a.release(); ck('late: answered at a later tick', await until(t.fb, () => a.model === O) && a.pressed === 1 && clean(t, a), [a.pressed, t.alerts, saved()]);
    await sleep(320); await t.fb.tick(); await t.fb.tick(); ck('late: the default is right after it too', saved().model === 'claude-haiku-5' && !Object.keys(t.fb.state().asked).length, saved());
    a = new Fake('Alpha', O5, { status: 'busy' }); t = mk([a]); down(a); await until(t.fb, () => a.typed.length === 1);      // typed mid-turn: it waits for the end of the turn,
    const end = Date.now() + 1500; await until(t.fb, () => t.fb.state().okSince && Date.now() - t.fb.state().okSince > 700 && Date.now() > end);    // and Opus is back for 10 minutes before that
    ck('late: typed mid-turn: watched until the turn ends, no second /model behind it', a.pressed === 0 && open(t.fb) === 1 && a.typed.length === 1, [open(t.fb), a.typed]); a.status = 'idle'; up(a);
    ck('late: answered when the turn is over, and only then the way back', await until(t.fb, () => a.model === 'opus') && a.pressed === 2 && a.typed.join() === '/model sonnet,/model opus' && clean(t, a), [a.pressed, a.typed, t.alerts]);
    opus(false); a = new Fake('Alpha', O5, { status: 'busy', hold: true }); t = mk([a]); down(a); await until(t.fb, () => a.typed.length === 1); await run(t.fb, 200); const still = open(t.fb); a.model = 'claude-sonnet-5-6'; a.answer(); await t.fb.tick();
    ck('late: its answers come from that model, the turn goes on: through', still === 1 && open(t.fb) === 0, [still, open(t.fb)]); opus(true);
    a = new Fake('Alpha', F, { how: 'stuck' }); t = mk([a], MAP()); t.w.limits = lim(100); await until(t.fb, () => t.alerts.length); await run(t.fb, 100);
    ck('late: the command got stuck in the input box: one alert, not typed again', t.alerts.length === 1 && /unsent text/.test(t.alerts[0]) && a.typed.length === 1 && a.pressed === 0, [t.alerts, a.typed]); a.how = ''; a.draft = ''; a.line('/model ' + O);
    ck('late: a person sends it off: its question is still ours, and nothing is left open', await until(t.fb, () => a.model === O && t.fb.state().limit.Alpha) && !a.up && open(t.fb) === 0 && t.alerts.length === 1 && a.pressed === a.typed.length && saved().model === 'claude-haiku-5', [a.pressed, a.typed, t.alerts, saved()]);
    a = new Fake('Alpha', F, { how: 'left' }); t = mk([a], MAP()); t.w.limits = lim(100); await t.fb.tick(); t.w.limits = lim(3); await until(t.fb, () => t.alerts.length); await run(t.fb, 200);
    ck('late: said to be sent, but it never left the input box: one alert says so', t.alerts.length === 1 && /unsent text/.test(t.alerts[0]) && a.typed.length === 1 && a.pressed === 0, [t.alerts, a.typed]);
    a = new Fake('Alpha', F, { hold: true }); t = mk([a], MAP()); t.w.limits = lim(100); await t.fb.tick(); await until(t.fb, () => !open(t.fb), 8000);
    ck('late: no question for 2 minutes: not watched any more', open(t.fb) === 0 && !t.alerts.length, open(t.fb)); a.hold = false; a.line('/model ' + O); await run(t.fb, 200);
    ck('late: a question a person opens after that is theirs', a.pressed === 0 && !!a.up);
  },
  // 5. the app is restarted in between
  async restart() {
    let a = new Fake('Alpha', F, { hold: true }), t = mk([a], MAP()), before = null; t.w.limits = lim(100);
    t.w.onType = () => { before = t.disk().asked; }; await t.fb.tick(); a.release();
    ck('restart: the record is on disk before the first key', !!before && !!before['Alpha-sid'] && before['Alpha-sid'].model === O, before);
    ck('restart: the question opened while the app was away', !!a.up && a.pressed === 0); t.fb = t.again();
    ck('restart: the new run answers it', await until(t.fb, () => a.model === O) && a.pressed === 1 && a.typed.length === 1 && clean(t, a), [a.pressed, a.typed, t.alerts]);
    a = new Fake('Alpha', F, { deaf: true }); t = mk([a], MAP()); t.w.limits = lim(100); await t.fb.tick(); const n = a.pressed; t.fb = t.again(); await t.fb.tick(); t.fb = t.again(); await until(t.fb, () => t.alerts.length); await run(t.fb, 200); t.fb = t.again(); await run(t.fb, 200);
    ck('restart: one Enter in one tick, tries are counted across restarts, one alert', n === 1 && a.pressed === 3 && t.alerts.length === 1, [n, a.pressed, t.alerts]);
    for (const [what, state, name] of [['limit', { limit: { Alpha: { sid: 'Alpha-sid', from: F, to: O, at: Date.now() - 200, was: F, resetsAt: Date.now() + 1e6, label: 'Fable' } } }, O], ['active', { active: { 'Alpha-sid': { name: 'Alpha', from: O5, to: 'sonnet', at: Date.now() - 200, was: O5, reason: 'x' } }, startedAt: Date.now() - 200, alerted: true }, 'sonnet']]) {
      a = new Fake('Alpha', what === 'limit' ? F : O5); a.line('/model ' + name); t = mk([a], MAP(), { state }); t.w.limits = lim(100); down(a);
      ck(`restart: a switch typed by the version before this one (${what})`, await until(t.fb, () => a.model === name, 8000) && a.pressed === 1 && a.typed.length === 0, [a.pressed, a.typed]);
    }
    a = new Fake('Alpha', F, { hold: true }); t = mk([a], MAP()); t.w.limits = lim(100); await t.fb.tick(); a.release(); const off = create({ ...t.ctx, conf: { ...t.ctx.conf, enabled: false } });
    ck('restart: with the fallback switched off, an open question is still seen through', await until(off, () => a.model === O) && a.pressed === 1, a.pressed);
  },
  // 6. an Enter that does nothing: three, one alert, then silence; it ends when a person answers
  async giveup() {
    const a = new Fake('Alpha', O5, { deaf: true }), t = mk([a]); down(a); await until(t.fb, () => t.alerts.length > 1); await run(t.fb, 900);
    ck('giveup: three Enters, not more', a.pressed === 3, a.pressed);
    ck('giveup: one alert that says what to press', t.alerts.filter(x => /question|waits at/i.test(x) && !/^Model fallback ON/.test(x)).length === 1 && t.alerts.some(x => /Press Enter in Alpha/.test(x) && /1\. Yes, switch to Sonnet 5\.6/.test(x) && /pressed Enter 3 times/.test(x)), t.alerts);
    ck('giveup: the ON alert does not count it as moved', t.alerts.some(x => /^Model fallback ON/.test(x) && /Alpha \(still waits at a question\)/.test(x)), t.alerts);
    ck('giveup: the ON alert title counts only sessions that really moved', t.alerts.some(x => /^Model fallback ON: 0 session\(s\) moved to \w+, 1 not confirmed yet/.test(x)) && !t.alerts.some(x => /^Model fallback ON: [1-9]\d* session\(s\) moved/.test(x)), t.alerts);
    ck('giveup: one log line for it', t.logs.filter(l => /still open after 3 tries/.test(l)).length === 1, t.logs); const n = t.logs.length;
    up(a); await run(t.fb, 900); ck('giveup: no /model into the open question, no second alert when Opus is back', a.pressed === 3 && a.typed.length === 1 && t.alerts.length === 2 && t.logs.length <= n + 1, [a.typed, t.alerts, t.logs.slice(n)]);
    opus(false); await until(t.fb, () => !t.fb.state().okSince); a.deaf = false; a.person('1'); ck('giveup: a person answers: the default is put back all the same', await until(t.fb, () => saved().model === 'claude-haiku-5' && open(t.fb) === 0, 8000) && a.typed.length === 1, [saved(), a.typed]); opus(true);
    ck('giveup: and the way back works again', await until(t.fb, () => a.typed.length === 2) && a.typed[1] === '/model opus' && a.pressed === 4, [a.typed, a.pressed]);
  },
  // 7. an outage: 12 Opus sessions, every one of them asks
  async outage() {
    opus(false); let ss = Array.from({ length: 12 }, (_, i) => new Fake('S' + (i + 1), i % 2 ? O5 : O, { hold: i % 4 === 3 })), t = mk(ss); ss.forEach(down);
    await until(t.fb, () => ss.every(s => s.typed.length)); ck('outage: nine moved at once, three whose question is late', ss.filter(s => s.model === 'sonnet').length === 9 && open(t.fb) === 3, ss.map(s => s.model)); ss.filter(s => s.hold).forEach(s => { s.hold = false; s.release(); });
    ck('outage: all 12 moved', await until(t.fb, () => ss.every(s => s.model === 'sonnet')), ss.map(s => s.model)); await until(t.fb, () => t.alerts.length); await run(t.fb, 200);
    ck('outage: one /model and one Enter each, nobody left at a question', ss.every(s => s.pressed === 1 && s.typed.length === 1) && clean(t, ...ss), ss.map(s => [s.name, s.pressed, s.typed.length, !!s.up]));
    ck('outage: one alert (ON)', t.alerts.length === 1 && /ON: 12 session/.test(t.alerts[0]) && !/waits/.test(t.alerts[0]), t.alerts);
    opus(true); ss.forEach(s => { up(s); s.answer(); });
    ck('outage: all 12 back on Opus', await until(t.fb, () => ss.every(s => s.model === 'opus')), ss.map(s => s.model)); await until(t.fb, () => t.alerts.length > 1); await run(t.fb, 200); opus(false);
    ck('outage: again one /model and one Enter each', ss.every(s => s.pressed === 2 && s.typed.length === 2) && clean(t, ...ss) && t.alerts.length === 2, [ss.map(s => [s.pressed, s.typed.length]), t.alerts]);
    // a question Mesh does not know (a later Claude Code may word it differently): it must not freeze them all
    ss = Array.from({ length: 12 }, (_, i) => new Fake(i ? 'S' + i : 'Alpha', O, { how: 'words' })); t = mk(ss, MAP()); ss.forEach(down); await until(t.fb, () => t.alerts.filter(x => /^Answer the question in/.test(x)).length > 1, 12000); await run(t.fb, 300);
    const held = ss.filter(s => s.up);
    ck('outage, unknown question: two sessions held at most, no key pressed', held.length === 2 && ss.every(s => s.pressed === 0) && ss.filter(s => s.typed.length).length === 2, ss.map(s => [s.name, s.typed.length]));
    ck('outage, unknown question: a session named in the config is not one of them', !held.some(s => s.name === 'Alpha'), held.map(s => s.name));
    ck('outage, unknown question: one alert for each of the two, saying that Mesh holds back', t.alerts.filter(x => /^Answer the question in/.test(x)).length === 2 && t.alerts.some(x => /types \/model into no other one/.test(x)), t.alerts);
    held.forEach(s => s.person('1')); ss.forEach(s => { s.how = ''; }); ck('outage, unknown question: goes on when they are free', await until(t.fb, () => ss.every(s => s.model === 'sonnet')), ss.map(s => s.model));
    // one session that hangs for its own reasons does not stop the others
    ss = Array.from({ length: 12 }, (_, i) => new Fake('S' + i, O, { deaf: i === 3 })); t = mk(ss); ss.forEach(down);
    ck('outage: one deaf session, the other 11 are moved', await until(t.fb, () => ss.every((s, i) => i === 3 || s.model === 'sonnet')) && ss[3].pressed <= 3, ss.map(s => s.model)); opus(true);
  },
  // 8. outage and weekly limit at once: never back onto a used-up model
  async overlap() {
    // moved off Opus by its own limit; it has not answered since, so its report still says Opus
    const map = { limitFallback: { Alpha: { from: O5, to: S } } }; let a = new Fake('Alpha', O5), b = new Fake('Beta', O5), t = mk([a, b], map); t.w.limits = lim(10, { opus: 100 });
    await until(t.fb, () => a.model === S); t.w.limits = lim(10, { opus: 100 }); down(a); down(b); await until(t.fb, () => b.model === 'sonnet'); await run(t.fb, 100);
    ck('overlap: an Opus outage leaves a session alone that its limit moved off Opus', a.typed.length === 1 && a.model === S && b.typed.length === 1, [a.typed, b.typed]);
    up(a); up(b); b.answer(); await until(t.fb, () => t.logs.some(l => /is used up: it stays on/.test(l)), 12000); await run(t.fb, 300);
    ck('overlap: after it, nobody goes back onto the used-up Opus', a.typed.length === 1 && b.typed.length === 1 && !!t.fb.state().active['Beta-sid'], [a.typed, b.typed]);
    ck('overlap: one log line says why', t.logs.filter(l => /weekly limit of opus is used up: it stays on sonnet/.test(l)).length === 1, t.logs);
    t.w.limits = lim(10, { opus: 4 }); ck('overlap: the limit is free again: both go back', await until(t.fb, () => /opus/.test(b.model) && a.model === O5) && b.typed.length === 2 && a.typed.length === 2, [a.typed, b.typed]);
    // moved onto Opus by its limit: an Opus outage does concern it, and it returns to that very model
    a = new Fake('Alpha', F); t = mk([a], MAP()); t.w.limits = lim(100); await until(t.fb, () => a.model === O); down(a);
    ck('overlap: moved onto Opus by its limit: the outage fallback protects it', await until(t.fb, () => a.model === 'sonnet') && t.fb.modelFor('Alpha') === 'sonnet', [a.typed]); a.answer(); up(a);
    ck('overlap: and it returns to the model of its limit fallback', await until(t.fb, () => a.model === O) && a.typed[2] === '/model ' + O, a.typed); await run(t.fb, 300);
    ck('overlap: its limit fallback is still in force', !!t.fb.state().limit.Alpha && t.fb.modelFor('Alpha') === O, t.fb.state().limit); a.answer(); await run(t.fb, 60); t.w.limits = lim(2);
    ck('overlap: so it still goes home after the reset', await until(t.fb, () => a.model === F) && a.typed.length === 4 && a.pressed === 4, [a.typed, a.pressed]);
    a = new Fake('Alpha', O5); t = mk([a]); t.w.limits = lim(10, { sonnet: 100 }); down(a); await until(t.fb, () => t.logs.length, 8000); await run(t.fb, 300);
    ck('overlap: an outage moves nobody onto a used-up model either', a.typed.length === 0 && t.logs.length === 1, t.logs);
  },
  // 9. limitFallback.at and backBelow
  async marks() {
    let a = new Fake('Alpha', F), t = mk([a], MAP({ at: 97 })); t.w.limits = lim(96); await run(t.fb, 80);
    ck('marks: at 97: nothing at 96', a.typed.length === 0); t.w.limits = lim(97);
    ck('marks: switched at 97', await until(t.fb, () => a.model === O) && a.pressed === 1 && /97%/.test(t.logs.join()), [a.typed, t.logs]); a.answer();
    t.w.limits = lim(99); await run(t.fb, 80); t.w.limits = lim(50); await run(t.fb, 80); ck('marks: not back at 99, not back at 50', a.typed.length === 1);
    t.w.limits = lim(49); ck('marks: reset early: back below 50, the old reset time still ahead', await until(t.fb, () => a.model === F) && a.typed[1] === '/model ' + F && t.logs.some(l => /limit reset early/.test(l)), [a.typed, t.logs]); a.answer();
    for (const n of [49, 60, 80, 96]) { t.w.limits = lim(n); await run(t.fb, 60); } ck('marks: no ping-pong: it stays while the number climbs to 96', a.typed.length === 2 && !t.fb.state().limit.Alpha, a.typed);
    t.w.limits = lim(97); ck('marks: and moves again only at 97', await until(t.fb, () => a.typed.length === 3) && a.typed[2] === '/model ' + O, a.typed);
    // 0 % is also what a missing number reads as
    a = new Fake('Alpha', F); t = mk([a], MAP({ at: 97 })); t.w.limits = lim(98); t.w.at = Date.now(); await until(t.fb, () => a.model === O); a.answer(); t.w.limits = lim(0); t.w.at = Date.now(); await run(t.fb, 100);
    ck('marks: one reading of 0% moves nobody', a.typed.length === 1); t.w.limits = lim(98); t.w.at = Date.now(); await run(t.fb, 50); t.w.limits = lim(0); t.w.at = Date.now(); await run(t.fb, 50); ck('marks: nor two that are not in a row', a.typed.length === 1);
    t.w.at = null; ck('marks: a second one in a row does', await until(t.fb, () => a.model === F) && a.typed.length === 2, a.typed);
    // the reset time has passed
    a = new Fake('Alpha', F); t = mk([a], MAP({ at: 97 })); t.w.limits = lim(98, { resetsAt: Date.now() + 150 }); await until(t.fb, () => a.model === O); a.answer(); t.w.limits = lim(97); await run(t.fb, 200); ck('marks: reset time passed, number not under `at`: stays', a.typed.length === 1);
    t.w.limits = lim(70); ck('marks: reset time passed and the number is under `at`: back', await until(t.fb, () => a.model === F) && !t.logs.some(l => /reset early/.test(l)), t.logs);
    // a person puts it back above the mark
    a = new Fake('Alpha', F, { asks: false }); t = mk([a], MAP({ at: 97 })); t.w.limits = lim(97); await until(t.fb, () => a.model === O); a.answer(); await run(t.fb, 60); a.set(F); await sleep(5); a.answer(); t.w.limits = lim(98); await run(t.fb, 300);
    ck('marks: put back by hand at 98: left there', a.typed.length === 1 && a.model === F && t.logs.some(l => /left there until it is used up/.test(l)), [a.typed, t.logs]);
    t.w.limits = lim(100); ck('marks: moved once the limit is used up', await until(t.fb, () => a.model === O) && a.typed.length === 2, a.typed);
    // the values
    const at = async (x, used, c) => { const s = new Fake('Alpha', F), m = MAP(x); Object.assign(m.limitFallback.Alpha, c); const k = mk([s], m); k.w.limits = lim(used); await run(k.fb, 60); return [s.typed.length, k.logs.filter(l => /not allowed/.test(l)).length]; };
    ck('marks: default 100', String(await at({}, 99)) === '0,0' && String(await at({}, 100)) === '1,0'); ck('marks: "97" as text works', String(await at({ at: '97' }, 97)) === '1,0'); ck('marks: 50 is allowed', String(await at({ at: 50 }, 50)) === '1,0');
    for (const bad of [49, 101, 0.97, 'x', '']) ck(`marks: ${JSON.stringify(bad)} is not allowed: 100 is used, said once`, String(await at({ at: bad }, 99)) === '0,1', await at({ at: bad }, 99));
    ck('marks: one session can have its own number', String(await at({ at: 97 }, 90, { at: 90 })) === '1,0');
    a = new Fake('Alpha', F); t = mk([a], MAP({ at: 90, backBelow: 30 })); t.w.limits = lim(90); await until(t.fb, () => a.model === O); a.answer(); t.w.limits = lim(31); await run(t.fb, 80); const stay = a.typed.length; t.w.limits = lim(29);
    ck('marks: backBelow 30', stay === 1 && await until(t.fb, () => a.model === F), [stay, a.typed]);
    a = new Fake('Alpha', F); t = mk([a], MAP({ at: 60, backBelow: 80 })); t.w.limits = lim(60); await until(t.fb, () => a.model === O); a.answer(); t.w.limits = lim(59); await run(t.fb, 100);
    ck('marks: backBelow above `at` is not allowed: it would swing', a.typed.length === 1 && t.logs.filter(l => /"backBelow": 80 is not allowed/.test(l)).length === 1, [a.typed, t.logs]);
  },
};
(async () => {
  for (const [name, fn] of Object.entries(groups)) { if (only && only !== name) continue; try { await fn(); } catch (e) { fail++; console.log('FAIL', name, 'threw:', e.stack.split('\n').slice(0, 3).join(' ')); } }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { }
  console.log(`fallback-question QA${only ? ' (' + only + ')' : ''}: ${pass} pass, ${fail} fail`); process.exit(fail || !pass ? 1 : 0);
})();
