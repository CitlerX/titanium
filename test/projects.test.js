import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';

const data = mkdtempSync(join(tmpdir(), 'titanium-projects-'));
Object.assign(process.env, { TITANIUM_DATA: data, PORT: '0', TAILSCALE: 'none' });

// A database from before there were projects, with someone's chat in it.
const old = new DatabaseSync(join(data, 'titanium.db'));
old.exec(`
  CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, password TEXT NOT NULL, role TEXT NOT NULL, api_key TEXT UNIQUE,
    params TEXT NOT NULL DEFAULT '{}', here INTEGER NOT NULL DEFAULT 1);
  CREATE TABLE chats (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users ON DELETE CASCADE, title TEXT NOT NULL, model TEXT NOT NULL, updated INTEGER NOT NULL,
    params TEXT NOT NULL DEFAULT '{}', archived INTEGER NOT NULL DEFAULT 0, summary TEXT NOT NULL DEFAULT '', summary_to INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE messages (id INTEGER PRIMARY KEY, chat_id INTEGER NOT NULL REFERENCES chats ON DELETE CASCADE, role TEXT NOT NULL, content TEXT NOT NULL, reasoning TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '', tokens INTEGER NOT NULL DEFAULT 0, images TEXT NOT NULL DEFAULT '[]', cards TEXT NOT NULL DEFAULT '[]');
  INSERT INTO users VALUES (7, 'old', 'old@example.test', 'x', 'user', 'key', '{"system":"Be old"}', 0);
  INSERT INTO chats VALUES (1700000000000123, 7, 'Old chat', 'm', 1700000000000, '{"temperature":1}', 1, 'Sum', 3);
  INSERT INTO messages VALUES (3, 1700000000000123, 'user', 'Hello', 'r', 'm', 4, '["/9j/"]', '[{"a":1}]');`);
const everything = (from) => ['users', 'chats', 'messages'].map((table) => from.prepare(`SELECT * FROM ${table}`).all().map((r) => ({ ...r })));
const before = everything(old);
old.close();

let seen = [];
let onAsk = () => {};
const ollama = createServer(async (req, res) => {
  let body = '';
  for await (const part of req) body += part;
  if (req.url === '/api/tags') return res.end('{"models":[{"name":"m","size":1,"details":{}}]}');
  if (req.url !== '/api/chat') return res.end('{"capabilities":["completion"],"models":[]}');
  seen = JSON.parse(body).messages;
  await onAsk();
  res.end('{"message":{"content":"Hi"}}\n{"done":true,"eval_count":1}\n');
}).listen(0, '127.0.0.1');
await once(ollama, 'listening');

const { db, saveSetting } = await import('../lib/db.js');
const upgraded = everything(db);
saveSetting('ollamaUrl', `http://127.0.0.1:${ollama.address().port}`);
const { makers } = await import('../lib/images.js');
const { engine } = await import('../lib/engine.js');
const { server } = await import('../server.js');
if (!server.listening) await once(server, 'listening');
const base = `http://localhost:${server.address().port}`;

after(() => {
  for (const s of [server, ollama]) { s.close(); s.closeAllConnections(); }
  db.close();
  rmSync(data, { recursive: true, force: true });
});

const call = (cookie, method, path, body) => fetch(base + path, { method, headers: { cookie }, body: body && JSON.stringify(body) });
const json = async (...args) => {
  const res = await call(...args);
  const text = await res.text();
  assert.equal(res.status, 200, `${args[1]} ${args[2]}: ${text}`);
  return JSON.parse(text);
};
const status = async (...args) => { const res = await call(...args); await res.text(); return res.status; };
async function person(name) {
  const res = await call('', 'POST', '/api/signup', { name, email: `${name}@example.test`, password: 'correct horse' });
  assert.equal(res.status, 200, await res.text());
  return res.headers.get('set-cookie').split(';')[0];
}
saveSetting('signups', 1);
const ada = await person('ada');
const bob = await person('bob');
db.exec(`UPDATE users SET role = 'admin' WHERE name = 'ada'; UPDATE users SET here = 1 WHERE name = 'bob'`);
await json(ada, 'POST', '/api/ollama', {});

const say = async (who, body) => {
  const res = await call(who, 'POST', '/api/chat', { model: 'ollama/m', content: 'Hello', ...body });
  const text = await res.text();
  assert.equal(res.status, 200, text);
  assert.doesNotMatch(text, /"error"/);
  return Number(res.headers.get('x-chat-id'));
};
const make = async (who, name, instructions = '') => (await json(who, 'POST', '/api/projects', { name, instructions })).id;
const projectOf = async (who, id) => (await json(who, 'GET', `/api/chat?id=${id}`)).project;

test('an older database gets projects and keeps all it had', () => {
  assert.deepEqual(upgraded, [before[0], before[1].map((c) => ({ ...c, project_id: null })), before[2]]);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
});

test('the model gets the instructions of the project before those of the chat, in every message', async () => {
  const garden = await make(ada, '  Garden\n plan ', 'Speak of plants.');
  const id = await say(ada, { project: garden, params: { system: 'Be brief.' } });
  assert.deepEqual(seen[0], { role: 'system', content: 'Speak of plants.\n\nBe brief.' });
  await json(ada, 'POST', '/api/projects', { id: garden, instructions: 'Speak of trees.' }); // the name stays
  await say(ada, { chatId: id });
  assert.equal(seen[0].content, 'Speak of trees.');
  assert.equal(await projectOf(ada, id), garden);
  assert.equal((await json(ada, 'GET', '/api/chats')).find((c) => c.id === id).project, garden);
  assert.deepEqual(await json(ada, 'GET', '/api/projects'), [{ id: garden, name: 'Garden plan', chats: 1 }]);
  assert.deepEqual(await json(ada, 'GET', `/api/project?id=${garden}`), { id: garden, name: 'Garden plan', instructions: 'Speak of trees.', chats: [{ id, title: 'Hello', archived: 0 }] });
});

