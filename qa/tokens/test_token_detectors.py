#!/usr/bin/env python3
"""token_waste.py detectors that had no test: REPEAT-READ, TOP-MODEL-SIMPLE, IDLE-WAKE and RULES-LOAD, each on a small fake log
with the exact number worked out by hand, and a case that must not count. Headless, no model, no network."""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import fixtures as F  # noqa: E402
import token_waste as W  # noqa: E402

T0 = F.yesterday('10:00')
NOW = F.yesterday('12:00')
SONNET, FABLE = 'claude-sonnet-5-5', 'claude-fable-5-2'


def sid(n):
    return 'cccc%04d-0000-0000-0000-000000000000' % n


def analyze(sb, **cfg):
    db = W.open_state(sb.state)
    try:
        W.scan(db, sb.projects, days=7, max_seconds=0, now=NOW)
        R = W.analyze(db, T0 - 3600, None, None, W.settings(**dict({'flag_min': 1}, **cfg)), NOW)
    finally:
        db.close()
    return R, {d['kind']: d for d in R['detectors']}


class DetectorTest(unittest.TestCase):
    def setUp(self):
        self.sb = F.Sandbox()

    def tearDown(self):
        self.sb.close()

    def test_repeat_read(self):
        a = self.sb.log('-work-proj', sid(1))
        a.title('Reader')
        a.prompt('look at the file', T0)
        text = 'x' * 3000
        other = 'y' * 3000
        # read the same file and range twice, nothing edited: the second copy sits in the context
        a.reply('r1', SONNET, (10, 0, 10000, 50), T0 + 10, blocks=[F.tool('Read', 't1', file_path='/work/a.py')])
        a.result('t1', text, T0 + 11, extra=F.read_result('/work/a.py', text))
        a.reply('r2', SONNET, (10, 0, 10000, 50), T0 + 20, blocks=[F.tool('Read', 't2', file_path='/work/a.py')])
        a.result('t2', text, T0 + 21, extra=F.read_result('/work/a.py', text))
        # a different file read twice with different content (it changed on disk): not a repeat
        a.reply('r3', SONNET, (10, 0, 10000, 50), T0 + 30, blocks=[F.tool('Read', 't3', file_path='/work/b.py')])
        a.result('t3', other, T0 + 31, extra=F.read_result('/work/b.py', other))
        a.reply('r4', SONNET, (10, 0, 10000, 50), T0 + 40, blocks=[F.tool('Read', 't4', file_path='/work/b.py')])
        a.result('t4', other + 'z', T0 + 41, extra=F.read_result('/work/b.py', other + 'z'))
        a.reply('r5', SONNET, (10, 0, 10000, 50), T0 + 50)
        R, d = analyze(self.sb)
        # the extra 3,000 characters are re-read by r3, r4 and r5: 9,000 characters at 0.25 tokens a character (too few clean
        # steps to measure the ratio) = 2,250 tokens, an estimate
        self.assertEqual(R['tokens_per_char'], W.DEFAULT_TPC)
        self.assertEqual(d['REPEAT-READ']['tokens'], 2250)
        self.assertEqual(d['REPEAT-READ']['basis'], 'estimate')
        self.assertIn('/work/a.py', d['REPEAT-READ']['examples'][0])
        self.assertNotIn('/work/b.py', ' '.join(d['REPEAT-READ']['examples']))

    def test_top_model_simple(self):
        main = self.sb.log('-work-proj', sid(2))
        main.title('Boss')
        main.prompt('check things', T0)
        main.reply('m1', SONNET, (10, 0, 5000, 100), T0 + 5)
        small = self.sb.log('-work-proj', sid(2), 'agent-a1', {'agentType': 'general-purpose', 'description': 'look up a value'})
        small.reply('s1', FABLE, (100, 2000, 3000, 200), T0 + 10, blocks=[F.tool('Grep', 'g1', pattern='x')])
        small.result('g1', 'found', T0 + 11)
        small.reply('s2', FABLE, (50, 100, 5100, 300), T0 + 20)                     # 2 replies, 1 tool call, 500 output: small
        big = self.sb.log('-work-proj', sid(2), 'agent-a2', {'agentType': 'general-purpose', 'description': 'hard design'})
        big.reply('b1', FABLE, (100, 2000, 3000, 4000), T0 + 30, think=3000)        # thinking: real work, not flagged
        cheap = self.sb.log('-work-proj', sid(2), 'agent-a3', {'agentType': 'Explore', 'description': 'find a file'})
        cheap.reply('c1', SONNET, (100, 2000, 3000, 200), T0 + 40)                  # not a top model
        runs = self.sb.log('-work-runs', sid(3), entry='sdk-cli')                     # a scripted run on Fable
        runs.prompt('Job id: 7', T0 + 50)
        runs.reply('j1', FABLE, (10, 1000, 2000, 90), T0 + 55)
        R, d = analyze(self.sb)
        small_tok = (100 + 2000 + 3000 + 200) + (50 + 100 + 5100 + 300)
        run_tok = 10 + 1000 + 2000 + 90
        self.assertEqual(d['TOP-MODEL-SIMPLE']['tokens'], small_tok + run_tok)
        text = ' '.join(d['TOP-MODEL-SIMPLE']['examples'])
        self.assertIn('look up a value', text)
        self.assertIn('scripted runs on Fable', text)
        self.assertNotIn('hard design', text)
        self.assertNotIn('find a file', text)

    def test_idle_wake(self):
        a = self.sb.log('-work-proj', sid(4))
        a.title('Watcher')
        toks = []
        for i in range(3):                                   # a schedule wakes it three times; each wake does almost nothing
            t = T0 + i * 600
            a.system('scheduled_task_fire', t, prompt='check the queue', taskKind='cron')
            u = (5, 30000, 0, 40)                             # cold start: the cache expired
            a.reply('w%d' % i, SONNET, u, t + 5)
            toks.append(sum(u))
        a.prompt('real work please', T0 + 3000)               # a person: closes the third wake
        a.reply('h1', SONNET, (5, 100, 30000, 2000), T0 + 3010)
        R, d = analyze(self.sb)
        self.assertEqual(d['IDLE-WAKE']['tokens'], sum(toks))
        self.assertEqual(d['IDLE-WAKE']['saving'], sum(toks))        # all three found nothing to do
        ex = d['IDLE-WAKE']['examples'][0]
        self.assertIn('woken 3 times', ex)
        self.assertIn('3 started with the cache expired', ex)
        self.assertEqual(d['TOP-MODEL-SIMPLE']['tokens'], 0)          # Sonnet: not a top-model wake

    def test_rules_load(self):
        rule = 'r' * 3000
        a = self.sb.log('-work-proj', sid(5))
        a.title('Ruled')
        a.attachment('instructions', T0, files=[{'path': '/work/RULES.md', 'content': rule}])
        a.prompt('go', T0 + 1)
        for i in range(3):
            a.reply('a%d' % i, SONNET, (10, 0, 50000, 100), T0 + 10 + i)
        s = self.sb.log('-work-proj', sid(5), 'agent-x1', {'agentType': 'general-purpose', 'description': 'helper'})
        s.attachment('instructions', T0 + 20, files=[{'path': '/work/RULES.md', 'content': rule}])
        for i in range(2):
            s.reply('b%d' % i, SONNET, (10, 0, 40000, 100), T0 + 21 + i)
        R, d = analyze(self.sb)
        # 3,000 characters re-read by 3 + 2 calls = 15,000 characters at the assumed 3 characters a token = 5,000 tokens (estimate);
        # the sub-agent's 2 calls (2,000) are the part that could be left out
        self.assertEqual(d['RULES-LOAD']['tokens'], 5000)
        self.assertEqual(d['RULES-LOAD']['saving'], 2000)
        self.assertEqual(d['RULES-LOAD']['basis'], 'estimate')
        rf = R['rule_files'][0]
        self.assertEqual((rf['key'], rf['loads'], rf['tokens']), ('/work/RULES.md', 2, 5000))
        # 5,000 of a 251,040-token session is the usual overhead: no per-session flag
        self.assertFalse([f for s_ in R['sessions'] for f in s_['flags'] if f['kind'] == 'RULES-LOAD'])


if __name__ == '__main__':
    unittest.main(verbosity=1)
