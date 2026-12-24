#!/usr/bin/env python3
"""Where tokens are wasted, with evidence, read from the Claude Code logs. A plain script: no model calls.

  token_waste.py scan                    read what is new in the logs (saved offsets) into small day tables
  token_waste.py report --since 7d       the seven detectors: tokens a day, what fixing would save, real examples
  token_waste.py report --since 1d --json
  token_waste.py flags [--out FILE]      per-session flags in the format the Usage view already reads

The detectors, and what each number is:
  REPEAT-READ       the same file and range read again in one context, nothing edited in between, the same content back.
                    Cost: the second copy, re-read by every later call until the context is compacted. Estimate
                    (characters turned into tokens with a ratio measured on these logs).
  BIG-CONTEXT       replies whose prompt was over the cap (200k tokens, sub-agents 150k). Cost: the tokens above the cap,
                    measured. What a hand-off or compaction at the cap would have saved is an estimate.
  LOOP              the same tool call issued a third time or more within 12 calls with no file edit in between (waiting
                    on a job by asking again). Cost: the tokens of those replies, measured.
  RETRY-FAIL        a call that failed before and fails again, or the same error for the third time. Cost: the tokens of
                    those replies, measured.
  TOP-MODEL-SIMPLE  a top model on scripted runs, on wakes typed by a script, or on small look-up sub-agents. Cost: their
                    tokens, measured. Whether a cheaper model would do is a judgement: these are candidates.
  IDLE-WAKE         turns started by a schedule or by a script that types the same opening again and again. Cost: their
                    tokens, measured. The saving counts only the wakes that found nothing to do.
  RULES-LOAD        rule files, memory and listings loaded into a context and re-read on every call. Estimate. The part
                    loaded into sub-agents and scripted runs is given as the possible saving.
One reply can be in two detectors, so the numbers are not to be added up.

The scan keeps a byte offset and a small state for each log, so an hourly run reads only what is new. It never writes
anywhere but its own state folder (tokenMonitor.stateDir, default ~/.mesh/token-monitor).
"""
import argparse
import hashlib
import json
import os
import re
import sqlite3
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import token_lib as L  # noqa: E402

KINDS = ('REPEAT-READ', 'BIG-CONTEXT', 'LOOP', 'RETRY-FAIL', 'TOP-MODEL-SIMPLE', 'IDLE-WAKE', 'RULES-LOAD')
USE_COLS = ('calls', 'inp', 'cw', 'cr', 'out', 'think', 'over_calls', 'over_tok', 'tiny_calls', 'tiny_tok',
            'loop_calls', 'loop_tok', 'retry_calls', 'retry_tok')
F_LOOP, F_RETRY = 1, 2
EDITS = ('Edit', 'Write', 'NotebookEdit', 'MultiEdit')
RULE_TYPES = ('instructions', 'nested_memory')
LIST_TYPES = ('skill_listing', 'agent_listing_delta', 'deferred_tools_delta', 'mcp_instructions_delta')
TITLES = ('custom-title', 'agent-name', 'ai-title')
SCRIPT_TAG = re.compile(r'^(\[[^\]]{2,40}\]|[\w.-]{2,24}:(?= ))')
PASTED = re.compile(r'^(?:\[(?:Image|Pasted)[^\]]*\]\s*)+')          # a pasted image or text block, not a script's tag
INJECTED = ('content', 'addedLines', 'addedBlocks', 'surfacedDefinitions')    # the fields of a listing that hold the text the model gets
HEADLESS = 'sdk-cli'
DEFAULT_TPC = 0.25                                     # tokens a character for tool output until enough clean steps were measured

SCHEMA = """
CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY, sid TEXT, agent TEXT, size INTEGER, offset INTEGER, mtime REAL, state TEXT, name TEXT);
CREATE TABLE IF NOT EXISTS daily(day TEXT, path TEXT, model TEXT, entry TEXT, %s, max_ctx INTEGER DEFAULT 0, PRIMARY KEY(day, path, model, entry));
CREATE TABLE IF NOT EXISTS ev(day TEXT, path TEXT, kind TEXT, key TEXT, n INTEGER DEFAULT 0, tok INTEGER DEFAULT 0, a INTEGER DEFAULT 0,
  b INTEGER DEFAULT 0, c INTEGER DEFAULT 0, d INTEGER DEFAULT 0, info TEXT DEFAULT '', PRIMARY KEY(day, path, kind, key));
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
""" % ', '.join('%s INTEGER DEFAULT 0' % c for c in USE_COLS)


def settings(**over):
    g = L.setting
    prot = g('protected', []) or []
    if isinstance(prot, str):
        prot = [x for x in prot.split(',') if x.strip()]
    cfg = {'cap': int(g('bigContext', 200000)), 'cap_agent': int(g('bigContextAgent', 150000)), 'tiny_out': int(g('tinyOut', 150)),
           'loop_repeat': int(g('loopRepeat', 3)), 'min_read': int(g('minReadChars', 2000)), 'empty_out': int(g('emptyOut', 400)),
           'empty_tools': int(g('emptyTools', 2)), 'wake_min': int(g('wakeMin', 4)), 'mech_out': int(g('mechanicalOut', 3000)),
           'mech_tools': int(g('mechanicalTools', 15)), 'flag_min': int(g('flagMinPerDay', 2000000)), 'protected': prot,
           'rule_cpt': float(g('ruleCharsPerToken', 3.0))}
    cfg.update(over)
    return cfg


def md5(s):
    return hashlib.md5(s.encode('utf8', 'replace')).hexdigest()


def snippet(text, n=80):
    t = ' '.join(str(text or '').split())
    return t if len(t) <= n else t[:n - 3] + '...'


def strlen(x):
    if isinstance(x, str):
        return len(x)
    if isinstance(x, dict):
        return sum(strlen(v) for v in x.values())
    if isinstance(x, list):
        return sum(strlen(v) for v in x)
    return 0


def block_text(content):
    """The text of a tool result or a prompt (images and other blocks count as nothing)."""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return '\n'.join(b.get('text') or '' for b in content if isinstance(b, dict) and b.get('type') == 'text')
    return ''


def bump(d, k, cap=300):
    d[k] = d.get(k, 0) + 1
    while len(d) > cap:
        d.pop(next(iter(d)))
    return d[k]


