"""crew tests: fake codex/agy/claude binaries on a temp PATH, temp HOME. Run: python3 -m unittest discover -s crew/tests"""
import json, os, stat, subprocess, sys, tempfile, threading, time, unittest

CREW = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'crew.py')

FAKE = r'''#!%(py)s
import json, os, sys, time
name = os.path.basename(sys.argv[0]); a = sys.argv[1:]
with open(os.environ['FAKE_LOG'], 'a') as f: f.write(json.dumps([name] + a) + '\n')
if os.environ.get('FAKE_UNSIGNED') and not (a[:1] == ['debug']):
    if name == 'agy' and a[:1] == ['-p']: print('Authentication required. Please visit the URL to log in:'); sys.exit(0)
    print('Not logged in', file=sys.stderr); sys.exit(1)
time.sleep(float(os.environ.get('FAKE_SLEEP', '0')))
stdin = '' if sys.stdin.isatty() else sys.stdin.read()
if name == 'codex':
    if a[:2] == ['login', 'status']: print('Logged in'); sys.exit(0)
    if a[:2] == ['debug', 'models']: print(json.dumps({'models': [{'slug': 'gpt-x'}]})); sys.exit(0)
    resumed = a[1:2] == ['resume']
    cid = a[a.index('resume') + 5 - 1 + 0] if False else None
    ev = [{'type': 'thread.started', 'thread_id': 'thr-1'},
          {'type': 'item.completed', 'item': {'type': 'agent_message', 'text': ('RESUMED ' if resumed else 'NEW ') + 'codex answer'}},
          {'type': 'turn.completed', 'usage': {'input_tokens': 5, 'output_tokens': 7}}]
    print('\n'.join(json.dumps(e) for e in ev))
elif name == 'agy':
    conv = a[a.index('--conversation') + 1] if '--conversation' in a else None
    print(json.dumps({'response': ('RESUMED ' if conv else 'NEW ') + 'agy answer', 'conversation_id': 'agy-1'}))
elif name == 'claude':
    if a[:2] == ['auth', 'status']: print(json.dumps({'loggedIn': True})); sys.exit(0)
    r = a[a.index('--resume') + 1] if '--resume' in a else None
    print(json.dumps({'type': 'result', 'is_error': False, 'result': ('RESUMED ' if r else 'NEW ') + 'claude answer ' + ('BIG' * 5000 if os.environ.get('FAKE_BIG') else ''), 'session_id': 'cl-1', 'usage': {'input_tokens': 3, 'output_tokens': 4}}))
'''


