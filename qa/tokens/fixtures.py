#!/usr/bin/env python3
"""Small fake Claude Code logs for the token tests. Lines copy the real layout (key order included), so the readers are
tested on the shapes they meet in real logs. Nothing here touches a live session, the live app or the network."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time

os.environ['TZ'] = 'Asia/Seoul'
time.tzset()

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(REPO, 'scripts'))
CWD = '/work/proj'                 # not under /Users, so no line looks synced in from another machine


def iso(ts):
    return time.strftime('%Y-%m-%dT%H:%M:%S', time.gmtime(ts)) + '.%03dZ' % int((ts % 1) * 1000)


def at(text):
    """Epoch seconds of a local 'YYYY-MM-DD HH:MM[:SS]'."""
    for f in ('%Y-%m-%d %H:%M:%S', '%Y-%m-%d %H:%M'):
        try:
            return time.mktime(time.strptime(text, f))
        except ValueError:
            continue
    raise ValueError(text)


def yesterday(hhmm='10:00'):
    """Epoch seconds of yesterday at a local HH:MM: always in the past and always inside the database's 40 days."""
    lt = time.localtime(time.time() - 86400)
    return at(time.strftime('%Y-%m-%d ', lt) + hhmm)


class Log:
    """One log file: a session's main thread, or one sub-agent of it."""

    def __init__(self, root, project, sid, agent='', meta=None, entry='cli'):
        self.sid, self.agent, self.entry, self.n = sid, agent, entry, 0
        d = os.path.join(root, project)
        if agent:
            d = os.path.join(d, sid, 'subagents')
        os.makedirs(d, exist_ok=True)
        self.path = os.path.join(d, (agent or sid) + '.jsonl')
        if agent and meta is not None:
            with open(self.path[:-6] + '.meta.json', 'w') as fh:
                json.dump(meta, fh)
        open(self.path, 'a').close()

    def _w(self, obj):
        with open(self.path, 'a', encoding='utf8') as fh:
            fh.write(json.dumps(obj, ensure_ascii=False, separators=(',', ':')) + '\n')

    def _head(self):
        self.n += 1
        h = {'parentUuid': 'u%05d' % (self.n - 1), 'isSidechain': bool(self.agent)}
        if self.agent:
            h['agentId'] = self.agent.replace('agent-', '')
        return h

    def _tail(self, ts):
        return {'uuid': 'u%05d' % self.n, 'timestamp': iso(ts), 'userType': 'external', 'entrypoint': self.entry, 'cwd': CWD, 'sessionId': self.sid, 'version': '2.1.352'}

    def title(self, name):
        self._w({'type': 'custom-title', 'customTitle': name, 'sessionId': self.sid})

    def prompt(self, text, ts, kind='human', source='typed', meta=False, pid=None):
        o = self._head()
        o.update({'promptId': pid or 'p%05d' % self.n, 'type': 'user', 'message': {'role': 'user', 'content': text}})
        if meta:
            o['isMeta'] = True
        o.update({'origin': {'kind': kind}, 'promptSource': source})
        o.update(self._tail(ts))
        self._w(o)

    def reply(self, rid, model, usage, ts, blocks=None, effort='medium', think=0, lines=None):
        """One API reply. usage = (input, cache write, cache read, output). Logged once per content block, like the real
        logs: every line carries the same id and the same usage."""
        blocks = blocks or [{'type': 'text', 'text': 'ok'}]
        u = {'input_tokens': usage[0], 'cache_creation_input_tokens': usage[1], 'cache_read_input_tokens': usage[2], 'output_tokens': usage[3],
             'output_tokens_details': {'thinking_tokens': think}, 'service_tier': 'standard'}
        for i, b in enumerate(blocks if lines is None else blocks * lines):
            o = self._head()
            o['message'] = {'model': model, 'id': rid, 'type': 'message', 'role': 'assistant', 'content': [b], 'stop_reason': 'tool_use' if b.get('type') == 'tool_use' else 'end_turn', 'usage': u}
            o.update({'requestId': 'req_' + rid, 'type': 'assistant', 'apiBlockIndex': i, 'effort': effort, 'perTurnEffort': effort})
            o.update(self._tail(ts))
            self._w(o)

    def result(self, tool_id, content, ts, error=False, extra=None):
        o = self._head()
        block = {'tool_use_id': tool_id, 'type': 'tool_result', 'content': content}
        if error:
            block['is_error'] = True
        o.update({'promptId': 'p', 'type': 'user', 'message': {'role': 'user', 'content': [block]}})
        o.update(self._tail(ts))
        o['toolUseResult'] = extra if extra is not None else {'stdout': content if isinstance(content, str) else '', 'stderr': '', 'interrupted': False}
        self._w(o)

    def attachment(self, kind, ts, **fields):
        o = self._head()
        o['attachment'] = dict({'type': kind}, **fields)
        o['type'] = 'attachment'
        o.update(self._tail(ts))
        self._w(o)

    def system(self, subtype, ts, **fields):
        o = self._head()
        o.update({'type': 'system', 'subtype': subtype, 'content': fields.pop('content', subtype), 'isMeta': False})
        o.update(fields)
        o.update(self._tail(ts))
        self._w(o)

    def raw(self, obj):
        self._w(obj)


def tool(name, tool_id, **inp):
    return {'type': 'tool_use', 'id': tool_id, 'name': name, 'input': inp}


def read_result(path, text):
    """toolUseResult of a Read call, as Claude Code logs it."""
    n = text.count('\n') + 1
    return {'type': 'text', 'file': {'filePath': path, 'content': text, 'numLines': n, 'startLine': 1, 'totalLines': n}}


class Sandbox:
    """A temp folder with projects/ (fake logs), state/ and an optional usage database built by the app's own reader."""

    def __init__(self):
        self.dir = tempfile.mkdtemp(prefix='token-test-')
        self.projects = os.path.join(self.dir, 'projects')
        self.state = os.path.join(self.dir, 'state')
        self.db = os.path.join(self.dir, 'usage.sqlite')
        os.makedirs(self.projects)

    def log(self, project, sid, agent='', meta=None, entry='cli'):
        return Log(self.projects, project, sid, agent, meta, entry)

    def build_db(self, machine='TestMac'):
        """Run usage-core.js (the app's reader) over the fake logs. Returns False when node cannot do it."""
        node = shutil.which('node')
        if not node:
            return False
        js = ("const {openUsage}=require(%s);(async()=>{const u=openUsage({file:%s,home:%s,machine:%s,projects:%s});"
              "await u.scan([]);u.close();})().catch(e=>{console.error(e.message);process.exit(1)});") % tuple(
            json.dumps(x) for x in (os.path.join(REPO, 'usage-core.js'), self.db, self.dir, machine, self.projects))
        r = subprocess.run([node, '-e', js], capture_output=True, text=True, timeout=60, cwd=REPO)
        return r.returncode == 0 and os.path.exists(self.db)

    def close(self):
        shutil.rmtree(self.dir, ignore_errors=True)