def new_state():
    return {'seen': {},      # reply id -> [input, cache write, cache read, output, thinking, flags, day, model, entry, turn key, turn day]
            'pend': {},      # tool call id -> [tool, signature, reply id, read key, short text]
            'reads': {},     # 'path|offset|limit' -> [content hash, characters], since the last edit of that file or compaction
            'recent': [],    # signatures of the last 12 tool calls since the last file edit
            'fails': {},     # signature, or tool and error -> times failed
            'open': {},      # kind -> {key: characters now sitting in the context}
            'turn': None,    # [key, day, replies, output, tool calls, tokens, kind, started]
            'calls': 0,
            'cal': None}     # [reply id, context, output, tool call id, result characters, clean]


class FileScan:
    """Feeds the lines of one log, in order, into day totals. All state is in self.st, which is saved with the offset."""

    def __init__(self, st, agent, cfg, cal, from_start=True):
        self.st, self.agent, self.cfg, self.cal, self.from_start = st, bool(agent), cfg, cal, from_start
        self.use, self.ev, self.name = {}, {}, None

    def evrow(self, day, kind, key):
        return self.ev.setdefault((day, kind, str(key)[:300]), [0, 0, 0, 0, 0, 0, ''])

    # -- one reply's share of the day totals; taken out and put back when its numbers or flags change --------------------
    def apply(self, rec, sign):
        inp, cw, cr, out, think, flags, day, model, entry, tkey, tday = rec
        ctx = inp + cw + cr
        tot = ctx + out
        c = {'inp': inp, 'cw': cw, 'cr': cr, 'out': out, 'think': think}
        cap = self.cfg['cap_agent'] if self.agent else self.cfg['cap']
        if ctx > cap:
            c['over_calls'], c['over_tok'] = 1, ctx - cap
        top = L.family(model) in L.TOP
        if top and out <= self.cfg['tiny_out'] and not think:
            c['tiny_calls'], c['tiny_tok'] = 1, tot
        if flags & F_LOOP:
            c['loop_calls'], c['loop_tok'] = 1, tot
        if flags & F_RETRY:
            c['retry_calls'], c['retry_tok'] = 1, tot
        u = self.use.setdefault((day, model, entry), {})
        for k, v in c.items():
            u[k] = u.get(k, 0) + sign * v
        if tkey:
            e = self.evrow(tday, 'TURN', tkey)
            e[1] += sign * tot
            if top:
                e[4] += sign * tot
        return tot

    def flag(self, rec, bit):
        """Mark a reply as spent on a loop or on a failed retry. Returns its tokens the first time, 0 after."""
        if rec is None or rec[5] & bit:
            return 0
        self.apply(rec, -1)
        rec[5] |= bit
        return self.apply(rec, +1)

    def open_add(self, kind, key, chars, replace=False):
        items = self.st['open'].setdefault(kind, {})
        if key not in items and len(items) >= 80:
            key = '(other)'
        items[key] = chars if replace else items.get(key, 0) + chars

    def unclean(self):
        if self.st.get('cal'):
            self.st['cal'][5] = False

    # -- lines ---------------------------------------------------------------------------------------------------------------
    def feed(self, line, kind):
        if kind == 'assistant':
            r = L.reply_of(line)
            if r is None:
                if b'"isApiErrorMessage":true' in line:
                    try:
                        ts = L.iso_ts(json.loads(line).get('timestamp'))
                    except ValueError:
                        ts = 0
                    if ts:
                        self.evrow(L.day_of(ts), 'API-ERROR', 'api')[0] += 1
                return
            rid, j, m, u = r
            ts = L.iso_ts(j.get('timestamp'))
            if ts and not L.foreign(j.get('cwd')):
                self.on_reply(rid, j, m, tuple(u), ts)
            return
        if kind in TITLES:
            try:
                j = json.loads(line)
            except ValueError:
                return
            t = j.get('customTitle') or j.get('agentName') or (None if self.name else j.get('aiTitle'))
            if t:
                self.name = str(t)[:120]
            return
        att = kind[11:] if kind.startswith('attachment:') else ''
        if att:
            self.unclean()
            if not (att in RULE_TYPES or att in LIST_TYPES or att.startswith('hook_')):
                return
        elif kind not in ('user', 'system'):
            return
        try:
            j = json.loads(line)
        except ValueError:
            return
        ts = L.iso_ts(j.get('timestamp'))
        if not ts or L.foreign(j.get('cwd')):
            return
        if att:
            self.on_attachment(j.get('attachment') or {}, att, L.day_of(ts))
        elif kind == 'system':
            self.on_system(j, ts)
        else:
            self.on_user(j, ts)

    def on_reply(self, rid, j, m, u, ts):
        st, day = self.st, L.day_of(ts)
        old = st['seen'].get(rid)
        cal = st.get('cal')
        if old is not None:                                   # the same reply, logged again for its next content block
            if tuple(old[:5]) != u:
                self.apply(old, -1)
                old[:5] = list(u)
                self.apply(old, +1)
                if cal and cal[0] == rid:
                    cal[1], cal[2] = u[0] + u[1] + u[2], u[3]
            rec = old
        else:
            turn = st.get('turn')
            rec = list(u) + [0, day, str(m.get('model') or '?'), str(j.get('entrypoint') or ''), turn[0] if turn else '', turn[1] if turn else '']
            st['seen'][rid] = rec
            while len(st['seen']) > 64:
                st['seen'].pop(next(iter(st['seen'])))
            tot = self.apply(rec, +1)
            ctx = u[0] + u[1] + u[2]
            uu = self.use[(day, rec[7], rec[8])]
            uu['calls'] = uu.get('calls', 0) + 1
            uu['max_ctx'] = max(uu.get('max_ctx', 0), ctx)
            st['calls'] += 1
            if st['calls'] == 1 and self.from_start:          # what a context holds before any work: prompt, tools, rules
                e = self.evrow(day, 'START', ('agent ' if self.agent else 'main ') + L.family(rec[7]))
                e[0] += 1
                e[1] += ctx
                e[2] += sum(st['open'].get('RULE', {}).values())
                st['base'] = ctx
            b = self.evrow(day, 'BASE', 'known' if st.get('base') else 'unknown')
            b[0] += 1
            b[1] += min(st.get('base') or 0, ctx)             # what the context started with, read again by this call
            for kind, items in st['open'].items():            # everything still in the context is read again by this call
                for key, chars in items.items():
                    self.evrow(day, kind, key)[4] += chars
            if turn:
                turn[2] += 1
                turn[3] += u[3]
                turn[5] += tot
                if turn[2] == 1 and ctx > 20000 and u[1] >= 0.5 * ctx:
                    self.evrow(turn[1], 'TURN', turn[0])[3] += 1          # cold start: the cache had expired
            # tokens a character, measured: one tool result between two calls makes the context grow by its size
            if cal and cal[5] and cal[3] and cal[4] is not None and cal[4] >= 2000:
                grew = ctx - cal[1] - cal[2]
                if cal[4] / 12.0 <= grew <= cal[4]:
                    self.cal[0] += 1
                    self.cal[1] += cal[4]
                    self.cal[2] += grew
            st['cal'] = [rid, ctx, u[3], None, None, True]
        for b in m.get('content') or []:
            if isinstance(b, dict) and b.get('type') == 'tool_use' and b.get('id') and b['id'] not in st['pend']:
                self.on_tool(rid, rec, b, day)

    def on_tool(self, rid, rec, b, day):
        st = self.st
        name = str(b.get('name') or '?')
        inp = b.get('input') if isinstance(b.get('input'), dict) else {}
        self.evrow(day, 'TOOL', name)[0] += 1
        if st.get('turn'):
            st['turn'][4] += 1
        cal = st.get('cal')
        if cal and cal[0] == rid:
            if cal[3] is None:
                cal[3] = b['id']
            else:
                cal[5] = False
        sig, readkey = '', ''
        if name == 'Read':
            snip = str(inp.get('file_path') or '')
            readkey = '%s|%s|%s' % (snip, inp.get('offset') or '', inp.get('limit') or '')
        else:
            if name in EDITS:
                fp = str(inp.get('file_path') or inp.get('notebook_path') or '')
                for k in [k for k in st['reads'] if k.startswith(fp + '|')]:
                    st['reads'][k] = st['reads'][k][:2] + [1]
                st['recent'] = []
            body = inp.get('command') if name == 'Bash' else inp
            raw = body if isinstance(body, str) else json.dumps(body, sort_keys=True, ensure_ascii=False, default=str)
            sig = md5(name + '\0' + raw)[:16]
            snip = snippet(raw, 110)
            if name not in EDITS:
                before = st['recent'].count(sig)
                st['recent'] = (st['recent'] + [sig])[-12:]
                if before + 1 >= self.cfg['loop_repeat']:
                    e = self.evrow(day, 'LOOP', sig)
                    e[0] += 1
                    e[1] += self.flag(rec, F_LOOP)
                    e[6] = e[6] or '%s: %s' % (name, snip)
        st['pend'][b['id']] = [name, sig, rid, readkey, snip]
        while len(st['pend']) > 300:
            st['pend'].pop(next(iter(st['pend'])))

    def on_user(self, j, ts):
        st, day = self.st, L.day_of(ts)
        c = (j.get('message') or {}).get('content')
        results = [b for b in c if isinstance(b, dict) and b.get('type') == 'tool_result'] if isinstance(c, list) else []
        cal = st.get('cal')
        for b in results:
            text = block_text(b.get('content'))
            if cal and cal[3] == b.get('tool_use_id') and cal[4] is None:
                cal[4] = len(text)
            else:
                self.unclean()
            p = st['pend'].pop(b.get('tool_use_id'), None)
            if p is None:
                continue
            name, sig, rid, readkey, snip = p
            fkey = sig or readkey
            if b.get('is_error'):
                self.evrow(day, 'FAIL', name)[0] += 1
                etext = snippet(re.sub(r'\d+', '#', text), 90)
                ekey = '%s|%s' % (name, md5(etext)[:10])
                again, same = bump(st['fails'], fkey), bump(st['fails'], ekey)
                if again >= 2 or same >= 3:
                    e = self.evrow(day, 'RETRY', md5(fkey)[:16] if again >= 2 else ekey)
                    e[0] += 1
                    e[1] += self.flag(st['seen'].get(rid), F_RETRY)
                    e[6] = e[6] or '%s: %s | error: %s' % (name, snip, etext)
                continue
            st['fails'].pop(fkey, None)
            if readkey:
                h = md5(text)[:12]
                prev = st['reads'].get(readkey)
                if prev and len(text) >= self.cfg['min_read']:
                    path, chars = readkey.split('|')[0], 0
                    if prev[0] == h:
                        chars = len(text)                       # the same content is now in the context twice
                    elif len(prev) > 2 and readkey.endswith('||'):
                        path, chars = path + ' (whole file again after its own edit)', min(prev[1], len(text))
                    if chars:
                        e = self.evrow(day, 'REPEAT-READ', path)
                        e[0] += 1
                        e[1] += chars
                        self.open_add('REPEAT-READ', path, chars)
                st['reads'][readkey] = [h, len(text)]
                while len(st['reads']) > 400:
                    st['reads'].pop(next(iter(st['reads'])))
        if results:
            return
        self.unclean()
        if self.agent or j.get('isMeta') or j.get('isCompactSummary'):
            return
        text = block_text(c)
        if not text.strip():
            return
        kind = str((j.get('origin') or {}).get('kind') or 'human')
        if text.lstrip().startswith('<') and kind == 'human':
            return                                            # wrapped command output, not a prompt
        self.start_turn(kind, str(j.get('promptSource') or ''), text, ts, day)

    def on_system(self, j, ts):
        st, sub, day = self.st, j.get('subtype'), L.day_of(ts)
        if sub == 'compact_boundary':
            meta = j.get('compactMetadata') if isinstance(j.get('compactMetadata'), dict) else {}
            e = self.evrow(day, 'COMPACT', str(meta.get('trigger') or 'auto'))
            e[0] += 1
            e[1] += int(meta.get('preTokens') or 0)
            st['reads'], st['recent'], st['cal'] = {}, [], None
            st['open'] = {}                                   # all summarised away; rules and listings are attached again in full
        elif sub == 'scheduled_task_fire' and not self.agent:
            self.unclean()
            self.start_turn('scheduled', str(j.get('taskKind') or 'schedule'), str(j.get('prompt') or j.get('content') or 'scheduled task'), ts, day)

    def on_attachment(self, a, t, day):
        if t == 'instructions' and isinstance(a.get('files'), list):
            for f in a['files']:
                if isinstance(f, dict):
                    self.load('RULE', day, str(f.get('path') or '[instructions]'), strlen(f.get('content')), True)
        elif t in RULE_TYPES:
            c = a.get('content')
            self.load('RULE', day, str(a.get('path') or '[%s]' % t), strlen(c.get('content') if isinstance(c, dict) and 'content' in c else c), True)
        elif t in LIST_TYPES:
            self.load('RULE', day, '[%s]' % t, sum(strlen(a.get(k)) for k in INJECTED), bool(a.get('isInitial')))
        else:
            chars = strlen(a.get('content')) + strlen(a.get('stdout'))
            if chars:
                self.load('HOOK', day, str(a.get('hookName') or t), chars, False)

    def load(self, kind, day, key, chars, replace):
        e = self.evrow(day, kind, key)
        e[0] += 1
        e[1] += chars
        self.open_add(kind, key[:300], chars, replace)

    def start_turn(self, kind, source, text, ts, day):
        st = self.st
        prev = st.get('turn')
        if prev and prev[2] == 0 and prev[6] == 'scheduled' and ts - prev[7] < 60:
            return                                            # the scheduled task's own prompt line: the same turn
        self.close_turn()
        first = next((x.strip() for x in text.splitlines() if x.strip()), '')
        norm = snippet(re.sub(r'\d+', '#', first), 80)
        tag = None if PASTED.match(norm) else SCRIPT_TAG.match(norm)
        key = md5(kind + '|' + (tag.group(1) if tag else norm))[:12]
        e = self.evrow(day, 'TURN', key)
        e[0] += 1
        e[6] = e[6] or json.dumps({'kind': kind, 'src': source, 'text': norm, 'tag': bool(tag)}, ensure_ascii=False)
        st['turn'] = [key, day, 0, 0, 0, 0, kind, ts]

    def close_turn(self):
        t = self.st.get('turn')
        if t and t[2] > 0 and t[3] <= self.cfg['empty_out'] and t[4] <= self.cfg['empty_tools']:
            e = self.evrow(t[1], 'TURN', t[0])                 # a wake that found nothing to do
            e[2] += 1
            e[5] += t[5]
        self.st['turn'] = None