test('a chat moves into, between and out of projects, and stays when its project is deleted', async () => {
  const [a, b] = [await make(ada, 'A', 'In A.'), await make(ada, 'B', 'In B.')];
  const id = await say(ada, {});
  assert.equal(seen[0].role, 'user');
  for (const [project, first] of [[a, 'In A.'], [b, 'In B.'], [null, 'Hello']]) {
    await json(ada, 'POST', `/api/chat/project?id=${id}`, { project });
    await say(ada, { chatId: id, project: a }); // what the message says does not move a chat
    assert.equal(seen[0].content.split('\n')[0], first);
    assert.equal(await projectOf(ada, id), project);
  }
  await json(ada, 'POST', `/api/chat/project?id=${id}`, { project: b });
  await json(ada, 'DELETE', `/api/projects?id=${b}`);
  const chat = await json(ada, 'GET', `/api/chat?id=${id}`);
  assert.deepEqual([chat.project, chat.messages.length], [null, 8]);
  assert.equal(await status(ada, 'POST', '/api/chat', { model: 'ollama/m', content: 'x', project: b }), 404);
  assert.ok(await make(ada, 'C') > b); // the number is not used again, or an open tab would end up in the wrong project
});

test('a project that is deleted while the model starts does not lose the message', async () => {
  const id = await make(ada, 'Short');
  onAsk = async () => { onAsk = () => {}; await json(ada, 'DELETE', `/api/projects?id=${id}`); };
  assert.equal(await projectOf(ada, await say(ada, { project: id })), null);
});

test('a picture lands in the project too', async () => {
  const project = await make(ada, 'Pictures');
  const maker = makers[0];
  const real = { alone: engine.alone, status: Object.getOwnPropertyDescriptor(maker, 'status'), make: Object.getOwnPropertyDescriptor(maker, 'make') };
  engine.alone = (job) => job();
  Object.defineProperty(maker, 'status', { value: 'ready', configurable: true, writable: true });
  Object.defineProperty(maker, 'make', { value: async () => '/9j/AAAA', configurable: true, writable: true });
  try {
    assert.equal(await projectOf(ada, await say(ada, { model: maker.id, project })), project);
  } finally {
    delete engine.alone;
    if (engine.alone !== real.alone) engine.alone = real.alone;
    for (const key of ['status', 'make']) { delete maker[key]; if (real[key]) Object.defineProperty(maker, key, real[key]); }
  }
});

test('nobody sees or uses the project of someone else', async () => {
  const secret = await make(ada, 'Secret plan', 'Ada only.');
  const chat = await say(bob, {});
  const hers = await say(ada, { project: secret });
  for (const [method, path, body] of [
    ['GET', `/api/project?id=${secret}`], ['POST', '/api/projects', { id: secret, name: 'Mine', instructions: '' }], ['DELETE', `/api/projects?id=${secret}`],
    ['POST', '/api/chat', { model: 'ollama/m', content: 'Hi', project: secret }], ['POST', '/api/chat', { model: makers[0].id, content: 'Hi', project: secret }],
    ['POST', `/api/chat/project?id=${chat}`, { project: secret }], ['POST', `/api/chat/project?id=${hers}`, { project: null }],
  ]) assert.equal(await status(bob, method, path, body), 404, `${method} ${path}`);
  assert.deepEqual(await json(bob, 'GET', '/api/projects'), []);
  assert.equal(await projectOf(bob, chat), null);
  assert.equal((await json(ada, 'GET', `/api/project?id=${secret}`)).name, 'Secret plan');
  for (const [method, path] of [['GET', '/api/projects'], ['POST', '/api/projects'], ['GET', `/api/project?id=${secret}`]]) assert.equal(await status('', method, path, method === 'POST' ? {} : undefined), 401);
});

test('the export has the projects, and deleting an account removes them', async () => {
  const project = await make(bob, 'Bike', 'Say "ring".\nAlways.');
  await say(bob, { project });
  const file = await json(bob, 'GET', '/api/export');
  assert.deepEqual(file[0], { project: 'Bike', instructions: 'Say "ring".\nAlways.' });
  assert.deepEqual(file.slice(1).map((c) => [c.project, c.messages.length]), [[null, 2], ['Bike', 2]]);
  const { id } = db.prepare(`SELECT id FROM users WHERE name = 'bob'`).get();
  await json(ada, 'DELETE', `/api/users?id=${id}`);
  for (const table of ['projects', 'chats']) assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table} WHERE user_id = ?`).get(id).n, 0);
});

test('names, instructions and the number of projects have limits', async () => {
  for (const [body, code] of [[{ name: ' ', instructions: '' }, 400], [{ name: 'x'.repeat(101), instructions: '' }, 400], [{ name: 5, instructions: '' }, 400], [{ name: 'x' }, 400], [{ name: 'x', instructions: 'x'.repeat(20_001) }, 413]]) {
    assert.equal(await status(ada, 'POST', '/api/projects', body), code);
  }
  const last = await make(ada, 'x'.repeat(100), 'x'.repeat(20_000));
  for (let n = (await json(ada, 'GET', '/api/projects')).length; n < 200; n++) await make(ada, `P${n}`);
  assert.equal(await status(ada, 'POST', '/api/projects', { name: 'One more', instructions: '' }), 409);
  await json(ada, 'POST', '/api/projects', { id: last, name: 'Changed', instructions: '' }); // changing still works
});
