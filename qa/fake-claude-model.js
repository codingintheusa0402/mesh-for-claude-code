#!/usr/bin/env node
// A stand-in for a Claude Code session, for tests of "/model" (qa-fallback-question-tmux.js): it draws the same input box and the same
// "Switch model?" question, reads keys, and saves the default model for new sessions as /model does. No network, no model.
// As a program, in a pane of a test tmux server:
//   node qa/fake-claude-model.js --log FILE --settings FILE [--name N] [--model ID] [--late MS] [--hold FILE] [--draft TEXT] [--permit]
// As a module, for a terminal inside the app: new FakeClaude({ out: text => ..., cols, ... }).feed(keys)
// --late: ms between "/model" and its question. --hold: the question waits until FILE exists. --permit: starts with a permission question on screen.
const fs = require('fs');
const NAME = { opus: 'Opus 5.6', sonnet: 'Sonnet 5.6', fable: 'Fable 5.2' }, nameOf = id => NAME[(/fable|opus|sonnet/.exec(id) || ['opus'])[0]];

class FakeClaude {
  constructor(o) { Object.assign(this, { name: 'Alpha', model: 'claude-opus-5-5', late: 200, cols: 100, buf: '', talk: ['\u276f how is it going', '', '\u25cf All tests pass.'], ask: null, at: 0, log: '', settings: '', out() { } }, o); if (o.permit) this.ask = { permit: true }; }
  note(k, x) { const e = { k, ...x }; if (this.events) this.events.push(e); if (this.log) fs.appendFileSync(this.log, JSON.stringify(e) + '\n'); }
  lines() {
    const W = Math.min(this.cols, 72), rule = '\u2500'.repeat(this.cols), L = [...this.talk, ''], opt = (i, t) => `  ${this.at === i ? '\x1b[38;5;153m\u276f\x1b[39m' : ' '} \x1b[2m${i + 1}.\x1b[22m ${t}`;
    const wrap = t => { const r = ['']; for (const w of t.split(' ')) { if (r[r.length - 1].length + w.length + 1 > W - 3) r.push(''); r[r.length - 1] += (r[r.length - 1] ? ' ' : '') + w; } return r.map(l => '  ' + l); };
    if (this.ask && this.ask.permit) return [...L, `\x1b[38;5;153m${rule}\x1b[39m`, '  \x1b[1mBash command\x1b[22m', '', '    rm -rf build', '', '  Do you want to proceed?', opt(0, 'Yes'), opt(1, 'No'), '', '  \x1b[2menter to confirm \u00b7 esc to cancel\x1b[22m'];
    if (this.ask) return [...L, `\x1b[38;5;153m${rule}\x1b[39m`, '  \x1b[1mSwitch model?\x1b[22m', '  \x1b[2mYour next response will be slower and use more tokens\x1b[22m', '',
      ...wrap(`This conversation is cached for the current model. Switching to ${nameOf(this.ask.to)} means the full history gets re-read.`), '', opt(0, `Yes, switch to ${nameOf(this.ask.to)}`), opt(1, 'No, go back'), '', '  \x1b[2menter to confirm \u00b7 esc to cancel\x1b[22m'];
    return [...L, `\x1b[38;5;244m${'\u2500'.repeat(this.cols - this.name.length - 3)} ${this.name} \u2500\x1b[39m`, `\u276f\u00a0${this.buf}`, `\x1b[38;5;244m${rule}\x1b[39m`, `  \x1b[38;5;248m${nameOf(this.model)} | $2.07 | ctx 22%\x1b[39m`, '  \x1b[38;5;211m\u23f5\u23f5 bypass permissions on\x1b[38;5;248m (shift+tab to cycle)\x1b[39m'];
  }
  text() { return this.lines().join('\n').replace(/\x1b\[[\d;]*m/g, ''); }
  draw() { this.out('\x1b[H\x1b[2J' + this.lines().join('\r\n')); }
  set(id) {
    this.model = id; this.talk.push(`\u276f /model ${id}`, `  \u23bf  Set model to ${nameOf(id)} and saved as your default for new sessions`); this.note('set', { id });
    if (this.settings) try { const j = JSON.parse(fs.readFileSync(this.settings, 'utf8')); j.model = id; fs.writeFileSync(this.settings, JSON.stringify(j, null, 2) + '\n'); } catch { }
  }
  key(k) {
    if (this.ask) {
      if (k === 'up') this.at = 0; else if (k === 'down') this.at = 1;
      else if (k === '\r') { const a = this.ask, yes = this.at === 0; this.ask = null; this.at = 0; this.note('answer', { yes, permit: !!a.permit }); if (a.to) yes ? this.set(a.to) : this.talk.push(`  \u23bf  Kept model as ${nameOf(this.model)}`); }
      else this.note('key-on-question', { key: k });
      return;
    }
    if (k === '\r') {
      const t = this.buf; this.buf = ''; if (!t) return this.note('empty-enter'); this.note('submit', { text: t });
      const m = /^\/model (\S+)$/.exec(t); const show = () => { if (this.hold && !fs.existsSync(this.hold)) return setTimeout(show, 25); this.ask = { to: m[1] }; this.at = 0; this.note('asks'); this.draw(); }; if (m) setTimeout(show, this.late); else this.talk.push('\u276f ' + t);
    } else if (k === '\x15') this.buf = ''; else if (k === '\x7f') this.buf = this.buf.slice(0, -1); else if (k !== 'up' && k !== 'down' && k >= ' ') this.buf += k;
  }
  feed(data) { for (const k of String(data).match(/\x1b\[[AB]|\x1b|[^]/gu) || []) this.key(k === '\x1b[A' ? 'up' : k === '\x1b[B' ? 'down' : k); this.draw(); }
}
module.exports = { FakeClaude };
if (require.main === module) {
  const A = process.argv.slice(2), opt = (n, d) => A.includes('--' + n) ? A[A.indexOf('--' + n) + 1] : d;
  const f = new FakeClaude({ name: opt('name', 'Alpha'), model: opt('model', 'claude-opus-5-5'), late: +opt('late', '200'), hold: opt('hold', ''), buf: opt('draft', ''), log: opt('log', ''), settings: opt('settings', ''), permit: A.includes('--permit'), cols: process.stdout.columns || 100, out: t => process.stdout.write(t) });
  process.stdout.on('resize', () => { f.cols = process.stdout.columns; f.draw(); });
  process.stdin.setRawMode(true); process.stdin.setEncoding('utf8'); process.stdin.on('data', d => f.feed(d)); f.draw(); f.note('up');
}
