// The message box in the Mac window's details panel (the real code of renderer/app.js with a tiny fake page): words that could not be sent come
// back into the box of their own session, also after a switch; half-typed words wait there; a refreshed session hands both to the one that
// took over and the open panel goes on with it; an ended session never says "sent". Run: node qa/ctl-box.test.js   (APP_JS=<copy> tests another copy)
'use strict';
const fs = require('fs'), path = require('path'), vm = require('vm'), wait = ms => new Promise(r => setTimeout(r, ms)); let pass = 0, fail = 0;
const ck = (n, c, d) => { if (c) pass++; else { fail++; console.log('FAIL', n, JSON.stringify(d)); } };
const src = fs.readFileSync(process.env.APP_JS || path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8'), a = Math.max(0, src.indexOf("// Words in the details panel's box, by session")) || src.indexOf('function renderCtl() {'), b = src.indexOf('// ---------------- broadcast');
function win(sessSend) {
  let els = {}; const toasts = [], el = () => { const on = {}; return { value: '', addEventListener(e, f) { (on[e] = on[e] || []).push(f); }, focus() { doc.activeElement = this; }, type(v) { this.value = v; for (const f of on.input || []) f({}); } }; }, doc = { activeElement: null };
  const ctl = { set innerHTML(h) { els = {}; for (const m of h.matchAll(/id="(\w+)"/g)) els['#' + m[1]] = el(); } };
  const box = { console, document: doc, $: s => s === '#pCtl' ? ctl : els[s] || null, snap: { sessions: [], peer: null }, selected: null, selWas: null, terms: new Map(), APP_NAME: 'Mesh', esc: String, canMove: () => false, wireDrop() { }, toast: t => toasts.push(t), viz: { command() { } }, sessSend, sessInterrupt: async () => { }, setTimeout, clipboardInsert: async () => ({}), window: { api: {} }, requestAnimationFrame: f => f(), Map };
  box.cur = () => box.snap.sessions.find(s => s.sid === box.selected); vm.createContext(box); vm.runInContext(src.slice(a, b), box);
  const W = { box, toasts, text: () => els['#cText'], val: () => (els['#cText'] || {}).value, press: () => els['#cSend'].onclick(),
    select(sid) { const m = box.snap.sessions.find(x => x.sid === sid); box.selected = sid; box.selWas = m ? { sid, name: m.name, onPeer: !!m.onPeer } : null; if (m) box.renderCtl(); },
    list(...l) { box.snap.sessions = l; if (typeof box.followSelected === 'function') box.followSelected(); } };      // as in app.js: a new snapshot
  return W;
}
const S = (sid, name, o) => ({ sid, name, tty: '/dev/ttys001', pane: '%1', kind: 'cli', health: 'idle', ...o });
const NO = async () => { await wait(20); return { ok: false, err: 'busy' }; }, OK = async () => { await wait(20); return { ok: true }; };
(async () => {
  { const sent = [], W = win(async (s, t) => { sent.push([s.sid, t]); return NO(); }); W.list(S('A', 'Alpha'), S('B', 'Beta')); W.select('A');
    W.text().type('for Alpha'); await W.press(); ck('refused: the words are back', W.val() === 'for Alpha' && /busy/.test(W.toasts.join()), [W.val(), W.toasts]);
    const p = W.press(); W.select('B'); W.text().type('for Beta'); await p; ck('refused after a switch: Beta keeps its own words', W.val() === 'for Beta', W.val());
    W.select('A'); ck('and Alpha has got its words back', W.val() === 'for Alpha', W.val()); W.select('B'); ck('half-typed words wait at their session', W.val() === 'for Beta', W.val());
    W.text().type(''); W.select('A'); W.select('B'); ck('an emptied box stays empty', W.val() === '', W.val());
    W.select('A'); const q = W.press(); W.text().type('typed meanwhile'); await q; ck('words typed while it was refused stay as well', W.val() === 'for Alpha\ntyped meanwhile', W.val()); }
  { const sent = [], W = win(async (s, t) => { sent.push([s.sid, t]); return OK(); }); W.list(S('A', 'Alpha'), S('B', 'Beta')); W.select('A'); W.text().type('half'); W.text().focus();
    W.list(S('B', 'Beta'), S('A2', 'Alpha', { prevSid: 'A' })); ck('refreshed: the panel goes on with the new one, with the words and the cursor', W.box.selected === 'A2' && W.val() === 'half' && W.box.document.activeElement === W.text(), [W.box.selected, W.val()]);
    await W.press(); ck('and they are sent to the new one, once', JSON.stringify(sent) === '[["A2","half"]]' && W.val() === '', sent); W.select('B'); W.select('A2'); ck('sent words do not come back', W.val() === '', W.val());
    W.list(S('B', 'Beta'), S('P', 'Alpha', { onPeer: true })); ck('a session with the same name on the other Mac is not taken for it', W.box.selected === 'A2', W.box.selected);
    W.text().type('too late'); const n = sent.length; await W.press(); ck('an ended session: not sent, it says so, the words stay', sent.length === n && /ended/.test(W.toasts[W.toasts.length - 1]) && W.box.ctlText && JSON.stringify([...W.box.ctlText]).includes('too late') || (sent.length === n && /ended/.test(W.toasts[W.toasts.length - 1]) && W.val() === 'too late'), [sent, W.toasts, W.val()]);
    W.list(S('B', 'Beta'), S('A3', 'Alpha')); ck('when it runs again under its name, they are there', W.box.selected === 'A3' && W.val() === 'too late', [W.box.selected, W.val()]); }
  { const W = win(async () => { throw new Error('gone'); }); W.list(S('A', 'Alpha')); W.select('A'); W.text().type('x'); await W.press(); ck('a send that breaks: the words are back', W.val() === 'x', W.val()); }
  { const W = win(OK); W.list(S('A', 'Alpha', { tty: null, kind: 'cli', pane: null })); W.select('A'); W.text().value = 'y'; await W.press(); ck('no terminal: never "sent"', !/Sent/.test(W.toasts.join()), W.toasts); }
  console.log(`details panel box QA: ${pass} pass, ${fail} fail`); process.exit(fail ? 1 : 0);
})().catch(e => { console.log('FAIL crash', e.stack); process.exit(1); });
