// QA for narrow windows (2026-12-25): header pills give way instead of being cut, the orbit help line shows only on hover,
// and an orbit that is resized while the app is "away" still draws one frame (it used to stay black). Source checks on
// style.css and mesh.js; the measured result in a real window is in the qa report (topScroll scrollWidth == clientWidth at 1180 and 1024).
// Run: node qa/qa-narrow-layout.js     MESH_SRC=<folder> tests another copy of the source.
const fs = require('fs'), path = require('path');
const SRC = process.env.MESH_SRC || path.join(__dirname, '..');
const css = fs.readFileSync(path.join(SRC, 'renderer', 'style.css'), 'utf8'), mesh = fs.readFileSync(path.join(SRC, 'renderer', 'mesh.js'), 'utf8');
let fail = 0; const ck = (n, c) => { if (!c) { fail++; console.log('FAIL', n); } };
ck('RAM pill hidden at <= 1200px', /@media \(max-width: 1200px\)\s*\{[^}]*#health \.hpill\.mem:not\(\.left\)\s*\{\s*display: none/.test(css));
ck('idle and zero-error pills hidden at <= 1100px, coloured (needs-you) ones stay', /@media \(max-width: 1100px\)\s*\{[^}]*\.hpill\.cnt:not\(\[style\*="border-color"\]\):nth-of-type\(n\+2\)\s*\{\s*display: none/.test(css));
ck('the working pill (first) is never hidden', !/hpill\.cnt:not[^{]*nth-of-type\(1\)/.test(css) && /nth-of-type\(n\+2\)/.test(css));
ck('orbit help line is hidden until the pointer is over the orbit', /#meshHint\s*\{\s*opacity: 0/.test(css) && /#meshWrap:hover #meshHint\s*\{\s*opacity: 1/.test(css));
ck('resize while offscreen marks the canvas dirty', /resize\(\) \{[\s\S]{0,400}if \(this\.offscreen\) this\.dirty = true/.test(mesh));
ck('a dirty canvas gets one frame even when offscreen', /\(this\.offscreen && !this\.dirty\)/.test(mesh) && /if \(this\.dirty\) \{ this\.dirty = false; this\.drawOne = true; \}/.test(mesh));
console.log(`narrow-layout QA: ${fail ? fail + ' fail' : 'all pass'}`); process.exit(fail ? 1 : 0);
