import { deflateSync, constants, inflateSync } from 'node:zlib';

const win = new TextDecoder('windows-1252');
const WIN = Array.from({ length: 256 }, (_, i) => win.decode(Uint8Array.of(i)));

// Widths of Helvetica in WinAnsi order from 32, in thousandths of the text size. Written as "width" or "width*times".
const widths = (s) => s.split(' ').flatMap((w) => { const [n, times = 1] = w.split('*').map(Number); return Array(times).fill(n); });
const PLAIN = widths('278*2 355 556*2 889 667 191 333*2 389 584 278 333 278*2 556*10 278*2 584*3 556 1015 667*2 722*2 667 611 778 722 278 500 667 556 833 722 778 667 778 722 667 611 722 667 944 667*2 611 278*3 469 556 333 556*2 500 556*2 278 556*2 222*2 500 222 833 556*4 333 500 278 556 500 722 500*3 334 260 334 584 350 556 350 222 556 333 1000 556*2 333 1000 667 333 1000 350 611 350*2 222*2 333*2 350 556 1000 333 1000 500 333 944 350 500 667 278 333 556*4 260 556 333 737 370 556 584 333 737 333 400 584 333*3 556 537 278 333*2 365 556 834*3 611 667*6 1000 722 667*4 278*4 722*2 778*5 584 778 722*4 667*2 611 556*6 889 500 556*4 278*4 556*7 584 611 556*4 500 556 500');
const BOLD = widths('278 333 474 556*2 889 722 238 333*2 389 584 278 333 278*2 556*10 333*2 584*3 611 975 722*4 667 611 778 722 278 556 722 611 833 722 778 667 778 722 667 611 722 667 944 667*2 611 333 278 333 584 556 333 556 611 556 611 556 333 611*2 278*2 556 278 889 611*4 389 556 333 611 556 778 556*2 500 389 280 389 584 350 556 350 278 556 500 1000 556*2 333 1000 667 333 1000 350 611 350*2 278*2 500*2 350 556 1000 333 1000 556 333 944 350 500 667 278 333 556*4 280 556 333 737 370 556 584 333 737 333 400 584 333*3 611 556 278 333*2 365 556 834*3 611 722*6 1000 722 667*4 278*4 722*2 778*5 584 778 722*4 667*2 611 556*6 889 556*5 278*4 611*7 584 611*5 556 611 556');

/* Reading */

const NAMES = `space exclam quotedbl numbersign dollar percent ampersand quotesingle parenleft parenright asterisk plus comma hyphen period slash
  zero one two three four five six seven eight nine colon semicolon less equal greater question at ${'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').join(' ')} bracketleft backslash bracketright asciicircum underscore grave
  ${'abcdefghijklmnopqrstuvwxyz'.split('').join(' ')} braceleft bar braceright asciitilde - Euro - quotesinglbase florin quotedblbase ellipsis dagger daggerdbl circumflex perthousand Scaron guilsinglleft OE - Zcaron - - quoteleft quoteright quotedblleft quotedblright
  bullet endash emdash tilde trademark scaron guilsinglright oe - zcaron Ydieresis nbspace exclamdown cent sterling currency yen brokenbar section dieresis copyright ordfeminine guillemotleft logicalnot - registered macron degree plusminus
  twosuperior threesuperior acute mu paragraph periodcentered cedilla onesuperior ordmasculine guillemotright onequarter onehalf threequarters questiondown Agrave Aacute Acircumflex Atilde Adieresis Aring AE Ccedilla Egrave Eacute Ecircumflex Edieresis
  Igrave Iacute Icircumflex Idieresis Eth Ntilde Ograve Oacute Ocircumflex Otilde Odieresis multiply Oslash Ugrave Uacute Ucircumflex Udieresis Yacute Thorn germandbls agrave aacute acircumflex atilde adieresis aring ae ccedilla egrave eacute ecircumflex
  edieresis igrave iacute icircumflex idieresis eth ntilde ograve oacute ocircumflex otilde odieresis divide oslash ugrave uacute ucircumflex udieresis yacute thorn ydieresis`.split(/\s+/);
