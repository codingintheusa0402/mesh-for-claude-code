#!/usr/bin/env python3
"""token_waste.py on a small fake log: each reply counted once, the LOOP, RETRY-FAIL and BIG-CONTEXT numbers, and a scan in
two steps (saved offset and state) giving the same totals as a scan in one go. Headless, no model, no network."""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import fixtures as F  # noqa: E402
import token_waste as W  # noqa: E402

T0 = F.yesterday('10:00')
NOW = F.yesterday('12:00')
SID = 'aaaa1111-0000-0000-0000-00000000000b'
POLL = 'sleep 60; tail -1 job.log'
USE = {'r1': (10, 1000, 50000, 100), 'r2': (10, 100, 51000, 50), 'r3': (10, 100, 51200, 50), 'r4': (10, 100, 51400, 50),
       'r5': (10, 100, 51600, 50), 'r6': (10, 100, 260000, 50), 'r7': (10, 100, 52000, 50), 'r8': (10, 100, 52100, 50)}
SQL = 'SELECT SUM(calls), SUM(inp + cw + cr + out), SUM(loop_calls), SUM(loop_tok), SUM(retry_calls), SUM(retry_tok), SUM(over_calls), SUM(over_tok) FROM daily'


def part1(a):
    a.title('Alpha')
    a.prompt('do the work', T0)
    a.reply('r1', 'claude-sonnet-5-5', USE['r1'], T0 + 10, blocks=[{'type': 'text', 'text': 'plan'}, F.tool('Bash', 't1', command='make build')])   # logged twice
    a.result('t1', 'ok', T0 + 20)
    for i, rid in enumerate(('r2', 'r3', 'r4')):                      # the same wait three times: the third is a loop
        a.reply(rid, 'claude-sonnet-5-5', USE[rid], T0 + 30 + i * 20, blocks=[F.tool('Bash', 't' + rid[1], command=POLL)])
        a.result('t' + rid[1], 'running', T0 + 40 + i * 20)


def part2(a):
    a.reply('r5', 'claude-sonnet-5-5', USE['r5'], T0 + 100, blocks=[F.tool('Bash', 't5', command=POLL)])      # and a fourth time
    a.result('t5', 'done', T0 + 110)
    a.reply('r6', 'claude-sonnet-5-5', USE['r6'], T0 + 120)                                                       # a prompt of 260,110 tokens
    a.reply('r7', 'claude-sonnet-5-5', USE['r7'], T0 + 130, blocks=[F.tool('Bash', 't7', command='cat missing.txt')])
    a.result('t7', 'cat: missing.txt: No such file or directory', T0 + 140, error=True)
    a.reply('r8', 'claude-sonnet-5-5', USE['r8'], T0 + 150, blocks=[F.tool('Bash', 't8', command='cat missing.txt')])   # the same failing call again
    a.result('t8', 'cat: missing.txt: No such file or directory', T0 + 160, error=True)


def tot(*rids):
    return sum(sum(USE[r]) for r in rids)


EXPECT = (8, tot(*USE), 2, tot('r4', 'r5'), 1, tot('r8'), 1, 10 + 100 + 260000 - 200000)


class WasteTest(unittest.TestCase):
    def test_one_pass_numbers(self):
        sb = F.Sandbox()
        try:
            a = sb.log('-work-proj', SID)
            part1(a)
            part2(a)
            db = W.open_state(sb.state)
            st = W.scan(db, sb.projects, days=7, max_seconds=0)
            self.assertEqual(st['files'], 1)
            self.assertEqual(tuple(db.execute(SQL).fetchone()), EXPECT)
            self.assertEqual(W.scan(db, sb.projects, days=7, max_seconds=0)['files'], 0)          # nothing new: nothing read again
            self.assertEqual(tuple(db.execute(SQL).fetchone()), EXPECT)
            R = W.analyze(db, T0 - 3600, None, None, W.settings(flag_min=1), NOW)
            d = {x['kind']: x for x in R['detectors']}
            self.assertEqual(R['totals']['calls'], 8)
            self.assertEqual(R['totals']['tokens'], tot(*USE))
            self.assertEqual(d['LOOP']['tokens'], tot('r4', 'r5'))
            self.assertIn(POLL, d['LOOP']['examples'][0])
            self.assertEqual(d['RETRY-FAIL']['tokens'], tot('r8'))
            self.assertIn('No such file', d['RETRY-FAIL']['examples'][0])
            self.assertEqual(d['BIG-CONTEXT']['tokens'], 60110)
            self.assertEqual(d['REPEAT-READ']['tokens'], 0)
            flagged = {f['kind'] for s in R['sessions'] for f in s['flags']}
            self.assertTrue({'LOOP', 'RETRY-FAIL', 'BIG-CONTEXT'} <= flagged, flagged)
            self.assertEqual(R['sessions'][0]['name'], 'Alpha')
            text = W.render(R)
            self.assertIn('LOOP', text)
            doc = W.flags_doc(R)
            self.assertEqual(doc['sessions'][0]['sid'], SID)
            db.close()
        finally:
            sb.close()

    def test_scan_in_two_steps_equals_one_pass(self):
        sb = F.Sandbox()
        try:
            a = sb.log('-work-proj', SID)
            part1(a)
            db = W.open_state(sb.state)
            W.scan(db, sb.projects, days=7, max_seconds=0)
            self.assertEqual(db.execute(SQL).fetchone()[0], 4)
            part2(a)
            W.scan(db, sb.projects, days=7, max_seconds=0)
            self.assertEqual(tuple(db.execute(SQL).fetchone()), EXPECT)       # the loop count carried over in the saved state
            db.close()
        finally:
            sb.close()


if __name__ == '__main__':
    unittest.main(verbosity=1)
