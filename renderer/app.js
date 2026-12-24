const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
// token counts the way people say them: 950, 7.7k, 77k, 1.1M, 12M, 1.3B
const fmtTok = v => { v = Math.max(0, v || 0); const u = v >= 1e9 ? [1e9, 'B'] : v >= 1e6 ? [1e6, 'M'] : v >= 1e3 ? [1e3, 'k'] : null; if (!u) return String(Math.round(v)); const x = v / u[0]; return (x < 10 ? x.toFixed(1).replace(/\.0$/, '') : Math.round(x)) + u[1]; };
const fmtN = v => v >= 1e9 ? (v / 1e9).toFixed(2) + 'B' : v >= 1e6 ? (v / 1e6).toFixed(1) + 'M' : v >= 1e3 ? (v / 1e3).toFixed(1) + 'k' : String(Math.round(v || 0));
const ago = s => s < 60 ? Math.round(s) + 's' : s < 3600 ? Math.round(s / 60) + 'm' : (s / 3600).toFixed(1) + 'h';
const hhmm = t => t ? new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }) : '';
const store = { get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { } } };

// live-dot glow: rows are re-rendered every tick, so pin each pulse to the shared document clock (no restart flicker)
// (setting startTime takes the pulse out of CSS's hands, so body.unseen's animation-play-state can't pause it: pause it here too)
const glows = el => el.getAnimations().filter(a => a.animationName === 'liveGlow');
const glowSync = a => { if (document.body.classList.contains('unseen')) a.pause(); else a.startTime = 0; };
document.addEventListener('animationstart', e => { if (e.animationName === 'liveGlow') glows(e.target).forEach(glowSync); });
function glowAll() { for (const a of document.getAnimations()) if (a.animationName === 'liveGlow') glowSync(a); }

let snap = { sessions: [], models: [], ptys: [] };
let selected = null, selWas = null;      // selWas: { sid, name, onPeer } of the selected session, to find the one that takes over from it
let bell = store.get('bell', true);
const prevHealth = new Map();
// sessions that finished (or stopped to ask you something) and you haven't looked at yet → red title, soft blink
const doneSids = new Set(store.get('doneSids', []));
const saveDone = () => store.set('doneSids', [...doneSids]);
const doneFade = new Map();   // sid → when it was looked at; fades out over FADE_MS instead of vanishing
const FADE_MS = 900, BLINK_MS = 2400;
// lists re-render every second, so the animations are pinned to the clock (negative delay) instead of restarting
function doneCls(sid) {
  if (doneSids.has(sid)) return ` done" style="animation-delay:-${(Date.now() % BLINK_MS) / 1000}s`;
  const f = doneFade.get(sid); if (!f) return '';
  const el = Date.now() - f.t; if (el >= FADE_MS) { doneFade.delete(sid); return ''; }
  return ` done-out" style="--a:${f.a.toFixed(3)};animation-delay:-${el / 1000}s`;
}
function seen(sid) { window.chatTheme && window.chatTheme.seen(sid); if (sid && doneSids.delete(sid)) { saveDone(); { const t = Date.now(); doneFade.set(sid, { t, a: .5 - .5 * Math.cos(2 * Math.PI * (t % BLINK_MS) / BLINK_MS) }); /* start from where the glow is now */ } renderList(); typeof renderHistory === 'function' && renderHistory();
  setTimeout(() => { renderList(); typeof renderHistory === 'function' && renderHistory(); }, FADE_MS + 50); } }
const terms = new Map();   // ptyId -> {term, fit, el, title, kind}
let activeTerm = null;

function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('show'), 2600); }

// ---------------- mesh ----------------
const viz = new Mesh($('#mesh'), { onSelect: sid => select(sid), onHub: () => openStarMenu() });
// the mother star's menu: Broadcast and Token usage, at the pointer
let lastPointer = { x: 200, y: 200 }; addEventListener('pointerdown', e => { lastPointer = { x: e.clientX, y: e.clientY }; }, true);
function openStarMenu() {
  let m = $('#starMenu'); if (m) m.remove();
  m = document.createElement('div'); m.id = 'starMenu'; m.innerHTML = '<button data-a="bc">Broadcast…</button><button data-a="usage">Token usage</button>'; document.body.appendChild(m);
  m.style.left = Math.min(innerWidth - 180, lastPointer.x + 6) + 'px'; m.style.top = Math.min(innerHeight - 90, lastPointer.y + 6) + 'px';
  const shut = () => { m.remove(); removeEventListener('pointerdown', away, true); }, away = e => { if (!m.contains(e.target)) shut(); };
  m.onclick = e => { const b = e.target.closest('button'), a = b && b.dataset.a; if (!a) return; shut(); a === 'bc' ? openBroadcast() : a === 'usage' ? openUsage() : a === 'theme' ? setTermTheme(b.dataset.id) : a === 'uitheme' ? window.chatTheme && window.chatTheme.set(b.dataset.id) : flipSwitch(b.dataset.id, b.dataset.on === '1'); };
  addEventListener('pointerdown', away, true);
  // terminal colour theme: one row per theme, the current one ticked
  m.insertAdjacentHTML('beforeend', '<div class="smHead">Terminal theme</div>' + Object.entries(TERM_THEMES).map(([id, th]) =>
    `<button data-a="theme" data-id="${id}" class="thRow${id === termThemeId ? ' cur' : ''}" title="${esc(th.src ? 'github.com/' + th.src : 'the original Mesh colours')}"><i style="background:${th.t.magenta};border-color:${th.t.blue}"></i>${esc(th.name)}</button>`).join(''));
  m.style.top = Math.min(innerHeight - m.offsetHeight - 8, lastPointer.y + 6) + 'px';
  // app theme (2026-11-15): Default, or the chat theme (chat-theme.js) that draws Sessions as a chat list and each session as a chat room
  if (window.chatTheme) { const N = window.chatTheme.name; m.insertAdjacentHTML('beforeend', '<div class="smHead">Theme</div>' + [['default', 'Default'], ['light', N + ' Light'], ['dark', N + ' Dark'], ['system', N + ' (Match System)']].map(([id, n]) =>
    `<button data-a="uitheme" data-id="${id}" class="thRow${id === window.chatTheme.mode ? ' cur' : ''}">${esc(n)}</button>`).join(''));
    m.style.top = Math.min(innerHeight - m.offsetHeight - 8, lastPointer.y + 6) + 'px'; }
  // mode switches (switches.js, set in mesh.local.json): one row each with its state and who flipped it last
  window.api.switches.get().then(list => { if (!document.body.contains(m) || !list || !list.length) return;
    for (const w of list) { const b = document.createElement('button'); b.dataset.a = 'sw'; b.dataset.id = w.id; b.dataset.on = w.enabled ? '0' : '1'; b.className = 'swRow';
      b.title = w.offline ? (w.err || 'the other machine did not answer') : w.at ? `last changed ${new Date(w.at).toLocaleString()} via ${w.from || w.by || '?'}` : 'never switched on (file missing = OFF)';
      b.innerHTML = `${esc(w.label)} <b class="${w.offline ? '' : w.enabled ? 'swOn' : 'swOff'}">${w.offline ? '?' : w.enabled ? 'ON' : 'OFF'}</b>${w.at ? `<small>${esc(w.from || w.by || '')} ${esc(swWhen(w.at))}</small>` : ''}`;
      if (w.offline) b.disabled = true; m.appendChild(b); }
    m.style.top = Math.min(innerHeight - m.offsetHeight - 8, lastPointer.y + 6) + 'px';
  }).catch(() => { });
}
// mode switches as top-bar pills: state read from the file on the machine that holds it (through the other Mac if needed)
async function renderSwitchPills() {
  const bar = $('#swBar'); if (!bar) return;
  const all = await window.api.switches.get().catch(e => [{ id: '', label: 'Switches', offline: true, err: e.message }]);
  const list = (all || []).filter(w => w.place !== 'top');
  renderTopSwitches((all || []).filter(w => w.place === 'top'));
  bar.innerHTML = (list || []).map(w => {
    const name = w.short || w.label, st = w.offline ? '?' : w.enabled ? 'ON' : 'OFF';
    const tip = w.offline ? `${w.label}: can't read the switch (${w.err || 'no answer'})` : `${w.label} is ${st}` + (w.at ? ` since ${new Date(w.at).toLocaleString()} (by ${w.from || w.by || '?'})` : ' (never switched on)') + ` — click to turn it ${w.enabled ? 'OFF' : 'ON'}`;
    const ivs = !w.offline && w.intervals && w.intervals.length;
    const paused = w.enabled && w.scheduled && !w.inWindow && !w.vacationActive;
    const cd = paused ? `<span class="hpill swcd paused" title="${esc(`${w.label} is outside its schedule (${schedText(w.schedule)}) — right-click the pill to change`)}">Paused until ${esc(whenShort(w.nextChange, w.schedule && w.schedule.tz))}</span>`
      : ivs && w.enabled && w.lastRun ? `<span class="hpill swcd" data-id="${esc(w.id)}" title="${esc(`Next ${w.label} check (every ${ivLabel(w)})${w.scheduled ? ' · schedule ' + schedText(w.schedule) : ''} — right-click the pill to change`)}">⏱ <b></b></span>` : '';
    const cw = w.vacation && w.vacation.who === 'coworker', cwName = cw ? esc((w.vacation.away && w.vacation.away.name) || '?') : '';
    const vac = !w.offline && w.vacation && w.vacation.enabled && w.vacationState !== 'over' ? `<span class="hpill swvac${w.vacationActive || w.awayActive ? ' on' : ''}" title="${esc(vacText(w))} — right-click the pill to change">${cw ? (w.awayActive ? cwName + ' away' : cwName + ' away ' + esc(w.vacation.from.slice(5).replace('-', '/'))) : w.vacationActive ? 'Vacation · ' + esc(ivShort(w.vacationInterval)) : 'Vacation ' + esc(w.vacation.from.slice(5).replace('-', '/'))}</span>` : '';
    return `<span class="swgrp">${vac}<button class="hpill swpill ${w.offline ? 'err' : w.enabled ? 'on' : 'off'}" data-id="${esc(w.id)}" data-on="${w.enabled ? '0' : '1'}" ${w.offline ? 'disabled' : ''} title="${esc(tip + (ivs ? ` · checks every ${ivLabel(w)} (right-click to change)` : ''))}">${esc(name)} ${st}</button>${cd}</span>`;
  }).join('');
  swState = new Map((list || []).map(w => [w.id, w]));
  bar.querySelectorAll('.swpill:not([disabled])').forEach(b => { b.onclick = () => flipSwitch(b.dataset.id, b.dataset.on === '1'); });
  // right-click any pill of the group (vacation, ON/OFF, countdown): its settings, plus Hide for each pill (2026-11-30)
  bar.querySelectorAll('.swgrp').forEach((g, i) => {
    const w = (list || [])[i];
    g.oncontextmenu = e => { const p = e.target.closest('.hpill'); if (!p || !w) return; e.preventDefault(); openIntervalMenu(p, w, p.classList.contains('swvac') ? 'swvac' : p.classList.contains('swcd') ? 'swcd' : 'swpill'); };   // right-click: how often it checks
  });
  tickCountdowns();
}
// live countdown to a switch's next run: its last run (tickFile) + interval. The tool's own scheduler can start a little
// late, so past zero it says "scanning…" until the last-run time moves (re-read every 5 s while a countdown shows)
let swState = new Map();
function tickCountdowns() {
  document.querySelectorAll('#swBar .swcd').forEach(el => {
    const w = swState.get(el.dataset.id); if (!w) return;
    const left = Math.round((w.lastRun + (w.vacationActive ? w.vacationInterval || w.interval : w.interval) * 1000 - Date.now()) / 1000);
    el.querySelector('b').textContent = left > 0 ? `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` : 'scanning…';
    el.classList.toggle('due', left <= 0);
  });
}
setInterval(() => { if (!document.hidden) tickCountdowns(); }, 1000);
setInterval(() => { if (document.querySelector('#swBar .swcd') && !document.hidden) renderSwitchPills(); }, 5000);
// a switch's schedule (switches.js): the hours it may run. Edited in the pill's menu; saved only with Save
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
function schedText(sc) {
  if (!sc || !sc.enabled) return 'always';
  const d = (sc.days || []).slice().sort().join(','), days = d === '0,1,2,3,4' ? 'Weekdays' : d === '0,1,2,3,4,5,6' ? 'Every day' : d === '5,6' ? 'Weekends' : (sc.days || []).map(i => DAYS[i]).join(' ');
  return `${days} ${sc.start}–${sc.end}`;
}
const whenShort = (t, tz) => { if (!t) return '—'; const o = { timeZone: tz || undefined, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
  const same = new Date(t).toLocaleDateString('en-CA', { timeZone: tz || undefined }) === new Date().toLocaleDateString('en-CA', { timeZone: tz || undefined });
  return same ? new Date(t).toLocaleTimeString('en-GB', o) : new Date(t).toLocaleString('en-GB', { ...o, weekday: 'short' }).replace(',', ''); };
function scheduleForm(w) {
  const sc = w.schedule || { enabled: false, start: '09:00', end: '19:00', days: [0, 1, 2, 3, 4] }, days = new Set(sc.days || []);
  const now = !w.scheduled ? 'Runs whenever it is ON' : w.inWindow ? `Running now · pauses ${whenShort(w.nextChange, sc.tz)}` : `Paused · resumes ${whenShort(w.nextChange, sc.tz)}`;
  return `<div class="smHead swsHead">Schedule <small>${esc(sc.tz || w.scheduleTz || '')}</small></div><div class="sws">
    <label class="swsOn"><input type="checkbox" ${sc.enabled ? 'checked' : ''}> Run only during these hours</label>
    <div class="swsTimes"><input type="time" class="swsA" value="${esc(sc.start || '09:00')}"> – <input type="time" class="swsB" value="${esc(sc.end || '19:00')}"></div>
    <div class="swsDays">${DAYS.map((d, i) => `<button type="button" data-d="${i}" class="${days.has(i) ? 'on' : ''}">${d}</button>`).join('')}</div>
    <div class="swsPre"><button type="button" data-p="wd">Weekdays 9–19</button><button type="button" data-p="ed">Every day 9–19</button></div>
    <div class="swsNow">${esc(now)}</div>
    <div class="swsBtns"><button type="button" class="swsSave">Save schedule</button></div></div>`;
}
function wireScheduleForm(m, w, shut) {
  const f = m.querySelector('.sws'), on = f.querySelector('.swsOn input'), A = f.querySelector('.swsA'), B = f.querySelector('.swsB');
  const sync = () => f.classList.toggle('off', !on.checked); sync(); on.onchange = sync;
  f.querySelectorAll('.swsDays button').forEach(b => b.onclick = () => b.classList.toggle('on'));
  f.querySelectorAll('.swsPre button').forEach(b => b.onclick = () => { on.checked = true; sync(); A.value = '09:00'; B.value = '19:00';
    f.querySelectorAll('.swsDays button').forEach(d => d.classList.toggle('on', b.dataset.p === 'ed' || +d.dataset.d < 5)); });
  f.querySelector('.swsSave').onclick = async () => {
    const sc = { enabled: on.checked, start: A.value, end: B.value, days: [...f.querySelectorAll('.swsDays button.on')].map(b => +b.dataset.d), tz: (w.schedule && w.schedule.tz) || w.scheduleTz };
    const r = await window.api.switches.schedule(w.id, sc).catch(e => ({ ok: false, err: e.message }));
    if (!r || !r.ok) return toast(`Couldn't save the schedule: ${(r && r.err) || 'no answer'}`);
    shut(); renderSwitchPills(); toast(`${w.label}: ${sc.enabled ? 'runs ' + schedText(r.state.schedule) : 'no schedule (runs whenever ON)'}`);
  };
}
// vacation mode (switches.js setVacation): dates, daily hours, who stands in, how often (and faster in a peak window)
const kstToday = (tz, add = 0) => new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'Asia/Seoul' }).format(new Date(Date.now() + add * 864e5));
function vacText(w) {
  const v = w.vacation; if (!v || !v.enabled) return 'Vacation mode is off';
  if (v.who === 'coworker') {   // a coworker is out: the tool mentions / asks the owner instead of them
    const st = { away: 'today', upcoming: 'starts ' + v.from, over: 'ended' }[w.vacationState] || '';
    return `${(v.away && v.away.name) || '?'} away ${v.from === v.to ? v.from : v.from + ' → ' + v.to} · mentions meant for them go to me · ${st}`;
  }
  const pk = v.peak && v.peak.interval ? `, every ${ivShort(v.peak.interval)} ${v.peak.start}–${v.peak.end}` : '';
  const st = { on: 'active now', peak: 'active now (peak)', upcoming: 'starts ' + v.from, 'today-off-hours': 'today, outside its hours', over: 'ended' }[w.vacationState] || '';
  return `Vacation ${v.from === v.to ? v.from : v.from + ' → ' + v.to} · ${v.start}–${v.end} · asks ${(v.admin && v.admin.name) || '?'} · every ${ivShort(v.interval)}${pk} · ${st}`;
}
function vacationForm(w) {
  const v = w.vacation || {}, tz = v.tz || w.scheduleTz || 'Asia/Seoul', tom = kstToday(tz, 1), pk = v.peak === undefined ? { start: '09:00', end: '10:00', interval: 60 } : v.peak;
  const ivOpts = cur => (w.intervals || []).map(i => `<option value="${i.sec}"${i.sec === cur ? ' selected' : ''}>${esc(i.label)}</option>`).join('');
  const cw = v.who === 'coworker';
  return `<details class="swv${cw ? ' cw' : ''}"${v.enabled ? ' open' : ''}><summary class="smHead swsHead swvHead"><span>Vacation mode</span> <small>${esc(v.enabled ? (w.vacationActive || w.awayActive ? 'active' : w.vacationState === 'over' ? 'ended' : 'set') : 'off')}</small></summary><div class="sws swvBody">
    <label class="swsOn"><input type="checkbox" class="swvOn" ${v.enabled ? 'checked' : ''}> On</label>
    <div class="swvRow"><span>Who</span><select class="swvW"><option value="me"${cw ? '' : ' selected'}>Me: someone else answers for me</option><option value="coworker"${cw ? ' selected' : ''}>A coworker: mention me instead of them</option></select></div>
    <div class="swvRow"><span>Dates</span><input type="date" class="swvF" value="${esc(v.from || tom)}"> – <input type="date" class="swvT" value="${esc(v.to || v.from || tom)}"></div>
    <div class="swvRow swvAway"><span>Away</span><input type="text" class="swvX" placeholder="the coworker who is away" value="${esc((v.away && v.away.name) || '')}"></div>
    <div class="swvRow swvMe"><span>Hours</span><input type="time" class="swvA" value="${esc(v.start || '08:30')}"> – <input type="time" class="swvB" value="${esc(v.end === '24:00' ? '23:59' : v.end || '19:00')}"></div>
    <div class="swvRow swvMe"><span>Admin</span><input type="text" class="swvN" placeholder="who it asks instead of me" value="${esc((v.admin && v.admin.name) || '')}"></div>
    <div class="swvRow swvMe"><span>Every</span><select class="swvI">${ivOpts(v.interval || 180)}</select></div>
    <label class="swvRow swvPk swvMe"><input type="checkbox" class="swvPOn" ${pk && pk.interval ? 'checked' : ''}> Faster <input type="time" class="swvPA" value="${esc((pk && pk.start) || '09:00')}"> – <input type="time" class="swvPB" value="${esc((pk && pk.end) || '10:00')}"> <select class="swvPI">${ivOpts((pk && pk.interval) || 60)}</select></label>
    <div class="swsNow">${esc(vacText(w))}</div>
    <div class="swsBtns"><button type="button" class="swsSave swvSave">Save vacation</button></div></div></details>`;
}
function wireVacationForm(m, w, shut) {
  const f = m.querySelector('.swv'); if (!f) return; const q = c => f.querySelector(c);
  const sync = () => { q('.swvBody').classList.toggle('off', !q('.swvOn').checked); f.classList.toggle('cw', q('.swvW').value === 'coworker'); }; sync(); q('.swvOn').onchange = sync; q('.swvW').onchange = sync;
  q('.swvSave').onclick = async () => {
    const v = { enabled: q('.swvOn').checked, from: q('.swvF').value, to: q('.swvT').value, start: q('.swvA').value, end: q('.swvB').value,
      tz: (w.vacation && w.vacation.tz) || w.scheduleTz, admin: { name: q('.swvN').value.trim() }, interval: +q('.swvI').value,
      peak: q('.swvPOn').checked ? { start: q('.swvPA').value, end: q('.swvPB').value, interval: +q('.swvPI').value } : null,
      who: q('.swvW').value, away: { name: q('.swvX').value.trim() } };
    const r = await window.api.switches.vacation(w.id, v).catch(e => ({ ok: false, err: e.message }));
    if (!r || !r.ok) return toast(`Couldn't save vacation mode: ${(r && r.err) || 'no answer'}`);
    shut(); renderSwitchPills(); toast(`${w.label}: ${vacText(r.state)}`);
  };
}
// a switch's run interval (switches.js "intervals"): short form for the pill, the configured label for menus
const ivShort = sec => !sec ? '?' : sec < 60 ? sec + 's' : sec < 3600 ? Math.round(sec / 60) + 'm' : Math.round(sec / 3600) + 'h';
const ivLabel = w => ((w.intervals || []).find(i => i.sec === w.interval) || {}).label || ivShort(w.interval);
const SW_PILLS = [['swvac', 'Vacation pill'], ['swpill', 'ON/OFF button'], ['swcd', 'Countdown']];
let uiHid = {};
function openIntervalMenu(anchor, w, pill) {
  if (!w) return; let m = $('#ivMenu'); if (m) m.remove();
  m = document.createElement('div'); m.id = 'ivMenu';
  m.innerHTML = ((w.intervals || []).length ? `<div class="smHead">${esc(w.label)} · check every</div>` + w.intervals.map(i => `<button data-sec="${i.sec}" class="thRow${i.sec === w.interval ? ' cur' : ''}">${esc(i.label)}</button>`).join('') : '')
    + (w.hasSchedule ? scheduleForm(w) : '') + (w.hasVacation ? vacationForm(w) : '')
    // hide this pill (and bring back hidden ones); saved like View ▸ Show
    + `<div class="smHead swsHead">Show in the header</div>` + SW_PILLS.map(([k, l]) => `<button data-hide="${k}" class="${uiHid[k] ? '' : 'cur'}">${esc(l)}${k === pill ? ' (this one)' : ''}</button>`).join('');
  document.body.appendChild(m);
  if (w.hasSchedule) wireScheduleForm(m, w, () => shut());
  if (w.hasVacation) wireVacationForm(m, w, () => shut());
  const r = anchor.getBoundingClientRect(); m.style.left = Math.max(8, Math.min(innerWidth - m.offsetWidth - 8, r.left)) + 'px'; m.style.top = (r.bottom + 6) + 'px';
  const shut = () => { m.remove(); removeEventListener('pointerdown', away, true); }, away = e => { if (!m.contains(e.target)) shut(); };
  addEventListener('pointerdown', away, true);
  m.onclick = async e => {
    const h = e.target.closest('button[data-hide]');
    if (h) { shut(); const k = h.dataset.hide, hide = !uiHid[k]; await window.api.ui.setHidden(k, hide); toast(`${SW_PILLS.find(x => x[0] === k)[1]} ${hide ? 'hidden. Bring it back from this menu or View ▸ Show' : 'shown'}`); return; }
    const b = e.target.closest('button[data-sec]'); if (!b) return; shut();
    const r = await window.api.switches.interval(w.id, +b.dataset.sec).catch(e => ({ ok: false, err: e.message }));
    renderSwitchPills(); toast(r && r.ok ? `${w.label}: checking now, then every ${ivLabel(r.state)}` : `Couldn't change it: ${(r && r.err) || 'no answer'}`); };
}
renderSwitchPills(); setInterval(renderSwitchPills, 20000);
// a mouse wheel scrolls the header sideways when it doesn't fit
const topFade = () => { const t = $('#topScroll'), more = t.scrollWidth - t.clientWidth; t.classList.toggle('fadeL', more > 1 && t.scrollLeft > 2); t.classList.toggle('fadeR', more > 1 && t.scrollLeft < more - 2); };   // a soft edge says "more this way"
$('#topScroll').addEventListener('scroll', topFade, { passive: true }); addEventListener('resize', topFade); new ResizeObserver(topFade).observe($('#topScroll')); new MutationObserver(topFade).observe($('#topScroll'), { childList: true, subtree: true });
$('#topScroll').addEventListener('wheel', e => { const t = $('#topScroll'); if (t.scrollWidth > t.clientWidth && Math.abs(e.deltaY) > Math.abs(e.deltaX)) { t.scrollLeft += e.deltaY; e.preventDefault(); } }, { passive: false });
const swWhen = iso => { const d = new Date(iso), now = new Date(); return d.toDateString() === now.toDateString() ? d.toTimeString().slice(0, 5) : `${d.getMonth() + 1}/${d.getDate()} ${d.toTimeString().slice(0, 5)}`; };
async function flipSwitch(id, on) {           // the popup (취소 default) is shown by the main process before anything is written
  const r = await window.api.switches.set(id, on).catch(e => ({ ok: false, err: e.message }));
  if (r && r.cancelled) return;
  renderSwitchPills();
  toast(r && r.ok ? `${r.state.label}: ${r.state.enabled ? 'ON' : 'OFF'}` : `Couldn't switch: ${(r && r.err) || 'no answer'}`);
}
function openUsage() {
  window.usageView.open({ box: (html, wide) => { const c = document.querySelector('#modalCard .uview'), st = c && c.closest('#modalCard').scrollTop; modal(html + '<div class="btns" style="justify-content:flex-end"><button id="mCancel">Close</button></div>'); $('#modalCard').classList.add('wide'); if (st) $('#modalCard').scrollTop = st; },
    get: () => window.api.usage.dash(), session: l => window.api.usage.session(l), setManual: p => window.api.usage.manual(p), setModel: (n, m) => window.api.usage.model(n, m) });
}
// the black hole (blackhole.js): 'check' on release (only sessions we can type into go in), 'send' when it crosses the
// horizon (the Undo window is over), 'refuse' for a group dropped on it, 'stuck' if it never went away
viz.onTrash = (sid, phase) => {
  const s = snap.sessions.find(q => q.sid === sid);
  if (phase === 'refuse') return toast('Groups can\'t go in the black hole. Drag the session out of its group first.');
  if (!s) return phase === 'check' ? 'gone' : undefined;
  if (phase === 'check') { if (canControl(s)) return true; toast(`${s.name} is view-only. It can't be ended from here.`); return false; }
  if (phase === 'send' && window.cleanupTake && window.cleanupTake(s)) return;     // part of a cleanup: it reports once, for all of them
  if (phase === 'send') return sessSend(s, '/exit').then(r => toast(r && (r.ok === false || r.out === 'notfound') ? `Couldn't send /exit to ${s.name}` : `/exit → ${s.name}`));
  if (phase === 'stuck') toast(`${s.name} didn't exit. It's back out of the black hole.`);
};
// springboard grouping on the mesh (springboard.js): a session held 3 s on another → a new group; on a portal → joins it
viz.onMerge = async (sid, to) => {
  const s = snap.sessions.find(x => x.sid === sid); if (!s) return;
  if (to.gid) { await window.api.groups.set(sid, to.gid); return toast(`${s.name} added to ${(snap.groups[to.gid] || {}).name || 'the group'}`); }
  const o = snap.sessions.find(x => x.sid === to.sid); if (!o) return;
  // a name like the iPhone's folder guess: the words the two names start with, else "Group N"
  const wa = String(o.name || '').split(/\s+/), wb = String(s.name || '').split(/\s+/); let k = 0; while (k < wa.length && k < wb.length && wa[k].toLowerCase() === wb[k].toLowerCase()) k++;
  const name = k ? wa.slice(0, k).join(' ') : 'Group ' + (Object.keys(snap.groups || {}).length + 1);
  await window.api.groups.create(name, [to.sid, sid]); toast(`Portal opened: ${name} (double-click it in Sessions to rename)`);
};
viz.onGroup = (gid, collapsed) => { window.api.groups.update(gid, { collapsed }); if (snap.groups && snap.groups[gid]) snap.groups[gid].collapsed = collapsed; renderList(); };   // a portal clicked on the mesh
window.api.onVisible(v => { viz.offscreen = !v; document.body.classList.toggle('unseen', !v); glowAll(); if (v) { viz.wake(); for (const [, t] of terms) if (termVisible(t)) flushTerm(t); if (paintedAt) paintSnap(); } });

