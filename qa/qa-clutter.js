// source checks: three pieces of clutter removed (zero "working" pill, zero "API errors" pill, grid tile icon row, phone Display "?" pill)
const fs = require('fs'), path = require('path'); const r = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8'); let bad = 0;
const t = (n, ok) => { console.log((ok ? 'ok   ' : 'FAIL ') + n); if (!ok) bad++; };
const app = r('renderer/app.js'), css = r('renderer/chat-theme.css'), ph = r('phone/phone.js');
t('working pill only when something works', /\$\{c\('working'\) \? `<span class="hpill cnt">working/.test(app));
t('API errors pill only when there are errors', /\$\{errs \? `<span class="hpill cnt" style="border-color:#6b2a2a">API errors/.test(app));
t('grid tiles hide the icon row', /body\[data-view="grid"\]\.chat-theme \.chatroom \.cr-bar \{ display: none; \}/.test(css));
t('phone Display pill stays hidden while its state is unknown', /dispSt\.asleep == null && !dispBusy\)\)\s*return/.test(ph));
process.exit(bad ? 1 : 0);
