#!/usr/bin/env python3
"""The live stream on the phone page (iPhone 15 in WebKit against the real phone server with two fake sessions): the page asks for changes and
shows them; a message lost on the way is noticed and a whole picture comes; after three gaps the page takes whole pictures; an older server that
knows only whole pictures works; sessions that come, go and change places are right; the big list is not loaded at the start. Exit 0 = pass."""
import json, os, queue, subprocess, sys, threading
from playwright.sync_api import sync_playwright
HERE = os.path.dirname(os.path.abspath(__file__)); PORT = 47950 + os.getpid() % 9; res = []; got = []; q = queue.Queue()
srv = subprocess.Popen(['node', os.path.join(HERE, 'phone-composer-server.js'), str(PORT)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
def reader():
    for l in srv.stdout:
        o = json.loads(l); (q.put if 'url' in o or 'planned' in o else got.append)(o)
threading.Thread(target=reader, daemon=True).start()
def order(o): srv.stdin.write(json.dumps(o) + '\n'); srv.stdin.flush(); q.get(timeout=5)
def check(name, ok, detail=''): res.append(bool(ok)); print(('PASS ' if ok else 'FAIL ') + name + ('' if ok else '  ' + repr(detail)[:400]))
TWO = [['s-a', 'Alpha', '%1'], ['s-bb', 'Beta', '%2']]; streams = lambda: [o['stream'] for o in got if 'stream' in o]
with sync_playwright() as p:
    url = q.get(timeout=10)['url']; wk = p.webkit.launch(); errs = []; asked = []
    def page():
        got.clear(); asked.clear(); order({'list': TWO}); pg = wk.new_context(**p.devices['iPhone 15']).new_page(); pg.on('pageerror', lambda e: 'access control checks' in str(e) or errs.append(str(e))); pg.on('request', lambda r: asked.append(r.url.split('?')[0].split('/', 3)[-1]))
        pg.goto(url); pg.wait_for_selector('button.chip[data-sid]', state='attached', timeout=15000); return pg
    pic = lambda: pg.evaluate("[snap.sessions.map(s => s.name + ':' + s.health + ':' + (s.log || []).length), gaps, liveN]"); W = lambda ms: pg.wait_for_timeout(ms)
    chips = lambda: pg.evaluate("[...document.querySelectorAll('button.chip[data-sid]')].map(b => b.dataset.sid)")
    pg = page(); check('the page asks for changes', streams() == ['changes'], streams()); check('the big list is not loaded at the start', 'api/history' not in asked and 'api/ping' in asked, asked)
    order({'set': {'s-a': {'health': 'working', 'log': [{'t': 1, 'kind': 'tool', 'text': 'one'}]}}}); W(250); a = pic(); check('a change is shown', a[0] == ['Alpha:working:1', 'Beta:idle:0'] and a[2] == 2, a)
    pg.evaluate("snap.sessions.reverse(); snap.sessions.forEach(s => s.log.push(1))"); order({'set': {'s-bb': {'health': 'working'}}}); W(250); a = pic(); check('what the page does to its copy does not come back', a[0] == ['Alpha:working:1', 'Beta:working:0'], a)
    order({'list': [['s-c', 'Gamma', '%3'], ['s-bb', 'Beta', '%2']]}); W(300); a = pic(); check('one session came, one went, the order is right', a[0] == ['Gamma:idle:0', 'Beta:idle:0'] and chips() == ['s-c', 's-bb'], (a, chips()))
    got.clear(); order({'set': {'s-c': {'health': 'working'}}, 'drop': True}); W(150); b = pic(); order({'set': {'s-bb': {'health': 'error'}}}); W(700); a = pic(); check('a lost message is noticed: a whole picture comes and both changes are there', b[0][0] == 'Gamma:idle:0' and a[0] == ['Gamma:working:0', 'Beta:error:0'] and a[1] == 1 and streams() == ['changes'], (b, a, streams()))
    for h in ('idle', 'working'): order({'set': {'s-c': {'health': h}}, 'drop': True}); W(100); order({'set': {'s-bb': {'health': h}}}); W(600)
    order({'set': {'s-c': {'health': 'error'}}}); W(250); a = pic(); check('after three gaps the page takes whole pictures', a[0] == ['Gamma:error:0', 'Beta:working:0'] and a[1] == 3 and streams()[-1] == 'whole', (a, streams())); pg.context.close()
    pg = page()
    for r in range(4):
        order({'set': {'s-a': {'health': 'working'}}, 'drop': True}); W(80); order({'set': {'s-bb': {'turns': r + 2}}}); W(500)
        for i in range(22): order({'set': {'s-bb': {'turns': 100 + r * 30 + i}}}); W(12)
    W(200); a = pic(); check('gaps that lie apart do not bring whole pictures back', a[1] == 0 and set(streams()) == {'changes'}, (a, streams())); pg.context.close()
    order({'old': True}); pg = page(); order({'set': {'s-a': {'health': 'working'}}}); W(250); a = pic(); check('an older server that sends whole pictures', a[0] == ['Alpha:working:0', 'Beta:idle:0'] and a[1] == 0, a); order({'old': False}); pg.context.close()
    check('no script errors on the page', not errs, errs); wk.close()
srv.stdin.close(); srv.wait(timeout=10); print(f'{sum(res)} pass, {len(res) - sum(res)} fail'); sys.exit(0 if all(res) else 1)
