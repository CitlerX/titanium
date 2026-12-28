import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, extname, posix } from 'node:path';
import { Worker, parentPort, workerData } from 'node:worker_threads';
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';
import { makePdf, readPdf } from './pdf.js';

// Office files are zip files with XML in them. Both are read and written here, so nothing has to be installed.
export const isDocument = (p) => /\.(doc|xls|ppt|do[ct][xm]|xl[st][xm]|p(pt|ot|ps)[xm]|pdf|ipynb)$/i.test(p);
const ROOM = 100e6; // bytes that one file may unpack to
const MOST = 5e6; // characters of text from one file
const PART = 12_000; // characters the model gets at a time

/* Reading */

function unzip(zip, budget) {
  const damaged = () => new Error('This file is damaged, or is not the kind its name says.');
  if (zip.length > 8 && zip.readUInt32BE(0) === 0xd0cf11e0) throw new Error('This file is protected with a password, or is from Office 2003 or older. Ask the user to save it as a new docx, xlsx or pptx without a password.');
  const end = zip.lastIndexOf('PK\x05\x06', undefined, 'latin1');
  if (end < 0 || end + 22 > zip.length) throw damaged();
  const files = new Map();
  let at = zip.readUInt32LE(end + 16);
  for (let i = zip.readUInt16LE(end + 10); i > 0; i--) {
    if (at + 46 > zip.length || zip.readUInt32LE(at) !== 0x02014b50) throw damaged();
    const [name, extra, comment] = [28, 30, 32].map((o) => zip.readUInt16LE(at + o));
    files.set(zip.toString('utf8', at + 46, at + 46 + name).toLowerCase(), { method: zip.readUInt16LE(at + 10), size: zip.readUInt32LE(at + 20), start: zip.readUInt32LE(at + 42) });
    at += 46 + name + extra + comment;
  }
  // The text of one file in the zip. The sizes that a zip gives itself can be lies, so what comes out is counted.
  return (name) => {
    const file = files.get(name.toLowerCase());
    if (!file) return '';
    if (file.start + 30 > zip.length) throw damaged();
    const from = file.start + 30 + zip.readUInt16LE(file.start + 26) + zip.readUInt16LE(file.start + 28);
    const packed = zip.subarray(from, from + file.size);
    let data = packed;
    if (file.method === 8) {
      try { data = inflateRawSync(packed, { maxOutputLength: Math.max(budget.left, 1) }); } catch (e) {
        throw e.code === 'ERR_BUFFER_TOO_LARGE' ? new Error('This file unpacks to more than can be read safely.') : damaged();
      }
    } else if (file.method !== 0) throw damaged();
    budget.left -= data.length;
    if (budget.left < 0) throw new Error('This file unpacks to more than can be read safely.');
    return new TextDecoder(data[0] === 0xff && data[1] === 0xfe ? 'utf-16le' : 'utf-8').decode(data);
  };
}

const SIGNS = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const plain = (s) => (s.includes('&') ? s.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(\w{1,5}));/gi, (all, hex, dec, name) => {
  const code = hex ? parseInt(hex, 16) : Number(dec);
  return name ? SIGNS[name] ?? all : code <= 0x10ffff ? String.fromCodePoint(code) : all;
}) : s);
const short = (name) => name.slice(name.indexOf(':') + 1);