const GLYPHS = new Map([...NAMES.map((n, i) => [n, WIN[i + 32]]), ['fi', 'fi'], ['fl', 'fl'], ['ff', 'ff'], ['ffi', 'ffi'], ['ffl', 'ffl'], ['minus', '−'], ['dotlessi', 'ı'], ['Lslash', 'Ł'], ['lslash', 'ł'], ['fraction', '⁄'], ['sfthyphen', '-']]);
const ACCENTS = { grave: '\u0300', acute: '\u0301', circumflex: '\u0302', tilde: '\u0303', macron: '\u0304', breve: '\u0306', dotaccent: '\u0307', dieresis: '\u0308', ring: '\u030a', hungarumlaut: '\u030b', caron: '\u030c', cedilla: '\u0327', ogonek: '\u0328' };
// The upper half of Adobe's own first encoding, for old fonts that name none.
const STANDARD = new Map([[0x27, '’'], [0x60, '‘'], ...[...'¡¢£⁄¥ƒ§¤\'“«‹›'].map((c, i) => [0xa1 + i, c]), [0xae, 'fi'], [0xaf, 'fl'], [0xb1, '–'], [0xb2, '†'], [0xb3, '‡'], [0xb4, '·'], [0xb6, '¶'], ...[...'•‚„”»…‰'].map((c, i) => [0xb7 + i, c]), [0xbf, '¿'], [0xd0, '—'], [0xe1, 'Æ'], [0xe8, 'Ł'], [0xe9, 'Ø'], [0xea, 'Œ'], [0xf1, 'æ'], [0xf5, 'ı'], [0xf8, 'ł'], [0xf9, 'ø'], [0xfa, 'œ'], [0xfb, 'ß']]);

const UNKNOWN = '\ufffd';
function glyph(name) {
  const plain = name.split('.')[0];
  if (GLYPHS.has(plain)) return GLYPHS.get(plain);
  const code = /^(?:uni([0-9A-F]{4})|u([0-9A-F]{4,6}))$/.exec(plain);
  if (code && parseInt(code[1] ?? code[2], 16) <= 0x10ffff) return String.fromCodePoint(parseInt(code[1] ?? code[2], 16));
  const [, letter, accent] = /^([A-Za-z])([a-z]+)$/.exec(plain) ?? [];
  if (Object.hasOwn(ACCENTS, accent ?? '')) return (letter + ACCENTS[accent]).normalize('NFC');
  return plain.includes('_') ? plain.split('_').map(glyph).join('') : UNKNOWN;
}

// Names are strings with their slash, texts are { text }, references are { ref }, words such as Tj are { op }.
const END = { op: '' };
const ESCAPES = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };
class Reader {
  constructor(source, at = 0) { this.s = source; this.i = at; }

  match(pattern) {
    pattern.lastIndex = this.i;
    const found = pattern.exec(this.s);
    if (found) this.i = pattern.lastIndex;
    return found;
  }

  next(depth = 0) {
    if (depth > 60) throw new Error('This PDF is damaged.');
    this.match(/(?:[\0\t\n\f\r ]|%[^\r\n]*)*/y);
    const c = this.s[this.i];
    if (c === undefined) return END;
    if (c === '/') return this.match(/\/[^\0\t\n\f\r ()<>[\]{}/%]*/y)[0].replace(/#([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
    if (c === '(') return { text: this.text() };
    if (c === '[' || this.s.startsWith('<<', this.i)) {
      const dict = c !== '[';
      this.i += dict ? 2 : 1;
      const items = [];
      for (;;) {
        const item = this.next(depth + 1);
        if (item === END || item.op === (dict ? '>>' : ']')) break;
        items.push(item);
      }
      if (!dict) return items;
      const values = new Map();
      for (let i = 0; i + 1 < items.length; i += 2) values.set(items[i], items[i + 1]);
      return values;
    }
    if (c === '<') {
      const hex = this.match(/<([^>]*)>?/y)[1].replace(/[^0-9a-f]/gi, '');
      return { text: Buffer.from(hex.length % 2 ? `${hex}0` : hex, 'hex').toString('latin1') };
    }
    const number = this.match(/[+-]*(?:\d+\.?\d*|\.\d+)/y);
    if (number) {
      const ref = /^\d+$/.test(number[0]) && this.match(/[\0\t\n\f\r ]+\d+[\0\t\n\f\r ]+R(?![A-Za-z])/y);
      return ref ? { ref: Number(number[0]) } : Number(number[0].replace(/^[+-]*(?=[+-])/, '')) || 0;
    }
    return { op: this.match(/>>|[\]{})>]|[^\0\t\n\f\r ()<>[\]{}/%]+/y)[0] };
  }

  text() {
    const out = [];
    let open = 0;
    for (this.i++; this.i < this.s.length;) {
      const run = this.match(/[^()\\]+/y);
      if (run) { out.push(run[0]); continue; }
      const c = this.s[this.i++];
      if (c === '(') open++;
      if (c === ')' && open-- === 0) break;
      if (c !== '\\') { out.push(c); continue; }
      const octal = this.match(/[0-7]{1,3}/y);
      if (octal) { out.push(String.fromCharCode(parseInt(octal[0], 8) & 255)); continue; }
      if (this.match(/\r\n|\r|\n/y)) continue; // the line goes on
      const next = this.s[this.i++] ?? '';
      out.push(ESCAPES[next] ?? next);
    }
    return out.join('');
  }
}