// ---------------- telemetry ----------------
// Nobody can see the window (hidden, covered, or nobody at the Mac for 10 min): the page is painted every 10 s, and at once when it is seen again.
// Until 2026-12-25 every second, ~100 ms of layout and painting each time, day and night. Notices and sounds keep their second.
const UNSEEN_PAINT_MS = 10000; let paintedAt = 0;
function onSnap(s) {
  snap = s;
  if (s.ready) $('#loading').style.display = 'none';
  if ((document.hidden || viz.offscreen) && Date.now() - paintedAt < UNSEEN_PAINT_MS) return notifyTransitions();
  paintSnap();
}
function paintSnap() {
  paintedAt = Date.now();
  if (window.refreshMigrate) window.refreshMigrate(snap.sessions);   // a refreshed session keeps its orbit (refresh-ui.js)
  followSelected();
  viz.update(snap);
  renderHeader(); renderList(); renderToday(); renderPanel(); syncPeerTerms(); syncTermTitles(); notifyTransitions(); renderRail(); renderBoard();
  if (window.chatTheme) window.chatTheme.update();
}
window.api.onTelemetry(onSnap);
document.addEventListener('visibilitychange', () => { if (!document.hidden && paintedAt) paintSnap(); });

// memory of each machine, as Activity Monitor's "Memory Used"; the bar turns amber/red with macOS memory pressure
// "MacBook" / "MacMini" (peer.json labels) → how macOS names them
const macName = l => ({ MacMini: 'Mac mini', MacBook: 'MacBook' })[l] || (/mini/i.test(l || '') ? 'Mac mini' : /book/i.test(l || '') ? 'MacBook' : l) || 'other Mac';
// header button: Screen Sharing to the other Mac (shown while a peer is paired)
function renderVncBtn(snap) {
  const b = $('#vncBtn'), p = snap.peer; b.hidden = !(p && p.host);
  if (b.hidden) return;
  const name = macName(p.label);
  b.querySelector('span').textContent = name;
  b.title = `Screen share ${name} (vnc://${p.host})${p.online ? '' : ' — it looks offline right now'}`;
  b.classList.toggle('off', !p.online); b.dataset.host = p.host;
  if (b.dataset.disp) b.title += `\n${b.dataset.disp}`;
}
// switches with "place": "top" (switches.js): a button next to the display button, "<short> ON · <last success HH:MM>"
function renderTopSwitches(list) {
  const el = $('#topSw'); if (!el) return;
  const hm = t => t ? new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) : '';
  const html = list.map(w => { const st = w.offline ? '?' : w.enabled ? 'ON' : 'OFF', last = w.hasLast && w.lastOk ? ' · ' + hm(w.lastOk) : '';
    const tip = w.offline ? `${w.label}: can't read the switch (${w.err || 'no answer'})` : `${w.label} is ${st}${w.lastOk ? ` · last success ${new Date(w.lastOk).toLocaleString()}` : ''} — click to turn it ${w.enabled ? 'OFF' : 'ON'}`;
    return `<button class="icon-btn vnc-btn swtop ${w.offline ? 'err' : w.enabled ? 'on' : 'off'}" data-id="${esc(w.id)}" data-on="${w.enabled ? '0' : '1'}" ${w.offline ? 'disabled' : ''} title="${esc(tip)}"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="10.5" width="14" height="10" rx="2"/><path d="M8.5 10.5V7.5a3.5 3.5 0 0 1 7 0v3"/></svg><span>${esc((w.short || w.label) + ' ' + st + last)}</span></button>`; }).join('');
  if (el.innerHTML !== html) el.innerHTML = html;
  el.querySelectorAll('.swtop:not([disabled])').forEach(b => b.onclick = () => flipSwitch(b.dataset.id, b.dataset.on === '1'));
}
// server display on/off (display.js): live state from the Mac that owns it, one tap toggles, no confirm
let dispSt = null, dispBusy = false;
// state as a dot on the other Mac's screen-share button; right-click it for the display menu
function paintDisp() {
  const b = $('#vncBtn'); if (!b) return;
  const on = !dispSt || dispSt.asleep == null ? null : !dispSt.asleep;
  b.classList.toggle('dispOn', on === true); b.classList.toggle('dispOff', on === false); b.classList.toggle('dispWarn', !!(dispSt && dispSt.warning));
  b.dataset.disp = dispSt ? `${dispSt.label || 'Display'} ${dispBusy ? '…' : on === null ? '?' : on ? 'ON' : 'OFF'} · right-click to change` : '';
}
async function renderDisp() {
  if (document.hidden || dispBusy) return;
  const has = await window.api.display.has().catch(() => false); if (!has) return;
  dispSt = await window.api.display.get().catch(e => ({ ok: false, err: e.message, label: has.label })); if (!dispSt.label) dispSt.label = has.label; paintDisp();
}
async function setDisp(want) {
  dispBusy = true; paintDisp();
  const r = await window.api.display.set(want).catch(e => ({ ok: false, err: e.message }));
  dispBusy = false; if (r && r.label && typeof r.asleep === 'boolean') dispSt = r; paintDisp();
  toast(r && r.ok !== false && typeof r.asleep === 'boolean' ? `${dispSt.label}: ${r.asleep ? 'OFF' : 'ON'}` : `${(dispSt && dispSt.label) || 'Display'}: ${(r && (r.err || r.warning)) || 'no answer'}`);
}
function openDispMenu(anchor) {
  let m = $('#ivMenu'); if (m) m.remove(); if (!dispSt) return;
  const on = dispSt.asleep == null ? null : !dispSt.asleep;
  m = document.createElement('div'); m.id = 'ivMenu';
  if (on === null) { toast(`${dispSt.label || 'Display'}: ${dispSt.err || "can't read it"}`); return; }
  m.innerHTML = `<div class="smHead">${esc(dispSt.label || 'Display')} · ${on ? 'ON' : 'OFF'}</div>`
    + `<button class="thRow" data-on="1"${on === true ? ' disabled' : ''}>Turn display ON</button><button class="thRow" data-on="0"${on === false || dispSt.warning ? ' disabled' : ''}>Turn display OFF</button>`
    + (dispSt.warning ? `<div class="swsNow" style="max-width:300px;white-space:normal">⚠ ${esc(dispSt.warning)}</div>` : '');
  document.body.appendChild(m);
  const r = anchor.getBoundingClientRect(); m.style.left = Math.max(8, Math.min(innerWidth - m.offsetWidth - 8, r.left)) + 'px'; m.style.top = (r.bottom + 6) + 'px';
  const shut = () => { m.remove(); removeEventListener('pointerdown', away, true); }, away = e => { if (!m.contains(e.target)) shut(); };
  addEventListener('pointerdown', away, true);
  m.onclick = e => { const b = e.target.closest('button[data-on]'); if (!b || b.disabled) return; shut(); setDisp(b.dataset.on === '1'); };
}
$('#vncBtn').oncontextmenu = e => { if (!dispSt) return; e.preventDefault(); openDispMenu(e.currentTarget); };
renderDisp(); setInterval(renderDisp, 15000);
$('#vncBtn').onclick = e => { const h = e.currentTarget.dataset.host; if (h) window.api.vncOpen(h); };
// ---------------- today's calendar (header ribbon) ----------------
const CAL_HOME = 'https://calendar.google.com/calendar/u/0/r';
let calState = { status: 'idle', events: [] }, calRest = [];   // calRest: what "+n" lists
const hm = t => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
const inMin = ms => { const m = Math.round(ms / 60e3); return m < 60 ? `in ${m}m` : `in ${Math.floor(m / 60)}h${m % 60 ? ' ' + (m % 60) + 'm' : ''}`; };
function renderCal() {
  const el = $('#cal'); if (!el) return;
  const now = Date.now(), lastDay = calState.status === 'ok' && calState.at && new Date(calState.at).toDateString() !== new Date(now).toDateString();
  const st = lastDay ? { ...calState, status: 'offline', error: calState.error || 'not refreshed since yesterday' } : calState;   // past midnight with no refresh: yesterday's list isn't today's
  if (st.status === 'disconnected' || st.status === 'idle') { el.innerHTML = `<button class="cal-connect" data-cal="connect" title="Show today's events here (read-only)">📅 Connect calendar</button>`; return; }
  if (st.status === 'loading' || st.status === 'offline') { el.innerHTML = `<a class="cal-item done" data-link="${CAL_HOME}" title="${esc(st.status === 'offline' ? `Still connected. Can't reach Google right now (${st.error || 'offline'}), retrying by itself.` : '')}">📅 ${st.status === 'offline' ? 'Retrying' : 'Calendar'}</a>`; return; }
  if (st.status === 'connecting') { el.innerHTML = `<span class="cal-note">Approve in your browser…</span>`; return; }
  if (st.status === 'error') { el.innerHTML = `<button class="cal-connect warn" data-cal="${st.enableUrl ? 'enable' : 'connect'}" title="${esc(st.error || '')}">📅 ${esc(st.enableUrl ? 'Enable Calendar API' : 'Reconnect')}</button>`; return; }
  const todays = (st.events || []).filter(e => !e.allDay && e.end > now);
  const allDay = (st.events || []).filter(e => e.allDay);
  if (!todays.length && !allDay.length) { el.innerHTML = `<a class="cal-item done" data-link="${CAL_HOME}">📅 Nothing else today</a>`; return; }
  const items = todays.slice(0, 1).map((e, i) => {   // the next event only; the rest open from "+n" (2026-11-30)
    const live = e.start <= now, soon = !live && e.start - now < 15 * 60e3, imminent = !live && e.start - now <= 5 * 60e3;   // ≤ 5 min: slow pulse
    const when = live ? `<b class="cal-now">now</b> · till ${hm(e.end)}` : `${hm(e.start)} · ${inMin(e.start - now)}`;
    const pulse = imminent ? ` style="animation-delay:-${(now % 2800) / 1000}s"` : '';          // pinned to the clock so a re-render doesn't restart it
    return `<a class="cal-item${live ? ' live' : imminent ? ' soon imminent' : soon ? ' soon' : ''}"${pulse} data-link="${esc(e.meet && (live || soon) ? e.meet : e.link || CAL_HOME)}" title="${esc(e.title)} — ${hm(e.start)}–${hm(e.end)}${e.meet ? '\nClick to join the call' : ''}">
      <span class="cal-dot" style="background:${esc(e.color || '#7c86b8')}"></span><span class="cal-t">${esc(e.title)}</span><span class="cal-w">${when}</span></a>`;
  });
  const rest = todays.slice(1).concat(todays.length ? allDay : []);
  const more = rest.length ? `<button class="cal-item more" data-calmore title="${esc(rest.map(e => (e.allDay ? 'all day' : hm(e.start)) + '  ' + e.title).join('\n'))}">+${rest.length}</button>` : '';
  calRest = rest;
  const ad = allDay.length && !todays.length ? `<a class="cal-item" data-link="${CAL_HOME}"><span class="cal-t">${esc(allDay[0].title)}</span><span class="cal-w">all day</span></a>` : '';
  el.innerHTML = items.join('') + more + ad;
}
// "+n": the rest of today in a dropdown under it; a row opens its event (or joins its call when it is on or close)

function openCalMenu(anchor) {
  let m = $('#calMenu'); if (m) { m.remove(); return; }
  const now = Date.now();
  m = document.createElement('div'); m.id = 'calMenu';
  m.innerHTML = `<div class="smHead">Later today</div>` + calRest.map(e => {
    const live = !e.allDay && e.start <= now, soon = !e.allDay && !live && e.start - now < 15 * 60e3;
    const when = e.allDay ? 'all day' : live ? `now · till ${hm(e.end)}` : `${hm(e.start)}–${hm(e.end)} · ${inMin(e.start - now)}`;
    return `<button data-link="${esc(e.meet && (live || soon) ? e.meet : e.link || CAL_HOME)}" class="calRow${live ? ' live' : ''}" title="${esc(e.title)}${e.meet ? '\nClick to join the call' : ''}"><span class="cal-dot" style="background:${esc(e.color || '#7c86b8')}"></span><span class="calRowT">${esc(e.title)}</span><span class="calRowW">${esc(when)}</span></button>`;
  }).join('') + `<button data-link="${CAL_HOME}" class="calRow open">Open Google Calendar</button>`;
  document.body.appendChild(m);
  const r = anchor.getBoundingClientRect(); m.style.left = Math.max(8, Math.min(innerWidth - m.offsetWidth - 8, r.right - m.offsetWidth)) + 'px'; m.style.top = (r.bottom + 6) + 'px';
  const shut = () => { m.remove(); removeEventListener('pointerdown', away, true); removeEventListener('keydown', esc1, true); };
  const away = e => { if (!m.contains(e.target) && !anchor.contains(e.target)) shut(); }, esc1 = e => { if (e.key === 'Escape') shut(); };
  addEventListener('pointerdown', away, true); addEventListener('keydown', esc1, true);
  m.onclick = e => { const a = e.target.closest('[data-link]'); if (a) { shut(); window.api.cal.open(a.dataset.link); } };
}
$('#cal').addEventListener('click', e => {
  const mo = e.target.closest('[data-calmore]'); if (mo) return openCalMenu(mo);
  const b = e.target.closest('[data-cal]'), a = e.target.closest('[data-link]');
  if (b && b.dataset.cal === 'connect') return window.api.cal.connect();
  if (b && b.dataset.cal === 'enable') return window.api.cal.open(calState.enableUrl);
  window.api.cal.open(a ? a.dataset.link : CAL_HOME);
});
window.api.cal.onChange(s => { calState = s; renderCal(); });
window.api.cal.get().then(s => { if (s) { calState = s; renderCal(); } });
setInterval(renderCal, 30e3);                                             // countdowns and "now" move on their own
// Window menu → Show: each unticked item adds body.hide-<key> (style.css hides it)
function applyHidden(h) { uiHid = h || {}; for (const k of ['brand', 'credits', 'models', 'cal', 'counts', 'versions', 'left', 'mem', 'viewSeg', 'simple', 'sched', 'vnc', 'phone', 'bell', 'side', 'panel', 'usage', 'swvac', 'swpill', 'swcd']) document.body.classList.toggle('hide-' + k, !!(h && h[k])); viz.hideUsage = !!(h && h.usage); viz.hideFx = h || {}; }
window.api.ui.hidden().then(applyHidden); window.api.ui.onHidden(applyHidden);
if (window.api.onCinePlay) window.api.onCinePlay(o => viz.cinePlaySoon(o));   // View ▸ Play Screen Saver / Screen Saver Stories
// the Mac's screen locks → Simple mode (nothing animating for a Screen Sharing client); back to the mesh on unlock — only if
// it was the lock that turned Simple on, and not while a Screen Sharing client is still connected (main.js decides that)
let lockSimple = false;
if (window.api.onScreenLock) window.api.onScreenLock(s => {
  if (s.locked === true) { if (viz.cine) viz.cineEnd(); if (!isSimple()) { lockSimple = true; setSimple(true); } }
  else if (s.locked === false && lockSimple) { lockSimple = false; if (isSimple()) setSimple(false); }
});
if (window.api.ui.onResetLayout) window.api.ui.onResetLayout(() => { viz.resetLayout(); viz.hub.y = viz.motherY(); toast('Sizes and positions reset'); });   // Window ▸ Reset sizes & positions
// team use (see main.js FEATURES / team.json): hide what this Mac isn't set up for; the header shows "<team> Mesh"
window.api.features().then(f => { document.body.classList.toggle('no-schedules', !f.schedules); document.body.classList.toggle('no-calendar', !f.calendar); });
function applyTeam(t) { const name = t && t.name ? `${t.name} Mesh` : APP_NAME; $('.bname').textContent = name; document.title = name; }
window.api.team.get().then(applyTeam);
window.api.team.onEdit(async () => {
  const t = await window.api.team.get();
  modal(`<h2>Team name</h2><p style="color:var(--dim);margin:6px 0 12px">Shown in the top bar as “<b>Team</b> Mesh”. Leave empty for “${APP_NAME}”.</p>
    <input id="teamName" maxlength="40" placeholder="e.g. SDA, 물류팀" value="${esc(t.name || '')}" style="width:100%">
    <div class="btns" style="justify-content:flex-end;margin-top:14px"><button id="mCancel">Cancel</button><button class="primary" id="teamOk">Save</button></div>`);
  const save = async () => { applyTeam(await window.api.team.set($('#teamName').value)); closeModal(); };
  $('#teamOk').onclick = save; $('#teamName').onkeydown = e => { if (e.key === 'Enter') save(); }; $('#teamName').focus();
});
const memData = {};                     // label -> last memory sample, for the right-click details
function memPill(label, m) {
  if (!m || !m.total) return '';
  memData[label] = m;
  const gb = b => (b / 2 ** 30).toFixed(1), pct = Math.min(100, Math.round(m.used / m.total * 100));
  const lvl = m.pressure >= 4 ? 'crit' : m.pressure >= 2 ? 'warn' : 'ok';
  return `<span class="hpill mem ${lvl}" data-mem="${esc(label)}" title="${esc(label)}: ${gb(m.used)} of ${gb(m.total)} GB memory used${lvl === 'ok' ? '' : ' · memory pressure ' + (lvl === 'crit' ? 'critical' : 'high')}">${esc(label)} <i>${gb(m.used)}/${Math.round(m.total / 2 ** 30)} GB</i><span class="membar"><span style="width:${pct}%"></span></span></span>`;
}
// right-click a memory pill: the memory breakdown (as Activity Monitor shows it), the biggest apps, swap and the SSD's free space
document.addEventListener('contextmenu', e => { const p = e.target.closest('.hpill.mem[data-mem]'); if (!p) return; e.preventDefault(); openMemMenu(p, p.dataset.mem); });
function openMemMenu(anchor, label) {
  const m = memData[label]; if (!m) return; let d = $('#memMenu'); if (d) d.remove();
  const gb = b => b >= 2 ** 30 ? (b / 2 ** 30).toFixed(1) + ' GB' : Math.round(b / 2 ** 20) + ' MB';
  const bar = (part, whole, cls = '') => `<span class="mmBar ${cls}"><b style="width:${Math.min(100, Math.round(part / whole * 100))}%"></b></span>`;
  const row = (k, v, extra = '') => `<div class="mmRow"><span>${esc(k)}</span><span>${v}</span>${extra}</div>`;
  const lvl = m.pressure >= 4 ? 'critical' : m.pressure >= 2 ? 'high' : 'normal', P = m.parts;
  let h = `<div class="smHead">${esc(label)} · memory</div>`
    + row('Used', `${gb(m.used)} of ${gb(m.total)} (${Math.round(m.used / m.total * 100)}%)`) + bar(m.used, m.total, m.pressure >= 4 ? 'crit' : m.pressure >= 2 ? 'warn' : '')
    + row('Memory pressure', `<span class="mm-${lvl}">${lvl}</span>`);
  if (P) h += row('App memory', gb(P.app)) + row('Wired', gb(P.wired)) + row('Compressed', gb(P.compressed)) + row('Cached files', gb(P.cached)) + row('Free', gb(P.free));
  if (m.swap) h += row('Swap used', `${gb(m.swap.used)} of ${gb(m.swap.total)}`);
  if (m.top && m.top.length) h += `<div class="smHead">Biggest apps</div>` + m.top.slice(0, 6).map(t => row(t.name, gb(t.bytes))).join('');
  if (m.disk) h += `<div class="smHead">SSD</div>` + row('Free', `${gb(m.disk.free)} of ${gb(m.disk.total)}`) + bar(m.disk.total - m.disk.free, m.disk.total, m.disk.free < 10 * 2 ** 30 ? 'crit' : m.disk.free < 25 * 2 ** 30 ? 'warn' : '');
  if (!P && !m.disk) h += `<div class="mmRow dim">Details show once ${esc(label)} runs the same Mesh build.</div>`;
  d = document.createElement('div'); d.id = 'memMenu'; d.innerHTML = h; document.body.appendChild(d);
  const r = anchor.getBoundingClientRect(); d.style.left = Math.max(8, Math.min(innerWidth - d.offsetWidth - 8, r.left)) + 'px'; d.style.top = (r.bottom + 6) + 'px';
  const shut = () => { d.remove(); removeEventListener('pointerdown', away, true); removeEventListener('keydown', esc1, true); },
    away = e => { if (!d.contains(e.target)) shut(); }, esc1 = e => { if (e.key === 'Escape') shut(); };
  addEventListener('pointerdown', away, true); addEventListener('keydown', esc1, true);
}
// what's left of the plan: 5-hour session, weekly (all models) and the dollar credits (core.js refreshUsage)
function leftPills(u) {
  if (!u) return '';
  const when = t => { if (!t) return ''; const m = Math.max(0, Math.round((t - Date.now()) / 60000));
    return m < 60 ? `${m}m` : m < 48 * 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }); };
  const pill = (label, leftPct, val, tip, cls = '') => { const p = Math.max(0, Math.min(100, Math.round(leftPct)));
    return `<span class="hpill mem left${cls} ${p <= 10 ? 'crit' : p <= 25 ? 'warn' : 'ok'}" title="${esc(tip)}">${esc(label)} <i>${esc(val)}</i><span class="membar"><span style="width:${p}%"></span></span></span>`; };
  const L = u.limits || [], s = L.find(l => l.kind === 'session'), w = L.find(l => l.kind === 'weekly_all');
  const usd = n => '$' + (n >= 100 ? Math.round(n) : n.toFixed(2));
  return (s ? pill('Session', 100 - s.used, `${Math.round(100 - s.used)}% left`, `5-hour session: ${Math.round(s.used)}% used · resets in ${when(s.resetsAt)}`) : '')
    + (w ? pill('Week', 100 - w.used, `${Math.round(100 - w.used)}% left`, `Weekly limit (all models): ${Math.round(w.used)}% used · resets ${when(w.resetsAt)}`) : '')
    + (u.credits || []).map(c => pill(c.label, c.left / c.limit * 100, `${usd(c.left)}/${usd(c.limit)}`,
      `${c.label}: ${usd(c.used)} used of ${usd(c.limit)}, ${usd(c.left)} left${c.resetsAt ? ' · resets ' + when(c.resetsAt) : ''}`, ' credit')).join('');
}
function renderUsagePill() {
  const u = snap.usageSum, el = $('#usagePill'); if (!el) return;
  el.textContent = u ? `Week ${fmtTok(u.week)}${u.top ? ` · top: ${u.top}` : ''}` : 'Token usage';
}
function renderHeader() {
  renderUsagePill();
  renderVncBtn(snap);
  const order = ['fable', 'mythos', 'opus', 'sonnet', 'haiku', 'other'];
  const ms = [...snap.models].sort((a, b) => order.indexOf(a.family) - order.indexOf(b.family));
  $('#models').innerHTML = ms.map(m => `<div class="mchip" title="${m.sessions} live session(s) · ${fmtN(m.todayOut)} output tokens today · burn ${fmtTok(m.liveTokHr)} tokens/h (last 5 min)">
    <span class="dot" style="background:${FAMILY_COLOR[m.family]};box-shadow:0 0 8px ${FAMILY_COLOR[m.family]}"></span>
    <b>${m.family[0].toUpperCase() + m.family.slice(1)}</b><span>${fmtTok(m.todayTok)}</span>
    <span class="sub">${Math.round(m.tps)} tok/s · ${fmtTok(m.liveTokHr)}/h</span></div>`).join('');
  const c = k => snap.sessions.filter(s => s.health === k).length;
  const errs = snap.sessions.reduce((a, s) => a + s.errors1h, 0);
  $('#health').innerHTML = `${c('working') ? `<span class="hpill cnt">working <i>${c('working')}</i></span>` : ''}
    <span class="hpill cnt">idle <i>${c('idle')}</i></span>
    ${c('waiting') + c('quiet') ? `<span class="hpill cnt" style="border-color:#6b5a1a">attention <i>${c('waiting') + c('quiet')}</i></span>` : ''}
    ${errs ? `<span class="hpill cnt" style="border-color:#6b2a2a">API errors 1h <i>${errs}</i></span>` : ''}
    ${snap.peer && snap.peer.online && snap.peer.build && snap.build && snap.peer.build !== snap.build
      ? `<span class="hpill ver" style="border-color:#6b5a1a" title="This Mac runs build ${esc(snap.build)}, ${esc(snap.peer.label)} runs ${esc(snap.peer.build)}. Install the same ${esc(APP_NAME)} on both and restart it.">versions differ</span>` : ''}
    ${leftPills(snap.usage)}${memPill(snap.peer ? 'This Mac' : 'RAM', snap.mem)}${snap.peer && snap.peer.mem ? memPill(snap.peer.label, snap.peer.mem) : ''}`;
}

