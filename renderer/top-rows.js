// Taller header (2026-12-13): drag the header's bottom edge down to give the pills up to 3 rows (more room on the ribbon),
// back up for 1. The pills wrap instead of scrolling sideways while it is taller. Remembered (localStorage); double-click the
// edge for one row. Off in the compact/mini window sizes, which keep their own header.
(() => {
  const top = document.getElementById('top'); if (!top) return;
  const KEY = 'mesh.topRows', ROW = 40, BASE = 46, MAX = 3;
  const ls = { get: () => { try { return +localStorage.getItem(KEY) || 1; } catch { return 1; } }, set: v => { try { localStorage.setItem(KEY, String(v)); } catch { } } };
  const st = document.createElement('style');
  st.textContent = `#top { position: relative; }
    #topGrip { position: absolute; left: 0; right: 0; bottom: 0; height: 6px; z-index: 6; cursor: ns-resize; -webkit-app-region: no-drag; }
    #topGrip:hover, #topGrip.on { background: linear-gradient(transparent 3px, var(--line2, rgba(255,255,255,.3)) 3px); }
    body[data-size="compact"] #topGrip, body[data-size="mini"] #topGrip { display: none; }
    body.top-tall:not([data-size="compact"]):not([data-size="mini"]) #top { height: var(--top-h); align-items: flex-start; padding-top: 6px; padding-bottom: 6px; box-sizing: border-box; }
    body.top-tall:not([data-size="compact"]):not([data-size="mini"]) #body { height: calc(100% - var(--top-h)); }
    body.top-tall:not([data-size="compact"]):not([data-size="mini"]) #top > #topScroll { flex-wrap: wrap; align-content: flex-start; row-gap: 6px; overflow-x: hidden; overflow-y: auto; height: auto; max-height: 100%; }
    body.top-tall:not([data-size="compact"]):not([data-size="mini"]) #topScroll > *, body.top-tall #top > * { min-height: 34px; }
    /* the pill groups step aside so every pill wraps in one flow (their order and drag-to-reorder are unchanged) */
    body.top-tall:not([data-size="compact"]):not([data-size="mini"]) #pillRow, body.top-tall:not([data-size="compact"]):not([data-size="mini"]) #health,
    body.top-tall:not([data-size="compact"]):not([data-size="mini"]) #swBar, body.top-tall:not(.hide-models):not([data-size="compact"]):not([data-size="mini"]) #models { display: contents !important; }
    body.top-tall:not([data-size="compact"]):not([data-size="mini"]) #topScroll > .spacer { display: none; }`;
  document.head.appendChild(st);
  const grip = document.createElement('div'); grip.id = 'topGrip'; grip.title = 'Drag down for more header rows (up to 3), up for one; double-click for one row'; top.appendChild(grip);
  function apply(rows, save) {
    rows = Math.max(1, Math.min(MAX, Math.round(rows) || 1));
    document.body.classList.toggle('top-tall', rows > 1);
    document.body.style.setProperty('--top-h', (BASE + (rows - 1) * ROW) + 'px');
    if (save) ls.set(rows);
    dispatchEvent(new Event('resize'));                                     // the mesh, terminals and panels fit the new height
    return rows;
  }
  let cur = apply(ls.get(), false);
  grip.addEventListener('pointerdown', e => {
    e.preventDefault(); try { grip.setPointerCapture(e.pointerId); } catch { } grip.classList.add('on');
    const y0 = e.clientY, r0 = cur;                                         // (window listeners: the drag keeps working off the strip)
    const mv = ev => { const r = Math.max(1, Math.min(MAX, Math.round(r0 + (ev.clientY - y0) / ROW))); if (r !== cur) cur = apply(r, false); };
    const up = () => { grip.classList.remove('on'); removeEventListener('pointermove', mv, true); removeEventListener('pointerup', up, true); removeEventListener('mouseup', up, true); apply(cur, true); };
    addEventListener('pointermove', mv, true); addEventListener('pointerup', up, true); addEventListener('mouseup', up, true);
  });
  grip.addEventListener('dblclick', () => { cur = apply(1, true); });
})();
