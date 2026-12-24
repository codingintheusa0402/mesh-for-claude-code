"""The sliding highlight of the header switches comes to rest: after a click it moves for half a second and then asks for no more frames.
The real renderer/seg-motion.js in a browser page that counts frames. Run: python3 qa/sc/qa-seg-rest.py  (SEG_JS=<file> tests another copy)"""
import os, sys
from playwright.sync_api import sync_playwright
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))); JS = open(os.environ.get('SEG_JS') or ROOT + '/renderer/seg-motion.js', encoding='utf-8').read(); bad = 0
def check(n, ok, w=''):
    global bad
    print(('PASS ' if ok else 'FAIL ') + n, '' if ok else w); bad += not ok
PAGE = """<style>.seg{position:relative;display:inline-flex}.seg button.on{background:#888}.seg-thumb{position:absolute;left:0}</style><div id=top><div class=seg><button class=on>One</button><button>Two</button><button>Three</button></div></div>"""
with sync_playwright() as p:
    for eng in (p.webkit, p.chromium):
        try: b = eng.launch()
        except Exception as e: print('SKIP', eng.name, str(e)[:60]); continue
        pg = b.new_page(); pg.set_content(PAGE)
        pg.evaluate("() => { window.N = 0; const r = window.requestAnimationFrame.bind(window); window.requestAnimationFrame = f => { N++; return r(f); }; document.querySelectorAll('button').forEach(x => x.onclick = () => { document.querySelectorAll('button').forEach(y => y.classList.toggle('on', y === x)); }); }")
        pg.evaluate(JS); pg.wait_for_timeout(900); a = pg.evaluate('N'); pg.wait_for_timeout(500); check(eng.name + ': at rest after the start', pg.evaluate('N') - a == 0, pg.evaluate('N') - a)
        pg.evaluate("document.querySelectorAll('button')[2].click()"); pg.wait_for_timeout(200); m = pg.evaluate('N') - a; check(eng.name + ': it moves after a click', m > 3, m)
        pg.wait_for_timeout(900); a = pg.evaluate('N'); pg.wait_for_timeout(1000); n = pg.evaluate('N') - a; check(eng.name + ': and comes to rest', n == 0, f'{n} frames in a second')
        x = pg.evaluate("() => { const t = document.querySelector('.seg-thumb'), b = document.querySelectorAll('#top button.on')[0]; return [t.style.transform, 'translateX(' + b.offsetLeft + 'px)', t.style.width, b.offsetWidth + 'px']; }"); check(eng.name + ': the highlight stands on the chosen one', x[0] == x[1] and x[2] == x[3], x)
        b.close()
print('failed' if bad else 'all passed', bad); sys.exit(1 if bad else 0)
