#!/usr/bin/env python3
"""Token monitor: one run = one pass. A plain script: no model calls, no network. Meant to run every 30 minutes (launchd).

  token_monitor.py [--config FILE] [--state DIR] [--dry-run] [--no-scan]

One pass:
  1. reads the limit samples (token_limits: used, left, reset, run-out at the current speed: the speed and run-out are estimates),
  2. reads today's use by session and model (token_report: the app's usage database, or the raw logs when it is stale: measured),
  3. scans what is new in the logs and runs the waste detectors over yesterday and today (token_waste),
  4. keeps an alert-once ledger: each flag (kind + session) alerts at most once per 24 h and never again while it stays open;
     a flag that clears is closed. Alerts go out through the command in the config (digest level only; this script refuses a
     command that asks for a critical alert),
  5. the one safe automatic fix: writes the flagged sessions into the flags file the app's routing nudge and Usage view read
     (only kinds a session can fix itself, never protected sessions, only after nudge.notBefore),
  6. writes status.txt (10 lines at most) and status.json in the state folder.

Config (JSON, every key optional):
  {"stateDir": "~/.mesh/token-monitor", "projects": "~/.claude/projects", "usageDb": "<app data>/usage.sqlite",
   "history": "<limit samples .tsv>", "status": "<status.json with reset times; default next to history>",
   "protected": ["regex", ...],                 sessions never nudged (still reported and alerted)
   "flagMinPerDay": 2000000,                     a session is flagged for a kind at this many tokens a day
   "alert": {"cmd": ["prog", "{title}", "{action}", ...], "maxPerRun": 5, "quietHours": 24},
   "nudge": {"enabled": false, "flagsFile": "...", "kinds": ["TOP-MODEL-SIMPLE", "BIG-CONTEXT", "LOOP"], "notBefore": "ISO time"}}
No alert.cmd = alerts are recorded in the ledger only. --dry-run sends nothing and writes no flags file (ledger marks dry runs).
--seed marks every open flag as alerted without sending and writes no flags file (for the first run after install).
"""
import argparse
import json
import os
import re
import sqlite3
import subprocess
import sys
import time
from datetime import datetime

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import token_lib as L  # noqa: E402
import token_limits as TL  # noqa: E402
import token_report as TR  # noqa: E402
import token_waste as W  # noqa: E402

NUDGE_KINDS = ('TOP-MODEL-SIMPLE', 'BIG-CONTEXT', 'LOOP')       # what the session itself can change; the rest is alert-only
DAY = 86400


# ---- config ---------------------------------------------------------------------------------------------------------
def load_config(path):
    c = L.read_json(L.expand(path), {}) if path else {}
    if path and not isinstance(c, dict):
        raise SystemExit('config is not a JSON object: %s' % path)
    return c or {}


def resolve(c, args):
    g = lambda k, d=None: L.expand(getattr(args, k, None) or c.get(k)) or d  # noqa: E731
    hist = g('history') or L.expand(L.setting('limitHistory'))
    return {'state': g('state') or L.expand(c.get('stateDir')) or L.state_dir(), 'projects': g('projects') or L.projects_dir(),
            'db': g('usageDb') or L.usage_db_path(), 'history': hist,
            'status': L.expand(c.get('status')) or (os.path.join(os.path.dirname(hist), 'status.json') if hist else None),
            'protected': list(c.get('protected') or []), 'flag_min': int(c.get('flagMinPerDay') or 2000000),
            'alert': dict(c.get('alert') or {}), 'nudge': dict(c.get('nudge') or {})}


def alert_cmd(cmd, title, action):
    """The configured command with {title} and {action} filled in. Refuses anything that asks for a critical alert."""
    if not cmd:
        return None
    if not isinstance(cmd, list) or not all(isinstance(x, str) for x in cmd):
        raise ValueError('alert.cmd must be a list of strings')
    if any(x.strip().lower() in ('--severity', 'critical') or x.lower().startswith('--severity=') for x in cmd):
        raise ValueError('alert.cmd asks for a severity: this monitor sends digest alerts only')
    return [L.expand(x).replace('{title}', title).replace('{action}', action) for x in cmd]


# ---- the alert-once ledger ---------------------------------------------------------------------------------------------
def flag_key(kind, session):
    return '%s|%s' % (kind, session)


