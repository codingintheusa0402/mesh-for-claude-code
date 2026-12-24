#!/usr/bin/env python3
"""What is left of the plan limits, when they reset, and when they run out at the current speed. No model calls.

  token_limits.py                      text
  token_limits.py --json [--out FILE]  the same as data (for the Usage view or another script)

It takes no samples itself. It reads the history another job already writes, one line per sample, tab separated:
    2026-12-24 15:24:06 <TAB> weekly=32 <TAB> fable=43 <TAB> five=None <TAB> ...
(settings: tokenMonitor.limitHistory and tokenMonitor.limitStatus in mesh.local.json, or --history / --status).
The reset times come from the status file next to it ({"weekly": {"resets": "12-30 16:00"}, ...}) or from --reset.

What is measured and what is not:
  measured   the percent used (Claude's own number, rounded to a whole percent) and the reset time
  estimate   speed (percent points an hour over the last 1, 6 and 24 hours), the run-out time, and tokens per point
A drop of 5 points or more between two samples is read as a reset; speeds use the samples after it only.
"""
import argparse
import bisect
import json
import os
import sqlite3
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import token_lib as L  # noqa: E402

WINDOWS = (('1h', 3600), ('6h', 6 * 3600), ('24h', 24 * 3600))
LABELS = {'weekly': 'Weekly, all models', 'fable': 'Fable weekly', 'five': '5-hour', 'session': '5-hour'}
STATUS_KEY = {'weekly': 'weekly', 'fable': 'fable', 'five': 'fiveHour', 'session': 'fiveHour'}
RESET_DROP = 5


def read_history(path):
    """[(epoch seconds, {name: percent})], oldest first. Values that are not numbers (None, ok, mesh) are left out."""
    out = []
    try:
        fh = open(path, encoding='utf8', errors='replace')
    except OSError:
        return out
    with fh:
        for line in fh:
            parts = line.rstrip('\n').split('\t')
            if len(parts) < 2:
                continue
            try:
                ts = L.parse_when(parts[0])
            except ValueError:
                continue
            vals = {}
            for p in parts[1:]:
                k, sep, v = p.partition('=')
                if not sep:
                    continue
                try:
                    vals[k.strip()] = float(v)
                except ValueError:
                    continue
            out.append((ts, vals))
    out.sort(key=lambda x: x[0])
    return out


def parse_reset(text, now):
    """'12-30 16:00' (the next such time) or a full 'YYYY-MM-DD HH:MM'. None when unreadable."""
    if not text:
        return None
    text = str(text).strip()
    try:
        return L.parse_when(text, now)
    except ValueError:
        pass
    year = time.localtime(now).tm_year
    for y in (year, year + 1):
        try:
            t = time.mktime(time.strptime('%d-%s' % (y, text), '%Y-%m-%d %H:%M'))
        except ValueError:
            return None
        if t > now - 3600:
            return t
    return None


def segment(points):
    """The samples since the last reset, and when that reset was seen (None if never)."""
    start, seen = 0, None
    for i in range(1, len(points)):
        if points[i][1] <= points[i - 1][1] - RESET_DROP:
            start, seen = i, points[i][0]
    return points[start:], seen


def slope(points):
    """Least-squares percent points per hour through the samples, with the range a whole-percent reading leaves open."""
    n = len(points)
    if n < 2:
        return None
    span = (points[-1][0] - points[0][0]) / 3600.0
    if span < 5 / 60.0:
        return None
    mt = sum(p[0] for p in points) / n
    mp = sum(p[1] for p in points) / n
    den = sum((p[0] - mt) ** 2 for p in points)
    s = sum((p[0] - mt) * (p[1] - mp) for p in points) / den * 3600.0 if den else 0.0
    return {'pts_per_hour': s, 'low': max(0.0, (s * span - 1) / span), 'high': max(0.0, (s * span + 1) / span), 'span_h': span, 'samples': n,
            'points': points[-1][1] - points[0][1]}


def project(used, t_last, sp, resets_at, marks):
    """When each mark and 100 % are reached at this speed, and how that compares with the reset."""
    s = sp['pts_per_hour']
    out = dict(sp)
    out.update(runs_out_at=None, marks={}, at_reset=None, before_reset=None)
    if s <= 0.01:
        out['idle'] = True
        if resets_at:
            out.update(at_reset=used, before_reset=False)
        return out
    out['runs_out_at'] = t_last + (100 - used) / s * 3600
    lo, hi = sp['low'], sp['high']
    out['runs_out_range'] = [t_last + (100 - used) / hi * 3600 if hi > 0 else None, t_last + (100 - used) / lo * 3600 if lo > 0.01 else None]
    for m in marks:
        if used < m:
            out['marks'][str(m)] = t_last + (m - used) / s * 3600
    if resets_at:
        out['at_reset'] = min(999.0, used + s * (resets_at - t_last) / 3600.0)
        out['before_reset'] = out['runs_out_at'] < resets_at
    return out


