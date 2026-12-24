// Every file the app loads by name is in the package (package.json "files"): a new module that is missing there works from the source folder and
// stops the installed app at its start. Run: node qa/package-files.test.js
const fs = require('fs'), path = require('path'), R = path.join(__dirname, '..'), files = require('../package.json').build.files;
const inside = f => files.some(g => g === f || (g.endsWith('/**') && f.startsWith(g.slice(0, -2))));
const seen = new Set(), missing = []; let n = 0;
(function walk(f) { if (seen.has(f)) return; seen.add(f); const src = fs.readFileSync(path.join(R, f), 'utf8');
  for (const m of src.matchAll(/require(?:\.resolve)?\(\s*(?:path\.join\(\s*__dirname\s*,\s*)?'(\.{0,2}\/?[\w./-]+)'/g)) { const own = m[1].startsWith('.') || m[0].includes('__dirname'); if (!own) continue;
    const base = path.normalize(path.join(path.dirname(f), m[1])), hit = [base, base + '.js', base + '.json'].find(x => fs.existsSync(path.join(R, x)) && fs.statSync(path.join(R, x)).isFile()); if (!hit || hit.startsWith('..')) continue;
    n++; if (!inside(hit)) missing.push(`${hit} (loaded by ${f})`); if (hit.endsWith('.js')) walk(hit); } })('main.js');
for (const f of files.filter(f => /^[\w.-]+\.js$/.test(f))) if (!fs.existsSync(path.join(R, f))) missing.push(f + ' is listed but not there');
console.log(`${n} loads from ${seen.size} files, ${missing.length} not packaged`); missing.forEach(m => console.log('FAIL', m)); process.exit(missing.length || n < 40 ? 1 : 0);
