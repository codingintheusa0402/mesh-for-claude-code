#!/usr/bin/env python3
"""Sends into one session: arrive in the order given, and never merge with another sender.
Needs a running sandbox:  SBX_ID=7 SBX_PHONE_TOKEN=<token> python3 qa/qa-sandbox-sends.py [order|merge|lost]
(token: printed by `sandbox.sh up <id>`). Exit 0 = pass."""
import json, os, re, sys, time, threading, urllib.request
ID = int(os.environ.get('SBX_ID', '7')); TOK = os.environ['SBX_PHONE_TOKEN']
B = 'http://127.0.0.1:%d' % (18990 + ID); CDP = 'http://127.0.0.1:%d' % (9870 + ID)
KEYS = '/Users/Shared/mesh-sbx-%d/home/.sbx/keys.log' % ID
def api(p, body=None):
    r = urllib.request.Request(B + p + ('&' if '?' in p else '?') + 't=' + TOK, json.dumps(body).encode() if body else None, {'Content-Type': 'application/json'})
    return json.load(urllib.request.urlopen(r, timeout=120))
def typed(t0, name):
    out = ''
    for l in open(KEYS):
        p = l.rstrip().split(' ', 3)
        if len(p) == 4 and float(p[0]) >= t0 and p[1] == name: out += eval(p[3])
    return out
sess = {s['name']: s for s in api('/api/local-snapshot')['sessions']}
from playwright.sync_api import sync_playwright
def order(p):
    b = p.chromium.connect_over_cdp(CDP); pg = next(pg for c in b.contexts for pg in c.pages if pg.url.endswith('/renderer/index.html'))
    bad = 0
    for rnd in range(6):
        t0 = time.time()
        pg.evaluate("Promise.all([1,2,3,4,5,6].map(i=>window.api.ext.send(%r,'ordered '+i)))" % sess['Plain']['tty']); pg.wait_for_timeout(1500)
        got = [m[-1] for m in typed(t0, 'Plain').split('\r') if m]
        if got != list('123456'): bad += 1; print('order round', rnd, got)
    b.close(); return bad == 0
def merge(p):
    wk = p.webkit.launch(); pg = wk.new_context(**p.devices['iPhone 15']).new_page(); pg.goto(B + '/?t=' + TOK); pg.wait_for_timeout(2500)
    sid = sess['Plain']['sid']; pg.evaluate("document.querySelector('button.chip[data-sid=\"%s\"]').click()" % sid); pg.wait_for_timeout(2000)
    ok = True
    for rnd in range(4):
        t0 = time.time(); pg.fill('.tIn', 'PHONE-%d-text' % rnd)
        th = threading.Thread(target=lambda: api('/api/send', {'sid': sid, 'text': 'API-%d-text' % rnd, 'id': 'm%d-%f' % (rnd, t0)}))
        th.start(); pg.evaluate("document.querySelector('.tGo').click()"); th.join(); pg.wait_for_timeout(2500)
        msgs = sorted(m for m in typed(t0, 'Plain').split('\r') if m)
        if msgs != ['API-%d-text' % rnd, 'PHONE-%d-text' % rnd]: ok = False; print('merge round', rnd, msgs)
    wk.close(); return ok
def lost(p):
    wk = p.webkit.launch(); pg = wk.new_context(**p.devices['iPhone 15']).new_page(); pg.goto(B + '/?t=' + TOK); pg.wait_for_timeout(2500)
    sid = sess['Plain']['sid']; pg.evaluate("document.querySelector('button.chip[data-sid=\"%s\"]').click()" % sid); pg.wait_for_timeout(2000)
    ok = True
    for name, fn in [('401', lambda r: r.fulfill(status=401, body='{"error":"unauthorized"}')), ('abort', lambda r: r.abort())]:
        pg.route('**/api/send**', fn); pg.fill('.tIn', 'after-' + name); pg.evaluate("document.querySelector('.tGo').click()"); pg.wait_for_timeout(1000)
        toast, field = pg.evaluate("document.querySelector('#toast').innerText"), pg.input_value('.tIn')
        if not toast.startswith('Not sent') or field != 'after-' + name: ok = False; print('lost', name, repr(toast), repr(field))
        pg.unroute('**/api/send**'); pg.fill('.tIn', ''); pg.wait_for_timeout(2800)
    wk.close(); return ok
def ime(p):
    wk = p.webkit.launch(); pg = wk.new_context(**p.devices['iPhone 15']).new_page(); pg.goto(B + '/?t=' + TOK); pg.wait_for_timeout(2500)
    sid = sess['Plain']['sid']; pg.evaluate("document.querySelector('button.chip[data-sid=\"%s\"]').click()" % sid); pg.wait_for_timeout(2000)
    t0 = time.time(); pg.fill('.tIn', '안녕하세')
    pg.evaluate("document.querySelector('.tIn').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',keyCode:229,isComposing:true,bubbles:true,cancelable:true}))"); pg.wait_for_timeout(2000)
    early = typed(t0, 'Plain'); pg.fill('.tIn', '안녕하세요')
    pg.evaluate("document.querySelector('.tIn').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',keyCode:13,bubbles:true,cancelable:true}))"); pg.wait_for_timeout(2500)
    late = typed(t0, 'Plain'); wk.close()
    if early: print('ime: sent while composing', repr(early))
    return early == '' and late == '안녕하세요\r'
def same(p):
    sid = sess['Plain']['sid']; t0 = time.time(); r = []
    ts = [threading.Thread(target=lambda i=i: r.append(api('/api/send', {'sid': sid, 'text': 'twice', 'id': 's%d-%f' % (i, t0)}))) for i in range(2)]
    [t.start() for t in ts]; [t.join() for t in ts]; time.sleep(2)
    n = typed(t0, 'Plain').count('\r'); ok = n == 2
    t1 = time.time(); [api('/api/send', {'sid': sid, 'text': 'once', 'id': 'fixed-%f' % t0}) for _ in range(2)]; time.sleep(2)
    if n != 2: print('same text, two ids: typed', n, 'times')
    return ok and typed(t1, 'Plain').count('\r') == 1
with sync_playwright() as p:
    which = sys.argv[1:] or ['order', 'merge', 'lost', 'ime', 'same']
    res = {k: {'order': order, 'merge': merge, 'lost': lost, 'ime': ime, 'same': same}[k](p) for k in which}
print(res); sys.exit(0 if all(res.values()) else 1)
