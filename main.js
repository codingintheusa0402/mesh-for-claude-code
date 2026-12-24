const { app, BrowserWindow, ipcMain, dialog, Notification, shell, clipboard, screen, Menu, powerMonitor, desktopCapturer, systemPreferences, session, nativeTheme } = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');
// macOS can wedge on Desktop/Documents/Downloads/iCloud (2026-11-08): sync reads there would freeze the window, so they
// are checked in the background and skipped while stuck (fs-guard.js). Wrapped first, before any module reads a folder.
let notifyFsStuck = () => { };
const fsGuard = process.platform === 'darwin' && !process.env.MESH_NO_FSGUARD
  ? require('./fs-guard').createGuard({
    probe: process.env.MESH_FSGUARD_STUCK ? r => Promise.resolve(!process.env.MESH_FSGUARD_STUCK.split(':').includes(r)) : null,   // QA: pretend these folders are stuck
    onChange: c => { console.warn('[fs-guard]', c.state, c.root, c.why); notifyFsStuck(c); } }) : null;
if (fsGuard) fsGuard.wrap(fs);
const { execFile, execFileSync } = require('child_process');
const pty = require('node-pty');
const { Collector } = require('./collector');
const { EventEmitter } = require('events');
const { createPhoneServer } = require('./phone-server');
const { createHandoff } = require('./handoff');
const { createPeer } = require('./peer');
const { createViewPeers, VIEW_PREFIX } = require('./view-peers');   // view-only machines (peer.json mode "view"): cards + send/stop only
const { readPeers } = require('./peer-config');             // the paired machine: one mesh on the iPhone whichever machine serves it
const { createCore, cleanEnv, loginShell, linuxToken, winClaudeBin } = require('./core');
const IS_WIN = process.platform === 'win32';
const ptyBus = new EventEmitter(); ptyBus.setMaxListeners(50);   // pty output fan-out (desktop + phone terminals)
const panes = require('./tmux-panes')({ ptyBus });
const APP_NAME = require('./mesh-name').name;           // the app's name — one setting (mesh-name.js)
// a fingerprint of this build's own code, so the two Macs can tell when they run different versions
// (same source = same fingerprint, whichever machine built it)
const BUILD = (() => {
  const h = require('crypto').createHash('sha1');
  const walk = d => { for (const f of fs.readdirSync(path.join(__dirname, d)).sort()) {
    const r = d ? d + '/' + f : f;
    if (r === 'node_modules' || r.startsWith('.')) continue;
    let st; try { st = fs.statSync(path.join(__dirname, r)); } catch { continue; }
    if (st.isDirectory()) { if (!d && !['renderer', 'phone'].includes(f)) continue; walk(r); }
    else if (/\.(js|html|css)$/.test(f)) { h.update(r); h.update(fs.readFileSync(path.join(__dirname, r))); }
  } };
  try { walk(''); } catch { }
  return h.digest('hex').slice(0, 8);
})();           // Claude sessions in tmux panes (the mini keeps them there)
let lastSnap = null, phone = null;

const HOME = os.homedir();
// the data folder comes from the name setting (mesh-name.js dataDir — an install can keep an older folder name so its
// pairing, caches and saved orbits survive a rename); MESH_USERDATA: isolated test runs
const MESH = require('./mesh-name');
app.setName(APP_NAME);
app.setPath('userData', process.env.MESH_USERDATA || path.join(app.getPath('appData'), MESH.dataDir));
ipcMain.on('app:name', e => { e.returnValue = APP_NAME; });
ipcMain.on('app:chatThemeName', e => { e.returnValue = String(MESH.chatThemeName || 'Chat'); });   // the chat theme's label (renderer/chat-theme.js), from mesh.local.json
// View ▸ Mesh ▸ Theme: the renderer reports which theme is on (it can also change from the mother star's menu or a
// detached chat window). Modes: 'default' | 'light' | 'dark' | 'system' (the chat theme's three appearances; system
// follows macOS). Every other window gets the change too; going back to Default docks every detached chat window.
const THEME_MODES = ['default', 'light', 'dark', 'system'];
const themeMode = v => v === true ? 'light' : THEME_MODES.includes(v) ? v : 'default';
let chatThemeMode = 'default';
function setThemeMode(v, from) {
  v = themeMode(v); if (v === chatThemeMode) return; chatThemeMode = v;
  for (const w of [win, ...chatWins.values()]) if (w && !w.isDestroyed() && w.webContents !== from) w.webContents.send('theme:set', v);
  if (v === 'default') for (const w of [...chatWins.values()]) try { w.close(); } catch { }
  try { cmHubThemeChanged(); } catch { }
  try { buildMenu(); } catch { }
}
ipcMain.on('theme:state', (e, v) => setThemeMode(v, e.sender));
const collector = new Collector();
// Hermes Agent sessions (hermes-sessions.js): they live in tmux panes like Claude's and show up as full sessions
const hermes = require('./hermes-sessions')({ userData: app.getPath('userData') });
const windowNames = require('./window-names');   // fixed session name per tmux window (mesh.local.json windowNames)
const aliases = require('./session-alias');       // one session, several names (mesh.local.json aliases)
const paneAgents = require('./pane-agents')();   // script loops in tmux windows, view only (pane-agents.js)
// an agent with "operator": true is commanded through a Hermes chat of the same name in its folder: while that chat runs,
// it is the agent's one row (the view-only row hides)
collector.extraSessions = async () => { const h = await hermes.sessions(panes.list()), names = new Set(h.map(s => s.name));
  return [...h, ...paneAgents.sessions(panes.list()).filter(a => !(a.operator && names.has(a.name)))]; };
// keep each operator chat open on the machine that runs the agent: opened (or resumed by its name) once per app run, only
// after startup's own reopen had time to bring it back, and never while one is in a pane already
const opStarted = new Set();
async function ensureOperators() {
  for (const a of paneAgents.list()) {
    if (!a.operator || opStarted.has(a.name) || !panes.list().some(p => p.title === a.window)) continue;
    if (Object.values(hermes.list()).some(r => r.name === a.name) || ((lastSnap && lastSnap.sessions) || []).some(s => s.name === a.name && s.kind === 'hermes')) continue;
    opStarted.add(a.name);
    const rows = await require('./hermes-sessions').sql(`select id from sessions where title='${String(a.name).replace(/'/g, "''")}' order by started_at desc limit 1`) || [];
    const r = await spawnHermes({ cwd: a.cwd || '~', name: a.name, resumeSid: rows[0] && /^[\w.-]+$/.test(rows[0].id) ? rows[0].id : undefined });
    console.log('[pane-agents] operator', a.name, r && r.ok ? 'opened ' + r.id : 'failed ' + (r && r.err));
  }
}
if (!process.env.MESH_QA_NO_OPERATORS) app.whenReady().then(() => setTimeout(() => { ensureOperators(); setInterval(ensureOperators, 60e3); }, 120e3));
// the Artifacts panel's webview: a claude.ai link that opens a new window stays in the panel, anything else goes to the browser
app.on('web-contents-created', (_e, wc) => {
  if (wc.getType() !== 'webview') return;
  // sign-in popups (Continue with Google / Apple) must stay in the panel's own session as a real popup: claude.ai waits for
  // the popup to report back to it, which a browser tab never can ("Google didn't open"). Sandboxed, no preload, same
  // plain Chrome user agent as the panel; it closes itself when the sign-in is done.
  const SIGNIN = /^https:\/\/(accounts\.google\.com|appleid\.apple\.com|claude\.ai\/(login|magic-link|api\/auth))(\/|\?|$)/;
  wc.setWindowOpenHandler(({ url }) => {
    if (SIGNIN.test(url)) return { action: 'allow', overrideBrowserWindowOptions: { width: 520, height: 680, title: 'Sign in', autoHideMenuBar: true,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, preload: undefined } } };
    if (/^https:\/\/claude\.ai\//.test(url)) wc.loadURL(url); else if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  wc.on('did-create-window', child => {
    try { child.webContents.setUserAgent(wc.getUserAgent()); } catch { }
    // inside the popup, links stay in it for the sign-in hosts; anything else goes to the browser
    child.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:\/\//.test(url) && !SIGNIN.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  });
});
const ptys = new Map();          // id -> { proc, title, kind, cwd }
let win = null;
let nextId = 1;

function createWindow() {
  win = new BrowserWindow({
    width: 1680, height: 1020, minWidth: 340, minHeight: 240,
    backgroundColor: '#05060a', title: APP_NAME,
    ...(IS_WIN ? { autoHideMenuBar: true } : { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: 14 } }),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: true, webviewTag: true },
  });
  // the Artifacts panel's <webview> (renderer/artifacts-panel.js): claude.ai only, no preload, no node, sandboxed
  win.webContents.on('will-attach-webview', (e, wp, params) => {
    if (!/^https:\/\/claude\.ai\//.test(params.src || '') || params.partition !== 'persist:claude-artifacts') return e.preventDefault();
    delete wp.preload; wp.nodeIntegration = false; wp.contextIsolation = true; wp.sandbox = true;
  });
  if (process.env.MESH_SIZE) { const [w, h] = process.env.MESH_SIZE.split('x').map(Number); win.setSize(w, h); }   // test runs
  else keepOnScreen(loadBounds());
  win.on('moved', saveBounds); win.on('resized', saveBounds);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // links in the page (the probe's speech bubble, markdown in panels) open in the default browser, never in a new app window
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:\/\//.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.on('closed', () => { win = null; for (const w of [...chatWins.values()]) try { w.close(); } catch { } });
  // tell the renderer when nobody can see the window so it stops drawing (telemetry keeps flowing)
  const vis = v => () => win && win.webContents.send('win:visible', v);
  win.on('hide', vis(false)); win.on('minimize', vis(false)); win.on('show', vis(true)); win.on('restore', vis(true));
  app.on('hide', vis(false)); app.on('show', vis(true));
  // a reloaded page (hot update, crash recovery) starts as "seen": repeat the current state, since the events above
  // and the idle-away tick only send changes
  win.webContents.on('did-finish-load', () => { if (win && (idleAway || !win.isVisible() || win.isMinimized())) win.webContents.send('win:visible', false); });
  if (process.env.MESH_DEBUG) win.webContents.on('console-message', (e, ...a) => console.log('[renderer]', JSON.stringify(e.message ?? a)));
}

// the window comes back where it was, and never hangs off the edge of the screen — also after a resolution or
// display change (e.g. the mini's screen switched to 2560×1440 while the window was bigger or further right)
const BOUNDS_F = () => path.join(app.getPath('userData'), 'window-bounds.json');
function loadBounds() { try { return JSON.parse(fs.readFileSync(BOUNDS_F(), 'utf8')); } catch { return null; } }
function saveBounds() { if (win && !win.isFullScreen() && !win.isMaximized()) try { SJ.writeAtomic(BOUNDS_F(), JSON.stringify(win.getBounds())); } catch { } }
function keepOnScreen(want) {
  if (!win || win.isFullScreen()) return;
  const b = want || win.getBounds(), wa = screen.getDisplayMatching(b).workArea;
  const width = Math.min(b.width, wa.width), height = Math.min(b.height, wa.height);
  const x = Math.min(Math.max(b.x, wa.x), wa.x + wa.width - width), y = Math.min(Math.max(b.y, wa.y), wa.y + wa.height - height);
  const cur = win.getBounds();
  if (cur.x !== x || cur.y !== y || cur.width !== width || cur.height !== height) win.setBounds({ x, y, width, height });
}
app.whenReady().then(() => {
  const fix = () => setTimeout(() => keepOnScreen(), 300);
  screen.on('display-metrics-changed', fix); screen.on('display-removed', fix); screen.on('display-added', fix);
});

// ---------------- terminals (node-pty) ----------------
// cleanEnv / loginShell come from core.js (shared with the server program)

const TMUX_SESSION = process.env.MESH_QA ? 'mesh-qa' : 'mesh';

// ---------------- orchestrator per project ----------------
// A project folder says which agent runs it: <project>/.mesh.json {"orchestrator": "hermes" | "claude"}.
// The project is the first folder under ~ that holds the session's folder (~/blog for ~/blog/drafts), or the nearest
// folder with a .mesh.json. Kept in the folder so both Macs and every tool (scripts, the relay) read the same answer.
function projectRoot(cwd) {
  cwd = path.resolve(String(cwd || HOME));
  for (let d = cwd; d.startsWith(HOME) && d !== HOME; d = path.dirname(d)) if (fs.existsSync(path.join(d, '.mesh.json'))) return d;
  const rel = path.relative(HOME, cwd).split(path.sep)[0];
  return rel && !rel.startsWith('..') ? path.join(HOME, rel) : null;
}
function orchestratorFor(cwd) {
  const root = projectRoot(cwd); if (!root) return { root: null, orchestrator: 'claude' };
  let o = 'claude'; try { o = JSON.parse(fs.readFileSync(path.join(root, '.mesh.json'), 'utf8')).orchestrator === 'hermes' ? 'hermes' : 'claude'; } catch { }
  return { root, orchestrator: o, rootTilde: '~' + root.slice(HOME.length) };
}
function setOrchestrator(cwd, o) {
  const root = projectRoot(cwd); if (!root || !fs.existsSync(root)) return { ok: false, err: 'no project folder for ' + cwd };
  const f = path.join(root, '.mesh.json'); let j = {}; try { j = JSON.parse(fs.readFileSync(f, 'utf8')) || {}; } catch { }
  j.orchestrator = o === 'hermes' ? 'hermes' : 'claude'; j.changedAt = new Date().toISOString();
  fs.writeFileSync(f, JSON.stringify(j, null, 2) + '\n'); logEngine('project:' + path.basename(root), 'orchestrator ' + j.orchestrator, 'You asked (Mesh window)');
  return { ok: true, ...orchestratorFor(cwd) };
}
const fromTildeP = d => !d ? HOME : d === '~' ? HOME : d.startsWith('~/') ? path.join(HOME, d.slice(2)) : d;
ipcMain.handle('orch:get', async (_e, cwd, onPeer) => onPeer && peerLink ? peerLink.forward('GET', '/api/orchestrator', undefined, { cwd }).catch(() => ({ orchestrator: 'claude' })) : orchestratorFor(fromTildeP(cwd)));
ipcMain.handle('orch:set', async (_e, cwd, o, onPeer) => onPeer && peerLink ? peerLink.forward('POST', '/api/orchestrator', { cwd, orchestrator: o }).catch(e => ({ ok: false, err: e.message })) : setOrchestrator(fromTildeP(cwd), o));
// Hermes needs the Ollama app (its provider here) and Hermes itself on this Mac
const hermesHere = async () => require('./ollama-engine').hermesInstalled() && !!(await require('./ollama-engine').status().catch(() => ({}))).running;
// Start a Hermes Agent session in a tmux pane: a fresh one under a name of its own, or an earlier one by id.
// Always on Ollama: its config (~/.hermes/config.yaml) has no other provider, and --accept-hooks runs the Mesh/no-Claude hook.
async function spawnHermes({ cwd, name, resumeSid, cols, rows, session }) {
  if (IS_WIN || !panes.available()) return { ok: false, err: 'Hermes sessions need tmux' };
  cwd = fs.existsSync(fromTildeP(cwd)) ? fromTildeP(cwd) : HOME;
  // never a second copy of a Hermes session that is already open in a pane (2026-11-07: the reopen-after-restart ran
  // before the Hermes list was read, and resumed the running sessions a second time): hand back that pane instead
  if (resumeSid) { await panes.refresh(); const have = Object.entries(hermes.list()).find(([id, r]) => r.sid === resumeSid && panes.has(id)); if (have) return { ok: true, id: have[0], pid: (panes.list().find(p => p.id === have[0]) || {}).pid, title: have[1].name, cwd: have[1].cwd, pane: true, kind: 'hermes', existing: true }; }
  const nm = resumeSid ? String(name || 'Hermes') : await hermes.freshName(name || 'Hermes · ' + path.basename(cwd));
  const quoted = "'" + nm.replace(/'/g, "'\\''") + "'";
  const cmd = resumeSid && /^[\w.-]+$/.test(resumeSid) ? `exec hermes chat --resume ${resumeSid} --yolo --accept-hooks` : `exec hermes chat --continue ${quoted} --create-if-missing --yolo --accept-hooks`;
  const p = await panes.spawnPane({ session: session || TMUX_SESSION, cwd, title: nm, shell: loginShell(), args: ['-l', '-i', '-c', cmd], cols, rows, env: { COLORTERM: 'truecolor', TERM_PROGRAM: 'ClaudeMesh', MESH_HERMES: '1' } });
  if (!p) return { ok: false, err: "tmux couldn't open the pane" };
  hermes.add(p.id, { name: nm, cwd, sid: resumeSid || null });
  return { ok: true, id: p.id, pid: p.pid, title: nm, cwd, pane: true, kind: 'hermes' };
}
ipcMain.handle('hermes:new', async (_e, o) => {
  o = o || {};
  if (o.onPeer) { if (!peerLink) return { ok: false, err: 'no other Mac paired' }; const r = await peerLink.forward('POST', '/api/hermes/new', o, undefined, 30000).catch(e => ({ ok: false, err: e.message })); return r && r.ok ? { ...r, id: 'peer:' + r.id, onPeer: true } : r; }
  return spawnHermes(o);
});
ipcMain.handle('hermes:here', () => hermesHere());
// One server per session (2026-11-14): a Claude session belongs to the Mac that last wrote its transcript (each Mac has its
// own home folder, so the last "cwd" in it says which). With the Macs' link down, the MacBook once resumed the app's own session from
// its synced copy while it ran on the mini: two copies of one conversation. Resuming it on the other Mac now opens it on
// its own Mac (its terminal shows here) or, if that Mac can't be reached, refuses; Move (handoff.js) changes the owner.
function ownerElsewhere(sid) {
  const f = core.findTranscript(sid); if (!f) return null;
  try {
    const fd = fs.openSync(f, 'r'), size = fs.fstatSync(fd).size, len = Math.min(size, 262144), b = Buffer.alloc(len);
    fs.readSync(fd, b, 0, len, size - len); fs.closeSync(fd);
    const lines = b.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const m = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(lines[i]); if (!m) continue;
      const c = JSON.parse('"' + m[1] + '"');
      return c === HOME || c.startsWith(HOME + path.sep) || !/^\/(Users|home)\/[^/]+/.test(c) ? null : c;
    }
  } catch { }
  return null;
}
ipcMain.handle('pty:spawn', async (_e, opts) => {
  if (opts && opts.kind === 'claude' && !opts.moved && !IS_WIN) {
    const rsid = (/--resume\s+([0-9a-f]{8}-[0-9a-f-]{27})\b/.exec(opts.flags || '') || [])[1], away = rsid && ownerElsewhere(rsid);
    // already running on this Mac (11-14: after a reboot the boot script and Mesh's reopen both resumed AI Trader): no second copy
    if (rsid) {
      let running = ((lastSnap && lastSnap.sessions) || []).some(s => s.sid === rsid && !s.onPeer);
      if (!running) try { running = execFileSync('/bin/ps', ['-axww', '-o', 'command='], { timeout: 3000, killSignal: 'SIGKILL' }).toString().split('\n').some(l => /(^|\/)claude\s/.test(l) && new RegExp('--(resume|session-id)[ =]' + rsid + '\\b').test(l)); } catch { }
      if (running) return { id: null, note: 'That session is already running on this Mac: not opening a second copy' };
      // one lineage, one copy (2026-11-15): not on the other Mac either, and not an older generation of a session that runs
      const all = ((peerLink && lastSnap ? peerLink.merge(lastSnap) : lastSnap) || { sessions: [] }).sessions || [];
      const there = all.find(s => s.onPeer && (s.sid === rsid || s.sid === 'peer:' + rsid));
      if (there) return { id: null, note: `That session is already running on ${(peerLink && peerLink.label && peerLink.label()) || 'the other Mac'}: not opening a second copy` };
      let lid = null; try { lid = (require('./lineage').index(require('./session-refresh').paths.handoffs).get(rsid) || {}).lid; } catch { }
      const newer = lid && all.find(s => s.lineage === lid && s.sid !== rsid && s.sid !== 'peer:' + rsid);
      if (newer) return { id: null, note: `"${newer.name}" (a newer generation of this session) is already running${newer.onPeer ? ' on the other Mac' : ''}: open that one instead` };
    }
    if (away) {
      const other = (peerLink && peerLink.label && peerLink.label()) || 'the other Mac';
      if (peerLink && peerLink.online()) {
        const r = await peerLink.forward('POST', '/api/resume', { sid: rsid }, undefined, 15000).catch(e => ({ ok: false, err: e.message }));
        if (r && r.ok) return { id: null, note: `It runs on ${other}: opened it there (its terminal shows here)` };
        return { id: null, err: `it runs on ${other}, which didn't open it (${(r && r.err) || 'no answer'}). Not starting a second copy here` };
      }
      return { id: null, err: `it runs on ${other}, which can't be reached right now. Not starting a second copy here; once the Macs are linked, open it there or Move it` };
    }
  }
  const id = 't' + nextId++;
  const cwd = opts.cwd && fs.existsSync(opts.cwd) ? opts.cwd : HOME;
  const sh = loginShell();
  let args = IS_WIN ? ['-NoLogo'] : ['-l'];
  let title = opts.title || 'shell';
  // A project that runs on Hermes never gets a Claude session, and a Hermes conversation is never resumed by Claude:
  // both open in Hermes instead (2026-11-07: a restore once ran `claude --resume <hermes id>` in a Hermes project)
  if (opts.kind === 'claude' && !IS_WIN) {
    const hsid = (/--resume\s+(local-[\w-]+)/.exec(opts.flags || '') || [])[1];
    if (hsid || orchestratorFor(cwd).orchestrator === 'hermes') {
      const r = await spawnHermes({ cwd, name: opts.title && !/starting/.test(opts.title) ? opts.title : undefined, resumeSid: hsid, cols: opts.cols, rows: opts.rows });
      if (r.ok) { console.log('claude refused in a Hermes project, opened Hermes:', cwd); return r; }
      return { id: null, err: r.err };
    }
  }
  if (opts.kind === 'claude') {
    let flags = (opts.flags || '').trim();
    const ollamaModel = opts.engine === 'ollama' && /^[\w.:/-]+$/.test(opts.ollamaModel || '') ? opts.ollamaModel : null;   // an open model instead of Claude (ollama-engine.js)
    // every Claude session started from Mesh runs with bypass-permissions + Remote Control
    // (not for subcommands like `attach <id>`, which take no session flags)
    if (!/^(attach|agents|logs|stop|rm|respawn)\b/.test(flags)) {
      if (!/--dangerously-skip-permissions|--permission-mode/.test(flags)) flags = '--dangerously-skip-permissions ' + flags;
      if (ollamaModel) flags = flags.replace(/(^|\s)(--remote-control|--rc|--model\s+\S+)(?=\s|$)/g, ' ');     // Remote Control needs a claude.ai login
      else if (!/--remote-control\b|(^|\s)--rc\b/.test(flags)) flags = '--remote-control ' + flags;
      flags = flags.trim();
      // per-session extra flags (local/session-refresh.json launchArgs, same list the refresh uses), e.g. no MCP servers
      // and its model (2026-12-24): a restore ("--resume <id>") added no --model, so the session came back on the model its
      // conversation used last, not the one set for it (launch-flags.js; nothing set = started exactly as before)
      if (!ollamaModel) try {
        const LF = require('./launch-flags'), nm = LF.nameIn(flags, opts.name || opts.title);
        const lf = refresher ? refresher.launchFor(nm) : LF.fromFile(path.join(__dirname, 'local', 'session-refresh.json'), nm, path.join(app.getPath('userData'), 'session-refresh.json'));
        // a restore of a session with no model set and no fallback: the model its conversation used last (a model picked by
        // hand inside the session survives the restart); with one set or a fallback in force, that one
        const rsid = (/--resume\s+([\w-]{8,})/.exec(flags) || [])[1];
        const model = rsid ? LF.restoreModel(lf, core.findTranscript(rsid)) : lf.model;
        if (rsid && model && !lf.model) console.log(`[restore] ${nm}: --model ${model} (the model its conversation used last; none set for it)`);
        flags = LF.sessionFlags(flags, { model, extra: lf.args });
      } catch { }
      // optional local hook (local/session-rules.js): extra launch flags for this session; absent or failing = no change
      if (!ollamaModel) try {
        const nm2 = (/(?:^|\s)(?:-n|--name|--remote-control)\s+'([^']+)'/.exec(flags) || [])[1] || opts.name || opts.title;
        const hx = String(require('./local/session-rules.js').launchArgs({ name: nm2, cwd }) || '').trim();
        if (hx && /^(--[\w-]+( '[^']*'| [\w.:/~=,@+-]+)?\s*)+$/.test(hx) && !flags.includes(hx)) flags += ' ' + hx;
      } catch { }
    }
    // exec so the claude pid == pty pid; -i loads the user's PATH (~/.local/bin) like Terminal does
    args = IS_WIN ? ['-NoLogo', '-Command', `& '${(winClaudeBin() || 'claude').replace(/'/g, "''")}' ${flags}`]   // PowerShell: run claude, the tab closes with it
      : ['-l', '-i', '-c', ollamaModel ? `exec ollama launch claude --model ${ollamaModel} -- ${flags}` : `exec claude ${flags}`];
    title = opts.title || 'claude';
  }
  if (opts.kind === 'hermes' && !IS_WIN) {                  // a full Hermes session in tmux (spawnHermes); a plain terminal only without tmux
    const r = await spawnHermes({ cwd, name: opts.name || opts.title, resumeSid: opts.resumeSid, cols: opts.cols, rows: opts.rows });
    if (r.ok) return r;
    args = ['-l', '-i', '-c', 'exec hermes chat --yolo --accept-hooks']; title = opts.title || 'Hermes Agent';
  }
  // Claude sessions live in tmux, so an app restart doesn't touch them; Mesh only reconnects
  if (opts.kind === 'claude' && !IS_WIN && panes.available()) {
    const p = await panes.spawnPane({ session: TMUX_SESSION, cwd, title, shell: sh, args, cols: opts.cols, rows: opts.rows, env: { COLORTERM: 'truecolor', TERM_PROGRAM: 'ClaudeMesh' } });
    if (p) return { id: p.id, pid: p.pid, title, cwd, pane: true };
  }
  const proc = pty.spawn(sh, args, {
    name: 'xterm-256color', cols: opts.cols || 120, rows: opts.rows || 32, cwd,
    env: { ...cleanEnv(), TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'ClaudeMesh' },
  });
  const entry = { proc, title, kind: opts.kind, cwd, buf: '', seq: 0 };
  ptys.set(id, entry);
  proc.onData(d => {
    const seq = ++entry.seq;                                     // lets a snapshot say how far it got (phone-server.js)
    if (entry.hold) entry.hold.push([d, seq]); else win && win.webContents.send('pty:data', id, d, seq);   // (held while the window reloads)
    entry.buf = (entry.buf + d).slice(-1500000);                 // backlog for a phone that opens this terminal later
    ptyBus.emit('data', id, d, seq);
  });
  proc.onExit(({ exitCode }) => {
    ptys.delete(id);
    win && win.webContents.send('pty:exit', id, exitCode);
    ptyBus.emit('exit', id);
  });
  return { id, pid: proc.pid, title, cwd };
});
ipcMain.on('pty:write', (_e, id, data) => {
  updater.noteInput(data);
  if (peerLink && peerLink.ownsTerm(id)) return void peerLink.termWrite(id, data).catch(() => { });   // a mirrored terminal of the peer
  if (panes.has(id)) return panes.write(id, data);                                                     // a tmux pane on this machine
  const p = ptys.get(id); if (p) p.proc.write(data);
});
// a clean copy of an in-app terminal's screen, serialized by the window's xterm (the raw backlog replays
// redraws made at other sizes and garbles); null if the window can't answer in time
const snapWaits = new Map(); let snapSeq = 0;
ipcMain.on('term:snap:reply', (_e, rq, data, seq) => { const w = snapWaits.get(rq); if (w) { snapWaits.delete(rq); w(data == null ? null : { screen: data, seq }); } });
function termSnapshot(id) {
  if (panes.has(id)) return Promise.resolve(panes.snapshot(id));   // tmux knows its pane's screen itself
  if (!win) return Promise.resolve(null);
  return new Promise(res => {
    const rq = ++snapSeq; snapWaits.set(rq, res); win.webContents.send('term:snap', rq, id);
    setTimeout(() => { if (snapWaits.delete(rq)) res(null); }, 1500);
  });
}
// Mirrors of the peer machine's in-app terminals: its /api/term SSE stream re-emitted as pty:data / pty:exit
const peerTerms = new Map();   // id (peer:…) -> upstream response
ipcMain.on('peerterm:open', async (_e, id) => {
  // the window asks again after a reload: drop the old link, so this window gets its own screen and stream
  const old = peerTerms.get(id); if (old) { peerTerms.delete(id); old.destroy(); }
  if (panes.has(id)) return openPaneView(id);
  if (!peerLink || (peerTerms.has(id) && !old)) return;
  peerTerms.set(id, null);
  // a failed connect must say so, or the window thinks it's attached and the tab stays frozen for good
  const failed = () => { peerTerms.delete(id); if (win) win.webContents.send('peerterm:closed', id); };
  let up;
  try { up = await peerLink.openTerm(id); } catch { return failed(); }
  if (!peerTerms.has(id)) return up.destroy();          // closed while connecting
  if (up.statusCode !== 200) { up.resume(); return failed(); }
  peerTerms.set(id, up);
  let buf = '';
  up.setEncoding('utf8');
  up.on('data', chunk => {
    buf += chunk; let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i); buf = buf.slice(i + 2);
      const ev = (block.match(/^event: (.*)$/m) || [])[1], dm = block.match(/^data: (.*)$/m);
      if (!ev || !dm || !win) continue;
      let d; try { d = JSON.parse(dm[1]); } catch { continue; }
      if (ev === 'data') win.webContents.send('pty:data', id, d);
      else if (ev === 'init' || ev === 'size') win.webContents.send('peerterm:' + ev, id, d);
      else if (ev === 'exit') win.webContents.send('pty:exit', id, 0);
    }
  });
  const gone = () => { if (peerTerms.get(id) === up) { peerTerms.delete(id); if (win) win.webContents.send('peerterm:closed', id); } };
  up.on('end', gone); up.on('error', gone); up.on('close', gone);
});
// this window's view of one of our own tmux panes: the same events a peer mirror gets, straight from ptyBus
function openPaneView(id) {
  if (peerTerms.has(id) || !win) return;
  let held = [];
  const on = (pid, d) => { if (pid === id && win) held ? held.push(d) : win.webContents.send('pty:data', id, d); };
  const sz = (pid, cols, rows) => { if (pid === id && win) win.webContents.send('peerterm:size', id, { cols, rows }); };
  const off = pid => { if (pid === id && win) win.webContents.send('pty:exit', id, 0); };
  ptyBus.on('data', on); ptyBus.on('resize', sz); ptyBus.on('exit', off);
  const view = { destroy() { ptyBus.off('data', on); ptyBus.off('resize', sz); ptyBus.off('exit', off); panes.close(id); } };
  peerTerms.set(id, view);
  panes.open(id).then(() => {
    const p = panes.proc(id); if (!p || !win || peerTerms.get(id) !== view) return;
    win.webContents.send('peerterm:init', id, { cols: p.proc.cols, rows: p.proc.rows, backlog: panes.snapshot(id) });
    for (const d of held) win.webContents.send('pty:data', id, d); held = null;
  });
}
ipcMain.on('peerterm:close', (_e, id) => { const up = peerTerms.get(id); peerTerms.delete(id); if (up) up.destroy(); });
ipcMain.on('pty:resize', (_e, id, c, r) => {
  const p = ptys.get(id);
  if (p && c > 0 && r > 0 && (c !== p.proc.cols || r !== p.proc.rows)) try { p.proc.resize(c, r); ptyBus.emit('resize', id, c, r); } catch { }
});
// Whichever machine is being used sets the size of a shared terminal (like tmux's "latest" window-size): the
// peer's mirror asks for its pane size, the pty is resized so Claude Code rewraps, and our window scales its copy
// to that size until it is used here again (then it fits itself and takes the size back).
function termResize(id, c, r) {
  if (panes.has(id)) {
    if (!(c >= 20 && c <= 500 && r >= 5 && r <= 200) || !panes.resize(id, c, r)) return { ok: false };
    ptyBus.emit('resize', id, c, r); return { ok: true };
  }
  const p = ptys.get(id);
  if (!p || !(c >= 20 && c <= 500 && r >= 5 && r <= 200)) return { ok: false };
  if (c !== p.proc.cols || r !== p.proc.rows) try { p.proc.resize(c, r); } catch { return { ok: false }; }
  ptyBus.emit('resize', id, c, r);   // also when unchanged: the asking mirror waits for this as confirmation
  if (win) win.webContents.send('pty:remoteSize', id, c, r);
  return { ok: true };
}
ipcMain.on('peerterm:resize', (_e, id, c, r) => { if (panes.has(id)) return void termResize(id, c, r); if (peerLink) peerLink.termResize(id, c, r).catch(() => { }); });
ipcMain.on('pty:kill', (_e, id) => { const p = ptys.get(id); if (p) try { p.proc.kill(); } catch { } });