# ---- the scan ----------------------------------------------------------------------------------------------------------
def open_state(dirpath=None):
    dirpath = dirpath or L.state_dir()
    os.makedirs(dirpath, exist_ok=True)
    db = sqlite3.connect(os.path.join(dirpath, 'waste.sqlite'), timeout=2)
    db.executescript(SCHEMA)
    return db


def save(db, path, sid, agent, size, offset, mtime, fs):
    cols = ', '.join(USE_COLS)
    with db:
        db.execute('INSERT INTO files(path, sid, agent, size, offset, mtime, state, name) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET '
                   'size = excluded.size, offset = excluded.offset, mtime = excluded.mtime, state = excluded.state, name = COALESCE(excluded.name, files.name)',
                   (path, sid, agent or '', size, offset, mtime, json.dumps(fs.st, ensure_ascii=False, separators=(',', ':')), fs.name))
        for (day, model, entry), u in fs.use.items():
            db.execute('INSERT INTO daily(day, path, model, entry, %s, max_ctx) VALUES(?,?,?,?,%s,?) ON CONFLICT(day, path, model, entry) DO UPDATE SET %s, max_ctx = MAX(max_ctx, excluded.max_ctx)'
                       % (cols, ','.join('?' * len(USE_COLS)), ', '.join('%s = %s + excluded.%s' % (c, c, c) for c in USE_COLS)),
                       [day, path, model, entry] + [u.get(c, 0) for c in USE_COLS] + [u.get('max_ctx', 0)])
        for (day, kind, key), e in fs.ev.items():
            db.execute("INSERT INTO ev(day, path, kind, key, n, tok, a, b, c, d, info) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(day, path, kind, key) DO UPDATE SET "
                       "n = n + excluded.n, tok = tok + excluded.tok, a = a + excluded.a, b = b + excluded.b, c = c + excluded.c, d = d + excluded.d, "
                       "info = CASE WHEN ev.info = '' THEN excluded.info ELSE ev.info END", [day, path, kind, key] + e)
        db.execute("INSERT OR REPLACE INTO meta(k, v) VALUES('cal', ?)", (json.dumps(fs.cal),))


