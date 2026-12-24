#!/usr/bin/env python3
"""Words typed on the phone are never lost and never sent twice (iPhone 15 in WebKit against the real phone server with two fake sessions).
Several refused messages all come back, one after the other; words survive Chat/Terminal, another session, a reload and a refresh of the
session (they and the pane go on with the session that took over); no terminal found = not sent; a refused message tries again under its own
id; a send without an answer ends after 3 minutes; a page that was closed while it waited asks the Mac first. Exit 0 = pass."""
import json, os, queue, subprocess, sys, threading
from playwright.sync_api import sync_playwright
HERE = os.path.dirname(os.path.abspath(__file__)); PORT = 47970 + os.getpid() % 9; res = []; got = []; q = queue.Queue()
srv = subprocess.Popen(['node', os.path.join(HERE, 'phone-composer-server.js'), str(PORT)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
def reader():
    for l in srv.stdout:
        o = json.loads(l); (q.put if 'url' in o or 'planned' in o else got.append)(o)
threading.Thread(target=reader, daemon=True).start()
def order(o): srv.stdin.write(json.dumps(o) + '\n'); srv.stdin.flush(); q.get(timeout=5)
def plan(answer, delay=0): order({'answer': answer, 'delay': delay}); got.clear()
def check(name, ok, detail=''): res.append(bool(ok)); print(('PASS ' if ok else 'FAIL ') + name + ('' if ok else '  ' + repr(detail)[:400]))
OK, NO = {'ok': True}, {'ok': False, 'err': 'another message is being typed'}; TWO = [['s-a', 'Alpha', '%1'], ['s-bb', 'Beta', '%2']]
with sync_playwright() as p:
    url = q.get(timeout=10)['url']; wk = p.webkit.launch(); errs = []
    def page(clock=False):
        order({'list': TWO}); order({'sent': {'known': False, 'ok': False}}); pg = wk.new_context(**p.devices['iPhone 15']).new_page(); pg.on('pageerror', lambda e: 'access control checks' in str(e) or errs.append(str(e))); pg.on('dialog', lambda d: d.accept())
        if clock: pg.clock.install()
        pg.goto(url); pg.wait_for_selector('button.chip[data-sid]', state='attached', timeout=15000); return pg
    sent = lambda: [(o['send'], o['text']) for o in got if 'send' in o]; ids = lambda: [o['id'] for o in got if 'send' in o]
    for view, other in (('chat', 'term'), ('term', 'chat')):
        pg = page(); n = lambda t: f'{view}: {t}'; W = lambda ms: pg.wait_for_timeout(ms)
        go = lambda sid: (pg.evaluate("s => document.querySelector('button.chip[data-sid=\"' + s + '\"]').click()", sid), W(400))
        tap = lambda: pg.evaluate("document.querySelector('.tGo').click()"); box = lambda: pg.input_value('.tIn'); toast = lambda: pg.evaluate("document.querySelector('#toast').innerText")
        see = lambda v: (pg.evaluate("v => { const b = document.querySelector('[data-rv=\"' + v + '\"]'); if (!b.classList.contains('on')) b.click(); }", v), W(400)); title = lambda: pg.evaluate("document.querySelector('#tpName').textContent")
        go('s-a'); see(view)
        plan(NO, 150); [(pg.fill('.tIn', 'no %d' % i), tap()) for i in (1, 2, 3)]; W(1200); first = box(); a = ids()
        plan(OK); tap(); W(100); tap(); W(200); one = sent(); W(900); second = box(); tap(); W(1100); third = box(); tap(); W(1100)
        check(n('three refused messages: all three come back, one after the other, and go out once each'), (first, second, third, box()) == ('no 1', 'no 2', 'no 3', '') and [t for _, t in sent()] == ['no 1', 'no 2', 'no 3'], (first, second, third, box(), sent()))
        check(n('a double tap on a returned message does not send the next one'), one == [('s-a', 'no 1')], one)
        check(n('a refused message goes out again under its own id'), ids() == a, (a, ids()))
        plan(NO); pg.fill('.tIn', 'stays'); tap(); W(300); see(other); there = box(); see(view); check(n('refused words survive the switch of the view'), there == 'stays' and box() == 'stays', (there, box()))
        pg.fill('.tIn', 'stays, changed'); go('s-bb'); b = box(); pg.fill('.tIn', 'half a line for Beta'); go('s-a'); x = box(); go('s-bb'); y = box(); check(n('half-typed words wait at their own session'), (b, x, y) == ('', 'stays, changed', 'half a line for Beta'), (b, x, y))
        pg.fill('.tIn', ''); go('s-a'); go('s-bb'); check(n('an emptied box stays empty'), box() == '', box()); go('s-a'); pg.fill('.tIn', '')
        plan({'ok': True, 'out': 'notfound'}); pg.fill('.tIn', 'nowhere'); tap(); W(400); check(n('no terminal found: not sent, the words come back'), box() == 'nowhere' and 'its terminal was not found' in toast(), (box(), toast())); pg.fill('.tIn', '')
        plan(NO); pg.fill('.tIn', 'for the next Alpha'); tap(); W(300); order({'list': [['s-bb', 'Beta', '%2'], ['s-a2', 'Alpha', '%1', 's-a']]}); W(700)
        check(n('the session was refreshed: the pane goes on with the new one, its words too'), title() == 'Alpha' and box() == 'for the next Alpha', (title(), box()))
        plan(OK); tap(); W(400); check(n('and they go to the new one'), sent() == [('s-a2', 'for the next Alpha')], sent())
        pg.fill('.tIn', 'half typed'); order({'list': [['s-bb', 'Beta', '%2'], ['s-a3', 'Alpha', '%1']]}); W(700); check(n('replaced without a trace: found by its name'), title() == 'Alpha' and box() == 'half typed', (title(), box())); pg.fill('.tIn', '')
        plan(OK, 1500); pg.fill('.tIn', 'under way'); tap(); W(200); order({'list': [['s-bb', 'Beta', '%2'], ['s-a4', 'Alpha', '%1', 's-a3']]}); plan(NO, 0); W(1700); x = box(); go('s-a4'); check(n('replaced while a message is under way that lands: nothing comes back'), x == '' and box() == '', (x, box()))
        pg.context.close()
    # a reload of the page (iOS closes it in the background)
    pg = page(); W = lambda ms: pg.wait_for_timeout(ms); box = lambda: pg.input_value('.tIn'); tap = lambda: pg.evaluate("document.querySelector('.tGo').click()"); toast = lambda: pg.evaluate("document.querySelector('#toast').innerText")
    def again(): pg.reload(); pg.wait_for_selector('button.chip[data-sid]', state='attached', timeout=15000); W(900)
    pg.evaluate("document.querySelector('button.chip[data-sid=\"s-a\"]').click()"); W(400)
    plan(NO); pg.fill('.tIn', 'refused before'); tap(); W(300); again(); check('reload: a refused message is still in its box', box() == 'refused before', box())
    a = ids(); plan(OK); tap(); W(400); check('reload: it goes out under the same id', ids() == a and box() == '', (a, ids()))
    plan(OK, 60000); pg.fill('.tIn', 'closed too early'); tap(); W(200); a = ids(); order({'sent': {'known': True, 'ok': True}}); got.clear(); again()
    check('reload: a message the Mac has got does not come back', box() == '' and [o['id'] for o in got if 'asked' in o] == a, (box(), a, got)); again(); check('reload: and is not asked about again', len([o for o in got if 'asked' in o]) == 1, got)
    plan(OK, 60000); pg.fill('.tIn', 'one'); tap(); pg.fill('.tIn', 'two'); tap(); W(200); order({'sent': {'known': False, 'ok': False}}); again(); x = box(); t = toast()
    plan(OK); tap(); W(1200); y = box(); tap(); W(400); check('reload: unknown to the Mac, both come back and go out in order', (x, y) == ('one', 'two') and 'Not confirmed' in t and sent() == [('s-a', 'one'), ('s-a', 'two')], (x, y, t, sent())); pg.context.close()
    # the session sheet, a broadcast, a send without an answer
    pg = page(); pg.evaluate("openSession('s-bb')"); W(500); plan({'ok': True, 'out': 'notfound'}); pg.fill('#sText', 'from the sheet'); pg.evaluate("document.querySelector('#sSend').click()"); W(400)
    check('sheet: no terminal found: the words come back', pg.input_value('#sText') == 'from the sheet' and 'not found' in toast(), (pg.input_value('#sText'), toast()))
    plan(OK, 500); pg.evaluate("document.querySelector('#sSend').click()"); pg.fill('#sText', 'typed meanwhile'); W(900); check('sheet: words typed while it sends stay', pg.input_value('#sText') == 'typed meanwhile' and sent() == [('s-bb', 'from the sheet')], (pg.input_value('#sText'), sent()))
    pg.evaluate("closeSheet()"); W(200); pg.evaluate("document.querySelector('button.chip[data-sid=\"s-bb\"]').click()"); W(500); check('sheet closed: they are in the box of that session', box() == 'typed meanwhile', box()); pg.fill('.tIn', '')
    plan(NO); pg.fill('.tIn', 'in the pane'); tap(); W(400); pg.evaluate("openSession('s-bb')"); W(500); x = pg.input_value('#sText'); plan(OK); pg.fill('#sText', 'from above'); pg.evaluate("document.querySelector('#sSend').click()"); W(1200); y = pg.input_value('#sText')
    pg.evaluate("closeSheet()"); W(300); z = box(); tap(); W(1000); check('sheet over the pane: words that stand in the pane are not shown twice, each goes out once', (x, y, z, box()) == ('', '', 'in the pane', '') and sent() == [('s-bb', 'from above'), ('s-bb', 'in the pane')], (x, y, z, box(), sent()))
    plan(NO); pg.evaluate("() => { openBroadcast(); document.querySelector('#bText').value = 'to all'; document.querySelector('#bGo').click(); }"); W(600); x = box(); pg.evaluate("document.querySelector('button.chip[data-sid=\"s-a\"]').click()"); W(400)
    check('broadcast: it waits in the box of every session it did not reach', (x, box()) == ('to all', 'to all'), (x, box())); pg.context.close()
    pg = page(True); pg.evaluate("document.querySelector('button.chip[data-sid=\"s-a\"]').click()"); W(400); plan(OK, 900000); pg.fill('.tIn', 'no answer'); tap(); W(300); pg.clock.fast_forward(181000); W(500)
    check('no answer for 3 minutes: the words come back', box() == 'no answer' and '3 minutes' in toast(), (box(), toast())); plan(OK); pg.fill('.tIn', 'next'); tap(); W(500); check('and the next message goes out', sent() == [('s-a', 'next')], sent()); pg.context.close()
    check('no script errors on the page', not errs, errs); wk.close()
srv.stdin.close()
try: srv.wait(timeout=5)
except subprocess.TimeoutExpired: srv.kill()
print(f'{sum(res)} passed, {len(res) - sum(res)} failed'); sys.exit(0 if all(res) else 1)
