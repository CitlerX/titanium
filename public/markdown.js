// Small Markdown renderer. It builds DOM nodes and never parses HTML, so model output cannot inject anything.
export function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

const INLINE = /(`+)(.+?)\1|\*\*(.+?)\*\*|(?<![\w*])\*(?![\s*])(.+?)\*(?!\w)|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;

function inline(text) {
  const out = [];
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    out.push(text.slice(last, m.index));
    if (m[2]) out.push(el('code', {}, m[2]));
    else if (m[3]) out.push(el('strong', {}, ...inline(m[3])));
    else if (m[4]) out.push(el('em', {}, ...inline(m[4])));
    else out.push(el('a', { href: m[6], target: '_blank', rel: 'noopener noreferrer' }, m[5]));
    last = m.index + m[0].length;
  }
  out.push(text.slice(last));
  return out;
}

function codeBlock(code) {
  const copy = el('button', { type: 'button', className: 'small', textContent: 'Copy' });
  copy.onclick = async () => {
    await navigator.clipboard.writeText(code);
    copy.textContent = 'Copied';
    setTimeout(() => { copy.textContent = 'Copy'; }, 1500);
  };
  return el('div', { className: 'code' }, copy, el('pre', { tabIndex: 0 }, el('code', {}, code)));
}

const ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const cells = (row) => row.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());

function list(rows, at) {
  const [, indent, mark] = ITEM.exec(rows[at]);
  const node = el(/\d/.test(mark) ? 'ol' : 'ul');
  if (/\d/.test(mark)) node.start = parseInt(mark, 10);
  while (at < rows.length) {
    const m = ITEM.exec(rows[at]);
    if (!m) { // continuation line of the item above
      node.lastChild.append(' ', ...inline(rows[at++].trim()));
    } else if (m[1].length > indent.length + 1) {
      const [child, next] = list(rows, at);
      node.lastChild.append(child);
      at = next;
    } else if (m[1].length < indent.length) break;
    else {
      node.append(el('li', {}, ...inline(m[3])));
      at++;
    }
  }
  return [node, at];
}

export function markdown(source) {
  const out = document.createDocumentFragment();
  const rows = source.split(/\r\n|[\r\n\u2028\u2029]/);
  let i = 0;
  while (i < rows.length) {
    const row = rows[i];
    const fence = /^\s*(```+(?=[^`]*$)|~~~+)/.exec(row)?.[1];
    if (fence) {
      const code = [];
      while (++i < rows.length && !rows[i].trim().startsWith(fence)) code.push(rows[i]);
      i++;
      out.append(codeBlock(code.join('\n')));
      continue;
    }
    if (!row.trim()) { i++; continue; }
    const heading = /^(#{1,6})\s+(.*)$/.exec(row);
    if (heading) { out.append(el(`h${Math.min(heading[1].length + 2, 6)}`, {}, ...inline(heading[2]))); i++; continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(row)) { out.append(el('hr')); i++; continue; }
    if (row.includes('|') && /^[\s|:-]*-[\s|:-]*$/.test(rows[i + 1] ?? '') && rows[i + 1].includes('|')) {
      const body = el('tbody');
      const table = el('table', {}, el('thead', {}, el('tr', {}, ...cells(row).map((c) => el('th', {}, ...inline(c))))), body);
      for (i += 2; rows[i]?.includes('|'); i++) body.append(el('tr', {}, ...cells(rows[i]).map((c) => el('td', {}, ...inline(c)))));
      out.append(el('div', { className: 'wide' }, table));
      continue;
    }
    const block = [rows[i++]]; // always at least this row, or the loop would never end
    const isList = ITEM.test(row);
    while (i < rows.length && rows[i].trim() && !/^\s*(```[^`]*$|~~~)|^#{1,6}\s/.test(rows[i]) && (isList || !ITEM.test(rows[i]))) block.push(rows[i++]);
    if (isList) for (let at = 0; at < block.length;) { const [node, next] = list(block, at); out.append(node); at = next; }
    else if (row.startsWith('>')) out.append(el('blockquote', {}, ...inline(block.map((r) => r.replace(/^>\s?/, '')).join('\n'))));
    else out.append(el('p', {}, ...inline(block.join('\n'))));
  }
  return out;
}