// Goes through XML from start to end: { open: name }, { close: name } and { text }. Names are without the part before the colon.
function* walkXml(xml) {
  const tag = /<(\/?)([^\s/>]+)((?:[^>"']|"[^"]*"|'[^']*')*)>/y;
  for (let i = 0; i < xml.length;) {
    const from = xml.indexOf('<', i);
    if (from !== i) yield { text: plain(xml.slice(i, from < 0 ? undefined : from)) };
    if (from < 0) return;
    const until = (sign) => { const to = xml.indexOf(sign, from); return to < 0 ? xml.length : to + sign.length; };
    if (xml.startsWith('<!--', from)) i = until('-->');
    else if (xml.startsWith('<![CDATA[', from)) { i = until(']]>'); yield { text: xml.slice(from + 9, i - 3) }; } else if (xml[from + 1] === '?') i = until('?>');
    else if (xml[from + 1] === '!') i = until('>');
    else {
      tag.lastIndex = from;
      const found = tag.exec(xml);
      if (!found) throw new Error('This file is damaged.');
      i = tag.lastIndex;
      const name = short(found[2]);
      if (found[1]) { yield { close: name }; continue; }
      const rest = found[3];
      // Read only when asked for, since most tags have none of interest. `r:id` and `id` can both be there, so the full name counts first.
      yield { open: name, get: (key) => {
        const all = [...rest.matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)];
        const hit = all.find((a) => a[1] === key) ?? all.find((a) => short(a[1]) === key);
        return hit && plain(hit[2] ?? hit[3]);
      } };
      if (rest.endsWith('/')) yield { close: name };
    }
  }
}

// Which files belong to a part of the package: { id: { type, to } }.
function links(read, part) {
  const found = new Map();
  for (const x of walkXml(read(posix.join(posix.dirname(part), '_rels', `${posix.basename(part)}.rels`)))) {
    if (x.open === 'Relationship' && x.get('TargetMode') !== 'External') found.set(x.get('Id'), { type: x.get('Type').split('/').pop(), to: posix.join('/', posix.dirname(part), x.get('Target').startsWith('/') ? posix.relative(posix.join('/', posix.dirname(part)), x.get('Target')) : x.get('Target')).slice(1) });
  }
  return found;
}
const linked = (read, part, type) => [...links(read, part).values()].find((l) => l.type === type)?.to;
function mainPart(read) {
  const main = linked(read, '', 'officeDocument');
  if (!main) throw new Error('This file is damaged, or is not the kind its name says.');
  return main;
}

// The paragraphs and tables of Word and PowerPoint. `mark` gives what goes before a paragraph with a style or a list.
function flowText(xml, mark = () => '') {
  let out = '';
  const cells = []; // the tables we are in, for tables inside tables
  let reading = 0;
  let skip = 0;
  for (const x of walkXml(xml)) {
    // The same text for old programs, places of tabs, and page numbers.
    if (x.open === 'Fallback' || x.open === 'tabs' || x.open === 'fld') skip++;
    if (x.close === 'Fallback' || x.close === 'tabs' || x.close === 'fld') skip--;
    if (skip) continue;
    if (x.text !== undefined) { if (reading) out += cells.length ? x.text.replace(/\s+/g, ' ') : x.text; } else if (x.open) {
      if (x.open === 't') reading++;
      else if (x.open === 'tab') out += cells.length ? ' ' : '\t';
      else if (x.open === 'br' || x.open === 'cr') out += cells.length ? ' ' : '\n';
      else if (x.open === 'noBreakHyphen') out += '-';
      else if (x.open === 'tbl') cells.push(0);
      else if (x.open === 'tc') { if (cells[cells.length - 1]++) out += '\t'; } else if (x.open === 'tr') cells[cells.length - 1] = 0;
      else out += mark(x);
    } else if (x.close === 't') reading--;
    else if (x.close === 'p') out += cells.length ? ' ' : '\n';
    else if (x.close === 'tr') out += cells.length > 1 ? ' ' : '\n';
    else if (x.close === 'tbl') cells.pop();
  }
  return out.replace(/ +(?=[\t\n]|$)/g, '');
}

function readWord(read) {
  const main = mainPart(read);
  // Styles have other ids in other languages, but the names inside stay in English.
  const levels = new Map();
  let style;
  for (const x of walkXml(read(linked(read, main, 'styles') ?? ''))) {
    if (x.open === 'style') style = x.get('styleId');
    const level = x.open === 'name' && /^(?:heading ([1-6])|(title))$/i.exec(x.get('val') ?? '');
    if (level) levels.set(style, Number(level[1] ?? 1));
  }
  const mark = (x) => (x.open === 'pStyle' && levels.has(x.get('val')) ? `${'#'.repeat(levels.get(x.get('val')))} ` : x.open === 'ilvl' ? `${'  '.repeat(Math.min(Number(x.get('val')) || 0, 8))}- ` : '');
  const notes = ['footnotes', 'endnotes', 'comments'].map((type) => [type, flowText(read(linked(read, main, type) ?? '')).trim()]).filter(([, t]) => t);
  return [flowText(read(main), mark).trim() || '(the document is empty)', ...notes.map(([type, t]) => `${type[0].toUpperCase()}${type.slice(1)}:\n${t}`)].join('\n\n');
}

function readSlides(read) {
  const main = mainPart(read);
  const all = links(read, main);
  const slides = [];
  for (const x of walkXml(read(main))) if (x.open === 'sldId' && all.has(x.get('r:id'))) slides.push(all.get(x.get('r:id')).to);
  return slides.map((slide, i) => {
    const notes = linked(read, slide, 'notesSlide');
    const said = notes ? flowText(read(notes)).trim() : '';
    return `Slide ${i + 1}\n${flowText(read(slide)).trim() || '(no text on this slide)'}${said ? `\nNotes: ${said}` : ''}`;
  }).join('\n\n') || '(there are no slides)';
}

const two = (n) => String(n).padStart(2, '0');
// Excel keeps a date as the number of days since the start of 1900 or 1904; only the way it is shown makes it a date.
function asDate(days, kind, since1904) {
  const seconds = Math.round(days * 86_400);
  const clock = (s) => `${two(Math.floor(s / 3600))}:${two(Math.floor(s / 60) % 60)}${s % 60 ? `:${two(s % 60)}` : ''}`;
  if (kind === 'length') return clock(seconds);
  const date = new Date(Date.UTC(1899, 11, 30) + (days + (since1904 ? 1462 : days < 60 ? 1 : 0)) * 86_400_000);
  if (Number.isNaN(date.getTime())) return String(days);
  return [days >= 1 && date.toISOString().slice(0, 10), seconds % 86_400 && clock(seconds % 86_400)].filter(Boolean).join(' ') || '00:00';
}
function dateStyles(xml) {
  const codes = new Map([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 47].map((id) => [id, 'date']).concat([[46, 'length']]));
  const styles = [];
  let inside = false;
  for (const x of walkXml(xml)) {
    if (x.open === 'numFmt') {
      const code = (x.get('formatCode') ?? '').replace(/"[^"]*"|\\./g, '');
      codes.set(Number(x.get('numFmtId')), /\[[hms]+\]/i.test(code) ? 'length' : /[ymdhs]/i.test(code.replace(/\[[^\]]*\]/g, '')) ? 'date' : undefined);
    }
    if (x.open === 'cellXfs') inside = true;
    if (x.close === 'cellXfs') inside = false;
    if (inside && x.open === 'xf') styles.push(codes.get(Number(x.get('numFmtId'))));
  }
  return styles;
}

function readSheets(read) {
  const main = mainPart(read);
  const all = links(read, main);
  const file = (type) => read([...all.values()].find((l) => l.type === type)?.to ?? '');
  const shared = [];
  let reading = false;
  let phonetic = false;
  for (const x of walkXml(file('sharedStrings'))) {
    if (x.open === 'si') shared.push('');
    if (x.open === 'rPh' || x.close === 'rPh') phonetic = !!x.open;
    if (x.open === 't' || x.close === 't') reading = !!x.open;
    if (x.text !== undefined && reading && !phonetic && shared.length) shared[shared.length - 1] += x.text;
  }
  const dates = dateStyles(file('styles'));
  const sheets = [];
  let since1904 = false;
  for (const x of walkXml(read(main))) {
    if (x.open === 'workbookPr') since1904 = /^(1|true)$/.test(x.get('date1904') ?? '');
    if (x.open === 'sheet' && all.has(x.get('r:id'))) sheets.push({ name: x.get('name'), hidden: (x.get('state') ?? 'visible') !== 'visible', to: all.get(x.get('r:id')).to });
  }
  let out = '';
  for (const sheet of sheets) {
    out += `${out && '\n'}Sheet: ${sheet.name}${sheet.hidden ? ' (hidden)' : ''}\n`;
    let last = 0; // the row before this one
    let row = 0;
    let column = 0;
    let line = '';
    let cell;
    let part;
    for (const x of walkXml(read(sheet.to))) {
      if (x.text !== undefined) { if (cell && part) cell[part] += x.text; continue; }
      if (x.open === 'row') { row = Number(x.get('r')) || row + 1; column = 0; line = ''; }
      if (x.open === 'c') {
        const place = /^[A-Z]{1,3}(?=\d)/.exec(x.get('r') ?? '')?.[0];
        cell = { at: place ? [...place].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) : column + 1, type: x.get('t'), style: dates[Number(x.get('s') ?? 0)], v: '', f: '', t: '' };
      }
      if (x.open === 'v' || x.open === 'f' || x.open === 't') part = x.open;
      if (x.close === 'v' || x.close === 'f' || x.close === 't') part = null;
      if (x.close === 'c' && cell) {
        const { type, style, v, f } = cell;
        const value = type === 's' ? shared[Number(v)] ?? '' : type === 'inlineStr' ? cell.t : type === 'b' ? (v === '1' ? 'TRUE' : 'FALSE')
          : v === '' ? (f && `=${f.replace(/_xlfn\.(_xlws\.)?/g, '')}`) : style && !type?.match(/str|e/) && Number.isFinite(Number(v)) ? asDate(Number(v), style, since1904) : v;
        if (value !== '') {
          line += '\t'.repeat(Math.max(cell.at - Math.max(column, 1), 0)) + value.replace(/\s*[\t\r\n]+\s*/g, ' ');
          column = cell.at;
        }
        cell = null;
      }
      if (x.close === 'row' && line) {
        if (row > last + 1) out += row === last + 2 ? `(row ${row - 1} is empty)\n` : `(rows ${last + 1} to ${row - 1} are empty)\n`;
        out += `${line}\n`;
        last = row;
      }
      if (out.length + line.length > MOST) return `${out}${line}\n(The rest of this file is too much to read.)`;
    }
    if (!last) out += '(the sheet is empty)\n';
  }
  return out;
}