def scan_file(db, path, size, mtime, sid, agent, cfg, cal):
    row = db.execute('SELECT offset, state FROM files WHERE path = ?', (path,)).fetchone()
    start, st = 0, None
    if row and row[0] and row[0] <= size:
        start = row[0]
        try:
            st = json.loads(row[1]) if row[1] else None
        except ValueError:
            st = None
    fs = FileScan(st or new_state(), agent, cfg, cal, from_start=(start == 0))
    end = start
    try:
        for line, off in L.read_lines(path, start, size):
            end = off
            kind = L.line_kind(line)
            if kind:
                fs.feed(line, kind)
    except OSError:
        return 0
    save(db, path, sid, agent, size, end, mtime, fs)
    return end - start


def scan(db, root=None, days=7, max_seconds=240, now=None, cfg=None):
    """Read what is new in every log touched in the last `days`. Stops between files after max_seconds (0 = no limit);
    the next run goes on from there."""
    now = time.time() if now is None else now
    cfg, root, t0 = cfg or settings(), root or L.projects_dir(), time.time()
    known = dict(db.execute('SELECT path, size FROM files'))
    row = db.execute("SELECT v FROM meta WHERE k = 'cal'").fetchone()
    cal = json.loads(row[0]) if row else [0, 0, 0]
    todo = sorted((t for t in L.transcripts(root, since_mtime=now - days * 86400) if known.get(t[0]) != t[1]), key=lambda t: t[2])
    stats = {'at': now, 'files': 0, 'bytes': 0, 'left': 0}
    for i, (path, size, mtime, sid, agent) in enumerate(todo):
        if max_seconds and time.time() - t0 > max_seconds:
            stats['left'] = len(todo) - i
            break
        stats['bytes'] += scan_file(db, path, size, mtime, sid, agent, cfg, cal)
        stats['files'] += 1
    stats['seconds'] = round(time.time() - t0, 2)
    with db:
        db.execute("INSERT OR REPLACE INTO meta(k, v) VALUES('scanned', ?)", (json.dumps(stats),))
        db.execute("UPDATE files SET state = NULL WHERE mtime < ? AND state IS NOT NULL", (now - 3 * 86400,))
        old = L.day_of(now - 45 * 86400)
        db.execute('DELETE FROM daily WHERE day < ?', (old,))
        db.execute('DELETE FROM ev WHERE day < ?', (old,))
    return stats