const subsOpen = store.get('subsOpen', {});
function renderList() {
  if (listDrag) return;                                        // don't swap the rows out from under a drag
  if (window.chatTheme && window.chatTheme.on) return window.chatTheme.renderList();   // the chat theme draws Sessions as a chat list (chat-theme.js)
  $('#sessCount').textContent = snap.ready ? `· ${snap.sessions.length}` : '· reading…';
  // working (green) sessions on top, then everything by most recent activity; a group sits where its liveliest
  // member would, with its members under a header (collapsible, like its portal on the mesh)
  const key = s => [s.health === 'working' ? 0 : 1, s.sinceUse ?? s.sinceWrite ?? 1e9];
  const cmp = (a, b) => key(a)[0] - key(b)[0] || key(a)[1] - key(b)[1];
  const S = snap.sessions.filter(s => !(window.privacyKey && window.privacyKey.hides(s))).sort(cmp), G = snap.groups || {}, byG = new Map();
  for (const s of S) if (s.group && G[s.group]) { if (!byG.has(s.group)) byG.set(s.group, []); byG.get(s.group).push(s); }
  // sub-sessions (main.js linkSubSessions) hang under their main session, folded away until you open them
  const live = new Set(S.map(s => s.sid)), subs = new Map();
  for (const s of S) if (s.parent && live.has(s.parent) && !(s.group && G[s.group])) { if (!subs.has(s.parent)) subs.set(s.parent, []); subs.get(s.parent).push(s); }
  const isSub = s => s.parent && live.has(s.parent) && !(s.group && G[s.group]);
  const withSubs = (s, cls) => {
    const k = subs.get(s.sid); if (!k) return srowHtml(s, cls);
    const open = subsOpen[s.sid] || k.some(x => x.sid === selected), work = k.some(x => x.health === 'working');
    return srowHtml(s, cls) + `<div class="subtog" data-sub="${s.sid}" title="${open ? 'Hide' : 'Show'} the sessions this one spawned"><span class="gchev">${open ? '▾' : '▸'}</span><span>${k.length} sub-session${k.length > 1 ? 's' : ''}</span>${work ? '<span class="hdot h-working"></span>' : ''}</div>`
      + (open ? k.map(x => srowHtml(x, ' inSub' + cls)).join('') : '');
  };
  const items = [];
  for (const s of S) {
    if (isSub(s)) continue;
    if (!s.group || !G[s.group]) items.push(withSubs(s, ''));
    else if (byG.get(s.group)[0] === s) {                      // the group's first (liveliest) member places the group
      const g = G[s.group], m = byG.get(s.group), work = m.some(x => x.health === 'working');
      items.push(`<div class="ghead ${g.collapsed ? 'shut' : ''}" data-g="${s.group}" title="Click to ${g.collapsed ? 'open' : 'close'} the portal · double-click to rename · drop a session here to add it">
        <span class="gchev">${g.collapsed ? '▸' : '▾'}</span><span class="gsig">◎</span><span class="gname">${esc(g.name)}</span><span class="gcount">${m.length}</span>${work ? '<span class="hdot h-working"></span>' : ''}<span class="gx" data-gx="${s.group}" title="Ungroup">×</span></div>`);
      if (!g.collapsed) for (const x of m) items.push(withSubs(x, ' inG'));
    }
  }
  $('#list').innerHTML = items.join('');
  for (const el of document.querySelectorAll('.srow')) el.onclick = () => select(el.dataset.sid);
  for (const el of document.querySelectorAll('.srow .fold')) el.onclick = e => { e.stopPropagation(); window.openSessionFolder && window.openSessionFolder(el.dataset.fold); };
}
// the session's project folder (folder-pods.js): a button that opens it in Finder
const FOLDER_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.75 7.5a2 2 0 0 1 2-2h3.6l2.1 2.25h6.8a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2H5.75a2 2 0 0 1-2-2z"/><path d="M3.75 10.25h16.5"/></svg>';
const foldBtn = s => { const f = window.sessionFolders && window.sessionFolders[s.sid]; return f ? `<span class="fold" ${f.pending ? 'style="opacity:.4"' : ''} data-fold="${esc(f.path)}" title="${f.pending ? `${esc(f.label)}: ${esc(f.why)}` : `Open ${esc(f.label)} in Finder (${esc(f.why)})`}">${FOLDER_SVG}</span>` : ''; };
// one session row; draggable onto another row (→ new group of both) or onto a group header (→ joins it)
// relays today (messages to/from other sessions, collector.js) and the sun mark (sun.js)
const relayChip = s => s.relaysToday ? `<span class="relays" title="${s.relaysToday} message${s.relaysToday > 1 ? 's' : ''} to or from other sessions today">⇄ ${s.relaysToday}</span>` : '';
const sunTag = s => s.sun ? '<span class="tag sun" title="Runs this app: the star in the middle of the mesh">Core</span>' : s.dupOf ? '<span class="tag dup" title="Another session with the same name; not the one that runs this app">duplicate</span>' : '';
const cardBits = s => window.cardRowBits ? window.cardRowBits(s) : { badges: '', intro: '' };
const srowHtml = (s, cls, cb = cardBits(s)) => `<div class="srow${cls} ${s.sid === selected ? 'sel' : ''}${doneCls(s.sid)}" data-sid="${s.sid}" draggable="true">
    <div class="n"><span class="hdot h-${s.health}"></span><span class="t">${esc(s.name)}</span>${sunTag(s)}${s.onPeer || s.hostLabel ? peerTag(s) : s.owner ? '<span class="tag">app</span>' : s.kind === 'bg' ? '<span class="tag">bg</span>' : ''}${cb.badges}${foldBtn(s)}<span class="more" data-more="${s.sid}" title="Commands (or right-click)">⋯</span></div>
    <div class="m"><span style="color:${FAMILY_COLOR[s.family]}">${esc((s.model || '—').replace('claude-', ''))}</span><span>${fmtTok(s.todayTok)}</span><span>${s.health === 'working' ? Math.round(s.tps) + ' tok/s' : ago(s.sinceUse ?? s.sinceWrite)}</span>${relayChip(s)}</div>${cb.intro}
  </div>`;

// ---------------- groups: drag & drop in the list, header clicks ----------------
let listDrag = null;
async function newGroup(sids, suggest) {
  const name = await askText('New group', 'Name this group (its portal on the mesh shows it)', suggest || 'Group ' + (Object.keys(snap.groups || {}).length + 1));
  if (!name) return;
  await window.api.groups.create(name, sids); toast(`Portal opened: ${name}`);
}
function askText(title, hint, value) {
  return new Promise(res => {
    modal(`<h2>${esc(title)}</h2><div style="color:var(--dim);margin-bottom:10px">${esc(hint)}</div><input id="mText" value="${esc(value || '')}" style="width:100%">
      <div class="btns" style="justify-content:flex-end"><button id="mCancel">Cancel</button><button class="primary" id="mOk">OK</button></div>`);
    const i = $('#mText'); i.focus(); i.select();
    const done = v => { closeModal(); res(v); };
    $('#mCancel').onclick = () => done(null); $('#mOk').onclick = () => done(i.value.trim() || null);
    i.onkeydown = e => { if (e.key === 'Enter') done(i.value.trim() || null); else if (e.key === 'Escape') done(null); };
  });
}
$('#list').addEventListener('dragstart', e => { const r = e.target.closest('.srow'); if (!r) return; listDrag = r.dataset.sid; e.dataTransfer.setData('text/plain', listDrag); e.dataTransfer.effectAllowed = 'move'; r.classList.add('dragging'); });
$('#list').addEventListener('dragend', () => { listDrag = null; document.querySelectorAll('.dropT').forEach(x => x.classList.remove('dropT')); renderList(); });
$('#list').addEventListener('dragover', e => {
  if (!listDrag) return; const t = e.target.closest('.srow, .ghead'); document.querySelectorAll('.dropT').forEach(x => x !== t && x.classList.remove('dropT'));
  if (t && t.dataset.sid !== listDrag) { e.preventDefault(); t.classList.add('dropT'); }
});
$('#list').addEventListener('drop', async e => {
  const sid = listDrag, t = e.target.closest('.srow, .ghead'); if (!sid || !t) return; e.preventDefault();
  listDrag = null;
  if (t.dataset.g) { await window.api.groups.set(sid, t.dataset.g); toast(`Added to ${(snap.groups[t.dataset.g] || {}).name || 'group'}`); }
  else if (t.dataset.sid && t.dataset.sid !== sid) {
    const other = snap.sessions.find(x => x.sid === t.dataset.sid);
    if (other && other.group && snap.groups[other.group]) { await window.api.groups.set(sid, other.group); toast(`Added to ${snap.groups[other.group].name}`); }
    else await newGroup([t.dataset.sid, sid]);
  }
  renderList();
});
$('#list').addEventListener('click', async e => {
  const sub = e.target.closest('[data-sub]');
  if (sub) { const k = sub.dataset.sub; if (subsOpen[k]) delete subsOpen[k]; else subsOpen[k] = 1; store.set('subsOpen', subsOpen); return renderList(); }
  const x = e.target.closest('[data-gx]');
  if (x) { e.stopPropagation(); const g = snap.groups[x.dataset.gx]; await window.api.groups.remove(x.dataset.gx); toast(`Ungrouped ${g ? g.name : ''}`); return; }
  const h = e.target.closest('.ghead'); if (!h) return;
  const g = snap.groups[h.dataset.g]; if (!g) return;
  g.collapsed = !g.collapsed; window.api.groups.update(h.dataset.g, { collapsed: g.collapsed }); renderList();
});
$('#list').addEventListener('dblclick', async e => {
  const h = e.target.closest('.ghead'); if (!h) return; const g = snap.groups[h.dataset.g]; if (!g) return;
  const name = await askText('Rename group', 'New name', g.name); if (name) { g.name = name; window.api.groups.update(h.dataset.g, { name }); renderList(); }
});

