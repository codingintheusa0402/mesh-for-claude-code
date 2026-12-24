// Is a Claude Code session's screen ready for a command typed by the app? (2026-12-24)
// Asked before the app types "/model <id>" on its own (model-fallback.js). The check before this one looked for the wording of
// dialogs it knew and typed when it found none, so a screen it did not know passed: a limit menu drawn in a frame, a sign-in
// prompt, a list with more than nine options. In a pick-one list the digits of a model name choose options and Enter confirms.
// This check wants proof instead: the empty input box must be on screen. Everything else is "not ready", and nothing is typed.
//   check(raw) → { ok: true } | { ok: false, why }     raw: `tmux capture-pane -p -e` of the pane (colours kept: a hint is dim)
//                box: the input box is on screen (its top line is line `top`); text: what is typed in it and not sent
//   modelQuestion(raw) → { to, body, yes } | null      the one question Claude Code asks after a typed "/model <id>" (below)
//   look(raw) → what is on screen: { kind: 'ask', to, body, yes } | { kind: 'box', ok, text, set } | { kind: 'other', why }
//   fromXterm(text) → raw                              for the app's own terminals (xterm's serialize addon)
const CSI = /\x1b\[[\d;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const RULE = /^\s*[\u2500\u2501]{8,}/;                 // the box's top and bottom line (the top one can end with the session's name)
const MARK = '\u276f';                                 // the prompt mark
// a screen that takes single keys: its hint line names them. Looked for from the input box down only: above it is the
// conversation, where any wording can appear (a limit notice says "/upgrade", a tool prints "press enter")
const KEYS = /(?:\b(?:enter|return|esc|escape|space)\b|[\u2191\u2193]\/[\u2191\u2193]|\barrow keys?\b)[^\n]{0,12}?\bto (?:select|confirm|cancel|close|dismiss|go back|navigate|continue|submit|choose|exit)\b|\(y\/n\)|\[y\/n\]|\bpress (?:enter|return|any key)\b|\bpaste code here\b/i;

function check(raw) {
  const rawL = String(raw || '').split('\n'), L = rawL.map(l => l.replace(CSI, '').replace(/\s+$/, ''));
  // the input box: a line that starts with the prompt mark, right under a rule, closed by the next rule below (typed text can take several lines)
  let a = -1, b = -1;
  for (let i = L.length - 1; i > 0 && a < 0; i--) {
    if (!RULE.test(L[i])) continue;
    for (let j = i - 1; j >= 0 && i - j <= 14; j--) if (RULE.test(L[j])) { if (j < i - 1 && L[j + 1].replace(/^\s+/, '').startsWith(MARK)) { a = j; b = i; } break; }
  }
  if (a < 0) return { ok: false, box: false, why: 'no input box on its screen (a question, a menu or another screen is up)' };
  const no = (why, typed) => ({ ok: false, box: true, top: a, why, text: typed || '' });
  const first = L[a + 1].replace(/^\s+/, '').slice(MARK.length).replace(/^[\u00a0 ]/, '');
  const text = [first, ...L.slice(a + 2, b)].map(l => l.trim()).filter(Boolean).join(' ');
  if (text) {
    const after = rawL[a + 1].slice(rawL[a + 1].indexOf(MARK) + MARK.length).replace(/^(\u00a0| )/, '');
    const hint = b === a + 2 && /^(\x1b\[[\d;]*m)*\x1b\[(2|3)m/.test(after);     // dim or italic: the box's own hint, not typed
    const ag = /^Message @([^\s\u2026]+)/.exec(first);
    if (ag) return no(`its input box is on sub-agent @${ag[1]}`);
    if (!hint) return no('unsent text in its input box', text);
  }
  const below = L.slice(b + 1);
  if (below.some(l => /^\s*\u276f/.test(l))) return no('a list under its input box has the focus');
  if (KEYS.test(L.slice(a).join('\n'))) return no('a screen that takes keys is up');
  return { ok: true, box: true, top: a, text: '' };
}

// The question that "/model <id>" itself can open (Claude Code 2.1.352, seen 2026-12-24). It comes when the conversation is cached,
// takes the place of the input box and waits for a person:
//     Switch model?
//     Your next response will be slower and use more tokens
//     This conversation is cached for the current model. Switching to Opus 5.6 means the full history gets re-read.
//     \u276f 1. Yes, switch to Opus 5.6
//       2. No, go back
//     enter to confirm \u00b7 esc to cancel
// Word for word, on purpose: "Yes, switch to ..." is used by other dialogs too, and the same two options under another text (paid
// credits, for example) are another question. It must be the last thing on the screen: with an input box or another list under it, it
// is only quoted in the conversation. Lines may wrap anywhere. `yes`: "Yes" is the marked line, so Enter means yes.
const ASK = /^Switch model\? Your next response will be slower and use more tokens This conversation is cached for the current model\. Switching to (.{1,60}?) means the full history gets re-read\. (\u276f )?1\. Yes, switch to (.{1,60}?) (\u276f )?2\. No, go back enter to confirm \u00b7 esc to cancel$/i;
const FOOT = /^\s*[\u25ef\u25cf\u25cb\u25c9\u23f5\u23f8]/;   // rows Claude Code keeps at the very bottom: its background agents, the permission mode
const plain = raw => String(raw || '').split('\n').map(l => l.replace(CSI, '').replace(/\s+$/, ''));
function modelQuestion(raw) {
  const L = plain(raw); let m = L.length - 1; while (m >= 0 && !/^\s*\u276f/.test(L[m])) m--;      // the marked line: the last one with the mark
  let t = m; while (t >= 0 && m - t <= 20 && !/^\s*Switch model\?$/.test(L[t])) t--;
  if (m < 0 || t < 0 || m - t > 20) return null;
  const Q = L.slice(t); while (Q.length && (!Q[Q.length - 1] || FOOT.test(Q[Q.length - 1]))) Q.pop();
  const x = ASK.exec(Q.join(' ').replace(/\s+/g, ' ').trim());
  return x ? { to: x[3], body: x[1], yes: !!x[2] && !x[4] } : null;
}
// set: the model in the last "Set model to ..." line above the input box, which /model prints when it is through ('' = no such line)
function look(raw) {
  const q = modelQuestion(raw); if (q) return { kind: 'ask', ...q };
  const c = check(raw); if (!c.box) return { kind: 'other', why: c.why };
  const said = [...plain(raw).slice(0, c.top).join(' ').replace(/\s+/g, ' ').matchAll(/Set model to `?([A-Za-z][\w.-]*(?: [\d.]+)?)/g)].pop();
  return { kind: 'box', ok: c.ok, text: c.text, set: said ? said[1] : '' };
}
// xterm's serialize addon skips cells nobody wrote to with "cursor forward" codes: blanks again, or the words would run together
const fromXterm = text => String(text || '').replace(/\x1b\[(\d*)C/g, (_, n) => ' '.repeat(Math.min(500, +n || 1)));
module.exports = { check, modelQuestion, look, fromXterm, KEYS };