def update_ledger(ledger, flags, now, quiet=DAY):
    """flags: {key: info}. Opens new or reopened flags, closes the ones that cleared. Returns the keys due for an alert:
    open, not yet alerted in this open stretch, and the last alert (if any) at least `quiet` seconds ago."""
    due = []
    for key, info in flags.items():
        e = ledger.get(key)
        if e is None or not e.get('open'):
            e = dict(e or {}, open=True, opened=now, closed=None, alerted_open=False)
            ledger[key] = e
        e.update(info)
        e['seen'] = now
        if not e.get('alerted_open') and (e.get('alerted') is None or now - e['alerted'] >= quiet):
            due.append(key)
    for key, e in ledger.items():
        if e.get('open') and key not in flags:
            e.update(open=False, closed=now)
    for key in [k for k, e in ledger.items() if not e.get('open') and now - (e.get('closed') or now) > 30 * DAY]:
        del ledger[key]
    return sorted(due, key=lambda k: -float(ledger[k].get('per_day') or 0))


def mark_alerted(ledger, key, now):
    ledger[key].update(alerted=now, alerted_open=True)


def alert_text(e):
    title = 'Token waste: %s in %s' % (e['kind'], e['session'])
    basis = e.get('basis') or 'measured'
    est = '' if basis.startswith('measured') else ' (estimate)'
    action = '%s Cause: %s. About %s tokens a day%s, %s.' % (e.get('fix') or '', W.snippet(e.get('why'), 160), L.tok(e.get('per_day') or 0), est, basis)
    return title, action[:400]


def send_alerts(ledger, due, cfg, now, dry, runner):
    """Runs the alert command for at most maxPerRun due keys. Returns [(key, result)]."""
    a = cfg['alert']
    cap = 10 ** 6 if dry == 'seed' else int(a.get('maxPerRun') or 5)
    out = []
    for key in due[:cap]:
        e = ledger[key]
        title, action = alert_text(e)
        cmd = alert_cmd(a.get('cmd'), title, action)
        if dry == 'seed':
            mark_alerted(ledger, key, now)
            out.append((key, 'seeded (not sent)'))
        elif dry:
            e['dry'] = now
            out.append((key, 'dry run'))
        elif not cmd:
            mark_alerted(ledger, key, now)
            out.append((key, 'recorded (no alert command)'))
        else:
            code = runner(cmd)
            if code == 0:
                mark_alerted(ledger, key, now)
                out.append((key, 'sent'))
            else:
                out.append((key, 'failed (%s), retried next run' % code))
    for key in due[cap:]:
        out.append((key, 'held: more than %d alerts in one run' % cap))
    return out


def run_cmd(cmd):
    try:
        return subprocess.run(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=60).returncode
    except (OSError, subprocess.TimeoutExpired) as e:
        return str(e)[:60]


# ---- the safe automatic fix: feed the flags file the routing nudge reads ---------------------------------------------------
def nudge_doc(R, kinds):
    """The flags doc with only what may be nudged: a real session id, not protected, kinds the session can fix itself."""
    doc = W.flags_doc(R)
    keep = []
    for s in doc['sessions']:
        fl = [f for f in s['flags'] if f['kind'] in kinds]
        if fl and s['sid'] and not s['protected']:
            keep.append(dict(s, flags=fl))
    return dict(doc, sessions=keep)


def feed_nudge(R, cfg, now, dry):
    n = cfg['nudge']
    if not n.get('enabled') or not n.get('flagsFile'):
        return 'off'
    nb = n.get('notBefore')
    if nb:
        try:
            if now < datetime.fromisoformat(nb).timestamp():
                return 'waiting until %s' % nb
        except ValueError:
            return 'off: notBefore is not an ISO time'
    doc = nudge_doc(R, tuple(n.get('kinds') or NUDGE_KINDS))
    if dry:
        return 'dry run: %d sessions would be written' % len(doc['sessions'])
    W.merge_flags(L.expand(n['flagsFile']), doc)
    return 'wrote %d sessions' % len(doc['sessions'])