# ---- the report --------------------------------------------------------------------------------------------------------
FIX = {
    'REPEAT-READ': 'Read a file once in a context. After an edit, read only the changed part.',
    'BIG-CONTEXT': 'Hand off to a fresh session or compact at the cap; give long jobs to a fresh sub-agent with a short brief.',
    'LOOP': 'Let a script wait and check, and wake the session only when the result is in.',
    'RETRY-FAIL': 'Fix the cause of the error before the call is tried again.',
    'TOP-MODEL-SIMPLE': 'Pin a cheaper model for this job (the smallest one for status checks and look-ups).',
    'IDLE-WAKE': 'Have the script check first and wake the session only when there is work.',
    'RULES-LOAD': 'Start sub-agents with an agent type that lists only the tools it needs (its start is less than half as big), shorten the file, or keep it out of scripted runs.',
}
BASIS = {
    'REPEAT-READ': 'estimate', 'BIG-CONTEXT': 'measured', 'LOOP': 'measured', 'RETRY-FAIL': 'measured',
    'TOP-MODEL-SIMPLE': 'measured, candidates', 'IDLE-WAKE': 'measured', 'RULES-LOAD': 'estimate',
}


def analyze(db, since, until=None, names=None, cfg=None, now=None, top=5):
    """The detectors over whole local days from the day of `since` to the day of `until`."""
    now = time.time() if now is None else now
    until = now if until is None else until
    cfg = cfg or settings()
    d0, d1 = L.day_of(since), L.day_of(max(since, until - 1))
    start = time.mktime(time.strptime(d0, '%Y-%m-%d'))
    end = min(now, time.mktime(time.strptime(d1, '%Y-%m-%d')) + 86400)
    days = max(1 / 24.0, (end - start) / 86400.0)
    files, fname = {}, {}
    for path, sid, agent, name in db.execute('SELECT path, sid, agent, name FROM files'):
        files[path] = (sid, agent or '')
        if name and not agent:
            fname[sid] = name
    names = dict(names or {})
    prot = [re.compile(p, re.I) for p in cfg['protected']]

    def sname(sid):
        return names.get(sid) or fname.get(sid) or str(sid)[:8]

    def where(path):
        if not files.get(path, ('', ''))[1]:
            return 'main thread'
        m = L.agent_meta(path)
        return 'sub-agent (%s): %s' % (m.get('agentType') or 'type not on record', snippet(m.get('description') or 'no description on record', 50))

    row = db.execute("SELECT v FROM meta WHERE k = 'cal'").fetchone()
    cal = json.loads(row[0]) if row else [0, 0, 0]
    calibrated = cal[0] >= 30 and cal[1] > 0
    tpc = cal[2] / float(cal[1]) if calibrated else DEFAULT_TPC          # tool output (code, logs): measured
    rpc = 1.0 / cfg['rule_cpt']                                          # rule and listing text: an assumption

    P = {}
    T = {'tokens': 0, 'calls': 0, 'top_tokens': 0, 'tiny_calls': 0, 'tiny_tok': 0, 'top_calls': 0}
    for r in db.execute('SELECT path, model, entry, %s, max_ctx FROM daily WHERE day >= ? AND day <= ?' % ', '.join(USE_COLS), (d0, d1)):
        path, model, entry = r[:3]
        v = dict(zip(USE_COLS, r[3:]))
        tot = v['inp'] + v['cw'] + v['cr'] + v['out']
        fam = L.family(model)
        p = P.setdefault(path, {'tok': 0, 'calls': 0, 'out': 0, 'think': 0, 'top_tok': 0, 'max_ctx': 0, 'entry': {}, 'fam': {}, 'over_tok': 0, 'over_calls': 0,
                                'loop_tok': 0, 'loop_calls': 0, 'retry_tok': 0, 'retry_calls': 0})
        p['tok'] += tot
        p['entry'][entry] = p['entry'].get(entry, 0) + tot
        p['fam'][fam] = p['fam'].get(fam, 0) + tot
        for k in ('calls', 'out', 'think', 'over_tok', 'over_calls', 'loop_tok', 'loop_calls', 'retry_tok', 'retry_calls'):
            p[k] += v[k]
        p['max_ctx'] = max(p['max_ctx'], r[-1])
        T['tokens'] += tot
        T['calls'] += v['calls']
        if fam in L.TOP:
            p['top_tok'] += tot
            T['top_tokens'] += tot
            T['top_calls'] += v['calls']
            T['tiny_calls'] += v['tiny_calls']
            T['tiny_tok'] += v['tiny_tok']
    for p in P.values():
        p['headless'] = max(p['entry'], key=p['entry'].get) == HEADLESS

    def skey(path):
        """Sessions are kept apart by id; a folder's scripted runs (each its own id) are one group under their name."""
        sid = files.get(path, ('?', ''))[0]
        return 'runs|' + sname(sid) if P.get(path, {}).get('headless') else sid

    def pname(path):
        return sname(files.get(path, ('?', ''))[0])

    S = {}

    def sess(key):
        runs = key.startswith('runs|')
        return S.setdefault(key, {'sid': '' if runs else key, 'name': key[5:] if runs else sname(key), 'tokens': 0, 'calls': 0, 'main': 0, 'agents': 0,
                                  'fam': {}, 'out': 0, 'cost': {}, 'save': {}, 'cause': {}})

    for path, p in P.items():
        s = sess(skey(path))
        s['tokens'] += p['tok']
        s['calls'] += p['calls']
        s['out'] += p['out']
        s['agents' if files.get(path, ('', ''))[1] else 'main'] += p['tok']
        for fam, t in p['fam'].items():
            s['fam'][fam] = s['fam'].get(fam, 0) + t

    E = {}
    for path, kind, key, n, tok, a, b, c, d, info in db.execute('SELECT path, kind, key, n, tok, a, b, c, d, info FROM ev WHERE day >= ? AND day <= ?', (d0, d1)):
        e = E.setdefault(kind, {}).setdefault((path, key), [0, 0, 0, 0, 0, 0, ''])
        for i, x in enumerate((n, tok, a, b, c, d)):
            e[i] += x
        e[6] = e[6] or info

    D = {k: {'kind': k, 'tokens': 0, 'saving': 0, 'basis': BASIS[k], 'fix': FIX[k], 'examples': [], 'notes': []} for k in KINDS}

    def add(kind, key, tokens, saving, text, cause):
        if tokens <= 0:
            return
        D[kind]['tokens'] += tokens
        D[kind]['saving'] += saving
        D[kind]['examples'].append((tokens, text))
        s = sess(key)
        s['cost'][kind] = s['cost'].get(kind, 0) + tokens
        s['save'][kind] = s['save'].get(kind, 0) + saving
        if tokens > s['cause'].get(kind, (0,))[0]:
            s['cause'][kind] = (tokens, text, cause)

    # REPEAT-READ
    for (path, key), e in E.get('REPEAT-READ', {}).items():
        est = int(e[4] * tpc)
        add('REPEAT-READ', skey(path), est, est, '%s, %s: %s: %d repeat reads in the window (%s characters), the extra copies re-read by later calls: about %s tokens' % (
            pname(path), where(path), key, e[0], L.tok(e[1]), L.tok(est)), key)
    # BIG-CONTEXT, LOOP, RETRY-FAIL: per log
    for path, p in P.items():
        if p['over_tok']:
            add('BIG-CONTEXT', skey(path), p['over_tok'], p['over_tok'], '%s, %s: %d replies over the cap, largest prompt %s tokens, %s tokens above the cap' % (
                pname(path), where(path), p['over_calls'], L.tok(p['max_ctx']), L.tok(p['over_tok'])), path)
    for kind, col, label in (('LOOP', 'loop', 'issued a call they had already issued twice or more'), ('RETRY-FAIL', 'retry', 'repeated a call that had failed')):
        best = {}
        for (path, key), e in E.get('LOOP' if kind == 'LOOP' else 'RETRY', {}).items():
            if e[0] > best.get(path, (0, ''))[0]:
                best[path] = (e[0], e[6])
        for path, p in P.items():
            if p[col + '_tok']:
                n, info = best.get(path, (0, ''))
                add(kind, skey(path), p[col + '_tok'], p[col + '_tok'], '%s, %s: %d replies (%s tokens) %s. Most repeated, %d times: %s' % (
                    pname(path), where(path), p[col + '_calls'], L.tok(p[col + '_tok']), label, n, snippet(info, 150)), info[:80])
    # IDLE-WAKE, and the wakes that found nothing on a top model
    groups = {}
    for (path, key), e in E.get('TURN', {}).items():
        if P.get(path, {}).get('headless'):
            continue
        g = groups.setdefault((pname(path), key), [0, 0, 0, 0, 0, 0, '', skey(path)])
        for i in range(6):
            g[i] += e[i]
        g[6] = g[6] or e[6]
    for (name, key), e in groups.items():
        try:
            meta = json.loads(e[6] or '{}')
        except ValueError:
            meta = {}
        kind = meta.get('kind') or 'human'
        often = e[0] >= cfg['wake_min'] and e[0] >= days
        if not ((kind == 'scheduled' and e[0] >= 2) or (kind in ('human', 'peer', 'coordinator', 'system') and meta.get('tag') and often)):
            continue
        text = '%s: woken %d times (%.0f a day) by %s "%s": %s tokens; %d wakes found nothing to do (%s tokens); %d started with the cache expired' % (
            name, e[0], e[0] / max(days, 1.0), 'a schedule' if kind == 'scheduled' else 'a script typing', snippet(meta.get('text'), 60), L.tok(e[1]), e[2], L.tok(e[5]), e[3])
        add('IDLE-WAKE', e[7], e[1], e[5], text, meta.get('text') or key)
        if e[5] and e[4] >= 0.9 * e[1]:
            add('TOP-MODEL-SIMPLE', e[7], e[5], e[5], '%s: %d wakes by "%s" found nothing to do and ran on a top model: %s tokens' % (
                name, e[2], snippet(meta.get('text'), 60), L.tok(e[5])), 'wake ' + str(meta.get('text') or key))
    # TOP-MODEL-SIMPLE: scripted runs (one line a folder) and small look-up sub-agents
    tools, runs = {}, {}
    for (path, key), e in E.get('TOOL', {}).items():
        tools[path] = tools.get(path, 0) + e[0]
    for path, p in P.items():
        agent = files.get(path, ('?', ''))[1]
        if not p['top_tok']:
            continue
        fam = max((f for f in p['fam'] if f in L.TOP), key=lambda f: p['fam'][f])
        if p['headless']:
            r = runs.setdefault((skey(path), fam), [0, 0, 0])
            r[0] += 0 if agent else 1
            r[1] += p['calls']
            r[2] += p['top_tok']
        elif agent and p['top_tok'] == p['tok'] and not p['think'] and p['out'] <= cfg['mech_out'] and tools.get(path, 0) <= cfg['mech_tools']:
            add('TOP-MODEL-SIMPLE', skey(path), p['top_tok'], p['top_tok'], '%s, %s: a small job on %s (%d replies, %d tool calls, %s output tokens, no thinking): %s tokens' % (
                pname(path), where(path), fam.capitalize(), p['calls'], tools.get(path, 0), L.tok(p['out']), L.tok(p['top_tok'])), 'small sub-agent')
    for (key, fam), r in runs.items():
        add('TOP-MODEL-SIMPLE', key, r[2], r[2], '%s: %d scripted runs on %s: %d replies, %s tokens' % (key[5:], r[0], fam.capitalize(), r[1], L.tok(r[2])), 'scripted runs on ' + fam)
    # RULES-LOAD: the text loaded into every context, read again by every call
    base = [0, 0, 0]
    for (path, key), e in E.get('BASE', {}).items():
        base[0 if key == 'known' else 1] += e[0]
        base[2] += e[1]
    by_file, rule_sess = {}, {}
    for (path, key), e in E.get('RULE', {}).items():
        est = int(e[4] * rpc)
        agent = files.get(path, ('?', ''))[1]
        part = 'sub-agents' if agent else 'scripted runs' if P.get(path, {}).get('headless') else 'sessions'
        f = by_file.setdefault(key, {'loads': 0, 'chars': 0, 'est': 0, 'parts': {}})
        f['loads'] += e[0]
        f['chars'] += e[1]
        f['est'] += est
        f['parts'][part] = f['parts'].get(part, 0) + est
        if est:
            x = rule_sess.setdefault(skey(path), [0, 0, 0, ''])
            x[0] += est
            x[1] += est if part != 'sessions' else 0
            if est > x[2]:
                x[2], x[3] = est, key
    raw = sum(f['est'] for f in by_file.values())
    scale = min(1.0, base[2] / float(raw)) if raw and base[0] and not base[1] else 1.0       # never more than the contexts held
    for f in by_file.values():
        f['est'] = int(f['est'] * scale)
        f['parts'] = {k: int(v * scale) for k, v in f['parts'].items()}
    for key, x in rule_sess.items():
        est, save_ = int(x[0] * scale), int(x[1] * scale)
        D['RULES-LOAD']['tokens'] += est
        D['RULES-LOAD']['saving'] += save_
        s = sess(key)
        s['cost']['RULES-LOAD'], s['save']['RULES-LOAD'] = est, save_
        s['cause']['RULES-LOAD'] = (est, '%s: rule files and listings re-read on every call: about %s tokens; the largest is %s' % (s['name'], L.tok(est), x[3]), x[3])
    rule_files = []
    for key, f in sorted(by_file.items(), key=lambda kv: -kv[1]['est']):
        parts = ', '.join('%s %s' % (k, L.tok(v)) for k, v in sorted(f['parts'].items(), key=lambda kv: -kv[1]))
        text = '%s: loaded %d times (%s characters each on average), re-read on every call: about %s tokens (%s)' % (
            key, f['loads'], L.tok(f['chars'] / max(1, f['loads'])), L.tok(f['est']), parts)
        D['RULES-LOAD']['examples'].append((f['est'], text))
        rule_files.append({'key': key, 'loads': f['loads'], 'chars': f['chars'], 'tokens': f['est'], 'per_day': f['est'] / days,
                           'save_per_day': (f['est'] - f['parts'].get('sessions', 0)) / days, 'text': text})
    if base[0]:
        D['RULES-LOAD']['notes'].append('Measured: what each context held at its first call (system prompt, tool definitions, rules, listings, first prompt) was read again by every call: %s tokens a day, %.0f %% of all tokens%s.' % (
            L.tok(base[2] / days), 100.0 * base[2] / max(1, T['tokens']), '' if not base[1] else ' (%d %% of the replies are in contexts whose start is not on record and are left out)' % round(100.0 * base[1] / (base[0] + base[1]))))
    starts = {}
    for (path, key), e in E.get('START', {}).items():
        x = starts.setdefault(key.split(' ')[0], [0, 0, 0])
        for i in range(3):
            x[i] += e[i]
    for k, label in (('agent', 'sub-agent'), ('main', 'session')):
        if starts.get(k, [0])[0]:
            n = float(starts[k][0])
            D['RULES-LOAD']['notes'].append('A new %s context holds %s tokens at its first call (measured, %d starts); %s characters of that are rule files and listings.' % (
                label, L.tok(starts[k][1] / n), n, L.tok(starts[k][2] / n)))
    hook = sum(e[4] for e in E.get('HOOK', {}).values())
    if hook:
        D['RULES-LOAD']['notes'].append('Hook output logged next to the prompts: at most about %s tokens a day re-read (upper bound: not all hook output reaches the model).' % L.tok(hook * rpc / days))
    if T['top_calls']:
        D['TOP-MODEL-SIMPLE']['notes'].append('For scale: %d %% of the replies on top models were single small steps (at most %d output tokens, no thinking), %s tokens. That is how tool loops run; it is not counted as waste.' % (
            round(100.0 * T['tiny_calls'] / T['top_calls']), cfg['tiny_out'], L.tok(T['tiny_tok'])))
    fails = sum(e[0] for e in E.get('FAIL', {}).values())
    api = sum(e[0] for e in E.get('API-ERROR', {}).values())
    if fails or api:
        D['RETRY-FAIL']['notes'].append('All failed tool calls in the window: %d. API errors: %d.' % (fails, api))
    comp = E.get('COMPACT', {})
    if comp:
        n = sum(e[0] for e in comp.values())
        D['BIG-CONTEXT']['notes'].append('Compactions in the window: %d, at %s tokens on average.' % (n, L.tok(sum(e[1] for e in comp.values()) / max(1, n))))

    dets = []
    for k in KINDS:
        d = D[k]
        d['examples'] = [t for _, t in sorted(d['examples'], key=lambda x: -x[0])[:top]]
        d['per_day'] = d['tokens'] / days
        d['saving_per_day'] = d['saving'] / days
        d['share'] = d['tokens'] / float(T['tokens']) if T['tokens'] else 0.0
        dets.append(d)
    sessions = []
    for s in sorted(S.values(), key=lambda s: -s['tokens']):
        flags = []
        for k in KINDS:
            cost = s['cost'].get(k, 0)
            if k == 'RULES-LOAD' and cost < 0.3 * s['tokens']:
                continue                                       # the usual overhead: reported once for all sessions, not per session
            if cost / days >= cfg['flag_min'] and k in s['cause']:
                flags.append({'kind': k, 'why': s['cause'][k][1], 'fix': FIX[k], 'tokens': cost, 'per_day': cost / days, 'saving_per_day': s['save'].get(k, 0) / days,
                              'basis': BASIS[k], 'cause': str(s['cause'][k][2])[:200]})
        fam = max(s['fam'], key=s['fam'].get) if s['fam'] else ''
        sessions.append({'sid': s['sid'], 'name': s['name'], 'tokens': s['tokens'], 'calls': s['calls'], 'main': s['main'], 'agents': s['agents'], 'out': s['out'],
                         'family': fam, 'family_share': s['fam'].get(fam, 0) / float(s['tokens']) if s['tokens'] else 0.0,
                         'protected': any(p.search(s['name']) for p in prot), 'flags': flags})
    sc = db.execute("SELECT v FROM meta WHERE k = 'scanned'").fetchone()
    return {'at': now, 'from_day': d0, 'to_day': d1, 'days': days, 'totals': T, 'detectors': dets, 'sessions': sessions, 'rule_files': rule_files[:12],
            'tokens_per_char': tpc, 'calibrated_on': cal[0] if calibrated else 0, 'rule_chars_per_token': cfg['rule_cpt'],
            'base_per_day': base[2] / days, 'scan': json.loads(sc[0]) if sc else None}


