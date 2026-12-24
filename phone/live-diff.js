// The live stream to the phone. The whole picture of all sessions (about 150 KB) used to go out every second, half a gigabyte an hour.
// A page that can read changes (/api/events?d=1) gets it once and after that only what is different (about 4 KB).
// split + diff run in phone-server.js, start + apply + picture in the page.
(function (root, make) { if (typeof module !== 'undefined' && module.exports) module.exports = make(); else root.LiveDiff = make(); })(this, () => {
  // a session is known by its id; the same id twice (one on each Mac) becomes "id" and "id#2"
  const keyer = () => { const seen = new Map(); return s => { const sid = String((s && s.sid) || ''), n = (seen.get(sid) || 0) + 1; seen.set(sid, n); return n > 1 ? sid + '#' + n : sid; }; };
  const texts = o => { const m = new Map(); for (const k of Object.keys(o || {})) { const t = JSON.stringify(o[k]); if (t !== undefined) m.set(k, t); } return m; };
  function split(v) {
    const { sessions, ...rest } = v, key = keyer(), ses = new Map();
    for (const s of sessions || []) ses.set(key(s), texts(s));
    return { top: texts(rest), ses, order: JSON.stringify([...ses.keys()]) };
  }
  const NONE = new Map();
  const fields = (a, b) => ({ set: [...b].filter(([k, t]) => a.get(k) !== t).map(([k, t]) => JSON.stringify(k) + ':' + t).join(','), gone: [...a.keys()].filter(k => !b.has(k)) });
  // k / kd: fields set and removed; o: the sessions in order, when that changed; u / x: fields set and removed per session
  function diff(a, b) {
    const out = [], T = fields(a.top, b.top), u = [], x = [];
    if (T.set) out.push('"k":{' + T.set + '}'); if (T.gone.length) out.push('"kd":' + JSON.stringify(T.gone));
    if (a.order !== b.order) out.push('"o":' + b.order);
    for (const [id, m] of b.ses) { const F = fields(a.ses.get(id) || NONE, m), i = JSON.stringify(id) + ':'; if (F.set) u.push(i + '{' + F.set + '}'); if (F.gone.length) x.push(i + JSON.stringify(F.gone)); }
    if (u.length) out.push('"u":{' + u.join(',') + '}'); if (x.length) out.push('"x":{' + x.join(',') + '}');
    return '{' + out.join(',') + '}';
  }
  function start(full) { const { sessions, ...top } = full, key = keyer(); return { top, ses: new Map((sessions || []).map(s => [key(s), s])) }; }
  function apply(st, d) {
    Object.assign(st.top, d.k); for (const k of d.kd || []) delete st.top[k];
    if (d.o) st.ses = new Map(d.o.map(id => [id, st.ses.get(id) || {}]));
    for (const [id, f] of Object.entries(d.u || {})) Object.assign(st.ses.get(id), f);        // an unknown id throws: the page then asks for a whole picture
    for (const [id, l] of Object.entries(d.x || {})) for (const k of l) delete st.ses.get(id)[k];
    return st;
  }
  // always a copy: what the page sorts or marks in it must not come back with the next change
  const copy = typeof structuredClone === 'function' ? structuredClone : o => JSON.parse(JSON.stringify(o));
  const picture = st => copy({ ...st.top, sessions: [...st.ses.values()] });
  return { split, diff, start, apply, picture };
});
