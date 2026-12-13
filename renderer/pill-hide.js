// Right-click (two-finger click) on a header pill: "Hide …" (2026-12-13). Hidden the same way as Window ▸ Show, so it comes
// back from there (or Window ▸ Show everything). Pills with a right-click menu of their own (memory, Screen Share) get the
// row added to that menu; the switch pills already have "Show in the header" in theirs.
(() => {
  const MAP = [['.brand', 'brand', 'App name and logo'], ['#cal', 'cal', "Today's calendar"], ['#models', 'models', 'Model usage chips'],
    ['#health .left.credit', 'credits', 'Extra usage'], ['#health .left', 'left', 'Usage left (session / week)'], ['#health .cnt', 'counts', 'Session counts'],
    ['#health .ver', 'versions', 'Version warning'], ['#health .mem', 'mem', 'Memory'], ['#viewSeg', 'viewSeg', 'Mesh / Split / Grid switch'],
    ['#simpleBtn', 'simple', 'Simple mode button'], ['#schedBtn', 'sched', 'Schedules button'], ['#vncBtn', 'vnc', 'Screen Share button'],
    ['#phoneBtn', 'phone', 'iPhone button'], ['#bell', 'bell', 'Notifications bell']];
  const find = t => { if (!t.closest || !t.closest('#top') || t.closest('#swBar')) return null; for (const [s, k, l] of MAP) if (t.closest(s)) return { k, l }; return null; };
  const hide = k => { try { window.api.ui.setHidden(k, true); } catch { } };
  let own = null;
  const shut = () => { if (own) { own.remove(); own = null; } };
  addEventListener('mousedown', e => { if (own && !own.contains(e.target)) shut(); }, true);
  addEventListener('keydown', e => { if (e.key === 'Escape') shut(); });
  addEventListener('blur', shut);
  let before = null;
  document.addEventListener('contextmenu', e => { before = document.getElementById('memMenu') || document.getElementById('ivMenu'); }, true);
  document.addEventListener('contextmenu', e => {
    const f = find(e.target); if (!f) return;
    e.preventDefault(); const x = e.clientX, y = e.clientY;
    setTimeout(() => {
      const theirs = document.getElementById('memMenu') || document.getElementById('ivMenu');
      if (theirs && theirs !== before && theirs !== own) {            // the pill opened its own menu just now: add the row to it
        const b = document.createElement('button'); b.className = 'phRow'; b.textContent = 'Hide ' + f.l;
        b.style.cssText = 'border:0;background:none;text-align:left;border-radius:7px;color:var(--text);font-size:13px;cursor:pointer;padding:6px 10px;margin-top:4px;border-top:1px solid var(--line2, #333);';
        b.onclick = ev => { ev.stopPropagation(); theirs.remove(); hide(f.k); };
        theirs.appendChild(b); return;
      }
      shut(); own = document.createElement('div'); own.id = 'ivMenu'; own.className = 'phMenu';
      own.innerHTML = `<div class="smHead">Header</div><button data-k="${f.k}">Hide ${f.l.replace(/[<>&"]/g, '')}</button><div class="smHead" style="text-transform:none;letter-spacing:0">Bring it back: Window ▸ Show</div>`;
      document.body.appendChild(own);
      const r = own.getBoundingClientRect();
      own.style.left = Math.max(6, Math.min(x, innerWidth - r.width - 6)) + 'px'; own.style.top = Math.max(6, Math.min(y + 4, innerHeight - r.height - 6)) + 'px';
      own.querySelector('button').onclick = () => { shut(); hide(f.k); };
    }, 0);
  });
})();
