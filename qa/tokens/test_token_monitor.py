#!/usr/bin/env python3
"""token_monitor.py: the alert-once ledger (alerts once, silent while open, closes, alerts again only after it reopened and
24 h passed), the refusal of a critical alert command, and whole runs on fake logs with a fake alert command that records
(no real command, no network): alerts, the flags file for the routing nudge (protected sessions and alert-only kinds left
out, other tools' flags kept), a dry run that sends and writes nothing, and a status file of 10 lines at most."""
import json
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import fixtures as F  # noqa: E402
import token_monitor as M  # noqa: E402

H = 3600
T0 = F.yesterday('10:00')
NOW = F.yesterday('12:00')
POLL = 'sleep 60; tail -1 job.log'


def rd(path):
    with open(path) as fh:
        return fh.read()


class LedgerTest(unittest.TestCase):
    def test_alert_once_close_reopen(self):
        led, k = {}, M.flag_key('LOOP', 'Alpha')
        info = {k: {'kind': 'LOOP', 'session': 'Alpha', 'per_day': 5e6}}
        t = 1_000_000.0
        self.assertEqual(M.update_ledger(led, info, t), [k])                 # new: due
        M.mark_alerted(led, k, t)
        self.assertEqual(M.update_ledger(led, info, t + 0.5 * H), [])        # open: silent
        self.assertEqual(M.update_ledger(led, info, t + 30 * H), [])         # still open after 24 h: still silent
        self.assertEqual(M.update_ledger(led, {}, t + 31 * H), [])           # cleared: closed
        self.assertFalse(led[k]['open'])
        self.assertEqual(led[k]['closed'], t + 31 * H)
        led2 = json.loads(json.dumps(led))                                   # (the ledger survives a save and load)
        self.assertEqual(M.update_ledger(led2, info, t + 32 * H), [k])       # reopened 32 h after the last alert: alerts again
        self.assertTrue(led2[k]['open'])

    def test_reopen_within_and_after_24h(self):
        led, k = {}, M.flag_key('BIG-CONTEXT', 'Beta')
        info = {k: {'kind': 'BIG-CONTEXT', 'session': 'Beta', 'per_day': 1e7}}
        t = 2_000_000.0
        self.assertEqual(M.update_ledger(led, info, t), [k])
        M.mark_alerted(led, k, t)
        M.update_ledger(led, {}, t + 2 * H)                                  # clears
        self.assertEqual(M.update_ledger(led, info, t + 3 * H), [])          # reopens 3 h after the alert: held
        self.assertEqual(M.update_ledger(led, info, t + 10 * H), [])         # open, still inside 24 h: held
        self.assertEqual(M.update_ledger(led, info, t + 25 * H), [k])        # reopened and 24 h passed: alerts again
        M.mark_alerted(led, k, t + 25 * H)
        self.assertEqual(M.update_ledger(led, info, t + 60 * H), [])         # and then silent while open
        M.update_ledger(led, {}, t + 61 * H)
        self.assertEqual(M.update_ledger(led, info, t + 62 * H), [k])        # reopened 37 h after the last alert: due at once

    def test_failed_alert_is_retried(self):
        led, k = {}, M.flag_key('LOOP', 'Gamma')
        info = {k: {'kind': 'LOOP', 'session': 'Gamma', 'per_day': 1}}
        cfg = {'alert': {'cmd': ['fake', '{title}', '{action}']}}
        due = M.update_ledger(led, info, 100.0)
        self.assertEqual(M.send_alerts(led, due, cfg, 100.0, False, lambda c: 1)[0][1][:6], 'failed')
        self.assertEqual(M.update_ledger(led, info, 200.0), [k])             # not marked: tried again next run

    def test_refuses_critical(self):
        for bad in (['x', '--severity', 'critical'], ['x', '--severity=digest'], ['x', 'critical']):
            with self.assertRaises(ValueError):
                M.alert_cmd(bad, 't', 'a')
        self.assertEqual(M.alert_cmd(['p', '{title}', '--session', 'S', '{action}'], 'T', 'A'), ['p', 'T', '--session', 'S', 'A'])
        self.assertIsNone(M.alert_cmd(None, 't', 'a'))


def looping(log, name, rid0, t0):
    log.title(name)
    log.prompt('build and wait', t0)
    for i in range(5):                                         # the same wait five times: three replies are a loop
        rid = '%s%d' % (rid0, i)
        log.reply(rid, 'claude-sonnet-5-5', (10, 100, 50000 + i, 50), t0 + 10 + i * 20, blocks=[F.tool('Bash', 't' + rid, command=POLL)])
        log.result('t' + rid, 'running', t0 + 15 + i * 20)
    log.reply(rid0 + 'big', 'claude-sonnet-5-5', (10, 100, 260000, 50), t0 + 200)       # and one prompt over the 200k cap