# ---- today's use -----------------------------------------------------------------------------------------------------
def today_use(cfg, now):
    since = time.mktime(time.strptime(L.day_of(now), '%Y-%m-%d'))
    try:
        R = TR.report(since, None, by=('session', 'family'), db_path=cfg['db'], root=cfg['projects'], show_text=False, now=now)
    except (SystemExit, sqlite3.Error, OSError) as e:
        return {'error': str(e)[:200]}
    fam, ses = {}, {}
    for r in R['rows']:
        fam[r['family']] = fam.get(r['family'], 0) + r['total']
        ses[r['session']] = ses.get(r['session'], 0) + r['total']
    top = sorted(ses.items(), key=lambda kv: -kv[1])[:5]
    return {'since': since, 'source': R['source'], 'total': R['totals']['total'], 'replies': R['totals']['replies'],
            'by_family': dict(sorted(fam.items(), key=lambda kv: -kv[1])), 'top_sessions': [{'name': k, 'tokens': v} for k, v in top],
            'other_machines': sum(o['total'] for o in R['other_machines']), 'notes': R['notes'], 'measured': True}


def names_from(db_path):
    try:
        db = L.open_ro(db_path)
    except (sqlite3.Error, OSError):
        return {}
    try:
        return L.session_names(db)
    except sqlite3.Error:
        return {}
    finally:
        db.close()


# ---- status --------------------------------------------------------------------------------------------------------
def pick_speed(e):
    for w in ('6h', '1h', '24h'):
        s = e['speed'].get(w)
        if s and not s.get('idle'):
            return w, s
    return None, None


def status_lines(now, use, lim, ledger, sent, nudge, scan):
    out = ['Tokens at %s. Token counts are measured from the usage records; speeds and run-out times are estimates.' % time.strftime('%m-%d %H:%M', time.localtime(now))]
    if use.get('error'):
        out.append('Today: could not be read (%s).' % use['error'])
    else:
        fam = ', '.join('%s %s' % (k, L.tok(v)) for k, v in use['by_family'].items()) or 'none'
        other = ' (includes %s from other machines, hourly totals)' % L.tok(use['other_machines']) if use['other_machines'] else ''
        out.append('Today: %s tokens in %d replies from the %s. By model: %s.%s' % (L.tok(use['total'] + use['other_machines']), use['replies'], use['source'], fam, other))
        out.append('Top sessions today: ' + (', '.join('%s %s' % (s['name'], L.tok(s['tokens'])) for s in use['top_sessions']) or 'none') + '.')
    if not lim.get('limits'):
        out.append('Limits: no samples (%s).' % ('; '.join(lim.get('notes') or []) or 'no history file'))
    else:
        left, run = [], []
        for e in lim['limits']:
            t = '%s %d %% left' % (e['label'], round(e['left']))
            if e['resets_at']:
                t += ' (resets %s)' % time.strftime('%m-%d %H:%M', time.localtime(e['resets_at']))
            left.append(t)
            w, s = pick_speed(e)
            if s:
                r = '%s 100 %% at %s' % (e['label'], time.strftime('%m-%d %H:%M', time.localtime(s['runs_out_at'])))
                if s.get('before_reset') is False:
                    r += ' (after the reset: about %d %% used by then)' % round(min(100, s['at_reset']))
                run.append(r + ' at the %s speed' % w)
        out.append('Left (as Claude reports it, sample %s): %s.' % (time.strftime('%H:%M', time.localtime(lim['last'])), '; '.join(left)))
        out.append('Run-out, estimate: ' + ('; '.join(run) if run else 'no measurable use in the samples') + '.')
        out += ['Note: ' + n for n in lim.get('notes') or []][:1]
    opn = sorted((e for e in ledger.values() if e.get('open')), key=lambda e: -float(e.get('per_day') or 0))
    head = ', '.join('%s %s %s/day%s' % (e['kind'], e['session'], L.tok(e.get('per_day')), '' if str(e.get('basis', '')).startswith('measured') else ' (estimate)') for e in opn[:3])
    out.append('Open waste flags: %d%s.' % (len(opn), (': ' + head + (', ...' if len(opn) > 3 else '')) if opn else ''))
    out.append('This run: %d alerts (%s); flags file for the routing nudge: %s; scan %s logs, %s bytes new, %.1f s.' % (
        len(sent), ', '.join(sorted(set(r.split(' (')[0].split(':')[0] for _, r in sent))) or 'none due', nudge, scan.get('files', 0), L.tok(scan.get('bytes', 0)), scan.get('seconds', 0)))
    return out[:10]


