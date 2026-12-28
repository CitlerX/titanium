import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

const data = mkdtempSync(join(tmpdir(), 'titanium-library-'));
Object.assign(process.env, { TITANIUM_DATA: data, PORT: '0', TAILSCALE: 'none' });
const jpeg = Buffer.from('ffd8ffe000104a464946', 'hex');
const webm = Buffer.concat([Buffer.from('1a45dfa3', 'hex'), randomBytes(1000)]);
const page = (title) => ({ kind: 'page', title, html: `<p>${title}` });
const b64 = (...list) => JSON.stringify(list.map((b) => b.toString('base64')));

// A database from before the library: 300 pictures of 1 MB, and one answer of each other kind.
const old = new DatabaseSync(join(data, 'titanium.db'), { enableForeignKeyConstraints: false });
old.exec(`
  CREATE TABLE chats (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users ON DELETE CASCADE, title TEXT NOT NULL, model TEXT NOT NULL, updated INTEGER NOT NULL);
  CREATE TABLE messages (id INTEGER PRIMARY KEY, chat_id INTEGER NOT NULL REFERENCES chats ON DELETE CASCADE, role TEXT NOT NULL, content TEXT NOT NULL,
    reasoning TEXT NOT NULL DEFAULT '', images TEXT NOT NULL DEFAULT '[]', cards TEXT NOT NULL DEFAULT '[]');
  INSERT INTO chats VALUES (1, 1, 'Many', 'm', 1000), (2, 1, 'Old', 'm', 2000), (3, 2, 'Of bob', 'm', 3000)`);
const say = (db, chat, role, content, images = '[]', cards = []) => Number(db.prepare('INSERT INTO messages (chat_id, role, content, images, cards) VALUES (?, ?, ?, ?, ?)').run(chat, role, content, images, JSON.stringify(cards)).lastInsertRowid);
say(old, 1, 'user', 'A cat');
const big = b64(Buffer.concat([jpeg, randomBytes(750_000)]));
old.exec('BEGIN');
for (let i = 0; i < 300; i++) say(old, 1, 'assistant', 'Made', big);
old.exec('COMMIT');
say(old, 2, 'user', 'Draw æ'.padEnd(500, '!'), b64(jpeg)); // their own picture
const both = say(old, 2, 'assistant', 'Done', b64(jpeg, webm), [{ kind: 'file', id: 'x', name: 'a.png' }, page('Clock')]);
const bobs = say(old, 3, 'assistant', 'Done', b64(jpeg));
old.close();

const { server } = await import('../server.js');
const { db, run, saveSetting } = await import('../lib/db.js');
saveSetting('ollamaUrl', 'http://127.0.0.1:9'); // never the real Ollama on this computer
saveSetting('autoTest', 0);
saveSetting('signups', 1);
if (!server.listening) await once(server, 'listening');
const base = `http://localhost:${server.address().port}`;
const call = (cookie, path, body, headers = {}) => fetch(base + path, { method: body ? 'POST' : 'GET', headers: { cookie, ...headers }, body: body && JSON.stringify(body) });
const join_ = async (name) => (await call('', '/api/signup', { name, email: `${name}@example.test`, password: 'correct horse' })).headers.get('set-cookie').split(';')[0];
const ada = await join_('ada');
const bob = await join_('bob');
const list = async (who, query = '') => (await call(who, `/api/library?${query}`)).json();
const item = (who, id, n, headers) => call(who, `/api/library/item?id=${id}&n=${n}`, undefined, headers);

after(() => {
  server.close();
  server.closeAllConnections();
  db.close();
  rmSync(data, { recursive: true, force: true });
});

