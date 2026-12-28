import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, posix } from 'node:path';
import { after, test } from 'node:test';
import { crc32, deflateRawSync, deflateSync, inflateRawSync } from 'node:zlib';

const folder = mkdtempSync(join(tmpdir(), 'titanium-documents-'));
process.env.TITANIUM_DATA = join(folder, 'data');
const { loadTools, reply, useTool } = await import('../lib/tools.js');
const { buildDocument, documentText, parseMarkdown } = await import('../lib/documents.js');
const { db } = await import('../lib/db.js');
after(() => { db.close(); rmSync(folder, { recursive: true, force: true }); });

const tools = await loadTools(true);
let asked = 0;
const use = async (name, args, signal = new AbortController().signal) => (await useTool(tools, { name, args }, { userId: 1, signal, tell({ ask }) { asked++; reply(ask.id, 1, 'yes'); } })).text;
const make = (kind, given) => buildDocument(kind, given).bytes;
const roundTrip = (kind, given) => documentText(make(kind, given), kind);

// A zip as other programs could have made it.
function pack(files, method = 0) {
  const parts = [];
  const list = [];
  let at = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = method ? deflateRawSync(content) : Buffer.from(content);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50);
    entry.writeUInt16LE(method, 10);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(10, 24); // a small size, which is a lie
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(at, 42);
    parts.push(local, Buffer.from(name), data);
    list.push(entry, Buffer.from(name));
    at += 30 + name.length + data.length;
  }
  const index = Buffer.concat(list);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(list.length / 2, 10);
  end.writeUInt32LE(index.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, index, end]);
}
const rels = (list) => `<Relationships>${Object.entries(list).map(([id, [type, to]]) => `<Relationship Id="${id}" Type="http://x/${type}" Target="${to}"/>`).join('')}</Relationships>`;
const pdf = (...objects) => Buffer.from(`%PDF-1.5\n${objects.map((o, i) => `${i + 1} 0 obj\n${o}\nendobj\n`).join('')}trailer << /Root 1 0 R >>`, 'latin1');
const stream = (text, more = '') => { const d = deflateSync(Buffer.from(text, 'latin1')).toString('latin1'); return `<< /Length ${d.length} /Filter /FlateDecode ${more} >>\nstream\n${d}\nendstream`; };

const markdown = `# Årsrapport & "mål" <2026>
Hej Søren, **fed & <b>**, *kursiv* og snake_case_navn, 2 * 3 * 4.

- Æbler
  1. inde
- Øl

3. tre
4. fire

| Vare | Pris |
|---|---|
| Te \\| kaffe | 25 |

\`\`\`
if (a < b && c) { **x** }
\`\`\``;

test('Markdown becomes blocks with the right look', () => {
  const blocks = parseMarkdown(markdown);
  assert.deepEqual(blocks.map((b) => b.kind), ['heading', 'text', 'item', 'item', 'item', 'item', 'item', 'table', 'code']);
  assert.deepEqual(blocks[1].runs.filter((r) => r.bold || r.italic), [{ text: 'fed & <b>', bold: true }, { text: 'kursiv', italic: true }]);
  assert.deepEqual(blocks.filter((b) => b.kind === 'item').map((b) => [b.depth, b.ordered, b.n]), [[0, false, 1], [1, true, 1], [0, false, 2], [0, true, 3], [0, true, 4]]);
  assert.deepEqual(blocks[7].rows[1].map((c) => c[0].text), ['Te | kaffe', '25']);
  assert.deepEqual(parseMarkdown('**a *b* c**')[0].runs, [{ text: 'a ', bold: true }, { text: 'b', bold: true, italic: true }, { text: ' c', bold: true }]);
});

