// Privacy key (⌥M, 2026-11-30): one press takes the hidden chats (chat list ▸ right-click ▸ Hide) off the screen
// completely: the "Hidden" row, their terminal tabs, their grid cells and any split they were in. It also jumps to the
// app's own session's terminal (the session named like the app, else the "Core" session). A second ⌥M brings it all
// back. The state is kept across reloads.
(() => {
  const KEY = 'mesh.cover';
  let on = false; try { on = localStorage.getItem(KEY) === '1'; } catch { }
  const CT = () => window.chatTheme;
  const hides = s => on && !!s && !!CT() && CT().isHidden(s);
  const hiddenTerms = () => new Set((snap.sessions || []).filter(hides).map(termOf).filter(Boolean));
  // tag tabs and terminals of hidden sessions; CSS takes them away while body.cover is set
  function mark() {
    const ids = hiddenTerms();
    for (const [id, t] of terms) t.el && t.el.classList.toggle('priv', ids.has(id));
    for (const el of document.querySelectorAll('.tab[data-id]')) el.classList.toggle('priv', ids.has(el.dataset.id));
    return ids;
  }
  function home() {
    const S = snap.sessions || [], app = String(document.title || '').toLowerCase();
    return S.find(s => String(s.name || '').toLowerCase() === app) || S.find(s => /\bmesh\b/i.test(s.name || '') && !hides(s)) || S.find(s => s.sun);
  }
  function set(v, quiet) {
    on = v; try { localStorage.setItem(KEY, v ? '1' : '0'); } catch { }
    document.body.classList.toggle('cover', v);
    const ids = mark();
    renderList(); renderTabs(); mark();
    if (v) try {
      if (typeof splitOn === 'function' && splitOn() && splitIds().some(id => ids.has(id))) { split = []; saveSplit(); applyShown(); }
      const s = home();
      if (s) { select(s.sid); if (bringTerm(s)) { if (document.body.dataset.view !== 'split') setView('split'); activate(termOf(s)); } }
      else if (activeTerm && ids.has(activeTerm)) { const o = visibleTerms().find(id => !ids.has(id)); if (o) activate(o); }
    } catch (e) { console.warn('privacy key: jump failed', e); }
    if (activeTerm && ids.has(activeTerm)) { const o = visibleTerms()[0]; if (o) activate(o); }   // never leave a hidden terminal up
    mark(); layoutGrid();
    if (!quiet) toast(v ? 'Private: hidden chats are off the screen (⌥M to show)' : 'Hidden chats are back');
  }
  // capture phase, so the terminal never gets the key (⌥ is Meta there and would type "Esc m")
  addEventListener('keydown', e => {
    if (e.code !== 'KeyM' || !e.altKey || e.metaKey || e.ctrlKey || e.shiftKey || e.isComposing) return;
    e.preventDefault(); e.stopPropagation(); set(!on);
  }, true);
  // keep the tags right as tabs and sessions change
  setInterval(() => { if (on) mark(); }, 1500);
  window.privacyKey = { hides, isOn: () => on, set, mark };
  if (on) setTimeout(() => set(true, true), 1500);   // after the first snapshot
})();