function readNotebook(json) {
  let book;
  try { book = JSON.parse(json); } catch { throw new Error('This notebook is damaged.'); }
  if (!Array.isArray(book?.cells)) throw new Error('This notebook is too old or damaged. Try read_file on a copy that ends in .json.');
  const joined = (v) => [v ?? ''].flat().join('');
  return book.cells.map((c, i) => {
    const results = (Array.isArray(c.outputs) ? c.outputs : []).map((o) => (o.ename ? `${o.ename}: ${o.evalue}` : joined(o.text ?? o.data?.['text/plain'])).trim()).filter(Boolean);
    return `Cell ${i + 1} (${c.cell_type})\n${joined(c.source)}${results.length ? `\nResult:\n${results.join('\n')}` : ''}`;
  }).join('\n\n') || '(the notebook is empty)';
}

export function documentText(bytes, kind, room = ROOM) {
  const budget = { left: room };
  if (kind === '.pdf') return readPdf(bytes, budget);
  if (kind === '.ipynb') return readNotebook(bytes.toString('utf8'));
  const read = unzip(bytes, budget);
  return (/^\.do/.test(kind) ? readWord : /^\.xl/.test(kind) ? readSheets : readSlides)(read);
}

// A file from a stranger can be made to take minutes, so it is read beside the server, where it can be stopped.
function readBeside(file, signal) {
  signal.throwIfAborted();
  return new Promise((done, fail) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { titaniumDocument: file }, resourceLimits: { maxOldGenerationSizeMb: 1024 } });
    const stop = () => { worker.terminate(); fail(signal.reason); };
    const timer = setTimeout(() => { worker.terminate(); fail(new Error('Reading this file took too long.')); }, 30_000);
    signal.addEventListener('abort', stop);
    worker.on('message', ({ text, error }) => (error ? fail(new Error(error)) : done(text)));
    worker.on('error', (e) => fail(e.code === 'ERR_WORKER_OUT_OF_MEMORY' ? new Error('This file is too big to read.') : e));
    worker.on('exit', () => { clearTimeout(timer); signal.removeEventListener('abort', stop); fail(new Error('This file could not be read.')); });
  });
}
if (workerData?.titaniumDocument) {
  const file = workerData.titaniumDocument;
  try { parentPort.postMessage({ text: documentText(await readFile(file), extname(file).toLowerCase()) }); } catch (e) {
    parentPort.postMessage({ error: e instanceof RangeError || e instanceof TypeError ? 'This file is damaged.' : e.message });
  }
}

/* Making */

function zip(files) {
  const parts = [];
  const list = [];
  let at = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content);
    const packed = deflateRawSync(data);
    // Version 2.0, names in UTF-8, packed, and 1 January 1980, which is where zip dates start.
    const about = Buffer.alloc(26);
    [[20, 0], [0x800, 2], [8, 4], [0, 6], [0x21, 8]].forEach(([v, o]) => about.writeUInt16LE(v, o));
    [[crc32(data), 10], [packed.length, 14], [data.length, 18]].forEach(([v, o]) => about.writeUInt32LE(v, o));
    about.writeUInt16LE(Buffer.byteLength(name), 22);
    const entry = Buffer.alloc(46);
    entry.write('PK\x01\x02', 'latin1');
    entry.writeUInt16LE(20, 4);
    about.copy(entry, 6);
    entry.writeUInt32LE(at, 42);
    list.push(entry, Buffer.from(name));
    parts.push(Buffer.from('PK\x03\x04', 'latin1'), about, Buffer.from(name), packed);
    at += 30 + Buffer.byteLength(name) + packed.length;
  }
  const index = Buffer.concat(list);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 'latin1');
  end.writeUInt16LE(list.length / 2, 8);
  end.writeUInt16LE(list.length / 2, 10);
  end.writeUInt32LE(index.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, index, end]);
}