def render(R, top_sessions=8):
    T = R['totals']
    out = ['Token waste, %s to %s (%.1f days): %s tokens in %d replies were read from the logs.' % (R['from_day'], R['to_day'], R['days'], L.tok(T['tokens']), T['calls'])]
    out.append('Estimates turn characters into tokens. Tool output: %.1f characters a token (%s). Rule and listing text: %.1f characters a token (an assumption, capped by what the contexts held).' % (
        1 / R['tokens_per_char'], 'measured on %d tool results in these logs' % R['calibrated_on'] if R['calibrated_on'] else 'rule of thumb, too few clean steps to measure', R['rule_chars_per_token']))
    out.append('One reply can be in two detectors: do not add the lines up.')
    for d in R['detectors']:
        out.append('')
        out.append('%s: %s tokens a day (%s), %.1f %% of all tokens. Fixing it would save up to %s a day (estimate).' % (
            d['kind'], L.tok(d['per_day']), d['basis'], 100 * d['share'], L.tok(d['saving_per_day'])))
        out.append('  Fix: ' + d['fix'])
        out += ['  ' + n for n in d['notes']]
        out += ['  - ' + e for e in d['examples']]
        if not d['tokens']:
            out.append('  Nothing found in this window.')
    flagged = [s for s in R['sessions'] if s['flags']]
    out.append('')
    out.append('Sessions flagged: %d of %d.' % (len(flagged), len(R['sessions'])))
    for s in flagged[:top_sessions]:
        out.append('  %s%s (%s tokens): %s' % (s['name'], ' [protected: report only]' if s['protected'] else '', L.tok(s['tokens']),
                                              ', '.join('%s %s a day' % (f['kind'], L.tok(f['per_day'])) for f in s['flags'])))
    return '\n'.join(out)


