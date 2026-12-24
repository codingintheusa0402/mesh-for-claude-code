#!/usr/bin/env python3
"""token_limits.py on made-up sample histories: speed over 1, 6 and 24 hours, run-out and mark times, the reset time,
a reset in the middle, too few samples, a stopped sampler, and tokens per point from a database built by the app's own
reader. Headless, no model, no network."""
import os
import sys
import time
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import fixtures as F  # noqa: E402
import token_limits as TL  # noqa: E402

T0 = F.yesterday('08:00')


def hist(pairs):
    return [(T0 + m * 60, v) for m, v in pairs]


def write(path, H):
    with open(path, 'w') as fh:
        for t, v in H:
            fh.write(time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(t)) + '\t' + '\t'.join('%s=%s' % (k, x) for k, x in v.items()) + '\tstate=ok\tsrc=test\n')


class LimitsTest(unittest.TestCase):
    def test_speed_runout_marks_and_reset(self):
        H = hist([(m, {'weekly': 40 + m / 10.0 * 2}) for m in range(0, 121, 10)])       # 12 points an hour for 2 h: 40 -> 64
        now = H[-1][0] + 60
        R = TL.limits(H, None, {'weekly': now + 2 * 3600}, None, (85, 90), now)
        e = R['limits'][0]
        self.assertEqual(e['used'], 64)
        self.assertEqual(e['left'], 36)
        s1 = e['speed']['1h']
        self.assertAlmostEqual(s1['pts_per_hour'], 12.0, places=3)
        self.assertEqual(s1['samples'], 7)
        self.assertLess(s1['low'], 12.0)
        self.assertGreater(s1['high'], 12.0)
        self.assertAlmostEqual(s1['runs_out_at'], H[-1][0] + 36 / 12.0 * 3600, delta=2)
        self.assertAlmostEqual(s1['marks']['85'], H[-1][0] + 21 / 12.0 * 3600, delta=2)
        self.assertAlmostEqual(s1['marks']['90'], H[-1][0] + 26 / 12.0 * 3600, delta=2)
        self.assertFalse(s1['before_reset'])                          # 100 % in 3 h, the reset comes in 2 h
        self.assertAlmostEqual(s1['at_reset'], 64 + 12 * (2 * 3600 - 60) / 3600.0, delta=0.5)
        self.assertTrue(e['speed']['6h']['short'])                    # only 2 h of samples
        R2 = TL.limits(H, None, {'weekly': now + 5 * 3600}, None, (85, 90), now)
        self.assertTrue(R2['limits'][0]['speed']['1h']['before_reset'])
        text = TL.render(R2)
        self.assertIn('before the reset', text)
        self.assertIn('85 % at', text)
        self.assertIn('estimates', text)

    def test_windows_differ_when_the_speed_changes(self):
        pairs = [(m, {'weekly': 10 + m / 60.0 * 2}) for m in range(0, 301, 10)]                 # 2 an hour for 5 h
        pairs += [(300 + m, {'weekly': 20 + m / 60.0 * 20}) for m in range(10, 61, 10)]          # then 20 an hour for 1 h
        H = hist(pairs)
        e = TL.limits(H, None, None, None, (85,), H[-1][0])['limits'][0]
        self.assertAlmostEqual(e['speed']['1h']['pts_per_hour'], 20.0, delta=0.5)
        self.assertLess(e['speed']['6h']['pts_per_hour'], 10.0)
        self.assertLess(e['speed']['1h']['runs_out_at'], e['speed']['6h']['runs_out_at'])

    def test_a_reset_starts_a_new_stretch(self):
        H = hist([(0, {'weekly': 80}), (10, {'weekly': 84}), (20, {'weekly': 88}), (30, {'weekly': 3}), (40, {'weekly': 5}), (50, {'weekly': 7}), (60, {'weekly': 9})])
        e = TL.limits(H, None, None, None, (85,), H[-1][0])['limits'][0]
        self.assertEqual(e['reset_seen_at'], H[3][0])
        self.assertAlmostEqual(e['speed']['1h']['pts_per_hour'], 12.0, delta=0.01)   # 3 -> 9 in 30 min, never the drop
        self.assertEqual(e['speed']['1h']['samples'], 4)
        self.assertIn('A reset was seen', TL.render(TL.limits(H, None, None, None, (85,), H[-1][0])))

    def test_too_few_samples_idle_missing_and_stale(self):
        one = TL.limits(hist([(0, {'weekly': 29, 'fable': 37})]), None, None, None, (85,), T0 + 60)
        self.assertEqual(one['limits'][0]['speed'], {})
        self.assertIn('Not enough samples', TL.render(one))
        flat = TL.limits(hist([(m, {'weekly': 50}) for m in range(0, 61, 10)]), None, {'weekly': T0 + 86400}, None, (85,), T0 + 3600)
        s = flat['limits'][0]['speed']['1h']
        self.assertTrue(s.get('idle'))
        self.assertIsNone(s['runs_out_at'])
        self.assertFalse(s['before_reset'])
        gone = TL.limits(hist([(0, {'weekly': 10, 'five': 30}), (10, {'weekly': 11, 'five': 35}), (20, {'weekly': 12})]), None, None, None, (85,), T0 + 1200)
        five = [e for e in gone['limits'] if e['name'] == 'five'][0]
        self.assertFalse(five['reported_now'])
        stale = TL.limits(hist([(0, {'weekly': 10}), (10, {'weekly': 11})]), None, None, None, (85,), T0 + 3 * 3600)
        self.assertTrue(any('may have stopped' in n for n in stale['notes']))
        self.assertEqual(TL.limits([], None, None, None, (85,), T0)['samples'], 0)

    def test_history_file_and_status_file(self):
        sb = F.Sandbox()
        try:
            hp, sp = os.path.join(sb.dir, 'history.tsv'), os.path.join(sb.dir, 'status.json')
            H = hist([(m, {'weekly': 29 + m // 5, 'fable': 37 + m // 3, 'five': 'None'}) for m in range(0, 61, 10)])
            write(hp, H)
            reset = time.localtime(T0 + 5 * 86400)
            with open(sp, 'w') as fh:
                fh.write('{"weekly": {"used": 41, "resets": "%s"}, "fable": {"used": 57, "resets": "%s"}, "fiveHour": null}' % ((time.strftime('%m-%d %H:%M', reset),) * 2))
            R = TL.limits(hp, sp, None, None, (85, 90), T0 + 3660)
            self.assertEqual(R['samples'], 7)
            self.assertEqual([e['name'] for e in R['limits']], ['weekly', 'fable'])            # five=None is not a number
            self.assertAlmostEqual(R['limits'][0]['resets_at'], time.mktime(reset[:5] + (0, 0, 0, -1)), delta=61)
            self.assertAlmostEqual(R['limits'][1]['speed']['1h']['pts_per_hour'], 20.0, delta=0.8)
            self.assertEqual(TL.main(['--history', hp, '--no-tokens', '--now', time.strftime('%Y-%m-%d %H:%M', time.localtime(T0 + 3660))]), 0)
        finally:
            sb.close()

    def test_tokens_per_point_from_the_usage_database(self):
        sb = F.Sandbox()
        try:
            a = sb.log('-work-proj', 'aaaa1111-0000-0000-0000-00000000000a')
            a.title('Alpha')
            a.prompt('go', T0)
            H = []
            # every 10 minutes: 10M Fable tokens and 20M Sonnet tokens; one weekly point = 5M Fable or 20M Sonnet; one Fable point = 4M Fable
            for i in range(0, 13):
                t = T0 + i * 600
                if i:
                    a.reply('msg_f%d' % i, 'claude-fable-5-2', (0, 1000000, 9000000, 0), t - 300)
                    a.reply('msg_s%d' % i, 'claude-sonnet-5-5', (0, 2000000, 18000000, 0), t - 200)
                H.append((t, {'weekly': 10 + i * 3, 'fable': 20 + i * 2.5}))
            if not sb.build_db():
                self.skipTest('node with node:sqlite is not available')
            R = TL.limits(H, None, None, sb.db, (85,), H[-1][0] + 30)
            wk, fb = R['limits']
            self.assertAlmostEqual(wk['tokens_per_point']['value'], 10e6, delta=0.2e6)       # 30M tokens of all models per 3 points
            self.assertAlmostEqual(fb['tokens_per_point']['value'], 4e6, delta=0.1e6)
            self.assertEqual(fb['tokens_per_point']['counts'], 'Fable tokens')
            self.assertAlmostEqual(wk['tokens_left']['value'], wk['left'] * 10e6, delta=wk['left'] * 0.2e6)
            self.assertLess(wk['tokens_per_point']['low'], wk['tokens_per_point']['value'])
            # the two families always grew together here, so their weights cannot be told apart: no claim is made
            self.assertIsNone(R['weights'])
            self.assertIn('a point', TL.render(R))
        finally:
            sb.close()

    def test_family_weights_are_recovered_when_the_mix_changes(self):
        class Fake:
            scan_at = T0 + 10 ** 6

            def __init__(self):
                self.rows = {}

            def upto(self, ts):
                return self.rows[ts]
        tk, pts, f, s = Fake(), [], 0.0, 0.0
        for i in range(30):
            t = T0 + i * 600
            df, ds = ((10e6, 2e6), (1e6, 40e6), (5e6, 20e6))[i // 10]       # the mix changes: Fable heavy, Sonnet heavy, mixed
            f, s = f + df, s + ds
            tk.rows[t] = {'fable': f, 'opus': 0.0, 'sonnet': s, 'haiku': 0.0}
            pts.append((t, round(f / 5e6 + s / 25e6)))                 # truth: 5M Fable or 25M Sonnet a point, read as a whole percent
        w = TL.family_weights(tk, pts)
        self.assertIsNotNone(w)
        self.assertAlmostEqual(w['tokens_per_point']['fable'], 5e6, delta=0.5e6)
        self.assertAlmostEqual(w['tokens_per_point']['sonnet'], 25e6, delta=2.5e6)
        self.assertLess(w['avg_miss_points'], 0.5)
        self.assertNotIn('opus', w['tokens_per_point'])
        self.assertIsNone(TL.family_weights(tk, pts[:5]))              # too few samples: no claim


if __name__ == '__main__':
    unittest.main(verbosity=1)
