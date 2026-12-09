// Artifacts panel (2026-12-09): your claude.ai artifacts gallery inside the app, as a dock panel (rail's page icon,
// Window menu). The page runs in a <webview> with its own saved sign-in (partition persist:claude-artifacts): sign in
// to claude.ai there once. The webview never moves in the DOM (moving one reloads it): it sits in a fixed layer over the
// panel's body and follows its rect; it is created when the panel first shows and dropped when the panel closes, so a
// closed panel costs nothing. Links: claude.ai stays in the panel, anything else opens in the browser (main.js).
(function () {
  const D = window.meshDock; if (!D) return;
  const HOME = 'https://claude.ai/code/artifacts', KEY = 'mesh.artifacts.open';
  const ls = { get: k => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch { } } };

  const el = document.createElement('section'); el.className = 'art-panel';
  el.innerHTML = `<div class="art-bar"><button class="art-b" data-a="back" title="Back">‹</button><button class="art-b" data-a="reload" title="Reload">↻</button>
    <button class="art-b" data-a="home" title="All artifacts">Artifacts</button><span class="art-url"></span>
    <button class="art-b" data-a="ext" title="Open this page in the browser">Open in browser ↗</button></div><div class="art-slot"></div>`;
  const slot = el.querySelector('.art-slot'), urlEl = el.querySelector('.art-url');
  let layer = null, wv = null, raf = 0, poll = 0;

  const ua = () => navigator.userAgent.replace(/\s(Electron|[\w-]*Mesh[\w-]*)\/\S+/g, '');   // a plain Chrome UA, so sign-in pages treat it as a browser
  function create() {
    if (wv) return;
    layer = document.createElement('div'); layer.className = 'art-layer';
    wv = document.createElement('webview');
    wv.setAttribute('partition', 'persist:claude-artifacts'); wv.setAttribute('allowpopups', ''); wv.setAttribute('useragent', ua());
    wv.setAttribute('src', HOME);
    layer.appendChild(wv); document.body.appendChild(layer);
    const showUrl = () => { try { urlEl.textContent = wv.getURL().replace(/^https:\/\//, ''); } catch { } };
    wv.addEventListener('did-navigate', showUrl); wv.addEventListener('did-navigate-in-page', showUrl);
    clearInterval(poll); poll = setInterval(place, 600);   // gutters and tab moves that don't resize the slot
  }
  function drop() { clearInterval(poll); poll = 0; if (layer) layer.remove(); layer = wv = null; urlEl.textContent = ''; }
  function place() {
    if (!layer) return;
    const on = el.isConnected && D.isShown('artifacts') && !el.classList.contains('dk-off') && slot.offsetParent !== null;
    if (!on) { layer.style.display = 'none'; return; }
    const r = slot.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) { layer.style.display = 'none'; return; }
    Object.assign(layer.style, { display: 'block', left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
  }
  const sync = () => {
    const shown = D.isShown('artifacts'); ls.set(KEY, shown ? '1' : '0');
    if (shown) create(); else drop();
    cancelAnimationFrame(raf); raf = requestAnimationFrame(place);
  };
  el.querySelector('.art-bar').addEventListener('click', e => {
    const a = e.target.closest('[data-a]'); if (!a) return; const k = a.dataset.a;
    if (k === 'ext') return window.open(wv ? wv.getURL() : HOME, '_blank');
    if (!wv) return;
    if (k === 'back') { if (wv.canGoBack()) wv.goBack(); } else if (k === 'reload') wv.reload(); else if (k === 'home') wv.loadURL(HOME);
  });

  D.register('artifacts', { title: 'Artifacts', el, spot: { edge: 'right', size: .4 } });
  if (ls.get(KEY) !== '1') D.hide('artifacts');
  D.onChange(sync);
  new ResizeObserver(() => place()).observe(slot);
  addEventListener('resize', place);
  new MutationObserver(place).observe(document.body, { attributes: true, attributeFilter: ['data-size', 'data-view', 'class'] });
  sync();

  // the rail button: open (or bring forward) the panel; the compact window sizes have no dock, so the browser then
  window.openArtifacts = () => { if (!D.isMounted()) return window.open(HOME, '_blank'); D.show('artifacts'); sync(); };
})();
