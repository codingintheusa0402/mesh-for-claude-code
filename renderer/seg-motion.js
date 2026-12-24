// Segmented switches in the header (Mesh / Split / Grid and any other `.seg` in #top), with motion (2026-11-30):
// - folded: only the chosen option shows; hovering opens the others smoothly, leaving folds them again
// - a highlight slides between options when one is clicked, and follows the pointer when you hold and drag across them;
//   letting go picks the nearest option (the same as clicking it, so the app's own click handlers still run)
// The highlight takes its look from the theme's own "selected" style (read from a hidden probe button), so every theme
// keeps its colours. Simple mode and "reduce motion" switch the animation off.
(() => {
  const DRAG = 4;   // px before a press becomes a drag
  function enhance(seg) {
    if (seg._mo) return; seg._mo = 1;
    seg.classList.add('mo', 'fold');
    const thumb = document.createElement('i'); thumb.className = 'seg-thumb'; seg.prepend(thumb);
    // a hidden twin switch beside it with one chosen button: the theme's "selected" look, read for the highlight
    const twin = document.createElement('div'); twin.className = 'seg seg-probe'; twin.setAttribute('aria-hidden', 'true');
    const probe = document.createElement('button'); probe.className = 'on'; probe.tabIndex = -1; probe.textContent = 'x'; twin.append(probe); seg.after(twin);
    const btns = () => [...seg.querySelectorAll('button')];
    const look = () => { const c = getComputedStyle(probe); thumb.style.background = c.backgroundColor !== 'rgba(0, 0, 0, 0)' ? c.backgroundColor : c.backgroundImage;
      thumb.style.boxShadow = c.boxShadow; thumb.style.borderRadius = c.borderRadius; };
    let drag = null, follow = 0;
    const place = (x, w, instant) => { thumb.classList.toggle('instant', !!instant); thumb.style.transform = `translateX(${x}px)`; thumb.style.width = w + 'px'; };
    const toActive = instant => { const b = btns().find(x => x.classList.contains('on')); if (!b) { thumb.style.opacity = 0; return; } thumb.style.opacity = 1; thumb.style.top = b.offsetTop + 'px'; thumb.style.height = b.offsetHeight + 'px'; place(b.offsetLeft, b.offsetWidth, instant); };
    // while the options open or fold (a width transition), keep the highlight on the chosen one every frame
    const track = ms => { const end = performance.now() + ms; cancelAnimationFrame(follow);
      const f = () => { if (!drag) toActive(true); if (performance.now() < end) follow = requestAnimationFrame(f); }; follow = requestAnimationFrame(f); };
    const nearest = x => btns().filter(b => b.offsetWidth).reduce((a, b) => Math.abs(b.offsetLeft + b.offsetWidth / 2 - x) < Math.abs(a.offsetLeft + a.offsetWidth / 2 - x) ? b : a);
    seg.addEventListener('pointerenter', () => { seg.classList.remove('fold'); track(420); });
    seg.addEventListener('pointerleave', () => { if (drag) return; seg.classList.add('fold'); track(420); });
    seg.addEventListener('pointerdown', e => {
      if (e.button !== 0) return; const b = e.target.closest('button'); if (!b) return;
      const r = seg.getBoundingClientRect(), on = btns().find(x => x.classList.contains('on')) || b;
      drag = { x0: e.clientX, off: e.clientX - r.left - on.offsetLeft, w: on.offsetWidth, moved: false, id: e.pointerId };
    });
    seg.addEventListener('pointermove', e => {
      if (!drag || e.pointerId !== drag.id) return;
      if (!drag.moved && Math.abs(e.clientX - drag.x0) < DRAG) return;
      if (!drag.moved) { drag.moved = true; try { seg.setPointerCapture(e.pointerId); } catch { } seg.classList.add('dragging'); }
      const r = seg.getBoundingClientRect(), x = Math.max(0, Math.min(seg.clientWidth - drag.w, e.clientX - r.left - drag.off));
      place(x, drag.w, true);
      const n = nearest(x + drag.w / 2); btns().forEach(b => b.classList.toggle('hot', b === n));
    });
    const up = e => {
      if (!drag) return; const d = drag; drag = null; seg.classList.remove('dragging'); btns().forEach(b => b.classList.remove('hot'));
      if (!d.moved) return;   // a plain click: the button's own click runs, the class change slides the highlight
      const r = seg.getBoundingClientRect(), x = Math.max(0, Math.min(seg.clientWidth - d.w, e.clientX - r.left - d.off)), n = nearest(x + d.w / 2);
      // the browser's own click that follows the drag is not a choice; the choice is the option under the highlight
      seg._skipClick = true;
      setTimeout(() => { seg._skipClick = false; if (n && !n.classList.contains('on')) n.click(); else toActive(false); }, 0);
      const out = e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      if (out) { seg.classList.add('fold'); track(420); }
    };
    seg.addEventListener('pointerup', up); seg.addEventListener('pointercancel', up);
    seg.addEventListener('click', e => { if (seg._skipClick) { e.stopImmediatePropagation(); e.preventDefault(); } }, true);
    // the chosen option changes (click, keyboard shortcut, another window): slide there. The highlight's own class ("instant", set on every
    // frame of track) is no such change: watching it too kept this going for ever, 60 times a second, from the first click on (until 2026-12-25)
    new MutationObserver(ch => { if (ch.every(m => m.target === thumb)) return; look(); toActive(false); track(420); }).observe(seg, { subtree: true, attributes: true, attributeFilter: ['class'] });
    new MutationObserver(() => look()).observe(document.body, { attributes: true, attributeFilter: ['class'] });   // theme change
    new ResizeObserver(() => toActive(true)).observe(seg);
    look(); toActive(true);
  }
  const all = () => document.querySelectorAll('#top .seg').forEach(enhance);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', all); else all();
  window.segMotion = { enhance };
})();