function ascii85(s) {
  const out = [];
  let group = [];
  const flush = () => {
    if (group.length < 2) return;
    const size = group.length - 1;
    while (group.length < 5) group.push(84);
    const n = group.reduce((sum, d) => sum * 85 + d, 0);
    out.push(...[n / 2 ** 24, n / 2 ** 16, n / 256, n].slice(0, size).map((b) => Math.floor(b) % 256));
    group = [];
  };
  for (const c of s.replace(/^\s*<~/, '')) {
    if (c === '~') break;
    if (c === 'z' && !group.length) out.push(0, 0, 0, 0);
    else if (c >= '!' && c <= 'u' && group.push(c.charCodeAt(0) - 33) === 5) flush();
  }
  flush();
  return Buffer.from(out).toString('latin1');
}

const utf16 = (bytes) => { const b = Buffer.from(bytes, 'latin1'); return b.length % 2 ? b.toString('latin1') : b.swap16().toString('utf16le'); };
const codeOf = (bytes) => Buffer.from(bytes, 'latin1').reduce((n, b) => n * 256 + b, 0);

// A font's own list of which code is which letter.
function readMap(source) {
  const map = new Map();
  const reader = new Reader(source);
  let held = [];
  for (let item; (item = reader.next()) !== END && map.size < 200_000;) {
    if (!item.op) { held.push(item); continue; }
    if (item.op === 'endbfchar') for (let i = 0; i + 1 < held.length; i += 2) map.set(codeOf(held[i].text ?? ''), utf16(held[i + 1].text ?? ''));
    if (item.op === 'endbfrange') {
      for (let i = 0; i + 2 < held.length; i += 3) {
        const [from, to, first] = [codeOf(held[i].text ?? ''), codeOf(held[i + 1].text ?? ''), held[i + 2]];
        const start = Array.isArray(first) ? '' : utf16(first.text ?? '');
        for (let n = 0; n <= Math.min(to - from, 65_535); n++) {
          map.set(from + n, Array.isArray(first) ? utf16(first[n]?.text ?? '') : start.slice(0, -1) + String.fromCharCode(start.charCodeAt(start.length - 1) + n));
        }
      }
    }
    held = [];
  }
  return map;
}

const times = (a, b) => [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3], a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5]];
const SAME = [1, 0, 0, 1, 0, 0];

