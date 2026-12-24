#!/usr/bin/env python3
"""Token use since a time, by session, model, sub-agent, task or hour. Measured from the usage records. No model calls.

  token_report.py --since "2026-12-24 15:00"            by session and model, sub-agents shown separately
  token_report.py --since 6h --by session                one row per session
  token_report.py --since 15:00 --by session,agent       each sub-agent, with what it was asked to do
  token_report.py --since 2d --by task --top 20          heaviest prompts and sub-agents
  token_report.py --since 1d --by hour,family
  token_report.py --since 15:00 --check                  compare the database with the raw logs
  token_report.py --since 15:00 --json

--by takes any of: session, sid, model, family, part (main or sub-agents), agent, task, hour, day.
A "task" is not in the records. It is shown as one prompt of the main thread or one sub-agent, which is an estimate
of where a task starts and ends.

Source: the app's usage database (read-only, refreshed every 5 minutes) or, when that is missing or stale, the raw Claude
Code logs (--source raw forces it). Both count each API reply once. Numbers are tokens as logged: input, cache write,
cache read and output are kept apart because they weigh very differently on a plan limit.
"""
import argparse
import json
import os
import sqlite3
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import token_lib as L  # noqa: E402

DIMS = ('session', 'sid', 'model', 'family', 'part', 'agent', 'task', 'hour', 'day')
KEEP_DAYS = 40                      # the database keeps single replies this long (usage-core.js KEEP_MS)


def human_text(j):
    """The typed text of a user line ('' for tool results, meta lines and wrapped system text): the app's own rule."""
    if j.get('isMeta'):
        return ''
    c = (j.get('message') or {}).get('content')
    if isinstance(c, str):
        t = c
    elif isinstance(c, list):
        t = next((b.get('text') or '' for b in c if isinstance(b, dict) and b.get('type') == 'text'), '')
    else:
        t = ''
    return '' if t.startswith('<') else t


def snippet(text, n=60):
    t = ' '.join(str(text or '').split())
    return t if len(t) <= n else t[:n - 1] + '…'


def prompt_at(path, pos):
    """The prompt that starts at byte `pos` of a log, read now (never stored)."""
    if not path or pos is None:
        return ''
    try:
        with open(path, 'rb') as fh:
            fh.seek(pos)
            raw = fh.read(256 * 1024)
        k = raw.find(b'\n')
        return human_text(json.loads(raw[:k] if k >= 0 else raw))
    except (OSError, ValueError):
        return ''


# ---- the two sources: both return records (ts, sid, model, input, cache write, cache read, output, log path, prompt position) ----
def from_db(db, since, until):
    rows = db.execute('SELECT m.at, m.sid, m.model, m.inp, m.cw, m.cr, m.out, f.path, m.turn FROM msgs m LEFT JOIN files f ON f.id = m.file '
                      'WHERE m.at >= ? AND m.at < ?', (since * 1000, until * 1000)).fetchall()
    return [(at / 1000.0, sid, model, inp, cw, cr, out, path or '', turn) for at, sid, model, inp, cw, cr, out, path, turn in rows]


def from_raw(root, since, until, names=None, prompts=None):
    """Scan the logs touched since `since`. Each reply id counts once: first owner, latest counts (the database's rule)."""
    seen, cwds = {}, {}
    for path, size, mtime, sid, agent in L.transcripts(root, since_mtime=since - 60):
        turn = 0
        for line, off in L.read_lines(path, 0, size):
            kind = L.line_kind(line)
            if kind == 'assistant':
                r = L.reply_of(line)
                if not r:
                    continue
                rid, j, m, u = r
                ts = L.iso_ts(j.get('timestamp'))
                if not ts or L.foreign(j.get('cwd')):
                    continue
                if names is not None and sid not in names and j.get('cwd'):
                    cwds[sid] = j['cwd']
                old = seen.get(rid)
                seen[rid] = (old[0], old[1], old[2]) + u[:4] + (old[7], old[8]) if old else (ts, sid, m['model']) + u[:4] + (path, turn)
            elif kind == 'user' and not agent and len(line) < 2_000_000 and b'"tool_use_id"' not in line:
                try:
                    j = json.loads(line)
                except ValueError:
                    continue
                t = human_text(j) if j.get('type') == 'user' else ''
                if t:
                    turn = off - len(line) - 1
                    if prompts is not None:
                        prompts[(path, turn)] = t
            elif names is not None and kind in ('custom-title', 'ai-title', 'agent-name') and not agent:
                try:
                    j = json.loads(line)
                except ValueError:
                    continue
                t = j.get('customTitle') or j.get('agentName') or j.get('aiTitle')
                if t and (kind != 'ai-title' or sid not in names):
                    names[sid] = t
    if names is not None:                                         # no title in the log: the folder's name and the id's start
        for sid, cwd in cwds.items():
            names.setdefault(sid, '%s %s' % (os.path.basename(cwd.rstrip('/')) or 'Session', sid[:4]))
    return [r for r in seen.values() if since <= r[0] < until]


