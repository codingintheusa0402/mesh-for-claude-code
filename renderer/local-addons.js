// Add-ons for this machine (2026-12-02): files in local/renderer/ (gitignored, *.js and *.css) load after the app, in
// name order, so a team can add its own panels without touching the app. Nothing happens when the folder is absent.
// A panel registers itself with window.meshDock and fetches its data through window.api.local('<channel>') (local/main.js).
(async () => {
  let files = []; try { files = await window.api.localAddons(); } catch { }
  for (const f of files) {
    if (f.endsWith('.css')) { const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = '../local/renderer/' + f; document.head.append(l); }
    else { const s = document.createElement('script'); s.async = false; s.src = '../local/renderer/' + f;   // async = false: they run in name order (an injected script is async by default, so a panel could run before the file it needs; 2026-12-09)
    s.onerror = () => console.warn('[local add-on] failed', f); document.body.append(s); }
  }
})();