export function readPdf(bytes, budget) {
  const s = bytes.toString('latin1');
  if (!s.slice(0, 2000).includes('%PDF-')) throw new Error('This is not a PDF file, or it is damaged.');
  const objects = new Map();
  let trailer = new Map();
  const get = (v) => { for (let i = 0; v?.ref !== undefined; i++) v = i < 10 ? objects.get(v.ref) : undefined; return v; };
  const dictOf = (v) => { const o = get(v); return o instanceof Map ? o : o?.dict ?? new Map(); };
  const listOf = (v) => { const o = get(v); return Array.isArray(o) ? o : []; };
  const numbers = (v, or) => { const l = listOf(v).map(get); return l.length === or.length && l.every((n) => typeof n === 'number') ? l : or; };

  // What is in a stream, or null for a kind that cannot be unpacked here, such as pictures.
  // shortcut: no LZW and no predictors, add them if a PDF with text turns up that needs them
  function unpack(stream) {
    if (!stream?.dict) return null;
    const filter = get(stream.dict.get('/Filter'));
    let data = stream.data;
    for (const name of filter === undefined ? [] : Array.isArray(filter) ? filter.map(get) : [filter]) {
      if (name === '/FlateDecode' || name === '/Fl') {
        const params = get(stream.dict.get('/DecodeParms'));
        if ([params].flat().some((p) => dictOf(p).get('/Predictor') > 1)) return null;
        try { data = inflateSync(Buffer.from(data, 'latin1'), { maxOutputLength: Math.max(budget.left, 1), finishFlush: constants.Z_SYNC_FLUSH }).toString('latin1'); } catch (e) {
          if (e.code === 'ERR_BUFFER_TOO_LARGE') throw new Error('This file unpacks to more than can be read safely.');
          return null;
        }
        budget.left -= data.length;
      } else if (name === '/ASCII85Decode' || name === '/A85') data = ascii85(data);
      else if (name === '/ASCIIHexDecode' || name === '/AHx') data = Buffer.from(data.split('>')[0].replace(/[^0-9a-f]/gi, ''), 'hex').toString('latin1');
      else return null;
    }
    return data;
  }

  // Goes through the whole file instead of trusting its table of contents, which is often wrong. A later version of an object replaces an earlier one.
  const reader = new Reader(s);
  const start = /(\d{1,10})[\0\t\n\f\r ]{1,20}\d{1,5}[\0\t\n\f\r ]{1,20}obj|trailer/g;
  for (let found; (found = reader.match(start));) {
    const from = reader.i;
    try {
      let value = reader.next();
      if (value instanceof Map && (found[0] === 'trailer' || value.get('/Type') === '/XRef')) trailer = new Map([...trailer, ...value]);
      if (found[0] === 'trailer') continue;
      if (value instanceof Map && reader.match(/[\0\t\n\f\r ]*stream(?:\r\n|\n|\r)?/y)) {
        const at = reader.i;
        const length = get(value.get('/Length'));
        let end = at + length;
        if (!(length >= 0) || !/^[\0\t\n\f\r ]*endstream/.test(s.slice(end, end + 20))) end = s.indexOf('endstream', at);
        if (end < 0) end = s.length;
        value = { dict: value, data: s.slice(at, end) };
        reader.i = end;
      }
      objects.set(Number(found[1]), value);
      if (value?.dict?.get('/Type') === '/ObjStm') {
        const inner = unpack(value);
        if (inner === null) continue;
        const head = new Reader(inner);
        for (let i = 0; i < get(value.dict.get('/N')); i++) {
          const [id, offset] = [head.next(), head.next()];
          if (typeof offset !== 'number') break;
          objects.set(id, new Reader(inner, get(value.dict.get('/First')) + offset).next());
        }
      }
    } catch (e) {
      if (/safely/.test(e.message)) throw e;
      reader.i = Math.max(reader.i, from); // one damaged object; the others may be fine
    }
  }
  if (trailer.has('/Encrypt')) throw new Error('This PDF is protected, so its text cannot be read here. Ask the user for a copy without protection.');

  const fonts = new Map();
  function font(dict) {
    if (fonts.has(dict)) return fonts.get(dict);
    const type = get(dict.get('/Subtype'));
    const wide = type === '/Type0';
    const inner = wide ? dictOf(listOf(dict.get('/DescendantFonts'))[0]) : dict;
    const info = dictOf(inner.get('/FontDescriptor'));
    const mapped = unpack(get(dict.get('/ToUnicode')));
    const map = mapped === null ? new Map() : readMap(mapped);
    const sizes = new Map();
    let usual;
    if (wide) {
      usual = get(inner.get('/DW')) ?? 1000;
      const list = listOf(inner.get('/W')).map(get);
      for (let i = 0; i + 1 < list.length;) {
        if (Array.isArray(list[i + 1])) { list[i + 1].forEach((w, n) => sizes.set(list[i] + n, get(w))); i += 2; } else {
          for (let n = list[i]; n <= Math.min(list[i + 1], list[i] + 65_535); n++) sizes.set(n, list[i + 2]);
          i += 3;
        }
      }
    } else {
      const first = get(dict.get('/FirstChar')) ?? 0;
      listOf(dict.get('/Widths')).forEach((w, i) => sizes.set(first + i, get(w)));
      usual = sizes.size ? get(info.get('/MissingWidth')) ?? 0 : undefined;
    }
    let letter = (code) => (/UTF16|UCS2/.test(get(dict.get('/Encoding'))) ? String.fromCharCode(code) : UNKNOWN);
    if (!wide) {
      const encoding = get(dict.get('/Encoding'));
      const base = encoding instanceof Map ? get(encoding.get('/BaseEncoding')) : encoding;
      // An embedded font of signs without any list: its codes mean nothing outside the font.
      const secret = !base && (get(info.get('/Flags')) & 4) && ['/FontFile', '/FontFile2', '/FontFile3'].some((k) => info.has(k)) || type === '/Type3';
      const mac = new TextDecoder('macintosh');
      const own = new Map();
      let at = 0;
      for (const d of encoding instanceof Map ? listOf(encoding.get('/Differences')).map(get) : []) {
        if (typeof d === 'number') at = d; else if (typeof d === 'string') own.set(at++, glyph(d.slice(1)));
      }
      letter = (code) => own.get(code) ?? (secret ? UNKNOWN : base === '/MacRomanEncoding' ? mac.decode(Uint8Array.of(code)) : !base ? STANDARD.get(code) ?? WIN[code] : WIN[code]);
    }
    const unit = type === '/Type3' ? Math.abs(numbers(dict.get('/FontMatrix'), [0.001, 0, 0, 0.001, 0, 0])[0]) : 0.001;
    const result = {
      wide,
      letters: (text) => {
        const out = [];
        for (let i = 0; i < text.length; i += wide ? 2 : 1) {
          const code = wide ? codeOf(text.slice(i, i + 2)) : text.charCodeAt(i);
          out.push({ code, letter: map.get(code) || letter(code), width: (sizes.get(code) ?? usual ?? PLAIN[code - 32] ?? 500) * unit });
        }
        return out;
      },
    };
    fonts.set(dict, result);
    return result;
  }

  // Runs what draws a page, and keeps each piece of text with its place.
  function draw(source, resources, matrix, pieces, depth) {
    const input = new Reader(source);
    let state = { ctm: matrix, font: null, size: 1, gap: 0, words: 0, stretch: 1, leading: 0, rise: 0 };
    const saved = [];
    let tm = SAME;
    let line = SAME;
    let held = [];
    const move = (x, y) => { tm = line = times([1, 0, 0, 1, x, y], line); };
    const show = (text) => {
      if (!state.font || typeof text !== 'string') return;
      const before = times([1, 0, 0, 1, 0, state.rise], times(tm, state.ctm));
      let width = 0;
      let said = '';
      for (const g of state.font.letters(text)) {
        said += g.letter;
        width += (g.width * state.size + state.gap + (g.code === 32 && !state.font.wide ? state.words : 0)) * state.stretch;
      }
      tm = times([1, 0, 0, 1, width, 0], tm);
      const after = times([1, 0, 0, 1, 0, state.rise], times(tm, state.ctm));
      const long = Math.hypot(before[0], before[1]) || 1;
      pieces.push({ text: said, x: before[4], y: before[5], toX: after[4], toY: after[5], size: Math.abs(state.size) * Math.hypot(before[2], before[3]) || 1, along: [before[0] / long, before[1] / long] });
    };
    for (let item; (item = input.next()) !== END;) {
      if (!item.op) { if (held.length < 1000) held.push(item); continue; }
      const [a, b, c] = held;
      switch (item.op) {
        case 'q': if (saved.length < 1000) saved.push({ ...state }); break;
        case 'Q': state = saved.pop() ?? state; break;
        case 'cm': state.ctm = times(numbers(held, SAME), state.ctm); break;
        case 'BT': tm = line = SAME; break;
        case 'Tf': state.font = font(dictOf(dictOf(resources.get('/Font')).get(a))); state.size = b; break;
        case 'Tc': state.gap = a; break;
        case 'Tw': state.words = a; break;
        case 'Tz': state.stretch = a / 100; break;
        case 'TL': state.leading = a; break;
        case 'Ts': state.rise = a; break;
        case 'Td': move(a, b); break;
        case 'TD': state.leading = -b; move(a, b); break;
        case 'Tm': tm = line = numbers(held, SAME); break;
        case 'T*': move(0, -state.leading); break;
        case 'Tj': show(a?.text); break;
        case "'": move(0, -state.leading); show(a?.text); break;
        case '"': state.words = a; state.gap = b; move(0, -state.leading); show(c?.text); break;
        case 'TJ':
          for (const part of Array.isArray(a) ? a : []) {
            if (typeof part === 'number') tm = times([1, 0, 0, 1, -part / 1000 * state.size * state.stretch, 0], tm); else show(part.text);
          }
          break;
        case 'BI': input.match(/[^]*?[\0\t\n\f\r ]EI(?=[\0\t\n\f\r ]|$)/y); break; // a picture in between
        case 'Do': {
          const form = get(dictOf(resources.get('/XObject')).get(a));
          if (depth > 6 || get(form?.dict?.get('/Subtype')) !== '/Form') break;
          const inside = unpack(form);
          if (inside !== null) draw(inside, form.dict.has('/Resources') ? dictOf(form.dict.get('/Resources')) : resources, times(numbers(form.dict.get('/Matrix'), SAME), state.ctm), pieces, depth + 1);
        }
      }
      held = [];
    }
  }

  const pages = [];
  const seen = new Set();
  const collect = (ref, resources) => {
    const node = dictOf(ref);
    if (seen.has(node) || pages.length >= 5000) return;
    seen.add(node);
    const own = node.has('/Resources') ? dictOf(node.get('/Resources')) : resources;
    if (node.has('/Kids')) for (const kid of listOf(node.get('/Kids'))) collect(kid, own);
    else if (node.size) pages.push({ node, resources: own });
  };
  const root = dictOf(trailer.get('/Root'));
  collect((root.size ? root : [...objects.values()].find((o) => o instanceof Map && o.get('/Type') === '/Catalog'))?.get('/Pages'), new Map());

  if (!pages.length) throw new Error('This PDF is damaged: it has no pages that can be found.');
  let all = '';
  const parts = pages.map(({ node, resources }, i) => {
    const content = get(node.get('/Contents'));
    const pieces = [];
    draw((Array.isArray(content) ? content.map(get) : [content]).map((c) => unpack(c) ?? '').join('\n'), resources, SAME, pieces, 0);
    const text = arrange(pieces);
    all += text;
    return `Page ${i + 1}\n${text.trim() || '(no readable text on this page)'}`;
  });
  const letters = all.replace(/\s/g, '');
  if (!letters) throw new Error('This PDF has no text in it that can be read. It is probably scanned, so its pages are pictures. Ask the user for another version.');
  if (letters.replace(/[\ufffd\ue000-\uf8ff\0-\x1f]/g, '').length < letters.length * 0.7) throw new Error('The text in this PDF is stored in a way that cannot be turned into letters. Ask the user for another version.');
  return parts.join('\n\n');
}

