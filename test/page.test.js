import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { lines } from '../public/lines.js';

const data = mkdtempSync(join(tmpdir(), 'titanium-'));
const files = mkdtempSync(join(tmpdir(), 'titanium-shown-'));
Object.assign(process.env, { TITANIUM_DATA: data, PORT: '0', TAILSCALE: 'none' });
const { db, run, saveSetting } = await import('../lib/db.js');
saveSetting('ollamaUrl', 'http://127.0.0.1:9'); // never the real Ollama on this computer
saveSetting('autoTest', 0);
saveSetting('signups', 1);
const { server } = await import('../server.js');
if (!server.listening) await once(server, 'listening');
const base = `http://localhost:${server.address().port}`;
const call = (cookie, path, body, headers = {}) => fetch(base + path, { method: body ? 'POST' : 'GET', headers: { cookie, ...headers }, body: body && JSON.stringify(body) });
const join_ = async (name) => (await call('', '/api/signup', { name, email: `${name}@example.test`, password: 'correct horse' })).headers.get('set-cookie').split(';')[0];
const admin = await join_('ada');
const user = await join_('bob');

let turn = []; // what the model calls next
let last; // what it had read when it answered
const ollama = createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  const call_ = turn.shift();
  res.end(call_
    ? `${JSON.stringify({ message: { content: '', tool_calls: call_.map(([name, args]) => ({ function: { name, arguments: args } })) } })}\n{"done":true}\n`
    : `${JSON.stringify({ message: { content: 'Done.' } })}\n{"done":true}\n`);
  if (!call_) last = JSON.parse(body).messages;
}).listen(0, '127.0.0.1');
await once(ollama, 'listening');
saveSetting('ollamaUrl', `http://127.0.0.1:${ollama.address().port}`);
run(`INSERT INTO models VALUES ('ollama/m', 'ollama', '[]', 1, 'ready', NULL)`);

after(() => {
  for (const s of [server, ollama]) { s.close(); s.closeAllConnections(); }
  db.close();
  rmSync(data, { recursive: true, force: true });
  rmSync(files, { recursive: true, force: true });
});

async function chat(...calls) {
  turn = calls;
  const res = await call(admin, '/api/chat', { model: 'ollama/m', content: 'Show it', params: { tools: true } });
  const parts = [];
  for await (const line of lines(res.body)) parts.push(JSON.parse(line));
  const saved = await (await call(admin, `/api/chat?id=${res.headers.get('x-chat-id')}`)).json();
  return { parts, cards: saved.messages.at(-1).cards };
}

test('a page is kept with its answer, a new one with the same title replaces it, and the model reads only a short text', async () => {
  const page = (title, html) => ['show_page', { title, html }];
  const { parts, cards } = await chat([page('A', '<p>one'), page('B', '<p>b')], [page('A', '<p>two')]);
  assert.equal(parts.filter((p) => p.card).length, 3);
  assert.deepEqual(cards, [{ kind: 'page', title: 'A', html: '<p>two' }, { kind: 'page', title: 'B', html: '<p>b' }]);
  for (const m of last.filter((m) => m.role === 'tool')) assert.match(m.content, /^The user sees the page “[AB]”\. .{0,60}$/);
  const bad = await chat([page('A', 'x'.repeat(300_001)), page('', '<p>')]);
  assert.deepEqual(bad.cards, []);
  assert.match(last.at(-2).content, /too long/);
  assert.match(last.at(-1).content, /title is missing/);
});

test('the frame for pages is shut in, and nothing else on Titanium may be framed or run such pages', async () => {
  const rules = (await call('', '/page.html')).headers.get('content-security-policy');
  assert.match(rules, /^default-src 'none';/);
  assert.match(rules, /sandbox allow-scripts$/);
  assert.doesNotMatch(rules, /https?:|\*|connect-src|allow-same-origin/);
  for (const path of ['/', '/api/setup']) {
    const other = (await call('', path)).headers.get('content-security-policy');
    assert.match(other, /frame-ancestors 'none'/);
    assert.doesNotMatch(other, /unsafe/);
  }
});

test('a shown file reaches only the admin who asked, in parts too, and never as a page', async () => {
  const at = (name, content) => { writeFileSync(join(files, name), content); return ['show_file', { path: join(files, name) }]; };
  const { cards } = await chat([at('a (1) æ.png', 'picture'), at('b.svg', '<svg/>'), at('c.html', 'æ'.repeat(9000)), at('d.bin', Buffer.from([0, 255, 1])), at('e.txt', ''), ['show_file', { path: join(data, 'titanium.db') }], ['show_file', { path: files }]]);
  assert.deepEqual(cards.map((c) => [c.name, c.media, c.text?.length, c.cut]), [
    ['a (1) æ.png', 'image', undefined, undefined], ['b.svg', 'application', 6, false], ['c.html', 'application', 4000, true], ['d.bin', 'application', undefined, undefined], ['e.txt', 'application', 0, false]]);
  assert.match(last.at(-2).content, /closed to tools/);
  assert.match(last.at(-1).content, /not a file/);
  const get = (n, who = admin, headers = {}) => call(who, `/api/shown?id=${cards[n].id}`, undefined, headers);
  const whole = await get(0);
  assert.deepEqual([whole.status, whole.headers.get('content-type'), whole.headers.get('content-disposition'), whole.headers.get('x-content-type-options'), await whole.text()],
    [200, 'image/png', `attachment; filename*=UTF-8''a%20%281%29%20%C3%A6.png`, 'nosniff', 'picture']);
  for (const n of [1, 2, 3]) assert.equal((await get(n)).headers.get('content-type'), 'application/octet-stream');
  assert.equal(await (await get(4)).text(), '');
  const part = await get(0, admin, { range: 'bytes=2-4' });
  assert.deepEqual([part.status, part.headers.get('content-range'), await part.text()], [206, 'bytes 2-4/7', 'ctu']);
  assert.equal(await (await get(0, admin, { range: 'bytes=5-' })).text(), 're');
  assert.equal((await get(0, admin, { range: 'bytes=99-' })).status, 200);
  assert.equal((await get(0, user)).status, 403);
  assert.equal((await get(0, '')).status, 401);
  run(`UPDATE users SET role = 'admin' WHERE name = 'bob'`);
  assert.equal((await get(0, user)).status, 404); // another admin
  rmSync(join(files, 'a (1) æ.png'));
  assert.match((await (await get(0)).json()).error.message, /shown again/);
});

test('a notice goes to the page with the chat and is not kept', async () => {
  const { parts, cards } = await chat([['notify_user', { text: ' Ready ' }]]);
  assert.deepEqual(parts.find((p) => p.notify), { notify: 'Ready' });
  assert.deepEqual(cards, []);
});
