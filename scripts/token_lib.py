#!/usr/bin/env python3
"""Shared helpers for the token scripts (token_report, token_limits, token_waste, token_monitor).

Python 3.9+, standard library only. No model calls, no network. The scripts only read the Claude Code logs and the app's
usage database; everything they write goes to their own state folder.

Settings come from mesh.local.json next to the app ("tokenMonitor": { ... }) or from the environment
(MESH_TOKEN_<KEY>, e.g. MESH_TOKEN_STATE_DIR). Nothing team-specific lives in this file.
"""
import datetime as D
import json
import os
import re
import sqlite3
import sys
import time
import urllib.parse

HOME = os.path.expanduser('~')
REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FAMILIES = ('fable', 'mythos', 'opus', 'sonnet', 'haiku')
TOP = ('fable', 'mythos', 'opus')          # the expensive families


def family(model):
    m = str(model or '').lower()
    for f in FAMILIES:
        if f in m:
            return f
    return 'other'


# ---- settings ---------------------------------------------------------------------------------------------------
_cfg = None


def config(reload=False):
    global _cfg
    if _cfg is None or reload:
        _cfg = {}
        for p in (os.environ.get('MESH_LOCAL_CONFIG'), os.path.join(REPO, 'mesh.local.json')):
            if not p:
                continue
            try:
                with open(p, encoding='utf8') as fh:
                    _cfg = json.load(fh)
                break
            except (OSError, ValueError):
                continue
    return _cfg


def setting(key, default=None):
    """tokenMonitor.<key> from mesh.local.json; MESH_TOKEN_<KEY> in the environment wins (stateDir -> MESH_TOKEN_STATE_DIR)."""
    env = os.environ.get('MESH_TOKEN_' + re.sub(r'(?<!^)(?=[A-Z])', '_', key).upper())
    if env is not None:
        return env
    return (config().get('tokenMonitor') or {}).get(key, default)


def expand(p):
    return os.path.expanduser(p) if isinstance(p, str) and p else p


def user_data():
    """The app's data folder, resolved the way mesh-name.js and main.js do."""
    if os.environ.get('MESH_USERDATA'):
        return os.environ['MESH_USERDATA']
    c = config()
    name = os.environ.get('MESH_DATA_DIR') or c.get('dataDir') or os.environ.get('MESH_NAME') or c.get('name') or 'Mesh for Claude Code'
    if sys.platform == 'darwin':
        base = os.path.join(HOME, 'Library', 'Application Support')
    elif os.name == 'nt':
        base = os.environ.get('APPDATA') or os.path.join(HOME, 'AppData', 'Roaming')
    else:
        base = os.environ.get('XDG_CONFIG_HOME') or os.path.join(HOME, '.config')
    return os.path.join(base, name)


def usage_db_path():
    return expand(setting('usageDb')) or os.path.join(user_data(), 'usage.sqlite')


def projects_dir():
    return expand(setting('projects')) or os.path.join(HOME, '.claude', 'projects')


def state_dir():
    return expand(setting('stateDir')) or os.path.join(HOME, '.mesh', 'token-monitor')


# ---- time ---------------------------------------------------------------------------------------------------------
def parse_when(s, now=None):
    """'2026-12-24 15:00', '2026-12-24', '15:00' (today), '90m' / '6h' / '2d' (ago), or epoch seconds. Local time. Returns epoch seconds."""
    now = time.time() if now is None else now
    s = str(s).strip()
    m = re.fullmatch(r'(\d+(?:\.\d+)?)\s*([mhd])', s)
    if m:
        return now - float(m.group(1)) * {'m': 60, 'h': 3600, 'd': 86400}[m.group(2)]
    if re.fullmatch(r'\d{9,}(\.\d+)?', s):
        return float(s)
    if re.fullmatch(r'\d{1,2}:\d{2}', s):
        s = time.strftime('%Y-%m-%d', time.localtime(now)) + ' ' + s
    for f in ('%Y-%m-%d %H:%M:%S', '%Y-%m-%d %H:%M', '%Y-%m-%dT%H:%M:%S', '%Y-%m-%dT%H:%M', '%Y-%m-%d'):
        try:
            return time.mktime(time.strptime(s, f))
        except ValueError:
            continue
    raise ValueError('cannot read the time %r (use "YYYY-MM-DD HH:MM", "HH:MM", or 90m / 6h / 2d)' % s)