# ---- tokens per point (needs the usage database) ---------------------------------------------------------------------
class Tokens:
    """Cumulative tokens by model family over time, from the usage database: single replies of this machine (exact times)
    plus the other machine's hourly totals (spread evenly over each hour)."""

    def __init__(self, db_path, since):
        self.t, self.cum, self.scan_at = [], {}, 0.0
        db = L.open_ro(db_path)
        try:
            row = db.execute("SELECT v FROM kv WHERE k = 'scanAt'").fetchone()
            self.scan_at = float(json.loads(row[0])) / 1000.0 if row else 0.0
            ev = [(at / 1000.0, L.family(model), tok) for at, model, tok in
                  db.execute('SELECT at, model, inp + cw + cr + out FROM msgs WHERE at >= ?', ((since - 3600) * 1000,))]
            me = db.execute('SELECT s.machine FROM sessions s JOIN msgs m ON m.sid = s.sid ORDER BY m.at DESC LIMIT 1').fetchone()
            if me:
                for hour, model, tok in db.execute('SELECT hour, model, inp + cw + cr + out FROM usage WHERE machine != ? AND hour >= ?', (me[0], int(since // 3600) - 1)):
                    for k in range(12):                                  # five-minute slices
                        ev.append((hour * 3600 + k * 300 + 150, L.family(model), tok / 12.0))
        finally:
            db.close()
        ev.sort()
        run = {}
        for at, fam, tok in ev:
            if fam == 'other':
                continue
            fam = 'fable' if fam == 'mythos' else fam
            run[fam] = run.get(fam, 0.0) + tok
            self.t.append(at)
            for f in ('fable', 'opus', 'sonnet', 'haiku'):
                self.cum.setdefault(f, []).append(run.get(f, 0.0))

    def upto(self, ts):
        i = bisect.bisect_right(self.t, ts) - 1
        return {f: (v[i] if i >= 0 else 0.0) for f, v in self.cum.items()}

    def between(self, a, b, fams=None):
        x, y = self.upto(a), self.upto(b)
        return sum(y[f] - x[f] for f in y if fams is None or f in fams)


def per_point(tokens, name, pts):
    """Tokens per percent point over the stretch of samples with the most movement the database covers."""
    pts = [p for p in pts if p[0] <= tokens.scan_at]
    if len(pts) < 2:
        return None
    dp = pts[-1][1] - pts[0][1]
    if dp < 3:
        return None
    fams = ('fable',) if name == 'fable' else None
    d = tokens.between(pts[0][0], pts[-1][0], fams)
    if d <= 0:
        return None
    return {'value': d / dp, 'low': d / (dp + 1), 'high': d / max(1.0, dp - 1), 'points': dp, 'from': pts[0][0], 'to': pts[-1][0],
            'tokens': d, 'counts': 'Fable tokens' if fams else 'tokens of all models', 'estimate': True, 'rough': dp < 10}


def solve(A, b, min_pivot=0.05):
    """Solve the least-squares equations A x = b. None when one column is almost a mix of the others (what is left of it
    after taking them out is under min_pivot of its size): the weights then cannot be told apart."""
    n = len(b)
    M = [row[:] + [b[i]] for i, row in enumerate(A)]
    for i in range(n):
        if A[i][i] <= 0 or M[i][i] < min_pivot * A[i][i]:
            return None
        for r in range(n):
            if r != i:
                f = M[r][i] / M[i][i]
                for c in range(i, n + 1):
                    M[r][c] -= f * M[i][c]
    return [M[i][n] / M[i][i] for i in range(n)]


def family_weights(tokens, pts):
    """Tokens of each model family that make one percent point, fitted on the samples (least squares with a constant, no
    negative weights). Needs at least 8 samples and 15 points of movement, and a model mix that changed over the samples:
    when the families always grew together the answer is None, because their weights cannot be told apart. A family under
    3 % of the tokens is left out."""
    pts = [p for p in pts if p[0] <= tokens.scan_at]
    if len(pts) < 8 or pts[-1][1] - pts[0][1] < 15:
        return None
    base = tokens.upto(pts[0][0])
    rows = [({f: (v - base[f]) / 1e6 for f, v in tokens.upto(t).items()}, p - pts[0][1]) for t, p in pts]
    total = sum(rows[-1][0].values()) or 1.0
    fams = [f for f in ('fable', 'opus', 'sonnet', 'haiku') if rows[-1][0].get(f, 0) / total >= 0.03]
    y, w, dropped = [r[1] for r in rows], None, []
    while fams:
        cols = [[1.0] * len(rows)] + [[r[0][f] for r in rows] for f in fams]
        A = [[sum(a * b for a, b in zip(ca, cb)) for cb in cols] for ca in cols]
        w = solve(A, [sum(a * b for a, b in zip(c, y)) for c in cols])
        if w is None:
            return None
        neg = [f for f, x in zip(fams, w[1:]) if x <= 0]
        if not neg:
            break
        dropped += neg
        fams = [f for f in fams if f not in neg]
    if not fams or w is None:
        return None
    miss = sum(abs(w[0] + sum(x * r[0][f] for f, x in zip(fams, w[1:])) - r[1]) for r in rows) / len(rows)
    return {'tokens_per_point': {f: 1e6 / x for f, x in zip(fams, w[1:])}, 'not_fitted': dropped, 'samples': len(pts),
            'span_h': (pts[-1][0] - pts[0][0]) / 3600.0, 'points': pts[-1][1] - pts[0][1], 'avg_miss_points': miss, 'estimate': True}


# ---- the whole picture --------------------------------------------------------------------------------------------------
def limits(history, status=None, resets=None, db_path=None, marks=(85, 90), now=None):
    now = time.time() if now is None else now
    H = read_history(history) if isinstance(history, str) else list(history)
    H = [h for h in H if h[0] <= now + 60]
    st = (L.read_json(status, {}) if isinstance(status, str) else status) or {}
    out = {'at': now, 'samples': len(H), 'first': H[0][0] if H else None, 'last': H[-1][0] if H else None, 'limits': [], 'notes': [], 'weights': None}
    if not H:
        out['notes'].append('No limit samples yet.')
        return out
    age = (now - H[-1][0]) / 60.0
    out['last_age_min'] = age
    if age > 45:
        out['notes'].append('The last sample is %d minutes old: the sampler may have stopped.' % age)
    names = []
    for _, v in H:
        for k in v:
            if k not in names:
                names.append(k)
    tokens = None
    if db_path:
        try:
            tokens = Tokens(db_path, H[max(0, len(H) - 2000)][0])
        except (sqlite3.Error, OSError, ValueError) as e:
            out['notes'].append('Tokens per point left out: the usage database could not be read (%s).' % e)
    last_names = set(H[-1][1])
    for name in names:
        pts_all = [(t, v[name]) for t, v in H if name in v]
        seg, reset_seen = segment(pts_all)
        t_last, used = seg[-1]
        r = (resets or {}).get(name)
        if r is None:
            r = parse_reset(((st.get(STATUS_KEY.get(name, name)) or {}) if isinstance(st.get(STATUS_KEY.get(name, name)), dict) else {}).get('resets'), now)
        e = {'name': name, 'label': LABELS.get(name, name), 'used': used, 'left': max(0.0, 100 - used), 'at': t_last, 'resets_at': r,
             'reset_seen_at': reset_seen, 'reported_now': name in last_names, 'speed': {}, 'tokens_per_point': None, 'tokens_left': None}
        for wname, wsec in WINDOWS:
            sp = slope([p for p in seg if p[0] >= t_last - wsec])
            if sp:
                sp['short'] = sp['span_h'] < 0.5 * wsec / 3600.0
                e['speed'][wname] = project(used, t_last, sp, r, marks)
        if tokens is not None:
            best = None
            for wname, wsec in WINDOWS + (('all', 10 ** 9),):
                pp = per_point(tokens, name, [p for p in seg if p[0] >= t_last - wsec])
                if pp and (best is None or pp['points'] > best['points']):
                    best = dict(pp, window=wname)
            if best:
                e['tokens_per_point'] = best
                e['tokens_left'] = {'value': e['left'] * best['value'], 'low': e['left'] * best['low'], 'high': e['left'] * best['high'], 'estimate': True}
            if name == 'weekly':
                out['weights'] = family_weights(tokens, seg)
        out['limits'].append(e)
    return out


def dur(sec):
    sec = abs(sec)
    if sec < 5400:
        return '%d min' % round(sec / 60)
    if sec < 48 * 3600:
        return '%.1f h' % (sec / 3600)
    return '%d d %d h' % (sec // 86400, (sec % 86400) // 3600)


def when(ts, now):
    return time.strftime('%H:%M' if L.day_of(ts) == L.day_of(now) else '%m-%d %H:%M', time.localtime(ts))


def render(R):
    now = R['at']
    if not R['samples']:
        return 'Limits: no samples yet.'
    out = ['Limits, from %d samples (%s to %s, the last one %s ago). Percent used and reset times are what Claude reports. Speeds, run-out times and tokens per point are estimates.' % (
        R['samples'], L.hm(R['first']), when(R['last'], now), dur(now - R['last']))]
    out += R['notes']
    for e in R['limits']:
        head = '%s: %d %% used, %d %% left.' % (e['label'], round(e['used']), round(e['left']))
        if not e['reported_now']:
            head += ' Not in the newest sample (last seen %s).' % when(e['at'], now)
        if e['resets_at']:
            head += ' Resets %s (in %s).' % (L.hm(e['resets_at']), dur(e['resets_at'] - now))
        if e['reset_seen_at']:
            head += ' A reset was seen at %s; speeds use the samples after it.' % when(e['reset_seen_at'], now)
        out.append(head)
        if not e['speed']:
            out.append('  Not enough samples since %s for a speed yet.' % when(e['reset_seen_at'] or R['first'], now))
        prev = None
        for wname, _ in WINDOWS:
            s = e['speed'].get(wname)
            if not s:
                continue
            sig = (s['samples'], round(s['span_h'], 3))
            if sig == prev:
                out.append('  last %s: same samples as above (the history since %s is only %s long).' % (wname.replace('h', ' h'), 'the reset' if e['reset_seen_at'] else 'the start', dur(s['span_h'] * 3600)))
                continue
            prev = sig
            line = '  last %s: ' % wname.replace('h', ' h')
            if s.get('idle'):
                line += 'no measurable use.'
            else:
                line += '%.1f points an hour (%.1f to %.1f%s). ' % (s['pts_per_hour'], s['low'], s['high'], ', only %s of samples' % dur(s['span_h'] * 3600) if s['short'] else '')
                line += ''.join('%g %% at %s, ' % (float(m), when(t, now)) for m, t in sorted(s['marks'].items(), key=lambda kv: float(kv[0])))
                line += '100 %% at %s' % when(s['runs_out_at'], now)
                if s['before_reset'] is True:
                    line += ': %s before the reset.' % dur(e['resets_at'] - s['runs_out_at'])
                elif s['before_reset'] is False:
                    line += ', which is after the reset (about %d %% used by then).' % round(min(100, s['at_reset']))
                else:
                    line += '.'
            out.append(line)
        pp = e['tokens_per_point']
        if pp:
            out.append('  About %s %s a point at the model mix of that stretch (%s to %s, from %d points between %s and %s%s), so about %s are left. Estimate.' % (
                L.tok(pp['value']), pp['counts'], L.tok(pp['low']), L.tok(pp['high']), round(pp['points']), when(pp['from'], now), when(pp['to'], now),
                ', rough' if pp['rough'] else '', L.tok(e['tokens_left']['value'])))
    w = R.get('weights')
    if w:
        parts = ['%s %s tokens' % (L.tok(v), f.capitalize()) for f, v in sorted(w['tokens_per_point'].items(), key=lambda kv: kv[1])]
        out.append('One weekly point is about ' + ', or '.join(parts) + ' (fit on %d samples over %s, average miss %.1f points%s). Estimate.' % (
            w['samples'], dur(w['span_h'] * 3600), w['avg_miss_points'], ''.join('; %s could not be fitted' % f.capitalize() for f in w['not_fitted'])))
    return '\n'.join(out)


def main(argv=None):
    ap = argparse.ArgumentParser(description='Plan limits: what is left, when they reset, when they run out at the current speed.')
    ap.add_argument('--history', default=L.expand(L.setting('limitHistory')), help='the sample history (tab separated)')
    ap.add_argument('--status', default=L.expand(L.setting('limitStatus')), help='JSON with the reset times; default: status.json next to the history')
    ap.add_argument('--reset', action='append', default=[], help='name=YYYY-MM-DD HH:MM, overrides the status file (repeatable)')
    ap.add_argument('--db', default=None, help='usage database for tokens per point (default: the app data folder)')
    ap.add_argument('--no-tokens', action='store_true', help='leave tokens per point out')
    ap.add_argument('--marks', default='85,90', help='percent marks to time, comma separated')
    ap.add_argument('--now', help='pretend it is this time (tests)')
    ap.add_argument('--json', action='store_true')
    ap.add_argument('--out', help='also write the data to this file')
    a = ap.parse_args(argv)
    if not a.history:
        ap.error('no history: pass --history or set tokenMonitor.limitHistory in mesh.local.json')
    now = L.parse_when(a.now) if a.now else time.time()
    status = a.status or os.path.join(os.path.dirname(a.history), 'status.json')
    resets = {}
    for r in a.reset:
        k, _, v = r.partition('=')
        resets[k.strip()] = parse_reset(v, now)
    db = None if a.no_tokens else (a.db or L.usage_db_path())
    if db and not os.path.exists(db):
        db = None
    R = limits(a.history, status, resets, db, tuple(float(x) for x in a.marks.split(',') if x.strip()), now)
    if a.out:
        L.write_json(a.out, R)
    if a.json:
        json.dump(R, sys.stdout, indent=1)
        print()
    else:
        print(render(R))
    return 0


if __name__ == '__main__':
    sys.exit(main())
