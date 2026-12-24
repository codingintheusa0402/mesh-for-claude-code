// Reads Claude Code transcripts (one JSON line per event) in pieces instead of whole (2026-12-25). A long session's file has
// hundreds of MB: read in one piece it cost up to 900 MB of memory and a second of standstill, each time, and above 512 MB it
// failed (a string cannot be longer). Everything here throws when the file cannot be read; callers decide what that means.
'use strict';
const fs = require('fs');
const PIECE = 4 << 20;

// Calls on(line) for every line from byte `from` on that contains `needle` (a Buffer; null = every line). Returns the offset
// behind the last complete line. An unfinished last line is passed on too, but not counted as read.
function scan(file, from, needle, on) {
  const fd = fs.openSync(file, 'r'); let buf = Buffer.allocUnsafe(PIECE), pos = from;
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, pos); if (!n) return pos;
      const cut = buf.lastIndexOf(10, n - 1), whole = cut >= 0;
      if (!whole && n === buf.length) { buf = Buffer.allocUnsafe(buf.length * 2); continue; }      // one line longer than the piece: take a larger one
      const end = whole ? cut + 1 : n, piece = buf.subarray(0, end);
      if (needle) for (let i = piece.indexOf(needle); i >= 0;) {
        let b = piece.indexOf(10, i); if (b < 0) b = end;
        on(piece.toString('utf8', i ? piece.lastIndexOf(10, i) + 1 : 0, b)); i = piece.indexOf(needle, b);
      } else for (let a = 0; a < end;) { let b = piece.indexOf(10, a); if (b < 0) b = end; if (b > a) on(piece.toString('utf8', a, b)); a = b + 1; }
      if (!whole) return pos;
      pos += end;
    }
  } finally { fs.closeSync(fd); }
}

const dateOf = l => { const m = /"timestamp":"([^"]+)"/.exec(l); return m ? Date.parse(m[1]) || 0 : 0; };

// The start of a line near the end of the file from which on everything since a time is found: 4 MB back, then 16, 64 ... until the
// first five dated lines there are all older (a minute of slack, and five of them, because two writers can mix up the order a little).
function startFor(file, since) {
  const size = fs.statSync(file).size, fd = fs.openSync(file, 'r');
  try {
    for (let back = PIECE; back < size; back *= 4) {
      const buf = Buffer.allocUnsafe(Math.min(PIECE, back)), n = fs.readSync(fd, buf, 0, buf.length, size - back), first = buf.indexOf(10);
      if (first < 0 || first >= n - 1) continue;
      let older = 0;
      for (let a = first + 1; a < n && older >= 0 && older < 5;) { const b = buf.indexOf(10, a); if (b < 0 || b >= n) break; const t = dateOf(buf.toString('utf8', a, Math.min(b, a + 65536))); if (t) older = t < since - 60e3 ? older + 1 : -1; a = b + 1; }
      if (older === 5) return size - back + first + 1;
    }
  } finally { fs.closeSync(fd); }
  return 0;
}
// on(line, time) for every line written since a time that contains `needle`. Where to start is found once per file and time, at the first
// look, and kept: a transcript only grows, and old lines that are written again later (a resume, a compact) must not move the start.
const starts = new Map();
function linesSince(file, since, needle, on) {
  since = +since || 0; const k = file + '\0' + since, st = fs.statSync(file); let c = starts.get(k);
  if (!c || c.ino !== st.ino || st.size < c.size) c = { ino: st.ino, start: startFor(file, since) };
  c.size = st.size; starts.delete(k); starts.set(k, c); if (starts.size > 200) starts.delete(starts.keys().next().value);
  scan(file, c.start, needle, l => { const t = dateOf(l); if (t && t >= since) on(l, t); });
}

// The last wake-up a session has set for itself (its /loop): { last: the tool call's input or null, at }. Remembers per file how
// far it has read, so a look at an unchanged file costs nothing and a grown one costs its new lines. The last bytes it has read are
// compared first: a file that was written anew in the same place is read from its beginning.
const seen = new Map(), WAKE = Buffer.from('"ScheduleWakeup"');
const before = (file, pos) => { const b = Buffer.alloc(Math.min(256, pos)), fd = fs.openSync(file, 'r'); try { fs.readSync(fd, b, 0, b.length, pos - b.length); } finally { fs.closeSync(fd); } return b; };
function lastWakeup(file) {
  const st = fs.statSync(file); let c = seen.get(file);
  if (!c || c.ino !== st.ino || st.size < c.pos || (c.pos && c.mtime !== st.mtimeMs && !before(file, c.pos).equals(c.tail))) c = { ino: st.ino, pos: 0, last: null, at: 0 };
  if (st.size > c.pos) c.pos = scan(file, c.pos, WAKE, l => {
    try { const j = JSON.parse(l); for (const b of j.message.content || []) if (b.type === 'tool_use' && b.name === 'ScheduleWakeup') { c.last = b.input || null; c.at = Date.parse(j.timestamp) || 0; } } catch { }
  });
  if (c.mtime !== st.mtimeMs) { c.mtime = st.mtimeMs; c.tail = before(file, c.pos); }
  seen.delete(file); seen.set(file, c); if (seen.size > 100) seen.delete(seen.keys().next().value);
  return { last: c.last, at: c.at };
}

module.exports = { scan, linesSince, lastWakeup, _seen: seen };