test('answers from before are found in the background, and a list over 300 MB takes well under a second', async () => {
  for (let i = 0; (await list(ada)).filling; i++) { assert.ok(i < 200); await sleep(50); }
  const from = performance.now();
  const first = await list(ada);
  const took = performance.now() - from;
  assert.ok(took < 300, `${took} ms`);
  assert.equal(first.items.length, 24);
  assert.deepEqual(first.items.slice(0, 3).map(({ id, n, kind, title, chatTitle, time }) => [id, n, kind, title, chatTitle, time]), [
    [both, 3, 'page', 'Clock', 'Old', 2000], [both, 1, 'video', '', 'Old', 2000], [both, 0, 'picture', '', 'Old', 2000]]);
  assert.equal(first.items[0].prompt, 'Draw æ'.padEnd(300, '!'));
  assert.equal(first.items[3].prompt, 'A cat');
  assert.ok(JSON.stringify(first).length < 20_000);
  let count = first.items.length;
  const seen = new Set(first.items.map((i) => `${i.id} ${i.n}`));
  for (let { next } = first; next !== null;) {
    const more = await list(ada, `before=${next}`);
    for (const i of more.items) seen.add(`${i.id} ${i.n}`);
    count += more.items.length;
    next = more.next;
  }
  assert.deepEqual([count, seen.size], [303, 303]);
});

test('kinds can be chosen, and each person sees only their own', async () => {
  for (const kind of ['video', 'page']) assert.deepEqual((await list(ada, `kind=${kind}`)).items.map((i) => i.kind), [kind]);
  assert.deepEqual((await list(bob)).items.map((i) => i.id), [bobs]);
  assert.equal((await item(bob, both, 0)).status, 404);
  assert.equal((await item('', both, 0)).status, 401);
  assert.equal((await call(ada, '/api/library?kind=x')).status, 400);
  assert.equal((await call(ada, '/api/library?before=1')).status, 400);
});

test('an item comes as real bytes, a video in parts too, and a page never as a page', async () => {
  const picture = await item(ada, both, 0);
  assert.deepEqual(['content-type', 'x-content-type-options', 'cache-control', 'content-disposition'].map((h) => picture.headers.get(h)),
    ['image/jpeg', 'nosniff', 'private, max-age=86400', `attachment; filename="titanium-${both}.jpg"`]);
  assert.ok(jpeg.equals(Buffer.from(await picture.arrayBuffer())));
  const video = await item(ada, both, 1);
  assert.equal(video.headers.get('content-type'), 'video/webm');
  assert.ok(webm.equals(Buffer.from(await video.arrayBuffer())));
  for (const [range, from, to] of [['bytes=0-1', 0, 1], ['bytes=1000-', 1000, 1003], ['bytes=3-99999', 3, 1003]]) {
    const part = await item(ada, both, 1, { range });
    assert.deepEqual([part.status, part.headers.get('content-range')], [206, `bytes ${from}-${to}/1004`]);
    assert.ok(webm.subarray(from, to + 1).equals(Buffer.from(await part.arrayBuffer())));
  }
  const card = await item(ada, both, 3);
  assert.equal(card.headers.get('content-type'), 'application/json');
  assert.deepEqual(await card.json(), page('Clock'));
  for (const n of [2, 4, -1]) assert.equal((await item(ada, both, n)).status, 404); // a file card is not kept
});

test('a new answer is there at once, archived chats count, and deleting the chat takes it away', async () => {
  run(`INSERT INTO chats (id, user_id, title, model, updated, archived) VALUES (4, 1, 'New', 'm', 4000, 1)`);
  const id = say(db, 4, 'assistant', 'Done', '[]', [page('Chart')]);
  say(db, 4, 'assistant', 'Only words');
  run('UPDATE chats SET updated = 9000 WHERE id = 4');
  const [newest] = (await list(ada)).items;
  assert.deepEqual([newest.id, newest.title, newest.prompt, newest.time], [id, 'Chart', null, 4000]);
  await fetch(`${base}/api/chat?id=4`, { method: 'DELETE', headers: { cookie: ada } });
  assert.equal((await list(ada)).items[0].id, both);
  assert.equal((await item(ada, id, 0)).status, 404);
});
