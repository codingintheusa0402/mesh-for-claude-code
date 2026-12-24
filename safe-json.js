// Settings files that survive a kill and a bad edit.
//   writeAtomic(file, text)  written to a second file and renamed, so a kill in the middle leaves the last good one (never a cut file)
//   readMap(file)            the plain object in the file, or null when it is missing; a file that cannot be read (cut, empty, a list,
//                            null, a number) is kept as <file>.unreadable before the next save overwrites it, and { bad: 'why' } says so
const fs = require('fs');
const isMap = x => !!x && typeof x === 'object' && !Array.isArray(x);
function writeAtomic(file, text) {
  let to = file, mode = 0; try { to = fs.realpathSync(file); mode = fs.statSync(to).mode & 0o777; } catch { }      // a linked file stays a link, a private one (0600) stays private
  const t = to + '.tmp'; fs.writeFileSync(t, text); if (mode) fs.chmodSync(t, mode); fs.renameSync(t, to);
}
function readMap(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { return e.code === 'ENOENT' ? null : { bad: String(e.message).slice(0, 100) }; }
  let bad = '', v = null;
  try { if (!raw.trim()) bad = 'the file is empty'; else { v = JSON.parse(raw); if (!isMap(v)) bad = 'it must hold a map'; } } catch (e) { bad = 'not valid JSON'; }
  if (!bad) return v;
  try { fs.copyFileSync(file, file + '.unreadable'); } catch { }
  return { bad };
}
module.exports = { writeAtomic, readMap, isMap };