// the thin ring on a Simple-view card: this session's share of today's tokens
function usageRing(s) {
  const all = snap.sessions.reduce((a, x) => a + (x.todayTok || 0), 0), p = all ? Math.round((s.todayTok || 0) / all * 100) : 0, c = 2 * Math.PI * 7;
  return `<svg class="bring" viewBox="0 0 18 18" role="img" aria-label="${p}% of today's tokens"><title>${p}% of today's tokens</title><circle cx="9" cy="9" r="7"/><circle class="on" cx="9" cy="9" r="7" stroke-dasharray="${(p / 100 * c).toFixed(1)} ${c.toFixed(1)}" transform="rotate(-90 9 9)"/></svg>`;
}
// Simple-mode stand-in for the mesh: one static card per session; repainted only when its text changes
let lastBoard = '';
// Grid order (2026-11-15): busy first, then the most recently used; sessions unused for a while go to the back
const lastUsedAgo = s => Math.min(...[s.sinceUse, s.sinceWrite].filter(x => typeof x === 'number' && x >= 0), 9e9);
const boardOrder = ss => [...ss].sort((a, b) => ((b.health === 'working' || b.health === 'waiting') - (a.health === 'working' || a.health === 'waiting')) || lastUsedAgo(a) - lastUsedAgo(b));
function renderBoard() {
  if (!isSimple()) return;
  const CT = window.chatTheme && window.chatTheme.on;   // the chat theme: a squircle avatar and the unread badge on each card
  const html = (window.cleanupBar ? window.cleanupBar() : '') + (boardOrder(snap.sessions).map(s => `<div class="bcard b-${s.health}${s.sid === selected ? ' sel' : ''}" data-sid="${s.sid}">
    ${CT ? window.chatTheme.avatar(s, '', true) + window.chatTheme.badge(s) : ''}<div class="n">${!CT && window.meshAvatars ? window.meshAvatars.html(s, { cls: 'bav', click: true }) : ''}<span class="hdot h-${s.health}"></span><span class="t">${esc(s.name)}</span>${sunTag(s)}${peerTag(s)}${usageRing(s)}</div>
    <div class="m"><span style="color:${FAMILY_COLOR[s.family]}">${esc((s.model || '—').replace('claude-', ''))}</span><span>${fmtTok(s.todayTok)}</span><span>${s.health === 'working' ? 'working' : ago(s.sinceUse ?? s.sinceWrite)}</span>${relayChip(s)}</div>
  </div>`).join('') || '<div class="bempty">No live sessions.</div>');
  if (html === lastBoard) return;
  lastBoard = html; $('#board').innerHTML = html;
  // the on/off border blink is pinned to the clock, so a repaint doesn't restart it and every card blinks in step
  const now = Date.now();
  $('#board').querySelectorAll('.bcard.b-working, .bcard.b-waiting').forEach(c => { const P = c.classList.contains('b-working') ? 800 : 1600; c.style.animationDelay = `-${(now % P) / 1000}s`; });
}
$('#board').addEventListener('click', e => { if (e.target.closest('[data-clean]')) return window.openCleanup(); const c = e.target.closest('.bcard'); if (c) select(c.dataset.sid); });
$('#board').addEventListener('contextmenu', e => { const c = e.target.closest('.bcard'); if (c) { e.preventDefault(); openCmdMenu(c.dataset.sid, e.clientX, e.clientY); } });

function renderToday() {
  if (!snap.ready) { $('#today').textContent = 'Reading…'; return; }
  const tot = snap.todayTok || 0;
  const burn = snap.models.reduce((a, m) => a + (m.liveTokHr || 0), 0);
  $('#today').innerHTML = `<div class="big">${fmtTok(tot)}</div><div style="margin-bottom:10px">tokens today · burn rate ${fmtTok(burn)}/h · all transcripts</div>` +
    snap.models.filter(m => m.todayTok > 0).sort((a, b) => b.todayTok - a.todayTok).map(m => `
    <div style="display:flex;justify-content:space-between"><span>${m.family}</span><span>${fmtTok(m.todayTok)}</span></div>
    <div class="bar"><div style="width:${tot ? m.todayTok / tot * 100 : 0}%;background:${FAMILY_COLOR[m.family]}"></div></div>`).join('');
}

// ---------------- detail panel ----------------
const termOf = s => s && (s.owner || s.pane);   // the session's terminal tab: in-app pty or its tmux pane
// a mirror tab (the other Mac's terminal, or one of our tmux panes) closed with × is detached and never reattached by
// itself: clicking its session must open it again, like a hidden in-app tab comes back (2026-11-09)
function bringTerm(s) {
  const id = s && termOf(s); if (!id) return false;
  if (!terms.has(id) && peerClosed.has(id)) { peerClosed.delete(id); syncPeerTerms(); renderTabs(); layoutGrid(); }
  return terms.has(id);
}
function select(sid) {
  seen(sid);
  const ms = sid && snap.sessions.find(x => x.sid === sid);
  if (isMini() && bringTerm(ms)) { selected = sid; viz.selected = sid; $('#panel').classList.add('hidden'); miniShow('term'); activate(termOf(ms)); renderList(); return; }
  selected = sid; viz.selected = sid; selWas = ms ? { sid, name: ms.name, onPeer: !!ms.onPeer } : null;
  $('#panel').classList.toggle('hidden', !sid);
  $('#panelBody').innerHTML = sid ? '<div id="pStatic"></div><div id="pCtl"></div>' : '';
  if (sid) { renderCtl(); renderPanel(); }
  renderList(); renderBoard();
  // an in-app session: bring its terminal tab to the front in the dock (Split / Grid views)
  const s = sid && snap.sessions.find(x => x.sid === sid);
  if (s && bringTerm(s) && (termOf(s) !== activeTerm || !terms.get(termOf(s)).el.classList.contains('on')) && document.body.dataset.view !== 'mesh') activate(termOf(s));
  requestAnimationFrame(() => viz.resize());
}

// for add-ons and pills: bring a session to the front by its name (same as clicking it in the list)
window.openSessionByName = name => {
  const s = snap.sessions.find(x => x.name === name); if (!s) return false;
  select(s.sid);
  if (termOf(s) && terms.has(termOf(s))) { if (document.body.dataset.view === 'mesh') setView('split'); activate(termOf(s)); }
  return true;
};

// a session running somewhere Mesh can't reach (a Terminal tab that's gone, an orphaned tmux server): move it into an
// in-app terminal — it's stopped and resumed with --resume, so its conversation carries on
function adoptSession(s) {
  modal(`<h2>Open ${esc(s.name)} in ${APP_NAME}?</h2><div style="color:var(--dim);margin:6px 0 14px;line-height:1.5">It runs in a terminal ${APP_NAME} can't reach (${esc(s.tty || 'no tty')}), so its CLI can't be shown here. ${APP_NAME} can stop it and resume it in its own terminal — the conversation carries on where it left off.${s.health === 'working' ? '<br><b style="color:#fbbf24">It\'s working right now; the current step will be interrupted.</b>' : ''}</div>
    <div class="btns" style="justify-content:flex-end"><button id="mCancel">Cancel</button><button class="primary" id="aOk">Open in ${APP_NAME}</button></div>`);
  $('#aOk').onclick = async () => { closeModal(); toast('Moving ' + s.name + ' into ' + APP_NAME + '…'); const r = await window.api.ext.adopt({ pid: s.pid, sid: s.sid, cwd: s.cwd, name: s.name }); if (!r || !r.ok) toast('Could not move it: ' + ((r && r.err) || 'unknown')); };
}
function cur() { return snap.sessions.find(s => s.sid === selected); }

// one path for every session: in-app terminal, Terminal.app tab, or a session on the other machine (peer)
function sessSend(s, text) {
  if (s.onPeer) return window.api.peer.send(s.sid, text);
  return s.owner ? window.api.ctl.send(s.owner, text, true) : window.api.ext.send(s.tty, text);
}
function sessInterrupt(s) {
  if (s.onPeer) return window.api.peer.interrupt(s.sid);
  return s.owner ? window.api.pty.write(s.owner, '\x1b') : window.api.ext.interrupt(s.tty);
}
const peerTag = s => s.viewPeer ? `<span class="tag peer" title="Job on ${esc(s.hostLabel)} (view-only machine: send and stop only)">${esc(s.hostLabel)} · ${esc(s.offline ? 'offline' : s.jobStatus || 'job')}</span>`
  : s.onPeer ? `<span class="tag peer" title="Runs on ${esc(s.hostLabel)}">${esc(s.hostLabel)}${s.offline ? ' · offline' : ''}</span>`
  : s.hostLabel ? `<span class="tag peer" title="Runs on this machine (${s.owner ? 'in-app' : s.kind === 'bg' ? 'background' : 'Terminal'})">${esc(s.hostLabel)}</span>` : '';

// bubble colour picker: Auto (by model) + the five palettes in organism.js (PICK_COLORS)
const swatchBg = P => P.rim;                                   // flat sample of the colour (its rim), no 3-D shading
function colorSwatches(s) {
  const auto = `<button class="sw ${s.color ? '' : 'on'}" data-color="" title="Automatic — by model" style="background:conic-gradient(#ff4fd8,#4fd0ff,#8dff5a,#ffb347,#ff4fd8)"><span>Auto</span></button>`;
  return auto + PICK_COLORS.map(k => `<button class="sw ${s.color === k ? 'on' : ''}" data-color="${k}" title="${ORB_PAL[k].name}" style="background:${swatchBg(ORB_PAL[k])}"><span>${ORB_PAL[k].name}</span></button>`).join('');
}
document.addEventListener('click', e => {
  const b = e.target.closest('.swatches .sw'); if (!b) return;
  const s = cur(); if (!s) return;
  const key = b.dataset.color || null;
  window.api.setColor(s.sid, key);
  s.color = key || undefined;                                             // show it right away; the next snapshot confirms
  const n = viz.nodes.get(s.sid); if (n) n.s.color = s.color;
  renderPanel();
});
function renderPanel() {
  if (!selected) return;
  const s = cur(), box = $('#pStatic'); if (!box) return;
  if (!s) { box.innerHTML = `<div class="ph"><div class="row1"><h2>Session ended</h2><button class="close" id="pClose">×</button></div></div>`; $('#pClose').onclick = () => select(null); return; }
  const logEl = box.querySelector('.log');
  const stick = !logEl || logEl.scrollTop + logEl.clientHeight >= logEl.scrollHeight - 8;
  const ctxPct = s.ctxMax ? s.ctx / s.ctxMax * 100 : 0;
  const col = FAMILY_COLOR[s.family];
  const mtok = v => (v.in || 0) + (v.out || 0) + (v.cr || 0) + (v.cw || 0);
  const models = Object.entries(s.byModel).sort((a, b) => mtok(b[1]) - mtok(a[1]));
  const maxTok = Math.max(...models.map(m => mtok(m[1])), 1);
  box.innerHTML = `
  <div class="ph"><div class="row1"><span class="hdot h-${s.health}"></span><h2 title="${esc(s.name)}">${esc(s.name)}</h2><button class="close" id="pClose">×</button></div>
    <div class="meta"><span style="color:${col}">${esc(s.model || 'no model yet')}</span><span>${s.health}${s.status && s.status !== 'busy' && s.status !== 'idle' ? ' (' + esc(s.status) + ')' : ''}</span>
    <span>${s.viewPeer ? "job " + esc(s.jobId) : "pid " + s.pid}</span><span>${s.tty ? s.tty.replace('/dev/', '') : 'no tty'}</span><span>${s.onPeer ? 'on ' + esc(s.hostLabel) : s.owner ? 'in-app' : s.kind === 'bg' ? 'background' : 'Terminal.app'}</span>
    ${s.remote ? '<span>remote-control on</span>' : ''}<span>v${esc(s.version)}</span><span title="${esc(s.cwd)}">${esc(s.cwd.replace(/^\/Users\/[^/]+/, '~'))}</span></div></div>
  <div class="sec"><h3>Bubble colour</h3><div class="swatches">${colorSwatches(s)}</div></div>
  <div class="sec"><h3>Live</h3><div class="kpis">
    <div class="kpi"><div class="l">Speed now</div><div class="v">${Math.round(s.tps)} <small>tok/s</small></div></div>
    <div class="kpi"><div class="l">Last reply</div><div class="v">${Math.round(s.lastSpeed)} <small>tok/s</small></div></div>
    <div class="kpi"><div class="l">Burn</div><div class="v">${fmtTok(s.tokHr)}<small>/h</small></div></div>
    <div class="kpi"><div class="l">Today</div><div class="v">${fmtTok(s.todayTok)}</div></div>
    <div class="kpi"><div class="l">Session total</div><div class="v">${fmtTok(s.totalTok)}</div></div>
    <div class="kpi"><div class="l">Errors 5m / 1h</div><div class="v" style="color:${s.errors5m ? 'var(--err)' : 'inherit'}">${s.errors5m} <small>/ ${s.errors1h}</small></div></div>
    <div class="kpi"><div class="l">Sub-agents</div><div class="v">${s.subagents}</div></div>
    <div class="kpi"><div class="l">CPU · Mem</div><div class="v">${Math.round(s.cpu)}<small>% · ${s.rssMb}MB</small></div></div>
    <div class="kpi"><div class="l">Uptime · last write</div><div class="v" style="font-size:13px">${esc(s.etime)} <small>· ${ago(s.sinceWrite)}</small></div></div>
  </div>
  <div style="margin-top:10px;font-size:12px;color:var(--dim);display:flex;justify-content:space-between"><span>Context</span><span>${fmtN(s.ctx)} / ${fmtN(s.ctxMax)} · ${ctxPct.toFixed(0)}%</span></div>
  <div class="bar"><div style="width:${Math.min(100, ctxPct)}%;background:${ctxPct > 85 ? 'var(--err)' : ctxPct > 60 ? 'var(--warn)' : col}"></div></div>
  <div style="font-size:12px;color:var(--dim);margin-top:4px">tok/s · last 5 min</div><canvas class="spark" id="spark"></canvas>
  ${s.lastError ? `<div class="note" style="color:#fca5a5">last API error: ${esc(s.lastError)}</div>` : ''}
  </div>
  <div class="sec"><h3>Tokens (session)</h3><div class="tokgrid">
    <span>Input</span><span>${fmtN(s.tokIn)}</span><span>Output</span><span>${fmtN(s.tokOut)}</span>
    <span>Cache read</span><span>${fmtN(s.tokCacheRead)}</span><span>Cache write</span><span>${fmtN(s.tokCacheWrite)}</span><span>Turns</span><span>${s.turns}</span></div>
    ${models.length > 1 ? '<h3 style="margin-top:12px">Tokens by model</h3>' + models.map(([m, v]) => `<div style="display:flex;justify-content:space-between;font-size:12px"><span>${esc(m.replace('claude-', ''))}</span><span>${fmtTok(mtok(v))}</span></div><div class="bar"><div style="width:${mtok(v) / maxTok * 100}%;background:${FAMILY_COLOR[(/fable|mythos|opus|sonnet|haiku/.exec(m) || ['other'])[0]]}"></div></div>`).join('') : ''}
  </div>
  <div class="sec"><h3>Activity</h3><div class="log">${s.log.map(l => `<div class="${l.kind}"><time>${hhmm(l.t)}</time>${l.kind === 'tool' ? '⚙ ' : l.kind === 'you' ? '› ' : ''}${esc(l.text)}</div>`).join('') || '<div>No activity yet</div>'}</div></div>`;
  $('#pClose').onclick = () => select(null);
  const lg = box.querySelector('.log'); if (stick) lg.scrollTop = lg.scrollHeight; else if (logEl) lg.scrollTop = logEl.scrollTop;
  drawSpark($('#spark'), s.spark, col, s.sparkPeak);
}

function drawSpark(c, data, col, peak) {
  const d = devicePixelRatio, w = c.clientWidth, h = c.clientHeight;
  c.width = w * d; c.height = h * d;
  const x = c.getContext('2d'); x.scale(d, d);
  // steady scale: a 'nice' ceiling over the last 15 min's peak, so past spikes keep their height
  const top = Math.max(10, peak || 0, ...data), mag = Math.pow(10, Math.floor(Math.log10(top))), max = [1, 2, 2.5, 5, 10].map(k => k * mag).find(v => v >= top);
  x.strokeStyle = 'rgba(255,255,255,.06)'; x.beginPath(); x.moveTo(0, h - .5); x.lineTo(w, h - .5); x.stroke();
  const pts = data.map((v, i) => [i / (data.length - 1) * w, h - 4 - v / max * (h - 10)]);
  const g = x.createLinearGradient(0, 0, 0, h); g.addColorStop(0, col + '66'); g.addColorStop(1, col + '00');
  x.fillStyle = g; x.beginPath(); x.moveTo(0, h); pts.forEach(p => x.lineTo(...p)); x.lineTo(w, h); x.fill();
  x.strokeStyle = col; x.lineWidth = 1.5; x.beginPath(); pts.forEach((p, i) => i ? x.lineTo(...p) : x.moveTo(...p)); x.stroke();
  x.fillStyle = '#8a93ab'; x.font = '10px -apple-system'; x.fillText(Math.round(max) + ' tok/s', 4, 11);
}

// Controls stay mounted while stats re-render, so typing isn't interrupted.
// ---------------- move a session to the other Mac (main.js → handoff.js) ----------------
// shown when the other Mac is paired and online, for a session that runs (or ran) in a terminal, not a background agent
const canMove = s => !!(s && !s.viewPeer && snap.peer && snap.peer.online && window.api.handoff && s.kind !== 'bg' && (s.onPeer ? !s.offline : true));
async function moveSession(s) {
  const to = s.onPeer ? 'this Mac' : snap.peer.label, nm = s.name || s.sid.slice(0, 8);
  if (s.health === 'working' && !confirm(`${nm} is in the middle of a turn. Moving stops it now and resumes it on ${to}. Move anyway?`)) return;
  toast(`Moving ${nm} to ${to}…`);
  const r = await window.api.handoff.move(s.remoteSid || s.sid);
  if (r && r.ok) toast(`${nm} now runs on ${to}`);
  else toast(`Couldn't move ${nm}: ${(r && r.err) || 'failed'}${r && r.restartedHere ? ' — it was restarted here' : ''}`);
}
if (window.api.handoff) {
  window.api.handoff.onProgress(p => { const s = snap.sessions.find(x => x.sid === p.sid); toast(`${(s && s.name) || 'Session'} → ${p.to}: ${p.stage}${p.pct != null ? ' ' + p.pct + '%' : ''}`); });
  // a session moved here (or restarted here after a failed move): a fresh in-app terminal resuming it
  window.api.handoff.onStart(async x => {
    if (document.body.dataset.view === 'mesh') setView('split');
    const id = await newTerm({ kind: 'claude', cwd: x.cwd, flags: `${RESUME_FLAGS} --resume ${x.sid}`, title: (x.name || x.sid.slice(0, 8)).slice(0, 40), moved: true });   // a Move makes this Mac its server
    autoTrust.set(id, { until: Date.now() + 20000, buf: '' });
    toast(`Resumed ${x.name || 'session'} here`);
  });
}

// a job on a view-only machine (view-peers.js): its last line, send a prompt, stop. No terminal, transcript, move or resume.
function renderViewCtl(s, box) {
  const usd = s.jobCost ? ' · $' + s.jobCost.toFixed(2) : '';
  box.innerHTML = `<div class="sec ctl"><h3>Control</h3>
    ${s.last ? `<div class="note" style="margin-bottom:6px">${esc(s.last)}</div>` : ''}
    <textarea id="cText" placeholder="${s.canSend ? 'Type a prompt for this job… (⌘↩ to send)' : 'Send and stop work only while the job runs'}"></textarea>
    <div class="btns"><button class="primary" id="cSend">Send</button><button class="danger" id="cEsc" title="Stop this job">Stop job</button></div>
    <div class="note">Job on ${esc(s.hostLabel)}: ${esc(s.offline ? 'offline' : s.jobStatus || '?')}, ${s.turns || 0} turn${s.turns === 1 ? '' : 's'}${usd}${s.sender ? ', sent from ' + esc(s.sender) : ''}. ${esc(s.hostLabel)} is a view-only machine: you can send a prompt or stop the job, nothing else (no terminal, no transcript).</div></div>`;
  const ta = $('#cText');
  $('#cSend').onclick = async () => {
    const v = ta.value.trim(); if (!v) return;
    const r = await sessSend(s, v);
    if (r && r.ok === false) toast('Send failed: ' + (r.err || '')); else { if (ta.value.trim() === v) ta.value = ''; viz.command(s.sid); toast('Sent to ' + s.name); }
  };
  ta.onkeydown = e => { if (e.key === 'Enter' && e.metaKey) { e.preventDefault(); $('#cSend').click(); } };
  $('#cEsc').onclick = async () => {
    if (!confirm(`Stop the job ${s.name} on ${s.hostLabel}?`)) return;
    const r = await sessInterrupt(s);
    toast(r && r.ok === false ? 'Stop failed: ' + (r.err || '') : 'Stop sent to ' + s.name);
  };
  if (!s.canSend) for (const id of ['#cSend', '#cEsc', '#cText']) $(id).disabled = true;
}