// Pieces come in the order they were drawn, which is nearly always the order to read them. Their places tell where words and lines end.
function arrange(pieces) {
  let out = '';
  let last;
  for (const p of pieces) {
    if (!p.text) continue;
    if (last) {
      const [x, y] = [p.x - last.toX, p.y - last.toY];
      const along = x * last.along[0] + y * last.along[1];
      const across = Math.abs(y * last.along[0] - x * last.along[1]);
      const size = Math.max(p.size, last.size);
      if (across > size * 0.5 || along < -size) out += '\n';
      else if (along > size * 2) out += '\t';
      else if (along > size * 0.17 && !/\s$/.test(out) && !/^\s/.test(p.text)) out += ' ';
    }
    out += p.text;
    last = p;
  }
  return out.replace(/[\ufb00-\ufb06]/g, (c) => c.normalize('NFKC')).replaceAll('\uf0b7', '•').replace(/[^\S\n\t]+/g, ' ').replace(/ ?\n\s*/g, '\n');
}

/* Making */

const CODES = new Map(WIN.map((c, i) => [c, i]).filter(([, i]) => i >= 32 && !(i > 126 && i < 160 && WIN[i] === String.fromCharCode(i))));
const SWAPS = { '→': '->', '←': '<-', '⇒': '=>', '≤': '<=', '≥': '>=', '≠': '!=', '−': '-', '\u2010': '-', '\u2011': '-', '\u2009': ' ', '\u202f': ' ', '\u200b': '', '\ufe0f': '', '\t': '    ' };
const FONTS = ['Helvetica', 'Helvetica-Bold', 'Helvetica-Oblique', 'Helvetica-BoldOblique', 'Courier'];
const PAGE = { width: 595, height: 842, edge: 60 };
const fontOf = (r) => (r.code ? 4 : (r.bold ? 1 : 0) + (r.italic ? 2 : 0));
const wide = (bytes, f) => { let n = 0; for (let i = 0; i < bytes.length; i++) n += f === 4 ? 600 : (f % 2 ? BOLD : PLAIN)[bytes.charCodeAt(i) - 32]; return n / 1000; };