def flags_doc(R):
    """The flagged sessions in the format the Usage view reads (sessions joined by sid; kinds are the detector names)."""
    sessions = []
    for s in R['sessions']:
        if not s['flags']:
            continue
        sessions.append({'name': s['name'], 'sid': s['sid'], 'protected': s['protected'],
                         'top': {'family': s['family'], 'share': round(s['family_share'], 3), 'calls': s['calls'], 'avgOut': round(s['out'] / max(1, s['calls'])), 'tokens': s['tokens']},
                         'flags': [{'kind': f['kind'], 'why': f['why'], 'fix': f['fix'], 'basis': f['basis'], 'tokensPerDay': round(f['per_day']), 'cause': f['cause']} for f in s['flags']]})
    return {'at': time.strftime('%Y-%m-%dT%H:%M:%S', time.localtime(R['at'])), 'hours': round(R['days'] * 24, 1), 'by': 'token_waste', 'sessions': sessions}


def merge_flags(path, doc):
    """Write our flags into a shared flags file and keep what other tools put there (kinds that are not ours)."""
    old = L.read_json(path, {}) or {}
    mine = {s['sid']: s for s in doc['sessions']}
    out = []
    for s in old.get('sessions') or []:
        keep = [f for f in s.get('flags') or [] if f.get('kind') not in KINDS]
        m = mine.pop(s.get('sid'), None)
        if m:
            s = dict(s, flags=keep + m['flags'])
        elif keep:
            s = dict(s, flags=keep)
        else:
            continue
        out.append(s)
    out += mine.values()
    merged = dict(old, sessions=out, at=doc['at'], hours=old.get('hours') or doc['hours'])
    L.write_json(path, merged)
    return merged