// Words in the details panel's box, by session: not sent yet when you looked at another session, or refused. They come back when that session's
// panel is drawn. After a refresh (a new id) they, and the open panel, go on with the session that took over.
const ctlText = new Map();      // sid → { name, onPeer, text }
const heirOf = (sid, w) => snap.sessions.find(x => x.prevSid === sid) || (w && w.name && snap.sessions.filter(x => x.name === w.name && !x.dupOf && !!x.onPeer === !!w.onPeer).pop()) || null;
function ctlKeep(s, text) { const o = ctlText.get(s.sid); ctlText.set(s.sid, { name: s.name, onPeer: !!s.onPeer, text: o && o.text ? text + '\n' + o.text : text }); }
function ctlFill(s) {
  for (const [k, w] of [...ctlText]) if (k !== s.sid && !snap.sessions.some(x => x.sid === k) && (heirOf(k, w) || {}).sid === s.sid) { ctlText.delete(k); ctlKeep(s, w.text); }
  const ta = $('#cText'), w = ctlText.get(s.sid); if (ta && w && !ta.value) ta.value = w.text;
}
function followSelected() {
  if (!selected || !selWas || selWas.sid !== selected || snap.sessions.some(x => x.sid === selected)) return;
  const h = heirOf(selected, selWas); if (!h) return;
  const ta = $('#cText'), typing = ta && document.activeElement === ta;
  selected = viz.selected = h.sid; selWas = { sid: h.sid, name: h.name, onPeer: !!h.onPeer };      // no terminal comes to the front by itself
  if ($('#pCtl')) { renderCtl(); if (typing && $('#cText')) $('#cText').focus(); }
}
function renderCtl() {
  const s = cur(); const box = $('#pCtl'); if (!box || !s) return;
  if (s.viewPeer) return renderViewCtl(s, box);
  const peer = !!s.onPeer, live = peer ? !s.offline && (s.owner || (s.tty && s.kind !== 'bg')) : false;
  const owned = !peer && !!s.owner, ext = !peer && !owned && s.tty && s.kind !== 'bg';
  box.innerHTML = `<div class="sec ctl"><h3>Control</h3>
    <textarea id="cText" placeholder="${owned || ext || live ? 'Type a prompt… drop files or ⌘V images to attach (⌘↩ to send)' : 'This session has no terminal the app can reach'}"></textarea>
    <div class="btns">
      <button class="primary" id="cSend">Send</button>
      <button id="cEsc" title="Send Esc (interrupt the current turn)">Interrupt</button>
      <button id="cCompact">/compact</button>
      ${peer ? (s.owner && terms.has(s.owner) ? '<button id="cFocus">Show terminal</button>' : '') : `<button id="cFocus">${owned || s.pane ? 'Show terminal' : 'Focus in Terminal'}</button>`}
      ${canMove(s) ? `<button id="cMove" title="Stop it here, copy it to the other Mac and resume it there">⇄ ${peer ? 'Move to this Mac' : 'Move to ' + esc(snap.peer.label)}</button>` : ''}
      ${owned ? '<button class="danger" id="cKill">Kill</button>' : ''}
    </div>
    <div class="note">${peer ? (live ? `Runs on ${esc(s.hostLabel)}: prompts are passed to it over Tailscale.` : `${esc(s.hostLabel)} is offline or this session can’t be reached.`) : owned ? `Runs inside ${esc(APP_NAME)} — keystrokes go straight to its terminal.` :
      ext && s.pane ? 'Runs in a tmux pane on this Mac (keeps running when ' + APP_NAME + ' restarts). Prompts are typed into it.' :
      ext ? 'Lives in a Terminal.app window. Prompts are typed into that tab via AppleScript (first use asks for Automation permission). Multi-line text is sent as one line.' :
      'Background job — view only.'}</div></div>`;
  const send = async (text) => {
    const s = cur(); if (!s) { toast('Not sent: this session has ended'); return false; } if (!text) return false;
    let r = { ok: false, err: 'no terminal to type into' };
    if (s.onPeer || s.owner || s.tty) r = await sessSend(s, text).catch(e => ({ ok: false, err: e.message }));
    if (r && (r.ok === false || r.out === 'notfound')) { toast(r.out === 'notfound' ? 'No Terminal.app tab found for ' + s.tty : 'Send failed: ' + (r.err || '')); return false; }
    viz.command(s.sid); toast('Sent to ' + s.name); return true;
  };
  $('#cSend').onclick = async () => {
    const f = $('#cText'), v = f.value.trim(); if (!v) return; f.value = ''; ctlText.delete(s.sid);
    if (await send(v).catch(() => false) !== false) return;
    ctlKeep(s, v); const c = cur(), now = $('#cText'); if (!now) return;      // not sent: the words come back, into the box of their own session
    if (!c || c.sid === s.sid) now.value = ctlText.get(s.sid).text; else ctlFill(c);
  };
  const ta = $('#cText'); ctlFill(s);
  ta.addEventListener('input', () => { if (ta.value) ctlText.set(s.sid, { name: s.name, onPeer: !!s.onPeer, text: ta.value }); else ctlText.delete(s.sid); });
  const insertAt = t => { const a = ta.selectionStart, b = ta.selectionEnd; ta.value = ta.value.slice(0, a) + t + ta.value.slice(b); ta.selectionStart = ta.selectionEnd = a + t.length; ta.focus(); };
  ta.addEventListener('paste', async e => {
    const types = [...(e.clipboardData?.types || [])];
    if (types.includes('text/plain') && !types.includes('Files')) return;   // plain text: default paste
    e.preventDefault(); const r = await clipboardInsert(); if (r.text) insertAt(r.text);
  });
  wireDrop(ta, insertAt);
  $('#cText').onkeydown = e => { if (e.key === 'Enter' && e.metaKey) { e.preventDefault(); $('#cSend').click(); } };
  $('#cCompact').onclick = () => send('/compact');
  $('#cEsc').onclick = async () => {
    const s = cur(); if (!s) return;
    if (s.onPeer || s.owner || s.tty) await sessInterrupt(s);
    viz.command(s.sid); toast('Interrupt sent');
  };
  if (peer && $('#cFocus')) $('#cFocus').onclick = () => { if (document.body.dataset.view === 'mesh') setView('split'); activate(s.owner); };
  if (!peer) $('#cFocus').onclick = async () => {
    const s = cur(); if (!s) return;
    if (termOf(s) && terms.has(termOf(s))) { if (document.body.dataset.view === 'mesh') setView('split'); activate(termOf(s)); }
    else if (s.tty) {
      const r = await window.api.ext.focus(s.tty);
      if (r.out === 'notfound') adoptSession(s);                                   // no window to show it in: offer to bring it into Mesh
    }
  };
  if (owned) $('#cKill').onclick = () => { window.api.pty.kill(s.owner); toast('Killed'); };
  if ($('#cMove')) $('#cMove').onclick = () => moveSession(s);
  if (!owned && !ext && !live) for (const id of ['#cSend', '#cEsc', '#cCompact', '#cFocus', '#cText']) if ($(id)) $(id).disabled = true;
}

// ---------------- broadcast (click the core) ----------------
function openBroadcast() {
  const targets = snap.sessions.filter(s => !s.offline && (s.owner || (s.tty && s.kind !== 'bg')));
  modal(`<h2>Broadcast to sessions</h2>
    ${targets.length ? `<div class="btns" style="justify-content:flex-start;margin:0 0 8px"><button id="bAll">Select all</button><button id="bLive" title="Only the sessions that are working right now">Live sessions only</button></div>` : ''}
    <div class="blist">${targets.map(s => `<label class="chk"><input type="checkbox" data-sid="${s.sid}" checked><span class="hdot h-${s.health}"></span>${esc(s.name)} <span style="color:var(--dim)">${s.health}</span></label>`).join('') || '<div class="note">No controllable sessions.</div>'}</div>
    <label>Message</label><textarea id="bText" style="width:100%;min-height:80px" placeholder="e.g. /compact  ·  give me a one-line status"></textarea>
    <div class="btns" style="justify-content:flex-end"><button id="mCancel">Cancel</button><button class="primary" id="bSend">Send to selected</button></div>`);
  const boxes = () => [...document.querySelectorAll('.blist input')], syncAll = () => { if ($('#bAll')) $('#bAll').textContent = boxes().every(i => i.checked) ? 'Select none' : 'Select all'; };
  if ($('#bAll')) {
    $('#bAll').onclick = () => { const on = !boxes().every(i => i.checked); boxes().forEach(i => i.checked = on); syncAll(); };
    $('#bLive').onclick = () => { boxes().forEach(i => { const s = targets.find(x => x.sid === i.dataset.sid); i.checked = !!s && s.health === 'working'; }); syncAll(); };
    boxes().forEach(i => i.onchange = syncAll); syncAll();
  }
  $('#bSend').onclick = async () => {
    const text = $('#bText').value.trim(); if (!text) return;
    const sids = [...document.querySelectorAll('.blist input:checked')].map(i => i.dataset.sid);
    const missed = []; let n = 0;
    for (const sid of sids) {
      const s = snap.sessions.find(x => x.sid === sid); if (!s) { missed.push('a session that ended'); continue; }
      const r = await sessSend(s, text).catch(e => ({ ok: false, err: e.message }));
      if (r && (r.ok === false || r.out === 'notfound')) missed.push(`${s.name} (${r.err || 'not found'})`); else { n++; viz.command(sid); }
    }
    closeModal(); toast(`Broadcast to ${n} session${n === 1 ? '' : 's'}` + (missed.length ? `, not sent to ${missed.join(', ')}` : ''));
  };
}

// ---------------- new session ----------------
// the model list of the Ollama choice (New session, and switching a session)
function ollamaFill(st, sel, note, pick) {
  const opt = m => `<option value="${esc(m)}" ${m === pick ? 'selected' : ''}>${esc(m)}</option>`;
  sel.innerHTML = (st.local || []).length || (st.cloud || []).length
    ? [['On this Mac', st.local || []], ['Ollama cloud', st.cloud || []]].filter(([, L]) => L.length).map(([t, L]) => `<optgroup label="${t}">${L.map(opt).join('')}</optgroup>`).join('')
    : `<option value="">${st.installed ? 'No models found' : 'Ollama not installed'}</option>`;
  note.textContent = !st.installed ? 'Install Ollama from ollama.com/download, then open this again.' : !st.running ? "Ollama isn't running. Open the Ollama app, then open this again."
    : !st.signedIn ? 'Cloud models need a sign-in: run ollama signin in a terminal once. Local models work without it.' : 'Remote Control stays off for these sessions: it needs a Claude login.';
}
async function openNew() {
  const home = await window.api.home();
  const last = store.get('newOpts', { kind: 'claude', cwd: home, flags: '--dangerously-skip-permissions --remote-control', model: '', engine: 'claude', ollamaModel: '' });
  modal(`<h2>New session</h2>
    <div class="choice"><button data-k="claude">Claude Code</button><button data-k="hermes">Hermes Agent</button><button data-k="shell">Shell</button></div>
    <label>Working directory</label><div class="row"><input type="text" id="nCwd" value="${esc(last.cwd)}"><button id="nBrowse" style="flex:none">Browse…</button></div>
    <div id="nOrchRow"><label>Project <span id="nOrchRoot" class="pdim"></span> runs on</label><div class="choice" id="nOrch"><button data-o="claude">Claude Code</button><button data-o="hermes">Hermes</button></div>
      <div class="pdim" id="nOrchNote" style="margin-top:6px"></div></div>
    <div id="nClaude">
      <label>Runs on</label><div class="choice" id="nEngine"><button data-e="claude">Claude</button><button data-e="ollama">Ollama</button></div>
      <div id="nOllama" style="display:none"><label>Open model</label><select id="nOlModel" style="width:100%"><option value="">Checking Ollama…</option></select><div class="pdim" id="nOlNote" style="margin-top:6px"></div></div>
      <div id="nClaudeModel"><label>Model</label><select id="nModel" style="width:100%">
        ${[['', 'Default'], ['opus', 'Opus'], ['sonnet', 'Sonnet'], ['haiku', 'Haiku'], ['claude-fable-5-1', 'Fable 5.1']].map(([v, l]) => `<option value="${v}" ${v === last.model ? 'selected' : ''}>${l}</option>`).join('')}
      </select></div>
      <label>Flags</label><input type="text" id="nFlags" value="${esc(last.flags)}">
      <label class="chk"><input type="checkbox" id="nResume"> Resume a previous session (--resume picker)</label>
    </div>
    <div id="nHermesBox" style="display:none"><label>Session name</label><input type="text" id="nHName" placeholder="Hermes · folder">
      <div id="nHermes" class="pdim" style="margin-top:8px">Checking Hermes Agent…</div></div>
    <div class="btns" style="justify-content:flex-end"><button id="mCancel">Cancel</button><button class="primary" id="nGo">Start</button></div>`);
  let kind = last.kind, hermes = null;
  let orch = { orchestrator: 'claude' }, onPeer = false;
  const setKind = k => {
    if (orch.orchestrator === 'hermes' && k === 'claude') k = 'hermes';          // the project runs on Hermes: no Claude session in it
    kind = k; document.querySelectorAll('.choice button[data-k]').forEach(b => { b.classList.toggle('on', b.dataset.k === k); if (b.dataset.k === 'claude') b.disabled = orch.orchestrator === 'hermes'; });
    $('#nClaude').style.display = k === 'claude' ? '' : 'none'; $('#nHermesBox').style.display = k === 'hermes' ? '' : 'none'; if (k === 'hermes') heLoad(); olPick();
  };
  // Hermes Agent sessions run in tmux on a Mac with the Ollama app; the MacBook starts them on the other Mac when it can't
  const heLoad = async () => {
    const here = await window.api.hermesHere().catch(() => false), peerOk = !!(snap && snap.peer && snap.peer.online);
    onPeer = !here && peerOk; hermes = here || peerOk;
    const where = onPeer ? ` It runs on ${esc((snap.peer && snap.peer.label) || 'the other Mac')}, which has the Ollama app, and shows here as a mirror.` : '';
    if ($('#nHermes')) { $('#nHermes').innerHTML = hermes ? `Runs on DeepSeek V4 Pro through Ollama (no Claude), in tmux, so it survives Mesh updates. Pasted and dropped images go to the vision models.${where}` : "Hermes Agent needs the Ollama app on this Mac, or the other Mac online."; olPick(); }
  };
  // which agent runs the project of this folder (<project>/.mesh.json): Kevin's switch, shared by both Macs
  const orchLoad = async () => {
    const cwd = $('#nCwd').value.trim() || home;
    orch = await window.api.orchestrator.get(cwd, false).catch(() => ({ orchestrator: 'claude' }));
    if (!orch.root && snap && snap.peer && snap.peer.online) { const r = await window.api.orchestrator.get(cwd.replace(home, '~'), true).catch(() => null); if (r && r.root) orch = { ...r, viaPeer: true }; }
    $('#nOrchRow').style.display = orch.root ? '' : 'none';
    $('#nOrchRoot').textContent = orch.rootTilde || (orch.root || '').replace(home, '~');
    document.querySelectorAll('#nOrch button').forEach(b => b.classList.toggle('on', b.dataset.o === orch.orchestrator));
    $('#nOrchNote').textContent = orch.orchestrator === 'hermes' ? 'New sessions, scheduled jobs and relays for this project run only through Hermes and Ollama.' : '';
    if (!$('#nHName').value) $('#nHName').placeholder = 'Hermes · ' + (cwd.split('/').pop() || '~');
    setKind(orch.orchestrator === 'hermes' ? 'hermes' : kind);
  };
  document.querySelectorAll('#nOrch button').forEach(b => b.onclick = async () => {
    const r = await window.api.orchestrator.set(($('#nCwd').value.trim() || home).replace(orch.viaPeer ? home : '\0', '~'), b.dataset.o, !!orch.viaPeer).catch(e => ({ ok: false, err: e.message }));
    if (r && r.ok === false) toast("Couldn't change it: " + (r.err || 'unknown')); else { toast(`${orch.rootTilde || 'Project'} now runs on ${b.dataset.o === 'hermes' ? 'Hermes' : 'Claude Code'}`); if (b.dataset.o === 'hermes') kind = 'hermes'; }
    orchLoad();
  });
  $('#nCwd').addEventListener('change', orchLoad);
  document.querySelectorAll('.choice button[data-k]').forEach(b => b.onclick = () => setKind(b.dataset.k));
  // Claude, or an open model through Ollama: same Claude Code, same terminal
  let engine = last.engine === 'ollama' ? 'ollama' : 'claude', ollama = null;
  const olPick = () => { const go = $('#nGo'); if (go) go.disabled = kind === 'claude' && engine === 'ollama' && !$('#nOlModel').value || kind === 'hermes' && !hermes; };
  const olLoad = async () => { ollama = await window.api.ollamaStatus().catch(() => ({ installed: false })); if ($('#nOlModel')) { ollamaFill(ollama, $('#nOlModel'), $('#nOlNote'), last.ollamaModel); olPick(); } };
  const setEngine = e => { engine = e; document.querySelectorAll('#nEngine button').forEach(b => b.classList.toggle('on', b.dataset.e === e)); $('#nOllama').style.display = e === 'ollama' ? '' : 'none'; $('#nClaudeModel').style.display = e === 'ollama' ? 'none' : ''; if (e === 'ollama' && !ollama) olLoad(); olPick(); };
  document.querySelectorAll('#nEngine button').forEach(b => b.onclick = () => setEngine(b.dataset.e)); setEngine(engine);
  $('#nOlModel').onchange = olPick; setKind(kind);
  $('#nBrowse').onclick = async () => { const d = await window.api.pickDir(); if (d) { $('#nCwd').value = d; orchLoad(); } };
  orchLoad();
  $('#nGo').onclick = async () => {
    const o = { kind, cwd: $('#nCwd').value.trim() || home, flags: $('#nFlags').value.trim(), model: $('#nModel').value, engine, ollamaModel: engine === 'ollama' ? $('#nOlModel').value : last.ollamaModel };
    store.set('newOpts', o); const useOl = kind === 'claude' && engine === 'ollama';
    if (kind === 'hermes') {
      const name = $('#nHName').value.trim() || $('#nHName').placeholder; closeModal();
      const r = await window.api.hermesNew({ cwd: onPeer ? o.cwd.replace(home, '~') : o.cwd, name, onPeer });
      if (!r || r.ok === false) return toast("Couldn't start Hermes: " + ((r && r.err) || 'unknown'));
      return newTerm({ adopt: { id: r.id, title: r.title, pane: true }, kind: 'hermes' });
    }
    let flags = o.flags + (o.model && !useOl ? ` --model ${o.model}` : '') + ($('#nResume').checked ? ' --resume' : '');
    closeModal();
    await newTerm({ kind, cwd: o.cwd, flags, ...(useOl ? { engine: 'ollama', ollamaModel: o.ollamaModel } : {}), title: kind === 'claude' ? (useOl ? o.ollamaModel + ' · starting' : 'claude · starting') : kind === 'hermes' ? 'Hermes Agent' : o.cwd.split('/').pop() || '~' });
  };
}

function modal(html) {
  $('#modalCard').classList.remove('wide'); $('#modalCard').innerHTML = html; $('#modal').classList.remove('hidden'); const c = $('#mCancel'); if (c) c.onclick = closeModal;
  // a soft spring in (anime.js); none in Simple mode
  if (window.anime && !isSimple()) { anime.remove('#modalCard'); anime.animate('#modalCard', { opacity: [0, 1], scale: [.965, 1], translateY: [10, 0], ease: anime.createSpring({ stiffness: 320, damping: 26 }) }); }
}
function closeModal() { $('#modal').classList.add('hidden'); }
$('#modal').onclick = e => { if (e.target.id === 'modal') closeModal(); };

