#!/usr/bin/env python3
"""The message box of the phone page (iPhone 15 in WebKit) against the real phone server with two fake sessions.
A message that could not be sent comes back into the box of ITS session, with its attachment, and leaves the chat; the same words
after a cut connection go out under the same id; a double tap sends once; the Enter that closes a Korean syllable is not Send; a
number answers an open question, words do not; a slow session does not hold up another. Exit 0 = pass."""
import json, os, queue, subprocess, sys, threading, time
from playwright.sync_api import sync_playwright
HERE = os.path.dirname(os.path.abspath(__file__)); PORT = 47990 + os.getpid() % 9; res = []; got = []; q = queue.Queue()
srv = subprocess.Popen(['node', os.path.join(HERE, 'phone-composer-server.js'), str(PORT)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
def reader():
    for l in srv.stdout:
        o = json.loads(l); (q.put if 'url' in o or 'planned' in o else got.append)(o)
threading.Thread(target=reader, daemon=True).start()
def plan(answer, delay=0): srv.stdin.write(json.dumps({'answer': answer, 'delay': delay}) + '\n'); srv.stdin.flush(); q.get(timeout=5); got.clear()
def check(name, ok, detail=''): res.append(bool(ok)); print(('PASS ' if ok else 'FAIL ') + name + ('' if ok else '  ' + repr(detail)[:300]))
OK = {'ok': True}
with sync_playwright() as p:
    url = q.get(timeout=10)['url']; wk = p.webkit.launch(); errs = []
    for view in ('chat', 'term'):
        pg = wk.new_context(**p.devices['iPhone 15']).new_page(); pg.on('pageerror', lambda e: errs.append(str(e))); pg.goto(url); pg.wait_for_selector('button.chip[data-sid]', state='attached', timeout=15000)
        go = lambda sid: (pg.evaluate("s => document.querySelector('button.chip[data-sid=\"' + s + '\"]').click()", sid), pg.wait_for_timeout(500))
        tap = lambda: pg.evaluate("document.querySelector('.tGo').click()"); box = lambda: pg.input_value('.tIn'); toast = lambda: pg.evaluate("document.querySelector('#toast').innerText")
        pend = lambda t: pg.evaluate("t => [...document.querySelectorAll('.pending')].filter(x => x.innerText.includes(t)).length", t); sent = lambda: [(o['send'], o['text']) for o in got if 'send' in o]; raw = lambda: ''.join(o['raw'] for o in got if 'raw' in o)
        go('s-a'); has = pg.evaluate("[...document.querySelectorAll('[data-rv]')].map(b => b.dataset.rv)")
        if view in has: pg.evaluate("v => document.querySelector('[data-rv=\"' + v + '\"]').click()", view); pg.wait_for_timeout(500)
        elif view == 'term' or has: check(view + ': the view can be chosen', False, has); continue
        n = lambda t: f'{view}: {t}'
        plan(OK); pg.fill('.tIn', 'hello Alpha'); tap(); tap(); pg.wait_for_timeout(500)
        check(n('one message, once, through the guarded send'), sent() == [('s-a', 'hello Alpha')] and raw() == '' and box() == '', got)
        plan(OK, 200); [(pg.fill('.tIn', 'm%d' % i), tap()) for i in range(5)]; pg.wait_for_timeout(1500)
        check(n('five quick messages in order'), [t for _, t in sent()] == ['m%d' % i for i in range(5)], got)
        plan({'ok': False, 'err': 'another message is being typed'}, 700); pg.fill('.tIn', 'for Alpha only'); tap(); go('s-bb'); pg.wait_for_timeout(900)
        check(n('refused while Beta is open: Beta\'s box stays empty, the toast names Alpha'), box() == '' and 'Not sent to Alpha' in toast(), (box(), toast()))
        plan(OK); go('s-a'); check(n('back in Alpha: the words are in its box again, no bubble left'), box() == 'for Alpha only' and pend('for Alpha only') == 0, (box(), pend('for Alpha only')))
        tap(); pg.wait_for_timeout(400); check(n('sent again: once'), sent() == [('s-a', 'for Alpha only')] and box() == '', got)
        plan(None); pg.fill('.tIn', 'cut off'); tap(); pg.wait_for_timeout(700); first = [o['id'] for o in got if 'send' in o]; back = box()
        plan(OK); tap(); pg.wait_for_timeout(500); ids = [o['id'] for o in got if 'send' in o]
        check(n('connection cut: the same words go out under the same id'), back == 'cut off' and ids and len(set(first + ids)) == 1, (back, first, ids))
        plan(None); pg.fill('.tIn', 'cut off 2'); tap(); pg.wait_for_timeout(700); first = [o['id'] for o in got if 'send' in o]; plan(OK); pg.fill('.tIn', 'other words'); tap(); pg.wait_for_timeout(500); ids = [o['id'] for o in got if 'send' in o]
        check(n('connection cut, other words: a new id'), ids and not set(first) & set(ids), (first, ids))
        plan({'ok': False, 'err': 'it is waiting for you to pick an option (shown in its room)'}); pg.fill('.tIn', 'yes please'); tap(); pg.wait_for_timeout(400)
        check(n('words while a question is open: refused, nothing typed'), raw() == '' and box() == 'yes please' and 'Not sent' in toast(), (got, box(), toast()))
        plan({'ok': False, 'err': 'it is waiting for you to pick an option (shown in its room)'}); pg.fill('.tIn', '2'); tap(); pg.wait_for_timeout(400)
        check(n('a number while a question is open: that option, without Enter'), raw() == '2' and box() == '', (got, box()))
        key = "o => document.querySelector('.tIn').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...o }))"
        plan(OK); pg.fill('.tIn', '안녕하세'); pg.evaluate(key, {'keyCode': 229, 'isComposing': True}); pg.wait_for_timeout(300); early = sent(); pg.fill('.tIn', '안녕하세요'); pg.evaluate(key, {'keyCode': 13}); pg.wait_for_timeout(400)
        check(n('Enter that closes a Korean syllable is not Send'), early == [] and sent() == [('s-a', '안녕하세요')], (early, got))
        plan({'ok': False, 'err': 'nope'}); pg.evaluate("() => { const f = document.querySelector('.tIn'); f._atts = [{ path: '/tmp/a.png', name: 'a.png', size: 3, img: false, url: '' }]; drawAtts(f); }"); pg.fill('.tIn', 'look'); tap(); pg.wait_for_timeout(400); a = pg.evaluate("document.querySelector('.tIn')._atts.length"), box(), pg.evaluate("document.querySelectorAll('.tChip').length")
        plan(OK); tap(); pg.wait_for_timeout(400); check(n('a refused message keeps its attachment'), a == (1, 'look', 1) and [t for _, t in sent()] == ["look '/tmp/a.png'"] or [t for _, t in sent()] == ['look /tmp/a.png'] and a == (1, 'look', 1), (a, got))
        plan(OK, 3000); pg.fill('.tIn', 'slow'); tap(); pg.wait_for_timeout(100); go('s-bb'); srv.stdin.write(json.dumps({'answer': OK, 'delay': 0}) + '\n'); srv.stdin.flush(); q.get(timeout=5); pg.fill('.tIn', 'quick'); t0 = time.time(); tap()
        while ('s-bb', 'quick') not in sent() and time.time() - t0 < 5: pg.wait_for_timeout(50)
        check(n('a slow session does not hold up another one'), time.time() - t0 < 1.5, round(time.time() - t0, 1)); pg.wait_for_timeout(3000); pg.context.close()
    pg = wk.new_context(**p.devices['iPhone 15']).new_page(); pg.on('pageerror', lambda e: errs.append(str(e))); pg.on('dialog', lambda d: d.accept()); pg.goto(url); pg.wait_for_selector('button.chip[data-sid]', state='attached', timeout=15000)
    plan({'ok': False, 'err': 'nope'}); pg.evaluate("() => { openBroadcast(); document.querySelector('#bText').value = 'to all'; document.querySelector('#bGo').click(); }"); pg.wait_for_timeout(500); t = pg.evaluate("document.querySelector('#toast').innerText")
    check('a broadcast names the sessions it did not reach', t == 'Sent to 0 of 2. Not sent to Alpha, Beta', t); pg.context.close()
    check('no script errors on the page', not errs, errs); wk.close()
srv.stdin.close(); srv.wait(timeout=10); print(f'{sum(res)} passed, {len(res) - sum(res)} failed'); sys.exit(0 if all(res) else 1)