def usage_names():
    try:
        db = L.open_ro(L.usage_db_path())
    except (sqlite3.Error, OSError):
        return {}
    try:
        return L.session_names(db)
    except sqlite3.Error:
        return {}
    finally:
        db.close()


def main(argv=None):
    ap = argparse.ArgumentParser(description='Where tokens are wasted, with evidence, from the Claude Code logs.')
    ap.add_argument('cmd', choices=('scan', 'report', 'flags'))
    ap.add_argument('--state', help='state folder (default: tokenMonitor.stateDir or ~/.mesh/token-monitor)')
    ap.add_argument('--projects', help='Claude Code logs folder (default ~/.claude/projects)')
    ap.add_argument('--days', type=int, default=7, help='scan: logs touched in the last N days')
    ap.add_argument('--max-seconds', type=int, default=240, help='scan: stop between files after this long (0 = no limit)')
    ap.add_argument('--since', default='1d', help='report, flags: window start; whole local days are used')
    ap.add_argument('--until')
    ap.add_argument('--top', type=int, default=5)
    ap.add_argument('--json', action='store_true')
    ap.add_argument('--out', help='flags: merge into this flags file')
    a = ap.parse_args(argv)
    db = open_state(a.state)
    try:
        if a.cmd == 'scan':
            st = scan(db, a.projects, a.days, a.max_seconds)
            print('Scanned %d logs, %s bytes new, in %.1f s.%s' % (st['files'], L.tok(st['bytes']), st['seconds'], ' %d logs left for the next run.' % st['left'] if st['left'] else ''))
            return 0
        R = analyze(db, L.parse_when(a.since), L.parse_when(a.until) if a.until else None, usage_names(), top=a.top)
        if a.cmd == 'flags':
            doc = flags_doc(R)
            if a.out:
                merge_flags(L.expand(a.out), doc)
            json.dump(doc, sys.stdout, indent=1, ensure_ascii=False)
            print()
        elif a.json:
            json.dump(R, sys.stdout, indent=1, ensure_ascii=False)
            print()
        else:
            print(render(R))
        return 0
    finally:
        db.close()


if __name__ == '__main__':
    sys.exit(main())
