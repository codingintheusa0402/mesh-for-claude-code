#!/usr/bin/env python3
"""token_report.py on small fake logs: each reply counted once, sub-agents apart, time filter, tasks, and the database
(built by the app's own reader) agreeing with the raw logs. Headless, no model, no network, no live session."""
import io
import json
import os
import sys
import time
import unittest
from contextlib import redirect_stdout

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import fixtures as F  # noqa: E402
import token_lib as L  # noqa: E402
import token_report as TR  # noqa: E402

T0 = F.yesterday('10:00')
NOW = F.yesterday('12:00')


def build():
    sb = F.Sandbox()
    a = sb.log('-work-proj', 'aaaa1111-0000-0000-0000-000000000001')
    a.title('Alpha')
    a.prompt('first job: count the widgets', T0 - 7200)
    a.reply('msg_old', 'claude-sonnet-5-5', (5, 100, 1000, 50), T0 - 7100)                               # before the window
    a.prompt('second job: paint the fence', T0 + 60)
    a.reply('msg_a1', 'claude-sonnet-5-5', (2, 200, 3000, 40), T0 + 70,
            blocks=[{'type': 'thinking', 'thinking': ''}, {'type': 'text', 'text': 'plan'}, F.tool('Bash', 'toolu_1', command='ls')])   # logged 3 times
    a.result('toolu_1', 'file.txt', T0 + 75)
    a.reply('msg_a2', 'claude-sonnet-5-5', (2, 20, 3300, 60), T0 + 80)
    a.prompt('<local-command-stdout>noise</local-command-stdout>', T0 + 85)                          # not a typed prompt
    a.prompt('third job: wash the car', T0 + 600)
    a.reply('msg_a3', 'claude-fable-5-2', (1, 10, 5000, 900), T0 + 660, blocks=[F.tool('Agent', 'toolu_2', description='Count beans')])
    g = sb.log('-work-proj', a.sid, 'agent-abc1234def', meta={'agentType': 'general-purpose', 'description': 'Count beans', 'model': 'haiku'})
    g.prompt('You are a counter. Count the beans.', T0 + 661)
    g.reply('msg_g1', 'claude-haiku-5-5', (3, 500, 0, 30), T0 + 665, blocks=[{'type': 'text', 'text': 'a'}, F.tool('Bash', 'toolu_g', command='wc')])
    g.reply('msg_g2', 'claude-haiku-5-5', (3, 50, 500, 20), T0 + 670)
    b = sb.log('-work-other', 'bbbb2222-0000-0000-0000-000000000002')
    b.title('Beta')
    b.prompt('hello', T0 + 1800)
    b.reply('msg_b1', 'claude-fable-5-2', (4, 4000, 0, 100), T0 + 1810)
    return sb


class ReportTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.sb = build()
        cls.has_db = cls.sb.build_db()

    @classmethod
    def tearDownClass(cls):
        cls.sb.close()

    def rep(self, by, source, **kw):
        return TR.report(T0, None, by, source, self.sb.db, self.sb.projects, now=NOW, **kw)

    def test_raw_counts_each_reply_once(self):
        R = self.rep(('session', 'model', 'part'), 'raw')
        # 6 replies in the window, one of them logged three times and one twice
        self.assertEqual(R['totals']['replies'], 6)
        self.assertEqual(R['totals']['input'], 2 + 2 + 1 + 3 + 3 + 4)
        self.assertEqual(R['totals']['cache_write'], 200 + 20 + 10 + 500 + 50 + 4000)
        self.assertEqual(R['totals']['cache_read'], 3000 + 3300 + 5000 + 0 + 500 + 0)
        self.assertEqual(R['totals']['output'], 40 + 60 + 900 + 30 + 20 + 100)
        rows = {(r['session'], r['model'], r['part']): r for r in R['rows']}
        self.assertEqual(rows[('Alpha', 'sonnet-5-5', 'main')]['replies'], 2)
        self.assertEqual(rows[('Alpha', 'haiku-5-5', 'sub-agents')]['total'], 3 + 500 + 0 + 30 + 3 + 50 + 500 + 20)
        self.assertEqual(rows[('Beta', 'fable-5-2', 'main')]['total'], 4104)

    def test_time_filter(self):
        R = TR.report(T0 + 300, T0 + 1000, ('session',), 'raw', self.sb.db, self.sb.projects, now=NOW)
        self.assertEqual(R['totals']['replies'], 3)                     # msg_a3 and the two sub-agent replies
        self.assertEqual([r['session'] for r in R['rows']], ['Alpha'])

    def test_agent_and_task(self):
        R = self.rep(('session', 'agent'), 'raw')
        labels = [r['agent'] for r in R['rows']]
        self.assertIn('main thread', labels)
        self.assertTrue(any('Count beans' in x and 'general-purpose' in x for x in labels), labels)
        R = self.rep(('task',), 'raw')
        self.assertTrue(R['task_is_estimate'])
        tasks = {r['task']: r for r in R['rows']}
        paint = [k for k in tasks if 'paint the fence' in k]
        self.assertEqual(len(paint), 1, list(tasks))
        self.assertEqual(tasks[paint[0]]['replies'], 2)                 # the wrapped command output did not start a new task
        self.assertTrue(any('wash the car' in k for k in tasks))
        self.assertTrue(any('Count beans' in k for k in tasks))
        hidden = self.rep(('task',), 'raw', show_text=False)
        self.assertFalse(any('paint' in r['task'] for r in hidden['rows']))

    def test_database_agrees_with_raw_logs(self):
        if not self.has_db:
            self.skipTest('node with node:sqlite is not available')
        for by in (('sid', 'model'), ('session', 'part'), ('task',), ('hour', 'family')):
            a, b = self.rep(by, 'db'), self.rep(by, 'raw')
            self.assertEqual(a['totals'], b['totals'], by)
            strip = lambda R: sorted((tuple(r[d] for d in by), r['replies'], r['input'], r['cache_write'], r['cache_read'], r['output']) for r in R['rows'])
            self.assertEqual(strip(a), strip(b), by)
        ok, text = TR.check(T0, NOW, self.sb.db, self.sb.projects, now=NOW)
        self.assertTrue(ok, text)

    def test_auto_falls_back_to_raw_when_database_is_stale_or_missing(self):
        R = TR.report(T0, None, ('session',), 'auto', os.path.join(self.sb.dir, 'none.sqlite'), self.sb.projects, now=NOW)
        self.assertEqual(R['source'], 'raw logs')
        self.assertEqual(R['totals']['replies'], 6)
        if self.has_db:
            R = TR.report(T0, None, ('session',), 'auto', self.sb.db, self.sb.projects, stale_min=15, now=NOW + 10 * 86400)
            self.assertEqual(R['source'], 'raw logs')
            self.assertTrue(any('older than' in n for n in R['notes']))

    def test_cli_text_and_json(self):
        out = io.StringIO()
        with redirect_stdout(out):
            rc = TR.main(['--since', time.strftime('%Y-%m-%d %H:%M', time.localtime(T0)), '--source', 'raw', '--projects', self.sb.projects, '--db', self.sb.db, '--json'])
        self.assertEqual(rc, 0)
        J = json.loads(out.getvalue())
        self.assertEqual(J['totals']['replies'], 6)
        self.assertTrue(J['measured'])
        text = TR.render(self.rep(('session', 'model', 'part'), 'raw'))
        self.assertIn('each reply counted once', text)
        self.assertIn('Alpha / haiku-5-5 / sub-agents', text)

    def test_line_kinds_on_real_layouts(self):
        kinds = []
        for line, _ in L.read_lines(os.path.join(self.sb.projects, '-work-proj', 'aaaa1111-0000-0000-0000-000000000001.jsonl')):
            kinds.append(L.line_kind(line))
        self.assertEqual(kinds[0], 'custom-title')
        self.assertEqual(kinds.count('assistant'), 1 + 3 + 1 + 1)
        self.assertEqual(kinds.count('user'), 4 + 1)

    def test_read_lines_resumes_from_an_offset_and_skips_a_half_written_line(self):
        p = os.path.join(self.sb.dir, 'x.jsonl')
        with open(p, 'wb') as fh:
            fh.write(b'{"a":1}\n{"b":2}\n{"c":')                       # last line still being written
        got = list(L.read_lines(p, chunk=4))
        self.assertEqual([g[0] for g in got], [b'{"a":1}', b'{"b":2}'])
        self.assertEqual(got[-1][1], 16)
        with open(p, 'ab') as fh:
            fh.write(b'3}\n')
        self.assertEqual([g[0] for g in L.read_lines(p, got[-1][1], chunk=4)], [b'{"c":3}'])


if __name__ == '__main__':
    unittest.main(verbosity=1)