class MonitorRunTest(unittest.TestCase):
    def setUp(self):
        self.sb = F.Sandbox()
        self.sid_a = 'dddd0001-0000-0000-0000-000000000000'
        self.sid_p = 'dddd0002-0000-0000-0000-000000000000'
        looping(self.sb.log('-work-a', self.sid_a), 'Alpha', 'a', T0)
        looping(self.sb.log('-work-p', self.sid_p), 'Guarded job', 'p', T0 + 300)
        self.hist = os.path.join(self.sb.dir, 'history.tsv')
        with open(self.hist, 'w') as fh:
            for i, (w, f) in enumerate(((40, 50), (42, 53), (44, 56), (46, 59))):
                ts = NOW - (3 - i) * 1800
                fh.write('%s\tweekly=%d\tfable=%d\tfive=None\tstate=ok\tsrc=test\tevents=-\n' % (F.time.strftime('%Y-%m-%d %H:%M:%S', F.time.localtime(ts)), w, f))
        self.flags = os.path.join(self.sb.dir, 'model_flags.json')
        with open(self.flags, 'w') as fh:
            json.dump({'at': 1, 'hours': 24, 'sessions': [{'sid': self.sid_a, 'name': 'Alpha', 'flags': [{'kind': 'POLLING', 'why': 'audit'}]}]}, fh)
        self.cfg = M.resolve({'stateDir': os.path.join(self.sb.dir, 'mon'), 'projects': self.sb.projects, 'usageDb': os.path.join(self.sb.dir, 'none.sqlite'),
                              'history': self.hist, 'protected': ['^Guarded'], 'flagMinPerDay': 1,
                              'alert': {'cmd': ['fake-alert', '{title}', '{action}', '--session', 'Tokens'], 'maxPerRun': 10},
                              'nudge': {'enabled': True, 'flagsFile': self.flags, 'notBefore': '2000-01-01T00:00:00+09:00'}}, None)
        self.calls = []

    def tearDown(self):
        self.sb.close()

    def runner(self, cmd):
        self.calls.append(cmd)
        return 0

    def test_runs(self):
        doc, lines = M.run(self.cfg, NOW, runner=self.runner)
        titles = sorted(c[1] for c in self.calls)
        self.assertIn('Token waste: LOOP in Alpha', titles)
        self.assertIn('Token waste: BIG-CONTEXT in Guarded job', titles)            # protected sessions are still reported
        self.assertTrue(all(c[0] == 'fake-alert' and c[3:] == ['--session', 'Tokens'] and '--severity' not in c for c in self.calls))
        self.assertTrue(any('tokens a day' in c[2] and 'measured' in c[2] for c in self.calls))
        n1 = len(self.calls)
        self.assertEqual(n1, len(doc['open_flags']))
        # the flags file: Alpha's nudgeable kinds, the audit's flag kept, the protected session left out
        fl = json.loads(rd(self.flags))
        by = {s['sid']: s for s in fl['sessions']}
        self.assertNotIn(self.sid_p, by)
        kinds = {f['kind'] for f in by[self.sid_a]['flags']}
        self.assertTrue({'POLLING', 'LOOP', 'BIG-CONTEXT'} <= kinds, kinds)
        self.assertFalse(kinds & {'IDLE-WAKE', 'RULES-LOAD', 'RETRY-FAIL', 'REPEAT-READ'})
        # status: 10 lines at most, the measured / estimate marking, the JSON next to it
        st = rd(os.path.join(self.cfg['state'], 'status.txt')).splitlines()
        self.assertLessEqual(len(st), 10)
        self.assertEqual(st, lines)
        self.assertIn('estimate', st[0])
        self.assertTrue(any(x.startswith('Run-out, estimate:') for x in st))
        self.assertTrue(any(x.startswith('Top sessions today: ') and 'Alpha' in x for x in st))
        sj = json.loads(rd(os.path.join(self.cfg['state'], 'status.json')))
        self.assertIn('cost', sj)
        self.assertEqual(sj['today']['source'], 'raw logs')
        # a second run 30 minutes later with nothing new: silent
        M.run(self.cfg, NOW + 1800, runner=self.runner)
        self.assertEqual(len(self.calls), n1)

    def test_dry_run_sends_and_writes_nothing(self):
        before = rd(self.flags)
        doc, _ = M.run(self.cfg, NOW, dry=True, runner=self.runner)
        self.assertEqual(self.calls, [])
        self.assertEqual(rd(self.flags), before)
        self.assertTrue(all(r == 'dry run' for _, r in doc['alerts']))
        self.assertTrue(doc['open_flags'])

    def test_seed_marks_without_sending(self):
        M.run(self.cfg, NOW, dry='seed', runner=self.runner)
        self.assertEqual(self.calls, [])
        M.run(self.cfg, NOW + 1800, runner=self.runner)
        self.assertEqual(self.calls, [])                                      # seeded flags stay silent while open

    def test_nudge_waits_for_not_before(self):
        self.cfg['nudge']['notBefore'] = '2999-01-01T00:00:00+09:00'
        before = rd(self.flags)
        doc, _ = M.run(self.cfg, NOW, runner=self.runner)
        self.assertTrue(doc['nudge'].startswith('waiting'))
        self.assertEqual(rd(self.flags), before)


if __name__ == '__main__':
    unittest.main(verbosity=1)