// ---------------- paste / drop of files & images ----------------
// Paths are backslash-escaped exactly like Terminal.app does on drag-and-drop, so Claude Code
// turns image paths into [Image #n] attachments and other files into @-mentionable paths.
const shq = p => p.replace(/([\s\\'"()&;|<>$`!*?#~{}\[\]])/g, '\\$1');
const droppedPaths = e => [...(e.dataTransfer?.files || [])].map(f => window.api.pathForFile(f)).filter(Boolean);
// a paste into the chat room's input box (chat theme) is the room's own: never into the terminal underneath
// (2026-11-26: the terminal's capture listener took ⌘V first, so pictures went into the session's hidden input box)
const inChatInput = e => !!(e.target && e.target.closest && e.target.closest('.cr-input'));
async function clipboardInsert(peer) {
  const c = await window.api.clipRead();
  if (c.kind === 'files') {
    if (peer) {                                                  // the session runs on the other machine: send the files there
      const u = await window.api.peer.upload(c.paths);
      if (u.err) { toast("Couldn't send the file: " + u.err); return { text: '', files: true }; }
      c.paths = u.paths;
    }
    if (c.image) toast('Image pasted as ' + c.paths[0].split('/').pop()); return { text: c.paths.map(shq).join(' ') + ' ', files: true };
  }
  return { text: c.text || '', files: false };
}
function wireDrop(el, insert) {
  el.addEventListener('dragover', e => { e.preventDefault(); el.classList.add('dropping'); });
  el.addEventListener('dragleave', () => el.classList.remove('dropping'));
  el.addEventListener('drop', e => {
    e.preventDefault(); el.classList.remove('dropping');
    const ps = droppedPaths(e); if (ps.length) insert(ps.map(shq).join(' ') + ' ');
  });
}

// ---------------- terminals ----------------
// OSC 52 = a program asking the terminal to set the clipboard. Claude Code copies its own mouse selections this
// way ("sent N chars via OSC 52"). Only the window being used takes it: a session shared with the other machine
// prints the same sequence into both windows, and copying on one Mac must not overwrite the other's clipboard.
function wireOsc52(term) {
  term.parser.registerOscHandler(52, data => {
    const b64 = data.slice(data.indexOf(';') + 1);
    if (!b64 || b64 === '?' || !document.hasFocus()) return true;
    try { window.api.clipWrite(new TextDecoder().decode(Uint8Array.from(atob(b64), c => c.charCodeAt(0)))); } catch { }
    return true;
  });
}
// Terminal colour themes: the classic Mesh palette plus popular open-source ones (palettes as published in each repo).
// Picked from the mother star's menu; stored per window. Claude Code draws most of its own text in fixed colours,
// so a theme mainly changes the background, plain text and ANSI colours (its /theme "dark-ansi" follows it fully).
const TERM_THEMES = {
  mesh: { name: 'Mesh classic', t: { background: '#06051a', foreground: '#e6e9f2', cursor: '#a78bfa', selectionBackground: '#3b4a7a88',
    black: '#1b1f2a', brightBlack: '#555e78', blue: '#7aa2f7', brightBlue: '#9ab8ff', magenta: '#bb9af7', cyan: '#2dd4bf', green: '#34d399', red: '#f87171', yellow: '#fbbf24' } },
  catppuccin: { name: 'Catppuccin Mocha', src: 'catppuccin/catppuccin', t: { background: '#1e1e2e', foreground: '#cdd6f4', cursor: '#f5e0dc', cursorAccent: '#1e1e2e', selectionBackground: '#585b70aa',
    black: '#45475a', red: '#f38ba8', green: '#a6e3a1', yellow: '#f9e2af', blue: '#89b4fa', magenta: '#f5c2e7', cyan: '#94e2d5', white: '#bac2de',
    brightBlack: '#585b70', brightRed: '#f38ba8', brightGreen: '#a6e3a1', brightYellow: '#f9e2af', brightBlue: '#89b4fa', brightMagenta: '#f5c2e7', brightCyan: '#94e2d5', brightWhite: '#a6adc8' } },
  dracula: { name: 'Dracula', src: 'dracula/dracula-theme', t: { background: '#282a36', foreground: '#f8f8f2', cursor: '#f8f8f2', cursorAccent: '#282a36', selectionBackground: '#44475acc',
    black: '#21222c', red: '#ff5555', green: '#50fa7b', yellow: '#f1fa8c', blue: '#bd93f9', magenta: '#ff79c6', cyan: '#8be9fd', white: '#f8f8f2',
    brightBlack: '#6272a4', brightRed: '#ff6e6e', brightGreen: '#69ff94', brightYellow: '#ffffa5', brightBlue: '#d6acff', brightMagenta: '#ff92df', brightCyan: '#a4ffff', brightWhite: '#ffffff' } },
  tokyonight: { name: 'Tokyo Night', src: 'folke/tokyonight.nvim', t: { background: '#1a1b26', foreground: '#c0caf5', cursor: '#c0caf5', cursorAccent: '#1a1b26', selectionBackground: '#283457cc',
    black: '#15161e', red: '#f7768e', green: '#9ece6a', yellow: '#e0af68', blue: '#7aa2f7', magenta: '#bb9af7', cyan: '#7dcfff', white: '#a9b1d6',
    brightBlack: '#414868', brightRed: '#f7768e', brightGreen: '#9ece6a', brightYellow: '#e0af68', brightBlue: '#7aa2f7', brightMagenta: '#bb9af7', brightCyan: '#7dcfff', brightWhite: '#c0caf5' } },
  gruvbox: { name: 'Gruvbox Dark', src: 'morhetz/gruvbox', t: { background: '#282828', foreground: '#ebdbb2', cursor: '#ebdbb2', cursorAccent: '#282828', selectionBackground: '#504945cc',
    black: '#282828', red: '#cc241d', green: '#98971a', yellow: '#d79921', blue: '#458588', magenta: '#b16286', cyan: '#689d6a', white: '#a89984',
    brightBlack: '#928374', brightRed: '#fb4934', brightGreen: '#b8bb26', brightYellow: '#fabd2f', brightBlue: '#83a598', brightMagenta: '#d3869b', brightCyan: '#8ec07c', brightWhite: '#ebdbb2' } },
  nord: { name: 'Nord', src: 'nordtheme/nord', t: { background: '#2e3440', foreground: '#d8dee9', cursor: '#d8dee9', cursorAccent: '#2e3440', selectionBackground: '#434c5ecc',
    black: '#3b4252', red: '#bf616a', green: '#a3be8c', yellow: '#ebcb8b', blue: '#81a1c1', magenta: '#b48ead', cyan: '#88c0d0', white: '#e5e9f0',
    brightBlack: '#4c566a', brightRed: '#bf616a', brightGreen: '#a3be8c', brightYellow: '#ebcb8b', brightBlue: '#81a1c1', brightMagenta: '#b48ead', brightCyan: '#8fbcbb', brightWhite: '#eceff4' } },
};
let termThemeId = TERM_THEMES[store.get('termTheme', 'dracula')] ? store.get('termTheme', 'dracula') : 'dracula';
// the terminal shows the Mesh background through it (Kevin 11-13): a theme only sets the text and ANSI colours
// Light page (the chat theme in Light, 12-07): the dark themes' near-white text vanished on it. Use dark text and ANSI colours
// (GitHub Light), and let xterm darken any colour Claude Code sends itself (truecolor whites) to a 4.5:1 contrast against
// white. The background stays see-through; its white RGB is only what the contrast is measured against.
const termLight = () => document.body.classList.contains('chat-theme') && !document.body.classList.contains('ct-dark');
const TERM_LIGHT = { foreground: '#1f2328', cursor: '#1f2328', cursorAccent: '#ffffff', selectionBackground: '#0969da33',
  black: '#24292f', red: '#cf222e', green: '#116329', yellow: '#7d4e00', blue: '#0969da', magenta: '#8250df', cyan: '#1b7c83', white: '#6e7781',
  brightBlack: '#57606a', brightRed: '#a40e26', brightGreen: '#1a7f37', brightYellow: '#633c01', brightBlue: '#218bff', brightMagenta: '#a475f9', brightCyan: '#3192aa', brightWhite: '#8c959f' };
const termTheme = () => termLight() ? { ...TERM_LIGHT, background: '#ffffff00' } : { ...TERM_THEMES[termThemeId].t, background: '#00000000', cursorAccent: '#07061c' };
const termContrast = () => termLight() ? 4.5 : 1;
// the page switches light / dark (chat theme, Match System): repaint every terminal
let termWasLight = null;
new MutationObserver(() => { const l = termLight(); if (l === termWasLight) return; termWasLight = l;
  for (const [, t] of terms) { t.term.options.theme = { ...termTheme() }; t.term.options.minimumContrastRatio = termContrast(); } }).observe(document.body, { attributes: true, attributeFilter: ['class'] });
document.documentElement.style.setProperty('--termbg', 'transparent');
function setTermTheme(id) {
  if (!TERM_THEMES[id]) return; termThemeId = id; store.set('termTheme', id);
  for (const [, t] of terms) t.term.options.theme = { ...termTheme() };
  dispatchEvent(new Event('resize'));                                // the time column re-reads the background
  toast('Terminal theme: ' + TERM_THEMES[id].name);
}
// Apple's SF Mono (the monospaced member of the SF family apple.com uses). It ships inside macOS but isn't reachable by
// name, so style.css loads it from /System/Library/Fonts as "Mesh SF Mono"; Menlo if it's missing. Terminals measure their
// cells when created, so once the font has loaded every open one is told again
const TERM_FONT = '"Mesh SF Mono", Menlo, "Apple Symbols", "Hiragino Sans", monospace';   // text fallbacks before any emoji font
document.fonts && document.fonts.load('12.5px "Mesh SF Mono"').then(f => { if (!f.length) return;
  for (const [, t] of terms) { t.term.options.fontFamily = 'Menlo'; t.term.options.fontFamily = TERM_FONT; } requestAnimationFrame(() => typeof fitAll === 'function' && fitAll()); }).catch(() => { });
const termOpts = () => ({
  fontFamily: TERM_FONT, fontSize: 12.5, lineHeight: 1.15, cursorBlink: !isSimple(), allowProposedApi: true, allowTransparency: true,
  macOptionIsMeta: true, macOptionClickForcesSelection: true, scrollback: 20000,   // ⌥-drag = the terminal's own selection (⌘C) even when Claude Code has the mouse
  theme: { ...termTheme() }, minimumContrastRatio: termContrast(),
});
// Notes-style editing keys for Claude Code's prompt, sent as the keys it understands: ⌘Z undo (Ctrl+_), ⌘←/→ line start/end,
// ⌘⌫ delete to line start, ⌥←/→ word left/right, ⌥⌫ delete word. Claude Code has no text selection of its own, so ⌘⇧←/→
// highlights from the cursor to the line start/end here; then ⌫ deletes that span (Ctrl+U / Ctrl+K), typing replaces it,
// ⌘C copies it and any other key just drops the highlight.
let lastKeyUndo = 0;
const promptSpan = (term, toStart) => {
  const b = term.buffer.active, y = b.baseY + b.cursorY, x = b.cursorX, line = b.getLine(y); if (!line) return null;
  let first = -1, last = -1, prompt = -1;
  for (let i = 0; i < term.cols; i++) { const c = line.getCell(i), ch = c && c.getChars(); if (!ch || ch === ' ') continue;
    if (first < 0) first = i; last = i + Math.max(1, c.getWidth()) - 1; if (ch === '❯' && prompt < 0 && i < x) prompt = i; }
  const start = prompt >= 0 ? prompt + 2 : first < 0 ? x : Math.min(first, x), end = Math.max(x, last + 1);
  return toStart ? { x: start, y, n: x - start } : { x, y, n: end - x };
};
function wireEditKeys(term, send) {
  let sel = null;                                                      // '\x15' (kill to start) or '\x0b' (kill to end) while highlighted
  const drop = () => { if (sel) { sel = null; term.clearSelection(); } };
  term.onSelectionChange(() => { if (sel && !term.hasSelection()) sel = null; });   // a click elsewhere cleared it
  term.attachCustomKeyEventHandler(e => {
    if (e.type !== 'keydown' || e.isComposing) return true;
    const k = e.key, cmd = e.metaKey && !e.ctrlKey && !e.altKey, alt = e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey;
    const eat = d => { e.preventDefault(); if (d) send(d); return false; };
    if (sel && !['Meta', 'Shift', 'Alt', 'Control', 'CapsLock'].includes(k)) {
      if (cmd && (k === 'c' || k === 'x')) { if (k === 'x') { const kill = sel; setTimeout(() => { drop(); send(kill); }, 0); } return true; }   // copy (cut = copy + delete)
      const kill = sel; drop();
      if (k === 'Backspace' || k === 'Delete') return eat(kill);
      if (k.length === 1 && !e.metaKey && !e.ctrlKey) { send(kill); return true; }   // the typed character follows
    }
    if (cmd && e.shiftKey && (k === 'ArrowLeft' || k === 'ArrowRight')) {
      const s = promptSpan(term, k === 'ArrowLeft'); e.preventDefault();
      if (s && s.n > 0) { term.select(s.x, s.y, s.n); sel = k === 'ArrowLeft' ? '\x15' : '\x0b'; }
      return false;
    }
    if (cmd && !e.shiftKey) {
      if (k === 'z') { lastKeyUndo = Date.now(); return eat('\x1f'); }
      if (k === 'ArrowLeft') return eat('\x01');
      if (k === 'ArrowRight') return eat('\x05');
      if (k === 'Backspace') return eat('\x15');
    }
    if (alt) {
      if (k === 'ArrowLeft') return eat('\x1bb');
      if (k === 'ArrowRight') return eat('\x1bf');
      if (k === 'Backspace') return eat('\x17');
    }
    return true;
  });
}
// Edit ▸ Undo (⌘Z from the menu): Claude Code's undo in the focused terminal, the normal text undo anywhere else
window.api.onEditUndo && window.api.onEditUndo(() => {
  if (Date.now() - lastKeyUndo < 400) return;                        // the terminal's key handler already sent it
  const t = [...terms.values()].find(t => t.term.textarea && document.activeElement === t.term.textarea);
  if (t) t.send && t.send('\x1f'); else document.execCommand('undo');
});

// Live mirrors of the other machine's in-app terminals (peer:… ids). They keep the host's size — the
// text is scaled to fit instead — and keystrokes go back to the host. Closing a mirror only detaches it.
const peerClosed = new Set();
function syncPeerTerms() {
  const want = new Map((snap.ptys || []).filter(p => p.onPeer || p.kind === 'tmux').map(p => [p.id, p]));   // the peer's terminals + our tmux panes
  for (const [id, p] of want) {
    if (peerClosed.has(id)) continue;
    let t = terms.get(id);
    if (!t) t = mirrorTerm(p);
    if (!t.attached) { t.attached = true; window.api.peerTerm.open(id); }
  }
  for (const [id, t] of terms) if (t.peer && !want.has(id)) { window.api.peerTerm.close(id); t.stamps && t.stamps.dispose(); t.term.dispose(); t.el.remove(); terms.delete(id); if (activeTerm === id) activeTerm = null; renderTabs(); layoutGrid(); }
  for (const id of peerClosed) if (!want.has(id)) peerClosed.delete(id);
  $('#noTerms').style.display = terms.size ? 'none' : '';
}
// the time column beside prompts / replies (term-stamps.js): which session a terminal belongs to
const sidForTerm = id => ((snap && snap.sessions) || []).find(s => s.owner === id || s.pane === id)?.sid || null;
const addStamps = (term, el, id) => {
  if (!window.attachTermStamps) return null;
  const h = window.attachTermStamps(term, el.querySelector('.xt'), { sid: () => sidForTerm(id), fetch: s => window.api.stamps(s) });
  // the column narrows the terminal: measure it again (own terminals refit; a mirror rescales its text)
  requestAnimationFrame(() => { const t = terms.get(id); if (!t) return; try { t.peer ? fitScaled(t) : t.fit.fit(); } catch { } });
  return h;
};
function mirrorTerm(p) {
  const el = document.createElement('div'); el.className = 'term peer';
  el.innerHTML = `<div class="tlabel"><span class="hdot h-idle"></span><span class="ttl"></span><span class="tx" title="Take it out of the split">×</span></div><div class="xt"></div>`;
  $('#terms').appendChild(el);
  const term = new Terminal(termOpts());
  const fit = new FitAddon.FitAddon(); term.loadAddon(fit);
  term.open(el.querySelector('.xt'));
  wireOsc52(term);
  // only real keystrokes go back: xterm's automatic replies to terminal queries (device attributes, cursor
  // position, focus, colour reports) are already answered by the host's own terminal, and would land as typed text
  const isReport = d => /^\x1b\[[?>=]?[\d;]*[cnRtIOy]$/.test(d) || /^\x1b\[[IO]$/.test(d) || d.startsWith('\x1b]') || d.startsWith('\x1bP');
  term.onData(d => { if (!isReport(d)) termWrite(p.id, d); });
  const send = d => termWrite(p.id, d); wireEditKeys(term, send);
  // our own tmux panes use this view too: their files stay on this machine; only the other machine's terminals get an upload
  el.addEventListener('paste', async e => { if (inChatInput(e)) return; e.preventDefault(); e.stopPropagation(); const r = await clipboardInsert(!!p.onPeer); if (r.text) term.paste(r.text); }, true);
  el.addEventListener('dragover', e => { e.preventDefault(); el.classList.add('dropping'); });
  el.addEventListener('dragleave', () => el.classList.remove('dropping'));
  el.addEventListener('drop', async e => {
    e.preventDefault(); el.classList.remove('dropping');
    const ps = droppedPaths(e); if (!ps.length) return;
    if (!p.onPeer) { term.paste(ps.map(shq).join(' ') + ' '); term.focus(); return; }
    const u = await window.api.peer.upload(ps);
    if (u.err) return toast("Couldn't send the file: " + u.err);
    term.paste(u.paths.map(shq).join(' ') + ' '); term.focus();
  });
  term.textarea && term.textarea.addEventListener('focus', () => { activeTerm = p.id; markFocus(); });
  const t = { term, fit, el, send, title: p.title, kind: p.kind, peer: true, local: !p.onPeer, cols: 120, rows: 30, driving: false, stamps: addStamps(term, el, p.id) };
  terms.set(p.id, t);
  if (!activeTerm) { activeTerm = p.id; el.classList.add('on'); }   // the active terminal is also the one shown (it used to stay hidden: clicking its session then did nothing)
  renderTabs(); layoutGrid();
  return t;
}
// A terminal shared with the other machine has one size. Whichever window was used last sets it (keys, clicks,
// scrolling, focus): its panes fit normally and the session rewraps; the other side keeps that grid and scales
// the text to fit, so nothing re-wraps wrong there.
const BASE_FONT = termOpts().fontSize;
function fitScaled(t) {
  // always the given grid, even while the tab is hidden: output written at another width wraps wrong for good
  if (!t.sizing && (t.term.cols !== t.cols || t.term.rows !== t.rows)) t.term.resize(t.cols, t.rows);
  const box = t.el.querySelector('.xt'), w = box.clientWidth - 12 - (t.stamps ? 40 : 0), h = box.clientHeight - 6; if (w <= 0 || h <= 0) return;
  const f0 = t.term.options.fontSize, cell = t.term._core?._renderService?.dimensions?.css?.cell;   // measured cell size at f0
  const cw = cell && cell.width ? cell.width / f0 : .602, ch = cell && cell.height ? cell.height / f0 : 1.15 * 1.18;
  const fs = Math.max(7, Math.min(BASE_FONT, w / (t.cols * cw), h / (t.rows * ch)));
  if (Math.abs(f0 - fs) > .05) t.term.options.fontSize = fs;
}
const termVisible = t => document.body.dataset.view === 'grid' || t.el.classList.contains('on');
// change a terminal's grid at this point in its output, not ahead of what is still queued for the old size
function gridInLine(t, cols, rows) {
  flushTerm(t); t.sizing = (t.sizing || 0) + 1;
  t.term.write('', () => { t.sizing--; if (t.term.cols !== cols || t.term.rows !== rows) t.term.resize(cols, rows); if (!t.driving) fitScaled(t); });
}
// this window's own size for a terminal; a mirror also asks the host to resize the session to it
function fitOwn(id, t) {
  if (t.term.options.fontSize !== BASE_FONT) t.term.options.fontSize = BASE_FONT;
  if (!t.peer) return t.fit.fit();
  const box = t.el.querySelector('.xt'); if (box.clientWidth < 200 || box.clientHeight < 80) return;   // not laid out yet
  const d = t.fit.proposeDimensions(); if (!d || !(d.cols >= 20) || !(d.rows >= 5)) return;
  t.cols = Math.max(20, d.cols); t.rows = Math.max(5, d.rows);
  // only ask here: the grid changes when the answer comes back in the output stream (gridInLine), because the bytes still on
  // their way were written for the old width and would land wrong, which leaves overlapping text
  if (t.sentCols !== t.cols || t.sentRows !== t.rows) {
    t.sentCols = t.cols; t.sentRows = t.rows; (t.asked = t.asked || []).push(`${t.cols}x${t.rows}`); window.api.peerTerm.resize(id, t.cols, t.rows);
    // no confirmation (host offline, or a build that can't resize): show the host's real size again
    clearTimeout(t.confirmT);
    t.confirmT = setTimeout(() => { if (t.driving && (t.hostCols !== t.cols || t.hostRows !== t.rows)) { t.driving = false; t.noClaimUntil = Date.now() + 60000; t.sentCols = t.sentRows = 0; t.cols = t.hostCols || t.cols; t.rows = t.hostRows || t.rows; fitScaled(t); } }, 2000);
  }
}
function fitTerm(id, t) { flushTerm(t); (t.peer ? t.driving : !t.remote) ? fitOwn(id, t) : fitScaled(t); }
let lastUse = 0;
const peerCanResize = () => !!(snap.peer && snap.peer.online && (snap.peer.caps || []).includes('resize'));
function windowUsed(e) {
  if (!e.isTrusted || document.body.dataset.size === 'mini') return;   // real input only; the compact window never takes the size
  // never while copying: ⌘-shortcuts and bare modifier keys don't count, a click counts only once released without
  // selecting, and nothing is resized while text is selected (a resize clears the selection and Claude Code redraws)
  if (e.type === 'keydown' && (e.metaKey || ['Meta', 'Shift', 'Alt', 'Control', 'CapsLock'].includes(e.key))) return;
  for (const [, t] of terms) if (t.term.hasSelection()) return;
  if (e.type === 'mouseup' && (getSelection() || '').toString()) return;
  // the click that switches tabs runs before the new tab is shown: check again once it is (2026-11-18: a terminal last
  // sized by the other Mac or the phone kept that size until you scrolled)
  setTimeout(() => claimVisible(e.type), 120);
  if (Date.now() - lastUse < 700) return; lastUse = Date.now();
  claimVisible(e.type);
}
function claimVisible(why) {
  for (const [id, t] of terms) {
    if (!termVisible(t)) continue;
    // a host build that can't resize (or didn't confirm a minute ago) is left alone: asking again would flip the size back and forth
    if (t.peer && !t.driving && (t.local || peerCanResize()) && !(t.noClaimUntil > Date.now())) { holdKeys(t, 1200); t.driving = true; t.sentCols = t.sentRows = 0; fitOwn(id, t); }
    else if (!t.peer && t.remote) { holdKeys(t, 400); t.remote = false; fitOwn(id, t); }
  }
}
// Keys typed while a terminal changes to this window's size wait until the new size is in place and Claude Code has
// redrawn for it, then go out in order (2026-11-18: typing first left the text drawn over the old layout).
function holdKeys(t, ms) { t.holdUntil = Date.now() + ms; }
function termWrite(id, d) {
  const t = terms.get(id);
  if (t && t.holdUntil > Date.now()) {
    (t.held = t.held || []).push(d);
    clearTimeout(t.holdT); t.holdT = setTimeout(() => releaseKeys(id), t.holdUntil - Date.now());
    return;
  }
  window.api.pty.write(id, d);
}
function releaseKeys(id) {
  const t = terms.get(id); if (!t) return;
  t.holdUntil = 0; clearTimeout(t.holdT);
  const h = t.held || []; t.held = [];
  for (const d of h) window.api.pty.write(id, d);
}
// (not window focus: bringing the app to the front — e.g. `open` over ssh — is not using it)
['keydown', 'mouseup', 'wheel'].forEach(ev => addEventListener(ev, windowUsed, true));
// switching to this Mac's window counts as using it (2026-11-16): its terminals take their size here, as if the
// sessions ran on this Mac (focus is not a real input event, so it goes through the same rules with a stand-in event)
addEventListener('focus', () => setTimeout(() => windowUsed({ isTrusted: true, type: 'focus' }), 150));
// the other machine took the size of one of our terminals
window.api.peerTerm.onRemoteSize((id, c, r) => { const t = terms.get(id); if (!t || t.peer) return; t.remote = true; t.cols = c; t.rows = r; gridInLine(t, c, r); });
// the exact current screen (+ recent scrollback) of one of our terminals, for a phone or the peer opening it
window.api.termSnap.onRequest((rq, id) => {
  const t = terms.get(id);
  if (!t || !t.ser) return window.api.termSnap.reply(rq, null);
  // wait until everything written before this request is parsed — output after it is streamed separately
  flushTerm(t); const seq = t.seq || 0;                            // the last output this snapshot will hold
  t.term.write('', () => { let out = null; try { out = t.ser.serialize({ scrollback: 1500 }); } catch { } window.api.termSnap.reply(rq, out, seq); });
});
window.api.peerTerm.onInit((id, i) => {
  const t = terms.get(id); if (!t) return;
  t.inited = true; t.cols = t.hostCols = i.cols; t.rows = t.hostRows = i.rows; t.sizing = 0; t.asked = []; t.term.reset(); t.term.options.fontSize = BASE_FONT; fitScaled(t);
  t.term.write(textGlyphs(i.backlog || ''), () => requestAnimationFrame(() => { if (!terms.has(id)) return; try { fitScaled(t); t.term.refresh(0, t.term.rows - 1); } catch { } }));   // draw the first screen even if it landed before the tab was laid out
  if (t.driving) { t.sentCols = t.sentRows = 0; fitOwn(id, t); }   // reconnected while this window had the size: ask again
});
window.api.peerTerm.onSize((id, i) => {
  const t = terms.get(id); if (!t) return;
  t.hostCols = i.cols; t.hostRows = i.rows;
  const asked = t.driving && t.asked ? t.asked.indexOf(`${i.cols}x${i.rows}`) : -1;
  if (asked >= 0) { t.asked.splice(0, asked + 1); if (t.holdUntil) { clearTimeout(t.holdT); t.holdT = setTimeout(() => releaseKeys(id), 220); } }   // our own request, confirmed (a newer one may be on its way)
  else if (!(t.driving && i.cols === t.cols && i.rows === t.rows)) { t.driving = false; t.cols = i.cols; t.rows = i.rows; }   // the host (or a phone) set another size
  gridInLine(t, i.cols, i.rows);
});
window.api.peerTerm.onClosed(id => { const t = terms.get(id); if (t) { t.attached = false; t.inited = false; } });   // reconnects on the next telemetry tick
// a session stays on the engine you put it on, also when it's resumed later: { sid: ollama model }
function engineFor(opts) {
  const sid = (/--resume\s+(\S+)/.exec(opts.flags || '') || [])[1]; if (!sid) return opts;
  const map = store.get('sessEngine', {});
  if (opts.engine === 'ollama') { map[sid] = opts.ollamaModel; store.set('sessEngine', map); return opts; }
  if (opts.engine === 'claude') { delete map[sid]; store.set('sessEngine', map); return opts; }
  return map[sid] ? { ...opts, engine: 'ollama', ollamaModel: map[sid] } : opts;
}
async function newTerm(opts) {
  opts = engineFor(opts);
  if (document.body.dataset.view === 'mesh') setView('split');
  const info = opts.adopt || await window.api.pty.spawn({ ...opts, cols: 120, rows: 30 });
  if (!info || !info.id) { toast(info && info.note ? info.note : "Couldn't start it: " + ((info && info.err) || 'unknown')); return null; }
  if (info.pane) {                                                 // it lives in tmux: this tab is a view of it, like any other pane
    const t = terms.get(info.id) || mirrorTerm({ id: info.id, title: info.title, kind: 'tmux' });
    if (!t.attached) { t.attached = true; window.api.peerTerm.open(info.id); }
    t.driving = true; t.sentCols = t.sentRows = 0;
    activate(info.id); if (isMini()) miniShow('term');
    return info.id;
  }
  const el = document.createElement('div'); el.className = 'term';
  el.innerHTML = `<div class="tlabel"><span class="hdot h-idle"></span><span class="ttl"></span><span class="tx" title="Take it out of the split">×</span></div><div class="xt"></div>`;
  $('#terms').appendChild(el);
  const term = new Terminal(termOpts());
  const fit = new FitAddon.FitAddon(); term.loadAddon(fit);
  const ser = new SerializeAddon.SerializeAddon(); term.loadAddon(ser);
  term.open(el.querySelector('.xt'));
  wireOsc52(term);
  term.onData(d => termWrite(info.id, d));
  const send = d => termWrite(info.id, d); wireEditKeys(term, send);
  // ⌘V: Finder-copied files → their paths, screenshot/image → saved PNG path, else plain text.
  // (Ctrl+V still goes straight to Claude Code, which reads image clipboards itself.)
  el.addEventListener('paste', async e => {
    if (inChatInput(e)) return;
    e.preventDefault(); e.stopPropagation();
    const r = await clipboardInsert(); if (r.text) term.paste(r.text);
  }, true);
  wireDrop(el, text => { term.paste(text); term.focus(); });
  term.onResize(({ cols, rows }) => window.api.pty.resize(info.id, cols, rows));
  term.textarea && term.textarea.addEventListener('focus', () => { activeTerm = info.id; markFocus(); });
  terms.set(info.id, { term, fit, ser, el, send, title: info.title, kind: opts.kind, stamps: addStamps(term, el, info.id) });
  if (opts.saved) term.write(textGlyphs(opts.saved), () => window.api.update.adopted(info.id));
  $('#noTerms').style.display = 'none';
  activate(info.id); if (isMini()) miniShow('term');
  return info.id;
}

// A terminal nobody can see takes its output in batches every 2 seconds. Terminal queries still go through at once: the program waits for the answer.
const QUERY = /\x1b\[[?>]?[\d;]*[cn]|\x1b\][\d;]*;\?|\x1bP/;
function flushTerm(t) { clearTimeout(t.feedT); t.feedT = 0; if (t.q) { const d = t.q; t.q = ''; t.term.write(textGlyphs(d)); } }
window.api.pty.onData((id, d, seq) => {
  const t = terms.get(id); if (!t) return;
  if (seq) t.seq = seq;
  if ((termVisible(t) && !document.hidden && !viz.offscreen) || QUERY.test(d)) { flushTerm(t); t.term.write(textGlyphs(d)); return; }
  t.q = (t.q || '') + d; if (!t.feedT) t.feedT = setTimeout(() => flushTerm(t), viz.offscreen ? 10000 : 2000);   // window unseen / nobody at the Mac: 10 s batches
});
document.addEventListener('visibilitychange', () => { if (!document.hidden) for (const [, t] of terms) if (termVisible(t)) flushTerm(t); });
window.api.pty.onExit((id) => {
  const t = terms.get(id); if (!t) return;
  t.term.write('\r\n\x1b[90m[process exited — close this tab with ×]\x1b[0m\r\n');
  t.exited = true; renderTabs();
});

// × on a tab: a running in-app session only leaves the tab row — it keeps running, and clicking it in Sessions or the
// mesh brings the tab back; quitting is /exit in its menu (2026-11-01). `really`: stop it (resume / move elsewhere).
const visibleTerms = () => [...terms].filter(([, t]) => !t.tabHidden && !(document.body.classList.contains('cover') && t.el && t.el.classList.contains('priv'))).map(([id]) => id);   // ⌥M privacy key
function closeTerm(id, really) {
  const t = terms.get(id); if (!t) return;
  unsplit(id);
  if (!really && !t.peer && !t.exited) {
    t.tabHidden = true; t.el.classList.add('tab-hidden'); t.el.classList.remove('on');
    if (activeTerm === id) activeTerm = visibleTerms().pop() || null;
    if (activeTerm) activate(activeTerm); else renderTabs();
    $('#noTerms').style.display = visibleTerms().length ? 'none' : '';
    layoutGrid(); toast(`${t.title} keeps running. Click it in Sessions to bring its tab back; /exit in its menu quits it.`);
    return;
  }
  if (t.peer) { peerClosed.add(id); window.api.peerTerm.close(id); }   // a mirror: detach only, the session keeps running on the peer
  else if (!t.exited) window.api.pty.kill(id);
  t.stamps && t.stamps.dispose(); t.term.dispose(); t.el.remove(); terms.delete(id);
  if (activeTerm === id) activeTerm = [...terms.keys()].pop() || null;
  $('#noTerms').style.display = visibleTerms().length ? 'none' : '';
  if (activeTerm) activate(activeTerm); else renderTabs();
  if (isMini() && !terms.size) miniShow('mesh'); else renderRail();
  layoutGrid();
}

function activate(id) {
  // leaving a tab: remember whether you were reading its newest output. Only now, while it is still on screen, is that
  // reliable: a hidden terminal has no size, so xterm loses track of following the output while it is hidden and came
  // back mid-scroll (2026-11-11, a Hermes session showed an old part of its run instead of the end)
  { const prev = terms.get(activeTerm); if (prev && activeTerm !== id && prev.el.classList.contains('on') && prev.el.offsetHeight) { const b = prev.term.buffer.active; prev.pinned = b.viewportY >= b.baseY; } }
  { const t = terms.get(id); if (t && t._ctOut && window.chatTheme) { window.chatTheme.focusOut(id); return; } }   // its room is in a window of its own: bring that window up
  { const t = terms.get(id); if (t && t.tabHidden) { t.tabHidden = false; t.el.classList.remove('tab-hidden'); $('#noTerms').style.display = 'none'; layoutGrid(); } }
  const prevActive = activeTerm; activeTerm = id;
  { const s = snap.sessions.find(x => termOf(x) === id); if (s) seen(s.sid); }
  // split view: a tab not on screen takes the place of the focused pane (like an editor group); one on screen just gets focus
  if (splitOn() && !split.includes(id)) { const i = split.indexOf(prevActive); if (i >= 0) split[i] = id; else split[split.length - 1] = id; saveSplit(); }
  applyShown();
  renderTabs(); markFocus();
  const tab = document.querySelector(`#tabs .tab[data-id="${id}"]`);   // bring the tab into view in a long tab row
  if (tab) tab.scrollIntoView({ inline: 'nearest', block: 'nearest', behavior: isSimple() ? 'auto' : 'smooth' });
  // repaint the one now shown: output written while its tab was hidden (a mirror's first screen arrives that way) is in
  // the buffer but was never drawn, and nothing redraws it until the grid or the font changes (2026-11-10: a MacBook
  // session opened on the mini stayed blank until you went to another tab and back)
  requestAnimationFrame(() => { fitAll(); const t = terms.get(id); if (t) { try { if (t.pinned !== false) t.term.scrollToBottom(); t.term.refresh(0, t.term.rows - 1); } catch { } t.term.focus(); } });   // back at the end unless you had scrolled up
  // a mirror shown before its first screen came (just attached, or the link dropped): ask for it now, not on the next tick
  { const t = terms.get(id); if (t && t.peer && !t.inited) setTimeout(() => { if (terms.get(id) === t && !t.inited) { t.attached = true; window.api.peerTerm.open(id); } }, 1200); }
}
function markFocus() { for (const [k, t] of terms) t.el.classList.toggle('focus', k === activeTerm); }

// the tab says which Mac the session runs on and what it is, the same way the Sessions list does (2026-11-16: it used to
// say "tmux" for a session in a tmux pane here, which is only how it is hosted, and the raw peer label for the other Mac)
function termTag(id, t) {
  if (!t.local && !t.peer) return '';
  const s = ((snap && snap.sessions) || []).find(x => x.owner === id || x.pane === id);
  const mac = t.peer && !t.local ? macName(snap.peer && snap.peer.label) : macName((snap.peer && snap.peer.selfLabel) || snap.machine);
  const what = !s ? 'terminal' : s.watchOnly ? 'script' : s.kind === 'hermes' ? 'Hermes' : (s.spawnedBy || s.headless || s.kind === 'bg') ? 'helper' : 'command session';
  // the name comes first (2026-11-20, names were cut to their first word): the tag shows only the Mac, plus the kind when it
  // isn't an ordinary command session; the full description is in the tooltip
  const short = what === 'command session' ? mac : `${mac} · ${what}`;
  return `<span class="tag${t.peer && !t.local ? ' peer' : ''}" title="${esc(mac)} · ${what}${t.local ? ' (in tmux)' : ''}">${esc(short)}</span>`;
}
function renderTabs() {
  if (tabDrag) { tabDrag.dirty = true; return; }   // never rebuild the row under a tab being dragged
  applyTabOrder();
  const CT = window.chatTheme && window.chatTheme.on, ctS = id => CT && snap.sessions.find(x => termOf(x) === id);   // chat theme: avatar + unread badge
  const picS = id => !CT && window.meshAvatars && snap.sessions.find(x => termOf(x) === id);   // Default theme: a picked picture only
  const inSplit = id => splitOn() && split.includes(id);
  $('#tabs').innerHTML = [...terms].filter(([, t]) => !t.tabHidden).map(([id, t]) => `<div class="tab ${id === activeTerm ? 'on' : ''}${inSplit(id) ? ' insplit' : ''}" data-id="${id}" title="⌘-click or drag down onto the terminal: show it next to this one (up to ${SPLIT_MAX})">
    ${(s => s ? window.chatTheme.avatar(s, 'xs') : '')(ctS(id))}${(s => s ? window.meshAvatars.html(s, { cls: 'tav', letter: false }) : '')(picS(id))}<span class="hdot h-${t.health || (t.exited ? 'error' : 'idle')}"></span><span class="t">${esc(t.title)}</span>${termTag(id, t)}${(s => s ? window.chatTheme.badge(s) : '')(ctS(id))}<span class="x" data-x="${id}">×</span></div>`).join('') +
    `<div class="tab" id="tabNew" title="New session (⌘T)">＋</div>` +
    `<div class="tab${splitOn() ? ' on' : ''}" id="tabSplit" title="${splitOn() ? 'Back to one terminal (⌘\\)' : 'Show two terminals side by side (⌘\\). ⌘-click a tab or drag it onto the terminal to add more, up to ' + SPLIT_MAX}"><svg width="14" height="12" viewBox="0 0 14 12" fill="none" stroke="currentColor" stroke-width="1.4"><rect x=".7" y=".7" width="12.6" height="10.6" rx="2"/><path d="M7 .7v10.6"/></svg></div>`;
  for (const el of document.querySelectorAll('.tab[data-id]')) { el.onclick = e => { if (tabDrag || el._dragged) { el._dragged = false; return; } if (e.target.dataset.x) closeTerm(e.target.dataset.x); else activate(el.dataset.id); };
    el.addEventListener('pointerdown', e => tabDragStart(e, el)); }
  for (const el of document.querySelectorAll('.tab[data-id]')) el.addEventListener('click', e => { if ((e.metaKey || e.ctrlKey) && !e.target.dataset.x) { e.stopImmediatePropagation(); toggleSplit(el.dataset.id); } }, true);
  $('#tabNew').onclick = openNew;
  $('#tabSplit').onclick = splitButton;
  for (const [, t] of terms) { t.el.querySelector('.ttl').textContent = t.title; t.el.querySelector('.hdot').className = 'hdot h-' + (t.health || 'idle'); }
  if (window.chatTheme) window.chatTheme.update();
}

// ---- reorder the terminal tabs by click-hold-dragging (2026-11-01); the order is kept per session ----
let tabDrag = null;
const tabKey = id => { const s = snap.sessions.find(x => termOf(x) === id); return s ? 's:' + s.sid : 't:' + id; };   // sessions keep their place across restarts
function applyTabOrder() {
  const order = store.get('tabOrder', []); if (!order.length || terms.size < 2) return;
  const rank = id => { const i = order.indexOf(tabKey(id)); return i < 0 ? 1e6 : i; };
  const ids = [...terms.keys()], sorted = ids.map((id, i) => [id, rank(id), i]).sort((a, b) => a[1] - b[1] || a[2] - b[2]).map(x => x[0]);
  if (sorted.every((id, i) => id === ids[i])) return;
  const m = new Map(sorted.map(id => [id, terms.get(id)])); terms.clear(); for (const [k, v] of m) terms.set(k, v);
}
function tabDragStart(e, el) {
  if (e.button !== 0 || e.target.dataset.x) return;
  const x0 = e.clientX, y0 = e.clientY, id = el.dataset.id; let on = false, slot = null, out = false, intoSplit = false;
  try { el.setPointerCapture(e.pointerId); } catch { }   // keep getting the pointer when it leaves the window (a tab dragged out = its own window)
  const CT = () => window.chatTheme && window.chatTheme.on;
  const tabsEl = $('#tabs'), others = () => [...tabsEl.querySelectorAll('.tab[data-id]')].filter(t => t !== el);
  // the Terminals panel: its dock panel (dock.js) or the bottom dock; a few px of slack so the edge itself doesn't tear
  const panelEl = tabsEl.closest('.dk-node') || tabsEl.closest('#dock') || null;
  const outsidePanel = ev => { if (!panelEl) return false; const r = panelEl.getBoundingClientRect(), m = 8;
    return ev.clientX < r.left - m || ev.clientX > r.right + m || ev.clientY < r.top - m || ev.clientY > r.bottom + m; };
  const mv = ev => {
    if (!on) { if (Math.abs(ev.clientX - x0) < 6 && !(Math.abs(ev.clientY - y0) > 14)) return; on = true; tabDrag = { id }; el.classList.add('dragging'); document.body.classList.add('tab-dragging'); }
    // chat theme: outside the Terminals panel (not only outside the window), letting go opens the room in a window of its own
    out = CT() && (window.chatTheme.outside(ev) || outsidePanel(ev)); document.body.classList.toggle('ct-tearing', out);
    // over the terminal area (below the tab row, inside the panel): letting go shows it next to the one on screen
    { const tr = $('#terms').getBoundingClientRect(); intoSplit = !out && canSplit() && ev.clientY > tr.top + 12 && ev.clientY < tr.bottom && ev.clientX > tr.left && ev.clientX < tr.right; $('#terms').classList.toggle('drop-split', intoSplit); }
    el.style.transform = CT() || intoSplit ? `translate(${ev.clientX - x0}px, ${out || intoSplit ? ev.clientY - y0 : Math.max(-40, Math.min(60, ev.clientY - y0))}px)` : `translateX(${ev.clientX - x0}px)`;
    const list = others(); slot = list.length;
    for (let i = 0; i < list.length; i++) { const r = list[i].getBoundingClientRect(); if (ev.clientX < r.left + r.width / 2) { slot = i; break; } }
    list.forEach((t, i) => t.classList.toggle('drop-before', i === slot)); tabsEl.classList.toggle('drop-end', slot === list.length);
    const r = tabsEl.getBoundingClientRect(); if (ev.clientX > r.right - 30) tabsEl.scrollLeft += 12; else if (ev.clientX < r.left + 30) tabsEl.scrollLeft -= 12;
  };
  const up = ev => {
    removeEventListener('pointermove', mv); removeEventListener('pointerup', up);
    if (!on) return;
    el._dragged = true; el.style.transform = ''; el.classList.remove('dragging'); document.body.classList.remove('tab-dragging', 'ct-tearing'); tabsEl.classList.remove('drop-end');
    $('#terms').classList.remove('drop-split');
    if (out && window.chatTheme.tearOff('term', id, ev)) { others().forEach(t => t.classList.remove('drop-before')); tabDrag = null; renderTabs(); return; }
    if (intoSplit) { others().forEach(t => t.classList.remove('drop-before')); tabDrag = null; addSplit(id); return; }
    const list = others().map(t => t.dataset.id); list.splice(slot == null ? list.length : slot, 0, id);
    const hiddenIds = [...terms.keys()].filter(k => !list.includes(k));
    const m = new Map([...list, ...hiddenIds].map(k => [k, terms.get(k)])); terms.clear(); for (const [k, v] of m) terms.set(k, v);
    store.set('tabOrder', [...terms.keys()].map(tabKey));
    tabDrag = null; renderTabs(); layoutGrid(); renderRail && renderRail();
  };
  addEventListener('pointermove', mv); addEventListener('pointerup', up);
}

function syncTermTitles() {
  let changed = false;
  for (const [id, t] of terms) {
    const s = snap.sessions.find(x => termOf(x) === id);
    const title = s ? s.name : t.kind === 'claude' ? t.title : t.title;
    const health = s ? s.health : t.exited ? 'error' : 'idle';
    if (title !== t.title || health !== t.health) { t.title = title; t.health = health; changed = true; }
  }
  if (changed) renderTabs();
}

// while a divider is being dragged the terminals keep their grid (the box just clips/grows): refitting on every mouse move
// reflowed 20k lines of scrollback per terminal and resized the tmux pane each pixel, so Claude Code redrew non-stop (lag).
// One fit runs when the drag ends (sizingDone).

// ---- split view (2026-11-27): 2 to 4 terminals side by side in the Terminals panel ----
// ⌘-click a tab (add / remove), drag a tab down onto the terminal area (add), or the split button in the tab row (two ↔ one,
// ⌘\\). Clicking a tab that isn't shown puts it in the focused pane. Not in Grid view (it shows them all) or the mini window.
// Kept per machine as session keys, so the split comes back after a restart.
var SPLIT_MAX = 4;
var split = [];
const canSplit = () => !isMini() && document.body.dataset.view !== 'grid';
const splitIds = () => split.filter(id => terms.has(id) && !terms.get(id).tabHidden);
const splitOn = () => canSplit() && splitIds().length >= 2;
function saveSplit() { split = splitIds(); store.set('splitKeys', split.map(tabKey)); }
function restoreSplit() {    // a terminal that comes back after a restart rejoins the split it was in
  const keys = store.get('splitKeys', []); if (keys.length < 2 || split.length >= keys.length) return;
  const ids = keys.map(k => [...terms.keys()].find(id => tabKey(id) === k)).filter(Boolean);
  if (ids.length > split.length) { split = ids.slice(0, SPLIT_MAX); applyShown(); renderTabs(); }
}
function applyShown() {
  const on = splitOn(), ids = on ? splitIds() : [activeTerm], box = $('#terms');
  box.classList.toggle('multi', on); box.dataset.n = on ? ids.length : 1;
  for (const [k, t] of terms) { const i = ids.indexOf(k); t.el.classList.toggle('on', i >= 0); t.el.style.order = on && i >= 0 ? i : ''; t.el.classList.toggle('pane-first', on && i === 0); }
  if (on) {   // 2: side by side, or stacked in a tall panel; 3: three columns when wide, else the first pane on the left full height; 4: 2 × 2
    const r = box.getBoundingClientRect(), wide = r.width > r.height * 1.1, n = ids.length;
    const cols = n === 2 ? (wide ? 2 : 1) : n === 3 ? (r.width > r.height * 2.2 ? 3 : 2) : 2;
    box.style.setProperty('--mcols', cols); box.classList.toggle('first-tall', n === 3 && cols === 2);
  }
  requestAnimationFrame(fitAll);
}
function addSplit(id) {
  if (!canSplit()) { toast('Split view works in Split and Mesh views of the full window'); return; }
  let ids = splitIds(); if (ids.length < 2) ids = activeTerm && activeTerm !== id ? [activeTerm] : [];
  if (ids.includes(id)) { activate(id); return; }
  if (ids.length >= SPLIT_MAX) { toast(`Up to ${SPLIT_MAX} terminals at once: ⌘-click a shown tab to take it out first`); return; }
  split = [...ids, id]; saveSplit();
  if (document.body.dataset.view === 'mesh') setView('split');
  activate(id);
}
function unsplit(id) { if (!split.includes(id)) return; split = split.filter(x => x !== id); if (split.length < 2) split = []; saveSplit(); applyShown(); }
function toggleSplit(id) { if (splitOn() && split.includes(id)) { unsplit(id); if (activeTerm === id) activate(split[0] || id); else renderTabs(); } else addSplit(id); }
// in a split, a click in a pane focuses it (its tab lights up); × on its label takes it out
$('#terms').addEventListener('pointerdown', e => {
  if (!splitOn()) return;
  const el = e.target.closest('.term'), id = el && [...terms].find(([, t]) => t.el === el)?.[0]; if (!id) return;
  if (e.target.closest('.tx')) { e.preventDefault(); toggleSplit(id); return; }
  if (id !== activeTerm) { activeTerm = id; markFocus(); renderTabs(); }
}, true);
function splitButton() {
  if (splitOn()) { split = []; saveSplit(); applyShown(); renderTabs(); return; }
  const ids = visibleTerms(), other = ids.filter(x => x !== activeTerm).pop();
  if (!activeTerm || !other) { toast('Open a second terminal first'); return; }
  addSplit(other); activate(activeTerm === other ? ids[0] : split[0]);
}

const SIZING = /\b(dk-resizing-[xy]|side-resizing|dock-resizing)\b/;
function sizingDone() { requestAnimationFrame(() => { viz.resize(); fitAll(); }); }
function fitAll() {
  if (SIZING.test(document.body.className)) return;
  restoreSplit();
  for (const [id, t] of terms) {
    if (document.body.dataset.view !== 'grid' && !t.el.classList.contains('on')) continue;
    try { fitTerm(id, t); } catch { }
  }
}
function layoutGrid() {
  if (split.length) applyShown();
  const n = Math.max(1, visibleTerms().length);
  const cols = n <= 1 ? 1 : n <= 4 ? 2 : 3;
  $('#terms').style.setProperty('--cols', cols);
  requestAnimationFrame(fitAll);
}
new ResizeObserver(() => { if (splitOn()) applyShown(); else fitAll(); }).observe($('#terms'));

// ---------------- views, dock resize, keys ----------------
function setView(v) {
  document.body.dataset.view = v; store.set('view', v);
  document.querySelectorAll('#viewSeg button').forEach(b => b.classList.toggle('on', b.dataset.view === v));
  if (activeTerm && terms.has(activeTerm)) applyShown();
  layoutGrid(); requestAnimationFrame(() => { viz.resize(); fitAll(); });
}
document.querySelectorAll('#viewSeg button').forEach(b => b.onclick = () => setView(b.dataset.view));
setView(store.get('view', 'split'));

(() => {
  const dock = $('#dock'), h = $('#dockHandle');
  const saved = store.get('dockH', null); if (saved) dock.style.height = saved + 'px';
  h.onmousedown = e => {
    const y0 = e.clientY, h0 = dock.offsetHeight;
    let raf = 0, ny = y0; document.body.classList.add('dock-resizing');
    const mm = ev => { ny = ev.clientY; if (!raf) raf = requestAnimationFrame(() => { raf = 0; dock.style.height = Math.max(80, Math.min(window.innerHeight - 200, h0 - (ny - y0))) + 'px'; }); };
    const mu = () => { removeEventListener('mousemove', mm); removeEventListener('mouseup', mu); cancelAnimationFrame(raf); raf = 0;
      dock.style.height = Math.max(80, Math.min(window.innerHeight - 200, h0 - (ny - y0))) + 'px';
      document.body.classList.remove('dock-resizing'); store.set('dockH', dock.offsetHeight); sizingDone(); };
    addEventListener('mousemove', mm); addEventListener('mouseup', mu);
  };
})();

$('#newBtn').onclick = openNew;
$('#usagePill').onclick = openUsage;
// Simple mode: no canvas animation, glow or motion. The mesh becomes a static session board, so a
// Screen Sharing / VNC client (e.g. from the iPhone) only receives pixels that actually changed.
function isSimple() { return document.body.classList.contains('simple'); }
function setSimple(on) {
  document.body.classList.toggle('simple', on); store.set('simple', on);
  $('#simpleBtn').classList.toggle('on', on);
  $('#simpleBtn').textContent = on ? 'Mesh' : 'Simple';   // in Simple mode the button takes you back to the Mesh
  $('#simpleBtn').title = on ? 'Back to the animated Mesh (⌘P)' : 'Simple mode — no animation or motion, best over Screen Sharing / VNC (⌘P)';
  viz.paused = on;
  for (const [, t] of terms) t.term.options.cursorBlink = !on;
  lastBoard = ''; renderBoard();
  requestAnimationFrame(() => { viz.resize(); fitAll(); });
}
$('#simpleBtn').onclick = () => { lockSimple = false; setSimple(!isSimple()); toast(isSimple() ? 'Simple mode on: no animation' : 'Simple mode off'); };
setSimple(store.get('simple', false));
// a two-finger trackpad swipe over the Mesh panel: right to left shows the session board (Simple mode), left to right brings
// the Mesh back. One switch per gesture (it ends when its wheel events pause). Horizontal only, so scroll-zoom is untouched.
{ let acc = 0, t = 0, lock = false;
  $('#meshWrap').addEventListener('wheel', e => {
    if (e.ctrlKey || Math.abs(e.deltaX) <= Math.abs(e.deltaY) * 1.5) return;
    e.preventDefault(); e.stopPropagation();
    const now = performance.now(), gap = now - t; t = now;
    if (gap > 250) { acc = 0; lock = false; }
    if (lock) return;
    acc += e.deltaX;
    if (Math.abs(acc) < 90) return;
    lock = true;
    const want = acc > 0;                                     // fingers moved right to left → board
    if (want !== isSimple()) { lockSimple = false; setSimple(want); }
  }, { capture: true, passive: false });
}
$('#bell').classList.toggle('on', bell);
$('#bell').onclick = () => { bell = !bell; store.set('bell', bell); $('#bell').classList.toggle('on', bell); toast(bell ? 'Notifications on' : 'Notifications off'); };
addEventListener('keydown', e => {
  if (!e.metaKey) { if (e.key === 'Escape' && !$('#modal').classList.contains('hidden')) closeModal(); return; }
  if (e.key === '1') { e.preventDefault(); setView('mesh'); }
  else if (e.key === '2') { e.preventDefault(); setView('split'); }
  else if (e.key === '3') { e.preventDefault(); setView('grid'); }
  else if (e.key === '\\') { e.preventDefault(); splitButton(); }
  else if (e.key === 't') { e.preventDefault(); openNew(); }
  else if (e.key === 'b') { e.preventDefault(); openBroadcast(); }
  else if (e.key === 'p') { e.preventDefault(); $('#simpleBtn').click(); }
  else if (/^[4-9]$/.test(e.key)) { const id = [...terms.keys()][+e.key - 4]; if (id) { e.preventDefault(); activate(id); } }
});

// ---------------- notifications ----------------
function notifyTransitions() {
  const live = new Set(snap.sessions.map(s => s.sid));
  for (const sid of doneSids) if (!live.has(sid)) { doneSids.delete(sid); saveDone(); }
  for (const s of snap.sessions) {
    const p = prevHealth.get(s.sid);
    const watching = document.hasFocus() && (s.sid === selected || (s.owner && s.owner === activeTerm && document.body.dataset.view !== 'mesh'));
    if (p && p !== s.health) {
      const busy = h => h === 'working' || h === 'quiet';
      if (busy(p) && (s.health === 'idle' || s.health === 'waiting' || s.health === 'error') && !watching) { doneSids.add(s.sid); saveDone(); renderList(); }
      else if (busy(s.health) && doneSids.has(s.sid)) seen(s.sid);   // picked up again elsewhere
    }
    if (p && p !== s.health && bell && !watching) {      // a session you are looking at needs no banner
      if (p === 'working' && s.health === 'idle') window.api.notify(`✓ ${s.name}`, `Finished · ${fmtTok(s.todayTok)} tokens today`);
      if (s.health === 'error') window.api.notify(`⚠ ${s.name}`, s.lastError || 'API error');
      if (s.health === 'waiting') window.api.notify(`… ${s.name}`, 'Needs your input');
    }
    prevHealth.set(s.sid, s.health);
  }
}

// ---------------- resizable sidebar (drag its right edge; double-click to reset) ----------------
{
  const side = $('#side'), h = $('#sideHandle'), MIN = 200, MAX = 560, DEF = 250;
  const apply = w => { side.style.width = Math.max(MIN, Math.min(MAX, w)) + 'px'; };
  apply(store.get('sideW', DEF));
  h.addEventListener('mousedown', e => {
    e.preventDefault(); const x0 = e.clientX, w0 = side.getBoundingClientRect().width;
    document.body.classList.add('side-resizing');
    let raf = 0, nx = x0;
    const mv = ev => { nx = ev.clientX; if (!raf) raf = requestAnimationFrame(() => { raf = 0; apply(w0 + nx - x0); }); };
    const up = () => { removeEventListener('mousemove', mv); removeEventListener('mouseup', up); cancelAnimationFrame(raf); raf = 0; apply(w0 + nx - x0);
      document.body.classList.remove('side-resizing'); store.set('sideW', side.getBoundingClientRect().width); sizingDone(); };
    addEventListener('mousemove', mv); addEventListener('mouseup', up);
  });
  h.addEventListener('dblclick', () => { apply(DEF); store.set('sideW', DEF); viz.resize(); });
}

// ---------------- window size modes: full → compact → mini ----------------
// compact (narrow/short window): the sidebar becomes a slide-over drawer (☰ / ⌘0), the detail panel floats,
//   header drops the model chips and health pills.
// mini (small widget-sized window): a slim bar with plan usage left, the mesh with a smaller star, and a
//   session strip along the bottom — tap a session to fill the window with its terminal, ◎ to go back.
const isMini = () => document.body.dataset.size === 'mini';
let miniPane = store.get('miniPane', 'mesh');
function sizeMode() {
  const w = innerWidth, h = innerHeight;
  const m = w < 700 || h < 470 ? 'mini' : w < 1180 || h < 700 ? 'compact' : 'full';
  if (document.body.dataset.size !== m) {
    document.body.dataset.size = m;
    viz.compact = m === 'mini';
    document.body.classList.remove('drawer');
    if (m === 'mini') { if (miniPane === 'term' && !terms.size) miniPane = 'mesh'; document.body.dataset.mini = miniPane; }
    renderRail();
  }
  requestAnimationFrame(() => { viz.resize(); fitAll(); });
}
function miniShow(p) {
  miniPane = p === 'term' && terms.size ? 'term' : 'mesh'; store.set('miniPane', miniPane);
  document.body.dataset.mini = miniPane; renderRail();
  requestAnimationFrame(() => { viz.resize(); fitAll(); const t = terms.get(activeTerm); if (miniPane === 'term' && t) t.term.focus(); });
}
function renderRail() {
  const u = (snap.usage && snap.usage.limits) || [];
  $('#miniUsage').innerHTML = u.slice(0, 3).map(l => { const left = Math.max(0, 100 - l.used), col = limitColor(left, l);
    return `<span class="mu" title="${esc(l.label)} · resets in ${fmtReset(l.resetsAt)}"><b style="color:${col}">${Math.round(left)}%</b> ${esc(l.label === 'All models' ? 'week' : l.label === 'Session' ? '5h' : String(l.label || l.kind || '').split(' ')[0].toLowerCase())}<i><em style="width:${left}%;background:${col}"></em></i></span>`; }).join('')
    + `<span class="mu">${snap.ready ? fmtTok(snap.todayTok) : '…'}</span>`;
  if (!isMini()) return;
  const S = [...snap.sessions].sort((a, b) => (b.owner ? 1 : 0) - (a.owner ? 1 : 0) || (b.health === 'working') - (a.health === 'working'));
  const onTerm = miniPane === 'term';
  const curSid = onTerm ? (snap.sessions.find(x => x.owner === activeTerm) || {}).sid : selected;
  const chips = S.map(s => `<button class="rchip ${s.sid === curSid ? 'on' : ''} ${s.owner ? 'app' : ''}" data-sid="${s.sid}" title="${esc(s.name)} · ${esc(s.health)} · ${fmtTok(s.todayTok)} tokens today${s.owner ? '' : ' · not in this app — opens its controls'}">
      <span class="hdot h-${s.health}"></span><span class="t">${esc(s.name)}</span>${s.health === 'working' ? `<span class="r">${Math.round(s.tps)}</span>` : ''}</button>`).join('');
  const shells = [...terms].filter(([id]) => !snap.sessions.some(s => s.owner === id))
    .map(([id, t]) => `<button class="rchip app ${onTerm && id === activeTerm ? 'on' : ''}" data-pty="${id}"><span class="hdot h-${t.exited ? 'error' : 'idle'}"></span><span class="t">${esc(t.title)}</span></button>`).join('');
  $('#rail').innerHTML = `<button class="rchip home ${onTerm ? '' : 'on'}" id="railMesh" title="Mesh">◎</button>${shells}${chips}<button class="rchip add" id="railNew" title="New session (⌘T)">＋</button>`;
  const on = $('#rail .rchip.on:not(.home)'); if (on && curSid !== renderRail.last) { renderRail.last = curSid; on.scrollIntoView({ inline: 'nearest', block: 'nearest' }); }
  $('#railMesh').onclick = () => miniShow('mesh');
  $('#railNew').onclick = openNew;
  document.querySelectorAll('#rail [data-sid]').forEach(b => b.onclick = () => { const s = snap.sessions.find(x => x.sid === b.dataset.sid); if (s && s.owner && terms.has(s.owner)) select(s.sid); else { miniShow('mesh'); select(b.dataset.sid); } });
  document.querySelectorAll('#rail [data-pty]').forEach(b => b.onclick = () => { miniShow('term'); activate(b.dataset.pty); });
}
$('#drawerBtn').onclick = () => document.body.classList.toggle('drawer');
$('#mesh').addEventListener('pointerdown', () => document.body.classList.remove('drawer'));
addEventListener('keydown', e => { if (e.metaKey && e.key === '0') { e.preventDefault(); $('#drawerBtn').click(); } else if (e.key === 'Escape') document.body.classList.remove('drawer'); });
addEventListener('resize', sizeMode);
sizeMode();

// coming back to the window with a finished session's terminal already in front counts as looking at it
addEventListener('focus', () => { if (document.body.dataset.view === 'mesh') return; const s = snap.sessions.find(x => x.owner && x.owner === activeTerm); if (s) seen(s.sid); });

// ---------------- seamless updates (updater.js) ----------------
// What goes through a reload or a restart: the view, the selected session, the active tab, scroll, an unsent prompt, and this
// window's own terminals. Panel layout and window position already keep themselves.
window.api.update.onSave(why => {
  const scroll = {}; for (const id of ['list', 'side', 'panelBody', 'histList']) { const e = document.getElementById(id); if (e) scroll[id] = e.scrollTop; }
  const c = $('#cText'), state = { view: document.body.dataset.view, selected, activeTerm, activeSid: sidForTerm(activeTerm), scroll, draft: c ? c.value : '', drafts: [...ctlText] };
  const own = why !== 'hot' ? [] : [...terms].filter(([, t]) => !t.peer && t.ser && !t.exited).map(([id, t]) => { flushTerm(t); let saved = ''; try { saved = t.ser.serialize({ scrollback: 1500 }); } catch { } return { id, title: t.title, kind: t.kind, saved }; });
  window.api.update.saved(state, own);
});
function updateNote(n) {
  const el = document.createElement('div'); el.className = 'upd-note';
  el.innerHTML = `<span>Updated to ${esc(n.to)}${n.subject ? `: ${esc(n.subject.slice(0, 70))}` : ''}</span>${n.canRollback ? '<button id="updBack">Roll back</button>' : ''}<button id="updX">Dismiss</button>`;
  el.style.cssText = 'position:fixed;left:50%;bottom:20px;transform:translateX(-50%);z-index:9999;display:flex;gap:10px;align-items:center;padding:8px 12px;border-radius:10px;background:#111;border:1px solid #333;color:#ddd;font-size:12px';
  document.body.appendChild(el);
  $('#updX').onclick = () => el.remove();
  const b = $('#updBack'); if (b) b.onclick = () => { b.disabled = true; b.textContent = 'Rolling back…'; window.api.update.rollback(); };
  setTimeout(() => el.remove(), 20000);
}
(async () => {
  const h = await window.api.update.handoff().catch(() => null); window.api.update.ready();
  if (!h) return;
  for (const t of h.terms || []) await newTerm({ kind: t.kind, adopt: { id: t.id, title: t.title }, saved: t.saved });
  if (h.note) updateNote(h.note);
  const st = h.state; if (!st) return;
  for (let i = 0; i < 120 && !snap.ready; i++) await new Promise(r => setTimeout(r, 250));
  await new Promise(r => setTimeout(r, 1500));
  if (st.view) setView(st.view);
  for (const [k, w] of st.drafts || []) ctlText.set(k, w);
  if (st.selected) select(st.selected);
  const live = (snap.sessions || []).find(s => s.sid === st.activeSid), tab = live ? termOf(live) : st.activeTerm;
  if (tab && terms.has(tab)) activate(tab);
  requestAnimationFrame(() => { for (const [id, top] of Object.entries(st.scroll || {})) { const e = document.getElementById(id); if (e) e.scrollTop = top; } const c = $('#cText'); if (c && st.draft) c.value = st.draft; });
})();