# ---- one pass ---------------------------------------------------------------------------------------------------------
def run(cfg, now=None, dry=False, scan=True, max_seconds=240, runner=run_cmd):
    now = time.time() if now is None else now
    os.makedirs(cfg['state'], exist_ok=True)
    t0, c0 = time.time(), time.process_time()
    db = W.open_state(cfg['state'])
    try:
        st = W.scan(db, cfg['projects'], days=2, max_seconds=max_seconds, now=now) if scan else {'files': 0, 'bytes': 0, 'seconds': 0}
        wcfg = W.settings(protected=cfg['protected'], flag_min=cfg['flag_min'])
        R = W.analyze(db, now - DAY, None, names_from(cfg['db']), wcfg, now)
    finally:
        db.close()
    lim = TL.limits(cfg['history'], cfg['status'], None, cfg['db'] if os.path.exists(cfg['db']) else None, now=now) if cfg['history'] and os.path.exists(cfg['history']) else {'limits': [], 'notes': ['no limit history file']}
    use = today_use(cfg, now)

    flags = {}
    for s in R['sessions']:
        for f in s['flags']:
            flags[flag_key(f['kind'], s['name'])] = {'kind': f['kind'], 'session': s['name'], 'sid': s['sid'], 'protected': s['protected'], 'why': f['why'],
                                                     'fix': f['fix'], 'basis': f['basis'], 'per_day': round(f['per_day']), 'saving_per_day': round(f['saving_per_day'])}
    lpath = os.path.join(cfg['state'], 'ledger.json')
    ledger = L.read_json(lpath, {}) or {}
    due = update_ledger(ledger, flags, now, float(cfg['alert'].get('quietHours') or 24) * 3600)
    sent = send_alerts(ledger, due, cfg, now, dry, runner)
    L.write_json(lpath, ledger)
    nudge = feed_nudge(R, cfg, now, dry)

    lines = status_lines(now, use, lim, ledger, sent, nudge, st)
    cost = {'wall_s': round(time.time() - t0, 2), 'cpu_s': round(time.process_time() - c0, 2)}
    doc = {'at': now, 'measured': 'token counts; speeds, run-out times, tokens left and RULES-LOAD / REPEAT-READ are estimates',
           'today': use, 'limits': [{k: e[k] for k in ('name', 'label', 'used', 'left', 'resets_at', 'at')} for e in lim.get('limits', [])],
           'run_out_estimate': {e['name']: dict(zip(('window', 'speed'), pick_speed(e))) for e in lim.get('limits', [])},
           'waste': [{k: d[k] for k in ('kind', 'basis', 'per_day', 'saving_per_day', 'share', 'fix')} for d in R['detectors']],
           'open_flags': [dict(e, key=k) for k, e in ledger.items() if e.get('open')], 'alerts': sent, 'nudge': nudge, 'scan': st, 'cost': cost}
    with open(os.path.join(cfg['state'], 'status.txt'), 'w', encoding='utf8') as fh:
        fh.write('\n'.join(lines) + '\n')
    L.write_json(os.path.join(cfg['state'], 'status.json'), doc)
    return doc, lines


def main(argv=None):
    ap = argparse.ArgumentParser(description='Token monitor: one pass (limits, today, waste, alert-once ledger, flags file).')
    ap.add_argument('--config', help='JSON config (see the top of this file)')
    ap.add_argument('--state', help='state folder (overrides stateDir)')
    ap.add_argument('--projects')
    ap.add_argument('--usageDb', dest='usageDb')
    ap.add_argument('--history')
    ap.add_argument('--dry-run', action='store_true', help='send nothing, write no flags file')
    ap.add_argument('--seed', action='store_true', help='mark every open flag as alerted without sending (install day: no backlog of old alerts)')
    ap.add_argument('--no-scan', action='store_true', help='use what earlier scans stored')
    ap.add_argument('--max-seconds', type=int, default=240)
    ap.add_argument('--now', help='pretend it is this time (tests)')
    a = ap.parse_args(argv)
    cfg = resolve(load_config(a.config), a)
    if a.state:
        cfg['state'] = L.expand(a.state)
    alert_cmd(cfg['alert'].get('cmd'), 't', 'a')                      # refuse a bad command before anything runs
    doc, lines = run(cfg, L.parse_when(a.now) if a.now else None, 'seed' if a.seed else a.dry_run, not a.no_scan, a.max_seconds)
    print('\n'.join(lines))
    print('Cost of this run: %.2f s wall, %.2f s CPU.' % (doc['cost']['wall_s'], doc['cost']['cpu_s']))
    return 0


if __name__ == '__main__':
    sys.exit(main())