// The standard fonts are in every PDF reader, so nothing is embedded. They have the letters of Western Europe; `lost` gets the others.
export function makePdf(blocks) {
  const lost = new Set();
  const encode = (text) => Array.from(text, (c) => {
    if (CODES.has(c)) return String.fromCharCode(CODES.get(c));
    if (c in SWAPS) return SWAPS[c];
    const simple = c.normalize('NFKD').replace(/\p{M}/gu, '');
    if (simple && [...simple].every((k) => CODES.has(k))) return Array.from(simple, (k) => String.fromCharCode(CODES.get(k))).join('');
    lost.add(c);
    return '?';
  }).join('');

  // Lines that fit, each a list of { f, bytes }. A word can have parts in different fonts.
  function wrap(runs, size, room) {
    const lines = [[]];
    let used = 0;
    let word = [];
    const put = (part, w) => { lines.at(-1).push(part); used += w; };
    const flush = () => {
      const w = word.reduce((sum, p) => sum + wide(p.bytes, p.f) * size, 0);
      if (used && used + w > room) { lines.push([]); used = 0; }
      if (w <= room) word.forEach((p) => put(p, wide(p.bytes, p.f) * size));
      else for (const p of word) for (const c of p.bytes) { // too long for any line
        const one = wide(c, p.f) * size;
        if (used && used + one > room) { lines.push([]); used = 0; }
        if (lines.at(-1).at(-1)?.f === p.f) { lines.at(-1).at(-1).bytes += c; used += one; } else put({ f: p.f, bytes: c }, one);
      }
      word = [];
    };
    for (const run of runs) {
      const f = fontOf(run);
      for (const piece of run.text.match(/\n| +|[^\n ]+/g) ?? []) {
        if (piece === '\n') { flush(); lines.push([]); used = 0; } else if (piece[0] === ' ') {
          flush();
          put({ f, bytes: piece }, wide(piece, f) * size);
        } else word.push({ f, bytes: encode(piece) });
      }
    }
    flush();
    return lines;
  }

  const pages = [];
  let y;
  const turn = () => { pages.push([]); y = PAGE.height - PAGE.edge; };
  const left = () => y - PAGE.edge;
  turn();
  const write = (parts, x, at, size) => {
    if (parts.length) pages.at(-1).push(`BT ${x.toFixed(2)} ${at.toFixed(2)} Td ${parts.map((p) => `/F${p.f} ${size} Tf (${p.bytes.replace(/[\\()]/g, '\\$&')}) Tj`).join(' ')} ET`);
  };
  const room = PAGE.width - 2 * PAGE.edge;

  function table(rows) {
    const [size, step, pad] = [9.5, 12.5, 4];
    const count = rows[0].length;
    const bold = (runs, i) => (i ? runs : runs.map((r) => ({ ...r, bold: true })));
    // Each column gets room for what is in it, within limits, and then its share of the page.
    const wish = rows[0].map((_, c) => Math.min(Math.max(...rows.map((r, i) => Math.max(...wrap(bold(r[c], i), size, Infinity).map((l) => l.reduce((n, p) => n + wide(p.bytes, p.f) * size, 0))))), 220) + 2 * pad + 1);
    const total = wish.reduce((a, b) => a + b);
    const share = wish.map((w) => Math.max(total > room ? w * room / total : w, Math.min(20, room / count)));
    const fit = Math.min(1, room / share.reduce((a, b) => a + b));
    const columns = share.map((w) => w * fit);
    rows.forEach((row, i) => {
      let cells = row.map((runs, c) => wrap(bold(runs, i), size, Math.max(columns[c] - 2 * pad, size)));
      do {
        const need = Math.max(...cells.map((l) => l.length));
        if (need * step + 2 * pad > left() && (left() < PAGE.height / 4 || need * step + 2 * pad <= PAGE.height - 2 * PAGE.edge)) turn();
        const lines = Math.min(need, Math.floor((left() - 2 * pad) / step));
        const height = lines * step + 2 * pad;
        let x = PAGE.edge;
        cells.forEach((cell, c) => {
          pages.at(-1).push(`${x.toFixed(2)} ${(y - height).toFixed(2)} ${columns[c].toFixed(2)} ${height.toFixed(2)} re S`);
          cell.slice(0, lines).forEach((l, n) => write(l, x + pad, y - pad - size - n * step + 1, size));
          x += columns[c];
        });
        y -= height;
        cells = cells.map((l) => l.slice(lines));
      } while (cells.some((l) => l.length));
    });
    y -= 10;
  }

  for (const b of blocks) {
    if (b.kind === 'table') { table(b.rows); continue; }
    if (b.kind === 'line') { if (left() < 20) turn(); pages.at(-1).push(`${PAGE.edge} ${(y - 6).toFixed(2)} m ${PAGE.width - PAGE.edge} ${(y - 6).toFixed(2)} l S`); y -= 16; continue; }
    const size = b.kind === 'heading' ? [22, 17, 14, 12, 11, 11][b.level - 1] : b.kind === 'code' ? 9.5 : 11;
    const step = size * 1.35;
    const indent = b.kind === 'item' ? 18 * (b.depth + 1) : b.kind === 'quote' ? 18 : 0;
    const lines = wrap(b.kind === 'heading' ? b.runs.map((r) => ({ ...r, bold: true })) : b.runs, size, room - indent);
    const top = pages.at(-1).length === 0;
    if (b.kind === 'heading' && !top) y -= size * 0.5;
    if (b.kind === 'heading' && left() < lines.length * step + 30) turn(); // not alone at the bottom of a page
    lines.forEach((l, i) => {
      if (left() < step) turn();
      if (b.kind === 'item' && !i) write([{ f: 0, bytes: b.ordered ? `${b.n}.` : '\x95' }], PAGE.edge + indent - (b.ordered ? 16 : 11), y - size, size);
      write(l, PAGE.edge + indent, y - size, size);
      y -= step;
    });
    y -= b.kind === 'item' ? 2 : 7;
  }

  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${3 + FONTS.length + i * 2} 0 R`).join(' ')}] >>`,
    ...FONTS.map((name, i) => `<< /Type /Font /Subtype /Type1 /BaseFont /${name} /Encoding /WinAnsiEncoding /FirstChar 32 /LastChar 255 /Widths [${(i === 4 ? Array(224).fill(600) : i % 2 ? BOLD : PLAIN).join(' ')}] >>`)];
  for (const page of pages) {
    const data = deflateSync(Buffer.from(`0.5 w 0.6 G\n${page.join('\n')}`, 'latin1')).toString('latin1');
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE.width} ${PAGE.height}] /Resources << /Font << ${FONTS.map((_, i) => `/F${i} ${3 + i} 0 R`).join(' ')} >> >> /Contents ${objects.length + 2} 0 R >>`,
      `<< /Length ${data.length} /Filter /FlateDecode >>\nstream\n${data}\nendstream`);
  }
  let out = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
  const places = objects.map((o, i) => { const at = out.length; out += `${i + 1} 0 obj\n${o}\nendobj\n`; return at; });
  const index = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${places.map((p) => `${String(p).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${index}\n%%EOF\n`;
  return { bytes: Buffer.from(out, 'latin1'), lost };
}