// ---------------- control of sessions running in Terminal.app ----------------
function osa(lines) {
  if (process.platform !== 'darwin') return Promise.resolve({ ok: false, out: 'notfound', err: 'Terminal.app control is macOS only' });
  // with a time limit: a Terminal.app that does not answer (a dialog, a hang) held up every later message of that session for ever
  return new Promise(res => execFile('/usr/bin/osascript', lines.flatMap(l => ['-e', l]), { timeout: 30e3, killSignal: 'SIGKILL' },
    (err, so, se) => res({ ok: !err, out: (so || '').trim(), err: err && err.killed ? 'Terminal.app did not answer for 30 s: look there before you send it again' : (se || '').trim() })));
}
const asStr = s => '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';

// Sessions hosted in a tmux pane (a machine can keep its Claude sessions in tmux windows) have a tty but no
// Terminal.app tab: type into the pane with send-keys instead. Looked up by tty on every call (panes come and go).
const TMUX = ['/opt/homebrew/bin/tmux', '/usr/local/bin/tmux'].find(p => fs.existsSync(p)) || 'tmux';
// launched from the Dock there is no locale, and tmux then mangles tabs and non-ASCII text (Korean prompts) into '_'
const TMUX_ENV = { ...process.env, LANG: 'en_US.UTF-8', LC_CTYPE: 'en_US.UTF-8' };
function tmuxPaneForTty(tty) {
  if (!tty || IS_WIN) return null;
  try {
    for (const l of execFileSync(TMUX, ['list-panes', '-a', '-F', '#{pane_id}|#{pane_tty}'], { timeout: 5000, env: TMUX_ENV }).toString().split('\n')) {
      const [id, t] = l.split('|'); if (t === tty) return id;
    }
  } catch { }
  return null;
}
function tmuxKeys(pane, ...args) {
  try { execFileSync(TMUX, ['send-keys', '-t', pane, ...args], { timeout: 5000, env: TMUX_ENV }); return { ok: true, out: 'tmux' }; }
  catch (e) { return { ok: false, err: String(e.message || e) }; }
}
const paneAlive = pane => { try { return execFileSync(TMUX, ['display', '-p', '-t', pane, '#{pane_id}'], { timeout: 5000, env: TMUX_ENV }).toString().trim() === pane; } catch { return false; } };
// tmux copy mode (someone scrolled the pane in an attached terminal): typed keys are copy-mode commands there, so a
// message arrived cut or not at all, and Enter went to tmux (2026-12-24; pane_inject.py leaves it the same way)
function leaveCopyMode(pane) {
  try {
    if (execFileSync(TMUX, ['display', '-p', '-t', pane, '#{pane_in_mode}'], { timeout: 5000, env: TMUX_ENV }).toString().trim() !== '1') return false;
    execFileSync(TMUX, ['send-keys', '-t', pane, '-X', 'cancel'], { timeout: 5000, env: TMUX_ENV }); return true;
  } catch { return false; }
}
// External session by tty: tmux pane if it has one, else the Terminal.app tab (osascript 'notfound' when neither).
async function extSend(tty, text) {
  const clean = String(text).replace(/\r?\n/g, ' ');
  const pane = tmuxPaneForTty(tty);
  if (!pane) return osa(terminalTabScript(tty, [`do script ${asStr(clean)} in t`]));
  if (leaveCopyMode(pane)) await new Promise(r => setTimeout(r, 300));
  // a long or multi-line message goes in as ONE bracketed paste (2026-11-16): typed as keys, Claude Code dropped the
  // first ~1,100 characters of a 1,500-character relay, and line breaks were flattened. A tab or another control
  // character too: typed, a tab is a key (completion) and never reaches the text; and a leading '!' or '#', which typed
  // into an empty box switch Claude Code's mode ('!' runs the rest as a shell command) (2026-12-24)
  if (String(text).length > 300 || /[\x00-\x1f\x7f]/.test(text) || /^[!#]/.test(text)) return pasteThenEnter(pane, text);
  // '--': a message that starts with '-' ("- item", "-t ...") was read by tmux as its own options and never sent
  const r = tmuxKeys(pane, '-l', '--', clean);
  return r.ok ? submitWhenSettled(pane, text) : r;
}
// Enter only once the text sits in the box and has stopped changing (a long paste with pictures takes Claude Code a while:
// an Enter sent 0.6 s after one was lost and the message stayed in the box, so every Retry failed with "already has unsent
// text", 2026-11-30). Then the box must empty; if it doesn't, Enter again (at most twice more).
// A pane that closed on the way is not "sent" (2026-12-24: the box of a dead pane read as empty, so it said ok), except
// after /exit or /quit, which close it on purpose.
async function submitWhenSettled(pane, text) {
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const gone = () => /^\/(exit|quit)\s*$/.test(String(text || '')) ? { ok: true, out: 'tmux' } : { ok: false, err: 'its pane closed while sending: not delivered' };
  let last = null, same = 0;
  for (let i = 0; i < 40 && same < 2; i++) { await wait(150); const d = claudeDraft(pane); if (!d && i >= 5) break;   // no box text after ~1 s: a plain shell, or already gone
    if (d && d === last) same++; else same = 0; last = d; }
  for (let k = 0; k < 3; k++) {
    leaveCopyMode(pane);
    if (!tmuxKeys(pane, 'Enter').ok) return gone();
    for (let i = 0; i < 10; i++) { await wait(200); if (!claudeDraft(pane)) return paneAlive(pane) ? { ok: true, out: 'tmux' } : gone(); }
  }
  return { ok: false, err: 'pasted, but the session did not take it (it is still in its input box)' };
}
function pasteThenEnter(pane, text) {
  const buf = 'mesh-p' + process.pid + '-' + Date.now(), f = path.join(os.tmpdir(), buf + '.txt');
  try {
    fs.writeFileSync(f, String(text).replace(/\r\n?/g, '\n'));
    execFileSync(TMUX, ['load-buffer', '-b', buf, f], { timeout: 5000, env: TMUX_ENV });
    execFileSync(TMUX, ['paste-buffer', '-p', '-d', '-b', buf, '-t', pane], { timeout: 5000, env: TMUX_ENV });
  } catch (e) { return { ok: false, err: String(e.message || e) }; } finally { try { fs.unlinkSync(f); } catch { } }
  return submitWhenSettled(pane, text);                              // after the paste has landed, or it's part of it
}
function extInterrupt(tty) {
  const pane = tmuxPaneForTty(tty);
  return pane ? tmuxKeys(pane, 'Escape') : osa(terminalTabScript(tty, ['do script (ASCII character 27) in t']));
}
function extFocus(tty) {
  if (tmuxPaneForTty(tty)) return { ok: true, out: 'tmux' };          // nothing to bring forward for a tmux pane
  return osa(terminalTabScript(tty, ['set selected of t to true', 'set index of w to 1', 'activate']));
}

function terminalTabScript(tty, body) {
  return ['tell application "Terminal"',
    'repeat with w in windows', 'repeat with t in tabs of w',
    `if tty of t is ${asStr(tty)} then`, ...body, 'return "ok"', 'end if',
    'end repeat', 'end repeat', 'return "notfound"', 'end tell'];
}

// Typing into the external session: Terminal "do script" types the text then CR (= Enter).
const hermesByTty = tty => tty && ((lastSnap && lastSnap.sessions) || []).find(s => s.kind === 'hermes' && s.tty === tty && s.hermesPane);
const watchedTty = tty => tty && ((lastSnap && lastSnap.sessions) || []).some(s => s.watchOnly && s.tty === tty);
ipcMain.handle('ext:send', async (_e, tty, text) => { if (watchedTty(tty)) return { ok: false, err: 'view only' }; const h = hermesByTty(tty); if (h) return hermesSend(h.hermesPane, text);
  // a Claude session in a tmux pane: the same path as a send from the phone (2026-12-24: with a pick-one list on screen the
  // room typed the message into the list and its Enter picked the highlighted option, "Yes"), one sender at a time
  const s = ((lastSnap && lastSnap.sessions) || []).find(x => x.tty === tty && x.pane && !x.owner && !x.onPeer && x.kind !== 'bg' && x.kind !== 'hermes');
  if (s) return sendToSession(s.sid, text, { human: true });
  const pane = tmuxPaneForTty(tty); if (pane && paneChoice(pane)) return { ok: false, err: 'it is waiting for you to pick an option (shown in its room)' };
  if (pane && !(await clearDraftForYou(pane))) return { ok: false, err: "couldn't clear the text left in its input box" };
  return extSend(tty, text); });
ipcMain.handle('ext:interrupt', async (_e, tty) => { if (watchedTty(tty)) return { ok: false, err: 'view only' }; const h = hermesByTty(tty); return h ? interruptSession(h.sid) : extInterrupt(tty); });
ipcMain.handle('ext:focus', async (_e, tty) => extFocus(tty));

// Write to an in-app session (owned pty) by id
function ctlSend(ptyId, text, submit) {
  const p = ptys.get(ptyId); if (!p) return { ok: false };
  p.proc.write(String(text));
  if (submit) setTimeout(() => p.proc.write('\r'), 60);
  return { ok: true };
}
ipcMain.handle('ctl:send', (_e, ptyId, text, submit) => ctlSend(ptyId, text, submit));

// by session id (used by the phone): in-app → pty, Terminal.app → AppleScript
const liveSession = sid => lastSnap && lastSnap.sessions.find(s => s.sid === sid);
// Hermes' input box (prompt_toolkit): what's typed there and not sent yet. Its placeholder hint is italic (\e[3m), typed text isn't.
function hermesDraft(pane) {
  let out = ''; try { out = execFileSync(TMUX, ['capture-pane', '-p', '-e', '-t', pane], { timeout: 5000, env: TMUX_ENV }).toString(); } catch { return null; }
  const line = out.split('\n').reverse().find(l => l.includes('\u276f ')); if (line == null) return null;
  const after = line.slice(line.indexOf('\u276f ') + 2);
  if (/^(\x1b\[[\d;]*m)*\x1b\[3m/.test(after)) return '';                       // only the hint
  return after.replace(/\x1b\[[\d;]*m/g, '').trim();
}
// Text into a Hermes session: never into a half-typed message of yours (waits up to 2 minutes for the box to be empty),
// and Enter a moment after the text, or Hermes takes it as part of a paste.
async function hermesSend(pane, text) {
  for (let i = 0; i < 120; i++) { const d = hermesDraft(pane); if (!d) break; if (i === 119) return { ok: false, err: 'unsent text in its input box: not mixing into it' }; await new Promise(r => setTimeout(r, 1000)); }
  // as a bracketed paste, so a message with several lines arrives exactly as written (line breaks kept, nothing sent early)
  const buf = 'mesh-h' + process.pid, f = path.join(os.tmpdir(), buf + '.txt');
  let r; try {
    fs.writeFileSync(f, String(text).replace(/\r\n?/g, '\n'));
    execFileSync(TMUX, ['load-buffer', '-b', buf, f], { timeout: 5000, env: TMUX_ENV });
    execFileSync(TMUX, ['paste-buffer', '-p', '-d', '-b', buf, '-t', pane], { timeout: 5000, env: TMUX_ENV }); r = { ok: true };
  } catch (e) { r = { ok: false, err: String(e.message || e) }; } finally { try { fs.unlinkSync(f); } catch { } }
  if (!r.ok) return r;
  await new Promise(r2 => setTimeout(r2, 450)); tmuxKeys(pane, 'Enter');
  return { ok: true, out: 'tmux' };
}
// what is typed into a Claude Code session's input box in a tmux pane and not sent ('' = empty; its hint is dim)
// A choice the session is waiting on (2026-11-30): Claude Code's pick-one lists (a held message from another session, a
// permission question, a plan approval) mark the highlighted option with "❯" + a plain space, the same mark as the input
// box, so it read as typed text and every send failed with "its input box already has unsent text". While such a list is
// up the input box is gone. Returns { title, body, options: [label], at: highlighted index } or null.
function paneChoiceText(out) {
  const L = out.split('\n').map(l => l.replace(/\s+$/, ''));
  if (L.some(l => /^\s*\u276f\u00a0/.test(l))) return null;                        // the input box is showing (older mark): no list
  const rule = l => l != null && /^\s*[\u2500\u2501]{8,}/.test(l);
  // the input box ("❯" right under a full-width rule) is showing: no list. Past prompts higher up start with "❯" as well,
  // and once read as a list when the box below them was empty (2026-11-30)
  if (L.some((l, i) => i > 0 && rule(L[i - 1]) && /^\s*\u276f/.test(l))) return null;
  let k = -1; for (let i = L.length - 1; i >= 0; i--) if (/^\s*\u276f (?![\u25ef\u25cf\u25cb\u25c9])\S/.test(L[i])) { k = i; break; }
  if (k < 0) return null;
  const col = L[k].indexOf('\u276f'), isOpt = l => l.length > col + 2 && /^\s*$/.test(l.slice(0, col)) && (l[col] === '\u276f' || l[col] === ' ') && l[col + 1] === ' ' && /\S/.test(l[col + 2]);
  // an option's description (AskUserQuestion) sits under it, indented further: part of the list, not its end (2026-11-30)
  const isDesc = l => l.length > col + 3 && /^\s*$/.test(l.slice(0, col + 3)) && /\S/.test(l);
  const inList = l => isOpt(l) || isDesc(l);
  let a = k, b = k; while (a > 0 && inList(L[a - 1])) a--; while (b < L.length - 1 && inList(L[b + 1])) b++;
  while (a < k && !isOpt(L[a])) a++;
  // the input box (its "❯" has a plain space in newer Claude Code, 2026-11-30) sits between two full-width rules; a
  // pick-one list doesn't. A typed message of several lines in the box once showed as a question with its lines as options.
  if (rule(L[a - 1])) return null;   // a list always starts under its question, never right under a rule
  // a line continuing an option's text is indented further: keep only lines that start at the option column
  const opts = [], descs = []; let at = 0;
  for (let i = a; i <= b; i++) {
    if (!isOpt(L[i])) { if (opts.length) descs[opts.length - 1] = ((descs[opts.length - 1] || '') + ' ' + L[i].trim()).trim(); continue; }
    if (L[i][col] === '\u276f') at = opts.length; opts.push(L[i].slice(col + 2).replace(/^\d+\.\s+/, '').trim()); }
  // AskUserQuestion ends its list with "Type something." (free text): not a button
  while (opts.length && /^type something\.?$/i.test(opts[opts.length - 1]) && at < opts.length - 1) { opts.pop(); descs.length = Math.min(descs.length, opts.length); }
  if (opts.length < 2 || opts.length > 9) return null;
  const above = []; for (let i = a - 1; i >= 0 && above.length < 24; i--) { const t = L[i].replace(/^\s+/, '');
    if (/^[\u2500\u2501\u2550]{6,}$/.test(t)) { if (above.length) break; continue; }    // the list's solid top border: the start
    if (/^[\u254c\u2504\-. ]{6,}$/.test(t)) continue;                                    // dashed rules inside it
    if (/^\u2190 .*\u2192$/.test(t)) continue;                                           // AskUserQuestion's tab strip (← Q1 Q2 Submit →)
    above.unshift(t.replace(/^[\u2502|]\s?/, '')); }
  while (above.length && !above[0]) above.shift(); while (above.length && !above[above.length - 1]) above.pop();
  const title = above.length ? above.shift() : 'The session is asking';
  return { title: title.slice(0, 200), body: above.join('\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, 1600), options: opts.map(o => o.slice(0, 160)), descs: opts.map((o, i) => (descs[i] || '').slice(0, 300)), at };
}
function paneChoice(pane) {
  let out = ''; try { out = execFileSync(TMUX, ['capture-pane', '-p', '-t', pane], { timeout: 5000, env: TMUX_ENV }).toString(); } catch { return null; }
  return paneChoiceText(out);
}
// pick option i: move the highlight there with the arrow keys, then Enter; checks the list is still the same one
async function paneChoose(pane, i, label) {
  const c = paneChoice(pane); if (!c) return { ok: false, err: 'the question is gone' };
  if (!(i >= 0 && i < c.options.length) || (label && c.options[i] !== label)) return { ok: false, err: 'the options changed, look again' };
  const d = i - c.at; for (let n = 0; n < Math.abs(d); n++) { tmuxKeys(pane, d > 0 ? 'Down' : 'Up'); await new Promise(r => setTimeout(r, 60)); }
  await new Promise(r => setTimeout(r, 120));
  const c2 = paneChoice(pane); if (!c2 || c2.at !== i) return { ok: false, err: "couldn't move to that option" };
  tmuxKeys(pane, 'Enter'); return { ok: true };
}
function claudeDraft(pane) {
  let out = ''; try { out = execFileSync(TMUX, ['capture-pane', '-p', '-e', '-t', pane], { timeout: 5000, env: TMUX_ENV }).toString(); } catch { return ''; }
  if (paneChoiceText(out.replace(/\x1b\[[\d;]*m/g, ''))) return '';                // a pick-one list, not typed text
  // the prompt line is "❯" + a no-break space; a background agent list below the box also marks its selected row with
  // "❯ ◯ name…" (a plain space), which once read as typed text and blocked every relay to that session (2026-11-15)
  const lines = out.split('\n').reverse(), bare = l => l.replace(/\x1b\[[\d;]*m/g, '');
  const line = lines.find(l => /^\s*\u276f\u00a0/.test(bare(l))) || lines.find(l => l.includes('\u276f') && !/\u276f [\u25ef\u25cf\u25cb\u25c9]/.test(bare(l))); if (line == null) return '';
  const after = line.slice(line.indexOf('\u276f') + 1).replace(/^(\u00a0| )/, '');
  if (/^(\x1b\[[\d;]*m)*\x1b\[(2|3)m/.test(after)) return '';
  return after.replace(/\x1b\[[\d;]*m/g, '').trim();
}
// The prompt box is talking to a sub-agent: while you view one of a session's agents, Claude Code's box reads (dimmed)
// "Message @<agent>…", and whatever is typed goes to that agent, not the session. Returns the agent's name, or ''.
// (2026-11-21: a MacBook refresh typed its handoff request into "@general-purpose"; the reply never reached the session)
function paneAgent(pane) {
  let out = ''; try { out = execFileSync(TMUX, ['capture-pane', '-p', '-t', pane], { timeout: 5000, env: TMUX_ENV }).toString(); } catch { return ''; }
  for (const l of out.split('\n').reverse()) { const m = /^\s*\u276f[\u00a0 ]+Message @([^\s\u2026]+)/.exec(l); if (m) return m[1]; }
  return '';
}
// Leftovers of the 11-26 chat-room paste bug: ⌘V in a room went into the hidden terminal, leaving only picture tokens
// ("[Image #13]"), "Image pasted as <file>" and paths of Mesh's own paste folder in the session's input box. Such a box holds
// nothing a person typed, so a send clears it (Ctrl+U, which only deletes typed text) instead of refusing.
const PASTE_JUNK = /^(?:\s|\[Image #\d+\]|Image pasted as\s*\S*?\.(?:png|jpe?g|gif|webp|tiff)|\S*claude-mesh-paste\S*)+$/;
// A message you send from a room replaces whatever was left typed (not sent) in the terminal's input box (Kevin
// 2026-11-30: "swipe out the terminal's input text and send the KakaoTalk one"). Ctrl+U clears a line and Backspace joins the
// line above, from the bottom up; never Esc or Ctrl+C, which would stop a session that is working. The cleared text is logged.
async function clearDraftForYou(pane) {
  const d = claudeDraft(pane); if (!d) return true;
  console.log(`cleared the unsent text in ${pane}'s input box for your message: ${d.slice(0, 200)}`);
  for (let i = 0; i < 80 && claudeDraft(pane); i++) { tmuxKeys(pane, 'End'); tmuxKeys(pane, 'C-u'); tmuxKeys(pane, 'BSpace'); if (i % 4 === 3) await new Promise(r => setTimeout(r, 60)); }
  await new Promise(r => setTimeout(r, 150));
  return !claudeDraft(pane);
}
function clearPasteJunk(pane) {
  const d = claudeDraft(pane); if (!d || !PASTE_JUNK.test(d)) return false;
  for (let i = 0; i < 8 && claudeDraft(pane); i++) tmuxKeys(pane, 'C-u');
  console.log('cleared paste leftovers in ' + pane);
  return !claudeDraft(pane);
}
// One sender per input box at a time, across processes (2026-12-24, measured on a test socket: two senders that both found
// the box empty each pasted, and the session got ONE prompt made of both). The lock folder is shared with pane_inject.py,
// so Mesh and the scripts' wake lines take turns. A lock whose owner died, or older than 90 s, is broken.
const PANE_LOCKS = process.env.MESH_PANE_LOCK_DIR || path.join(os.homedir(), '.config', 'mesh', 'pane-locks');
const pidAlive = pid => { if (!(pid > 0)) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const sendKey = s => s.pane && !s.owner ? String(process.env.PANE_INJECT_TMUX_L || 'default').replace(/[^\w.-]/g, '_') + '_' + String(s.pane).replace(/^%/, '')
  : s.owner ? `mesh-${process.pid}-${s.owner}` : 'tty-' + String(s.tty || s.sid).replace(/[^\w.-]/g, '_');
async function paneLock(key, waitMs = 10000) {
  const p = path.join(PANE_LOCKS, key + '.lock'), t0 = Date.now();
  try { fs.mkdirSync(PANE_LOCKS, { recursive: true }); } catch { return true; }       // no lock folder: send as before
  for (;;) {
    try { fs.mkdirSync(p); fs.writeFileSync(path.join(p, 'owner'), `${process.pid} ${(Date.now() / 1000).toFixed(3)} mesh\n`); return p; }
    catch (e) {
      if (e.code !== 'EEXIST') return true;
      let stale = false;
      try { const [pid, at] = fs.readFileSync(path.join(p, 'owner'), 'utf8').trim().split(/\s+/); stale = !pidAlive(+pid) || Date.now() / 1000 - +at > 90; }
      catch { try { stale = Date.now() - fs.statSync(p).mtimeMs > 5000; } catch { } }
      if (stale) { const junk = `${p}.stale-${process.pid}-${Date.now()}`; try { fs.renameSync(p, junk); fs.rmSync(junk, { recursive: true, force: true }); } catch { } continue; }
    }
    if (Date.now() - t0 >= waitMs) return null;
    await new Promise(r => setTimeout(r, 100));
  }
}
const paneUnlock = p => { if (typeof p === 'string') try { fs.rmSync(p, { recursive: true, force: true }); } catch { } };
// The same text to the same session while it is still on its way is sent once; every caller gets that send's answer
// (a double tap on the phone, a Retry while the first try still ran). opts.id: a caller's own message id, remembered
// for a day, so a retry after a timeout can't send it twice.
const sendsInFlight = new Map(), sentIds = new Map(), sendChains = new Map();
let sentLogs = null;                                            // the same ids on disk, for a retry that comes after a restart of this app (sent-ids.js)
const sentLog = () => sentLogs || (sentLogs = require('./sent-ids')({ file: path.join(app.getPath('userData'), 'sent-ids.json'), transcript: sid => core.findTranscript(sid) }));
// opts.human: typed by you (the room on the other Mac, the phone: /api/send). Every other caller is automation, so the
// prompt is logged as automatic and the room shows it as a notice, not as your message (auto-prompts.js).
async function sendToSession(sid, text, opts = {}) {
  const s = liveSession(sid); if (!s) return { ok: false, err: 'session is not running' };
  const idKey = opts.id ? sid + '\0' + String(opts.id).slice(0, 200) : null, k = sid + '\0' + text;
  if (idKey && sentIds.has(idKey)) return sentIds.get(idKey).p;
  const cut = idKey ? sentLog().get(idKey) : null, was = { ok: true, out: 'tmux', again: true };      // known from before a restart: in, or cut off while it was typed
  if (cut && cut.in) return was;
  if (idKey && !cut) sentLog().begin(idKey, text);
  if (!opts.id && sendsInFlight.has(k)) return sendsInFlight.get(k);   // callers with their own id are deduped by that id: the same words under two ids are two messages
  if (!opts.human) require('./auto-prompts').log(text, opts.by || 'Mesh');
  // what you type arrives in the order you sent it (the lock alone is taken by polling: six quick sends came out 1, 6, 2, 3, 4, 5).
  // Automation does not queue here: it may wait two minutes for a half-typed message of yours, and nothing of yours waits behind it.
  const ck = opts.human ? sendKey(s) : null, prev = (ck && sendChains.get(ck)) || null, one = async () => cut && await sentLog().wentIn(sid, cut) ? was : sendOnce(prev ? liveSession(sid) || s : s, text, opts);
  const p = (prev ? prev.then(one) : one()).catch(e => ({ ok: false, err: String((e && e.message) || e) }));
  if (ck) { sendChains.set(ck, p); p.then(() => { if (sendChains.get(ck) === p) sendChains.delete(ck); }); }
  sendsInFlight.set(k, p); p.then(() => sendsInFlight.delete(k));
  if (idKey) { const e = { p, at: Date.now() }; sentIds.set(idKey, e); p.then(r => { if (!r || r.ok !== false) sentLog().done(idKey); else if (sentIds.get(idKey) === e) { sentIds.delete(idKey); sentLog().drop(idKey); } });      // refused: the same message may try again under its id
    for (const [i, v] of sentIds) if (Date.now() - v.at > 864e5 || sentIds.size > 500) sentIds.delete(i); else break; }
  return p;
}
// did the message with this id arrive? A phone page that was closed while it waited asks this when it opens again
async function sentState(sid, id) {
  const k = sid + '\0' + String(id).slice(0, 200), e = sentIds.get(k), r = e && await e.p; if (e) return { known: true, ok: !(r && r.ok === false) };
  const old = sentLog().get(k), is = !!old && await sentLog().wentIn(sid, old); return { known: is, ok: is };       // from before a restart; cut off and not in = not known: the words come back
}
async function sendOnce(s, text, opts) {
  if (s.watchOnly) return { ok: false, err: 'a watched script — view only' };
  if (s.kind === 'hermes' && s.hermesPane) return hermesSend(s.hermesPane, text);
  const tm = !!(s.pane && !s.owner), t0 = Date.now(), patience = opts.now ? 0 : 119000;
  const busyErr = () => ({ ok: false, err: opts.now ? 'its input box already has unsent text (open its terminal view and clear it)' : 'unsent text in its input box: not mixing into it' });
  for (;;) {
    // a Claude session in tmux: read-only checks first; nothing is typed or cleared before the lock is held
    if (tm) { const ag = paneAgent(s.pane); if (ag) return { ok: false, err: `its input box is on sub-agent @${ag}: switch it back to the main conversation first` }; }
    if (tm && paneChoice(s.pane)) return { ok: false, err: 'it is waiting for you to pick an option (shown in its room)' };
    // never mix into a half-typed message of yours (automation waits up to 2 minutes for the box to be empty)
    if (tm && !opts.human) for (let d; (d = claudeDraft(s.pane)) && !PASTE_JUNK.test(d);) { if (Date.now() - t0 >= patience) return busyErr(); await new Promise(r => setTimeout(r, 1000)); }
    const lk = await paneLock(sendKey(s));
    if (!lk) return { ok: false, err: 'another message is being typed into this session right now: not mixing into it' };
    try {
      // the session ended since the snapshot: its tty may already belong to a new pane (another session)
      if (s.pid && !pidAlive(s.pid)) return { ok: false, err: 'session is not running (it ended a moment ago)' };
      if (tm) {
        if (paneChoice(s.pane)) return { ok: false, err: 'it is waiting for you to pick an option (shown in its room)' };
        clearPasteJunk(s.pane);
        if (opts.human && !(await clearDraftForYou(s.pane))) return { ok: false, err: "couldn't clear the text left in its input box" };
        if (claudeDraft(s.pane)) { if (Date.now() - t0 >= patience) return busyErr(); await new Promise(r => setTimeout(r, 500)); continue; }   // typed meanwhile: wait again (unlocks)
      }
      if (s.owner) { const r = ctlSend(s.owner, text, true); await new Promise(r2 => setTimeout(r2, 150)); return r; }   // its Enter follows 60 ms later
      if (s.tty && s.kind !== 'bg') { const r = await extSend(s.tty, text); return r && r.out === 'notfound' ? { ...r, ok: false, err: 'its terminal was not found' } : r; }      // nowhere to type it: not sent
      return { ok: false, err: 'background session — view only' };
    } finally { paneUnlock(lk); }
  }
}
// the live session with this name that started last (during a refresh the old and the new generation share the name for a
// while, and the list is oldest first: a report once went to the generation being retired)
const newestOf = (list, pred) => (list || []).filter(pred).sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0)).pop();
async function interruptSession(sid) {
  const s = liveSession(sid); if (!s) return { ok: false };
  if (s.watchOnly) return { ok: false, err: 'a watched script — view only' };
  if (s.kind === 'hermes' && s.hermesPane) return hermesDraft(s.hermesPane) ? { ok: false, err: 'unsent text in its input box' } : tmuxKeys(s.hermesPane, 'C-c');   // one Ctrl+C on an empty box stops the turn (with a draft it would only clear the draft)
  if (s.owner) { const p = ptys.get(s.owner); if (p) p.proc.write('\x1b'); return { ok: true }; }
  if (s.tty) return extInterrupt(s.tty);
  return { ok: false };
}

ipcMain.handle('dlg:dir', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'], defaultPath: HOME });
  return r.canceled ? null : r.filePaths[0];
});
ipcMain.handle('notify', (_e, title, body) => { new Notification({ title, body, silent: false }).show(); });
ipcMain.handle('open:path', (_e, p) => shell.openPath(p));
// bubble colour chosen per session (renderer/organism.js ORB_PAL keys c1…c5); null = automatic (by model)
const COLORS_FILE = path.join(app.getPath('userData'), 'colors.json');
const SJ = require('./safe-json');
const loadMap = f => { const m = SJ.readMap(f); if (m && m.bad) { try { fs.appendFileSync(path.join(app.getPath('userData'), 'update.log'), `${new Date().toISOString()} WARN ${path.basename(f)} cannot be read (${m.bad}); kept as ${path.basename(f)}.unreadable\n`); } catch { } return {}; } return m || {}; };
let sessionColors = loadMap(COLORS_FILE);
const baseSid = sid => String(sid || '').replace(/^peer:/, '');
function paintSessions(list) { for (const s of list || []) { const c = sessionColors[baseSid(s.remoteSid || s.sid)]; if (c) s.color = c; } }
ipcMain.handle('color:set', (_e, sid, key) => {
  sid = baseSid(sid); if (!sid) return false;
  if (key && /^c[1-5]$/.test(key)) sessionColors[sid] = key; else delete sessionColors[sid];
  try { SJ.writeAtomic(COLORS_FILE, JSON.stringify(sessionColors)); } catch { }
  return true;
});
// session groups (sidebar headers + Doctor-Strange portals on the mesh, renderer/portal.js):
// { groups: { id: { name, collapsed } }, members: { baseSid: id } }; shared with the phone through the snapshot
const GROUPS_FILE = path.join(app.getPath('userData'), 'groups.json');
aliases.setFile(path.join(app.getPath('userData'), 'aliases.json'));   // optional: aliases added or dropped without a restart
let sessionGroups = { groups: {}, members: {} };
{ const g = loadMap(GROUPS_FILE); sessionGroups = { groups: SJ.isMap(g.groups) ? g.groups : {}, members: SJ.isMap(g.members) ? g.members : {} }; }
const saveGroups = () => { try { SJ.writeAtomic(GROUPS_FILE, JSON.stringify(sessionGroups)); } catch { } };
function groupSessions(snapshot) {
  require('./crew-view').annotate(snapshot);   // crew teammates per session (header chips)
  for (const s of snapshot.sessions || []) { const g = sessionGroups.members[baseSid(s.remoteSid || s.sid)]; if (g && sessionGroups.groups[g]) s.group = g; }
  snapshot.groups = sessionGroups.groups;
}
ipcMain.handle('group:set', (_e, sid, gid) => {             // gid null → ungroup; an emptied group disappears
  sid = baseSid(sid); if (!sid) return false;
  if (gid && sessionGroups.groups[gid]) sessionGroups.members[sid] = gid; else delete sessionGroups.members[sid];
  for (const id of Object.keys(sessionGroups.groups)) if (!Object.values(sessionGroups.members).includes(id)) delete sessionGroups.groups[id];
  saveGroups(); return true;
});
ipcMain.handle('group:create', (_e, name, sids) => {
  const id = 'g' + Date.now().toString(36);
  sessionGroups.groups[id] = { name: String(name || 'Group').slice(0, 40), collapsed: false, at: Date.now() };
  for (const sid of sids || []) sessionGroups.members[baseSid(sid)] = id;
  saveGroups(); return id;
});
ipcMain.handle('group:update', (_e, gid, patch) => {        // { name?, collapsed? }
  const g = sessionGroups.groups[gid]; if (!g) return false;
  if (typeof patch.name === 'string' && patch.name.trim()) g.name = patch.name.trim().slice(0, 40);
  if (typeof patch.collapsed === 'boolean') g.collapsed = patch.collapsed;
  saveGroups(); return true;
});
ipcMain.handle('group:delete', (_e, gid) => {
  delete sessionGroups.groups[gid];
  for (const [sid, g] of Object.entries(sessionGroups.members)) if (g === gid) delete sessionGroups.members[sid];
  saveGroups(); return true;
});
// Screen Sharing.app to the other Mac (its Tailscale address from peer.json)
// today's Google Calendar in the header ribbon (calendar.js; one-time read-only connect per Mac)
const calendar = require('./calendar')({ userData: app.getPath('userData'), openExternal: u => shell.openExternal(u), onChange: st => win && win.webContents.send('cal', st) });
app.whenReady().then(() => { calendar.start(); require('electron').powerMonitor.on('resume', () => calendar.wake()); });
ipcMain.handle('cal:get', () => calendar.get());
ipcMain.handle('cal:connect', () => { calendar.connect(); return true; });
ipcMain.handle('cal:refresh', () => calendar.refresh());
ipcMain.handle('cal:open', (_e, u) => /^https:\/\/(calendar\.google\.com|www\.google\.com\/calendar|meet\.google\.com|console\.(developers|cloud)\.google\.com)\//.test(String(u || '')) ? shell.openExternal(u) : false);
// Window menu → "Show" toggles for the header items and the panels (saved per Mac in <userData>/ui.json)
const UI_FILE = path.join(app.getPath('userData'), 'ui.json');
const UI_ITEMS = [
  ['brand', 'App name and logo'], ['models', 'Model usage chips'], ['cal', "Today's calendar"], ['counts', 'Session counts (working / idle / API errors)'],
  ['versions', 'Version warning'], ['left', 'Usage left (session / week)'], ['credits', 'Extra usage'], ['mem', 'Memory (this Mac / other Mac)'], ['viewSeg', 'Mesh / Split / Grid switch'],
  ['simple', 'Simple mode button'], ['sched', 'Schedules button'], ['vnc', 'Screen Share button'], ['phone', 'iPhone button'],
  ['bell', 'Notifications bell'], ['swvac', 'Switch: vacation pill'], ['swpill', 'Switch: ON/OFF button'], ['swcd', 'Switch: next-check countdown'], null, ['side', 'Sessions sidebar'], ['panel', 'Session details panel'], ['usage', 'Usage card under the star'],
];
// View menu → "Mesh" toggles for the mesh's features (same ui.json; renderer → viz.hideFx, checked by viz.off(key))
const MESH_ITEMS = [
  ['mStars', 'Starfield'], ['mFlames', "Star's flames"], ['mRing', 'Orbit ring & spin band'], ['mTrails', 'Orbit trails'],
  ['mLinks', 'Link strands to the star'], null, ['mLabels', 'Name tags'], ['mSparkles', 'Sparks inside bubbles'], ['mRoots', 'Session roots (loops, agents, skills)'],
  ['mNova', 'Finish flare'], null, ['mSigil', 'Group portal sigils'], ['mSparks', 'Group portal sparks'], ['mProbe', 'Probe droid'], ['mCuss', 'Probe swears (off = clean language)'], null, ['mBlackHole', 'Black hole'], ['mEndurance', 'Endurance station'],
];
const WINDOW_MESH = [['mOrbitLines', 'Orbit lines'], ['mLinks', 'Lines to the mother star'], ['mSpinBand', 'Orbit control disk'], ['mCine', 'Screen saver after 3 min idle']];
let uiHidden = loadMap(UI_FILE);
if (!('mCine' in uiHidden)) uiHidden.mCine = true;                               // screen saver: off unless ticked in View ▸ Mesh (2026-11-20 cleanup)
// Team use: features that need a team's own setup on this Mac appear only where it exists (local/ add-ons, below), and
// the header can carry the team's name (<userData>/team.json). An optional guide link comes from mesh.local.json guideUrl.
const FEATURES = {
  schedules: false,                                                                                         // turned on by a local add-on
  calendar: fs.existsSync(path.join(os.homedir(), '.config', 'gws_shim', 'token.json')),                    // Google app registration
};
const TEAM_FILE = path.join(app.getPath('userData'), 'team.json');
let team = loadMap(TEAM_FILE);
ipcMain.handle('features', () => FEATURES);
ipcMain.handle('team:get', () => team);
ipcMain.handle('team:set', (_e, name) => { team = { name: String(name || '').trim().slice(0, 40) }; try { SJ.writeAtomic(TEAM_FILE, JSON.stringify(team)); } catch { } return team; });
// Help ▸ Mesh Manual: every object (pictured by the app's own renderer) and how to use the app (renderer/manual.html)
let manualWin = null;
function openManual() {
  if (manualWin && !manualWin.isDestroyed()) return manualWin.focus();
  manualWin = new BrowserWindow({ width: 1180, height: 860, title: APP_NAME + ' Manual', backgroundColor: '#000000',
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } });
  manualWin.loadFile(path.join(__dirname, 'renderer', 'manual.html'));
  manualWin.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:\/\//.test(url)) shell.openExternal(url); return { action: 'deny' }; });
}
// Window ▸ Panels: the dock's panels (renderer/dock.js reports them; MCP screens come and go)
let dockPanels = [], dockKey = '';
ipcMain.on('dock:state', (_e, l) => { const k = JSON.stringify(l || []); if (k === dockKey) return; dockKey = k; dockPanels = Array.isArray(l) ? l : []; buildMenu(); });
function buildMenu() {
  const docked = dockPanels.length > 0;
  const dockCmd = c => win && win.webContents.send('dock:cmd', c);
  const panelItems = docked ? [{ label: 'Panels', enabled: false },
    ...dockPanels.filter(p => !p.group).map(p => ({ label: p.title, type: 'checkbox', checked: !!p.shown, click: () => dockCmd({ op: 'toggle', id: p.id }) })),
    // ONE Live entry: a single panel is a plain item; with pinned panels it becomes a submenu whose items name their session
    ...(lv => lv.length === 1 ? [{ label: 'Live', type: 'checkbox', checked: !!lv[0].shown, click: () => dockCmd({ op: 'toggle', id: lv[0].id }) }]
      : lv.length ? [{ label: 'Live', submenu: lv.map(p => ({ label: p.title, type: 'checkbox', checked: !!p.shown, click: () => dockCmd({ op: 'toggle', id: p.id }) })) }] : [])(dockPanels.filter(p => p.group === 'live')),
    { label: 'Reset Panel Layout', click: () => dockCmd({ op: 'reset' }) }, { type: 'separator' }] : [];
  const show = UI_ITEMS.filter(it => !(docked && it && (it[0] === 'side' || it[0] === 'panel'))).map(it => it ? { label: it[1], type: 'checkbox', checked: !uiHidden[it[0]], click: m => {
    uiHidden[it[0]] = !m.checked; try { SJ.writeAtomic(UI_FILE, JSON.stringify(uiHidden)); } catch { }
    win && win.webContents.send('ui:hidden', uiHidden);
  } } : { type: 'separator' });
  const meshShow = MESH_ITEMS.map(it => it ? { label: it[1], type: 'checkbox', checked: !uiHidden[it[0]], click: m => {
    uiHidden[it[0]] = !m.checked; try { SJ.writeAtomic(UI_FILE, JSON.stringify(uiHidden)); } catch { }
    win && win.webContents.send('ui:hidden', uiHidden); buildMenu();     // (Link strands also sits in the Window menu)
  } } : { type: 'separator' });
  meshShow.push({ type: 'separator' }, { label: 'Show all mesh features', click: () => { for (const it of MESH_ITEMS) if (it) delete uiHidden[it[0]]; try { SJ.writeAtomic(UI_FILE, JSON.stringify(uiHidden)); } catch { } win && win.webContents.send('ui:hidden', uiHidden); buildMenu(); } });
  { const N = String(MESH.chatThemeName || 'Chat');
    meshShow.push({ label: 'Theme', submenu: [['default', 'Default'], ['light', N + ' Light'], ['dark', N + ' Dark'], ['system', N + ' (Match System)']].map(([v, label]) => ({ label, type: 'radio', checked: chatThemeMode === v,
      click: () => { setThemeMode(v, null); } })) }); }
  show.push({ type: 'separator' }, { label: 'Show everything', click: () => { uiHidden = {}; try { SJ.writeAtomic(UI_FILE, '{}'); } catch { } win && win.webContents.send('ui:hidden', uiHidden); buildMenu(); } });
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: app.name, submenu: [{ role: 'about' }, { type: 'separator' }, { label: 'Set Team Name…', click: () => win && win.webContents.send('team:edit') }, { label: 'Session Refresh…', click: () => win && win.webContents.send('refresh:open') }, { type: 'separator' },
      { role: 'services' }, { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' },
      { label: `Restart ${app.name}`, accelerator: 'CmdOrCtrl+Alt+R', click: () => updater.restartNow() }, { role: 'quit' }] },
    { role: 'fileMenu' },
    // Undo goes through the page: in a terminal it is Claude Code's own undo (Ctrl+_), elsewhere the normal text undo;
    // a detached chat window has no terminal, so it gets the normal text undo directly
    { label: 'Edit', submenu: [{ label: 'Undo', accelerator: 'CmdOrCtrl+Z', click: (_m, w) => { if (w && w !== win && !w.isDestroyed()) w.webContents.undo(); else if (win) win.webContents.send('edit:undo'); } }, { role: 'redo' }, { type: 'separator' },
      { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'pasteAndMatchStyle' }, { role: 'delete' }, { role: 'selectAll' }] },
    { label: 'View', submenu: [{ role: 'reload' }, { role: 'forceReload' }, { role: 'toggleDevTools' }, { type: 'separator' },
      { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }, { type: 'separator' },
      { label: 'Mesh', enabled: false }, ...meshShow, { type: 'separator' },
      { label: 'Code Map (All Projects)', accelerator: 'CmdOrCtrl+Shift+M', click: () => openCodemapHub() }, { type: 'separator' },
      { label: 'Play Screen Saver (in 5 s)', accelerator: 'CmdOrCtrl+Shift+S', click: () => win && win.webContents.send('cine:play') },
      { label: 'Screen Saver Stories', submenu: [
        { label: 'Play All Stories (skip the intro)', click: () => win && win.webContents.send('cine:play', { stories: true }) }, { type: 'separator' },
        ...[['supernova', 'Supernova'], ['heist', 'The Heist'], ['endurance', 'Endurance Down'], ['hide', 'Hide and Seek'], ['race', 'Grand Prix']].map(([k, l]) => ({ label: l, click: () => win && win.webContents.send('cine:play', { stories: true, story: k }) }))] }] },
    // mesh lines and controls: Orbit lines = the main ring's hairline ellipses, each hand-placed session's orbit and the
    // coloured trails; Lines to the mother star = the strands (same switch as View ▸ Mesh ▸ Link strands); Orbit control
    // disk = the dashed spin band (the ring still spins when it's hidden)
    { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'zoom' }, { type: 'separator' }, ...panelItems, { label: 'Show', enabled: false }, ...show,
      { type: 'separator' }, ...WINDOW_MESH.map(([k, label]) => ({ label, type: 'checkbox', checked: !uiHidden[k], click: m => {
        uiHidden[k] = !m.checked; try { SJ.writeAtomic(UI_FILE, JSON.stringify(uiHidden)); } catch { }
        win && win.webContents.send('ui:hidden', uiHidden); buildMenu();
      } })),
      { label: 'Reset sizes & positions', click: () => win && win.webContents.send('mesh:resetLayout') },
      { type: 'separator' }, { label: 'Reopen last sessions without asking', type: 'checkbox', checked: !uiHidden.askRestore, click: m => {
        uiHidden.askRestore = !m.checked; try { SJ.writeAtomic(UI_FILE, JSON.stringify(uiHidden)); } catch { } } }, { type: 'separator' }, { role: 'front' }] },
    { role: 'help', submenu: [{ label: APP_NAME + ' Manual', accelerator: 'CmdOrCtrl+Shift+/', click: openManual }, { type: 'separator' },
      ...(MESH.guideUrl ? [{ label: APP_NAME + ' guide', click: () => shell.openExternal(MESH.guideUrl) }] : [])] },
  ]));
}
app.whenReady().then(buildMenu);

// ---------------- MCP screens (renderer/mcp-panels.js) ----------------
// What each MCP server is doing, from the live sessions' transcripts; plus a live view of the app window an MCP drives
// (Blender, Chrome …) through screen capture — needs macOS Screen Recording permission for this app.
const { createMcpActivity } = require('./mcp-activity');
const mcpAct = createMcpActivity({ findTranscript: sid => core.findTranscript(sid) });
ipcMain.handle('mcp:activity', () => mcpAct.activity(((lastSnap && lastSnap.sessions) || []).filter(s => !s.onPeer && s.sid).map(s => ({ sid: s.sid, name: s.name }))));
ipcMain.handle('mcp:image', (_e, id) => mcpAct.image(String(id || '')));
// ---------------- Live panel (renderer/live-panels.js): what a session's job is doing right now ----------------
const { createLiveJobs } = require('./live-job');
const liveJobs = createLiveJobs({ findTranscript: sid => core.findTranscript(sid), home: HOME });
// Chrome status / tabs / screenshots (live-chrome.js): file reads + DevTools; screenshots only when a Live panel asks
const liveChrome = require('./live-chrome').createLiveChrome({ home: HOME, cfg: require('./mesh-name').liveChrome || {}, ports: require('./mesh-name').chromePorts || [] });
// the context cap the session refresh uses for a session (local/session-refresh.json), shown in the Live header
function ctxCapOf(s) {
  let L = {}; try { L = JSON.parse(fs.readFileSync(path.join(__dirname, 'local', 'session-refresh.json'), 'utf8')); } catch { }
  const c = aliases.pick(L.ctxCapFor || {}, s.name) || L.ctxCap || 300e3; return Math.round(Math.min(c, s.ctxMax ? 0.6 * s.ctxMax : c));
}
async function liveJob(sid, opts) {
  const s = ((lastSnap && lastSnap.sessions) || []).find(x => x.sid === sid && !x.onPeer); if (!s) return null;
  const j = await liveJobs.job(s, opts || {});
  j.head = { name: s.name, health: s.health, model: s.model || '', ctx: s.ctx || 0, cap: ctxCapOf(s), sinceUse: s.sinceUse, cwd: (s.cwd || '').replace(HOME, '~'),
    expect: liveChrome.expectFor(s.name, s.cwd), uses: j.browser ? liveChrome.kindOfPort(j.browser.port) : null };
  return j;
}
const okPort = p => { p = +p; return p > 1024 && p < 65536 ? p : 0; };
// the logged-in Chromes run on one Mac (liveChrome.host); the other Mac and the phone ask that one
const chromeHost = ((require('./mesh-name').liveChrome || {}).host || '').toLowerCase();
const chromeHere = () => !chromeHost || os.hostname().split('.')[0].toLowerCase() === chromeHost;
const liveChromeApi = {
  status: () => chromeHere() || !peerLink ? liveChrome.status() : peerLink.forward('GET', '/api/live/chrome', undefined, { hop: '0' }).catch(() => null),
  tabs: () => chromeHere() || !peerLink ? liveChrome.tabs() : peerLink.forward('GET', '/api/live/tabs', undefined, { hop: '0' }).catch(() => []),
  shot: (port, id) => !okPort(port) ? null : chromeHere() || !peerLink ? liveChrome.shot(okPort(port), id ? String(id) : null)
    : peerLink.forward('GET', '/api/live/shot', undefined, { hop: '0', port: String(okPort(port)), target: String(id || '') }).catch(e => ({ err: e.message })),
};
ipcMain.handle('live:job', (_e, sid, opts) => liveJob(sid, opts));
ipcMain.handle('live:chrome', () => liveChromeApi.status());
ipcMain.handle('live:tabs', () => liveChromeApi.tabs());
ipcMain.handle('live:shot', (_e, port, targetId) => liveChromeApi.shot(port, targetId));
ipcMain.handle('live:doc', async (_e, d) => {
  if (!d || !d.id) return null;
  if (!localAddon || !localAddon.docPreview) return { kind: 'link', url: d.url };      // public build: just the link
  try { return await localAddon.docPreview(d); } catch (e) { return { kind: 'link', url: d.url, err: String(e.message || e) }; }
});

// ---------------- a session's project folder (Sessions button + the cargo pod on its bubble) ----------------
const { createFolders } = require('./project-folders');
const projFolders = createFolders({ findTranscript: sid => core.findTranscript(sid), home: HOME });
// Sub-sessions: an unnamed session or a script's run hangs under the named session that works in the same project
// (e.g. web-42 in ~/web → Shop Project, whose folders are ~/web + ~/api). Sessions tree it in Sessions. Worked out when
// the set of sessions changes and every 10 min (transcripts are read), then just applied to each snapshot.
let subParents = {}, subKey = '', subAt = 0;
// The sun (2026-11-19): the session that runs this app (by default the one named like the app; mesh.local.json
// "sunSession" overrides) sits in the middle of the mesh. Several sessions can carry that name; the real one is the
// current generation of its handoff lineage (<handoffs>/<name>/lineage.json), else the most recently used one. The
// others are shown as "<name> (duplicate)" with dupOf set. Returns a copy for the window / phone: the snapshot main
// works with (refresh, duplicate watch) keeps the real names.
const SUN_NAME = String(MESH.sunSession || APP_NAME).trim();
let sunLid = { at: 0, lid: null };
function markSun(snapshot) {
  const norm = x => String(x || '').trim().toLowerCase(), C = (snapshot.sessions || []).filter(s => norm(s.name) === norm(SUN_NAME) && s.kind !== 'hermes' && !s.headless && !s.spawnedBy);
  if (!C.length) return { ...snapshot, sun: null };
  if (Date.now() - sunLid.at > 60e3) { sunLid = { at: Date.now(), lid: null }; try { sunLid.lid = (require('./lineage').read(require('./session-refresh').paths.handoffs, SUN_NAME) || {}).lid || null; } catch { } }
  const ago = s => Math.min(...[s.sinceUse, s.sinceWrite].filter(v => typeof v === 'number' && v >= 0), 9e9);
  const own = sunLid.lid && C.filter(s => s.lineage === sunLid.lid);
  const pick = (own && own.length ? own : C).slice().sort((a, b) => (!!a.onPeer - !!b.onPeer) || ago(a) - ago(b))[0];
  const base = s => String(s.sid || '').replace(/^peer:/, '');
  return { ...snapshot, sun: pick.sid, sessions: snapshot.sessions.map(s => s === pick ? { ...s, sun: true }
    : C.includes(s) && base(s) !== base(pick) ? { ...s, name: s.name + ' (duplicate)', dupOf: pick.sid } : s) };
}

function linkSubSessions(snap) {
  const kid = s => s.auto || s.headless, key = snap.sessions.map(s => s.sid + (kid(s) ? '*' : '')).sort().join();
  if (key !== subKey || Date.now() - subAt > 10 * 60e3) {
    subKey = key; subAt = Date.now(); subParents = {};
    const kids = snap.sessions.filter(kid), mains = kids.length ? snap.sessions.filter(s => !kid(s)) : [];
    for (const k of kids) {
      const F = projFolders.allOf(k.sid, k.cwd)[0]; if (!F) continue;
      // the session that has worked there the most (a passing look from another session doesn't make it the parent)
      let best = null, most = 2;
      for (const s of mains) { const n = (s.cwd === F ? 1e6 : 0) + projFolders.hitsIn(s.sid, F); if (n > most) { best = s; most = n; } }
      if (best) subParents[k.sid] = best.sid;
    }
  }
  // a session another session actually started belongs to that one, whatever folder it runs in
  const here = new Set(snap.sessions.map(s => s.sid));
  for (const s of snap.sessions) { const p = s.spawnedBy && here.has(s.spawnedBy) ? s.spawnedBy : subParents[s.sid]; if (p) s.parent = p; }
}
// token usage (usage-main.js)
const USAGE_MACHINE = (() => { try { const l = readPeers(app.getPath('userData')).selfLabel; if (l) return l; } catch { } return os.hostname().split('.')[0]; })();
const usageBoard = require('./usage-main').createUsage({ userData: app.getPath('userData'), machine: USAGE_MACHINE,
  snapshot: () => lastSnap, limits: () => (core.usage() || {}).limits || null, limitsPending: () => !core.usage() && !core.usageTried(), peer: () => peerLink, mask: t => cards.mask(t), onAlert: a => { if (phone) phone.alert(a); },
  models: () => (refresher ? refresher.models() : {}) });
app.whenReady().then(() => usageBoard.start());
ipcMain.handle('usage:dash', () => usageBoard.dash());
ipcMain.handle('usage:session', (_e, list) => usageBoard.session(list));
ipcMain.handle('usage:manual', (_e, pct) => usageBoard.setManual(pct));
const localFolders = () => projFolders.folders(((lastSnap && lastSnap.sessions) || []).filter(s => !s.onPeer && s.sid).map(s => ({ sid: s.sid, cwd: s.cwd })));
const folderMirror = require('./folder-mirror');
// Engine switches are Kevin's: each one is written down with who made it (<userData>/engine-switches.jsonl)
const engineLogged = new Map(), engineSeen = new Map();
const engineExpect = new Map();         // sid -> the model Mesh just switched it to
function logEngine(sid, to, by) {
  engineLogged.set(sid, Date.now()); if (!/^inside the session/.test(by)) engineExpect.set(sid, to);
  const s = ((lastSnap && lastSnap.sessions) || []).find(x => x.sid === sid);
  fs.appendFile(path.join(app.getPath('userData'), 'engine-switches.jsonl'), JSON.stringify({ at: new Date().toISOString(), sid, name: s ? s.name : '', to, by }) + '\n', () => { });
}
ipcMain.on('engine:log', (_e, sid, to, by) => logEngine(sid, to, by));
// a model changed some other way, such as /model typed in the session, still gets a line
function watchEngines(snap) {
  for (const s of snap.sessions) {
    if (s.onPeer || !s.model) continue;
    const e = /^(claude-|<synthetic)/i.test(s.model) || /\b(opus|sonnet|haiku|fable)\b/i.test(s.model) ? 'claude' : s.model, was = engineSeen.get(s.sid);
    // a switch Mesh made shows up with the session's next reply, however late (Ollama names the model without its -cloud tag)
    const norm = m => String(m || '').replace(/[-:]cloud$/, ''), exp = engineExpect.get(s.sid);
    if (was && was !== e && exp && norm(exp) === norm(e)) engineExpect.delete(s.sid);
    else if (was && was !== e && norm(was) !== norm(e) && Date.now() - (engineLogged.get(s.sid) || 0) > 180e3) logEngine(s.sid, e, 'inside the session (/model or a script)');
    engineSeen.set(s.sid, e);
  }
}
ipcMain.handle('hermes:installed', () => require('./ollama-engine').hermesInstalled());
ipcMain.handle('ollama:status', (_e, onPeer) => onPeer && peerLink ? peerLink.forward('GET', '/api/ollama-status', undefined, undefined, 12000).catch(() => ({ installed: false })) : require('./ollama-engine').status());
let peerFolders = {};                                                        // sid → path relative to home, on the other Mac
ipcMain.handle('folders', async () => {
  const out = localFolders(); if (!peerLink) return out;
  if (peerLink.online()) { const r = await peerLink.forward('GET', '/api/folders').catch(() => null); if (r && r.folders) peerFolders = r.folders; }
  const who = peerLink.name() || peerLink.label();
  for (const [sid, rel] of Object.entries(peerFolders)) {
    const f = folderMirror.resolve(rel, who) || { path: '', label: rel.split('/').pop(), why: `on ${who}, not on this Mac yet`, pending: true };
    if (!out[sid]) out[sid] = f; out['peer:' + sid] = f;                     // (a session live on both Macs shows twice)
  }
  return out;
});
// ---------------- project cards (project-cards.js): how each session's project runs ----------------
const { createProjectCards } = require('./project-cards');
const cards = createProjectCards({ home: HOME, userData: app.getPath('userData'), findTranscript: sid => core.findTranscript(sid),
  allOf: (sid, cwd) => projFolders.allOf(refresher ? refresher.aliasOf(sid) : sid, cwd), claudeBin: () => core.resolveClaude(),
  onHermes: s => s.kind === 'hermes' || orchestratorFor(s.cwd).orchestrator === 'hermes' });
const localSessions = () => ((lastSnap && lastSnap.sessions) || []).filter(s => !s.onPeer && s.sid);
const CARD_ASK = 'Please write a short CLAUDE.md in this project folder (create it, or add to the one there) for whoever runs this project next: 1) what the project does in 2-3 lines, 2) its hard rules, 3) the checks it runs before publishing or running (say which are enforced by a script and which are only written down), 4) its schedule (launchd jobs / cron: what runs when). Keep it under 60 lines and never include keys, tokens or emails.';
ipcMain.handle('cards:summary', () => cards.summary(localSessions()));
ipcMain.handle('cards:get', (_e, sid, force) => { const s = localSessions().find(x => x.sid === sid); if (s) return cards.card(s, { force: !!force, waitMs: 1500 }).then(c => c && { ...c, refreshed: refresher && refresher.lastFor(s.name) });
  return peerLink && peerLink.owns(sid) ? peerLink.forward('GET', '/api/card', undefined, { sid, ...(force ? { force: '1' } : {}) }, 20000).catch(() => null) : null; });
ipcMain.handle('cards:open', (_e, p) => { const f = cards.safeFile(p); return f ? shell.openPath(f) : 'not a file in your home folder'; });
ipcMain.handle('cards:ask', (_e, sid) => sendToSession(sid, CARD_ASK));
// ---------------- Code map: an interactive knowledge graph of a session's project (codemap.js, Graphify) ----------------
const codemap = require('./codemap').createCodemap({
  home: HOME, env: () => cleanEnv(),
  projectOf: (sid, cwd) => { if (process.env.MESH_CODEMAP_PROJECT) return process.env.MESH_CODEMAP_PROJECT;   // QA
    const q = cmQaSessions().find(x => x.sid === sid); if (q) return q.project || null;
    const a = refresher ? refresher.aliasOf(sid) : sid; const f = projFolders.folders([{ sid: a, cwd: cwd || (liveSession(sid) || {}).cwd }])[a]; return f ? f.path : null; },
  onChange: (project, ev) => {
    for (const w of [...cmWins.values(), cmHub]) if (w && !w.isDestroyed()) w.webContents.send('codemap:changed');
    if (ev && ev.error && ev.error !== 'Cancelled' && Notification.isSupported()) new Notification({ title: 'Code map', body: `${path.basename(project)}: ${ev.error}`.slice(0, 200) }).show();
  },
});
const cmWins = new Map();       // sid -> viewer window
let cmHub = null;               // the all-projects window (codemap-hub.html; it opens each project's map in place)
// QA: MESH_CODEMAP_HUB_QA = a JSON file of [{ sid, name, project }] used as the sessions (a throwaway instance has none)
const cmQaSessions = () => { if (!process.env.MESH_CODEMAP_HUB_QA) return []; try { return JSON.parse(fs.readFileSync(process.env.MESH_CODEMAP_HUB_QA, 'utf8')) || []; } catch { return []; } };
const cmAllowed = new Set();    // files the viewer may show / open: only the graph and report Mesh itself reported
const cmCall = (sid, op) => {
  if (peerSess(sid)) return op === 'status' || op === 'html' ? peerLink.forward('GET', op === 'html' ? '/api/codemap/html' : '/api/codemap', undefined, { sid }, 60e3).catch(e => ({ ok: false, err: `${peerLink.label()}: ${e.message}` }))
    : peerLink.forward('POST', '/api/codemap', { sid, op }, undefined, 60e3).catch(e => ({ ok: false, err: `${peerLink.label()}: ${e.message}` }));
  const cwd = (liveSession(sid) || {}).cwd;
  return op === 'status' ? codemap.status(sid, cwd) : op === 'html' ? codemap.htmlOf(sid, cwd) : op === 'generate' ? codemap.generate(sid, cwd) : op === 'cancel' ? codemap.cancel(sid, cwd) : { ok: false };
};
const cmStatus = async (_e, sid) => {
  const st = await cmCall(sid, 'status');
  // the other Mac's map is copied here, so the viewer can load it (and "Open in browser" works on this Mac)
  if (st && st.ok && st.html && peerSess(sid)) {
    const local = path.join(codemap.OUT, '_from-peer', String(st.project || sid).replace(/[^\w.-]+/g, '_').slice(-120) + '.html');
    const stamp = (st.meta && st.meta.at) || 0, have = (() => { try { return fs.statSync(local).mtimeMs >= stamp; } catch { return false; } })();
    if (!have) { const h = await cmCall(sid, 'html'); if (h && h.ok) { fs.mkdirSync(path.dirname(local), { recursive: true }); fs.writeFileSync(local, h.html); } }
    st.html = fs.existsSync(local) ? local : null; st.report = null; st.remote = peerLink.label();
  }
  if (st && st.ok) for (const f of [st.html, st.report]) if (f) cmAllowed.add(f);
  return st;
};
const cmOk = p => !!p && (cmAllowed.has(p) || p.startsWith(codemap.OUT + path.sep));
ipcMain.handle('codemap:status', cmStatus);
ipcMain.handle('codemap:show', (e, file, top) => {
  const w = BrowserWindow.fromWebContents(e.sender); if (!w || !w.cmView) return;
  const a = w.cmView; if (top > 0) a.top = Math.round(top);
  const [cw, ch] = w.getContentSize(); a.view.setBounds({ x: 0, y: a.top, width: cw, height: Math.max(0, ch - a.top) });
  if (!cmOk(file) || !/\.html$/.test(file)) { a.view.setVisible(false); return; }
  a.view.setVisible(true);
  const key = file + '|' + (() => { try { return fs.statSync(file).mtimeMs; } catch { return 0; } })();
  if (a.file !== key) { a.file = key; a.view.webContents.loadFile(file); }
});
ipcMain.handle('codemap:generate', (_e, sid) => cmCall(sid, 'generate'));
ipcMain.handle('codemap:cancel', (_e, sid) => cmCall(sid, 'cancel'));
ipcMain.handle('codemap:reveal', (_e, p) => { if (cmOk(p)) shell.showItemInFolder(p); });
ipcMain.handle('codemap:browser', (_e, p) => { if (cmOk(p)) return /\.html$/.test(p) ? shell.openExternal(require('url').pathToFileURL(p).href) : shell.openPath(p); });
// open the viewer; a project without a map, or with commits newer than its map, is (re)built right away (seconds)
// a viewer window: the header page (codemap.html / codemap-hub.html) plus the graph itself in its own view below the
// header, with no preload and its own session, so its scripts (third-party, generated) can use storage and load their
// library normally but can't reach Mesh. The header page says what to show (codemap:show).
function cmWindow(title, page, query, extra = {}) {
  const w = new BrowserWindow({ width: 1280, height: 860, title, backgroundColor: extra.bg || '#0b0d14',
    webPreferences: { preload: path.join(__dirname, 'codemap-preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
  w.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  const { WebContentsView } = require('electron');
  const view = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, partition: 'codemap' } });
  view.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  view.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('file:')) { e.preventDefault(); if (/^https?:/.test(url)) shell.openExternal(url); } });
  // a window that follows Mesh's theme (the all-projects one) also sets the graph page's own Light / Dark
  view.webContents.on('did-finish-load', () => cmGraphTheme(w));
  view.setVisible(false); w.contentView.addChildView(view); w.cmView = { view, top: 64, file: null };
  const lay = () => { if (w.isDestroyed()) return; const [cw, ch] = w.getContentSize(); view.setBounds({ x: 0, y: w.cmView.top, width: cw, height: Math.max(0, ch - w.cmView.top) }); };
  w.on('resize', lay); lay();
  w.loadFile(path.join(__dirname, 'renderer', page), { query });
  return w;
}
const cmGraphTheme = w => { if (!w || w.isDestroyed() || !w.cmTheme) return;
  w.cmView.view.webContents.executeJavaScript(`(b => b && b.getAttribute('aria-pressed') !== 'true' && b.click())(document.querySelector('[data-theme-choice="${w.cmTheme}"]'))`).catch(() => { }); };
// open the viewer; a project without a map, or with commits newer than its map, is (re)built right away (seconds)
ipcMain.handle('codemap:open', async (_e, sid, name) => {
  const w0 = cmWins.get(sid); if (w0 && !w0.isDestroyed()) { w0.show(); w0.focus(); return { ok: true }; }
  const st = await cmStatus(null, sid);
  if (st && st.ok === false && !st.project) return st;
  if (st && st.ok && (!st.html || st.behind > 0) && !st.running && !st.queued) await cmCall(sid, 'generate');
  const w = cmWindow('Code map · ' + (name || ''), 'codemap.html', { sid, name: name || '' });
  cmWins.set(sid, w); w.on('closed', () => cmWins.delete(sid));
  return { ok: true };
});
// ---- Code map, all projects (codemap-hub.js): the rail's Code map icon and View ▸ Code map ----
const cmHubTheme = () => chatThemeMode === 'light' || (chatThemeMode === 'system' && !nativeTheme.shouldUseDarkColors) ? 'light' : 'dark';
function openCodemapHub() {
  if (cmHub && !cmHub.isDestroyed()) { if (cmHub.isMinimized()) cmHub.restore(); cmHub.show(); cmHub.focus(); return { ok: true }; }
  const t = cmHubTheme();
  cmHub = cmWindow('Code map · All projects', 'codemap-hub.html', { theme: t, kind: chatThemeMode === 'default' ? 'default' : 'chat' }, { bg: t === 'light' ? '#f5f6f8' : '#0b0d14' });
  cmHub.cmTheme = t; cmHub.on('closed', () => { cmHub = null; });
  return { ok: true };
}
function cmHubThemeChanged() {
  if (!cmHub || cmHub.isDestroyed()) return; const t = cmHubTheme(); cmHub.cmTheme = t;
  cmHub.webContents.send('codemap:theme', { theme: t, kind: chatThemeMode === 'default' ? 'default' : 'chat' }); cmGraphTheme(cmHub);
}
nativeTheme.on('updated', () => { if (chatThemeMode === 'system') cmHubThemeChanged(); });
ipcMain.handle('codemap:hubOpen', () => openCodemapHub());
ipcMain.handle('codemap:hubTheme', () => ({ theme: cmHubTheme(), kind: chatThemeMode === 'default' ? 'default' : 'chat' }));
// this Mac's half (its own sessions and maps); the window merges in the other Mac's half (GET /api/codemap-hub)
async function cmHubLocal(opts = {}) {
  const qa = cmQaSessions(), av = (lastSnap && lastSnap.avatars) || {};
  const list = qa.length ? qa : ((lastSnap && lastSnap.sessions) || []).filter(s => s.sid && !s.onPeer);
  const local = list.filter(s => !s.onPeer);
  const folders = qa.length ? {} : projFolders.folders(local.map(s => ({ sid: refresher ? refresher.aliasOf(s.sid) : s.sid, cwd: s.cwd })));
  const FAM = { opus: '#7d7bff', sonnet: '#2ef0a8', haiku: '#ffb347' };
  const sessions = list.map(s => {
    const a = refresher ? refresher.aliasOf(s.sid) : s.sid, pic = aliases.pick(av, s.name);
    const project = qa.length ? s.project || null : s.onPeer ? (s.cwd ? String(s.cwd).replace(/^~(?=\/|$)/, HOME) : null) : (folders[a] || {}).path || null;
    const st = collector.stats && collector.stats.get(s.sid);
    return { sid: s.sid, name: s.name || s.sid.slice(0, 8), project, peer: !!s.onPeer, pid: s.pid || 0, lineage: s.lineage || null, health: s.health || '',
      avatar: pic && pic.file && pic.v ? `meshav://img/${encodeURIComponent(pic.file)}?s=128&v=${pic.v}` : null, color: FAM[s.family] || null,
      relays: st && st.relays ? st.relays.filter(r => r.t > Date.now() - 864e5 && r.dir === 'out') : qa.length ? s.relays || [] : [] };
  });
  try { return { ok: true, ...(await require('./codemap-hub').build({ sessions, where: codemap.where, jobs: codemap.jobs, home: HOME, detail: !!opts.detail })) }; }
  catch (e) { return { ok: false, err: e.message }; }
}
ipcMain.handle('codemap:hub', async () => {
  const [mine, theirs] = await Promise.all([cmHubLocal(), peerLink && peerLink.online() && !cmQaSessions().length
    ? peerLink.forward('GET', '/api/codemap-hub', undefined, undefined, 15000).catch(() => null) : null]);
  if (!mine.ok) return mine;
  return { ...require('./codemap-hub').mergePeer(mine, theirs && theirs.ok ? theirs : null), peer: peerLink ? peerLink.label() : '', peerMissing: !!(peerLink && peerLink.online() && !(theirs && theirs.ok)) };
});
// the Detail view: the same, plus each project's sampled items and links (both Macs share one budget: trimDetail)
ipcMain.handle('codemap:hubDetail', async () => {
  const H = require('./codemap-hub');
  const [mine, theirs] = await Promise.all([cmHubLocal({ detail: true }), peerLink && peerLink.online() && !cmQaSessions().length
    ? peerLink.forward('GET', '/api/codemap-hub', undefined, { detail: '1' }, 30000).catch(() => null) : null]);
  if (!mine.ok) return mine;
  return { ...H.trimDetail(H.mergePeer(mine, theirs && theirs.ok ? theirs : null)), peer: peerLink ? peerLink.label() : '', peerMissing: !!(peerLink && peerLink.online() && !(theirs && theirs.ok)) };
});
ipcMain.handle('folder:open', (_e, p) => projFolders.safe(p) ? shell.openPath(p).then(err => ({ ok: !err, err })) : { ok: false, err: 'not a folder in your home folder' });
let mcpSources = new Map(), mcpPicked = null;
// which app owns each window (window names alone don't say: a Chrome window's name is just its page title).
// CGWindowListCopyWindowInfo through JavaScript for Automation; owner names need no permission.
function windowOwners() {
  return new Promise(res => {
    const js = "ObjC.import('CoreGraphics');var a=ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly|$.kCGWindowListExcludeDesktopElements,0));var o={};for(var i=0;i<a.count;i++){var w=a.objectAtIndex(i);o[ObjC.unwrap(w.objectForKey('kCGWindowNumber'))]=ObjC.unwrap(w.objectForKey('kCGWindowOwnerName'));}JSON.stringify(o)";
    require('child_process').execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', js], { timeout: 4000 }, (err, out) => { try { res(err ? {} : JSON.parse(out)); } catch { res({}); } });
  });
}
ipcMain.handle('mcp:sources', async (_e, ask) => {
  const status = process.platform === 'darwin' ? systemPreferences.getMediaAccessStatus('screen') : 'granted';
  if (status !== 'granted' && !ask) return { status, sources: [] };
  try {
    const [srcs, owners] = await Promise.all([desktopCapturer.getSources({ types: ['window', 'screen'], thumbnailSize: { width: 0, height: 0 }, fetchWindowIcons: false }), windowOwners()]);
    mcpSources = new Map(srcs.map(s => [s.id, s]));
    return { status: process.platform === 'darwin' ? systemPreferences.getMediaAccessStatus('screen') : 'granted',
      sources: srcs.map(s => { const n = (/^window:(\d+):/.exec(s.id) || [])[1]; return { id: s.id, name: s.name, owner: s.id.startsWith('screen:') ? 'Screen' : (owners[n] || '') }; }) };
  } catch (e) { return { status, sources: [], err: String(e.message || e) }; }
});
ipcMain.handle('mcp:pick', (_e, id) => { mcpPicked = mcpSources.get(String(id)) || null; return !!mcpPicked; });
ipcMain.handle('mcp:screenSettings', () => shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'));
app.whenReady().then(() => {
  // getDisplayMedia() in the window gets exactly the window the MCP panel picked — never a system picker
  session.defaultSession.setDisplayMediaRequestHandler((_req, cb) => { const s = mcpPicked; mcpPicked = null; s ? cb({ video: s }) : cb({}); });
});

// ---------------- first launch: install what Mesh needs if it's missing (Claude Code; on Windows also Git + VC++) ----------------
// Same scripts the installers run (installer/bootstrap*.{ps1,sh}, official sources only). Asked once per missing set.
const SETUP_DIR = app.isPackaged ? path.join(process.resourcesPath, 'installer') : path.join(__dirname, 'installer');
function setupCheck() {
  return new Promise(res => {
    const done = (err, so) => res(String(so || '').trim().split(/\r?\n/).pop() || (err ? 'error' : 'ok'));
    if (IS_WIN) execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(SETUP_DIR, 'bootstrap.ps1'), '-CheckOnly'], { timeout: 30000, windowsHide: true }, done);
    else if (process.platform === 'darwin') execFile('/bin/bash', [path.join(SETUP_DIR, 'bootstrap-mac.sh'), '--check'], { timeout: 30000 }, done);
    else res('ok');
  });
}
function runSetup() {
  if (IS_WIN) {
    const ps = `$env:APP_NAME = '${APP_NAME.replace(/'/g, "''")}'; & '${path.join(SETUP_DIR, 'bootstrap.ps1').replace(/'/g, "''")}'; Read-Host '  Press Enter to close this window'`;
    // detached on Windows = its own new console window, so the user sees each step
    require('child_process').spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], { detached: true, stdio: 'ignore' }).unref();
  } else {
    osa(['tell application "Terminal"', `do script ${asStr("APP_NAME='" + APP_NAME.replace(/'/g, "'\\''") + "' bash '" + path.join(SETUP_DIR, 'bootstrap-mac.sh').replace(/'/g, "'\\''") + "'")}`, 'activate', 'end tell']);
  }
}
app.whenReady().then(async () => {
  if (process.env.MESH_SKIP_SETUP) return;
  const r = await setupCheck();
  if (!/^missing:/.test(r)) return;
  const names = { claude: 'Claude Code (official installer from claude.ai)', git: 'Git for Windows (git-scm.com)', vc: 'Microsoft Visual C++ runtime' };
  const list = r.slice(8).split(',').map(x => '• ' + (names[x.trim()] || x.trim())).join('\n');
  const skipF = path.join(app.getPath('userData'), 'setup-skipped.txt');
  try { if (fs.readFileSync(skipF, 'utf8') === r) return; } catch { }
  const box = o => win ? dialog.showMessageBox(win, o) : dialog.showMessageBox(o);
  const { response } = await box({
    type: 'info', title: APP_NAME, message: APP_NAME + ' needs a few programs',
    detail: `These will be downloaded from their official sources and installed. You can watch the install in a new window.\n\n${list}\n\nWhen it's done, open ${APP_NAME} again.`,
    buttons: ['Install now', 'Later'], defaultId: 0, cancelId: 1,
  });
  if (response === 0) runSetup(); else try { fs.writeFileSync(skipF, r); } catch { }
});
ipcMain.handle('ui:hidden', () => uiHidden);
// hide / show one header item from its right-click menu (same ui.json as View ▸ Show, so it survives updates and restarts)
ipcMain.handle('ui:setHidden', (_e, key, hide) => {
  if (!UI_ITEMS.some(it => it && it[0] === key)) return uiHidden;
  if (hide) uiHidden[key] = true; else delete uiHidden[key];
  try { SJ.writeAtomic(UI_FILE, JSON.stringify(uiHidden)); } catch { }
  win && win.webContents.send('ui:hidden', uiHidden); buildMenu(); return uiHidden;
});
ipcMain.handle('vnc:open', (_e, host) => /^[\w.-]+$/.test(String(host || '')) ? shell.openExternal('vnc://' + host) : false);
ipcMain.handle('home', () => HOME);

// ---------------- shared with the server program (core.js): commands, history, details, agents, usage ----------------
// Plan usage: the same request Claude Code's /usage makes, with the login Claude Code keeps in the keychain.
// The token is read per request and never stored or logged.
function keychainToken() {
  if (process.platform !== 'darwin') return Promise.resolve(linuxToken());   // Windows/Linux Claude Code keeps it in ~/.claude/.credentials.json
  return new Promise(res => execFile('/usr/bin/security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], { timeout: 10000 }, (err, so) => {
    try { res(err ? null : JSON.parse(so).claudeAiOauth.accessToken); } catch { res(null); }
  }));
}
const core = createCore({ userData: app.getPath('userData'), getToken: keychainToken });
const { commandsFor, sessionDetails, renameTranscript, convertToAgent, refreshAgents, refreshUsage } = core;
// Hermes conversations live in ~/.hermes/state.db, not in ~/.claude/projects: list the interactive ones too, so a
// Hermes session that was closed (/exit) can be found and reopened from "All sessions" (resume → spawnHermes).
// A conversation Hermes moved into a child session when it compacted is listed once, as its newest part.
async function hermesHistory() {
  if (!fs.existsSync(path.join(process.env.HERMES_HOME || path.join(HOME, '.hermes'), 'state.db'))) return [];
  const rows = await require('./hermes-sessions').sql(`select id,title,cwd,started_at,last_activity_at,message_count from sessions s
    where source in ('local','cli') and message_count>0 and not exists (select 1 from sessions c where c.parent_session_id=s.id)`) || [];
  return rows.map(r => ({ sid: r.id, file: null, kind: 'hermes', entry: 'hermes', mtime: Math.round((r.last_activity_at || r.started_at) * 1000), size: 0,
    msgs: r.message_count, cwd: r.cwd || HOME, title: r.title || 'Hermes', aiTitle: '', first: '', last: '', branch: '' }));
}
const scanHistory = async () => {
  const [claude, herm] = await Promise.all([core.listHistory(), hermesHistory().catch(() => [])]);
  return [...claude, ...herm].sort((a, b) => b.mtime - a.mtime);
};
ipcMain.handle('cmds:list', (_e, cwd) => commandsFor(cwd));
ipcMain.handle('probe:match', (_e, ask, sessions) => core.probeMatch(ask, sessions));   // the probe's "find me …" (probe.js)
// the Endurance's hangar (renderer/hangar.js): every skill / slash command / connector Claude Code can use here.
// Skills: ~/.claude/skills/*/SKILL.md, plugin skills (~/.claude/plugins/cache/<market>/<plugin>/<ver>/skills/*), commands
// (~/.claude/commands/*.md). Connectors: `claude mcp list` (MCP servers + claude.ai connectors), cached 10 min.
let hangarMcp = { at: 0, list: [] };
const frontMatter = f => {                                  // name / description, incl. folded (>-, |) multi-line values
  try {
    const t = fs.readFileSync(f, 'utf8').slice(0, 6000), m = t.match(/^---\r?\n([\s\S]*?)\r?\n---/); if (!m) return {};
    const L = m[1].split(/\r?\n/), o = {};
    for (let i = 0; i < L.length; i++) {
      const k = L[i].match(/^(name|description):\s*(.*)$/); if (!k) continue;
      let v = k[2].trim();
      if (/^[>|][-+]?$/.test(v) || v === '') { const parts = []; while (i + 1 < L.length && /^\s+\S/.test(L[i + 1])) parts.push(L[++i].trim()); v = parts.join(' '); }
      o[k[1]] = v.replace(/^["']|["']$/g, '');
    }
    return o;
  } catch { return {}; }
};
ipcMain.handle('hangar:list', async () => {
  const H = os.homedir(), skills = [], seen = new Set();
  const add = (name, desc, src, file, plugin) => { if (!name || seen.has(name)) return; seen.add(name); let lines = 0, mtime = 0; try { const st = fs.statSync(file); mtime = st.mtimeMs; lines = fs.readFileSync(file, 'utf8').split('\n').length; } catch { } skills.push({ name, desc: String(desc || '').slice(0, 400), src, lines, mtime, file, plugin }); };
  const dirs = d => { try { return fs.readdirSync(d, { withFileTypes: true }).filter(e => e.isDirectory() || e.isSymbolicLink()).map(e => e.name); } catch { return []; } };
  for (const n of dirs(path.join(H, '.claude', 'skills'))) { const fm = frontMatter(path.join(H, '.claude', 'skills', n, 'SKILL.md')); if (fm.name || fs.existsSync(path.join(H, '.claude', 'skills', n, 'SKILL.md'))) add(fm.name || n, fm.description, 'skill', path.join(H, '.claude', 'skills', n, 'SKILL.md')); }
  try { for (const f of fs.readdirSync(path.join(H, '.claude', 'commands'))) if (f.endsWith('.md')) { const fm = frontMatter(path.join(H, '.claude', 'commands', f)); add(f.slice(0, -3), fm.description, 'command', path.join(H, '.claude', 'commands', f)); } } catch { }
  const cache = path.join(H, '.claude', 'plugins', 'cache');
  for (const mk of dirs(cache)) for (const pl of dirs(path.join(cache, mk))) {
    const vers = dirs(path.join(cache, mk, pl)).sort(); const v = vers[vers.length - 1]; if (!v) continue;
    for (const sk of dirs(path.join(cache, mk, pl, v, 'skills'))) { const fm = frontMatter(path.join(cache, mk, pl, v, 'skills', sk, 'SKILL.md')); add(`${pl}:${fm.name || sk}`, fm.description, 'plugin', path.join(cache, mk, pl, v, 'skills', sk, 'SKILL.md'), `${pl}@${mk}`); }
  }
  skills.sort((a, b) => a.name.localeCompare(b.name));
  if (Date.now() - hangarMcp.at > 600000 || hangarMcp.stale) {
    hangarMcp.stale = false;
    hangarMcp.at = Date.now();
    hangarMcp.p = new Promise(res => execFile('/bin/zsh', ['-lc', 'claude mcp list'], { timeout: 60000, maxBuffer: 1 << 20 }, (err, out) => {
      const list = [];
      for (const l of String(out || '').split('\n')) { const m = l.match(/^(.+?):\s.*\s-\s(✔|✗|⚠|!)\s*(.*)$/); if (m) list.push({ name: m[1].trim(), ok: m[2] === '✔', status: m[3].trim() }); }
      hangarMcp.err = err ? String(err.killed ? 'timed out' : err.message).split('\n')[0].slice(0, 160) : null;
      if (list.length) hangarMcp.list = list; if (err || !list.length) hangarMcp.at = 0; res();
    }));
  }
  if (!hangarMcp.list.length && hangarMcp.p) await hangarMcp.p;
  return { skills, connectors: hangarMcp.list, connectorsErr: hangarMcp.err || null };
});
// remove / undo / discover / install for the hangar (hangar-main.js)
require('./hangar-main')({ ipcMain, shell, frontMatterText: t => { const p = path.join(os.tmpdir(), 'mesh-fm-' + process.pid + '.md'); fs.writeFileSync(p, t); const o = frontMatter(p); try { fs.unlinkSync(p); } catch { } return o; }, mcpStale: () => { hangarMcp.stale = true; } });
// adopt a session Mesh can't reach (2026-11-01: e.g. one inside an orphaned tmux server, or a Terminal tab that's
// gone): stop it (SIGTERM, SIGKILL after 10 s — Claude Code saves as it goes) and resume it in an in-app terminal.
// Only a Claude process whose ~/.claude/sessions/<pid>.json says it IS that session.
ipcMain.handle('session:adopt', async (_e, { pid, sid, cwd, name }) => {
  pid = +pid; sid = String(sid || '');
  let own = false; try { own = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', 'sessions', pid + '.json'), 'utf8')).sessionId === sid; } catch { }
  if (!own || !/^[0-9a-f-]{36}$/.test(sid)) return { ok: false, err: 'not that session' };
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  try { process.kill(pid, 'SIGTERM'); } catch { }
  for (let i = 0; i < 50 && alive(); i++) await new Promise(r => setTimeout(r, 200));
  if (alive()) { try { process.kill(pid, 'SIGKILL'); } catch { } await new Promise(r => setTimeout(r, 500)); }
  if (!win) return { ok: false, err: 'no window' };
  win.webContents.send('handoff:start', { sid, cwd: cwd || os.homedir(), name: String(name || '') });
  return { ok: true };
});
// screen lock → Simple mode (2026-10-29, Kevin: he works the mini from his phone over Screen Sharing when it's locked):
// lock → the renderer turns Simple on (if it wasn't); unlock → it turns it back off, unless a Screen Sharing / VNC client
// is connected (screensharingd running) — then it stays Simple until that client disconnects (checked every 20 s)
// (macOS hides root's sockets from netstat / lsof here, but screensharingd only runs while a viewer is connected)
const vncConnected = () => new Promise(res => execFile('/usr/bin/pgrep', ['-x', 'screensharingd'], { timeout: 5000 }, e => res(!e)));
let lockWatch = null;
app.whenReady().then(() => {
  const send = (k, v) => win && !win.isDestroyed() && win.webContents.send('screen:lock', { [k]: v });
  powerMonitor.on('lock-screen', () => { clearInterval(lockWatch); lockWatch = null; send('locked', true); });
  powerMonitor.on('unlock-screen', async () => {
    clearInterval(lockWatch); lockWatch = null;
    if (!(await vncConnected())) return send('locked', false);
    send('remote', true);                                                      // unlocked from a Screen Sharing client: stay Simple
    lockWatch = setInterval(async () => { if (!(await vncConnected())) { clearInterval(lockWatch); lockWatch = null; send('locked', false); } }, 20000);
  });
});
ipcMain.handle('sys:idle', () => { try { return powerMonitor.getSystemIdleTime(); } catch { return 0; } });   // seconds since any input on this Mac (the screen saver, cine.js)
// nobody at this Mac for 10 min and no Screen Sharing viewer → the window counts as unseen: the mesh, terminal redraws and
// CSS animations stop until the next input (2026-11-21: the MacBook, idle 5 h with the display on, drew ~19 % CPU).
// Checked every 15 s while someone is there, every 2 s while away so the first touch wakes it quickly.
const IDLE_AWAY = +process.env.MESH_IDLE_AWAY || 600;
let idleAway = false;
app.whenReady().then(() => {
  const tick = async () => {
    try {
      let idle = 0; try { idle = powerMonitor.getSystemIdleTime(); } catch {}
      const away = idle >= IDLE_AWAY && !(await vncConnected());
      if (away !== idleAway) {
        idleAway = away;
        if (win && !win.isDestroyed() && win.isVisible() && !win.isMinimized()) win.webContents.send('win:visible', !away);
      }
    } finally { setTimeout(tick, idleAway ? 2000 : 15000); }
  };
  setTimeout(tick, 15000);
});
// the history list shows both machines: our transcripts, plus the peer's that haven't been synced here yet
// (tagged with its name; resuming one starts it over there, where its transcript is)
let peerHist = [];
// an old copy of a session that was handed off twice (All sessions keeps the current one + one "replaced"): its transcript
// goes to the Trash. Only a transcript of this machine, never a running session.
const TRASH_MIN_AGE = 7 * 864e5;
function trashBlocker(sid, f) {
  const ud = app.getPath('userData'), read = n => { try { return fs.readFileSync(path.join(ud, n), 'utf8'); } catch { return ''; } };
  try { if (Date.now() - fs.statSync(f).mtimeMs < TRASH_MIN_AGE) return 'active in the last 7 days'; } catch { return 'no transcript'; }
  try { if (require('child_process').execFileSync('/bin/ps', ['-axww', '-o', 'command'], { encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL' }).includes(sid)) return 'running'; }
  catch { return 'could not check running sessions'; }
  if (read('last-sessions.json').includes(sid) || read('running.json').includes(sid)) return 'in the restore list';
  if (read('trash-keep.json').includes(sid)) return 'on the keep list';
  return null;
}
ipcMain.handle('hist:trash', async (_e, sid) => {
  if (((lastSnap && lastSnap.sessions) || []).some(s => s.sid === sid)) return { ok: false, err: 'running' };
  const f = core.findTranscript(sid), root = path.join(HOME, '.claude', 'projects') + path.sep;
  if (!f || !f.startsWith(root) || !f.endsWith('.jsonl')) return { ok: false, err: 'no transcript' };
  // Rule (2026-11-10): the cleanup only moves a transcript that is older than 7 days AND whose session is confirmed ended.
  // The snapshot alone missed live sessions (a resumed session shows under another id), so running sessions' transcripts
  // were trashed. Refused when: written in the last 7 days (also covers a copy the other Mac is still writing), named by
  // any running process (claude --resume <id>), in Mesh's restore list, or on the keep list (trash-keep.json).
  const why = trashBlocker(sid, f); if (why) return { ok: false, err: why };
  try {
    await shell.trashItem(f);
    const dir = f.slice(0, -6); if (fs.existsSync(dir)) await shell.trashItem(dir).catch(() => { });   // its sub-agent transcripts
    fs.appendFileSync(path.join(app.getPath('userData'), 'trashed-sessions.jsonl'), JSON.stringify({ at: new Date().toISOString(), sid, file: f }) + '\n');
    return { ok: true };
  } catch (e) { return { ok: false, err: e.message }; }
});
ipcMain.handle('hist:list', async () => {
  const local = await scanHistory();
  if (!peerLink || !peerLink.online()) return local;
  const got = await peerLink.forward('GET', '/api/history').catch(() => null);
  if (Array.isArray(got)) peerHist = got;                                    // one failed call doesn't drop its rows from the list
  const theirs = peerHist;
  const mine = new Set(local.map(h => h.sid)), label = peerLink.label();
  const extra = theirs.filter(h => h && h.sid && !mine.has(h.sid)).map(h => ({ ...h, file: null, onPeer: true, hostLabel: label }));
  return [...local, ...extra].sort((a, b) => b.mtime - a.mtime);
});
ipcMain.handle('peer:resume', (_e, sid, opts) => isView(sid) ? { ok: false, err: 'view-only machine: no Resume here' } : peerLink ? peerLink.forward('POST', '/api/resume', { sid, ...(opts || {}) }).catch(e => ({ ok: false, err: String(e.message || e) })) : { ok: false, err: 'no peer' });
ipcMain.handle('hist:rename', async (_e, sid, name) => {
  const s = liveSession(sid);
  if (s && s.watchOnly) return { ok: false, err: 'a watched script keeps the name set in mesh.local.json' };
  if (s && s.kind === 'hermes' && s.hermesPane) return hermesSend(s.hermesPane, '/title ' + String(name || '').replace(/[\r\n]/g, ' ').slice(0, 120));   // Hermes keeps the title in its own state.db
  return renameTranscript(sid, name);
});
ipcMain.handle('sess:details', (_e, sid) => !liveSession(sid) && peerLink && peerLink.owns(sid)
  ? peerLink.forward('GET', '/api/details', undefined, { sid }).catch(e => ({ ok: false, err: String(e.message || e) })) : sessionDetails(sid));
// a session running on the peer machine: send / interrupt go through its phone server
// files pasted or dropped into a mirror of the peer's terminal: copy them over, hand back the peer's paths
// (a path on this machine means nothing to a session running on the other one). Folders/huge files keep their path.
ipcMain.handle('peer:upload', async (_e, paths) => {
  const out = []; let err = null;
  for (const f of paths || []) {
    try {
      const st = fs.statSync(f);
      if (!peerLink || !st.isFile() || st.size > 25e6) { out.push(f); continue; }
      const r = await peerLink.upload(path.basename(f), fs.readFileSync(f).toString('base64'));
      if (r && r.path) out.push(r.path); else { err = 'not supported there — update/restart ' + APP_NAME + ' on ' + peerLink.label(); break; }
    } catch (e) { err = String(e.message || e); break; }
  }
  return err ? { err } : { paths: out };
});
ipcMain.handle('peer:send', (_e, sid, text) => isView(sid) ? (viewPeers ? viewPeers.send(sid, text) : { ok: false, err: 'not ready' }) : peerLink ? peerLink.forward('POST', '/api/send', { sid, text, now: true }, undefined, 150000).catch(e => ({ ok: false, err: String(e.message || e) })) : { ok: false, err: 'no peer' });
ipcMain.handle('peer:interrupt', (_e, sid) => isView(sid) ? (viewPeers ? viewPeers.interrupt(sid) : { ok: false, err: 'not ready' }) : peerLink ? peerLink.forward('POST', '/api/interrupt', { sid }).catch(e => ({ ok: false, err: String(e.message || e) })) : { ok: false, err: 'no peer' });
// stop a running session (one outside the app — in-app terminals are closed by the renderer)
ipcMain.handle('session:stop', async (_e, pid) => {
  pid = +pid; if (!pid || pid === process.pid) return { ok: false, err: 'bad pid' };
  if (!(lastSnap && lastSnap.sessions.some(s => s.pid === pid))) return { ok: false, err: 'not a session on this machine' };   // never a peer's pid
  if (lastSnap.sessions.some(s => s.pid === pid && s.watchOnly)) return { ok: false, err: 'a watched script — Mesh never stops it' };
  try { process.kill(pid, 'SIGTERM'); } catch (e) { return { ok: e.code === 'ESRCH', err: e.message }; }
  for (let i = 0; i < 30; i++) { await new Promise(r => setTimeout(r, 100)); try { process.kill(pid, 0); } catch { return { ok: true }; } }
  try { process.kill(pid, 'SIGKILL'); } catch { } return { ok: true };
});

// ---------------- optional add-ons for this machine (local/, gitignored) ----------------
// A team can drop extra main-process features into local/main.js (e.g. a scheduled-jobs view of its own servers);
// it gets { ipcMain, app, execFile, fs, path, HOME } and may return { features: { … } }. Nothing here when absent.
let localAddon = null;
try { localAddon = require('./local/main.js')({ ipcMain, app, execFile, fs, path, HOME }); } catch (e) { if (e.code !== 'MODULE_NOT_FOUND') console.warn('[local add-on]', e.message); }
if (localAddon && localAddon.features) Object.assign(FEATURES, localAddon.features);
// its window side: local/renderer/*.js and *.css load after the app (renderer/local-addons.js); none when absent
ipcMain.handle('local:addons', () => { try { return fs.readdirSync(path.join(__dirname, 'local', 'renderer')).filter(f => /^[\w.-]+\.(js|css)$/.test(f)).sort(); } catch { return []; } });

// ---------------- background agents (`claude agents`, `claude --bg`) — core.js ----------------
ipcMain.handle('agent:convert', (_e, sid, cwd, task) => convertToAgent(sid, cwd, task));
ipcMain.handle('agent:stop', async (_e, id) => { const r = await core.claudeCli(['stop', id]); refreshAgents(true); return r; });
ipcMain.handle('agent:logs', (_e, id) => core.claudeCli(['logs', id]));
ipcMain.handle('agents:list', () => refreshAgents(true));

if (process.env.MESH_DEBUG) ipcMain.handle('debug:shot', async (_e, f) => { const img = await win.webContents.capturePage(); fs.writeFileSync(f, img.toPNG()); return true; });

// ---------------- clipboard: files copied in Finder, images (screenshots), text ----------------
const PASTE_DIR = path.join(os.tmpdir(), 'claude-mesh-paste');
const unxml = v => v.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
// Electron 44 clipboard is async (W3C-style ClipboardItem). Finder copies expose
// NSFilenamesPboardType (all files) and text/uri-list; screenshots expose image/png.
ipcMain.on('clip:write', (_e, text) => { if (typeof text === 'string' && text.length <= 5e6) clipboard.writeText(text); });
ipcMain.handle('clip:read', async () => {
  let items = [];
  try { items = await clipboard.read(); } catch { }
  for (const it of items) {
    const t = it.types;
    const fnames = t.find(x => x.includes('NSFilenamesPboardType'));
    if (fnames) {
      const xml = await (await it.getType(fnames)).text();
      const paths = [...xml.matchAll(/<string>([^<]+)<\/string>/g)].map(m => unxml(m[1]));
      if (paths.length) return { kind: 'files', paths };
    }
    if (t.includes('text/uri-list')) {
      const list = (await (await it.getType('text/uri-list')).text()).split(/\r?\n/).filter(u => u.startsWith('file://'));
      if (list.length) return { kind: 'files', paths: list.map(u => decodeURIComponent(new URL(u).pathname)) };
    }
    // copied text often carries a rendered picture of itself too (Sheets, Slides, Chat, Notes): text wins,
    // only a clipboard with no text (screenshots, "Copy Image") pastes as an image
    if (t.includes('text/plain') && (await (await it.getType('text/plain')).text()).trim()) break;
    const imgType = t.find(x => /^image\/(png|jpeg|gif|webp|tiff)$/.test(x));
    if (imgType) {
      const buf = Buffer.from(await (await it.getType(imgType)).arrayBuffer());
      fs.mkdirSync(PASTE_DIR, { recursive: true });
      const f = path.join(PASTE_DIR, `pasted-${new Date().toISOString().replace(/[:.]/g, '-')}.${imgType.split('/')[1].replace('jpeg', 'jpg')}`);
      fs.writeFileSync(f, buf);
      return { kind: 'files', paths: [f], image: true };
    }
  }
  let text = ''; try { text = await clipboard.readText(); } catch { }
  return { kind: 'text', text };
});

// ---------------- plan usage limits (what /usage shows) — core.js ----------------
ipcMain.handle('usage:refresh', () => refreshUsage(true));

// ---------------- phone access (phone-server.js) ----------------
let peerLink = null, viewPeers = null, handoff = null, switches = null, display = null;
const isView = sid => typeof sid === 'string' && sid.startsWith(VIEW_PREFIX);
// the session panel / right-click menu: "Move to <other Mac>" — run here if it runs here, else by the other Mac
ipcMain.handle('handoff:move', async (_e, sid) => {
  if (isView(sid)) return { ok: false, err: 'view-only machine: sessions there cannot be moved' };
  if (!handoff) return { ok: false, err: 'not ready' };
  const local = lastSnap && lastSnap.sessions.find(s => s.sid === sid && !s.onPeer);
  if (!local && peerLink.owns(sid)) return peerLink.forward('POST', '/api/handoff/move', { sid }, undefined, 15 * 60e3).catch(e => ({ ok: false, err: e.message }));
  return handoff.move(sid);
});
function initPhone() {
  peerLink = createPeer({ userData: app.getPath('userData'), selfKind: 'mac' }); peerLink.start();
  viewPeers = createViewPeers({ userData: app.getPath('userData') }); viewPeers.start();
  switches = require('./switches').createSwitches({ peer: () => peerLink, machine: USAGE_MACHINE });
  display = require('./display').createDisplay({ peer: () => peerLink, cfg: require('./mesh-name').display });   // server display on/off (display.js)   // mode switches (switches.js)
  if (!process.env.MESH_QA) folderMirror.createMirror({ machine: USAGE_MACHINE, peer: () => peerLink, folders: localFolders, enabled: !!require('./mesh-name').folderMirror }).start();
  // moving a session to the other Mac (handoff.js): this side stops / sends, the other side receives / starts it in-app
  handoff = createHandoff({
    peer: peerLink, liveSession: sid => (lastSnap && lastSnap.sessions.find(s => s.sid === sid && !s.onPeer)) || null,
    findTranscript: sid => core.findTranscript(sid), histEntry: sid => core.histEntry(sid), ptys,
    startHere: (sid, cwd, name) => win && win.webContents.send('handoff:start', { sid, cwd, name }),
    progress: p => win && win.webContents.send('handoff:progress', p),
  });
  phone = createPhoneServer({
    live: { job: (sid, o) => liveJob(sid, o), status: () => liveChromeApi.status(), tabs: () => liveChromeApi.tabs(), shot: (p, id) => liveChromeApi.shot(p, id),
      local: { status: () => liveChrome.status(), tabs: () => liveChrome.tabs(), shot: (p, id) => okPort(p) ? liveChrome.shot(okPort(p), id || null) : null } },
    root: __dirname, userData: app.getPath('userData'), ptys: { get: id => ptys.get(id) || panes.proc(id) }, ptyBus, peer: peerLink, viewPeers, termSnapshot, termResize,
    termOpen: id => panes.has(id) ? panes.open(id) : null, termClose: id => { if (panes.has(id)) panes.close(id); },
    getSnap: () => lastSnap && markSun(lastSnap),
    procs: () => ({                                                     // which window/view each helper process serves
      metrics: app.getAppMetrics().map(m => ({ pid: m.pid, type: m.type, name: m.name || m.serviceName || '', created: m.creationTime, cpu: +(m.cpu.percentCPUUsage || 0).toFixed(1), kb: m.memory.workingSetSize })),
      contents: require('electron').webContents.getAllWebContents().map(w => ({ id: w.id, pid: w.getOSProcessId(), type: w.getType(), url: String(w.getURL()).slice(0, 160), destroyed: w.isDestroyed(), hostWin: (BrowserWindow.fromWebContents(w) || {}).id || null })),
    }),
    avatars,
    getHistory: () => scanHistory(),
    codemapHub: opts => cmHubLocal(opts),
    codemap: { status: sid => cmCall(sid, 'status'), html: sid => cmCall(sid, 'html'), op: (sid, op) => ['generate', 'cancel'].includes(op) ? cmCall(sid, op) : { ok: false } },
    details: sid => sessionDetails(sid),
    stamps: sid => stampsFor(core.findTranscript(sid)),
    chat: (sid, n) => require('./crew-view').merge(sid, require('./transcript-chat').chatFor(core.findTranscript(sid), n)),
    choice: sid => choiceOf(sid), choose: (sid, i, label) => chooseIn(sid, i, label),
    chatMedia: (sid, key, full) => require('./transcript-chat').mediaFor(core.findTranscript(sid), key, full),
    // add-ons for this machine (local/main.js may return phone: { '<channel>': fn(body) }): /api/local/<channel> on the phone
    local: (ch, b) => { const f = localAddon && localAddon.phone && localAddon.phone[ch]; return typeof f === 'function' ? f(b || {}) : null; },
    chatPoster: (sid, p) => require('./transcript-chat').posterFor(core.findTranscript(sid), p),
    chatFile: (sid, p) => require('./transcript-chat').sentVideo(core.findTranscript(sid), p),
    usage: usageBoard,
    folders: () => { const o = {}; for (const [sid, f] of Object.entries(localFolders())) { const r = folderMirror.relOf(f.path); if (r) o[sid] = r; } return o; },
    folderHere: rel => folderMirror.here(rel),
    cards: { summary: () => cards.summary(localSessions()), get: (sid, force) => { const s = localSessions().find(x => x.sid === sid); return s ? cards.card(s, { force: !!force, waitMs: 1500 }).then(c => c && { ...c, refreshed: refresher && refresher.lastFor(s.name) }) : null; }, ask: sid => sendToSession(sid, CARD_ASK) },   // times beside prompts/replies in the phone terminal
    commandsFor,
    sendToSession, sentState, interruptSession,
    logEngine, noteInput: (d, src) => updater.noteInput(d, src), hotRoot: () => updater.hotRoot(), resumeOnMac: (sid, opts) => { if (!win) return { ok: false }; win.webContents.send('phone:resume', sid, opts); return { ok: true }; },
    handoff,
    orchestrator: { get: cwd => orchestratorFor(fromTildeP(cwd)), set: (cwd, o) => setOrchestrator(fromTildeP(cwd), o) },
    hermesNew: o => spawnHermes(o || {}),
    switches: { get: hop => switches.get(hop), set: (id, on, from, hop) => switches.set(id, on, from, hop), setInterval: (id, sec, from, hop) => switches.setInterval(id, sec, from, hop), setSchedule: (id, sc, from, hop) => switches.setSchedule(id, sc, from, hop), setVacation: (id, v, from, hop) => switches.setVacation(id, v, from, hop) },
    display: { get: hop => display ? display.get(hop) : { ok: false, err: 'not ready' }, set: (on, force, hop, from) => display ? display.set(on, force, hop, from) : { ok: false, err: 'not ready' } },
    refresh: { get: () => refresher.settings(), set: p => refresher.set(p || {}), now: (sid, o) => refresher.now(sid, o), rehearse: sid => refresher.rehearse(sid), inventory: () => refresher.inventory(), unpark: n => refresher.unpark(n) },
    // a session moved here from the other Mac: open it in a fresh in-app terminal (not a select of its mirror)
    handoffStart: b => { if (!win) return { ok: false, err: APP_NAME + ' window is not open' }; win.webContents.send('handoff:start', { sid: String(b.sid || ''), cwd: handoff.fromTilde(String(b.cwd || '~')), name: String(b.name || '') }); return { ok: true }; },
    rename: async (sid, name) => {
      name = String(name || '').replace(/[\x00-\x1f\x7f]+/g, ' ').trim();   // one line: a line break would type the rest as a prompt
      const s = liveSession(sid);
      if (s && s.kind === 'hermes') { const r = await sendToSession(sid, '/title ' + name); return r && r.ok !== false ? { ok: true } : { ok: false, err: 'Hermes session did not take the name' }; }
      if (s && (s.owner || (s.tty && s.kind !== 'bg'))) { const r = await sendToSession(sid, '/rename ' + name); if (r && r.ok !== false && r.out !== 'notfound') return { ok: true }; }
      return renameTranscript(sid, name);
    },
    convert: async (sid, task) => {
      const s = liveSession(sid), h = core.histEntry(sid);
      if (s && s.owner) { const p = ptys.get(s.owner); if (p) try { p.proc.kill(); } catch { } await new Promise(r => setTimeout(r, 1500)); }
      return convertToAgent(sid, (s && s.cwd) || (h && h.cwd) || HOME, task);
    },
  });
}
ipcMain.handle('phone:status', () => phone.status());
// when each prompt / reply in a session was made (renderer/term-stamps.js time column)
const { stampsFor } = require('./transcript-stamps');
ipcMain.handle('stamps', (_e, sid) => isView(String(sid || '')) ? [] : stampsFor(core.findTranscript(String(sid || ''))));
// the chat theme (renderer/chat-theme.js): a session's last messages from its transcript; one on the other Mac goes there
const { chatFor } = require('./transcript-chat');
ipcMain.handle('chat:get', (_e, sid, n) => { sid = String(sid || ''); if (isView(sid)) return null;   // view-only machine: no transcripts
  const s = liveSession(sid); return peerLink && ((s && s.onPeer) || (!s && peerLink.owns(sid)))
  ? peerLink.forward('GET', '/api/chat', undefined, { sid, n: String(+n || 150) }).catch(() => null) : require('./crew-view').merge(sid, chatFor(core.findTranscript(sid), n)); });
// a choice the session is waiting on (paneChoice), and picking one; a session on the other Mac goes there
const choiceOf = sid => { const s = liveSession(sid); return s && s.pane && !s.owner ? paneChoice(s.pane) : null; };
const chooseIn = (sid, i, label) => { const s = liveSession(sid); return s && s.pane && !s.owner ? paneChoose(s.pane, +i, label) : { ok: false, err: 'not a terminal session' }; };
const onPeerSid = sid => { const s = liveSession(sid); return peerLink && ((s && s.onPeer) || (!s && peerLink.owns(sid))); };
ipcMain.handle('chat:choice', (_e, sid) => { sid = String(sid || ''); if (isView(sid)) return null;
  return onPeerSid(sid) ? peerLink.forward('GET', '/api/choice', undefined, { sid }).catch(() => null) : choiceOf(sid); });
ipcMain.handle('chat:choose', (_e, sid, i, label) => { sid = String(sid || ''); if (isView(sid)) return { ok: false, err: 'view only' };
  return onPeerSid(sid) ? peerLink.forward('POST', '/api/choose', { sid, i, label }).catch(e => ({ ok: false, err: e.message })) : chooseIn(sid, i, label); });
// its pictures (2026-11-26): a picture named by one of its chat items, scaled down (transcript-chat.js mediaFor); the
// other Mac's through its /api/chat-media. chat:thumb = a picture you are about to send (local files only, never the API)
// and chat:reveal shows an attached file in Finder.
const chatMedia = require('./transcript-chat');
ipcMain.handle('chat:media', (_e, sid, key, full) => { sid = String(sid || ''); if (isView(sid)) return null;
  const s = liveSession(sid); return peerLink && ((s && s.onPeer) || (!s && peerLink.owns(sid)))
  ? peerLink.forward('GET', '/api/chat-media', undefined, { sid, key: String(key || ''), ...(full ? { full: '1' } : {}) }, 20000).catch(() => null) : chatMedia.mediaFor(core.findTranscript(sid), key, full); });
ipcMain.handle('chat:thumb', (_e, p) => chatMedia.fileImage(p, false));
// a video the session sent (SendUserFile): its first frame for the card, and a click plays it in the Mac's player; only
// a video that one of this session's chat items names (2026-12-01)
ipcMain.handle('chat:poster', (_e, sid, p) => { sid = String(sid || ''); if (isView(sid)) return null;
  return onPeerSid(sid) ? peerLink.forward('GET', '/api/chat-poster', undefined, { sid, p: String(p || '') }, 20000).catch(() => null) : chatMedia.posterFor(core.findTranscript(sid), p); });
// a video on the other Mac (2026-12-01): copied here once (a cache in the temp folder, by session, name and size), then played
const peerVidDir = () => { const d = path.join(app.getPath('temp'), 'mesh-peer-videos'); fs.mkdirSync(d, { recursive: true }); return d; };
const peerVidGets = new Map();
ipcMain.handle('chat:play', async (_e, sid, p, size) => { sid = String(sid || ''); p = String(p || ''); if (isView(sid) || !p) return false;
  if (onPeerSid(sid)) {
    const dest = path.join(peerVidDir(), require('crypto').createHash('sha1').update(sid + '|' + p).digest('hex').slice(0, 10) + '-' + path.basename(p).replace(/[^\w.\-]+/g, '_'));
    let have = false; try { have = fs.statSync(dest).size === +size || (+size < 0 && fs.statSync(dest).size > 0); } catch { }
    if (!have) { if (!peerVidGets.has(dest)) peerVidGets.set(dest, peerLink.fetchToFile('/api/chat-file', { sid, p }, dest).finally(() => peerVidGets.delete(dest)));
      try { await peerVidGets.get(dest); } catch (e) { console.warn('chat:play peer fetch', e.message); return false; } }
    // keep the cache small: videos older than 3 days go
    try { for (const f of fs.readdirSync(peerVidDir())) { const q = path.join(peerVidDir(), f); if (Date.now() - fs.statSync(q).mtimeMs > 3 * 864e5) fs.rmSync(q, { force: true }); } } catch { }
    return (await shell.openPath(dest)) === '';
  }
  const f = chatMedia.sentVideo(core.findTranscript(sid), p); if (!f) return false;
  try { if (!fs.statSync(f).isFile()) return false; } catch { return false; } return (await shell.openPath(f)) === ''; });
ipcMain.handle('chat:stat', (_e, ps) => (Array.isArray(ps) ? ps.slice(0, 50) : []).map(p => { try { const st = fs.statSync(String(p)); return st.isFile() ? st.size : -1; } catch { return -1; } }));
ipcMain.handle('chat:reveal', (_e, p) => { p = String(p || ''); try { if (fs.statSync(p).isFile()) { shell.showItemInFolder(p); return true; } } catch { } return false; });
// ---------------- session pictures (avatars.js) ----------------
// A picture per session NAME from a folder (mesh.local.json "avatars": dir, store, source, syncCmd); the window and its
// detached rooms load them through meshav://img/<file>?s=256|512, the phone through /api/avatar. Picks travel in the
// snapshot (snap.avatars), merge with the other Mac's on every peer poll and are pushed to it when made.
require('electron').protocol.registerSchemesAsPrivileged([{ scheme: 'meshav', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
const avatars = require('./avatars').createAvatars({ cfg: require('./mesh-name').avatars || {}, machine: USAGE_MACHINE, peer: () => peerLink,
  onChange: () => { for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('avatars:changed'); } });
app.whenReady().then(() => {
  require('electron').protocol.handle('meshav', async req => {
    const u = new URL(req.url), f = decodeURIComponent(u.pathname.replace(/^\/+/, ''));
    const sz = u.searchParams.get('s'), r = await avatars.image(f, sz === 'sheet' ? 'sheet' : +sz || 256).catch(() => null);
    if (!r) return new Response('', { status: 404 });
    try { return new Response(await fs.promises.readFile(r.path), { headers: { 'Content-Type': r.type, 'Cache-Control': 'max-age=31536000, immutable' } }); } catch { return new Response('', { status: 404 }); }
  });
  setTimeout(() => avatars.warm(), 20e3);
});
ipcMain.handle('avatars:list', () => avatars.list());
ipcMain.handle('avatars:set', (_e, name, file) => avatars.set(String(name || ''), file ? String(file) : null));
ipcMain.handle('avatars:sync', () => avatars.sync());
ipcMain.handle('avatars:reveal', () => { try { fs.mkdirSync(avatars.dir, { recursive: true }); } catch { } return shell.openPath(avatars.dir); });
ipcMain.handle('avatars:openSource', (_e, url) => /^https:\/\//.test(String(url || '')) ? shell.openExternal(String(url)) : null);
ipcMain.handle('phone:set', (_e, v) => { phone.setEnabled(v); return phone.status(); });
ipcMain.handle('phone:regen', () => { phone.regenerate(); return phone.status(); });
ipcMain.handle('phone:qr', (_e, url) => require('qrcode').toDataURL(url, { margin: 1, width: 360, color: { dark: '#0a0826', light: '#ffffff' } }));

// ---------------- reopen last sessions ----------------
// While running, the in-app Claude sessions are recorded to userData/last-sessions.json. On the next
// launch the window asks whether to reopen them; recording resumes only after that answer, so a fresh
// (empty) app never overwrites the list before you've been asked.
const LAST_FILE = () => path.join(app.getPath('userData'), 'last-sessions.json');
// seamless updates: see updater.js
const updater = require('./updater').createUpdater({ app, powerMonitor, getWin: () => win, userData: app.getPath('userData'),
  sessions: () => (lastSnap && lastSnap.sessions) || [], inAppBusy: () => ((lastSnap && lastSnap.sessions) || []).some(s => s.owner && ptys.has(s.owner) && s.health === 'working') || !!(refresher && refresher.running()),   // never in the middle of a session refresh
  beforeQuit: () => { quitting = true; }, log: m => { try { fs.appendFileSync(path.join(app.getPath('userData'), 'update.log'), `${new Date().toISOString()} ${m}\n`); } catch { } } });
ipcMain.on('update:saved', (_e, state, terms) => { for (const t of terms || []) { const p = ptys.get(t.id); if (p) p.hold = p.hold || []; } updater.saved(state, terms); });
ipcMain.handle('update:handoff', () => updater.handoff());
ipcMain.on('update:ready', () => updater.ready());
ipcMain.on('update:rollback', () => updater.rollback());
ipcMain.handle('update:info', () => updater.info());
ipcMain.handle('pty:adopted', (_e, id) => { const p = ptys.get(id); if (p && p.hold) { for (const [d, s] of p.hold) win && win.webContents.send('pty:data', id, d, s); p.hold = null; } });
let restorePending = null, restoreAnswered = false, quitting = false, lastSaved = '';
function readLastSessions() { const d = SJ.readMap(LAST_FILE()); return d && !d.bad && Array.isArray(d.sessions) ? d : null; }
function recordSessions(snap) {
  if (quitting || !restoreAnswered) return;
  // (tmux sessions too: they outlive the app, but not a reboot)
  const meshPanes = new Set(panes.list().filter(p => p.title.startsWith(TMUX_SESSION + ':')).map(p => p.id));
  const list = snap.sessions.filter(s => (s.owner || meshPanes.has(s.pane)) && !s.headless).map(s => ({ sid: s.sid, cwd: s.cwd, name: s.name, model: s.model || '', ...(s.kind === 'hermes' ? { kind: 'hermes' } : {}) }));
  const shells = [...ptys.values()].filter(p => p.kind !== 'claude').map(p => ({ cwd: p.cwd, title: p.title }));
  const key = JSON.stringify([list, shells]); if (key === lastSaved) return; lastSaved = key;
  try { SJ.writeAtomic(LAST_FILE(), JSON.stringify({ at: Date.now(), sessions: list, shells })); } catch { }
}
// 2026-10-28: by default the sessions are reopened without asking (Window ▸ Reopen last sessions without asking);
// untick it and the launch asks first, as it used to
// (once per launch: a window reload must not reopen sessions from the list read at startup)
ipcMain.handle('restore:get', () => { if (restoreAnswered) return { sessions: [], auto: true }; if (restorePending === null) restorePending = readLastSessions() || { sessions: [] }; return { ...restorePending, auto: !uiHidden.askRestore }; });
ipcMain.handle('restore:done', () => { restoreAnswered = true; return true; });
app.on('before-quit', () => { quitting = true; panes.stopAll(); if (viewPeers) viewPeers.stop(); try { updater.quitting(); } catch { } });

// ---------------- this machine's memory (what Activity Monitor calls "Memory Used") ----------------
// app memory (anonymous − purgeable) + wired + compressed, from vm_stat; pressure 1 normal / 2 warning / 4 critical
let hostMem = null;
let loopSig = '', loopBusyAt = 0;
function readMem() {
  if (process.platform !== 'darwin') { const free = os.freemem(), total = os.totalmem(); hostMem = { used: total - free, total, pressure: free / total < 0.08 ? 4 : free / total < 0.15 ? 2 : 1 }; return; }
  require('child_process').execFile('/usr/bin/vm_stat', (err, out) => {
    if (err) return;
    const ps = +(out.match(/page size of (\d+)/) || [, 16384])[1];
    const pg = k => +((out.match(new RegExp(k + ':\\s+(\\d+)')) || [, 0])[1]);
    const used = (pg('Anonymous pages') - pg('Pages purgeable') + pg('Pages wired down') + pg('Pages occupied by compressor')) * ps;
    // the breakdown Activity Monitor shows (right-click on a memory pill), the swap and the startup disk's free space
    const parts = { app: (pg('Anonymous pages') - pg('Pages purgeable')) * ps, wired: pg('Pages wired down') * ps, compressed: pg('Pages occupied by compressor') * ps,
      cached: (pg('File-backed pages') + pg('Pages purgeable')) * ps, free: pg('Pages free') * ps };
    let disk = null; try { const f = fs.statfsSync(fs.existsSync('/System/Volumes/Data') ? '/System/Volumes/Data' : '/'); disk = { free: f.bavail * f.bsize, total: f.blocks * f.bsize }; } catch { }
    require('child_process').execFile('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level', 'vm.swapusage'], (e2, lv) => {
      const [lvl, sw] = String(lv || '1').split('\n'), bytes = v => parseFloat(v) * (/G$/.test(v) ? 2 ** 30 : 2 ** 20);
      const m = /total = ([\d.]+[MG]).*used = ([\d.]+[MG])/.exec(sw || '');
      hostMem = { used, total: os.totalmem(), pressure: +String(lvl).trim() || 1, parts, disk, top: memTop,
        swap: m ? { total: bytes(m[1]), used: bytes(m[2]) } : null };
    });
  });
}
readMem(); setInterval(readMem, 5000);
// the apps using the most memory (summed over their helper processes), every 30 s
let memTop = [];
function readTop() {
  if (process.platform !== 'darwin') return;
  require('child_process').execFile('/bin/ps', ['-axo', 'rss=,comm='], { maxBuffer: 4 << 20 }, (err, out) => {
    if (err) return; const by = {}, n = {};
    for (const l of String(out).split('\n')) {
      const m = /^\s*(\d+)\s+(.+)$/.exec(l); if (!m) continue;
      const app = /\/([^/]+)\.app\//.exec(m[2]); let name = app ? app[1] : path.basename(m[2]);
      name = name.replace(/ Helper.*$| Web Content$| Networking$/, ''); by[name] = (by[name] || 0) + (+m[1]) * 1024; n[name] = (n[name] || 0) + 1;
    }
    memTop = Object.entries(by).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([name, bytes]) => ({ name: name === 'claude' ? `Claude Code (${n[name]} sessions)` : name, bytes }));
  });
}
readTop(); setInterval(readTop, 120000);

// ---------------- detached chat windows (chat theme, 2026-11-26) ----------------
// In the chat theme a session's chat room or the Sessions list can live in a window of its own, like a messenger
// opening each chat in its own window: drag its tab out of the main window, double-click a session in the list, or
// the room's pop-out button. Each loads renderer/chatwin.html (?room=<sid> or ?panel=sessions), which reuses
// chat-theme.js for the list and the room (same transcript, send, attach and paste paths, the other Mac included).
// Closing one (or its dock-back button) puts it back in the main window. Bounds are kept per window in
// chat-windows.json. Cost: a detached window gets the snapshot the main window already gets, and only while it is
// visible and not minimised; a room fetches its transcript only then, as a shown docked room does.
const chatWins = new Map();            // 'sessions' | 'room:<sid>' → BrowserWindow
const CW_F = () => path.join(app.getPath('userData'), 'chat-windows.json');
let cwBounds = null, cwSaveT = null;
const cwLoad = () => { if (!cwBounds) { try { cwBounds = JSON.parse(fs.readFileSync(CW_F(), 'utf8')) || {}; } catch { cwBounds = {}; } } return cwBounds; };
const cwSave = () => { clearTimeout(cwSaveT); cwSaveT = setTimeout(() => { try { SJ.writeAtomic(CW_F(), JSON.stringify(cwBounds || {})); } catch { } }, 400); };
const cwKeys = () => [...chatWins.keys()];
const cwTell = () => { if (win && !win.isDestroyed()) win.webContents.send('chatwin:state', cwKeys()); };
function cwFit(b) {   // a saved or dropped spot, kept on a screen
  const wa = screen.getDisplayMatching({ x: Math.round(b.x), y: Math.round(b.y), width: b.width, height: b.height }).workArea;
  const width = Math.min(b.width, wa.width), height = Math.min(b.height, wa.height);
  return { x: Math.round(Math.min(Math.max(b.x, wa.x), wa.x + wa.width - width)), y: Math.round(Math.min(Math.max(b.y, wa.y), wa.y + wa.height - height)), width, height };
}
const CHATWIN_MAX = Math.max(1, +process.env.MESH_CHATWIN_MAX || 6);
function openChatWin(key, at) {
  key = String(key || '');
  const room = key.startsWith('room:'), sid = room ? key.slice(5) : '';
  if (!(room ? sid : key === 'sessions') || chatThemeMode === 'default') return false;
  const had = chatWins.get(key); if (had && !had.isDestroyed()) { if (had.isMinimized()) had.restore(); had.show(); had.focus(); return true; }
  const saved = cwLoad()[key], size = room ? { width: 440, height: 680 } : { width: 380, height: 680 };
  const b = cwFit(saved || (at && isFinite(at.x) && isFinite(at.y) ? { x: at.x - 60, y: at.y - 16, ...size } : { x: 120 + chatWins.size * 28, y: 90 + chatWins.size * 28, ...size }));
  const dark = chatThemeMode === 'dark' || (chatThemeMode === 'system' && nativeTheme.shouldUseDarkColors);
  const w = new BrowserWindow({ ...b, minWidth: 300, minHeight: 380, title: room ? APP_NAME : 'Chats', show: false,
    backgroundColor: dark ? (room ? '#1c1c1c' : '#1e1e1e') : (room ? '#bacee0' : '#ffffff'),
    ...(IS_WIN ? { autoHideMenuBar: true } : { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 12, y: 12 } }),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: true } });
  // each window is its own page process (~90 MB): at most CHATWIN_MAX stay open; opening one more docks the one used
  // longest ago (it goes back into the main window, nothing is lost)
  w.usedAt = Date.now(); w.on('focus', () => { w.usedAt = Date.now(); });
  const open = [...chatWins.entries()].filter(([, x]) => !x.isDestroyed());
  if (open.length >= CHATWIN_MAX) { const [, old] = open.sort((a, b) => (a[1].usedAt || 0) - (b[1].usedAt || 0))[0]; try { old.close(); } catch { } }
  chatWins.set(key, w);
  // from the hot-reloaded renderer when there is one, so a popped-out window runs the same code as the main window
  const hot = (() => { try { return updater.hotRoot(); } catch { return null; } })();
  w.loadFile(path.join(hot || __dirname, 'renderer', 'chatwin.html'), { query: room ? { room: sid } : { panel: 'sessions' } });
  w.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:\/\//.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  w.once('ready-to-show', () => { if (!w.isDestroyed()) w.show(); });
  const keep = () => { if (!w.isDestroyed() && !w.isMinimized() && !w.isFullScreen()) { cwLoad()[key] = w.getBounds(); cwSave(); } };
  w.on('moved', keep); w.on('resized', keep); w.on('close', keep);
  // shown again (un-minimised): the latest snapshot at once instead of on the next tick
  const wake = () => { if (lastShown && !w.isDestroyed()) sendChatWin(key, w, lastShown); };
  w.on('restore', wake); w.on('show', wake);
  w.webContents.on('did-finish-load', wake);
  const cwLog = m => { try { fs.appendFileSync(path.join(app.getPath('userData'), 'chatwin.log'), `${new Date().toISOString()} ${key} ${m}\n`); } catch { } };
  w.on('unresponsive', () => cwLog('window stopped responding'));
  w.webContents.on('render-process-gone', (_e, d) => { cwLog('page gone: ' + (d && d.reason)); if (!w.isDestroyed()) w.webContents.reload(); });
  w.webContents.on('did-fail-load', (_e, code, desc) => cwLog(`load failed: ${code} ${desc}`));
  w.on('closed', () => { if (chatWins.get(key) === w) chatWins.delete(key); cwTell(); });
  cwTell();
  return true;
}
let lastShown = null;
function chatWinData(key, snap) {
  if (key === 'sessions') return snap;
  const sid = key.slice(5);
  return { ready: snap.ready, machine: snap.machine, peer: snap.peer, avatars: snap.avatars, sessions: (snap.sessions || []).filter(s => s.sid === sid) };
}
function sendChatWin(key, w, snap) {
  if (w.isDestroyed() || !w.isVisible() || w.isMinimized()) return;
  w.webContents.send('telemetry', chatWinData(key, snap));
}
// a detached window asks for the snapshot itself once its page has loaded (the push on 'show' can come before its
// listener exists), and reports its errors here instead of staying blank (2026-11-27: a torn-off room opened empty)
const chatWinKeyOf = sender => { for (const [k, w] of chatWins) if (!w.isDestroyed() && w.webContents === sender) return k; return null; };
ipcMain.handle('chatwin:snap', e => { const k = chatWinKeyOf(e.sender); return k && lastShown ? chatWinData(k, lastShown) : null; });
ipcMain.on('chatwin:error', (e, msg) => {
  try { fs.appendFileSync(path.join(app.getPath('userData'), 'chatwin.log'), `${new Date().toISOString()} ${chatWinKeyOf(e.sender) || '?'} ${String(msg).slice(0, 2000)}\n`); } catch { }
});
function sendChatWins(snap) { lastShown = snap; for (const [k, w] of chatWins) sendChatWin(k, w, snap); }
ipcMain.handle('chatwin:open', (_e, key, at) => openChatWin(key, at));
ipcMain.handle('chatwin:list', () => cwKeys());
ipcMain.on('chatwin:close', (_e, key) => { const w = chatWins.get(String(key || '')); if (w && !w.isDestroyed()) w.close(); });
ipcMain.on('chatwin:dock', e => { const w = BrowserWindow.fromWebContents(e.sender); if (w && w !== win) { w.close(); if (win && !win.isDestroyed()) win.focus(); } });
// a click in the detached Sessions list selects that session in the main window (its room comes to the front there)
ipcMain.on('chatwin:select', (_e, sid) => { if (win && !win.isDestroyed()) win.webContents.send('chatwin:select', String(sid || '')); });

// ---------------- telemetry loop ----------------
async function loop() {
  try {
    await collector.tick();
    if (win) {
      const ptyMap = new Map([...ptys].map(([id, p]) => [id, p.proc.pid]));
      const snap = collector.snapshot(ptyMap);
      snap.agents = core.agents(); refreshAgents();
      snap.usage = core.usage(); refreshUsage();
      if (peerLink) { const pa = peerLink.avatars(); if (pa) avatars.merge(pa); }   // the other Mac's picks (last write wins per name)
      snap.avatars = aliases.spread(avatars.map());
      snap.mem = hostMem; snap.build = BUILD; snap.usageSum = usageBoard.summary(); snap.machine = USAGE_MACHINE;
      snap.ptys = [...ptys].map(([id, p]) => ({ id, pid: p.proc.pid, title: p.title, kind: p.kind, cwd: p.cwd }));
      panes.refresh();
      const byTty = new Map(panes.list().map(p => [p.tty, p]));
      for (const s of snap.sessions) {
        const p = !s.owner && s.tty && byTty.get(s.tty);
        if (p) { s.pane = p.id; windowNames.apply(s, p); }   // a mapped tmux window keeps its fixed name whatever title Claude gave the conversation
        aliases.apply(s);          // a session with several names is shown under one (session-alias.js); s.aka = the others
        if (p) snap.ptys.push({ id: p.id, pid: p.pid, title: s.name, kind: 'tmux', cwd: s.cwd });
      }
      // panes we started that have no session yet (a new Claude still at its "trust this folder?" question has none):
      // without this the window dropped the new tab at the next update, and the session sat there unseen (2026-11-10)
      for (const p of panes.list()) if (p.title.startsWith(TMUX_SESSION + ':') && !snap.ptys.some(x => x.id === p.id))
        snap.ptys.push({ id: p.id, pid: p.pid, title: p.title.slice(TMUX_SESSION.length + 1) || 'session', kind: 'tmux', cwd: null });
      if (refresher) refresher.decorate(snap);
      if (fallback) { fallback.decorate(snap); if (Date.now() - fallbackAt > 15000) { fallbackAt = Date.now(); fallback.tick(); } }
      paintSessions(snap.sessions); groupSessions(snap); linkSubSessions(snap);
      // the window shows BOTH machines (the peer's sessions and terminals merged in); phone + peer keep the local snap
      // view-only machines (view-peers.js) are added for this window and the phone, never for the paired Mac
      const shown = viewPeers ? viewPeers.merge(peerLink ? peerLink.merge(snap) : snap) : peerLink ? peerLink.merge(snap) : snap;
      if (shown !== snap) { paintSessions(shown.sessions); groupSessions(shown); }   // includes the peer's terminals (peer:… ids, onPeer)
      const marked = markSun(shown);
      win.webContents.send('telemetry', marked);
      lastShown = marked; if (chatWins.size) sendChatWins(marked);
      if (Date.now() - dupAt > 60e3) { dupAt = Date.now(); watchDuplicates(shown); }
      lastSnap = snap; watchEngines(snap); if (phone) phone.broadcast(markSun(snap)); recordSessions(snap);
      const sig = snap.sessions.map(s => s.sid + s.health).join();
      if (sig !== loopSig || snap.sessions.some(s => s.health === 'working')) { loopSig = sig; loopBusyAt = Date.now(); }
    }
  } catch (e) { console.error(e); }
  setTimeout(loop, Date.now() - loopBusyAt > 20000 ? 4000 : 1000);   // every second while anything happens, every 4 when nothing has for 20 s
}

// ---------------- session refresh (session-refresh.js) ----------------
let refresher = null;
// duplicate watch (2026-11-15): one conversation or one lineage running twice (either Mac) → one alert per 6 hours
let dupAt = 0; const dupSent = {};
function watchDuplicates(snap) {
  const ss = ((snap && snap.sessions) || []).filter(s => s.kind !== 'hermes' && s.kind !== 'agent' && !s.watchOnly && !s.headless && !s.spawnedBy);
  const key = s => String(s.sid || '').replace(/^peer:/, ''), groups = {};
  for (const s of ss) { groups['sid:' + key(s)] = (groups['sid:' + key(s)] || []).concat(s); if (s.lineage) groups['lin:' + s.lineage] = (groups['lin:' + s.lineage] || []).concat(s); }
  for (const [k, g] of Object.entries(groups)) {
    if (g.length < 2) continue;
    const sids = new Set(g.map(key));
    if (k.startsWith('lin:') && sids.size === 2 && g.some(a => g.some(b => key(a) !== key(b) && a.prevSid === key(b)))) continue;   // a refresh hand-over in progress
    if (Date.now() - (dupSent[k] || 0) < 6 * 3600e3) continue; dupSent[k] = Date.now();
    const where = g.map(s => `${s.onPeer ? 'other Mac' : 'this Mac'} ${key(s).slice(0, 8)}`).join(', ');
    console.log('[duplicate]', k, where);
    alertOwner(`Duplicate session: ${g[0].name} runs ${g.length} times`, `${k.startsWith('sid:') ? 'Same conversation' : 'Same lineage'} running more than once (${where}). Keep the one with the current work, have the other write a handoff, then close it when idle.`);
  }
}
// model fallback (model-fallback.js): Opus outage → Sonnet, and back once Opus works for 10 minutes
let fallback = null, fallbackAt = 0;
function initFallback() {
  const conf = { ...(require('./mesh-name').modelFallback || {}), limitFallback: require('./mesh-name').limitFallback };
  // A session's screen as it is now, colours kept: { text, scrolled } or { why }. A tmux pane: its real screen, also while someone
  // has scrolled back in it. A terminal inside the app: the window's own copy. A Terminal.app tab: its visible text (no colours).
  const READY = require('./pane-ready'), paneOf = s => s.owner ? null : s.pane || tmuxPaneForTty(s.tty);
  const screenOf = async sid => {
    const s = liveSession(sid); if (!s) return { why: 'the session is not running' };
    try {
      const pane = paneOf(s), p = s.owner && ptys.get(s.owner);
      if (p) { const r = await termSnapshot(s.owner); if (r && r.screen) return { text: READY.fromXterm(r.screen).split('\n').slice(-(p.proc.rows || 50)).join('\n') }; }
      else if (pane) {
        const out = execFileSync(TMUX, ['display-message', '-p', '-t', pane, '#{pane_in_mode}', ';', 'capture-pane', '-p', '-e', '-t', pane], { timeout: 5000, env: TMUX_ENV }).toString(), nl = out.indexOf('\n');
        return { text: out.slice(nl + 1), scrolled: out.slice(0, nl).trim() !== '0' };
      } else if (s.tty && s.kind !== 'bg') { const r = await osa(terminalTabScript(s.tty, ['return contents of t'])); if (r.ok && r.out && r.out !== 'notfound') return { text: r.out }; }
    } catch { return { why: 'its screen could not be read' }; }
    return { why: 'its screen cannot be read from here' };
  };
  fallback = require('./model-fallback')({ userData: app.getPath('userData'), getSnap: () => lastSnap, sendToSession, alert: alertOwner,
    getLimits: () => core.usage(),
    // May "/model" be typed into this session now? Only with the empty input box on its screen (pane-ready.js): a pick-one
    // list, a limit or sign-in screen, typed text, a scrolled-back terminal all answer no. (Before 2026-12-24 a list of dialog
    // words decided: a screen it did not know passed, and "upgrade" in a limit notice blocked the switch it was made for.)
    // A session whose screen cannot be read gets none: nobody would see the question /model may ask there.
    ready: async sid => { const v = await screenOf(sid); if (v.text == null) return { ok: false, why: v.why };
      if (v.scrolled) return { ok: false, why: 'its terminal is scrolled back (tmux copy mode)' };
      if (paneChoiceText(v.text.replace(/\x1b\[[\d;]*m/g, ''))) return { ok: false, why: 'it is waiting for you to pick an option' };
      return READY.check(v.text); },
    screen: screenOf,
    // Enter for the question that a typed /model opened: only if same(text) holds for the screen as it is at this moment
    enter: async (sid, same) => {
      const v = await screenOf(sid), s = liveSession(sid); if (!s || v.text == null || !same(v.text)) return { ok: false, changed: true };
      const pane = paneOf(s); if (s.owner) { ptys.get(s.owner).proc.write('\r'); return { ok: true }; }
      if (!pane) return osa(terminalTabScript(s.tty, ['do script "" in t']));
      execFileSync(TMUX, ['if-shell', '-F', '-t', pane, '#{pane_in_mode}', `send-keys -t ${pane} -X cancel`, ';', 'send-keys', '-t', pane, 'Enter'], { timeout: 5000, env: TMUX_ENV });   // scrolled back: a key would go to tmux
      return { ok: true }; },
    // the model a session runs on when nothing overrides it: the one chosen for it (refresh settings), else "model" in the
    // --settings file it was started with, else the default for new sessions. Text for an alert, never typed anywhere.
    configuredModel: name => { const own = refresher && refresher.models()[name]; if (own) return `${own} (chosen for this session)`;
      const s = ((lastSnap && lastSnap.sessions) || []).find(x => x.name === name && !x.onPeer);
      try { const cmd = s && s.pid && process.platform !== 'win32' ? execFileSync('/bin/ps', ['-o', 'command=', '-p', String(s.pid)], { timeout: 3000 }).toString() : '';
        const f = /\s--settings[= ](\S+)/.exec(cmd), m = f && JSON.parse(fs.readFileSync(f[1].replace(/^~(?=\/)/, HOME), 'utf8')).model; if (m) return `${m} (its settings file)`; } catch { }
      try { const m = JSON.parse(fs.readFileSync(path.join(HOME, '.claude', 'settings.json'), 'utf8')).model; if (m) return `${m} (the default for new sessions)`; } catch { }
      return ''; },
    // claudeBin gives a Promise: model-fallback.js awaits it (until 2026-12-24 it did not, and every probe threw)
    claudeBin: () => core.resolveClaude(), conf, log: require('./model-fallback').fileLog(path.join(app.getPath('userData'), 'model-fallback.log')) });
}
function alertOwner(title, step) {
  try { new Notification({ title, body: step, silent: false }).show(); } catch { }
  const c = (require('./mesh-name').usageAlert || {}).cmd;           // the team's alert command (mesh.local.json), e.g. a chat/phone notifier
  if (Array.isArray(c) && !process.env.MESH_QA) { const a = c.map(x => String(x).replace(/^~(?=\/)/, HOME).replace('{title}', title).replace('{body}', step)); require('child_process').execFile(a[0], a.slice(1), { timeout: 30000 }, () => { }); }
}
function initRefresh() {
  refresher = require('./session-refresh').createRefresh({
    userData: app.getPath('userData'), getSnap: () => lastSnap, panes, hermes, spawnHermes, sendToSession, loginShell, hermesDraft, paneAgent,
    tmux: args => { try { return execFileSync(TMUX, args, { timeout: 8000, env: TMUX_ENV }).toString(); } catch { return null; } },
    protect: () => { if (MESH.settingsError) throw new Error(MESH.settingsError); return MESH.protect || {}; },        // protected sessions (mesh.local.json "protect"; refresh-guard.js); a settings file that cannot be used holds every refresh
    findTranscript: sid => core.findTranscript(sid), sql: require('./hermes-sessions').sql, quietFor: () => updater.quietFor(), quietWhy: () => updater.quietWhy(), alert: alertOwner,
    claudeBin: () => core.resolveClaude(),
    report: text => { const to = (require('./mesh-name').refreshReportTo || APP_NAME); const g = newestOf((lastSnap && lastSnap.sessions) || [], x => aliases.same(x.name, to) && !x.onPeer); if (!g) return console.warn('[report] no live session named ' + to + ': report not delivered'); sendToSession(g.sid, text).then(r => { if (r && r.ok === false) console.warn('[report] not delivered to ' + to + ': ' + r.err); }); },   // results the owner asked to hear about go to the session named like the app (or refreshReportTo)
    modelFor: name => fallback && fallback.modelFor(name),
    remap: (from, to) => {                                     // colour and group follow the session; the window moves its orbit (prevSid)
      if (fallback) fallback.remap(from, to);
      if (sessionColors[from]) { sessionColors[to] = sessionColors[from]; try { SJ.writeAtomic(COLORS_FILE, JSON.stringify(sessionColors)); } catch { } }
      if (sessionGroups.members[from]) { sessionGroups.members[to] = sessionGroups.members[from]; delete sessionGroups.members[from]; saveGroups(); }
    },
  });
}
const peerSess = sid => !liveSession(sid) && peerLink && peerLink.owns(sid);
// mode switches: every flip is confirmed here first (취소 is the default); nothing is written on cancel
ipcMain.handle('sw:get', async () => switches ? switches.get() : []);
ipcMain.handle('disp:get', async () => display ? display.get() : { ok: false, err: 'not ready' });
ipcMain.handle('disp:set', async (_e, on) => display ? display.set(on, false, false, USAGE_MACHINE + ' app') : { ok: false, err: 'not ready' });
ipcMain.handle('disp:has', () => !!(display && display.enabled()) && { label: display.label });
ipcMain.handle('sw:vacation', async (_e, id, v) => switches ? switches.setVacation(id, v, USAGE_MACHINE) : { ok: false, err: 'not ready' });
ipcMain.handle('sw:schedule', async (_e, id, sc) => switches ? switches.setSchedule(id, sc, USAGE_MACHINE) : { ok: false, err: 'not ready' });
ipcMain.handle('sw:interval', async (_e, id, sec) => switches ? switches.setInterval(id, sec, USAGE_MACHINE) : { ok: false, err: 'not ready' });   // no popup: it only changes how often
ipcMain.handle('sw:set', async (_e, id, on) => {
  if (!switches) return { ok: false, err: 'not ready' };
  const sw = (await switches.get()).find(x => x.id === id); if (!sw) return { ok: false, err: 'no such switch' };
  const ask = sw.confirm === 'none' ? false : sw.confirm === 'off' ? !on : true;          // switches.js "confirm"
  if (!ask) return switches.set(id, !!on, USAGE_MACHINE);
  const msg = on ? (sw.confirmOn || `Turn ${sw.label} on?`) : (sw.confirmOff || `Turn ${sw.label} off?`);
  const r = await dialog.showMessageBox(win, { type: on ? 'warning' : 'question', message: sw.label, detail: msg, buttons: ['취소', on ? (sw.onLabel || '켜기') : (sw.offLabel || '끄기')], defaultId: 0, cancelId: 0, noLink: true });
  if (r.response !== 1) return { ok: false, cancelled: true };
  return switches.set(id, !!on, USAGE_MACHINE);
});
ipcMain.handle('refresh:get', async (_e, onPeer) => onPeer ? (peerLink ? peerLink.forward('GET', '/api/refresh').catch(e => ({ err: e.message })) : null) : refresher.settings());
ipcMain.handle('refresh:set', async (_e, p, onPeer) => onPeer ? peerLink.forward('POST', '/api/refresh', p, undefined, p && p.unpark ? 45 * 60e3 : undefined).catch(e => ({ err: e.message })) : p && p.unpark ? refresher.unpark(String(p.unpark)) : refresher.set(p || {}));
// the token board's model picker: a session's model, from its next refresh (on the Mac it runs on)
ipcMain.handle('usage:model', async (_e, name, model) => { const here = ((lastSnap && lastSnap.sessions) || []).some(s => aliases.same(s.name, name) && !s.onPeer);
  if (!here && peerLink && peerLink.online() && ((lastSnap && lastSnap.sessions) || []).some(s => aliases.same(s.name, name) && s.onPeer)) return peerLink.forward('POST', '/api/refresh', { session: name, model }).catch(e => ({ err: e.message }));
  return refresher.set({ session: name, model }); });
ipcMain.handle('refresh:now', async (_e, sid) => peerSess(sid) ? peerLink.forward('POST', '/api/refresh', { now: true, sid, owner: true }, undefined, 60 * 60e3).catch(e => ({ ok: false, err: e.message })) : refresher.now(sid, { owner: true }));   // a click in the window = the owner's order

app.whenReady().then(async () => {
  app.setName(APP_NAME);
  if (fsGuard) {
    let last = 0;
    notifyFsStuck = c => {                            // once per 30 min, only when a folder becomes stuck
      if (c.state !== 'stuck' || Date.now() - last < 30 * 60e3 || !Notification.isSupported()) return; last = Date.now();
      new Notification({ title: APP_NAME + ': macOS folder access is stuck', body: `${c.stuck.map(r => r.replace(HOME, '~')).join(', ')} does not answer. ${APP_NAME} skips it for now. If it lasts, restart the Mac.` }).show();
    };
    await Promise.race([fsGuard.start(), new Promise(r => setTimeout(r, 3000))]);
    if (fsGuard.stuck().length) notifyFsStuck({ state: 'stuck', stuck: fsGuard.stuck() });
  }
  initRefresh(); initFallback();
  try { require('./local/routing-nudge.js').start({ getSnap: () => lastSnap }); } catch (e) { if (e.code !== 'MODULE_NOT_FOUND') console.warn('[routing nudge]', e.message); }   // optional local add-on
  createWindow();
  initPhone();
  loop();
  updater.start();
  app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
});
app.on('window-all-closed', () => {
  quitting = true;                                   // keep last-sessions.json as it was at quit
  for (const p of ptys.values()) try { p.proc.kill(); } catch { }
  app.quit();
});

// Debug: MESH_SHOT=/path.png captures the window after it settles.
// An error nobody caught: Electron's own answer is a window ("A JavaScript error occurred in the main process") that stops the whole app until
// somebody clicks it away, also on a Mac nobody sits at (2026-12-25, with a full disk). Once the app has started it is written down instead and
// the app goes on; an error that stops the start still shows the window.
function noteUncaught(proc, write) {
  let last = '', n = 0;
  const note = (what, e) => { const t = String((e && e.stack) || e).split('\n').slice(0, 4).map(l => l.trim()).join(' | ').slice(0, 900); if (t !== last) { last = t; n = 0; } if (n++ % 100) return; try { write(`WARN ${what}${n > 1 ? ` (${n} times)` : ''}: ${t}`); } catch { } };
  proc.on('uncaughtException', e => note('error nobody caught', e)); proc.on('unhandledRejection', e => note('promise nobody waited for', e));
}
app.whenReady().then(() => setTimeout(() => noteUncaught(process, m => fs.appendFileSync(path.join(app.getPath('userData'), 'update.log'), `${new Date().toISOString()} ${m}\n`)), 0));
if (process.env.MESH_EVAL) app.whenReady().then(() => setTimeout(() => win && win.webContents.executeJavaScript(process.env.MESH_EVAL).catch(e => console.log('eval err', e)), 3000));
if (process.env.MESH_SHOT) app.whenReady().then(() => setTimeout(async () => {
  if (!win) return;
  const img = await win.webContents.capturePage();
  fs.writeFileSync(process.env.MESH_SHOT, img.toPNG());
  if (process.env.MESH_SHOT_QUIT) app.quit();
}, +(process.env.MESH_SHOT_DELAY || 7000)));
