// Phone access: a tiny HTTP server that serves the iPhone web app (phone/) and a JSON + SSE API
// backed by the same functions the desktop window uses. Off by default; enabled from the 📱 button.
// Every data/control endpoint requires the pairing token (?t=…); static code files don't.
// Reach it on the Wi-Fi IP or the Tailscale IP — it is never exposed through Tailscale Funnel.
const http = require('http');
const fs = require('fs');
const SJ = require('./safe-json');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const zlib = require('zlib');
const LD = require('./phone/live-diff');
const APP_NAME = require('./mesh-name').name;           // the app's name — one setting (mesh-name.js)
const CHAT_THEME_NAME = String(require('./mesh-name').chatThemeName || 'Chat');   // the chat theme's label (mesh.local.json)

const PORT = +process.env.MESH_PHONE_PORT || 47320;   // env override: isolated test runs
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.webp': 'image/webp', '.glb': 'model/gltf-binary', '.wasm': 'application/wasm', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };

function createPhoneServer(ctx) {
  // ctx: { root, userData, getSnap, getHistory, sendToSession, interruptSession, resumeOnMac, rename, convert,
  //        commandsFor, ptys, ptyBus, termOpen?, termClose?, bind?, peer? }
  // peer (peer.js): the other machine — its sessions are merged into what the phone sees, and calls for them
  // are forwarded there, so the Mac and the server show one mesh.
  // Mac: ptys are node-pty terminals. Server (server/mesh-server.js): ptys are tmux panes, termOpen/termClose
  // start and stop streaming a pane while a phone is watching it; bind limits the listening address.
  const cfgFile = path.join(ctx.userData, 'phone.json');
  let cfg = { enabled: false, token: '' };
  { const m = SJ.readMap(cfgFile); if (m && !m.bad) cfg = { ...cfg, ...m }; }
  if (typeof cfg.token !== 'string' || !cfg.token) cfg.token = crypto.randomBytes(18).toString('base64url');
  const save = () => { try { SJ.writeAtomic(cfgFile, JSON.stringify(cfg)); } catch { } };
  save();

  let server = null;
  const clients = new Set();                // SSE telemetry streams
  let peerPolledAt = 0;                     // the other machine is mirroring us → keep the snapshot fresh
  const okToken = t => typeof t === 'string' && t.length === cfg.token.length && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(cfg.token));

  // static files: phone/ app + the shared renderer engine + xterm
  const STATIC = {
    '/': 'phone/index.html', '/app-name.js': 'renderer/app-name.js', '/phone.js': 'phone/phone.js', '/live-diff.js': 'phone/live-diff.js', '/phone-room.js': 'phone/phone-room.js', '/phone-viz.js': 'phone/phone-viz.js', '/phone.css': 'phone/phone.css', '/usage-view.js': 'renderer/usage-view.js', '/live-view.js': 'renderer/live-view.js', '/live-view.css': 'renderer/live-view.css', '/avatars.js': 'renderer/avatars.js', '/usage-view.css': 'renderer/usage-view.css', '/icon.png': 'renderer/icon.png',
    '/apple-touch-icon.png': 'build/icon-ios.png',
    '/mesh.js': 'renderer/mesh.js', '/mother.js': 'renderer/mother.js', '/bubbles.js': 'renderer/bubbles.js', '/sun.js': 'renderer/sun.js', '/organism.js': 'renderer/organism.js', '/portal.js': 'renderer/portal.js', '/probe.js': 'renderer/probe.js', '/probe/probe_sheet.png': 'renderer/probe/probe_sheet.png', '/blackhole.js': 'renderer/blackhole.js', '/endurance.js': 'renderer/endurance.js', '/handles.js': 'renderer/handles.js', '/probe-life.js': 'renderer/probe-life.js', '/probe-tidy.js': 'renderer/probe-tidy.js', '/probe/probe.glb': 'renderer/probe/probe.glb', '/endurance/endurance_sheet.webp': 'renderer/endurance/endurance_sheet.webp', '/endurance/endurance.json': 'renderer/endurance/endurance.json', '/endurance/endurance.glb': 'renderer/endurance/endurance.glb', '/three3d.js': 'renderer/three3d.js',
    // three.js (the 3-D Endurance + black hole): every file by name, no folder serving
    '/vendor/three/three.module.js': 'renderer/vendor/three/three.module.js', '/vendor/three/three.core.js': 'renderer/vendor/three/three.core.js', '/vendor/three/addons/loaders/GLTFLoader.js': 'renderer/vendor/three/addons/loaders/GLTFLoader.js', '/vendor/three/addons/loaders/DRACOLoader.js': 'renderer/vendor/three/addons/loaders/DRACOLoader.js', '/vendor/three/addons/utils/BufferGeometryUtils.js': 'renderer/vendor/three/addons/utils/BufferGeometryUtils.js', '/vendor/three/addons/utils/SkeletonUtils.js': 'renderer/vendor/three/addons/utils/SkeletonUtils.js', '/vendor/three/addons/libs/draco/gltf/draco_decoder.js': 'renderer/vendor/three/addons/libs/draco/gltf/draco_decoder.js', '/vendor/three/addons/libs/draco/gltf/draco_decoder.wasm': 'renderer/vendor/three/addons/libs/draco/gltf/draco_decoder.wasm', '/vendor/three/addons/libs/draco/gltf/draco_wasm_wrapper.js': 'renderer/vendor/three/addons/libs/draco/gltf/draco_wasm_wrapper.js', '/pixel.js': 'renderer/pixel.js', '/md.js': 'renderer/md.js', '/term-stamps.js': 'renderer/term-stamps.js',
    '/xterm.js': 'node_modules/@xterm/xterm/lib/xterm.js', '/xterm.css': 'node_modules/@xterm/xterm/css/xterm.css', '/addon-fit.js': 'node_modules/@xterm/addon-fit/lib/addon-fit.js',
  };

  const peer = ctx.peer || null;
  const viewPeers = ctx.viewPeers || null;                       // view-only machines (view-peers.js): cards + send/stop
  const view = s => { if (peer && s) s = peer.merge(s); return viewPeers && s ? viewPeers.merge(s) : s; };   // what the phone sees: local + the other machine(s)
  const viewSid = sid => !!(viewPeers && viewPeers.owns(sid));
  const remote = sid => !!(peer && sid && peer.owns(sid));
  const termId = p => { try { return decodeURIComponent(p.slice(10)); } catch { return p.slice(10); } };   // tmux pane ids (%0) arrive encoded
  // Chunks are joined as bytes and decoded once (a Korean or emoji character cut at a chunk border stayed broken before). A body over the
  // limit is not read on: req.tooBig tells the handler to answer 413. Anything that is not a map ('null', a number, a list) counts as empty.
  const body = (req, max = 2e6) => new Promise(res => { const parts = []; let n = 0, done = false; const fin = v => { if (!done) { done = true; res(v); } };
    req.on('data', c => { if (done) return; n += c.length; if (n > max) { req.tooBig = true; parts.length = 0; } if (!req.tooBig) parts.push(c); });
    req.on('error', () => fin({})); req.on('close', () => fin({}));
    req.on('end', () => { if (req.tooBig) return fin({}); try { const j = JSON.parse(Buffer.concat(parts).toString('utf8') || '{}'); fin(j && typeof j === 'object' && !Array.isArray(j) ? j : {}); } catch { fin({}); } }); });
  // Over a phone line every KB counts: text is packed when the asker takes it (all browsers do), and a file the phone already has is not sent again.
  const packs = (req, n) => n > 1400 && /\bgzip\b/.test((req && req.headers['accept-encoding']) || '');
  const json = (res, code, obj) => {
    const head = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, b = Buffer.from(JSON.stringify(obj) || '');
    if (!packs(res.req, b.length)) { res.writeHead(code, head); return res.end(b); }
    zlib.gzip(b, { level: 5 }, (e, z) => { if (res.destroyed || res.headersSent) return; res.writeHead(code, e ? head : { ...head, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' }); res.end(e ? b : z); });
  };
  const packed = new Map();                 // a page file's tag → its packed form
  function file(req, res, f, data) {
    const tag = 'W/"' + crypto.createHash('sha1').update(data).digest('base64url').slice(0, 20) + '"', head = { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-cache', ETag: tag, Vary: 'Accept-Encoding' };
    if (req.headers['if-none-match'] === tag) { res.writeHead(304, head); return res.end(); }
    if (!/\.(html|js|css|json|svg)$/.test(f) || !packs(req, data.length)) { res.writeHead(200, head); return res.end(data); }
    const give = z => { res.writeHead(200, { ...head, 'Content-Encoding': 'gzip' }); res.end(z); };
    if (packed.has(tag)) return give(packed.get(tag));
    zlib.gzip(data, (e, z) => { if (res.destroyed) return; if (e) { res.writeHead(200, head); return res.end(data); } if (packed.size > 80) packed.clear(); packed.set(tag, z); give(z); });
  }
  const sse = res => { res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' }); res.write('retry: 2000\n\n'); };
  const send = (res, ev, data) => res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
  // The live picture for these phones: whole for an older page and as a page's first, else only what changed since its last one (phone/live-diff.js).
  // The id counts a page's pictures, so it notices a gap. A phone that does not keep up gets no longer queue but a fresh whole picture later.
  function give(list, v) {
    let whole = null, parts = null; const D = new Map();
    for (const c of list) try {
      if (c.res.writableLength > 6e5) { c.last = null; continue; }
      if (c.changes && c.last) {
        parts = parts || LD.split(v); if (!D.has(c.last)) D.set(c.last, LD.diff(c.last, parts));
        c.res.write(`id: ${++c.n}\nevent: change\ndata: ${D.get(c.last)}\n\n`); c.last = parts; continue;
      }
      whole = whole || JSON.stringify(v); c.res.write(`${c.changes ? `id: ${++c.n}\n` : ''}event: telemetry\ndata: ${whole}\n\n`);
      if (c.changes) c.last = parts = parts || LD.split(v);
    } catch { }
  }

  async function handle(req, res) {
    const u = new URL(req.url, 'http://x'), p = u.pathname;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.method === 'GET' && STATIC[p]) {
      const hot = ctx.hotRoot && ctx.hotRoot(), f = path.join(hot && fs.existsSync(path.join(hot, STATIC[p])) ? hot : ctx.root, STATIC[p]);   // a UI-only update, loaded in place
      fs.readFile(f, (err, data) => {
        if (err) { res.writeHead(404); return res.end(); }
        if (/\.(html|js)$/.test(f) && /index\.html$|app-name\.js$/.test(f)) data = Buffer.from(String(data).split('Mesh for Claude Code').join(APP_NAME));   // the configured name
        if (/app-name\.js$/.test(f)) data = Buffer.from(String(data).split("|| 'Chat';").join('|| ' + JSON.stringify(CHAT_THEME_NAME) + ';'));   // the chat theme's label
        file(req, res, f, data);
      });
      return;
    }
    const tok = u.searchParams.get('t') || req.headers['x-mesh-token'];
    // add-ons for this machine (local/, gitignored): code files by name from local/phone/ (then local/renderer/ for
    // shared views); their list and data calls need the token like every other endpoint
    if (req.method === 'GET' && /^\/local\/[\w.-]+\.(js|css)$/.test(p)) {
      const name = p.slice(7), f = ['phone', 'renderer'].map(d => path.join(ctx.root, 'local', d, name)).find(x => fs.existsSync(x));
      if (!f) { res.writeHead(404); return res.end(); }
      return fs.readFile(f, (err, data) => { if (err) { res.writeHead(404); return res.end(); } file(req, res, f, data); });
    }
    if (p === '/manifest.webmanifest') {      // start_url carries the token so the home-screen app is paired
      if (!okToken(tok)) { res.writeHead(401); return res.end(); }
      res.writeHead(200, { 'Content-Type': MIME['.webmanifest'] });
      return res.end(JSON.stringify({ name: APP_NAME, short_name: 'Mesh', id: '/', scope: '/', start_url: '/?t=' + cfg.token, display: 'standalone', background_color: '#000000', theme_color: '#000000',
        icons: [{ src: '/apple-touch-icon.png', sizes: '1024x1024', type: 'image/png' }] }));
    }
    if (!p.startsWith('/api/')) { res.writeHead(404); return res.end(); }
    if (!okToken(tok)) return json(res, 401, { error: 'not paired — scan the QR code in ' + APP_NAME + ' on your Mac (or pair with the server link)' });

    if (p === '/api/events' && req.method === 'GET') {
      sse(res); const c = { res, changes: u.searchParams.get('d') === '1', last: null, n: 0 }; clients.add(c);
      const s = view(ctx.getSnap()); if (s) give([c], s);
      req.on('close', () => clients.delete(c)); return;
    }
    if (p === '/api/local-snapshot') { peerPolledAt = Date.now(); const snapNow = ctx.getSnap(); if (!snapNow) return json(res, 503, { error: 'starting' }); return json(res, 200, { ...snapNow, caps: ['upload', 'resize'] }); }   // caps: what this build accepts from the peer   // for the peer (never merged)
    if (p === '/api/avatar' && ctx.avatars && req.method === 'GET') {    // a session picture, cropped (avatars.js); fetched from the other Mac if only it has it
      const sz = u.searchParams.get('s'), r = await ctx.avatars.image(u.searchParams.get('f') || '', sz === 'sheet' ? 'sheet' : +sz || 256).catch(() => null);
      if (!r) { res.writeHead(404); return res.end(); }
      return fs.readFile(r.path, (err, data) => { if (err) { res.writeHead(404); return res.end(); } res.writeHead(200, { 'Content-Type': r.type, 'Cache-Control': 'private, max-age=31536000, immutable' }); res.end(data); });
    }
    if (p === '/api/ping') return json(res, 200, { ok: true });                                          // is this phone still paired?
    if (p === '/api/history') return json(res, 200, await ctx.getHistory());
    if (p === '/api/codemap-hub' && ctx.codemapHub && req.method === 'GET') return json(res, 200, await ctx.codemapHub({ detail: u.searchParams.get('detail') === '1' }));   // this Mac's half of the all-projects map
    if ((p === '/api/codemap' || p === '/api/codemap/html') && ctx.codemap && req.method === 'GET') {     // Code maps, for the other Mac (codemap.js)
      const sid = u.searchParams.get('sid') || '';
      return json(res, 200, await (p === '/api/codemap' ? ctx.codemap.status(sid) : ctx.codemap.html(sid)));
    }
    if (['/api/details', '/api/card', '/api/chat', '/api/chat-media', '/api/stamps'].includes(p) && viewSid(u.searchParams.get('sid') || ''))   // view-only machine: no transcripts
      return json(res, 200, p === '/api/stamps' ? [] : p === '/api/details' ? { ok: false, err: 'view-only machine: no details' } : null);
    if (p === '/api/details') {
      const sid = u.searchParams.get('sid') || '';
      if (remote(sid)) return json(res, 200, await peer.forward('GET', '/api/details', undefined, { sid }).catch(e => ({ ok: false, err: 'Couldn\'t reach the other Mac: ' + e.message })));
      return json(res, 200, await ctx.details(sid));
    }
    if (p === '/api/ollama-status') return json(res, 200, await require('./ollama-engine').status());
    if (p === '/api/ollama-credits') return json(res, 200, await require('./ollama-engine').credits());
    if (p === '/api/folders' && ctx.folders) return json(res, 200, { folders: ctx.folders() });          // for the other Mac's folder buttons
    if (p === '/api/folder-here' && ctx.folderHere) return json(res, 200, { here: !!ctx.folderHere(u.searchParams.get('rel') || '') });
    if (p === '/api/local-addons') { let l = []; try { l = fs.readdirSync(path.join(ctx.root, 'local', 'phone')).filter(f => /^[\w.-]+\.(js|css)$/.test(f)).sort(); } catch { } return json(res, 200, l); }
    if (p.startsWith('/api/local/') && ctx.local) { const ch = p.slice(11); if (!/^[\w-]+$/.test(ch)) return json(res, 404, {}); const b = req.method === 'POST' ? await body(req) : {}; const r = await ctx.local(ch, b); return r == null ? json(res, 404, { err: 'no such add-on' }) : json(res, 200, r); }
    if (p === '/api/usage' && ctx.usage) return json(res, 200, await ctx.usage.dash());                  // token usage (usage-main.js)
    if (p === '/api/usage/rows' && ctx.usage) return json(res, 200, await ctx.usage.rows(+u.searchParams.get('since') || 0));
    if (p === '/api/usage/session' && req.method === 'GET' && ctx.usage) { const sids = (u.searchParams.get('sids') || '').split(',').filter(Boolean); return json(res, 200, await ctx.usage.sessionLocal(sids)); }
    if (p === '/api/cards') return json(res, 200, ctx.cards ? await ctx.cards.summary() : {});          // project cards (project-cards.js)
    if (p === '/api/card') { const sid = u.searchParams.get('sid') || ''; if (remote(sid)) return json(res, 200, await peer.forward('GET', '/api/card', undefined, { sid, ...(u.searchParams.get('force') === '1' ? { force: '1' } : {}) }, 20000).catch(() => null)); return json(res, 200, ctx.cards ? await ctx.cards.get(sid, u.searchParams.get('force') === '1') : null); }
    if (p === '/api/usage/session' && req.method === 'POST' && ctx.usage) { const b = await body(req); return json(res, 200, await ctx.usage.session(b.list || [])); }
    if (p === '/api/usage/manual' && req.method === 'POST' && ctx.usage) { const b = await body(req); await ctx.usage.setManual(b.pct); return json(res, 200, { ok: true }); }
    if (p === '/api/card/ask' && req.method === 'POST') { const b = await body(req); return json(res, 200, ctx.cards ? { ok: true, r: await ctx.cards.ask(String(b.sid || '')) } : { ok: false }); }
    if (p === '/api/chat') {                                            // a session's last messages (the chat theme, transcript-chat.js)
      const sid = u.searchParams.get('sid') || '', n = +u.searchParams.get('n') || 150;
      if (remote(sid)) return json(res, 200, await peer.forward('GET', '/api/chat', undefined, { sid, n: String(n) }).catch(() => null));
      return json(res, 200, ctx.chat ? await ctx.chat(sid, n) : null);
    }
    if (p === '/api/choice') {                                          // a pick-one question the session is waiting on (main.js paneChoice)
      const sid = u.searchParams.get('sid') || '';
      if (remote(sid)) return json(res, 200, await peer.forward('GET', '/api/choice', undefined, { sid }).catch(() => null));
      return json(res, 200, ctx.choice ? ctx.choice(sid) : null);
    }
    if (p === '/api/chat-media') {                                      // a picture in one of those messages (scaled down)
      const sid = u.searchParams.get('sid') || '', key = u.searchParams.get('key') || '', full = u.searchParams.get('full') === '1';
      if (remote(sid)) return json(res, 200, await peer.forward('GET', '/api/chat-media', undefined, { sid, key, ...(full ? { full: '1' } : {}) }, 20000).catch(() => null));
      return json(res, 200, ctx.chatMedia ? await ctx.chatMedia(sid, key, full) : null);
    }
    if (p === '/api/chat-poster') {                                     // a video's first frame for its card (sent by the session)
      const sid = u.searchParams.get('sid') || '', fp = u.searchParams.get('p') || '';
      if (remote(sid)) return json(res, 200, await peer.forward('GET', '/api/chat-poster', undefined, { sid, p: fp }, 20000).catch(() => null));
      return json(res, 200, ctx.chatPoster ? await ctx.chatPoster(sid, fp) : null);
    }
    if (p === '/api/chat-file') {                                       // the video itself, so the other Mac can play it (only one the session sent)
      const sid = u.searchParams.get('sid') || '', fp = ctx.chatFile ? ctx.chatFile(sid, u.searchParams.get('p') || '') : null;
      let st = null; try { st = fp && fs.statSync(fp); } catch { }
      if (!st || !st.isFile()) { res.writeHead(404); return res.end(); }
      const ty = { '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm' }[path.extname(fp).toLowerCase()] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': ty, 'Content-Length': st.size, 'Cache-Control': 'no-store' });
      return fs.createReadStream(fp).on('error', () => res.destroy()).pipe(res);
    }
    if (p === '/api/stamps') {                                          // when each prompt / reply was made
      const sid = u.searchParams.get('sid') || '';
      if (remote(sid)) return json(res, 200, await peer.forward('GET', '/api/stamps', undefined, { sid }).catch(() => []));
      return json(res, 200, ctx.stamps ? await ctx.stamps(sid) : []);
    }
    if (p === '/api/orchestrator' && req.method === 'GET' && ctx.orchestrator) return json(res, 200, ctx.orchestrator.get(u.searchParams.get('cwd') || '~'));   // which agent runs a project (main.js)
    if (p === '/api/display' && req.method === 'GET' && ctx.display) return json(res, 200, await ctx.display.get(u.searchParams.get('hop') === '1'));   // server display state (display.js)
    if (p === '/api/switches' && req.method === 'GET' && ctx.switches) return json(res, 200, await ctx.switches.get(u.searchParams.get('hop') === '1'));   // mode switches (switches.js)
    if (p === '/api/refresh' && req.method === 'GET' && ctx.refresh) return json(res, 200, ctx.refresh.get());   // session refresh (session-refresh.js)
    if (p === '/api/procs' && req.method === 'GET' && ctx.procs) return json(res, 200, ctx.procs());   // app processes + web contents (diagnostics)
    // Live panel (live-job.js / live-chrome.js): a session's job, the Chrome strip + tabs, one screenshot per call (never stored)
    if (p === '/api/live/job' && ctx.live) { const sid = u.searchParams.get('sid') || ''; if (remote(sid)) return json(res, 200, await peer.forward('GET', '/api/live/job', undefined, { sid, procs: u.searchParams.get('procs') || '' }).catch(() => null));
      return json(res, 200, await ctx.live.job(sid, { procs: u.searchParams.get('procs') === '1' })); }
    if (p === '/api/live/chrome' && ctx.live) return json(res, 200, await (u.searchParams.get('hop') === '0' ? ctx.live.local.status() : ctx.live.status()));
    if (p === '/api/live/tabs' && ctx.live) return json(res, 200, await (u.searchParams.get('hop') === '0' ? ctx.live.local.tabs() : ctx.live.tabs()));
    if (p === '/api/live/shot' && ctx.live) return json(res, 200, await (u.searchParams.get('hop') === '0' ? ctx.live.local.shot(+u.searchParams.get('port'), u.searchParams.get('target') || '') : ctx.live.shot(+u.searchParams.get('port'), u.searchParams.get('target') || '')));
    if (p === '/api/commands') return json(res, 200, await ctx.commandsFor(u.searchParams.get('cwd') || ''));
    if (p.startsWith('/api/term/') && req.method === 'GET') {           // live terminal of an in-app session
      const id = termId(p);
      if (peer && peer.ownsTerm(id)) return peer.pipeTerm(id, res, fn => req.on('close', fn)).catch(e => json(res, 502, { error: e.message }));
      const pt = ctx.ptys.get(id); if (!pt) return json(res, 404, { error: 'no such terminal' });
      sse(res);
      const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { } }, 15e3);   // lets the other side see a dead connection (peer.js watchStream)
      req.on('close', () => clearInterval(ping));
      if (ctx.termOpen) await ctx.termOpen(id);                           // server: start streaming the tmux pane
      // listen first and hold output back until init went out, so nothing falls between the snapshot and the stream
      let held = [];
      const on = (pid, d, seq) => { if (pid === id) held ? held.push({ d, seq }) : send(res, 'data', d); }, off = pid => { if (pid === id) send(res, 'exit', {}); };
      const sz = (pid, cols, rows) => { if (pid === id) held ? held.push({ size: { cols, rows } }) : send(res, 'size', { cols, rows }); };   // the terminal was resized on the host
      ctx.ptyBus.on('data', on); ctx.ptyBus.on('exit', off); ctx.ptyBus.on('resize', sz);
      const snap = ctx.termSnapshot ? await ctx.termSnapshot(id).catch(() => null) : null;     // Mac app: the window's exact screen
      const screen = snap && typeof snap === 'object' ? snap.screen : snap, upto = (snap && snap.seq) || 0;
      send(res, 'init', { cols: pt.proc.cols, rows: pt.proc.rows, backlog: screen != null ? screen : pt.buf || '' });
      // what the snapshot or backlog already holds must not play twice: repeated cursor moves land on the wrong lines
      for (const h of held) { if (h.size) send(res, 'size', h.size); else if (screen != null && !(h.seq <= upto)) send(res, 'data', h.d); } held = null;
      req.on('close', () => { ctx.ptyBus.off('data', on); ctx.ptyBus.off('exit', off); ctx.ptyBus.off('resize', sz); if (ctx.termClose) ctx.termClose(id); }); return;
    }
    if (p === '/api/handoff/file' && req.method === 'PUT') return ctx.handoff ? ctx.handoff.receiveFile(u.searchParams, req, res) : json(res, 404, {});   // a session moving here (handoff.js)
    if (req.method !== 'POST') return json(res, 405, {});
    const b = await body(req, p === '/api/upload' ? 40e6 : 2e6);
    if (req.tooBig) { res.setHeader('Connection', 'close'); return json(res, 413, { ok: false, err: 'the request is too big' }); }
    if (p === '/api/avatars' && ctx.avatars) return json(res, 200, { ok: true, n: ctx.avatars.merge(b.merge || {}) });   // picks pushed by the other Mac
    if (p === '/api/upload') {                                           // a file pasted/dropped into the peer's mirror of our terminal
      if (typeof b.b64 !== 'string' || !Buffer.from(b.b64, 'base64').length) return json(res, 200, { ok: false, err: 'the file is empty' });               // not a 0-byte file the session is then told about
      if (viewSid(b.sid)) return json(res, 200, { ok: false, err: 'view-only machine: files are not sent there' });
      // from the iPhone: the file belongs on the machine that runs the session / terminal it's attached to
      if ((b.sid && remote(b.sid)) || (b.term && peer && peer.ownsTerm(b.term)))
        return json(res, 200, await peer.upload(b.name, b.b64).catch(e => ({ ok: false, err: `${peer.label()}: ${e.message}` })));
      const name = path.basename(String(b.name || 'file')).replace(/[^\p{L}\p{N}_.\- ]+/gu, '_').slice(-80) || 'file';
      const dir = path.join(os.tmpdir(), 'claude-mesh-paste'); fs.mkdirSync(dir, { recursive: true });
      const f = path.join(dir, `${Date.now().toString(36)}-${name}`);
      try { fs.writeFileSync(f, Buffer.from(String(b.b64 || ''), 'base64')); } catch (e) { try { fs.unlinkSync(f); } catch { } return json(res, 200, { ok: false, err: e && e.code === 'ENOSPC' ? 'the Mac has no free disk space left' : 'the file could not be saved: ' + ((e && e.code) || 'error') }); }   // no half-written file, a reason the phone can show
      return json(res, 200, { ok: true, path: f });
    }
    // A person typing: keys from the phone / the other Mac, or a send from another device. Not input: size claims, the
    // terminal's own reports (noteInput filters them) and sends from scripts on this Mac (Bridge, relays, wakers).
    const local = /^(::1|(::ffff:)?127\.)/.test(req.socket.remoteAddress || '');
    if (ctx.noteInput && p.startsWith('/api/term/') && !b.resize) ctx.noteInput(String(b.data || ''), 'remote terminal (' + (req.socket.remoteAddress || '?').replace('::ffff:', '') + ')');
    if (ctx.noteInput && p === '/api/send' && !local) ctx.noteInput(null, 'send from ' + (req.socket.remoteAddress || '?').replace('::ffff:', ''));
    if (viewSid(b.sid)) {                                               // view-only machine: send and stop, nothing else
      if (p === '/api/send') return json(res, 200, await viewPeers.send(b.sid, String(b.text || '')));
      if (p === '/api/interrupt') return json(res, 200, await viewPeers.interrupt(b.sid));
      return json(res, 200, { ok: false, err: 'view-only machine: only send and stop' });
    }
    if (p === '/api/sent') return json(res, 200, remote(b.sid) ? await peer.forward('POST', p, b).catch(() => ({})) : ctx.sentState ? await ctx.sentState(b.sid, b.id) : {});      // did the message with this id arrive? { known, ok }
    if (['/api/send', '/api/interrupt', '/api/rename'].includes(p) && remote(b.sid))
      // a send waits on the other Mac until the text is in (a draft cleared, another sender's turn): with the old 6 s limit the
      // phone said "failed" while the message still arrived, and a second tap sent it twice (2026-12-24)
      return json(res, 200, await peer.forward('POST', p, b, undefined, p === '/api/send' ? 150000 : undefined).catch(e => ({ ok: false, unsure: true, err: `${peer.label()}: ${e.message}` })));
    if (p.startsWith('/api/term/') && peer && peer.ownsTerm(termId(p)))
      return json(res, 200, await (b.resize ? peer.termResize(termId(p), b.resize.cols, b.resize.rows) : peer.termWrite(termId(p), String(b.data || ''))).catch(() => ({ ok: false })));
    if (p === '/api/choose') { if (remote(b.sid)) return json(res, 200, await peer.forward('POST', '/api/choose', b).catch(e => ({ ok: false, err: e.message }))); return json(res, 200, ctx.choose ? await ctx.choose(String(b.sid || ''), +b.i, b.label) : { ok: false }); }
    if (p === '/api/send' && (!String(b.sid || '') || !String(b.text || '').trim())) return json(res, 200, { ok: false, err: b.sid ? 'nothing to send: the message is empty' : 'no session given' });   // an empty send pressed Enter in the session
    if (p === '/api/send') return json(res, 200, await ctx.sendToSession(b.sid, String(b.text || ''), { now: !!b.now, human: true, id: b.id ? String(b.id) : undefined }));
    if (p === '/api/interrupt') return json(res, 200, await ctx.interruptSession(b.sid));
    if (p === '/api/resume') {
      if (b.engine) {                                                    // only Mesh's own switch, the credits fallback, or Kevin's own request; always logged
        if (!/^(Mesh window|auto-credits|You asked|Kevin asked)/.test(String(b.by || ''))) return json(res, 403, { ok: false, err: 'engine switches come from Mesh' });
        if (ctx.logEngine) ctx.logEngine(b.sid, b.engine === 'ollama' ? b.ollamaModel : 'claude', String(b.by).slice(0, 120));
      }
      return json(res, 200, ctx.resumeOnMac(b.sid, b.engine ? { engine: b.engine, ollamaModel: b.ollamaModel } : undefined));
    }
    // move a session to the other Mac (handoff.js): run by whichever machine has it — from the phone or the peer
    if (p === '/api/handoff/move') {
      if (remote(b.sid)) return json(res, 200, await peer.forward('POST', p, b, undefined, 15 * 60e3).catch(e => ({ ok: false, err: `${peer.label()}: ${e.message}` })));
      return json(res, 200, ctx.handoff ? await ctx.handoff.move(b.sid) : { ok: false, err: 'not supported here' });
    }
    if (p === '/api/handoff/start') return json(res, 200, ctx.handoffStart ? await ctx.handoffStart(b) : { ok: false, err: 'not supported here' });
    if (p === '/api/display' && ctx.display) return json(res, 200, await ctx.display.set(b.on, !!b.force, !!b.hop, b.from ? String(b.from).slice(0, 40) : (req.socket.remoteAddress || 'api')));   // display on/off
    if (p === '/api/switches' && ctx.switches && b.vacation != null) return json(res, 200, await ctx.switches.setVacation(String(b.id || ''), b.vacation, b.from ? String(b.from).slice(0, 40) : '', !!b.hop));   // vacation mode
    if (p === '/api/switches' && ctx.switches && b.schedule != null) return json(res, 200, await ctx.switches.setSchedule(String(b.id || ''), b.schedule, b.from ? String(b.from).slice(0, 40) : '', !!b.hop));   // hours it may run
    if (p === '/api/switches' && ctx.switches && b.interval != null) return json(res, 200, await ctx.switches.setInterval(String(b.id || ''), b.interval, b.from ? String(b.from).slice(0, 40) : '', !!b.hop));   // how often (no popup needed)
    if (p === '/api/switches' && ctx.switches) return json(res, 200, await ctx.switches.set(String(b.id || ''), b.enabled, b.from ? String(b.from).slice(0, 40) : '', !!b.hop));   // confirmed by the caller's popup
    if (p === '/api/refresh' && ctx.refresh) {
      if (b.now && remote(b.sid)) return json(res, 200, await peer.forward('POST', p, b, undefined, 60 * 60e3).catch(e => ({ ok: false, err: e.message })));
      if (b.rehearse) return json(res, 200, await ctx.refresh.rehearse(String(b.sid || '')));
      if (b.inventory) return json(res, 200, ctx.refresh.inventory());
      if (b.unpark) return json(res, 200, await ctx.refresh.unpark(String(b.unpark)));
      // owner: only the other Mac's window click, forwarded by peer.js with its X-Mesh-Peer header; the phone page has no such
      // action, so anything else is dropped as before (a script or the phone cannot pass the owner's working-hours override)
      return json(res, 200, b.now ? await ctx.refresh.now(String(b.sid || ''), { owner: b.owner === true && req.headers['x-mesh-peer'] === 'window' }) : ctx.refresh.set(b));
    }
    if (p === '/api/codemap' && ctx.codemap) return json(res, 200, await ctx.codemap.op(String(b.sid || ''), String(b.op || '')));
    if (p === '/api/orchestrator' && ctx.orchestrator) return json(res, 200, ctx.orchestrator.set(String(b.cwd || ''), String(b.orchestrator || '')));
    if (p === '/api/hermes/new' && ctx.hermesNew) return json(res, 200, await ctx.hermesNew({ cwd: String(b.cwd || '~'), name: String(b.name || '').slice(0, 80), resumeSid: b.resumeSid ? String(b.resumeSid) : undefined }));   // a Hermes session in a tmux pane here
    if (p === '/api/rename') return json(res, 200, await ctx.rename(b.sid, String(b.name || '').replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 120)));   // one line: a line break typed the rest as a prompt
    if (p === '/api/convert') return json(res, 200, typeof b.sid === 'string' && /^[\w-]{8,64}$/.test(b.sid) ? await ctx.convert(b.sid, String(b.task || '')) : { ok: false, err: 'no session id given' });
    if (p.startsWith('/api/term/')) {                                    // keystrokes from the phone's terminal
      const pt = ctx.ptys.get(termId(p)); if (!pt) return json(res, 404, {});
      if (b.resize) return json(res, 200, ctx.termResize ? ctx.termResize(termId(p), +b.resize.cols, +b.resize.rows) : { ok: false });   // the peer's window is in use: its size wins
      pt.proc.write(String(b.data || '')); return json(res, 200, { ok: true });
    }
    json(res, 404, {});
  }

  function start() {
    if (server) return;
    server = http.createServer((req, res) => handle(req, res).catch(e => { try { json(res, 500, { error: String(e.message || e) }); } catch { } }));
    server.on('error', e => { console.error('phone server', e.message); server = null; });
    server.listen(PORT, ctx.bind || '0.0.0.0');
  }
  function stop() { if (!server) return; for (const c of clients) try { c.res.end(); } catch { } clients.clear(); server.close(); server = null; }

  // addresses the phone can use: Wi-Fi/LAN and Tailscale (100.64.0.0/10)
  function urls() {
    const out = [];
    for (const [name, list] of Object.entries(os.networkInterfaces())) for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const ts = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a.address);
      if (ts || /^(en|bridge)/.test(name)) out.push({ kind: ts ? 'Tailscale (anywhere)' : 'Wi-Fi (same network)', url: `http://${a.address}:${PORT}/?t=${cfg.token}` });
    }
    return out.sort((a, b) => a.kind.localeCompare(b.kind)).reverse();
  }

  if (cfg.enabled && !ctx.passive) start();        // passive: a CLI run (--pair / --status) beside the running service
  return {
    alert(a) { for (const c of clients) try { send(c.res, 'alert', a); } catch { } },
    broadcast(snap) { if (clients.size) give(clients, view(snap)); },
    status: () => ({ enabled: cfg.enabled, running: !!server, port: PORT, urls: urls(), clients: clients.size,
                     peerWatching: Date.now() - peerPolledAt < 15000, peer: peer ? { online: peer.online(), label: peer.label() } : null }),
    setEnabled(v) { cfg.enabled = !!v; save(); v ? start() : stop(); },
    regenerate() { cfg.token = crypto.randomBytes(18).toString('base64url'); save(); for (const c of clients) try { c.res.end(); } catch { } clients.clear(); },
  };
}

module.exports = { createPhoneServer };