def iso_ts(iso):
    """Epoch seconds of a log timestamp like 2026-12-24T06:11:35.283Z (0 when unreadable)."""
    try:
        return D.datetime.fromisoformat(iso.replace('Z', '+00:00')).timestamp()
    except (AttributeError, ValueError):
        return 0.0


def day_of(ts):
    return time.strftime('%Y-%m-%d', time.localtime(ts))


def hm(ts):
    return time.strftime('%m-%d %H:%M', time.localtime(ts))


def tok(n):
    n = float(n or 0)
    a = abs(n)
    if a >= 1e9:
        return '%.2fB' % (n / 1e9)
    if a >= 1e6:
        return '%.1fM' % (n / 1e6)
    if a >= 1e3:
        return '%.0fK' % (n / 1e3)
    return '%d' % n


# ---- the Claude Code logs -------------------------------------------------------------------------------------------
def transcripts(root, since_mtime=0.0):
    """Every log under <root>: (path, size, mtime, session id, agent id).

    <root>/<project>/<session>.jsonl is a session's main thread; <root>/<project>/<session>/subagents/<agent>.jsonl is one
    sub-agent of that session (agent id = the file name without .jsonl)."""
    out = []

    def walk(d, depth):
        try:
            entries = list(os.scandir(d))
        except OSError:
            return
        for e in entries:
            try:
                if e.is_dir(follow_symlinks=False):
                    if depth < 4:
                        walk(e.path, depth + 1)
                elif e.name.endswith('.jsonl'):
                    st = e.stat()
                    if st.st_mtime >= since_mtime:
                        rel = os.path.relpath(e.path, root).split(os.sep)
                        sub = 'subagents' in rel
                        out.append((e.path, st.st_size, st.st_mtime, rel[1] if len(rel) > 2 else e.name[:-6], e.name[:-6] if sub else ''))
            except OSError:
                continue
    walk(root, 0)
    return out


def read_lines(path, start=0, end=None, chunk=8 << 20, max_line=64 << 20):
    """Complete lines of a log from byte `start` up to byte `end` (default: its size now): yields (line, offset after it).

    Streams in chunks and never holds more than one chunk plus one line. A line longer than max_line is skipped.
    On macOS the page cache is bypassed so a big scan does not push live sessions' files out of memory."""
    fd = os.open(path, os.O_RDONLY)
    try:
        if end is None:
            end = os.fstat(fd).st_size
        if sys.platform == 'darwin':
            try:
                import fcntl
                fcntl.fcntl(fd, 48, 1)        # F_NOCACHE
            except (ImportError, OSError):
                pass
        os.lseek(fd, start, os.SEEK_SET)
        pos, carry, skipping = start, b'', False
        while pos < end:
            b = os.read(fd, min(chunk, end - pos))
            if not b:
                break
            base = pos - len(carry)
            pos += len(b)
            data = carry + b if carry else b
            a = 0
            if skipping:
                k = data.find(b'\n')
                if k < 0:
                    carry = b''
                    continue
                a, skipping = k + 1, False
            while True:
                k = data.find(b'\n', a)
                if k < 0:
                    break
                if k > a:
                    yield data[a:k], base + k + 1
                a = k + 1
            carry = data[a:]
            if len(carry) > max_line:
                carry, skipping = b'', True
    finally:
        os.close(fd)


_HEAD = re.compile(rb'"(?:message":\{"model"|type":"(user|system)"|attachment":\{"type":"([a-z_]+)")')
A_MARK, U_MARK = b'"type":"assistant"', b'"usage"'