class T(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.home = os.path.join(self.tmp, 'home'); os.makedirs(self.home)
        self.bin = os.path.join(self.tmp, 'bin'); os.makedirs(self.bin)
        self.work = os.path.join(self.tmp, 'work'); os.makedirs(self.work)
        self.log = os.path.join(self.tmp, 'calls.jsonl')
        for n in ('codex', 'agy', 'claude'):
            p = os.path.join(self.bin, n)
            with open(p, 'w') as f: f.write(FAKE % {'py': sys.executable})
            os.chmod(p, 0o755)
        self.env = {'PATH': self.bin + ':/usr/bin:/bin', 'HOME': self.home, 'FAKE_LOG': self.log}

    def crew(self, *args, env=None, cwd=None, timeout=60):
        e = dict(self.env); e.update(env or {})
        p = subprocess.run([sys.executable, CREW, '--session', 's1'] + list(args), capture_output=True, text=True, env=e, cwd=cwd or self.work, timeout=timeout)
        return p.returncode, p.stdout, p.stderr

    def calls(self):
        if not os.path.exists(self.log): return []
        with open(self.log) as f: return [json.loads(l) for l in f]

    def state(self):
        with open(os.path.join(self.home, '.mesh/crew/s1/state.json')) as f: return json.load(f)

    def test_resume_and_state(self):
        rc, out, _ = self.crew('ask', 'gpt', 'hello')
        self.assertEqual(rc, 0); self.assertIn('NEW codex answer', out); self.assertIn('[crew] gpt', out)
        rc, out, _ = self.crew('ask', 'gpt', 'again')
        self.assertIn('RESUMED codex answer', out)
        c = [x for x in self.calls() if x[0] == 'codex' and 'exec' in x]
        self.assertIn('resume', c[1]); self.assertIn('thr-1', c[1]); self.assertIn('":root"="read"', ' '.join(c[0])); self.assertNotIn('="write"', ' '.join(c[0]))
        m = self.state()['mates']['gpt']
        self.assertEqual((m['engine'], m['conv'], m['status'], m['turns']), ('codex', 'thr-1', 'idle', 2))
        with open(os.path.join(self.home, '.mesh/crew/s1/log.jsonl')) as f: lines = [json.loads(l) for l in f]
        self.assertEqual([l['dir'] for l in lines], ['ask', 'reply', 'ask', 'reply'])
        self.assertEqual(lines[1]['tok'], 12)
        d = os.path.join(self.home, '.mesh/crew/s1')
        self.assertEqual(stat.S_IMODE(os.stat(d).st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(os.stat(d + '/state.json').st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(os.stat(d + '/log.jsonl').st_mode), 0o600)
        rc, out, _ = self.crew('reset', 'gpt'); self.assertEqual(rc, 0)
        self.assertIn('NEW codex answer', self.crew('ask', 'gpt', 'x')[1])

    def test_agy_and_claude_flags(self):
        self.crew('ask', 'gemini', 'q'); self.assertIn('RESUMED agy', self.crew('ask', 'gemini', 'q2')[1])
        a = [x for x in self.calls() if x[0] == 'agy']
        self.assertIn('plan', a[0]); self.assertIn('--conversation', a[1])
        self.crew('ask', 'claude', 'q'); self.assertIn('RESUMED claude', self.crew('ask', 'claude', 'q2')[1])
        c = [x for x in self.calls() if x[0] == 'claude' and '-p' in x]
        self.assertEqual(c[0][c[0].index('--model') + 1], 'sonnet'); self.assertIn('Read,Grep,Glob', c[0])
        self.assertNotIn('Bash', ' '.join(c[0])); self.assertIn('--resume', c[1])

    def deny_flat(self):
        import importlib, sys
        sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
        m = importlib.import_module('crew'); f = os.path.join(self.tmp if isinstance(getattr(self, 'tmp', None), str) else '/tmp', 'ml.json')
        with open(f, 'w') as fh: fh.write('{"crewBlocked": ["~/Desktop/Private"]}')
        old = os.environ.get('MESH_LOCAL_JSON'); os.environ['MESH_LOCAL_JSON'] = f
        try:
            flat = ' '.join(m.codex_profile('/work', False)); belt = ' '.join(m.seatbelt(['agy']))
        finally:
            os.environ.pop('MESH_LOCAL_JSON') if old is None else os.environ.__setitem__('MESH_LOCAL_JSON', old)
        if sys.platform == 'darwin': self.assertIn('Desktop/Private")', belt)
        self.assertIn('/.ssh"="deny"', flat)
        return flat

    def test_write_flags_no_danger(self):
        self.crew('ask', 'gpt', '--write', 'x'); self.crew('ask', 'gemini', '--write', 'x'); self.crew('ask', 'claude', '--write', 'x')
        flat = ' '.join(' '.join(c) for c in self.calls())
        self.assertIn('/work"="write"', flat); self.assertIn('Desktop/Private"="deny"', self.deny_flat()); self.assertIn('accept-edits', flat); self.assertIn('acceptEdits', flat)
        self.assertNotIn('dangerous', flat.lower()); self.assertNotIn('bypass', flat.lower())

    def test_panel_parallel(self):
        t = time.time()
        rc, out, _ = self.crew('panel', 'what?', '--mates', 'gpt,gemini,claude', env={'FAKE_SLEEP': '1.5'})
        el = time.time() - t
        self.assertEqual(rc, 0); self.assertLess(el, 4.0)
        for s in ('=== gpt', '=== gemini', '=== claude', 'codex answer', 'agy answer', 'claude answer'):
            self.assertIn(s, out)
        self.assertEqual(set(self.state()['mates']), {'gpt', 'gemini', 'claude'})

    def test_blocked_folder(self):
        blk = os.path.join(self.tmp, 'secret'); os.makedirs(blk + '/sub')
        link = os.path.join(self.tmp, 'link'); os.symlink(blk, link)
        os.makedirs(self.home + '/.mesh/crew')
        with open(self.home + '/.mesh/crew/config.json', 'w') as f: json.dump({'crewBlocked': [blk]}, f)
        for who in ('gpt', 'gemini'):
            rc, out, err = self.crew('ask', who, 'hi', cwd=link + '/sub')
            self.assertEqual(rc, 3); self.assertIn('blocked folder', err)
        self.assertEqual(self.calls(), [])
        rc, out, _ = self.crew('ask', 'claude', 'hi', cwd=link + '/sub'); self.assertEqual(rc, 0)
        rc, out, err = self.crew('panel', 'q', '--mates', 'gpt,claude', cwd=blk)
        self.assertEqual(rc, 1); self.assertIn('claude answer', out); self.assertIn('blocked', out)

    def test_not_signed_in(self):
        rc, out, err = self.crew('ask', 'gpt', 'hi', env={'FAKE_UNSIGNED': '1'})
        self.assertNotEqual(rc, 0); self.assertIn('run: codex login', err)
        rc, out, err = self.crew('ask', 'gemini', 'hi', env={'FAKE_UNSIGNED': '1'})
        self.assertIn('not signed in', err)
        self.assertEqual(self.state()['mates']['gemini']['status'], 'error')
        rc, out, _ = self.crew('status', env={'FAKE_UNSIGNED': '1'}); self.assertIn('NOT signed in', out)
        rc, out, _ = self.crew('status'); self.assertIn('codex   installed, signed in', out)

    def test_not_installed(self):
        os.remove(os.path.join(self.bin, 'codex'))
        rc, _, err = self.crew('ask', 'gpt', 'hi'); self.assertNotEqual(rc, 0); self.assertIn('not installed', err)

    def test_timeout(self):
        t = time.time()
        rc, _, err = self.crew('ask', 'gpt', '--timeout', '1', 'hi', env={'FAKE_SLEEP': '10'})
        self.assertNotEqual(rc, 0); self.assertIn('timeout', err); self.assertLess(time.time() - t, 6)
        self.assertEqual(self.state()['mates']['gpt']['status'], 'error')

    def test_write_lock(self):
        res = {}
        th = threading.Thread(target=lambda: res.update(a=self.crew('ask', 'gpt', '--write', 'one', env={'FAKE_SLEEP': '2'})))
        th.start(); time.sleep(1)
        rc, _, err = self.crew('ask', 'claude', '--write', 'two')
        self.assertNotEqual(rc, 0); self.assertIn('one writer at a time', err)
        self.assertEqual(self.crew('ask', 'claude', 'read only is fine')[0], 0)
        th.join(); self.assertEqual(res['a'][0], 0)
        self.assertEqual(self.crew('ask', 'claude', '--write', 'three')[0], 0)

    def test_busy_mate(self):
        th = threading.Thread(target=lambda: self.crew('ask', 'gpt', 'one', env={'FAKE_SLEEP': '2'}))
        th.start(); time.sleep(1)
        rc, _, err = self.crew('ask', 'gpt', 'two'); self.assertIn('busy', err); th.join()

    def test_no_shell_injection(self):
        marker = os.path.join(self.tmp, 'PWNED')
        evil = '$(touch %s); `touch %s`; "; touch %s #' % (marker, marker, marker)
        self.crew('ask', 'gemini', evil)
        self.crew('ask', 'gpt', evil)
        self.assertFalse(os.path.exists(marker))
        a = [c for c in self.calls() if c[0] == 'agy'][0]
        self.assertTrue(any(evil in x for x in a))   # passed as one literal argv element

    def test_long_answer_to_file(self):
        rc, out, _ = self.crew('ask', 'claude', 'x', env={'FAKE_BIG': '1'})
        self.assertIn('full text in', out)
        path = out.split('full text in ')[1].split(']')[0]
        self.assertTrue(os.path.exists(path)); self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)

    def test_unknown_mate_and_models(self):
        rc, _, err = self.crew('ask', 'zed', 'x'); self.assertEqual(rc, 2)
        self.assertEqual(self.crew('ask', 'zed', '--engine', 'codex', 'x')[0], 0)
        self.assertIn('gpt-x', self.crew('models', 'codex')[1])
        self.assertIn('zed', self.crew('list')[1])


if __name__ == '__main__':
    unittest.main()
