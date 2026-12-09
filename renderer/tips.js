// Hover tips (2026-12-09): the top bar's pills and buttons and the chat theme's icon rail show what they are in a
// small bubble after a short hover, instead of the slow, easily lost native tooltip (it vanished whenever a pill
// redrew, e.g. the countdown every second). The element's own title is the text: it is parked in data-tt while the
// pointer is on it (so the native tooltip doesn't double it) and put back when the pointer leaves.
(function () {
  const SCOPE = '#top, .ct-rail, .ct-win .ct-head', DELAY = 350;
  let tip = null, cur = null, timer = 0;
  const bubble = () => tip || (tip = Object.assign(document.createElement('div'), { className: 'mtip' }), document.body.appendChild(tip), tip);
  function restore() { if (cur && cur.dataset.tt != null) { if (!cur.hasAttribute('title')) cur.setAttribute('title', cur.dataset.tt); delete cur.dataset.tt; } }
  function hide() { clearTimeout(timer); restore(); cur = null; if (tip) tip.classList.remove('on'); }
  function show(el, text) {
    if (!el.isConnected || cur !== el) return;
    const b = bubble(); b.textContent = text; b.classList.add('on');
    const r = el.getBoundingClientRect(), w = b.offsetWidth, h = b.offsetHeight, side = !!el.closest('.ct-rail');
    let x = side ? r.right + 8 : r.left + r.width / 2 - w / 2, y = side ? r.top + r.height / 2 - h / 2 : r.bottom + 8;
    if (!side && y + h > innerHeight - 4) y = r.top - h - 8;
    x = Math.max(6, Math.min(x, innerWidth - w - 6)); y = Math.max(6, Math.min(y, innerHeight - h - 6));
    b.style.left = x + 'px'; b.style.top = y + 'px';
  }
  document.addEventListener('mouseover', e => {
    const el = e.target.closest && e.target.closest('[title],[data-tt]');
    if (el === cur) return;
    hide();
    if (!el || !el.closest(SCOPE)) return;
    const text = el.getAttribute('title') || el.dataset.tt; if (!text) return;
    cur = el; el.dataset.tt = text; el.removeAttribute('title');
    timer = setTimeout(() => show(el, text), DELAY);
  });
  document.addEventListener('click', hide, true);
  document.addEventListener('contextmenu', hide, true);
  document.addEventListener('mouseleave', hide);
  addEventListener('blur', hide);
  addEventListener('scroll', hide, true);
  // a pill redrawn under a resting pointer: drop the bubble of the element that is gone
  setInterval(() => { if (cur && !cur.isConnected) hide(); }, 500);
})();
