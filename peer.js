// Mesh — the other machine. The Mac app and the server program each run a phone server; with a
// peer configured, each one also shows the OTHER machine's live sessions (fetched over Tailscale) and
// forwards send / interrupt / rename / details / terminal for them, so the iPhone sees one mesh whichever
// machine it is connected to. When the peer goes offline its last-seen sessions stay listed as offline
// (with "Resume here" once their transcript has been synced to this machine).
//
// Config: <userData>/peer.json  { "url": "http://100.x.y.z:47320", "token": "<the peer's phone token>",
//                                 "kind": "mac" | "server", "label": "mini" (optional display name),
//                                 "selfLabel": "MacMini" (optional — tags THIS machine's own sessions) }
// or a list of such entries (peer-config.js): this module takes the first "full" one; "view" entries are view-peers.js.
// Nothing here touches Electron.
const fs = require('fs');
const path = require('path');
const http = require('http');
const { packedText, ASK } = require('./packed-text');
const { readPeers } = require('./peer-config');

const POLL_MS = 4000, OFFLINE_KEEP_MS = 7 * 24 * 3600 * 1000;
const MISSES_OFFLINE = 3;                   // one slow/failed poll is a hiccup; three in a row (~12 s) is offline
const PREFIX = 'peer:';
// A terminal stream can die without closing (Wi-Fi change, sleep, a Tailscale re-route): no data, no 'end', and the
// mirror sits frozen for good, typing included (2026-11-11). The host sends ": ping" every 15 s (phone-server.js); once
// a stream has shown a ping, 40 s of silence drops it and the window reconnects. A host without pings is never cut off.
const SILENT_MAX = 40e3;
function watchStream(up, { silentMax = SILENT_MAX } = {}) {
  let armed = false, last = Date.now();
  up.on('data', c => { last = Date.now(); if (!armed && /(^|\n): ping/.test(String(c))) armed = true; });
  const t = setInterval(() => { if (armed && Date.now() - last > silentMax) { clearInterval(t); up.silent = true; up.destroy(); } }, Math.min(10e3, silentMax / 4));
  up.on('close', () => clearInterval(t));
  return up;
}                     // terminal ids of the peer's panes, as seen by the phone