def line_kind(line):
    """What a log line is, from its first bytes: 'assistant', 'user', 'system', 'attachment:<type>', a top-level type such as
    'custom-title', or '' when it is nothing these scripts read."""
    if line.startswith(b'{"type":"'):
        k = line.find(b'"', 9)
        return line[9:k].decode('ascii', 'replace') if 0 < k < 60 else ''
    m = _HEAD.search(line, 0, 600)
    if m:
        if m.group(1):
            return m.group(1).decode()
        if m.group(2):
            return 'attachment:' + m.group(2).decode()
        return 'assistant'
    if A_MARK in line and U_MARK in line:      # an older layout: the same test the app's own reader uses
        return 'assistant'
    return ''


def reply_of(line):
    """The API reply logged in an assistant line: (id, parsed line, message, usage numbers) or None.

    One reply is logged once per content block with the same id and the same usage, so callers count each id once.
    usage numbers = (input, cache write, cache read, output, thinking)."""
    try:
        j = json.loads(line)
    except ValueError:
        return None
    if j.get('type') != 'assistant' or j.get('isApiErrorMessage'):
        return None
    m = j.get('message') or {}
    u = m.get('usage')
    if not u or not m.get('model') or m.get('model') == '<synthetic>':
        return None
    rid = m.get('id') or j.get('requestId') or j.get('uuid')
    if not rid:
        return None
    think = (u.get('output_tokens_details') or {}).get('thinking_tokens') or 0
    return rid, j, m, (u.get('input_tokens') or 0, u.get('cache_creation_input_tokens') or 0,
                       u.get('cache_read_input_tokens') or 0, u.get('output_tokens') or 0, think)


def foreign(cwd):
    """A line that ran on another machine and was synced in (its folder is under another user's home): that machine counts it."""
    return isinstance(cwd, str) and cwd.startswith('/Users/') and not (cwd == HOME or cwd.startswith(HOME + '/'))


def agent_meta(path):
    """What the parent asked a sub-agent to do: its .meta.json next to the log ({} when missing)."""
    try:
        with open(path[:-6] + '.meta.json', encoding='utf8') as fh:
            j = json.load(fh)
        return j if isinstance(j, dict) else {}
    except (OSError, ValueError):
        return {}


# ---- the app's usage database (read-only) -----------------------------------------------------------------------------
def open_ro(path, immutable=False):
    """Open a SQLite file for reading only; never creates or changes anything.

    While the app runs, its database has side files and a plain read-only open works. A database that was closed cleanly
    (a backup copy, or the app is not running) has none, and some SQLite builds then refuse a read-only open: with no
    writer the file cannot change, so it is read as a fixed file instead."""
    def conn(extra):
        c = sqlite3.connect('file:' + urllib.parse.quote(path) + '?mode=ro' + extra, uri=True, timeout=5)
        try:
            c.execute('SELECT 1 FROM sqlite_master LIMIT 1').fetchall()
        except sqlite3.Error:
            c.close()
            raise
        return c
    if immutable:
        return conn('&immutable=1')
    try:
        return conn('')
    except sqlite3.OperationalError:
        wal = path + '-wal'
        if os.path.exists(path) and (not os.path.exists(wal) or os.path.getsize(wal) == 0):
            return conn('&immutable=1')
        raise


def session_names(db):
    """sid -> display name, the way the Usage view groups: the lineage name, else the session name; a folder's unnamed script
    runs become 'runs: <project>'."""
    names = {}
    try:
        rows = db.execute('SELECT sid, name, lname, titled, headless, project FROM sessions ORDER BY titled').fetchall()
    except sqlite3.Error:
        rows = [(r[0], r[1], None, r[2], 0, '') for r in db.execute('SELECT sid, name, titled FROM sessions ORDER BY titled')]
    for sid, name, lname, titled, headless, project in rows:
        names[sid] = ('runs: ' + (project or 'Home')) if (headless and not titled) else (lname or name or sid[:8])
    return names


def write_json(path, obj):
    """Write a file whole or not at all (temp file, then rename)."""
    os.makedirs(os.path.dirname(path) or '.', exist_ok=True)
    tmp = '%s.%d.tmp' % (path, os.getpid())
    with open(tmp, 'w', encoding='utf8') as fh:
        json.dump(obj, fh, indent=1, ensure_ascii=False)
    os.replace(tmp, path)


def read_json(path, default=None):
    try:
        with open(path, encoding='utf8') as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return default
