// Header pills in your order (2026-11-30): press and drag a pill in the header's pill row (a switch group such as
// Vacation · Autopilot ON · ⏱, working / idle counts, Week / Extra usage, This Mac / other Mac memory) to another place;
// the others slide aside and the order is kept (localStorage 'hdr.order', by each pill's name, so it survives re-renders,
// restarts and updates). A pill that is new, or was never moved, keeps its own place. A plain click still clicks.
(() => {
  const row = document.getElementById('pillRow'); if (!row) return;
  const KEY = 'hdr.order', DRAG = 5;
  const LS = { get: d => { try { return JSON.parse(localStorage.getItem(KEY)) || d; } catch { return d; } }, set: v => { try { localStorage.setItem(KEY, JSON.stringify(v)); } catch { } } };
  const lead = el => { for (const n of el.childNodes) { const t = (n.nodeType === 3 ? n.textContent : '').trim(); if (t) return t; } return el.textContent.trim().split(/\s+/)[0] || ''; };
  const keyOf = el => {
    if (el.dataset.hk) return el.dataset.hk;
    if (el.classList.contains('swgrp')) { const b = el.querySelector('[data-id]'); return 'sw:' + (b ? b.dataset.id : lead(el)); }
    if (el.dataset.mem) return 'mem:' + el.dataset.mem;
    if (el.classList.contains('left')) return 'left:' + lead(el);
    if (el.classList.contains('ver')) return 'ver';
    return 'pill:' + lead(el);
  };
  const items = () => [...row.querySelectorAll(':scope > #swBar > .swgrp, :scope > #health > .hpill')].filter(el => el.offsetParent !== null || el.style.order);
  // saved pills take the places saved pills hold in the default order, sorted as saved; the rest stay where they are
  function apply() {
    const all = [...row.querySelectorAll(':scope > #swBar > .swgrp, :scope > #health > .hpill')], saved = LS.get([]), at = new Map(saved.map((k, i) => [k, i]));
    const slots = [], picked = []; all.forEach((el, i) => { if (at.has(keyOf(el))) { slots.push(i); picked.push(el); } });
    picked.sort((a, b) => at.get(keyOf(a)) - at.get(keyOf(b)));
    const final = all.slice(); slots.forEach((s, j) => { final[s] = picked[j]; });
    final.forEach((el, i) => { const o = String(i + 1); if (el.style.order !== o) el.style.order = o; });
    return final;
  }
  const visualOrder = () => items().sort((a, b) => (+a.style.order || 0) - (+b.style.order || 0));
  // drag: the pill follows the pointer; the others slide out of its way; letting go saves the new order
  let d = null;
  row.addEventListener('pointerdown', e => {
    if (e.button !== 0 || document.body.classList.contains('simple-drag-off')) return;
    const el = e.target.closest('#swBar > .swgrp, #health > .hpill'); if (!el || !row.contains(el)) return;
    d = { el, x0: e.clientX, id: e.pointerId, moved: false };
  });
  row.addEventListener('pointermove', e => {
    if (!d || e.pointerId !== d.id) return;
    const dx = e.clientX - d.x0;
    if (!d.moved) {
      if (Math.abs(dx) < DRAG) return;
      d.moved = true; try { row.setPointerCapture(e.pointerId); } catch { }
      d.list = visualOrder(); d.rects = new Map(d.list.map(x => [x, x.getBoundingClientRect()])); d.from = d.list.indexOf(d.el);
      row.classList.add('hdrag'); d.el.classList.add('hdr-lift');
    }
    d.el.style.transform = `translateX(${dx}px)`;
    // where it would land: past the middle of a neighbour → that neighbour slides over by the dragged pill's width (+ gap)
    const r = d.rects.get(d.el), mid = r.left + r.width / 2 + dx, gap = 6, w = r.width + gap;
    let to = d.from;
    d.list.forEach((x, i) => { if (x === d.el) return; const q = d.rects.get(x), m = q.left + q.width / 2;
      if (i > d.from && mid > m) to = Math.max(to, i); if (i < d.from && mid < m) to = Math.min(to, i); });
    d.to = to;
    d.list.forEach((x, i) => { if (x === d.el) return;
      const shift = d.from < to && i > d.from && i <= to ? -w : d.from > to && i < d.from && i >= to ? w : 0;
      x.style.transform = shift ? `translateX(${shift}px)` : ''; });
  });
  const end = e => {
    if (!d) return; const D = d; d = null; if (!D.moved) return;
    row.classList.remove('hdrag');
    const suppress = ev => { ev.stopPropagation(); ev.preventDefault(); }; addEventListener('click', suppress, true); setTimeout(() => removeEventListener('click', suppress, true), 0);
    const list = D.list.slice(), to = D.to == null ? D.from : D.to; list.splice(D.from, 1); list.splice(to, 0, D.el);
    // FLIP: remember where each pill is drawn now, apply the order, then slide from there to the new place
    const before = new Map(D.list.map(x => [x, x.getBoundingClientRect().left]));
    LS.set(list.map(keyOf)); D.list.forEach(x => { x.style.transition = 'none'; x.style.transform = ''; });
    apply();
    D.list.forEach(x => { const dx = before.get(x) - x.getBoundingClientRect().left; x.style.transform = dx ? `translateX(${dx}px)` : ''; });
    requestAnimationFrame(() => requestAnimationFrame(() => D.list.forEach(x => { x.style.transition = ''; x.style.transform = ''; })));
    D.el.classList.remove('hdr-lift');
  };
  row.addEventListener('pointerup', end); row.addEventListener('pointercancel', end);
  // the pills are redrawn every few seconds: put them back in order each time
  const mo = new MutationObserver(() => { if (!d || !d.moved) apply(); });
  for (const c of row.children) mo.observe(c, { childList: true });
  apply();
  window.headerOrder = { apply, reset: () => { LS.set([]); apply(); }, keys: () => visualOrder().map(keyOf) };
})();
