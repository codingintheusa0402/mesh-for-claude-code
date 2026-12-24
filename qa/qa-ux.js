// look-and-feel fixes (source checks): node qa/qa-ux.js
const fs = require('fs'), path = require('path'); const R = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
let fail = 0; const ok = (c, m) => { console.log((c ? 'ok   ' : 'FAIL ') + m); if (!c) fail++; };
const css = R('renderer/style.css'), sch = R('renderer/schedules-ui.js'), app = R('renderer/app.js'), use = R('renderer/usage-view.js');
ok(/#tabs \{[^}]*scrollbar-width: none/.test(css) && /#tabs::-webkit-scrollbar \{ display: none/.test(css), 'dock tab strip has no visible scrollbar');
ok(/schedData\.error\) \{ const s0 = \$\('#scSrv'\); if \(s0\) s0\.textContent = ''/.test(sch), 'schedules: "checking server" is cleared when the read fails');
ok(!/send-keys/.test(app.split('\n').filter(l => /Runs in a tmux pane/.test(l)).join('')), 'session panel line does not mention send-keys');
ok(/Math\.abs\(p\) > 999/.test(use), 'usage: huge change is shown as >999%');
ok(!/<i>\$\{Math\.round\([^}]*\* 100\)\}%<\/i>/.test(use) && (use.match(/\|\| '&lt;1'/g) || []).length === 2, 'usage: a share under 1% reads <1%, not 0%');
process.exit(fail ? 1 : 0);