# ---- grouping -------------------------------------------------------------------------------------------------------
class Namer:
    def __init__(self, names, prompts, show_text=True):
        self.names, self.prompts, self.show_text, self._meta = names, prompts, show_text, {}

    def agent(self, path):
        if '/subagents/' not in path.replace(os.sep, '/'):
            return ''
        if path not in self._meta:
            m = L.agent_meta(path)
            aid = os.path.basename(path)[:-6].replace('agent-', '')[:7]
            self._meta[path] = 'agent %s %s: %s' % (aid, m.get('agentType') or '?', snippet(m.get('description') or 'no description on record', 48))
        return self._meta[path]

    def task(self, rec):
        ts, sid, model, inp, cw, cr, out, path, turn = rec
        a = self.agent(path)
        if a:
            return '%s | %s' % (self.names.get(sid, sid[:8]), a)
        key = (path, turn)
        if key not in self.prompts:
            self.prompts[key] = prompt_at(path, turn) if turn else ''
        text = snippet(self.prompts[key], 60) if self.show_text else ''
        return '%s | prompt at byte %s%s' % (self.names.get(sid, sid[:8]), turn or 0, (': ' + text) if text else '')

    def value(self, dim, rec):
        ts, sid, model, inp, cw, cr, out, path, turn = rec
        if dim == 'session':
            return self.names.get(sid, sid[:8])
        if dim == 'sid':
            return sid
        if dim == 'model':
            return str(model).replace('claude-', '')
        if dim == 'family':
            return L.family(model)
        if dim == 'part':
            return 'sub-agents' if self.agent(path) else 'main'
        if dim == 'agent':
            return self.agent(path) or 'main thread'
        if dim == 'task':
            return self.task(rec)
        if dim == 'hour':
            return time.strftime('%m-%d %H:00', time.localtime(ts))
        if dim == 'day':
            return L.day_of(ts)
        raise ValueError(dim)


def group(recs, dims, namer):
    agg = {}
    for rec in recs:
        key = tuple(namer.value(d, rec) for d in dims)
        a = agg.get(key)
        if a is None:
            a = agg[key] = [0, 0, 0, 0, 0, rec[0]]
        a[0] += 1
        a[1] += rec[3]; a[2] += rec[4]; a[3] += rec[5]; a[4] += rec[6]
        a[5] = min(a[5], rec[0])
    return agg