test('a Word, PowerPoint and PDF file say the same after a round trip', () => {
  const word = roundTrip('.docx', { content: markdown });
  assert.match(word, /^# Årsrapport & "mål" <2026>\nHej Søren, fed & <b>, kursiv og snake_case_navn, 2 \* 3 \* 4\.\n- Æbler\n {2}- inde\n- Øl\n/);
  assert.match(word, /Vare\tPris\nTe \| kaffe\t25\n/);
  assert.match(word, /if \(a < b && c\) \{ \*\*x\*\* \}/);
  const page = roundTrip('.pdf', { content: markdown });
  assert.match(page, /^Page 1\nÅrsrapport & "mål" <2026>\nHej Søren, fed & <b>, kursiv og snake_case_navn, 2 \* 3 \* 4\.\n• Æbler\n1\. inde\n• Øl\n3\. tre\n4\. fire\n/);
  const slides = roundTrip('.pptx', { content: `# Møde\naf Søren\n\n## Punkter & "mål"\n${Array.from({ length: 15 }, (_, i) => `- punkt <${i + 1}>`).join('\n')}` });
  assert.match(slides, /^Slide 1\nMøde\naf Søren\n\nSlide 2\nPunkter & "mål"\npunkt <1>\n[^]*\n\nSlide 3\nPunkter & "mål"\npunkt <12>\n/);
});

test('every part of a made package is there, listed, and well formed', () => {
  for (const [kind, given] of [['.docx', { content: `${markdown}\u0001\ud800` }], ['.pptx', { content: markdown }], ['.xlsx', { sheets: [{ name: 'A & "B"', rows: [['<\u0002>']] }] }]]) {
    const bytes = make(kind, given);
    const files = {};
    for (let at = bytes.readUInt32LE(bytes.length - 6), n = bytes.readUInt16LE(bytes.length - 12); n--;) {
      const name = bytes.toString('utf8', at + 46, at + 46 + bytes.readUInt16LE(at + 28));
      const data = bytes.readUInt32LE(at + 42) + 30 + name.length;
      files[name] = inflateRawSync(bytes.subarray(data, data + bytes.readUInt32LE(at + 20))).toString();
      assert.equal(crc32(files[name]), bytes.readUInt32LE(at + 16));
      at += 46 + name.length;
    }
    for (const [name, xml] of Object.entries(files)) {
      assert.doesNotMatch(xml, /[\0-\x08\ufffe]|&(?!(amp|lt|gt|quot);)/, name);
      const open = [];
      for (const [, end, tag, self] of xml.matchAll(/<(\/?)([\w:]+)(?:[^>"]|"[^"]*")*?(\/?)>/g)) if (end) assert.equal(open.pop(), tag, name); else if (!self) open.push(tag);
      assert.deepEqual(open, [], name);
      if (!name.endsWith('.rels') && name !== '[Content_Types].xml') assert.ok(files['[Content_Types].xml'].includes(`"/${name}"`), name);
      if (!name.endsWith('.rels')) continue;
      for (const [, to] of xml.matchAll(/Target="([^"]+)"/g)) assert.ok(posix.join(posix.dirname(name), '..', to) in files, `${name} points to ${to}`);
    }
  }
});

test('Excel sheets keep numbers, formulas and names, and refuse what reaches outside', () => {
  const sheets = [{ name: 'Køb & <salg>', rows: [['Vare', 'Pris'], ['Te & "kage"', 25.5], [], ['I alt', '=SUM(B2:B3)', true, null, '=TEXTJOIN("|",TRUE,A2)']] }, { name: 'To', rows: [[null, '007']] }];
  const { bytes, note } = buildDocument('.xlsx', { sheets });
  assert.match(note, /when Excel opens/);
  assert.equal(documentText(bytes, '.xlsx'), 'Sheet: Køb & <salg>\nVare\tPris\nTe & "kage"\t25.5\n(row 3 is empty)\nI alt\t=SUM(B2:B3)\tTRUE\t\t=TEXTJOIN("|",TRUE,A2)\n\nSheet: To\n\t007\n');
  assert.equal(roundTrip('.xlsx', { sheets: JSON.stringify(sheets) }), documentText(bytes, '.xlsx')); // small models send it as text
  for (const bad of ["=cmd|'/c calc'!A0", '=WEBSERVICE("http://x")', "='[other.xlsx]A'!B1"]) assert.throws(() => make('.xlsx', { sheets: [{ rows: [[bad]] }] }), /outside the workbook/);
  for (const [bad, why] of [[undefined, /Give sheets/], [[{ rows: ['a'] }], /Give sheets/], [[{ rows: [[{}]] }], /Cell A1/], [[{ name: 'a/b', rows: [] }], /cannot be used/], [[{ name: 'a', rows: [] }, { name: 'A', rows: [] }], /same name/]]) assert.throws(() => make('.xlsx', { sheets: bad }), why);
});

test('a workbook from Excel gives results, shared texts and dates', () => {
  const bytes = pack({
    '_rels/.rels': rels({ a: ['officeDocument', '/xl/workbook.xml'] }),
    'xl/_rels/workbook.xml.rels': rels({ r1: ['worksheet', '/xl/worksheets/s.xml'], r2: ['sharedStrings', 'sharedStrings.xml'], r3: ['styles', 'styles.xml'] }),
    'xl/workbook.xml': '<x:workbook xmlns:x="m"><x:sheets><x:sheet name="Ark" sheetId="1" state="hidden" r:id="r1"/></x:sheets></x:workbook>',
    'xl/sharedStrings.xml': '<sst><si><r><t>Bl&#229;</t></r><r><t>b&amp;r</t></r><rPh><t>no</t></rPh></si></sst>',
    'xl/styles.xml': '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="d\\. mmmm yyyy"/><numFmt numFmtId="165" formatCode="#,##0 &quot;kr. dyr&quot;"/></numFmts><cellStyleXfs><xf numFmtId="14"/></cellStyleXfs><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="165"/><xf numFmtId="22"/></cellXfs></styleSheet>',
    'xl/worksheets/s.xml': '<worksheet><sheetData><row r="5"><c r="A5" t="s"><v>0</v></c><c r="C5" s="1"><v>46384</v></c><c r="D5" s="2"><f>1+1</f><v>2</v></c><c r="E5" s="3"><v>46384.75</v></c><c r="F5" t="e"><v>#DIV/0!</v></c></row></sheetData></worksheet>',
  });
  assert.equal(documentText(bytes, '.xlsx'), 'Sheet: Ark (hidden)\n(rows 1 to 4 are empty)\nBlåb&r\t\t2026-12-28\t2\t2026-12-28 18:00\t#DIV/0!\n');
});

test('files made to do harm are refused', () => {
  const word = (xml) => pack({ '_rels/.rels': rels({ a: ['officeDocument', 'd.xml'] }), 'd.xml': xml }, 8);
  assert.equal(documentText(word('<!DOCTYPE d [<!ENTITY a "aaaa">]><d><p><t>&a; &lt;</t></p></d>'), '.docx'), '&a; <');
  assert.throws(() => documentText(word(' '.repeat(2e6)), '.docx', 1e6), /more than can be read safely/);
  assert.throws(() => documentText(pdf('<< >>', stream(' '.repeat(2e6), '/Type /ObjStm')), '.pdf', 1e6), /more than can be read safely/);
  assert.throws(() => documentText(Buffer.from('nothing at all'), '.docx'), /damaged/);
  assert.throws(() => documentText(Buffer.from('d0cf11e0a1b11ae100', 'hex'), '.docx'), /password/);
});

test('a PDF from another program is read through its letter lists, and says so when it cannot be', () => {
  const map = '1 begincodespacerange <0000> <FFFF> endcodespacerange 1 beginbfchar <0001> <00C6> endbfchar 1 beginbfrange <0002> <0004> <0062> endbfrange';
  const page = (content, font, kids = '3 0 R') => pdf('<< /Type /Catalog /Pages 2 0 R >>', `<< /Kids [${kids}] /Resources << /Font << /F1 5 0 R >> >> >>`, '<< /Type /Page /Contents 4 0 R >>', stream(content), font, stream(map), '<< /DW 500 >>');
  const wide = '<< /Subtype /Type0 /Encoding /Identity-H /DescendantFonts [7 0 R] /ToUnicode 6 0 R >>';
  // One word in two pieces, a gap that is a space, and a new line.
  assert.equal(documentText(page('BT /F1 10 Tf 50 700 Td [<0001> 20 <0002> -400 <0003>] TJ 0 -14 Td <0004> Tj ET', wide), '.pdf'), 'Page 1\nÆb c\nd');
  assert.equal(documentText(page('BT /F1 10 Tf (\\101\\(b\\)\\001) Tj ET', '<< /Subtype /Type1 /Encoding << /Differences [1 /aring] >> >>'), '.pdf'), 'Page 1\nA(b)å');
  assert.throws(() => documentText(page('BT /F1 10 Tf <00010002> Tj ET', wide.replace('/ToUnicode 6 0 R', '')), '.pdf'), /cannot be turned into letters/);
  assert.throws(() => documentText(page('q 100 0 0 100 0 0 cm /Im0 Do Q', wide), '.pdf'), /scanned/);
  assert.throws(() => documentText(Buffer.concat([page('', wide), Buffer.from('trailer << /Encrypt 9 0 R >>')]), '.pdf'), /protected/);
  // Objects packed inside another one, as most programs do today.
  const inside = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Kids [3 0 R] >>', '<< /Contents 4 0 R /Resources << /Font << /F 5 0 R >> >> >>'];
  const head = inside.map((o, i) => `${i + 1} ${inside.slice(0, i).join(' ').length + (i ? 1 : 0)}`).join(' ');
  const packed = `%PDF-1.5\n9 0 obj ${stream(`${head} ${inside.join(' ')}`, `/Type /ObjStm /N 3 /First ${head.length + 1}`)} endobj 4 0 obj ${stream('BT /F 9 Tf (Hej) Tj ET')} endobj 5 0 obj << /Subtype /Type1 >> endobj 8 0 obj ${stream('', '/Type /XRef /Root 1 0 R')} endobj`;
  assert.equal(documentText(Buffer.from(packed, 'latin1'), '.pdf'), 'Page 1\nHej');
});

test('a made PDF has a correct table of contents and tells about letters it lacks', () => {
  const { bytes, note } = buildDocument('.pdf', { content: `Zażółć → 日 (a\\\\b)\n\n${'ord '.repeat(6000)}\n\n| a | b |\n|---|---|\n| ${'celle '.repeat(3000)} | 1 |` });
  assert.match(note, /question mark: ł 日/);
  const s = bytes.toString('latin1');
  const at = Number(/startxref\n(\d+)/.exec(s)[1]);
  assert.ok(s.startsWith('xref', at));
  [...s.slice(at).matchAll(/^(\d{10}) 00000 n $/gm)].forEach((m, i) => assert.ok(s.startsWith(`${i + 1} 0 obj`, Number(m[1]))));
  const text = documentText(bytes, '.pdf');
  assert.match(text, /^Page 1\nZazó\?c -> \? \(a\\b\)/);
  assert.equal(text.match(/ord/g).length, 6000);
  assert.equal(text.match(/celle/g).length, 3000);
});

test('the tools ask before making, keep the old file, read in parts and stay out of the data folder', async () => {
  const p = join(folder, 'ny', 'brev.docx');
  assert.equal(await use('make_document', { path: p, content: 'Første' }), 'Saved.');
  assert.equal(asked, 1);
  const before = readFileSync(p);
  assert.equal(await use('make_document', { path: p, content: Array.from({ length: 2000 }, (_, i) => `Linje ${i}`).join('\n') }), 'Saved.');
  const undo = join(process.env.TITANIUM_DATA, 'undo');
  assert.deepEqual(readdirSync(undo).map((f) => [extname(f), readFileSync(join(undo, f)).equals(before)]), [['.docx', true]]);
  asked = 0;
  const first = await use('read_document', { path: p });
  assert.match(first, /^Part 1 of 2\. Read on with part 2\.\nLinje 0\n/);
  assert.match(await use('read_document', { path: p, part: 2 }), /^Part 2 of 2\.\nLinje \d+\n[^]*Linje 1999$/);
  assert.match(await use('read_document', { path: p, part: 3 }), /no such part/);
  assert.match(await use('read_file', { path: p }), /Use read_document/);
  writeFileSync(join(folder, 'n.ipynb'), JSON.stringify({ cells: [{ cell_type: 'code', source: ['1', '+1'], outputs: [{ data: { 'text/plain': ['2'] } }] }] }));
  assert.equal(await use('read_document', { path: join(folder, 'n.ipynb') }), 'Cell 1 (code)\n1+1\nResult:\n2');
  writeFileSync(join(folder, 'bad.pdf'), 'x');
  assert.match(await use('read_document', { path: join(folder, 'bad.pdf') }), /not a PDF/);
  mkdirSync(process.env.TITANIUM_DATA, { recursive: true });
  assert.match(await use('read_document', { path: join(process.env.TITANIUM_DATA, 'a.pdf') }), /closed to tools/);
  assert.equal(asked, 0);
  const stopped = new AbortController();
  const reading = use('read_document', { path: p }, stopped.signal);
  setImmediate(() => stopped.abort());
  assert.match(await reading, /aborted/);
  assert.match(await use('make_document', { path: join(process.env.TITANIUM_DATA, 'a.pdf'), content: 'x' }), /closed to tools/);
  assert.match(await use('make_document', { path: join(folder, 'a.txt'), content: 'x' }), /must end in/);
  assert.match(await use('make_document', { path: p }), /content is missing/);
  assert.equal(documentText(readFileSync(p), '.docx').split('\n').length, 2000); // a failed one leaves the file alone
});
