#!/usr/bin/env node
// QA: session aliases (session-alias.js and the places that use it). Headless: no network, no tmux, no model call,
// nothing outside a temp folder (HOME itself points into it).   node qa/qa-session-alias.js
const fs = require('fs'), os = require('os'), path = require('path');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-alias-'));
process.env.HOME = path.join(TMP, 'home'); fs.mkdirSync(process.env.HOME, { recursive: true });
process.env.MESH_HANDOFFS = path.join(TMP, 'handoffs'); process.env.MESH_REFRESH_LOG = path.join(TMP, 'refresh.log');
process.env.MESH_REFRESH_REQUESTS = path.join(TMP, 'requests'); delete process.env.MESH_ALIASES_JSON;
const ROOT = path.join(__dirname, '..'), A = require(path.join(ROOT, 'session-alias.js'));

let pass = 0, fail = 0;
const ok = (c, what) => { if (c) pass++; else { fail++; console.log('FAIL ' + what); } };
const eq = (a, b, what) => ok(JSON.stringify(a) === JSON.stringify(b), `${what}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const NEW = 'Atlas', OLD = 'Old Project Name', THIRD = 'Third One', NEAR = 'Atlas Two';

(async () => {
  // 1. names
  A.set({ [NEW]: [OLD] });
  eq(A.display(OLD), NEW, '1 old name shows as the new one'); eq(A.display(NEW), NEW, '1 new name stays');
  eq(A.display('old project NAME'), NEW, '1 case does not matter'); eq(A.names(OLD), [NEW, OLD], '1 names of the session');
  eq(A.display(THIRD), THIRD, '1 third session keeps its name'); eq(A.names(THIRD), [THIRD], '1 third session has one name');
  ok(A.same(OLD, NEW) && A.same(NEW, OLD), '1 both names are the same session'); ok(!A.same(NEW, THIRD), '1 third is another session');
  ok(!A.same(NEW, NEAR) && A.display(NEAR) === NEAR, '1 a longer name is another session'); ok(!A.same('third one', THIRD), '1 other names still compare exactly');

  // 2. settings stored by name: both names read the same value; a move to the shown name loses nothing
  const cfg = { sessions: { [OLD]: 'weekends', [THIRD]: 'exclude' }, model: { [OLD]: 'opus' }, tok: { [OLD]: { d: 1 } }, parked: {}, last: { [THIRD]: { at: 1 } } };
  eq(A.pick(cfg.sessions, NEW), 'weekends', '2 new name reads the old setting'); eq(A.pick(cfg.sessions, OLD), 'weekends', '2 old name reads it too');
  eq(A.pick(cfg.sessions, THIRD), 'exclude', '2 third reads its own'); eq(A.pick(cfg.model, THIRD), undefined, '2 third has no model set');
  eq(A.keyOf(cfg.sessions, NEW), OLD, '2 the key in use is found'); eq(A.keyOf({}, OLD), NEW, '2 a new setting goes under the shown name');
  eq(A.rekey(cfg, ['sessions', 'model', 'tok', 'parked', 'last']), 3, '2 three entries move');
  eq(cfg.sessions, { [THIRD]: 'exclude', [NEW]: 'weekends' }, '2 moved, third untouched'); eq(cfg.tok[NEW], { d: 1 }, '2 state moved whole'); eq(cfg.last, { [THIRD]: { at: 1 } }, '2 third state untouched');
  const both = { model: { [NEW]: 'sonnet', [OLD]: 'opus' } }; eq(A.rekey(both, ['model']), 0, '2 nothing moves over an own setting'); eq(both.model, { [NEW]: 'sonnet', [OLD]: 'opus' }, '2 nothing overwritten');

  // 3. the snapshot: one shown name, plain data
  const snap = { sessions: [{ sid: 's1', name: OLD }, { sid: 's2', name: THIRD }, { sid: 's3', name: NEAR }] };
  for (const s of snap.sessions) A.apply(s);
  eq(snap.sessions.map(s => s.name), [NEW, THIRD, NEAR], '3 shown names'); eq(snap.sessions[0].aka, [OLD], '3 other names carried'); eq(snap.sessions[0].nameWas, OLD, '3 own name kept for reference');
  eq(Object.keys(snap.sessions[1]), ['sid', 'name'], '3 third session object untouched'); eq(Object.keys(snap.sessions[2]), ['sid', 'name'], '3 near name untouched');
  const renamed = { sid: 's1', name: NEW }; eq(A.apply(renamed), false, '3 already renamed: no change'); eq(renamed, { sid: 's1', name: NEW, aka: [OLD] }, '3 already renamed: still knows its old name');
  let cloned = false; try { structuredClone(snap); cloned = true; } catch { } ok(cloned, '3 snapshot can cross to the window (plain data)');

  // 4. a target given by either name reaches the one session once
  const got = {}, send = name => { const hit = A.find(snap.sessions, name); for (const s of hit) got[s.sid] = (got[s.sid] || 0) + 1; return hit.length; };
  eq(send(OLD), 1, '4 old name: one session'); eq(got, { s1: 1 }, '4 old name: delivered once, to it'); eq(send(NEW), 1, '4 new name: one session'); eq(got, { s1: 2 }, '4 new name: the same session, once more');
  eq(send(THIRD), 1, '4 third by its name'); eq(got, { s1: 2, s2: 1 }, '4 third got only its own'); eq(send('Nobody'), 0, '4 unknown name reaches nobody'); eq(send(NEAR), 1, '4 near name is its own session');

  // 5. pictures picked under the old name
  const pics = { [OLD]: { file: 'a.gif' }, [THIRD]: { file: 'b.gif' } }, sp = A.spread(pics);
  eq(sp[NEW], { file: 'a.gif' }, '5 picture under the new name'); eq(sp[OLD], { file: 'a.gif' }, '5 and still under the old one'); eq(Object.keys(pics), [OLD, THIRD], '5 stored picks untouched'); eq(sp[THIRD], { file: 'b.gif' }, '5 third keeps its picture');

  // 6. handoff folder and lineage: the folder it already has
  const H = process.env.MESH_HANDOFFS, L = require(path.join(ROOT, 'lineage.js')), slug = L.slug, oldDir = path.join(H, slug(OLD));
  fs.mkdirSync(oldDir, { recursive: true }); fs.writeFileSync(path.join(oldDir, 'HANDOFF.md'), '# HANDOFF\n');
  fs.writeFileSync(path.join(oldDir, 'lineage.json'), JSON.stringify({ lid: 'L-00000000aa', name: OLD, machine: 'm', gens: [{ sid: 's1', gen: 1, start: 1, end: 0, why: 'first' }] }));
  eq(A.dir(H, NEW, slug), oldDir, '6 new name: same handoff folder'); eq(A.dir(H, OLD, slug), oldDir, '6 old name: same handoff folder'); eq(L.fileOf(H, NEW), path.join(oldDir, 'lineage.json'), '6 same lineage file');
  eq(L.ensure(H, { name: NEW, machine: 'm', sid: 's1' }), { lid: 'L-00000000aa', gen: 1 }, '6 same lineage, same generation');
  eq(L.record(H, { name: NEW, machine: 'm', from: 's1', to: 's1b', why: 'nightly' }), { lid: 'L-00000000aa', gen: 2 }, '6 next generation joins it');
  ok(!fs.existsSync(path.join(H, slug(NEW))), '6 no second folder under the new name'); eq(JSON.parse(fs.readFileSync(path.join(oldDir, 'lineage.json'), 'utf8')).gens.length, 2, '6 written into the old folder');
  eq(L.index(H).get('s1b').name, NEW, '6 lineage shown under the new name');
  L.ensure(H, { name: THIRD, machine: 'm', sid: 's2' }); ok(fs.existsSync(path.join(H, slug(THIRD), 'lineage.json')), '6 third gets its own folder as before');

  // 7. the refresh settings (real module, saved copy written under the old name)
  const { createRefresh } = require(path.join(ROOT, 'session-refresh.js'));
  const stub = ud => ({ userData: ud, getSnap: () => ({ sessions: [] }), findTranscript: () => null, panes: { has: () => false, list: () => [] }, hermes: { forget() { } }, tmux: () => null,
    sendToSession: async () => ({ ok: false }), remap() { }, alert() { }, report() { }, quietFor: () => 9999, claudeBin: () => 'claude', sql: async () => [], modelFor: () => null });
  const saved0 = { enabled: false, sessions: { [OLD]: 'weekends', [THIRD]: 'exclude' }, model: { [OLD]: 'opus' }, last: { [OLD]: { at: 5, from: 's0', to: 's1' }, [THIRD]: { at: 6, to: 's2' } },
    tok: { [OLD]: { '2026-01-01': 7 } }, parked: {}, alias: {}, prev: {}, tried: {} };
  const UD = path.join(TMP, 'ud1'); fs.mkdirSync(UD); fs.writeFileSync(path.join(UD, 'session-refresh.json'), JSON.stringify(saved0));
  const R = createRefresh(stub(UD));
  eq((R.lastFor(NEW) || {}).at, 5, '7 new name finds the stored state'); eq((R.lastFor(THIRD) || {}).at, 6, '7 third finds its own');
  const sn = { sessions: [{ sid: 's1', name: NEW }, { sid: 's2', name: THIRD }] }; R.decorate(sn); eq(sn.sessions.map(s => s.refreshedAt), [5, 6], '7 snapshot rows carry their own state');
  R.set({ session: OLD, mode: 'sunday' }); R.set({ session: NEW, model: 'sonnet' });
  const st = R.settings();
  eq(st.sessions[NEW], 'sunday', '7 a setting made under the old name lands on the session'); eq(st.model[NEW], 'sonnet', '7 a setting made under the new name lands on it too');
  ok(!(OLD in st.sessions) && !(OLD in st.model), '7 one entry per session, not two'); eq(st.sessions[THIRD], 'exclude', '7 third setting untouched');
  let ipc = false; try { structuredClone(st); ipc = true; } catch { } ok(ipc, '7 settings stay plain data');
  // the same saved copy with the alias removed: exactly as before the change
  A.set({});
  const UD2 = path.join(TMP, 'ud2'); fs.mkdirSync(UD2); fs.writeFileSync(path.join(UD2, 'session-refresh.json'), JSON.stringify(saved0));
  const R2 = createRefresh(stub(UD2));
  eq(R2.lastFor(NEW), null, '7 no alias: the new name is unknown'); eq((R2.lastFor(OLD) || {}).at, 5, '7 no alias: the old name keeps its state');
  R2.set({ session: NEW, mode: 'sunday' }); const s2 = R2.settings().sessions; eq([s2[OLD], s2[THIRD], s2[NEW]], ['weekends', 'exclude', 'sunday'], '7 no alias: two separate sessions, as today');

  // 8. limit fallback state stored under the old name (real module)
  A.set({ [NEW]: [OLD] });
  const UDf = path.join(TMP, 'udf'); fs.mkdirSync(UDf); fs.writeFileSync(path.join(UDf, 'model-fallback.json'), JSON.stringify({ limit: { [OLD]: { sid: 's1', from: 'model-a', to: 'model-b', at: Date.now() } }, active: {} }));
  const F = require(path.join(ROOT, 'model-fallback.js'))({ userData: UDf, getSnap: () => ({ sessions: [] }), sendToSession: async () => ({}), alert() { }, claudeBin: () => 'claude', log() { }, conf: {} });
  eq(F.modelFor(NEW), 'model-b', '8 new name: fallback model'); eq(F.modelFor(OLD), 'model-b', '8 old name: fallback model'); eq(F.modelFor(THIRD), null, '8 third: none');
  const sf = { sessions: [{ sid: 's1', name: NEW }, { sid: 's2', name: THIRD }] }; F.decorate(sf); eq((sf.sessions[0].fallback || {}).reason, 'limit', '8 shown on the renamed session'); ok(!sf.sessions[1].fallback, '8 not on the third');
  A.set({}); eq(F.modelFor(NEW), null, '8 no alias: new name unknown'); eq(F.modelFor(OLD), 'model-b', '8 no alias: old name as today');

  // 9. no alias set: every answer is the plain one
  for (const n of [OLD, NEW, THIRD, 'a/b c', '\uD55C\uAE00 \uC774\uB984']) {
    eq(A.display(n), n, '9 display ' + n); eq(A.names(n), [n], '9 names ' + n);
    eq(A.dir(H, n, slug), path.join(H, slug(n)), '9 folder ' + n); eq(L.fileOf(H, n), path.join(H, slug(n), 'lineage.json'), '9 lineage file ' + n);
  }
  const m9 = { x: 1 }; ok(A.spread(m9) === m9, '9 picture map returned as it is'); eq(A.rekey({ sessions: { [OLD]: 'w' } }, ['sessions']), 0, '9 nothing moves');
  const s9 = { name: OLD }; eq(A.apply(s9), false, '9 no rename'); eq(s9, { name: OLD }, '9 session object untouched'); ok(!A.same(OLD, NEW), '9 two names, two sessions');
  eq(A.find([{ name: OLD }, { name: NEW }], NEW).length, 1, '9 a name finds only itself'); eq(A.groups(), [], '9 no groups');

  // 10. where the aliases come from: QA env, then the live file (re-read when it changes; an empty list drops one)
  A.set(null); process.env.MESH_ALIASES_JSON = JSON.stringify({ [NEW]: [OLD] }); eq(A.display(OLD), NEW, '10 env'); delete process.env.MESH_ALIASES_JSON; eq(A.display(OLD), OLD, '10 env gone');
  process.env.MESH_ALIASES_JSON = '{broken'; eq(A.display(OLD), OLD, '10 broken env is no alias'); delete process.env.MESH_ALIASES_JSON;
  const lf = path.join(TMP, 'aliases.json'); fs.writeFileSync(lf, JSON.stringify({ aliases: { [NEW]: [OLD] } })); A.setFile(lf);
  eq(A.display(OLD), NEW, '10 live file'); const v = A.version();
  await sleep(2100); fs.writeFileSync(lf, '{half'); fs.utimesSync(lf, new Date(), new Date(Date.now() + 5000)); eq(A.display(OLD), NEW, '10 half-written file keeps the last good aliases');
  await sleep(2100); fs.writeFileSync(lf, JSON.stringify({ [NEW]: [] })); fs.utimesSync(lf, new Date(), new Date(Date.now() + 9000)); eq(A.display(OLD), OLD, '10 an empty list drops the alias without a restart');
  ok(A.version() !== v, '10 the change is announced');
  await sleep(2100); fs.unlinkSync(lf); eq(A.display(OLD), OLD, '10 file removed: no alias'); A.setFile(null);
  A.set({ [NEW]: [OLD], Other: [OLD, 'Else'] }); eq(A.names(OLD), [NEW, OLD], '10 a name belongs to one entry'); eq(A.names('Else'), ['Other', 'Else'], '10 the second entry keeps its other names');
  A.set({ [NEW]: [], [OLD]: [NEW] }); eq([A.display(NEW), A.display(OLD)], [OLD, OLD], '10 undo: the live file can turn the alias round'); eq(A.rekey({ model: { [NEW]: 'm' } }, ['model']), 1, '10 undo: settings move back');
  A.set({ [NEW]: 'not a list', Solo: [], '': ['x'] }); eq(A.names('not a list'), [NEW, 'not a list'], '10 a single name is accepted'); eq(A.groups().length, 1, '10 junk entries ignored'); A.set(null);

  // 11. wired in (fails on the code before this change)
  const src = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
  ok(/aliases\.apply\(s\)/.test(src('main.js')), '11 main.js renames sessions of the snapshot'); ok(/aliases\.spread\(avatars\.map\(\)\)/.test(src('main.js')), '11 main.js spreads pictures');
  ok(/ALIAS\.dir\(FALLBACK, s\.name, slug\)/.test(src('session-refresh.js')), '11 refresh keeps the handoff folder'); ok(/ALIAS\.rekey\(cfg, NAME_MAPS\)/.test(src('session-refresh.js')), '11 refresh keeps the settings');
  ok(/ALIAS\.dir\(dir, name, slug\)/.test(src('lineage.js')), '11 lineage keeps its folder'); ok(/ALIAS\.same\(x\.name, name\)/.test(src('model-fallback.js')), '11 fallback finds the session');

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`session alias QA: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.log('FAIL crashed: ' + (e && e.stack || e)); process.exit(1); });