// Text for inside XML. Signs that XML cannot hold at all are left out, or the whole file would not open.
const safe = (s) => String(s).toWellFormed().replace(/[\0-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const relations = (list) => `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${list.map(([type, to], i) => `<Relationship Id="rId${i + 1}" Type="${REL}/${type}" Target="${to}"/>`).join('')}</Relationships>`;
const contents = (types) => `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${Object.entries(types).map(([name, type]) => `<Override PartName="/${name}" ContentType="application/vnd.openxmlformats-officedocument.${type}+xml"/>`).join('')}</Types>`;

// **bold**, *italics*, `code` and links in one piece of text, as a list of { text, bold, italic, code }.
function inline(text, look = {}) {
  const runs = [];
  const add = (t, more) => { if (t) runs.push({ text: t, ...look, ...more }); };
  const marks = /\\([\\`*_{}[\]()#+\-.!|~<>])|`([^`]+)`|!?\[([^\]\n]+)\]\(([^)\s]+)\)|(\*{1,3})(?=\S)(.+?)(?<=\S)\5(?!\*)|(?<![\p{L}\p{N}_])(_{1,3})(?=\S)(.+?)(?<=\S)\7(?![\p{L}\p{N}_])/gsu;
  let from = 0;
  for (const m of text.matchAll(marks)) {
    add(text.slice(from, m.index));
    from = m.index + m[0].length;
    if (m[1]) add(m[1]);
    else if (m[2]) add(m[2], { code: true });
    else if (m[3]) { runs.push(...inline(m[3], look)); if (m[3] !== m[4]) add(` (${m[4]})`); } else {
      const size = (m[5] ?? m[7]).length;
      runs.push(...inline(m[6] ?? m[8], { ...look, ...(size > 1 && { bold: true }), ...(size !== 2 && { italic: true }) }));
    }
  }
  add(text.slice(from));
  return runs;
}

// Markdown as a list of blocks: heading, text, quote, code, item, table and line.
export function parseMarkdown(source) {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  const levels = []; // the lists we are in: { indent, ordered, n, list }
  let lists = 0;
  let open = null; // a paragraph or list item that the next line can go on with
  const rich = (s) => inline(s.replace(/<br\s*\/?>/gi, '\n'));
  const close = () => { if (open) open.runs = rich(open.source); open = null; };
  const block = (b) => { close(); blocks.push(b); if (b.source !== undefined) open = b; if (b.kind !== 'item') levels.length = 0; };
  const divider = (s = '') => s.includes('|') && /^\s*\|?(\s*:?-+:?\s*\|)*(\s*:?-+:?\s*)?$/.test(s);
  const cells = (s) => s.trim().replace(/^\||(?<!\\)\|$/g, '').split(/(?<!\\)\|/).map((c) => rich(c.trim().replaceAll('\\|', '|')));
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m;
    if (!line.trim()) { close(); continue; }
    if ((m = /^\s*(```+|~~~+)/.exec(line))) {
      const from = i + 1;
      while (++i < lines.length && !lines[i].trim().startsWith(m[1]));
      block({ kind: 'code', runs: [{ text: lines.slice(from, i).join('\n'), code: true }] });
    } else if ((m = /^ {0,3}(#{1,6})\s+(.*)$/.exec(line))) block({ kind: 'heading', level: m[1].length, runs: rich(m[2].trim().replace(/\s#+$/, '')) });
    else if (/^\s*([-*_])\s*(?:\1\s*){2,}$/.test(line)) block({ kind: 'line' });
    else if (line.includes('|') && divider(lines[i + 1])) {
      const rows = [cells(line)];
      for (i += 2; i < lines.length && lines[i].includes('|'); i++) rows.push(cells(lines[i]));
      i--;
      const width = Math.max(...rows.map((r) => r.length));
      block({ kind: 'table', rows: rows.map((r) => [...r, ...Array(width - r.length).fill([])]) });
    } else if ((m = /^(\s*)(?:[-*+•]|(\d{1,9})[.)])\s+(\S.*)$/.exec(line))) {
      const indent = m[1].replaceAll('\t', '    ').length;
      const ordered = m[2] !== undefined;
      while (levels.length && levels.at(-1).indent > indent) levels.pop();
      let now = levels.at(-1);
      if (now && indent > now.indent + 1) now = null; else if (now && now.ordered !== ordered) { levels.pop(); now = null; }
      if (now) now.n++; else { now = { indent, ordered, n: ordered ? Number(m[2]) : 1, list: ++lists }; levels.push(now); }
      block({ kind: 'item', depth: Math.min(levels.length - 1, 8), ordered, n: now.n, list: now.list, source: m[3] });
    } else if ((m = /^\s*>\s?(.*)$/.exec(line))) {
      if (open?.kind === 'quote') open.source += `\n${m[1]}`; else block({ kind: 'quote', source: m[1] });
    } else if (open) open.source += open.kind === 'item' ? ` ${line.trim()}` : `\n${line.trim()}`; // people and models break lines where they want them
    else if (levels.length && /^\s{2,}/.test(line)) { // a second paragraph in a list item
      blocks.push(open = { kind: 'text', source: line.trim() });
    } else block({ kind: 'text', source: line.trim() });
  }
  close();
  return blocks;
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const wordRuns = (runs, bold) => runs.map((r) => `<w:r><w:rPr>${r.code ? '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/>' : ''}${r.bold || bold ? '<w:b/>' : ''}${r.italic ? '<w:i/>' : ''}</w:rPr>${r.text.split(/(\n|\t)/).filter(Boolean).map((t) => (t === '\n' ? '<w:br/>' : t === '\t' ? '<w:tab/>' : `<w:t xml:space="preserve">${safe(t)}</w:t>`)).join('')}</w:r>`).join('');

function makeWord(blocks) {
  const starts = new Map(); // list -> its number format and first number
  const body = blocks.map((b) => {
    const paragraph = (about) => `<w:p><w:pPr>${about}</w:pPr>${wordRuns(b.runs)}</w:p>`;
    if (b.kind === 'heading') return paragraph(`<w:pStyle w:val="Heading${b.level}"/>`);
    if (b.kind === 'quote') return paragraph('<w:pStyle w:val="Quote"/>');
    if (b.kind === 'code') return paragraph('<w:pStyle w:val="Code"/>');
    if (b.kind === 'line') return '<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="999999"/></w:pBdr></w:pPr></w:p>';
    if (b.kind === 'item') {
      if (!starts.has(b.list)) starts.set(b.list, { ordered: b.ordered, depth: b.depth, n: b.n });
      return paragraph(`<w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="${b.depth}"/><w:numId w:val="${b.list}"/></w:numPr>`);
    }
    if (b.kind === 'table') {
      const width = Math.floor(9026 / b.rows[0].length);
      // Two tables without a paragraph between them would become one.
      return `<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/><w:tblBorders>${['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map((s) => `<w:${s} w:val="single" w:sz="4" w:space="0" w:color="999999"/>`).join('')}</w:tblBorders></w:tblPr><w:tblGrid>${b.rows[0].map(() => `<w:gridCol w:w="${width}"/>`).join('')}</w:tblGrid>${b.rows.map((row, i) => `<w:tr>${i ? '' : '<w:trPr><w:tblHeader/></w:trPr>'}${row.map((runs) => `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/></w:tcPr><w:p><w:pPr><w:spacing w:before="40" w:after="40"/></w:pPr>${wordRuns(runs, !i)}</w:p></w:tc>`).join('')}</w:tr>`).join('')}</w:tbl><w:p/>`;
    }
    return paragraph('');
  }).join('');
  const levels = (format, sign) => Array.from({ length: 9 }, (_, i) => `<w:lvl w:ilvl="${i}"><w:start w:val="1"/><w:numFmt w:val="${format}"/><w:lvlText w:val="${sign(i)}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${720 + 360 * i}" w:hanging="360"/></w:pPr></w:lvl>`).join('');
  const style = (id, name, paragraph, run, base = '<w:basedOn w:val="Normal"/>') => `<w:style w:type="paragraph"${id === 'Normal' ? ' w:default="1"' : ''} w:styleId="${id}"><w:name w:val="${name}"/>${base}<w:qFormat/><w:pPr>${paragraph}</w:pPr><w:rPr>${run}</w:rPr></w:style>`;
  return zip({
    '[Content_Types].xml': contents({ 'word/document.xml': 'wordprocessingml.document.main', 'word/styles.xml': 'wordprocessingml.styles', 'word/numbering.xml': 'wordprocessingml.numbering' }),
    '_rels/.rels': relations([['officeDocument', 'word/document.xml']]),
    'word/_rels/document.xml.rels': relations([['styles', 'styles.xml'], ['numbering', 'numbering.xml']]),
    'word/document.xml': `${XML}<w:document ${W}><w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>`,
    'word/styles.xml': `${XML}<w:styles ${W}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Calibri" w:cs="Calibri"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="259" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>${style('Normal', 'Normal', '', '', '')}${[36, 28, 24, 22, 22, 22].map((size, i) => style(`Heading${i + 1}`, `heading ${i + 1}`, `<w:keepNext/><w:spacing w:before="${i ? 200 : 320}" w:after="80"/><w:outlineLvl w:val="${i}"/>`, `<w:b/><w:sz w:val="${size}"/><w:szCs w:val="${size}"/>`)).join('')}${style('ListParagraph', 'List Paragraph', '<w:spacing w:after="60"/><w:ind w:left="720"/>', '')}${style('Quote', 'Quote', '<w:ind w:left="567" w:right="567"/>', '<w:i/>')}${style('Code', 'Code', '<w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/><w:spacing w:line="240" w:lineRule="auto"/>', '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/><w:sz w:val="19"/>')}</w:styles>`,
    'word/numbering.xml': `${XML}<w:numbering ${W}><w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/>${levels('bullet', (i) => '•–'[i % 2])}</w:abstractNum><w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="hybridMultilevel"/>${levels('decimal', (i) => `%${i + 1}.`)}</w:abstractNum>${[...starts].map(([list, s]) => `<w:num w:numId="${list}"><w:abstractNumId w:val="${s.ordered ? 1 : 0}"/>${s.ordered ? `<w:lvlOverride w:ilvl="${s.depth}"><w:startOverride w:val="${s.n}"/></w:lvlOverride>` : ''}</w:num>`).join('')}</w:numbering>`,
  });
}

const letters = (n) => (n > 0 ? letters(Math.floor((n - 1) / 26)) + String.fromCharCode(65 + (n - 1) % 26) : '');
// Newer functions have another name inside the file than on the screen.
const NEWER = /(?<![\w.])(CONCAT|DAYS|IFNA|IFS|MAXIFS|MINIFS|STDEV\.[PS]|SWITCH|TEXTJOIN|VAR\.[PS]|XLOOKUP|XMATCH)(?=\()/gi;
function formula(cell, where) {
  const parts = cell.slice(1).split(/("[^"]*")/); // every second part is text in quotes
  // These fetch from the web, start programs or read other files as soon as someone opens the sheet.
  if (parts.some((p, i) => i % 2 === 0 && /[|[]|\b(WEBSERVICE|CALL|REGISTER(\.ID)?|EXEC)\s*\(/i.test(p))) throw new Error(`The formula in ${where} reaches outside the workbook, which is not allowed here.`);
  return parts.map((p, i) => (i % 2 ? p : p.replace(NEWER, (name) => `_xlfn.${name.toUpperCase()}`))).join('');
}

function makeExcel(given) {
  let sheets = given;
  if (typeof given === 'string') try { sheets = JSON.parse(given); } catch { /* the check below tells */ }
  if (!Array.isArray(sheets) || !sheets.length || !sheets.every((s) => Array.isArray(s?.rows) && s.rows.every(Array.isArray))) throw new Error('Give sheets as a list, such as [{"name": "Sheet1", "rows": [["Item", "Price"], ["Tea", 25]]}].');
  const names = sheets.map((s, i) => String(s.name ?? `Sheet${i + 1}`));
  for (const n of names) if (!n.trim() || n.length > 31 || /[[\]:*?/\\]|^'|'$/.test(n)) throw new Error(`The sheet name "${n}" cannot be used. Take 1 to 31 characters without [ ] : * ? / \\.`);
  if (new Set(names.map((n) => n.toLowerCase())).size < names.length) throw new Error('Two sheets have the same name.');
  const pages = sheets.map(({ rows }, s) => {
    const sizes = [];
    const body = rows.map((row, r) => `<row r="${r + 1}">${row.map((cell, c) => {
      const where = `${letters(c + 1)}${r + 1}`;
      if (cell === null || cell === undefined || cell === '') return '';
      if (typeof cell === 'object') throw new Error(`Cell ${where} in ${names[s]} must be a text, a number, true, false or null.`);
      if (String(cell).length > 32_767) throw new Error(`The text in cell ${where} in ${names[s]} is too long for Excel.`);
      if (typeof cell === 'string' && /^=./s.test(cell)) return `<c r="${where}"><f>${safe(formula(cell, where))}</f></c>`;
      sizes[c] = Math.max(sizes[c] ?? 0, Math.min(String(cell).length, 60));
      if (typeof cell === 'number') return `<c r="${where}"><v>${cell}</v></c>`;
      if (typeof cell === 'boolean') return `<c r="${where}" t="b"><v>${cell ? 1 : 0}</v></c>`;
      return `<c r="${where}" t="inlineStr"><is><t xml:space="preserve">${safe(cell)}</t></is></c>`;
    }).join('')}</row>`).join('');
    if (rows.length > 1_048_576 || rows.some((r) => r.length > 16_384)) throw new Error('That is more than fits in one sheet.');
    const columns = Array.from(sizes, (n, i) => (n ? `<col min="${i + 1}" max="${i + 1}" width="${Math.max(n + 2, 10)}" customWidth="1"/>` : '')).join('');
    return `${XML}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${columns && `<cols>${columns}</cols>`}<sheetData>${body}</sheetData></worksheet>`;
  });
  return zip({
    '[Content_Types].xml': contents({ 'xl/workbook.xml': 'spreadsheetml.sheet.main', 'xl/styles.xml': 'spreadsheetml.styles', ...Object.fromEntries(pages.map((_, i) => [`xl/worksheets/sheet${i + 1}.xml`, 'spreadsheetml.worksheet'])) }),
    '_rels/.rels': relations([['officeDocument', 'xl/workbook.xml']]),
    'xl/_rels/workbook.xml.rels': relations([...pages.map((_, i) => ['worksheet', `worksheets/sheet${i + 1}.xml`]), ['styles', 'styles.xml']]),
    // The results of formulas are not in the file, so Excel must work them out when it opens.
    'xl/workbook.xml': `${XML}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${REL}"><sheets>${names.map((n, i) => `<sheet name="${safe(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets><calcPr calcId="191029" fullCalcOnLoad="1"/></workbook>`,
    'xl/styles.xml': `${XML}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`,
    ...Object.fromEntries(pages.map((p, i) => [`xl/worksheets/sheet${i + 1}.xml`, p])),
  });
}

// Each heading of level 1 or 2, and each ---, starts a slide.
function toSlides(blocks) {
  const slides = [];
  for (const b of blocks) {
    const bare = slides.length && !slides.at(-1).title && !slides.at(-1).body.length;
    if (b.kind === 'heading' && (b.level < 3 || bare)) { if (!bare) slides.push({ body: [] }); slides.at(-1).title = b.runs; continue; }
    if (b.kind === 'line') { slides.push({ body: [] }); continue; }
    if (!slides.length) slides.push({ body: [] });
    if (b.kind === 'table') for (const row of b.rows) slides.at(-1).body.push({ kind: 'text', runs: row.flatMap((r, i) => [...(i ? [{ text: ' | ' }] : []), ...r]) });
    else slides.at(-1).body.push(b.kind === 'heading' ? { ...b, runs: b.runs.map((r) => ({ ...r, bold: true })) } : b);
  }
  // What does not fit goes on on a new slide with the same title.
  return slides.filter((s) => s.title || s.body.length).flatMap((slide) => {
    const parts = [{ title: slide.title, body: [] }];
    let used = 0;
    for (const b of slide.body) {
      const lines = b.runs.map((r) => r.text).join('').split('\n').reduce((n, l) => n + Math.max(1, Math.ceil(l.length / 68)), 0);
      if (used && used + lines > 11) { parts.push({ title: slide.title, body: [] }); used = 0; }
      parts.at(-1).body.push(b);
      used += lines;
    }
    return parts;
  });
}

const SPACES = `xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="${REL}" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"`;
const EMPTY = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';
const box = (id, name, place, area, paragraphs, body = '<a:bodyPr/>') => `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph ${place}/></p:nvPr></p:nvSpPr><p:spPr>${area ? `<a:xfrm><a:off x="${area[0]}" y="${area[1]}"/><a:ext cx="${area[2]}" cy="${area[3]}"/></a:xfrm>` : ''}</p:spPr><p:txBody>${body}<a:lstStyle/>${paragraphs || '<a:p/>'}</p:txBody></p:sp>`;
const slideRuns = (runs) => runs.map((r) => r.text.split('\n').map((t) => t && `<a:r><a:rPr lang="en-US"${r.bold ? ' b="1"' : ''}${r.italic ? ' i="1"' : ''}>${r.code ? '<a:latin typeface="Consolas"/>' : ''}</a:rPr><a:t>${safe(t)}</a:t></a:r>`).join('<a:br/>')).join('');

function makeSlides(blocks) {
  const slides = toSlides(blocks);
  if (!slides.length) throw new Error('There is nothing to put on a slide. Start each slide with # and its title, and write the points below it with -.');
  const isTitle = (s, i) => i === 0 && s.title && s.body.every((b) => b.kind === 'text') && slides.length > 1;
  const pages = slides.map((s, i) => {
    const first = new Map(); // where a numbered list starts on this slide
    const body = s.body.map((b) => {
      if (b.kind !== 'item') return `<a:p><a:pPr${isTitle(s, i) ? '' : ' marL="0" indent="0"'}><a:buNone/></a:pPr>${slideRuns(b.runs)}</a:p>`;
      if (!first.has(b.list)) first.set(b.list, b.n);
      return `<a:p><a:pPr lvl="${b.depth}">${b.ordered ? `<a:buFont typeface="+mj-lt"/><a:buAutoNum type="arabicPeriod"${first.get(b.list) > 1 ? ` startAt="${Math.min(first.get(b.list), 32_767)}"` : ''}/>` : ''}</a:pPr>${slideRuns(b.runs)}</a:p>`;
    }).join('');
    const title = `<a:p>${slideRuns(s.title ?? [])}</a:p>`;
    return `${XML}<p:sld ${SPACES}><p:cSld><p:spTree>${EMPTY}${isTitle(s, i) ? box(2, 'Title', 'type="ctrTitle"', null, title) + (body && box(3, 'Subtitle', 'type="subTitle" idx="1"', null, body)) : box(2, 'Title', 'type="title"', null, title) + (body && box(3, 'Content', 'idx="1"', null, body, '<a:bodyPr><a:normAutofit/></a:bodyPr>'))}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`;
  });
  const [top, main] = [[838_200, 365_125, 10_515_600, 1_143_000], [838_200, 1_600_200, 10_515_600, 4_754_880]];
  const layout = (type, name, boxes) => `${XML}<p:sldLayout ${SPACES} type="${type}" preserve="1"><p:cSld name="${name}"><p:spTree>${EMPTY}${boxes}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`;
  const letter = (size) => `<a:defRPr sz="${size}" kern="1200"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mn-lt"/><a:ea typeface="+mn-ea"/><a:cs typeface="+mn-cs"/></a:defRPr>`;
  const levels = (sizes, bullets) => sizes.map((size, i) => `<a:lvl${i + 1}pPr marL="${bullets ? 285_750 + 400_050 * i : 457_200 * i}"${bullets ? ' indent="-285750"' : ''} algn="l" defTabSz="914400" rtl="0" eaLnBrk="1" latinLnBrk="0" hangingPunct="1">${bullets ? '<a:spcBef><a:spcPts val="800"/></a:spcBef><a:buFont typeface="Arial"/><a:buChar char="•"/>' : ''}${letter(size)}</a:lvl${i + 1}pPr>`).join('');
  const fill = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>';
  const font = (kind) => `<a:${kind}><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:${kind}>`;
  return zip({
    '[Content_Types].xml': contents({ 'ppt/presentation.xml': 'presentationml.presentation.main', 'ppt/slideMasters/slideMaster1.xml': 'presentationml.slideMaster', 'ppt/slideLayouts/slideLayout1.xml': 'presentationml.slideLayout', 'ppt/slideLayouts/slideLayout2.xml': 'presentationml.slideLayout', 'ppt/theme/theme1.xml': 'theme', ...Object.fromEntries(pages.map((_, i) => [`ppt/slides/slide${i + 1}.xml`, 'presentationml.slide'])) }),
    '_rels/.rels': relations([['officeDocument', 'ppt/presentation.xml']]),
    'ppt/presentation.xml': `${XML}<p:presentation ${SPACES}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>${pages.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 3}"/>`).join('')}</p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': relations([['slideMaster', 'slideMasters/slideMaster1.xml'], ['theme', 'theme/theme1.xml'], ...pages.map((_, i) => ['slide', `slides/slide${i + 1}.xml`])]),
    'ppt/slideMasters/slideMaster1.xml': `${XML}<p:sldMaster ${SPACES}><p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg><p:spTree>${EMPTY}${box(2, 'Title', 'type="title"', top, '', '<a:bodyPr anchor="ctr"><a:normAutofit/></a:bodyPr>')}${box(3, 'Text', 'type="body" idx="1"', main, '', '<a:bodyPr><a:normAutofit/></a:bodyPr>')}</p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/><p:sldLayoutId id="2147483650" r:id="rId2"/></p:sldLayoutIdLst><p:txStyles><p:titleStyle>${levels([3600])}</p:titleStyle><p:bodyStyle>${levels([2400, 2000, 1800, 1600, 1600, 1600, 1600, 1600, 1600], true)}</p:bodyStyle><p:otherStyle>${levels(Array(9).fill(1800))}</p:otherStyle></p:txStyles></p:sldMaster>`,
    'ppt/slideMasters/_rels/slideMaster1.xml.rels': relations([['slideLayout', '../slideLayouts/slideLayout1.xml'], ['slideLayout', '../slideLayouts/slideLayout2.xml'], ['theme', '../theme/theme1.xml']]),
    'ppt/slideLayouts/slideLayout1.xml': layout('title', 'Title Slide', box(2, 'Title', 'type="ctrTitle"', [1_524_000, 1_600_000, 9_144_000, 1_900_000], '', '<a:bodyPr anchor="b"><a:normAutofit/></a:bodyPr>') + box(3, 'Subtitle', 'type="subTitle" idx="1"', [1_524_000, 3_650_000, 9_144_000, 1_600_000], '')),
    'ppt/slideLayouts/slideLayout2.xml': layout('obj', 'Title and Content', box(2, 'Title', 'type="title"', null, '') + box(3, 'Content', 'idx="1"', null, '')),
    'ppt/theme/theme1.xml': `${XML}<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Titanium"><a:themeElements><a:clrScheme name="Titanium"><a:dk1><a:srgbClr val="1F1F1F"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>${Object.entries({ dk2: '44546A', lt2: 'E7E6E6', accent1: '4472C4', accent2: 'ED7D31', accent3: 'A5A5A5', accent4: 'FFC000', accent5: '5B9BD5', accent6: '70AD47', hlink: '0563C1', folHlink: '954F72' }).map(([k, v]) => `<a:${k}><a:srgbClr val="${v}"/></a:${k}>`).join('')}</a:clrScheme><a:fontScheme name="Titanium">${font('majorFont')}${font('minorFont')}</a:fontScheme><a:fmtScheme name="Titanium"><a:fillStyleLst>${fill.repeat(3)}</a:fillStyleLst><a:lnStyleLst>${[6350, 12_700, 19_050].map((w) => `<a:ln w="${w}">${fill}</a:ln>`).join('')}</a:lnStyleLst><a:effectStyleLst>${'<a:effectStyle><a:effectLst/></a:effectStyle>'.repeat(3)}</a:effectStyleLst><a:bgFillStyleLst>${fill.repeat(3)}</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`,
    ...Object.fromEntries(pages.flatMap((p, i) => [[`ppt/slides/slide${i + 1}.xml`, p], [`ppt/slides/_rels/slide${i + 1}.xml.rels`, relations([['slideLayout', `../slideLayouts/slideLayout${isTitle(slides[i], i) ? 1 : 2}.xml`]])]])),
    ...Object.fromEntries([1, 2].map((n) => [`ppt/slideLayouts/_rels/slideLayout${n}.xml.rels`, relations([['slideMaster', '../slideMasters/slideMaster1.xml']])])),
  });
}

export function buildDocument(kind, { content, sheets }) {
  if (kind === '.xlsx') return { bytes: makeExcel(sheets), note: /"=/.test(JSON.stringify(sheets)) ? ' The formulas get their results when Excel opens the file.' : '' };
  if (!['.docx', '.pptx', '.pdf'].includes(kind)) throw new Error('The name must end in .docx, .xlsx, .pptx or .pdf.');
  if (typeof content !== 'string' || !content.trim()) throw new Error('The value content is missing.');
  const blocks = parseMarkdown(content);
  if (kind !== '.pdf') return { bytes: (kind === '.docx' ? makeWord : makeSlides)(blocks), note: '' };
  const { bytes, lost } = makePdf(blocks);
  return { bytes, note: lost.size ? ` These characters cannot be shown in this kind of PDF and became a question mark: ${[...lost].slice(0, 20).join(' ')} Tell the user, or make a docx instead.` : '' };
}

// `path` and `keep` come from tools.js.
export const documentTools = (path, keep) => ({
  read_document: { free: true, reads: true, extra: true, description: 'Read the text of a Word, Excel, PowerPoint, PDF or notebook file.', parameters: { path: { type: 'string', description: 'Full path of a docx, xlsx, pptx, pdf or ipynb' }, part: { type: 'integer', description: 'For a long file: which part, 1 is the start' } }, optional: ['part'],
    run: async (a, signal) => {
      const p = await path(a.path);
      if (!isDocument(p)) throw new Error('This tool is for docx, xlsx, pptx, pdf and ipynb. Use read_file for other files.');
      if ((await stat(p)).size > ROOM) throw new Error('That file is too big to read.');
      const parts = split(await readBeside(p, signal));
      const n = a.part === undefined ? 1 : Number(a.part);
      if (!parts[n - 1]) throw new Error(`There is no such part. The file has ${parts.length}.`);
      return parts.length > 1 ? `Part ${n} of ${parts.length}.${n < parts.length ? ` Read on with part ${n + 1}.` : ''}\n${parts[n - 1]}` : parts[0];
    } },
  make_document: { extra: true, description: 'Make a Word, Excel, PowerPoint or PDF file. The end of the name decides which.',
    parameters: { path: { type: 'string', description: 'Full path that ends in .docx, .xlsx, .pptx or .pdf' },
      content: { type: 'string', description: 'For docx, pdf and pptx: the text in Markdown. In pptx each # heading starts a slide, with its points below as a list' },
      sheets: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, rows: { type: 'array', items: { type: 'array', items: {} } } } }, description: 'For xlsx: [{"name": "Shop", "rows": [["Item", "Price"], ["Tea", 25], ["Total", "=SUM(B2:B2)"]]}]. Numbers without quotes, formulas with English names and commas' } }, optional: ['content', 'sheets'],
    run: async (a) => {
      const p = await path(a.path);
      const { bytes, note } = buildDocument(extname(p).toLowerCase(), a);
      await keep(p);
      await mkdir(dirname(p), { recursive: true });
      await writeFile(p, bytes).catch((e) => { throw ['EBUSY', 'EPERM', 'EACCES'].includes(e.code) ? new Error('The file could not be written. If it is open in another program, ask the user to close it there.') : e; });
      return `Saved.${note}`;
    } },
});

// Cut where a line ends, if there is one.
function split(text) {
  const parts = [];
  for (let at = 0; at < text.length;) {
    const line = text.lastIndexOf('\n', at + PART);
    const end = at + PART >= text.length ? text.length : line > at ? line + 1 : at + PART;
    parts.push(text.slice(at, end));
    at = end;
  }
  return parts;
}
