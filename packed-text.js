// The answer of another machine as text: it comes packed (gzip) when we said we take it, and an older version sends it plain.
const zlib = require('zlib');
const ASK = { 'Accept-Encoding': 'gzip' };
function packedText(res, done, fail) {
  const s = /\bgzip\b/.test(res.headers['content-encoding'] || '') ? res.pipe(zlib.createGunzip()) : res; let t = '';
  s.setEncoding('utf8'); s.on('data', d => t += d); s.on('end', () => done(t)); if (s !== res) s.on('error', fail);
}
module.exports = { packedText, ASK };