def report(since, until=None, by=('session', 'model', 'part'), source='auto', db_path=None, root=None, stale_min=15, show_text=True, now=None):
    now = time.time() if now is None else now
    until = now + 1 if until is None else until
    db_path, root = db_path or L.usage_db_path(), root or L.projects_dir()
    names, prompts, notes, scan_at, db, used = {}, {}, [], 0, None, source
    if source in ('auto', 'db'):
        try:
            if not os.path.exists(db_path):
                raise sqlite3.Error('no usage database at this path')
            db = L.open_ro(db_path)
            row = db.execute("SELECT v FROM kv WHERE k = 'scanAt'").fetchone()
            scan_at = float(json.loads(row[0])) / 1000.0 if row else 0
            names = L.session_names(db)
        except (sqlite3.Error, ValueError, TypeError) as e:
            if source == 'db':
                raise SystemExit('cannot read the usage database (%s): %s' % (db_path, e))
            db = None
    if source == 'auto':
        fresh = db is not None and scan_at and (min(now, until) - scan_at) <= stale_min * 60
        used = 'db' if fresh else 'raw'
        if not fresh:
            notes.append('The usage database is %s, so the raw logs were read.' % ('missing' if db is None else 'older than %d minutes (last scan %s)' % (stale_min, L.hm(scan_at) if scan_at else 'never')))
    if used == 'db':
        recs = from_db(db, since, until)
        if since < now - KEEP_DAYS * 86400:
            notes.append('The database keeps single replies for %d days; older use is missing from this report.' % KEEP_DAYS)
    else:
        raw_names = {}
        recs = from_raw(root, since, until, raw_names, prompts)
        for k, v in raw_names.items():
            names.setdefault(k, v)
    namer = Namer(names, prompts, show_text)
    agg = group(recs, by, namer)
    rows = []
    for key, a in agg.items():
        r = dict(zip(by, key))
        r.update(replies=a[0], input=a[1], cache_write=a[2], cache_read=a[3], output=a[4], total=a[1] + a[2] + a[3] + a[4], first=a[5])
        rows.append(r)
    rows.sort(key=lambda r: (-r['total'], str([r[d] for d in by])))
    T = {k: sum(r[k] for r in rows) for k in ('replies', 'input', 'cache_write', 'cache_read', 'output', 'total')}
    other = None
    if db is not None:                                          # the other machine's share: hourly totals only
        try:
            me = db.execute('SELECT s.machine FROM sessions s JOIN msgs m ON m.sid = s.sid ORDER BY m.at DESC LIMIT 1').fetchone()
            if me:
                h0 = int(since // 3600) + (1 if since % 3600 else 0)
                o = db.execute('SELECT machine, SUM(inp + out + cr + cw) FROM usage WHERE machine != ? AND hour >= ? AND hour < ? GROUP BY machine', (me[0], h0, int(until // 3600) + 1)).fetchall()
                other = [{'machine': m, 'total': t, 'from_hour': h0 * 3600} for m, t in o if t]
        except sqlite3.Error:
            other = None
    if db is not None:
        db.close()
    return {'since': since, 'until': min(until, now), 'by': list(by), 'source': 'usage database' if used == 'db' else 'raw logs', 'scan_at': scan_at,
            'measured': True, 'task_is_estimate': 'task' in by, 'totals': T, 'rows': rows, 'other_machines': other or [], 'notes': notes}


def check(since, until, db_path, root, now=None):
    """Do the database and the raw logs agree for this window? Returns (ok, text)."""
    a = report(since, until, ('sid', 'model'), 'db', db_path, root, now=now)
    scan = (a['scan_at'] or (now or time.time())) - 600            # the database knows nothing after its last scan; a long reply is
                                                                   # logged minutes after its timestamp, so stop 10 minutes before it
    until = min(until or scan, scan)
    a = report(since, until, ('sid', 'model'), 'db', db_path, root, now=now)
    b = report(since, until, ('sid', 'model'), 'raw', db_path, root, now=now)
    ka = {(r['sid'], r['model']): (r['replies'], r['total']) for r in a['rows']}
    kb = {(r['sid'], r['model']): (r['replies'], r['total']) for r in b['rows']}
    diff = [(k, ka.get(k), kb.get(k)) for k in sorted(set(ka) | set(kb)) if ka.get(k) != kb.get(k)]
    head = 'Window %s to %s. Database: %d replies, %d tokens. Raw logs: %d replies, %d tokens.' % (
        L.hm(since), L.hm(until), a['totals']['replies'], a['totals']['total'], b['totals']['replies'], b['totals']['total'])
    if not diff:
        return True, head + ' They agree for every session and model.'
    lines = [head, '%d session and model pairs differ (database, raw logs):' % len(diff)]
    lines += ['  %s %s: %s vs %s' % (k[0][:8], k[1], x, y) for k, x, y in diff[:15]]
    return False, '\n'.join(lines)


def render(R, top=40):
    T, by = R['totals'], R['by']
    mins = max(0, (R['until'] - R['since']) / 60)
    span = '%d min' % mins if mins < 180 else '%.1f h' % (mins / 60) if mins < 72 * 60 else '%.1f days' % (mins / 1440)
    src = R['source'] + (', last scan %s' % time.strftime('%H:%M', time.localtime(R['scan_at'])) if R['source'] == 'usage database' and R['scan_at'] else '')
    out = ['Token use %s to %s (%s). Source: %s. Measured from the usage records, each reply counted once.' % (L.hm(R['since']), L.hm(R['until']), span, src),
           'Total %s tokens in %d replies: input %s, cache write %s, cache read %s, output %s.' % (
               L.tok(T['total']), T['replies'], L.tok(T['input']), L.tok(T['cache_write']), L.tok(T['cache_read']), L.tok(T['output']))]
    if R['task_is_estimate']:
        out.append('Task = one prompt of the main thread or one sub-agent. The records hold no task, so this grouping is an estimate.')
    out += R['notes']
    out.append('%9s %5s %7s %7s %8s %8s %7s  %s' % ('total', 'share', 'replies', 'input', 'cache-w', 'cache-r', 'output', ' / '.join(by)))
    for r in R['rows'][:top]:
        out.append('%9s %4.0f%% %7d %7s %8s %8s %7s  %s' % (L.tok(r['total']), 100.0 * r['total'] / max(1, T['total']), r['replies'], L.tok(r['input']),
                                                            L.tok(r['cache_write']), L.tok(r['cache_read']), L.tok(r['output']), ' / '.join(str(r[d]) for d in by)))
    if len(R['rows']) > top:
        rest = R['rows'][top:]
        out.append('%9s %4.0f%% %7d  %d more rows' % (L.tok(sum(r['total'] for r in rest)), 100.0 * sum(r['total'] for r in rest) / max(1, T['total']), sum(r['replies'] for r in rest), len(rest)))
    for o in R['other_machines']:
        out.append('Not in the rows above: %s used %s tokens since %s (hourly totals from that machine; sub-agents and tasks are not separable).' % (o['machine'], L.tok(o['total']), L.hm(o['from_hour'])))
    return '\n'.join(out)


def main(argv=None):
    ap = argparse.ArgumentParser(description='Token use since a time, by session, model, sub-agent, task or hour.')
    ap.add_argument('--since', required=True, help='"YYYY-MM-DD HH:MM", "HH:MM" (today), or 90m / 6h / 2d ago')
    ap.add_argument('--until', help='same forms; default now')
    ap.add_argument('--by', default='session,model,part', help='comma list of: ' + ', '.join(DIMS))
    ap.add_argument('--top', type=int, default=40)
    ap.add_argument('--source', choices=('auto', 'db', 'raw'), default='auto')
    ap.add_argument('--db', help='usage database (default: the app data folder)')
    ap.add_argument('--projects', help='Claude Code logs folder (default ~/.claude/projects)')
    ap.add_argument('--stale-min', type=int, default=15, help='auto: read the raw logs when the database is older than this')
    ap.add_argument('--no-text', action='store_true', help='do not print prompt text for --by task')
    ap.add_argument('--json', action='store_true')
    ap.add_argument('--check', action='store_true', help='compare the database with the raw logs for the window')
    a = ap.parse_args(argv)
    by = tuple(x.strip() for x in a.by.split(',') if x.strip())
    bad = [d for d in by if d not in DIMS]
    if bad or not by:
        ap.error('--by takes: ' + ', '.join(DIMS))
    since = L.parse_when(a.since)
    until = L.parse_when(a.until) if a.until else None
    if a.check:
        ok, text = check(since, until, a.db, a.projects)
        print(text)
        return 0 if ok else 1
    R = report(since, until, by, a.source, a.db, a.projects, a.stale_min, not a.no_text)
    if a.json:
        json.dump(R, sys.stdout, indent=1, ensure_ascii=False)
        print()
    else:
        print(render(R, a.top))
    return 0


if __name__ == '__main__':
    sys.exit(main())
