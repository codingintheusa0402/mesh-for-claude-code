// Tiny, safe markdown → HTML for session summaries / CLAUDE.md (escape first, then format).
function mdToHtml(src) {
  const esc = t => String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const inline = t => esc(t).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<i>$2</i>').replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank">$1</a>')
    // bare URLs are links too (2026-12-08), except inside a link already made; a trailing . , ) etc. stays text
    .split(/(<a [^>]*>.*?<\/a>)/).map((part, i) => i % 2 ? part : part.replace(/(^|[^\w"'=\/])(https?:\/\/[^\s<]*[^\s<.,;:!?)\]'"*])/g, '$1<a href="$2" target="_blank">$2</a>')).join('');
  // lists keep their kind (numbered → <ol>, 2026-12-01); a run of "| a | b |" lines with a |---| line is a table
  const out = [], stack = []; let code = false, buf = [];
  const closeLists = (to = 0) => { while (stack.length > to) out.push(`</${stack.pop()}>`); };
  const cells = l => l.trim().replace(/^\|/, '').replace(/\|\s*$/, '').split(/(?<!\\)\|/).map(c => c.trim().replace(/\\\|/g, '|'));
  const isRow = l => /^\s*\|.*\|\s*$/.test(l), isSep = l => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l);
  const lines = String(src || '').split('\n');
  for (let k = 0; k < lines.length; k++) {
    const raw = lines[k];
    if (/^\s*```/.test(raw)) { if (code) { out.push('<pre>' + esc(buf.join('\n')) + '</pre>'); buf = []; } else closeLists(); code = !code; continue; }
    if (code) { buf.push(raw); continue; }
    if (isRow(raw) && lines[k + 1] !== undefined && isSep(lines[k + 1])) {
      closeLists();
      const al = cells(lines[k + 1]).map(c => /^:-+:$/.test(c) ? 'center' : /-:$/.test(c) ? 'right' : '');
      const td = (tag, c, i) => `<${tag}${al[i] ? ` style="text-align:${al[i]}"` : ''}>${inline(c)}</${tag}>`;
      let h = '<div class="md-tw"><table><thead><tr>' + cells(raw).map((c, i) => td('th', c, i)).join('') + '</tr></thead><tbody>';
      k += 2; for (; k < lines.length && isRow(lines[k]); k++) h += '<tr>' + cells(lines[k]).map((c, i) => td('td', c, i)).join('') + '</tr>';
      k--; out.push(h + '</tbody></table></div>'); continue;
    }
    const h = /^(#{1,4})\s+(.*)/.exec(raw), li = /^(\s*)([-*•]|\d+[.)])\s+(.*)/.exec(raw);
    if (h) { closeLists(); out.push(`<h${h[1].length + 2}>${inline(h[2])}</h${h[1].length + 2}>`); }
    else if (li) {
      const depth = Math.min(4, Math.floor(li[1].length / 2) + 1), tag = /\d/.test(li[2]) ? 'ol' : 'ul';
      closeLists(depth); if (stack.length === depth && stack[depth - 1] !== tag) closeLists(depth - 1);
      while (stack.length < depth) { const t = stack.length === depth - 1 ? tag : 'ul'; out.push(t === 'ol' ? `<ol start="${parseInt(li[2]) || 1}">` : '<ul>'); stack.push(t); }
      out.push('<li>' + inline(li[3]) + '</li>');
    }
    else if (/^\s*(---+|\*\*\*+)\s*$/.test(raw)) { closeLists(); out.push('<hr>'); }
    else if (!raw.trim()) { if (!/^\s*([-*•]|\d+[.)])\s+/.test(lines[k + 1] || '')) closeLists(); }
    else if (stack.length && /^\s{2,}\S/.test(raw) && /<\/li>$/.test(out[out.length - 1])) { out[out.length - 1] = out[out.length - 1].replace(/<\/li>$/, '<br>' + inline(raw.trim()) + '</li>'); }
    else { closeLists(); out.push('<p>' + inline(raw) + '</p>'); }
  }
  if (code) out.push('<pre>' + esc(buf.join('\n')) + '</pre>');
  closeLists(); return out.join('');
}