function createPeer({ userData, selfKind }) {
  const file = path.join(userData, 'peer.json');
  let cfg = null, last = null, lastOk = 0, online = false, timer = null, misses = 0;

  function loadCfg() {
    try { const c = readPeers(userData).full; cfg = c && c.url && c.token ? c : null; } catch { cfg = null; }
    return cfg;
  }
  const kind = () => (cfg && cfg.kind) || (selfKind === 'server' ? 'mac' : 'server');
  const label = () => (cfg && cfg.label) || (kind() === 'mac' ? 'Mac' : 'server');

  function request(method, p, { body, query, timeout = 6000, stream } = {}) {
    return new Promise((resolve, reject) => {
      if (!cfg) return reject(new Error('no peer configured'));
      const u = new URL(p, cfg.url);
      u.searchParams.set('t', cfg.token);
      for (const [k, v] of Object.entries(query || {})) u.searchParams.set(k, v);
      const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
      const req = http.request(u, { method, timeout, headers: { ...(stream ? {} : ASK), ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}), ...(body && body.owner === true ? { 'X-Mesh-Peer': 'window' } : {}) } }, res => {
        if (stream) return resolve(res);
        packedText(res, s => { try { resolve({ status: res.statusCode, json: JSON.parse(s || '{}') }); } catch { resolve({ status: res.statusCode, json: {} }); } }, reject);
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });
  }

  async function poll() {
    if (!loadCfg()) { online = false; misses = 0; return; }
    let ok = false;
    try {
      const r = await request('GET', '/api/local-snapshot', { timeout: 3500 });
      if (r.status === 200 && r.json && Array.isArray(r.json.sessions)) { last = r.json; lastOk = Date.now(); ok = true; }
    } catch { }
    if (ok) { misses = 0; online = true; } else if (++misses >= MISSES_OFFLINE) online = false;
  }
  function start() { if (!timer) { poll(); timer = setInterval(poll, POLL_MS); } }

  const remoteSids = () => new Set(((last && last.sessions) || []).map(s => s.sid));
  // a conversation live on BOTH machines is listed twice; the peer's copy carries sid "peer:<sid>"
  const unprefix = sid => typeof sid === 'string' && sid.startsWith(PREFIX) ? sid.slice(PREFIX.length) : sid;
  const owns = sid => online && remoteSids().has(unprefix(sid));
  const ownsTerm = id => typeof id === 'string' && id.startsWith(PREFIX);

  const hostOf = u => { try { return new URL(u).hostname; } catch { return null; } };
  // local snapshot + the peer's sessions (marked remote; offline ones greyed) — never mutates `local`
  function merge(local) {
    if (!local) return local;
    const out = { ...local, peer: cfg ? { kind: kind(), label: label(), online, lastSeen: lastOk || null, caps: (last && last.caps) || [], mem: online && last ? last.mem || null : null, build: (last && last.build) || null, host: hostOf(cfg.url), selfLabel: cfg.selfLabel || null } : null };
    const selfLabel = cfg && cfg.selfLabel;
    out.sessions = local.sessions.map(s => ({ ...s, hostKind: selfKind, ...(selfLabel ? { hostLabel: selfLabel } : {}) }));
    if (!last || !cfg || (!online && Date.now() - lastOk > OFFLINE_KEEP_MS)) return out;
    const mine = new Set(out.sessions.map(s => s.sid));
    for (const s of last.sessions || []) {
      // live here too: while the peer is online both copies are shown (each machine's terminal is its own);
      // an offline peer's last-seen copy of a conversation that now runs here is just stale — hide it
      const both = mine.has(s.sid);
      if (both && !online) continue;
      out.sessions.push({ ...s, ...(both ? { sid: PREFIX + s.sid, remoteSid: s.sid } : {}), hostKind: kind(), hostLabel: label(), onPeer: true, offline: !online,
        owner: online && (s.owner || s.pane) ? PREFIX + (s.owner || s.pane) : null, pane: null,
        health: online ? s.health : 'offline', tps: online ? s.tps : 0 });
    }
    if (online) out.ptys = [...(local.ptys || []), ...((last.ptys || []).map(p => ({ ...p, id: PREFIX + p.id, onPeer: true })))];
    return out;
  }

  return {
    start, merge, owns, ownsTerm, online: () => online, configured: () => !!cfg, label, name: () => (last && last.machine) || '',
    configured: () => !!loadCfg(),
    config: () => loadCfg(),                                            // { url, token, … } (handoff.js streams files to it)
    // the peer's live sessions right now (a fresh fetch, not the last poll) — handoff.js waits on this
    sessionsNow: () => request('GET', '/api/local-snapshot', { timeout: 3500 }).then(r => (r.json && r.json.sessions) || []).catch(() => []),
    // forward a JSON API call for a peer session
    forward: (method, p, body, query, timeout) => request(method, p, {
      body: body && body.sid ? { ...body, sid: unprefix(body.sid) } : body,
      query: query && query.sid ? { ...query, sid: unprefix(query.sid) } : query, ...(timeout ? { timeout } : {}),
    }).then(r => r.json),
    // pipe the peer's terminal SSE stream for terminal `id` (with the peer: prefix) into `res`
    async pipeTerm(id, res, onClose) {
      const up = watchStream(await request('GET', '/api/term/' + encodeURIComponent(id.slice(PREFIX.length)), { stream: true, timeout: 0 }));
      res.writeHead(up.statusCode, { 'Content-Type': up.headers['content-type'] || 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
      up.pipe(res);
      onClose(() => up.destroy());
    },
    // raw SSE response of the peer's terminal `id` (with the peer: prefix), for the desktop window's mirror
    openTerm: id => request('GET', '/api/term/' + encodeURIComponent(id.slice(PREFIX.length)), { stream: true, timeout: 0 }).then(up => watchStream(up)),
    // the peer's session pictures (avatars.js): its picks map from the last poll, and one cropped picture as bytes
    avatars: () => (online && last && last.avatars) || null,
    fetchRaw: (p, query) => request('GET', p, { query, stream: true, timeout: 15000 }).then(res => new Promise((ok, no) => {
      const bufs = []; let n = 0; res.on('data', d => { n += d.length; if (n > 30e6) res.destroy(new Error('too big')); else bufs.push(d); });
      res.on('end', () => ok({ status: res.statusCode, type: String(res.headers['content-type'] || ''), buf: Buffer.concat(bufs) })); res.on('error', no);
    })),
    // a file from the other Mac straight to disk (a video the session sent, 2026-12-01): no size cap in memory
    fetchToFile: (p, query, dest, max = 2e9) => request('GET', p, { query: query && query.sid ? { ...query, sid: unprefix(query.sid) } : query, stream: true, timeout: 120000 }).then(res => new Promise((ok, no) => {
      if (res.statusCode !== 200) { res.resume(); return no(new Error('HTTP ' + res.statusCode)); }
      const fs = require('fs'), tmp = dest + '.part', out = fs.createWriteStream(tmp); let n = 0;
      res.on('data', d => { n += d.length; if (n > max) res.destroy(new Error('too big')); });
      res.on('error', e => { out.destroy(); fs.rm(tmp, () => no(e)); });
      out.on('finish', () => fs.rename(tmp, dest, e => e ? no(e) : ok(n))); res.pipe(out);
    })),
    upload: (name, b64) => request('POST', '/api/upload', { body: { name, b64 }, timeout: 30000 }).then(r => r.json),
    termResize: (id, cols, rows) => request('POST', '/api/term/' + encodeURIComponent(id.slice(PREFIX.length)), { body: { resize: { cols, rows } } }).then(r => r.json),
    termWrite: (id, data) => request('POST', '/api/term/' + encodeURIComponent(id.slice(PREFIX.length)), { body: { data } }).then(r => r.json),
  };
}

module.exports = { createPeer, watchStream, PEER_PREFIX: PREFIX };
